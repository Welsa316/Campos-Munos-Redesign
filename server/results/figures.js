// The Results page's figures (docs/results.md): what the portal did on its
// own in a period, counted from what it already stores, an estimate of the
// staff time that saved, and the same for the period before, for comparison.
//
// Counts are facts about the data. The hours are an estimate: each task's
// count times the minutes it would take a person, minutes the administrator
// sets on the page (results_settings). The page shows both, so anyone can see
// how a figure was reached.
//
// Every figure comes as a total and as points, one per bucket of the period
// (a day, a week or a month, as the period's length suits), for the charts.
//
// Counts only: no name, number or message text leaves this module. Simulated
// sends (WhatsApp in simulator mode) and test-channel traffic are in none of
// them.
import { businessHoursSql, UNANSWERED_SQL, EXCLUDED_SQL, RETURNED_AT_SQL } from '../integrations/ringcentral/callLog.js'

export const TZ = 'America/Chicago'

/**
 * The tasks the hours estimate is built from, in the order the page lists
 * them, with the minutes a person would spend on each by hand.
 */
export const TASKS = Object.freeze([
  // Looking up the balance and due date, writing it in Spanish and English, sending it.
  { key: 'payment_reminder', minutes: 5 },
  // Matching a month's report against each client's payments by hand.
  { key: 'report_import', minutes: 60 },
  // Putting together the week's calls and leads for Juan.
  { key: 'weekly_digest', minutes: 45 },
  // Going through the phone log for calls nobody answered and noting each.
  { key: 'missed_call', minutes: 3 },
  // Keeping a call-back list and reminding the person who promised the call.
  { key: 'follow_up_alert', minutes: 2 },
  // A first message to a new lead, sent by the portal instead of a person.
  { key: 'auto_message', minutes: 3 },
  // Copying a website lead out of an email into the firm's own records.
  { key: 'lead_intake', minutes: 3 },
])
export const TASK_KEYS = Object.freeze(TASKS.map((t) => t.key))
export const MAX_MINUTES = 600
// Juan's estimate was 20 to 40 hours a month; the low end is the default goal.
export const DEFAULT_GOAL_HOURS = 20
export const MAX_GOAL_HOURS = 600

// Spam is the portal's 'closed' status (shown as Spam), or the vendor rules' mark.
const NOT_SPAM = "s.status <> 'closed' AND s.spam_state IS DISTINCT FROM 'spam'"
// Reports come in every few weeks, so a payment shows up on the next one.
const DAYS_PAID_AFTER = 30
// A reminder that reached WhatsApp: it moves on from sent to delivered and read.
const WENT_OUT = "state IN ('sent', 'delivered', 'read')"
const MISSED = `c.direction = 'inbound' AND NOT c.is_internal AND c.is_primary AND ${businessHoursSql('c.started_at')}
  AND ${UNANSWERED_SQL('c.classification')} AND NOT ${EXCLUDED_SQL}`

// --- settings ------------------------------------------------------------------------

/** { minutes: { <task>: n }, goalHours } as the administrator set them, over the defaults. */
export async function loadSettings(db) {
  const saved = new Map((await db.query('SELECT key, value FROM results_settings')).rows.map((r) => [r.key, r.value]))
  return {
    minutes: Object.fromEntries(TASKS.map((t) => [t.key, saved.has(`minutes.${t.key}`) ? saved.get(`minutes.${t.key}`) : t.minutes])),
    goalHours: saved.has('goal_hours') ? saved.get('goal_hours') : DEFAULT_GOAL_HOURS,
  }
}

/** Saves the minutes for the tasks given and the goal, if given; returns every setting. */
export async function saveSettings(db, { minutes = {}, goalHours }, actorId) {
  const rows = Object.entries(minutes).map(([task, n]) => [`minutes.${task}`, n])
  if (goalHours !== undefined) rows.push(['goal_hours', goalHours])
  for (const [key, value] of rows) {
    await db.query(
      `INSERT INTO results_settings (key, value, updated_by, updated_at) VALUES ($1, $2, $3, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [key, value, actorId]
    )
  }
  return loadSettings(db)
}

// --- periods and buckets -----------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000
const toUtc = (day) => new Date(`${day}T00:00:00Z`)
const iso = (d) => d.toISOString().slice(0, 10)
export const addDays = (day, n) => iso(new Date(toUtc(day).getTime() + n * DAY_MS))
/** The same day n months on, clamped to the month's last day (Mar 31 − 1 month = Feb 28). */
export function addMonths(day, n) {
  const d = toUtc(day)
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1))
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate()
  return iso(new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), Math.min(d.getUTCDate(), last))))
}
export const daysBetween = (a, b) => Math.round((toUtc(b) - toUtc(a)) / DAY_MS) + 1

/** 'day' up to 45 days, 'week' up to 210, else 'month'. */
export const stepFor = (fromDay, toDay) => {
  const n = daysBetween(fromDay, toDay)
  return n <= 45 ? 'day' : n <= 210 ? 'week' : 'month'
}
const INTERVAL = { day: '1 day', week: '7 days', month: '1 month' }

/** The first moment of a firm calendar day ('YYYY-MM-DD'), as an instant. */
export async function dayStart(db, day) {
  return new Date((await db.query(`SELECT ($1::date)::timestamp AT TIME ZONE '${TZ}' AS at`, [day])).rows[0].at)
}

/** The firm calendar day of an instant, as 'YYYY-MM-DD'. */
export async function dayOf(db, at) {
  return (await db.query(`SELECT to_char(($1::timestamptz AT TIME ZONE '${TZ}')::date, 'YYYY-MM-DD') AS d`, [at])).rows[0].d
}

/**
 * The period [from, to) for the firm days fromDay..toDay (cut at `now`), and
 * the one to compare it with: inside one calendar month, the same days of the
 * month before ("December 1–17" against "November 1–17"), cut at the same
 * point; otherwise the same length just before it.
 */
export async function periodsFor(db, { fromDay, toDay, now }) {
  const from = await dayStart(db, fromDay)
  const to = new Date(Math.min((await dayStart(db, addDays(toDay, 1))).getTime(), now.getTime()))
  const step = stepFor(fromDay, toDay)
  let prevFromDay, prevFrom, prevTo
  if (fromDay.slice(0, 7) === toDay.slice(0, 7)) {
    prevFromDay = addMonths(fromDay, -1)
    prevFrom = await dayStart(db, prevFromDay)
    const monthStart = await dayStart(db, `${fromDay.slice(0, 7)}-01`)
    const nextMonthStart = await dayStart(db, addMonths(`${fromDay.slice(0, 7)}-01`, 1))
    // A whole month against the whole month before, however long each is.
    prevTo = fromDay.endsWith('-01') && to.getTime() === nextMonthStart.getTime()
      ? monthStart
      : new Date(Math.min(prevFrom.getTime() + (to - from), monthStart.getTime()))
  } else {
    prevFromDay = addDays(fromDay, -daysBetween(fromDay, toDay))
    prevFrom = await dayStart(db, prevFromDay)
    prevTo = from
  }
  return {
    current: { from, to, fromDay, toDay, step },
    previous: { from: prevFrom, to: prevTo, fromDay: prevFromDay, toDay: await dayOf(db, new Date(prevTo.getTime() - 1)), step },
  }
}

/** The buckets of a period: [{ day, at }], each starting `step` after the last, all before `to`. */
async function bucketsOf(db, p) {
  return (await db.query(
    `SELECT to_char(d, 'YYYY-MM-DD') AS day, d::timestamp AT TIME ZONE '${TZ}' AS at
       FROM generate_series($1::date, $2::date, $3::interval) d
      WHERE d::timestamp AT TIME ZONE '${TZ}' < $4
      ORDER BY d`, [p.fromDay, p.toDay, INTERVAL[p.step], p.to]
  )).rows.map((r) => ({ day: r.day, at: new Date(r.at) }))
}

/**
 * Runs `sql` (which selects b, the bucket from width_bucket(<instant>, $3), and
 * n, grouped by b, for rows in [$1, $2)) and returns one number per bucket.
 */
async function perBucket(db, sql, p, buckets) {
  const out = buckets.map(() => 0)
  if (!buckets.length) return out
  for (const r of (await db.query(sql, [p.from, p.to, buckets.map((b) => b.at)])).rows) {
    if (r.b >= 1 && r.b <= out.length) out[r.b - 1] = Number(r.n)
  }
  return out
}
const bucketOf = (buckets, at) => {
  let i = -1
  for (let k = 0; k < buckets.length && buckets[k].at.getTime() <= at.getTime(); k++) i = k
  return i
}
const sum = (xs) => xs.reduce((a, b) => a + b, 0)

// --- the figures ---------------------------------------------------------------------------

const TASK_SQL = {
  payment_reminder: `SELECT width_bucket(sent_at, $3::timestamptz[]) AS b, COUNT(*) AS n FROM billing_reminders
    WHERE ${WENT_OUT} AND action = 'whatsapp' AND NOT simulated AND sent_at >= $1 AND sent_at < $2 GROUP BY 1`,
  // One per report date, however many times that report was imported again;
  // counted when it was first applied.
  report_import: `SELECT width_bucket(first_at, $3::timestamptz[]) AS b, COUNT(*) AS n FROM (
      SELECT MIN(applied_at) AS first_at FROM billing_import_jobs WHERE status = 'applied'
       GROUP BY COALESCE(report_date, (applied_at AT TIME ZONE '${TZ}')::date)) x
    WHERE first_at >= $1 AND first_at < $2 GROUP BY 1`,
  // One a week, however many addresses it went to; counted when it first went.
  weekly_digest: `SELECT width_bucket(first_at, $3::timestamptz[]) AS b, COUNT(*) AS n FROM (
      SELECT MIN(sent_at) AS first_at FROM weekly_digests WHERE status = 'sent' AND sent_at >= $1 AND sent_at < $2 GROUP BY period_start) x
    GROUP BY 1`,
  // One reminder can reach a person by email and by push: counted once.
  follow_up_alert: `SELECT width_bucket(first_at, $3::timestamptz[]) AS b, COUNT(*) AS n FROM (
      SELECT MIN(finished_at) AS first_at FROM reminder_deliveries WHERE status = 'sent' AND finished_at >= $1 AND finished_at < $2
       GROUP BY reminder_id, cycle, kind) x
    GROUP BY 1`,
  auto_message: `SELECT width_bucket(updated_at, $3::timestamptz[]) AS b, COUNT(*) AS n FROM automation_messages
    WHERE status = 'sent' AND updated_at >= $1 AND updated_at < $2 GROUP BY 1`,
  lead_intake: `SELECT width_bucket(s.created_at, $3::timestamptz[]) AS b, COUNT(*) AS n FROM submissions s
    WHERE s.created_at >= $1 AND s.created_at < $2 AND ${NOT_SPAM} GROUP BY 1`,
}

/**
 * Missed calls in the period, as the Calls page counts them (office hours,
 * proven not answered, not marked "no callback needed"), each with whether
 * and when it was closed:
 *   withheld     no number to call back
 *   calledBack   the firm called the number, or answered it later
 *   handled      not called back, but staff marked it handled (one by one or
 *                by clearing the list)
 *   waiting      neither (the Calls page's "not called back")
 * and the minutes to the call that closed it, where a call did.
 */
async function callFigures(db, p, buckets) {
  const [missedRows, afterHoursRow, firstCallRow] = await Promise.all([db.query(
    `SELECT c.started_at, c.counterpart_key = '' AS withheld, ${RETURNED_AT_SQL} AS back_at,
            EXISTS (SELECT 1 FROM rc_call_resolutions hd WHERE hd.call_key = c.call_key) AS handled
       FROM rc_calls c WHERE ${MISSED} AND c.started_at >= $1 AND c.started_at < $2`, [p.from, p.to]
  ), db.query(
    `SELECT COUNT(*)::int AS n FROM rc_calls c
      WHERE c.direction = 'inbound' AND NOT c.is_internal AND c.is_primary AND c.started_at >= $1 AND c.started_at < $2
        AND NOT ${businessHoursSql('c.started_at')}
        AND (c.classification = 'answered' OR (${UNANSWERED_SQL('c.classification')} AND NOT ${EXCLUDED_SQL}))`, [p.from, p.to]
  ), db.query('SELECT MIN(started_at) AS at FROM rc_calls')])
  const rows = missedRows.rows
  const missedPoints = buckets.map(() => 0)
  const calledBackPoints = buckets.map(() => 0)
  const minutes = []
  let withheld = 0, calledBack = 0, handled = 0
  for (const r of rows) {
    const i = bucketOf(buckets, new Date(r.started_at))
    if (i >= 0) missedPoints[i]++
    if (r.withheld) { withheld++; continue }
    if (r.back_at) {
      calledBack++
      if (i >= 0) calledBackPoints[i]++
      minutes.push((new Date(r.back_at) - new Date(r.started_at)) / 60000)
    } else if (r.handled) handled++
  }
  minutes.sort((a, b) => a - b)
  const mid = minutes.length >> 1
  const median = !minutes.length ? null : minutes.length % 2 ? minutes[mid] : (minutes[mid - 1] + minutes[mid]) / 2
  const afterHours = afterHoursRow.rows[0].n
  const firstCall = firstCallRow.rows[0].at
  return {
    missed: rows.length,
    withheld,
    calledBack,
    handled,
    waiting: rows.length - withheld - calledBack - handled,
    // Of the calls that could be called back, how many were, by a call.
    callBackRate: rows.length - withheld ? calledBack / (rows.length - withheld) : null,
    medianMinutesToCallBack: median,
    afterHours,
    missedPoints,
    calledBackPoints,
    // null: no calls imported yet. After `from`: the log starts inside the period.
    logStartsAt: firstCall,
    complete: firstCall != null && new Date(firstCall).getTime() <= p.from.getTime(),
  }
}

/** WhatsApp payment reminders in the period, and what clients paid in the month after one. */
async function reminderFigures(db, p, buckets) {
  const [sentRes, failedRes, paidRes, sentPoints] = await Promise.all([db.query(
    `SELECT COUNT(*)::int AS sent,
            COUNT(*) FILTER (WHERE state IN ('delivered', 'read') OR delivered_at IS NOT NULL OR read_at IS NOT NULL)::int AS delivered,
            COUNT(*) FILTER (WHERE state = 'read' OR read_at IS NOT NULL)::int AS read,
            COUNT(DISTINCT client_id)::int AS clients
       FROM billing_reminders
      WHERE ${WENT_OUT} AND action = 'whatsapp' AND NOT simulated AND sent_at >= $1 AND sent_at < $2`, [p.from, p.to]
  ), db.query(
    `SELECT COUNT(*)::int AS n FROM billing_reminders
      WHERE state = 'failed' AND action = 'whatsapp' AND NOT simulated AND updated_at >= $1 AND updated_at < $2`, [p.from, p.to]
  ),
  // Money that came in on the client's invoices, on a report dated the day
  // of a reminder or in the DAYS_PAID_AFTER days after it. Each change once,
  // however many reminders came before it. A fact about timing, not a claim
  // that the reminder caused the payment.
  db.query(
    `WITH ${MOVES}, after_reminder AS (
       SELECT m.invoice_id, m.client_id, SUM(m.cents) AS net FROM moves m
        WHERE EXISTS (
                SELECT 1 FROM billing_reminders r
                 WHERE r.client_id = m.client_id AND ${WENT_OUT.replace('state', 'r.state')} AND r.action = 'whatsapp' AND NOT r.simulated
                   AND r.sent_at >= $1 AND r.sent_at < $2
                   AND m.day >= (r.sent_at AT TIME ZONE '${TZ}')::date
                   AND m.day <= (r.sent_at AT TIME ZONE '${TZ}')::date + ${DAYS_PAID_AFTER})
        GROUP BY 1, 2 HAVING SUM(m.cents) > 0)
     SELECT COUNT(DISTINCT client_id)::int AS clients, COUNT(*)::int AS invoices, COALESCE(SUM(net), 0)::bigint AS cents FROM after_reminder`,
    [p.from, p.to]
  ), perBucket(db, TASK_SQL.payment_reminder, p, buckets)])
  const r = sentRes.rows[0]
  const failed = failedRes.rows[0].n
  const paid = paidRes.rows[0]
  return {
    ...r,
    failed,
    deliveredRate: r.sent ? r.delivered / r.sent : null,
    paidAfter: { days: DAYS_PAID_AFTER, clients: paid.clients, invoices: paid.invoices, cents: Number(paid.cents) },
    sentPoints,
  }
}

/**
 * Every change an imported report made to an invoice it already had, as
 * money collected: how much "paid" went up, or, where the report has no paid
 * figure, how much the balance came down (never for a voided invoice). Dated
 * by the report, so a payment shows on the day of the report that first
 * carried it, not the day the client paid. An invoice first seen on a report
 * adds nothing: what it had paid before then has no date.
 *   moves(invoice_id, client_id, day, at, cents)
 */
const MOVES = `moves AS (
  SELECT v.invoice_id, i.client_id, d.day, d.day::timestamp AT TIME ZONE '${TZ}' AS at,
         CASE
           WHEN v.before->>'paidCents' IS NOT NULL AND v.after->>'paidCents' IS NOT NULL
             THEN (v.after->>'paidCents')::bigint - (v.before->>'paidCents')::bigint
           WHEN v.before->>'balanceCents' IS NOT NULL AND v.after->>'balanceCents' IS NOT NULL
                AND v.after->>'status' IS DISTINCT FROM 'void'
             THEN (v.before->>'balanceCents')::bigint - (v.after->>'balanceCents')::bigint
           ELSE 0
         END AS cents
    FROM billing_invoice_revisions v
    JOIN billing_invoices i ON i.id = v.invoice_id
    LEFT JOIN billing_import_jobs j ON j.id = v.import_job_id
   CROSS JOIN LATERAL (SELECT COALESCE(j.report_date, (v.after->>'reportDate')::date,
                                       (v.created_at AT TIME ZONE '${TZ}')::date) AS day) d
   WHERE v.before IS NOT NULL)`

/**
 * Money collected in the period, from the balance changes between imported
 * reports. Within each bucket an invoice counts its net change, so a figure
 * corrected down on a later report is not counted twice; a bucket where an
 * invoice went down adds nothing for it.
 *   cents, invoices, clients, reports (report dates that carried a change), points
 */
async function collectedFigures(db, p, buckets) {
  const out = { cents: 0, invoices: 0, clients: 0, reports: 0, points: buckets.map(() => 0) }
  if (!buckets.length) return out
  const { rows } = await db.query(
    `WITH ${MOVES}
     SELECT width_bucket(at, $3::timestamptz[]) AS b, invoice_id, MIN(client_id) AS client_id,
            SUM(cents) AS net, array_agg(DISTINCT to_char(day, 'YYYY-MM-DD')) AS days
       FROM moves WHERE at >= $1 AND at < $2 GROUP BY 1, 2`, [p.from, p.to, buckets.map((b) => b.at)]
  )
  const invoices = new Set()
  const clients = new Set()
  const days = new Set()
  for (const r of rows) {
    const net = Number(r.net)
    if (net <= 0 || r.b < 1 || r.b > buckets.length) continue
    out.points[r.b - 1] += net
    invoices.add(String(r.invoice_id))
    if (r.client_id != null) clients.add(String(r.client_id))
    for (const d of r.days) days.add(d)
  }
  out.cents = sum(out.points)
  out.invoices = invoices.size
  out.clients = clients.size
  out.reports = days.size
  return out
}

/** Messages that reached the firm, and replies staff sent from the portal, in the period. */
async function inboxFigures(db, p) {
  const one = async (sql) => (await db.query(sql, [p.from, p.to])).rows[0].n
  const [leads, whatsappIn, smsIn, whatsappOut, smsOut, emailOut] = await Promise.all([
    one(`SELECT COUNT(*)::int AS n FROM submissions s WHERE s.created_at >= $1 AND s.created_at < $2 AND ${NOT_SPAM}`),
    one(
      `SELECT COUNT(*)::int AS n FROM whatsapp_events
        WHERE kind = 'message' AND from_wa_id IS NOT NULL AND deleted_at IS NULL AND event_timestamp >= $1 AND event_timestamp < $2`),
    one("SELECT COUNT(*)::int AS n FROM sms_messages WHERE direction = 'in' AND at >= $1 AND at < $2"),
    one("SELECT COUNT(*)::int AS n FROM wa_outbound_messages WHERE NOT simulated AND status = 'sent' AND created_at >= $1 AND created_at < $2"),
    one("SELECT COUNT(*)::int AS n FROM sms_messages WHERE direction = 'out' AND sent_by IS NOT NULL AND status IN ('sent', 'delivered') AND at >= $1 AND at < $2"),
    one('SELECT COUNT(*)::int AS n FROM replies WHERE sent_by IS NOT NULL AND sent_at >= $1 AND sent_at < $2'),
  ])
  return { leads, whatsappIn, smsIn, whatsappOut, smsOut, emailOut }
}

/**
 * Everything the page shows for one period.
 *   from, to, step, buckets   firm days; each bucket's first day
 *   tasks        [{ key, count, minutes, hours, points }]   totalHours, hoursPoints
 *   reminders    { sent, delivered, read, clients, failed, deliveredRate, paidAfter, sentPoints }
 *   collected    { cents, invoices, clients, reports, points }
 *   calls        { missed, withheld, calledBack, handled, waiting, callBackRate, medianMinutesToCallBack,
 *                  afterHours, missedPoints, calledBackPoints, logStartsAt, complete }
 *   inbox        { leads, whatsappIn, smsIn, whatsappOut, smsOut, emailOut }
 */
export async function periodFigures(db, p, { minutes }) {
  const buckets = await bucketsOf(db, p)
  // Independent queries, all at once: the page waits for the slowest, not the sum.
  const counted = TASKS.filter((t) => t.key !== 'missed_call')
  const [calls, reminders, collected, inbox, ...taskPoints] = await Promise.all([
    callFigures(db, p, buckets),
    reminderFigures(db, p, buckets),
    collectedFigures(db, p, buckets),
    inboxFigures(db, p),
    ...counted.map((t) => perBucket(db, TASK_SQL[t.key], p, buckets)),
  ])
  const points = { missed_call: calls.missedPoints }
  counted.forEach((t, i) => { points[t.key] = taskPoints[i] })
  const tasks = TASKS.map((t) => {
    const count = sum(points[t.key])
    return { key: t.key, count, minutes: minutes[t.key], hours: (count * minutes[t.key]) / 60, points: points[t.key] }
  })
  return {
    from: p.fromDay,
    to: p.toDay,
    step: p.step,
    buckets: buckets.map((b) => b.day),
    tasks,
    totalHours: sum(tasks.map((t) => t.hours)),
    hoursPoints: buckets.map((_, i) => sum(tasks.map((t) => (t.points[i] * t.minutes) / 60))),
    reminders,
    collected,
    calls,
    inbox,
  }
}

/** The first day anything the page counts was recorded, as 'YYYY-MM-DD' in the firm's time; null if nothing yet. */
export async function firstDay(db) {
  const at = (await db.query(
    `SELECT LEAST(
       (SELECT MIN(sent_at) FROM billing_reminders WHERE ${WENT_OUT} AND NOT simulated),
       (SELECT MIN(applied_at) FROM billing_import_jobs WHERE status = 'applied'),
       (SELECT MIN(sent_at) FROM weekly_digests WHERE status = 'sent'),
       (SELECT MIN(started_at) FROM rc_calls),
       (SELECT MIN(created_at) FROM submissions)) AS at`
  )).rows[0].at
  return at ? dayOf(db, at) : null
}

/** When the latest eImmigration report was applied (money collected is as of then); null if none. */
export async function lastImportAt(db) {
  return (await db.query("SELECT MAX(applied_at) AS at FROM billing_import_jobs WHERE status = 'applied'")).rows[0].at
}

export default { TASKS, loadSettings, saveSettings, periodsFor, periodFigures, firstDay, lastImportAt, dayStart, dayOf }
