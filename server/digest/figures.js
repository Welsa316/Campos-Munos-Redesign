// The weekly digest's figures (docs/weekly-digest.md): counts only, read from
// what the portal already stores. No name, number, address or message text
// leaves this module.
//
// Phone figures are the Calls page's own: the same SQL, the same rules, so a
// number here is the number staff see under the same label. Calls with no
// outcome recorded by RingCentral ('unknown') and calls ended by the phone
// system are in none of the portal's counts and in none of these.
//
// A figure the data cannot support is null, never zero:
//   phones             the call import has not succeeded since the week ended
//                      (or, for the latest week, in the last 24 hours), its
//                      last run was cut off before reading everything, or
//                      the call log does not reach back to the week's start
//   first-time callers the same, or the call log does not reach back
//                      FIRST_TIME_HISTORY_DAYS before the week: without a
//                      history, every caller would look new
//   texts              texts are not being read into the inbox, the last read
//                      was cut off, or the texts kept do not reach back to
//                      the week's start
//   new by text        the same, or the texts do not reach back
//                      FIRST_TIME_HISTORY_DAYS before the week, or the call
//                      log cannot say who had called before
import { businessHoursSql, EXCLUDED_SQL, UNANSWERED_SQL, summarizeMissed, callKpis, getSyncState } from '../integrations/ringcentral/callLog.js'
import { loadSettings } from '../automation/settings.js'
import { addBusinessDays } from '../automation/businessHours.js'
import { hiddenSql } from '../whatsapp/hiddenSql.js'
import { syncStatus as smsSyncStatus, HISTORY_DAYS as SMS_HISTORY_DAYS } from '../sms/inbox.js'
import { previousPeriods } from './period.js'

const DAY = 24 * 60 * 60 * 1000
export const FIRST_TIME_HISTORY_DAYS = 30
export const IMPORT_FRESH_MS = DAY
// A lead still New this many office days after it came in is "waiting".
export const WAITING_OFFICE_DAYS = 2
// How far back "waiting now" looks, like Needs attention.
export const WAITING_LOOKBACK_DAYS = 90
export const LEAD_STATUSES = Object.freeze(['new', 'contacted', 'no_response', 'scheduled', 'retained'])

// Spam is the portal's 'closed' status (shown as Spam), or the vendor rules' mark.
const NOT_SPAM = "s.status <> 'closed' AND s.spam_state IS DISTINCT FROM 'spam'"
const INCOMING = "c.direction = 'inbound' AND NOT c.is_internal AND c.is_primary"
// Answered, or proven not answered: the calls the portal counts.
const COUNTED = `(c.classification = 'answered' OR ${UNANSWERED_SQL('c.classification')})`

// Texts the digest counts: written by a person (not STOP, START or HELP),
// from a full phone number (not a short code), and not from a number kept
// out of the portal (a colleague's phone) or marked in Calls as needing no
// callback (spam, a verification service). m: sms_messages, c: sms_conversations.
const TEXT = `m.direction = 'in' AND m.kind = 'reply' AND length(c.phone_key) >= 10
  AND NOT ${hiddenSql('c.number')}
  AND NOT EXISTS (SELECT 1 FROM rc_ignored_numbers ig WHERE ig.counterpart_key = c.phone_key)`

const within = (p) => [p.start, p.end]

async function leadCount(db, period) {
  return (await db.query(`SELECT COUNT(*)::int AS n FROM submissions s WHERE s.created_at >= $1 AND s.created_at < $2 AND ${NOT_SPAM}`, within(period))).rows[0].n
}

/** This week's website leads, broken down. Values typed by outsiders (campaign tags) are returned as they are; the email escapes them. */
async function leadBreakdown(db, period) {
  const rows = (await db.query(
    `SELECT s.source, s.language, s.consultation_type, s.status, s.utm_source, s.utm_medium, s.utm_campaign
       FROM submissions s WHERE s.created_at >= $1 AND s.created_at < $2 AND ${NOT_SPAM}`, within(period)
  )).rows
  const tally = (key) => {
    const m = new Map()
    for (const r of rows) { const k = key(r); m.set(k, (m.get(k) || 0) + 1) }
    return m
  }
  const sorted = (m) => [...m.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
  const source = tally((r) => r.source)
  const language = tally((r) => (r.language === 'es' || r.language === 'en' ? r.language : 'unknown'))
  const status = tally((r) => r.status)
  // "youtube / paid_video · daca-nov", as a lead's page shows it; '' for no campaign link.
  const campaign = tally((r) => (r.utm_source || r.utm_campaign ? [[r.utm_source, r.utm_medium].filter(Boolean).join(' / '), r.utm_campaign].filter(Boolean).join(' · ') : ''))
  return {
    bySource: { contact: source.get('contact') || 0, chat: source.get('chat') || 0 },
    byLanguage: { es: language.get('es') || 0, en: language.get('en') || 0, unknown: language.get('unknown') || 0 },
    byType: sorted(tally((r) => r.consultation_type)).map(([key, count]) => ({ key, count })),
    // Named campaigns first, most leads first; "no campaign link" last.
    byCampaign: [...sorted(campaign).filter(([label]) => label), ...sorted(campaign).filter(([label]) => !label)].map(([label, count]) => ({ label: label || null, count })),
    byStatus: Object.fromEntries(LEAD_STATUSES.map((s) => [s, status.get(s) || 0])),
  }
}

/**
 * Outside numbers that reached the firm for the first time this week: an
 * incoming call the portal counts, from a number with no call in either
 * direction before the week, that is not an existing client, not a website
 * lead (those are counted as leads), not someone who had texted first (those
 * are counted as new by text), and not a number or call staff marked as
 * needing no callback. "Client" and "lead" as the portal knew them when the
 * week ended.
 */
async function firstTimeCallers(db, period) {
  return (await db.query(
    `SELECT COUNT(*)::int AS n FROM (
       SELECT c.counterpart_key
         FROM rc_calls c
        WHERE ${INCOMING} AND c.counterpart_key <> '' AND c.started_at >= $1 AND c.started_at < $2
          AND ${COUNTED} AND NOT ${EXCLUDED_SQL}
          AND NOT EXISTS (SELECT 1 FROM rc_calls p WHERE p.counterpart_key = c.counterpart_key AND p.started_at < $1 AND NOT p.is_internal)
          -- Someone who texted before they called reached the firm by text:
          -- counted there (newByText), not here as well.
          AND NOT EXISTS (SELECT 1 FROM sms_messages p JOIN sms_conversations sc ON sc.id = p.conversation_id
                           WHERE sc.phone_key = c.counterpart_key AND p.direction = 'in' AND p.kind = 'reply' AND p.at < c.started_at)
          -- Only what was on record by the end of the week, so a week's
          -- count does not shrink later when a caller becomes a client or
          -- writes in through the website.
          AND NOT EXISTS (SELECT 1 FROM billing_client_contacts cc JOIN billing_clients bc ON bc.id = cc.client_id
                           WHERE cm_phone_key(cc.phone_e164) = c.counterpart_key AND bc.created_at < $2)
          AND NOT EXISTS (SELECT 1 FROM submissions s WHERE cm_phone_key(s.phone) = c.counterpart_key AND s.created_at < $2)
        GROUP BY c.counterpart_key) x`, within(period)
  )).rows[0].n
}

/** Texts people sent the firm in the week, and how many numbers they came from. */
async function textCounts(db, period) {
  return (await db.query(
    `SELECT COUNT(*)::int AS received, COUNT(DISTINCT c.id)::int AS people
       FROM sms_messages m JOIN sms_conversations c ON c.id = m.conversation_id
      WHERE ${TEXT} AND m.at >= $1 AND m.at < $2`, within(period)
  )).rows[0]
}

/**
 * Numbers whose first contact with the firm was a text this week: nothing
 * had passed between them and the firm by text before it, they had never
 * called or been called before it, and they are not a client or a website
 * lead (as the portal knew them when the week ended). The mirror of
 * firstTimeCallers, so nobody is in both.
 */
async function newByText(db, period) {
  return (await db.query(
    `SELECT COUNT(*)::int AS n FROM (
       SELECT c.id, c.phone_key, MIN(m.at) AS first_at
         FROM sms_messages m JOIN sms_conversations c ON c.id = m.conversation_id
        WHERE ${TEXT} AND m.at >= $1 AND m.at < $2
        GROUP BY c.id, c.phone_key) t
      WHERE NOT EXISTS (SELECT 1 FROM sms_messages p WHERE p.conversation_id = t.id AND p.at < t.first_at)
        AND NOT EXISTS (SELECT 1 FROM rc_calls r WHERE r.counterpart_key = t.phone_key AND NOT r.is_internal AND r.started_at < t.first_at)
        AND NOT EXISTS (SELECT 1 FROM billing_client_contacts cc JOIN billing_clients bc ON bc.id = cc.client_id
                         WHERE cm_phone_key(cc.phone_e164) = t.phone_key AND bc.created_at < $2)
        AND NOT EXISTS (SELECT 1 FROM submissions s WHERE cm_phone_key(s.phone) = t.phone_key AND s.created_at < $2)`, within(period)
  )).rows[0].n
}

/** Answered in office hours, and what came in outside them. */
async function callCounts(db, period) {
  const hours = businessHoursSql('c.started_at')
  return (await db.query(
    `SELECT COUNT(*) FILTER (WHERE ${hours} AND c.classification = 'answered')::int AS answered,
            -- As the Calls page counts: a mark ("no callback needed") takes a
            -- call out of the unanswered counts, never out of answered.
            COUNT(*) FILTER (WHERE NOT ${hours} AND (c.classification = 'answered' OR (${UNANSWERED_SQL('c.classification')} AND NOT ${EXCLUDED_SQL})))::int AS after_hours,
            COUNT(*) FILTER (WHERE NOT ${hours} AND c.classification = 'voicemail' AND NOT ${EXCLUDED_SQL})::int AS after_hours_voicemail
       FROM rc_calls c
      WHERE ${INCOMING} AND c.started_at >= $1 AND c.started_at < $2`, within(period)
  )).rows[0]
}

/** What the call log can support for a week: { phones, firstTime }. */
function support(period, { importedAt, truncated, firstCallAt, now, latest }) {
  const imported = importedAt ? new Date(importedAt).getTime() : null
  const first = firstCallAt ? new Date(firstCallAt).getTime() : null
  // A run that was cut off left its oldest calls unread (it reads them again
  // next time): until one finishes, no week is known to be whole.
  const complete = !truncated && imported != null && imported >= period.end.getTime() && first != null && first <= period.start.getTime()
  const fresh = !latest || (imported != null && now.getTime() - imported <= IMPORT_FRESH_MS)
  const phones = complete && fresh
  return { phones, firstTime: phones && first <= period.start.getTime() - FIRST_TIME_HISTORY_DAYS * DAY }
}

/**
 * What the texts kept in the inbox can support for a week: { texts, newByText }.
 * `sms`: { okAt, truncated, firstCopiedAt }. The first read copied
 * SMS_HISTORY_DAYS of texts, so what is kept reaches back that far from the
 * first copy. newByText also needs the call log to say who had called before.
 */
function textSupport(period, { sms, now, latest }, callsKnown) {
  const ok = sms.okAt ? new Date(sms.okAt).getTime() : null
  const reach = sms.firstCopiedAt ? new Date(sms.firstCopiedAt).getTime() - SMS_HISTORY_DAYS * DAY : null
  const complete = !sms.truncated && ok != null && ok >= period.end.getTime() && reach != null && reach <= period.start.getTime()
  const fresh = !latest || (ok != null && now.getTime() - ok <= IMPORT_FRESH_MS)
  const texts = complete && fresh
  return { texts, newByText: texts && callsKnown && reach <= period.start.getTime() - FIRST_TIME_HISTORY_DAYS * DAY }
}

/**
 * One week's headline counts: { period, leads, firstTimeCallers, answered,
 * notAnswered, missed, counts, texts, newByText } (null where unsupported).
 */
async function weekBasics(db, period, ctx) {
  const can = support(period, ctx)
  const canText = textSupport(period, ctx, can.firstTime)
  const out = { period, leads: await leadCount(db, period), firstTimeCallers: null, answered: null, notAnswered: null, missed: null, counts: null, texts: null, newByText: null }
  if (can.phones) {
    // The dashboard's own count: proven not answered, in office hours, not
    // marked "no callback needed"; and how many of them nobody has returned.
    out.missed = await summarizeMissed(db, { now: period.end, from: period.start })
    out.counts = await callCounts(db, period)
    out.answered = out.counts.answered
    out.notAnswered = out.missed.total
    if (can.firstTime) out.firstTimeCallers = await firstTimeCallers(db, period)
  }
  if (canText.texts) out.texts = await textCounts(db, period)
  if (canText.newByText) out.newByText = await newByText(db, period)
  return out
}

/** Website leads nobody has moved out of New, WAITING_OFFICE_DAYS office days after they came in. */
async function waitingLeads(db, now, hours) {
  const rows = (await db.query(
    `SELECT s.created_at FROM submissions s
      WHERE s.status = 'new' AND NOT s.is_archived AND s.spam_state IS DISTINCT FROM 'spam'
        AND s.created_at >= $1 AND s.created_at < $2`,
    [new Date(now.getTime() - WAITING_LOOKBACK_DAYS * DAY), now]
  )).rows
  return rows.filter((r) => addBusinessDays(r.created_at, WAITING_OFFICE_DAYS, hours).getTime() <= now.getTime()).length
}

const mean = (xs) => (xs.length && xs.every((x) => x != null) ? xs.reduce((a, b) => a + b, 0) / xs.length : null)

/**
 * Everything the digest for `period` says, as of `now`.
 *   leads     { total, previous, average4, bySource, byLanguage, byType, byCampaign, byStatus }
 *   callers   { firstTime, previous, average4 }           (null where unsupported)
 *   phones    { answered, notAnswered, notCalledBack, afterHours, afterHoursVoicemail } | null
 *   phonesStale  the call log cannot support this week's phone figures
 *   texts     { received, people, newByText, previous, average4 } | null
 *             newByText: numbers whose first contact was a text (null where unsupported)
 *   textsState  'ok', 'stale' (texts are read but this week's cannot be
 *             supported), or 'never' (texts have never been read into the
 *             inbox: the digest then says nothing about them)
 *   waiting   { leads, callers }                            (callers null when stale)
 *   history   the four latest weeks, this one first: { period, leads, firstTimeCallers, answered, notAnswered }
 */
export async function weekFigures(db, { period, now = new Date() }) {
  const [sync, firstCall, settings, smsSync, firstText] = await Promise.all([
    getSyncState(db),
    db.query('SELECT MIN(started_at) AS at FROM rc_calls'),
    loadSettings(db),
    smsSyncStatus(db, now),
    db.query('SELECT MIN(created_at) AS at FROM sms_messages'),
  ])
  const sms = { okAt: smsSync.lastOkAt, truncated: smsSync.truncated, firstCopiedAt: firstText.rows[0].at }
  const ctx = { importedAt: sync.lastSuccessAt, truncated: Boolean(sync.truncated), firstCallAt: firstCall.rows[0].at, sms, now }
  const weeks = []
  for (const [i, p] of [period, ...previousPeriods(period, 4)].entries()) weeks.push(await weekBasics(db, p, { ...ctx, latest: i === 0 }))
  const [current, ...before] = weeks
  const breakdown = await leadBreakdown(db, period)
  const fresh = current.counts != null
  return {
    period,
    leads: { total: current.leads, previous: before[0].leads, average4: mean(before.map((w) => w.leads)), ...breakdown },
    callers: { firstTime: current.firstTimeCallers, previous: before[0].firstTimeCallers, average4: mean(before.map((w) => w.firstTimeCallers)) },
    phones: fresh
      ? { answered: current.answered, notAnswered: current.notAnswered, notCalledBack: current.missed.notReturned, afterHours: current.counts.after_hours, afterHoursVoicemail: current.counts.after_hours_voicemail }
      : null,
    phonesStale: !fresh,
    texts: current.texts
      ? { received: current.texts.received, people: current.texts.people, newByText: current.newByText, previous: before[0].newByText, average4: mean(before.map((w) => w.newByText)) }
      : null,
    textsState: current.texts ? 'ok' : sms.okAt ? 'stale' : 'never',
    waiting: {
      leads: await waitingLeads(db, now, settings.hours),
      // The Calls page's own "Needs attention": people waiting for a call back.
      callers: fresh ? (await callKpis(db, { now })).needsAttention : null,
    },
    history: weeks.slice(0, 4).map((w) => ({ period: w.period, leads: w.leads, firstTimeCallers: w.firstTimeCallers, answered: w.answered, notAnswered: w.notAnswered })),
  }
}

export default { weekFigures }
