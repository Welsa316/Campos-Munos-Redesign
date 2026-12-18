// The Results page (server/results/, docs/results.md) over a real Postgres:
// every count against seeded rows, including what must stay out of them
// (simulated sends, spam, a second recipient of the same digest, a report
// imported twice, calls outside the period), money collected from balance
// changes between reports, the period it is compared with, the hours
// estimate and its settings, and that only the administrator may open it.
// Synthetic people and 555-01xx numbers only.
//
// Own database: <TEST_DATABASE_URL's name>_results (created if missing; must
// contain "test"; the schema is dropped and rebuilt).
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { execFileSync } from 'child_process'
import pg from 'pg'
import pino from 'pino'
import { CLASSIFIER_VERSION } from './integrations/ringcentral/callEvidence.js'
import { firmInstant } from './reminders/dueTime.js'
import { summarizeMissed } from './integrations/ringcentral/callLog.js'
import { periodsFor, periodFigures, loadSettings, firstDay, stepFor, TASKS } from './results/figures.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const BASE_URL = process.env.TEST_DATABASE_URL || ''
const baseName = (() => { try { return new URL(BASE_URL).pathname.slice(1) } catch { return '' } })()
const SKIP = !BASE_URL ? 'set TEST_DATABASE_URL to run' : (!/test/i.test(baseName) ? 'TEST_DATABASE_URL must name a *test* database' : false)
const DB_NAME = `${baseName}_results`
const URL_ = (() => { try { const u = new URL(BASE_URL); u.pathname = `/${DB_NAME}`; return u.toString() } catch { return '' } })()

/** The instant the firm's clock reads h:mi on 'YYYY-MM-DD'. */
const at = (day, h = 0, mi = 0) => { const [y, m, d] = day.split('-').map(Number); return firmInstant(y, m, d, h, mi) }
// November 2026 in the firm's time.
const FROM = at('2026-11-01')
const TO = at('2026-12-01')

let db, server, base, adminId
const NOW = at('2026-12-17', 12)
const pw = {}

let seq = 0
const key = (p) => `${p}-${++seq}`

async function addClient(name) {
  return (await db.query('INSERT INTO billing_clients (display_name) VALUES ($1) RETURNING id', [name])).rows[0].id
}
async function addReminder({ client, state = 'sent', when, simulated = false, action = 'whatsapp', delivered = null, read = null }) {
  await db.query(
    `INSERT INTO billing_reminders (obligation_key, rule_key, client_id, action, state, simulated, sent_at, delivered_at, read_at, updated_at)
     VALUES ($1, 'due_in_3', $2, $3, $4, $5, $6, $7, $8, COALESCE($6, NOW()))`,
    [key('ob'), client, action, state, simulated, when, delivered, read]
  )
}
async function addImport({ reportDate, appliedAt, status = 'applied' }) {
  return (await db.query(
    `INSERT INTO billing_import_jobs (filename, file_sha256, file_size, status, report_type, report_date, applied_at)
     VALUES ('report.xlsx', $1, 100, $2, 'invoice_summary', $3, $4) RETURNING id`,
    [String(++seq).padStart(64, '0'), status, reportDate, status === 'applied' ? appliedAt : null]
  )).rows[0].id
}
async function addInvoice(client) {
  return (await db.query("INSERT INTO billing_invoices (external_invoice_id, client_id, status) VALUES ($1, $2, 'partial') RETURNING id",
    [key('inv'), client])).rows[0].id
}
/** What an import changed on an invoice: before (null: first seen) and after, as the importer records them. */
async function addRevision({ invoice, job, before, after }) {
  await db.query('INSERT INTO billing_invoice_revisions (invoice_id, import_job_id, before, after, changes) VALUES ($1, $2, $3, $4, $5)',
    [invoice, job, before ? JSON.stringify(before) : null, JSON.stringify(after), '[]'])
}
async function addCall({ when, number, direction = 'inbound', cls = 'answered' }) {
  const id = key('rs')
  const out = direction === 'outbound' ? 'connected' : cls === 'answered' ? 'answered' : cls === 'voicemail' ? 'voicemail' : 'missed'
  await db.query(
    `INSERT INTO rc_calls (rc_record_id, telephony_session_id, direction, started_at, outcome, counterpart_number, counterpart_key, scope,
            classification, classification_evidence, classifier_version, is_primary, is_internal, duration_seconds)
     VALUES ($1, $2, $3, $4, $5, $6, cm_phone_key($6), 'account', $7, $8, $9, TRUE, FALSE, 60)`,
    [id, `ts-${id}`, direction, when, out, number, direction === 'inbound' ? cls : null,
      direction === 'inbound' ? JSON.stringify({ offeredTo: [], notAnsweredBy: [] }) : null, CLASSIFIER_VERSION]
  )
}
async function addLead({ when, status = 'new', spam = null }) {
  return (await db.query(
    `INSERT INTO submissions (first_name, last_name, email, phone, message, status, spam_state, created_at)
     VALUES ('Ana', 'Prueba', $1, '504-555-0100', 'Mensaje de prueba', $2, $3, $4) RETURNING id`,
    [`${key('lead')}@example.test`, status, spam, when]
  )).rows[0].id
}

async function seed() {
  // --- payment reminders: three went out in November ---
  const x = await addClient('Cliente Uno')
  const y = await addClient('Cliente Dos')
  const z = await addClient('Cliente Tres')
  await addReminder({ client: x, state: 'sent', when: at('2026-11-10', 10) })
  await addReminder({ client: y, state: 'delivered', when: at('2026-11-10', 11), delivered: at('2026-11-10', 11, 1) })
  await addReminder({ client: z, state: 'read', when: at('2026-11-11', 10), delivered: at('2026-11-11', 10, 1), read: at('2026-11-11', 12) })
  // ...and these did not, or not in November, or not to a client
  await addReminder({ client: x, state: 'sent', when: at('2026-11-12', 10), simulated: true })
  await addReminder({ client: x, state: 'sent', when: at('2026-10-31', 23, 30) }) // the last half hour of October
  await addReminder({ client: y, state: 'sent', when: at('2026-11-12', 10), action: 'staff_followup' })
  await addReminder({ client: y, state: 'cancelled', when: null })
  await addReminder({ client: z, state: 'failed', when: null })
  await db.query("UPDATE billing_reminders SET updated_at = $1 WHERE state = 'failed'", [at('2026-11-12', 10)])

  // --- eImmigration reports: November 15 imported twice, October 20, December 1 ---
  const oct = await addImport({ reportDate: '2026-10-20', appliedAt: at('2026-10-20', 9) })
  const nov = await addImport({ reportDate: '2026-11-15', appliedAt: at('2026-11-15', 9) })
  const again = await addImport({ reportDate: '2026-11-15', appliedAt: at('2026-11-16', 9) }) // the same report, corrected
  await addImport({ reportDate: '2026-11-20', status: 'previewed' })
  await addImport({ reportDate: '2026-12-01', appliedAt: at('2026-12-01', 9) })

  // --- what those reports changed ---
  const a = await addInvoice(x)
  const b = await addInvoice(y)
  const v = await addInvoice(z)
  const n = await addInvoice(z)
  const e = await addInvoice(x)
  // a: paid went up 150.00, then the corrected import took 10.00 back: 140.00
  await addRevision({ invoice: a, job: nov, before: { paidCents: 10000, balanceCents: 40000 }, after: { paidCents: 25000, balanceCents: 25000 } })
  await addRevision({ invoice: a, job: again, before: { paidCents: 25000, balanceCents: 25000 }, after: { paidCents: 24000, balanceCents: 26000 } })
  // b: no paid figure on the report; the balance came down 50.00
  await addRevision({ invoice: b, job: nov, before: { paidCents: null, balanceCents: 8000 }, after: { paidCents: null, balanceCents: 3000 } })
  // v: voided, not paid
  await addRevision({ invoice: v, job: nov, before: { paidCents: null, balanceCents: 7000 }, after: { paidCents: null, balanceCents: 0, status: 'void' } })
  // n: first seen on this report: what it had paid before has no date
  await addRevision({ invoice: n, job: nov, before: null, after: { paidCents: 50000, balanceCents: 0 } })
  // e: paid in October
  await addRevision({ invoice: e, job: oct, before: { paidCents: 0, balanceCents: 9900 }, after: { paidCents: 9900, balanceCents: 0 } })

  // --- weekly digests: two weeks sent; one week went to two addresses ---
  await db.query(
    `INSERT INTO weekly_digests (period_start, period_end, status, recipient, sent_at) VALUES
       ('2026-10-30', '2026-11-05', 'sent', 'juan@example.test', $1),
       ('2026-10-30', '2026-11-05', 'sent', 'office@example.test', $1),
       ('2026-11-06', '2026-11-12', 'sent', 'juan@example.test', $2),
       ('2026-11-13', '2026-11-19', 'failed', 'juan@example.test', NULL)`,
    [at('2026-11-06', 7), at('2026-11-13', 7)]
  )

  // --- calls: the log reaches back before November ---
  await addCall({ when: at('2026-10-01', 10), number: '+15045550199', direction: 'outbound' })
  await addCall({ when: at('2026-11-02', 10), number: '+15045550111', cls: 'not_answered' }) // nobody called back
  await addCall({ when: at('2026-11-03', 11), number: '+15045550112', cls: 'voicemail' })
  await addCall({ when: at('2026-11-03', 12), number: '+15045550112', direction: 'outbound' }) // ...called back an hour later
  await addCall({ when: at('2026-11-04', 11), number: '+15045550113', cls: 'unknown' }) // no outcome: in no count
  await addCall({ when: at('2026-11-05', 10), number: '+15045550117', cls: 'not_answered' }) // marked handled, not called
  await db.query(
    `INSERT INTO rc_call_resolutions (call_key, created_by)
     SELECT call_key, $1 FROM rc_calls WHERE counterpart_number = '+15045550117'`, [adminId])
  await addCall({ when: at('2026-11-06', 10), number: null, cls: 'not_answered' }) // no number to call back
  await addCall({ when: at('2026-11-07', 12), number: '+15045550114' }) // Saturday, answered: after hours

  // --- website leads: three in November ---
  const lead = await addLead({ when: at('2026-11-02', 9) })
  await addLead({ when: at('2026-11-15', 9), status: 'contacted' })
  await addLead({ when: at('2026-11-30', 23, 59) }) // the last minute of November
  await addLead({ when: at('2026-11-16', 9), status: 'closed' }) // Spam
  await addLead({ when: at('2026-11-17', 9), spam: 'spam' }) // the vendor rules' spam
  await addLead({ when: TO }) // midnight: December

  // --- call-back reminders: two delivered (one of them by email and push) ---
  const fu = (await db.query(
    "INSERT INTO follow_up_reminders (target_kind, submission_id, assigned_to, due_at) VALUES ('submission', $1, $2, $3) RETURNING id",
    [lead, adminId, at('2026-11-03', 9)]
  )).rows[0].id
  for (const [cycle, channel, status] of [[0, 'email', 'sent'], [0, 'push', 'sent'], [1, 'email', 'sent'], [2, 'email', 'failed']]) {
    await db.query('INSERT INTO reminder_deliveries (reminder_id, cycle, channel, status, finished_at) VALUES ($1, $2, $3, $4, $5)',
      [fu, cycle, channel, status, at('2026-11-03', 9, cycle)])
  }

  // --- first messages to new leads: one sent ---
  for (const status of ['sent', 'failed']) {
    await db.query("INSERT INTO automation_messages (channel, purpose, to_key, idempotency_key, status, updated_at) VALUES ('sms', 'first_contact', '5045550100', $1, $2, $3)",
      [key('am'), status, at('2026-11-09', 10)])
  }

  // --- the inbox ---
  await db.query(
    `INSERT INTO whatsapp_events (event_key, kind, wa_message_id, from_wa_id, event_timestamp, payload) VALUES
       ('e1', 'message', 'w1', '15045550115', $1, '{}'), ('e2', 'status', 'w2', NULL, $1, '{}')`, [at('2026-11-04', 10)])
  const sms = (await db.query("INSERT INTO sms_conversations (phone_key, number) VALUES ('5045550116', '+15045550116') RETURNING id")).rows[0].id
  await db.query(
    `INSERT INTO sms_messages (conversation_id, direction, status, at, sent_by) VALUES
       ($1, 'in', 'received', $2, NULL), ($1, 'out', 'sent', $2, $3), ($1, 'out', 'failed', $2, $3)`, [sms, at('2026-11-04', 10), adminId])
  const wa = (await db.query("INSERT INTO wa_conversations (wa_id) VALUES ('15045550115') RETURNING id")).rows[0].id
  await db.query(
    `INSERT INTO wa_outbound_messages (conversation_id, body, idempotency_key, provider_mode, simulated, status, created_at) VALUES
       ($1, 'Hola', 'k1', 'meta', FALSE, 'sent', $2), ($1, 'Hola', 'k2', 'mock', TRUE, 'sent', $2)`, [wa, at('2026-11-04', 11)])
  await db.query('INSERT INTO replies (submission_id, body, sent_by, sent_at) VALUES ($1, $2, $3, $4)', [lead, 'Gracias', adminId, at('2026-11-02', 10)])
}

const login = async (email, password) => {
  const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) })
  const cookie = r.headers.get('set-cookie')
  assert.equal(r.status, 200)
  return cookie.split(';')[0]
}
const call = async (cookie, method, path, body) => {
  const r = await fetch(`${base}${path}`, {
    method, headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await r.text()
  return { status: r.status, json: text ? JSON.parse(text) : null }
}

before(async () => {
  if (SKIP) return
  process.env.JWT_SECRET = 'results-test-secret-0123456789abcdef'
  process.env.NODE_ENV = 'test'
  const admin = new pg.Client({ connectionString: BASE_URL })
  await admin.connect()
  if (!(await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [DB_NAME])).rowCount) await admin.query(`CREATE DATABASE "${DB_NAME}"`)
  await admin.end()
  const c = new pg.Client({ connectionString: URL_ })
  await c.connect()
  await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;')
  await c.end()
  process.env.DATABASE_URL = URL_
  const migrate = () => execFileSync(process.execPath, [join(__dirname, 'db', 'migrate.js')], { env: { ...process.env, LOG_LEVEL: 'silent' }, stdio: 'pipe' })
  migrate()
  migrate() // additive: a second run changes nothing
  db = new pg.Pool({ connectionString: URL_ })

  const staffCli = await import('./scripts/staff.js')
  const keep = (who) => (line) => { const m = /^[A-Za-z0-9_-]{24}$/.exec(line.trim().split('\n').pop()); if (m) pw[who] = m[0] }
  await staffCli.run(db, 'create', { email: 'dev@example.test', name: 'Dev', role: 'admin' }, keep('dev'))
  await staffCli.run(db, 'create', { email: 'manager@example.test', name: 'Manager', role: 'office_manager' }, keep('manager'))
  adminId = (await db.query("SELECT id FROM admin_users WHERE email = 'dev@example.test'")).rows[0].id
  await seed()

  const { createApp, addFallbackHandlers } = await import('./app.js')
  const app = addFallbackHandlers(createApp({ env: { NODE_ENV: 'test', JWT_SECRET: process.env.JWT_SECRET }, log: pino({ level: 'silent' }) }))
  server = app.listen(0)
  await new Promise((r) => server.once('listening', r))
  base = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  if (SKIP) return
  server?.closeAllConnections?.()
  server?.close()
  await db?.end()
  const { default: getPool } = await import('./db/pool.js')
  await getPool().end().catch(() => {})
})

const periods = (fromDay, toDay, now = NOW) => periodsFor(db, { fromDay, toDay, now })
const figures = async (p) => periodFigures(db, p, await loadSettings(db))
const november = async () => figures((await periods('2026-11-01', '2026-11-30')).current)
const countOf = (f, k) => f.tasks.find((t) => t.key === k).count

test('periods: a whole month against the month before; part of one against the same days; a span against the same length', { skip: SKIP }, async () => {
  const nov = await periods('2026-11-01', '2026-11-30')
  assert.equal(nov.current.from.getTime(), FROM.getTime())
  assert.equal(nov.current.to.getTime(), TO.getTime())
  assert.deepEqual([nov.previous.fromDay, nov.previous.toDay], ['2026-10-01', '2026-10-31'], 'all of October, though it is a day longer')
  assert.equal(nov.previous.to.getTime(), FROM.getTime())

  // December so far (to noon on the 17th) against November 1 to noon on the 17th
  const dec = await periods('2026-12-01', '2026-12-17')
  assert.equal(dec.current.to.getTime(), NOW.getTime(), 'cut at now')
  assert.equal(dec.previous.fromDay, '2026-11-01')
  assert.equal(dec.previous.toDay, '2026-11-17')
  assert.equal(dec.previous.to - dec.previous.from, dec.current.to - dec.current.from, 'the same length of time')

  const span = await periods('2026-11-20', '2026-12-05')
  assert.deepEqual([span.previous.fromDay, span.previous.toDay], ['2026-11-04', '2026-11-19'])
  assert.equal(span.previous.to.getTime(), span.current.from.getTime(), 'right before it')

  assert.deepEqual([stepFor('2026-11-01', '2026-11-30'), stepFor('2026-09-01', '2026-11-30'), stepFor('2026-01-01', '2026-12-31')], ['day', 'week', 'month'])
  const f = await november()
  assert.equal(f.buckets.length, 30)
  assert.equal(f.buckets[0], '2026-11-01')
})

test('each task is counted once, only for what really went out in the period', { skip: SKIP }, async () => {
  const f = await november()
  assert.deepEqual(Object.fromEntries(f.tasks.map((t) => [t.key, t.count])), {
    payment_reminder: 3, // sent, delivered and read; not simulated, not October, not a staff task
    report_import: 1, // the November 15 report, though imported twice; not the previewed one, not December's
    weekly_digest: 2, // two weeks, though one went to two addresses
    missed_call: 4, // office hours, proven not answered; not the unknown one
    follow_up_alert: 2, // one reminder by email and push is one
    auto_message: 1,
    lead_intake: 3, // not spam, not December; the last minute of November is in
  })
  const oct = await figures((await periods('2026-11-01', '2026-11-30')).previous)
  assert.equal(countOf(oct, 'payment_reminder'), 1, 'the last half hour of October')
  assert.equal(countOf(oct, 'report_import'), 1)
})

test('the hours are each count times its minutes, per bucket and in all', { skip: SKIP }, async () => {
  const f = await november()
  for (const t of f.tasks) {
    assert.equal(t.hours, (t.count * t.minutes) / 60, t.key)
    assert.equal(t.points.reduce((a, b) => a + b, 0), t.count, `${t.key}: the points add up to the count`)
  }
  // 3×5 + 1×60 + 2×45 + 4×3 + 2×2 + 1×3 + 3×3 minutes
  assert.equal(Math.round(f.totalHours * 60), 193)
  assert.equal(Math.round(f.hoursPoints.reduce((a, b) => a + b, 0) * 60), 193)
  assert.equal(Math.round(f.hoursPoints[14] * 60), 60 + 3, 'November 15: the report and a lead')
  assert.deepEqual(f.tasks.map((t) => t.key), TASKS.map((t) => t.key), 'in the page order')
})

test('money collected: what the reports say came in, netted per invoice, dated by the report', { skip: SKIP }, async () => {
  const { collected } = await november()
  // a: 150.00 in, 10.00 corrected away; b: 50.00 off the balance. Not the
  // voided invoice, not the one first seen, not October's.
  assert.deepEqual({ ...collected, points: undefined }, { cents: 19000, invoices: 2, clients: 2, reports: 1, points: undefined })
  assert.equal(collected.points[14], 19000, 'on the day of the report')
  assert.equal(collected.points.reduce((a, b) => a + b, 0), 19000)
  const oct = await figures((await periods('2026-11-01', '2026-11-30')).previous)
  assert.equal(oct.collected.cents, 9900)
})

test('payment reminders: delivered and read, failures, and what came in within a month of one', { skip: SKIP }, async () => {
  const { reminders } = await november()
  assert.deepEqual({ ...reminders, paidAfter: undefined, sentPoints: undefined },
    { sent: 3, delivered: 2, read: 1, clients: 3, failed: 1, deliveredRate: 2 / 3, paidAfter: undefined, sentPoints: undefined })
  // x and y paid on the report five days after; z's invoice was voided; x's October payment came before.
  assert.deepEqual(reminders.paidAfter, { days: 30, clients: 2, invoices: 2, cents: 19000 })
})

test('calls: called back by a call, marked handled, still waiting, after hours; matches the Calls page', { skip: SKIP }, async () => {
  const p = (await periods('2026-11-01', '2026-11-30')).current
  const { calls } = await figures(p)
  assert.deepEqual(
    { missed: calls.missed, withheld: calls.withheld, calledBack: calls.calledBack, handled: calls.handled, waiting: calls.waiting },
    { missed: 4, withheld: 1, calledBack: 1, handled: 1, waiting: 1 })
  assert.equal(calls.callBackRate, 1 / 3, 'of the three that could be called back, one was')
  assert.equal(calls.medianMinutesToCallBack, 60)
  assert.equal(calls.afterHours, 1)
  assert.equal(calls.calledBackPoints[2], 1, 'November 3')
  assert.equal(calls.complete, true)
  assert.equal(calls.waiting, (await summarizeMissed(db, { from: p.from, now: p.to })).notReturned, 'the Calls page’s "not called back"')
  const sept = await figures((await periods('2026-09-01', '2026-09-30')).current)
  assert.equal(sept.calls.complete, false, 'the log starts in October: September is not covered')
})

test('inbox: what came in and what staff sent, without simulated or failed sends', { skip: SKIP }, async () => {
  const { inbox } = await november()
  assert.deepEqual(inbox, { leads: 3, whatsappIn: 1, smsIn: 1, whatsappOut: 1, smsOut: 1, emailOut: 1 })
  assert.equal(await firstDay(db), '2026-10-01')
})

test('only the administrator opens Results or changes its settings; changes are logged', { skip: SKIP }, async () => {
  const dev = await login('dev@example.test', pw.dev)
  const manager = await login('manager@example.test', pw.manager)
  assert.equal((await call(manager, 'GET', '/api/results?from=2026-11-01&to=2026-11-30')).status, 403)
  assert.equal((await call(manager, 'PUT', '/api/results/settings', { minutes: { payment_reminder: 10 } })).status, 403)

  const r = await call(dev, 'GET', '/api/results?from=2026-11-01&to=2026-11-30')
  assert.equal(r.status, 200)
  assert.deepEqual([r.json.current.from, r.json.current.to, r.json.previous.from, r.json.previous.to], ['2026-11-01', '2026-11-30', '2026-10-01', '2026-10-31'])
  assert.equal(Math.round(r.json.current.totalHours * 60), 193)
  assert.deepEqual(r.json.settings, { minutes: Object.fromEntries(TASKS.map((t) => [t.key, t.minutes])), goalHours: 20 })
  assert.equal(r.json.since, '2026-10-01')
  assert.equal((await call(dev, 'GET', '/api/results?from=2026-11-30&to=2026-11-01')).status, 400)
  assert.equal((await call(dev, 'GET', '/api/results?from=2000-01-01&to=2026-11-01')).status, 400, 'more than ten years')

  for (const bad of [{}, { minutes: {} }, { minutes: { nope: 3 } }, { minutes: { payment_reminder: -1 } }, { minutes: { payment_reminder: 2.5 } },
    { minutes: { payment_reminder: '5' } }, { minutes: { payment_reminder: 601 } }, { goalHours: 0 }, { goalHours: 20.5 }, { goalHours: 601 }]) {
    assert.equal((await call(dev, 'PUT', '/api/results/settings', bad)).status, 400, JSON.stringify(bad))
  }
  const saved = await call(dev, 'PUT', '/api/results/settings', { minutes: { payment_reminder: 10 }, goalHours: 30 })
  assert.equal(saved.status, 200)
  assert.equal(saved.json.settings.minutes.payment_reminder, 10)
  assert.equal(saved.json.settings.minutes.report_import, 60, 'the rest keep their defaults')
  assert.equal(saved.json.settings.goalHours, 30)
  const after = await call(dev, 'GET', '/api/results?from=2026-11-01&to=2026-11-30')
  assert.equal(Math.round(after.json.current.totalHours * 60), 193 + 3 * 5, 'three reminders, five more minutes each')
  // The log is written as the response finishes.
  let logged = []
  for (let i = 0; i < 80 && !logged.length; i++) {
    logged = (await db.query("SELECT details FROM staff_activity WHERE action = 'results.settings_changed' AND outcome = 'ok'")).rows
    if (!logged.length) await new Promise((res) => setTimeout(res, 25))
  }
  assert.deepEqual(logged.map((l) => l.details), [{ tasks: 'payment_reminder', goalHours: 30 }])
  await db.query('DELETE FROM results_settings')
})
