// The weekly digest (server/digest/, docs/weekly-digest.md) over a real
// Postgres: every figure against seeded leads and calls, what is held back
// when the call log cannot support it, sent once, retried, and who may
// receive it. Nothing real is sent: the mailer is a recorder. Synthetic
// people and 555-01xx numbers only.
//
// Own database: <TEST_DATABASE_URL's name>_digest (created if missing; must
// contain "test"; the schema is dropped and rebuilt).
//
// The clock is fixed: Friday Dec 4, 2026, 7:00 AM in New Orleans. Nothing
// the digest reads looks at the database's own clock.
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { execFileSync } from 'child_process'
import pg from 'pg'
import pino from 'pino'
import { CLASSIFIER_VERSION } from './integrations/ringcentral/callEvidence.js'
import { firmInstant } from './reminders/dueTime.js'
import { dueDigest, previousPeriods } from './digest/period.js'
import { weekFigures } from './digest/figures.js'
import { runWeeklyDigest, digestStatus, MAX_ATTEMPTS } from './digest/worker.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const BASE_URL = process.env.TEST_DATABASE_URL || ''
const baseName = (() => { try { return new URL(BASE_URL).pathname.slice(1) } catch { return '' } })()
const SKIP = !BASE_URL ? 'set TEST_DATABASE_URL to run' : (!/test/i.test(baseName) ? 'TEST_DATABASE_URL must name a *test* database' : false)
const DB_NAME = `${baseName}_digest`
const URL_ = (() => { try { const u = new URL(BASE_URL); u.pathname = `/${DB_NAME}`; return u.toString() } catch { return '' } })()

/** The instant the firm's clock reads h:mi on 'YYYY-MM-DD'. */
const at = (day, h = 0, mi = 0) => { const [y, m, d] = day.split('-').map(Number); return firmInstant(y, m, d, h, mi) }
const MIN = 60 * 1000
const NOW = at('2026-12-04', 7)
const PERIOD = dueDigest(NOW).period // Fri Nov 27 to Thu Dec 3
const [P1, P2, , P4] = previousPeriods(PERIOD, 4)

// "Production" only inside this object: it is what lets an email leave.
const ON = { NODE_ENV: 'production', WEEKLY_DIGEST_ENABLED: 'true', PORTAL_URL: 'https://portal.example.test' }

// Email, behaving like Resend: a repeated idempotency key with the same
// email is not sent again and answers as the first did; the same key with a
// different email is refused. `sent` is what really went out.
// A queued answer replaces the provider's; { lost: true } means the provider
// took the email and its answer never arrived.
const mail = { sent: [], calls: [], keys: new Map(), queue: [] }
const payload = (m) => JSON.stringify([m.to, m.subject, m.html, m.text, m.attachments])
function accept(msg) {
  const seen = mail.keys.get(msg.idempotencyKey)
  if (seen) return seen.payload === payload(msg) ? { ok: true, id: seen.id } : { ok: false, error: 'invalid_idempotent_request: this key was used with a different email', transient: false }
  const id = `em_${mail.sent.length + 1}`
  mail.keys.set(msg.idempotencyKey, { id, payload: payload(msg) })
  mail.sent.push(msg)
  return { ok: true, id }
}
const mailer = {
  async send(msg) {
    mail.calls.push(msg)
    const next = mail.queue.shift()
    if (next?.lost) { accept(msg); return { ok: false, error: 'timeout', transient: true } }
    return next || accept(msg)
  },
}

let db, server, base, staffCli
const pw = {}

let n = 0
async function addLead({ when, source = 'contact', language = 'es', type = 'other', status = 'new', phone = null, archived = false, spam = null, utm = {}, first = 'Ana' }) {
  n++
  return (await db.query(
    `INSERT INTO submissions (first_name, last_name, email, phone, message, source, language, consultation_type, status, is_archived, spam_state, utm_source, utm_medium, utm_campaign, created_at)
     VALUES ($1, 'Prueba', $2, $3, 'Mensaje privado de prueba', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
    [first, `lead${n}@example.test`, phone || `504-555-01${String(n).padStart(2, '0')}`, source, language, type, status, archived, spam, utm.source || null, utm.medium || null, utm.campaign || null, when]
  )).rows[0].id
}

let seq = 0
async function addCall({ when, number, direction = 'inbound', cls = 'answered', outcome = null, internal = false, primary = true }) {
  const id = `dg-${++seq}`
  const out = outcome || (direction === 'outbound' ? 'connected' : cls === 'answered' ? 'answered' : cls === 'voicemail' ? 'voicemail' : 'missed')
  return Number((await db.query(
    `INSERT INTO rc_calls (rc_record_id, telephony_session_id, direction, started_at, outcome, counterpart_number, counterpart_key, scope,
            classification, classification_evidence, classifier_version, is_primary, is_internal, duration_seconds)
     VALUES ($1, $2, $3, $4, $5, $6, cm_phone_key($6), 'account', $7, $8, $9, $10, $11, 120) RETURNING id`,
    [id, `ts-${id}`, direction, when, out, number, direction === 'inbound' ? cls : null,
      direction === 'inbound' ? JSON.stringify({ offeredTo: [], notAnsweredBy: [] }) : null, CLASSIFIER_VERSION, primary, internal]
  )).rows[0].id)
}
const imported = (when) => db.query(
  `INSERT INTO rc_call_sync_state (key, last_success_at, last_run_at) VALUES ('ringcentral', $1, $1)
   ON CONFLICT (key) DO UPDATE SET last_success_at = $1, last_run_at = $1`, [when])

const A = '+15045550111', B = '+15045550112', C = '+15045550113', D = '+15045550114', E = '+15045550115', F = '+15045550116'
const G = '+15045550117', H = '+15045550118', I = '+15045550119', J = '+15045550120', K = '+15045550121', LEAD_PHONE = '+15045550122'

/** One full week of leads and calls, with a history before it. */
async function seed() {
  await db.query('TRUNCATE submissions, rc_calls, rc_call_sync_state, rc_ignored_numbers, billing_clients, weekly_digests, staff_activity, sms_conversations RESTART IDENTITY CASCADE')
  await db.query("DELETE FROM automation_state WHERE key = 'sms_inbox'")
  await db.query('DELETE FROM wa_hidden_numbers')
  mail.sent.length = 0; mail.calls.length = 0; mail.keys.clear(); mail.queue.length = 0

  // --- website leads, this week: six that count ---
  await addLead({ when: PERIOD.start, type: 'asilo', status: 'no_response' }) // the first instant of the week is in it
  await addLead({ when: at('2026-11-30', 10), type: 'asilo', status: 'new' }) // New for more than two office days by Friday
  await addLead({ when: at('2026-12-01', 9), source: 'chat', language: 'en', type: 'greenCard', status: 'contacted', phone: LEAD_PHONE, utm: { source: 'youtube', medium: 'paid_video', campaign: 'daca-nov' } })
  await addLead({ when: at('2026-12-02', 14), type: 'asilo', status: 'scheduled', utm: { source: 'youtube', medium: 'paid_video', campaign: 'daca-nov' } })
  await addLead({ when: at('2026-12-03', 16), language: null, type: 'other', status: 'new', spam: 'possible' }) // only possibly a vendor: still a lead; not waiting yet
  await addLead({ when: at('2026-12-02', 8), type: 'daca', status: 'contacted', archived: true, utm: { source: 'google', campaign: 'brand' } }) // archived, not spam
  // ...and three that do not
  await addLead({ when: at('2026-12-01', 11), status: 'closed' }) // Spam
  await addLead({ when: at('2026-12-01', 12), status: 'closed', spam: 'spam', archived: true }) // the vendor rules' spam
  await addLead({ when: PERIOD.end, type: 'tps' }) // midnight on Friday belongs to next week
  // --- earlier weeks: 2, 1, 0, 1 ---
  await addLead({ when: at('2026-11-23', 10), status: 'new' }) // still New a week on: waiting
  await addLead({ when: at('2026-11-24', 10), status: 'retained' })
  await addLead({ when: at('2026-11-16', 10), status: 'contacted' })
  await addLead({ when: at('2026-11-02', 10), status: 'contacted' })
  await addLead({ when: at('2026-08-20', 10), status: 'new' }) // New, but older than the 90 days "waiting" looks back

  // --- the call log goes back far enough, and was imported ten minutes ago ---
  await addCall({ when: at('2026-09-01', 10), number: '+15045550199', direction: 'outbound' })
  await imported(new Date(NOW.getTime() - 10 * MIN))
  const client = (await db.query("INSERT INTO billing_clients (display_name, created_at) VALUES ('Carmen Ejemplo', $1) RETURNING id", [at('2026-10-01', 9)])).rows[0].id
  await db.query('INSERT INTO billing_client_contacts (client_id, phone_e164) VALUES ($1, $2)', [client, G])
  await db.query("INSERT INTO rc_ignored_numbers (counterpart_key, number, reason) VALUES (cm_phone_key($1), $1, 'spam')", [F])
  await addCall({ when: at('2026-10-15', 10), number: H }) // H has called before

  // --- this week, office hours (Monday Nov 30) ---
  const a = await addCall({ when: at('2026-11-30', 10), number: A }) // answered; a new number
  await addCall({ when: at('2026-11-30', 10, 1), number: A, primary: false }) // a second record of the same call
  await addCall({ when: at('2026-11-30', 11), number: B, cls: 'not_answered' }) // nobody called back
  await addCall({ when: at('2026-11-30', 12), number: C, cls: 'voicemail' })
  await addCall({ when: at('2026-11-30', 13), number: C, direction: 'outbound' }) // ...and was called back
  await addCall({ when: at('2026-11-30', 14), number: D, cls: 'unknown' }) // no outcome recorded: in no figure
  await addCall({ when: at('2026-11-30', 14, 5), number: E, cls: 'system' }) // ended by the phone system: in no figure
  await addCall({ when: at('2026-11-30', 14, 10), number: F, cls: 'not_answered' }) // a number staff marked spam
  await addCall({ when: at('2026-11-30', 15), number: G }) // an existing client
  await addCall({ when: at('2026-11-30', 15, 5), number: LEAD_PHONE }) // this week's website lead: counted as a lead
  await addCall({ when: at('2026-11-30', 15, 10), number: H }) // a returning caller
  await addCall({ when: at('2026-11-30', 15, 15), number: '+15045550190', internal: true }) // between extensions
  await addCall({ when: at('2026-11-30', 16), number: '', cls: 'caller_hung_up' }) // withheld: cannot be called back
  // --- this week, outside office hours ---
  await addCall({ when: at('2026-11-28', 20), number: I, cls: 'voicemail' }) // Saturday night
  await addCall({ when: at('2026-11-29', 12), number: A }) // Sunday, answered
  await addCall({ when: at('2026-11-29', 13), number: D, cls: 'unknown' })
  // --- after the week ended, before the email went out ---
  await addCall({ when: at('2026-12-04', 0, 30), number: J, cls: 'not_answered' })
  // --- last week: a returning caller and a new one ---
  await addCall({ when: at('2026-11-24', 10), number: H })
  await addCall({ when: at('2026-11-24', 11), number: K })
  return { a }
}

before(async () => {
  if (SKIP) return
  process.env.JWT_SECRET = 'digest-test-secret-0123456789abcdef'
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

  staffCli = await import('./scripts/staff.js')
  const keep = (who) => (line) => { const m = /^[A-Za-z0-9_-]{24}$/.exec(line.trim().split('\n').pop()); if (m) pw[who] = m[0] }
  await staffCli.run(db, 'create', { email: 'dev@example.test', name: 'Dev', role: 'admin' }, keep('dev'))
  await staffCli.run(db, 'create', { email: 'yoletty@example.test', name: 'Yoletty', role: 'front_desk' }, keep('front'))

  const { createApp, addFallbackHandlers } = await import('./app.js')
  // The allowlist is what lets the test send reach the administrator outside production.
  const env = { NODE_ENV: 'test', JWT_SECRET: process.env.JWT_SECRET, REMINDER_EMAIL_ALLOWLIST: 'dev@example.test', PORTAL_URL: 'https://portal.example.test' }
  const app = addFallbackHandlers(createApp({ env, log: pino({ level: 'silent' }), digestMailer: mailer }))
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

beforeEach(async () => { if (!SKIP) await seed() })

const figures = (o = {}) => weekFigures(db, { period: PERIOD, now: NOW, ...o })
const rows = async () => (await db.query("SELECT to_char(period_start, 'YYYY-MM-DD') AS week, to_char(period_end, 'YYYY-MM-DD') AS last_day, status, attempts, recipient, provider_id, error FROM weekly_digests ORDER BY period_start, recipient")).rows
const events = async () => (await db.query("SELECT action, outcome, details FROM staff_activity WHERE source = 'system' ORDER BY id")).rows
// A run with the recipients this environment gives (Juan and the office, by default).
const runAll = (now = NOW, env = {}, deps = {}) => runWeeklyDigest(db, { env: { ...ON, ...env }, mailer, now, ...deps })
// A run to one person (Juan unless the test names someone else), answered as
// that one recipient's result: what most of these tests are about.
const run = async (now = NOW, env = {}, deps = {}) => {
  const r = await runAll(now, { WEEKLY_DIGEST_TO: 'juan@camulaw.com', ...env }, deps)
  if (!r.results) return r
  const { recipient: _who, ...result } = r.results[0]
  return result
}
// The card's state for one recipient, flattened.
const statusFor = async (opts, who = 'juan@camulaw.com') => {
  const st = await digestStatus(db, opts)
  const r = st.recipients.find((x) => x.address === who)
  return { ...st, recipient: r?.address ?? null, canSend: r?.canSend, last: r?.last ?? null }
}

// --- the figures ----------------------------------------------------------------------

test('website leads: the week’s own, without spam, beside the weeks before', { skip: SKIP }, async () => {
  const { leads } = await figures()
  assert.equal(leads.total, 6)
  assert.equal(leads.previous, 2)
  assert.equal(leads.average4, 1, 'the four weeks before: 2, 1, 0 and 1')
  assert.deepEqual(leads.bySource, { contact: 5, chat: 1 })
  assert.deepEqual(leads.byLanguage, { es: 4, en: 1, unknown: 1 })
  assert.deepEqual(leads.byType, [{ key: 'asilo', count: 3 }, { key: 'daca', count: 1 }, { key: 'greenCard', count: 1 }, { key: 'other', count: 1 }])
  assert.deepEqual(leads.byCampaign, [{ label: 'youtube / paid_video · daca-nov', count: 2 }, { label: 'google · brand', count: 1 }, { label: null, count: 3 }])
  assert.deepEqual(leads.byStatus, { new: 2, contacted: 2, no_response: 1, scheduled: 1, retained: 0 })
  assert.equal(Object.values(leads.byStatus).reduce((a, b) => a + b, 0), leads.total, 'every lead is under one status')
})

test('phones: the Calls page’s own counts, and nothing for a call with no recorded outcome', { skip: SKIP }, async () => {
  const f = await figures()
  assert.deepEqual(f.phones, {
    answered: 4, // A, the client, the lead, the returning caller; not the second record of A's call, not the internal one
    notAnswered: 3, // B, C's voicemail, the withheld hang-up; not the spam number, not 'unknown', not 'system'
    notCalledBack: 1, // B. C was called back; a withheld number cannot be
    afterHours: 2, // the Saturday voicemail and Sunday's answered call; not the 'unknown' one
    afterHoursVoicemail: 1,
  })
  assert.equal(f.phonesStale, false)
  // The same rules as the portal: taking the 'unknown' and 'system' calls away changes nothing.
  await db.query("DELETE FROM rc_calls WHERE classification IN ('unknown', 'system')")
  assert.deepEqual((await figures()).phones, f.phones)
  // A mark on a number ("no callback needed") takes its calls out of the
  // unanswered counts, never out of answered, in office hours or outside them.
  await addCall({ when: at('2026-12-01', 10), number: F })
  await addCall({ when: at('2026-11-29', 14), number: F })
  await addCall({ when: at('2026-11-29', 15), number: F, cls: 'voicemail' })
  assert.deepEqual((await figures()).phones, { ...f.phones, answered: 5, afterHours: 3 })
  // A call that never rang (it ended at the phone system before any phone was
  // offered it) is nobody's missed call: in office hours or outside them it
  // is in no figure, and its number is not a first-time caller (next test).
  await addCall({ when: at('2026-12-01', 11), number: '+15045550188', cls: 'ended_before_ringing' })
  await addCall({ when: at('2026-11-29', 16), number: '+15045550188', cls: 'ended_before_ringing' })
  assert.deepEqual((await figures()).phones, { ...f.phones, answered: 5, afterHours: 3 })
})

test('first-time callers: new numbers only, and nobody counted twice', { skip: SKIP }, async () => {
  const f = await figures()
  // A, B, C and the Saturday voicemail. Not: the 'unknown' or 'system' caller, the spam number, the client, the
  // website lead (already counted as a lead), the returning caller, the withheld number, the caller after the week ended.
  assert.equal(f.callers.firstTime, 4)
  assert.equal(f.callers.previous, 1, 'last week: K was new, H had called in October')
  assert.equal(f.callers.average4, 0.25)
  // A number the firm had already called is not new.
  await addCall({ when: at('2026-11-20', 10), number: B, direction: 'outbound' })
  assert.equal((await figures()).callers.firstTime, 3)
  // A caller who then writes in through the website is a website lead, not a first-time caller as well.
  await addLead({ when: at('2026-12-03', 9), phone: '(504) 555-0111' })
  assert.equal((await figures()).callers.firstTime, 2)
  // But a week's count is what was true when it ended: writing in, or becoming
  // a client, the week after does not take a caller back out of it.
  await addLead({ when: at('2026-12-04', 0, 10), phone: C })
  const later = (await db.query("INSERT INTO billing_clients (display_name, created_at) VALUES ('Irene Ejemplo', $1) RETURNING id", [at('2026-12-04', 6)])).rows[0].id
  await db.query('INSERT INTO billing_client_contacts (client_id, phone_e164) VALUES ($1, $2)', [later, I])
  assert.equal((await figures()).callers.firstTime, 2)
})

test('who is waiting now: old New leads, and the Calls page’s Needs attention', { skip: SKIP }, async () => {
  const f = await figures()
  assert.equal(f.waiting.leads, 2, 'Monday’s lead and last week’s; not Thursday afternoon’s, not one from August')
  assert.equal(f.waiting.callers, 3, 'B, the Saturday voicemail, and the caller after midnight: one per person waiting')
  // A second missed call from B is the same person waiting.
  await addCall({ when: at('2026-12-01', 10), number: B, cls: 'not_answered' })
  assert.equal((await figures()).waiting.callers, 3)
  // Once someone moves the lead on, it is not waiting.
  await db.query("UPDATE submissions SET status = 'contacted' WHERE status = 'new' AND created_at < $1", [at('2026-12-03', 0)])
  assert.equal((await figures()).waiting.leads, 0)
})

test('the last four weeks, this one first', { skip: SKIP }, async () => {
  const { history } = await figures()
  assert.deepEqual(history.map((w) => [w.period.key, w.leads, w.firstTimeCallers, w.answered, w.notAnswered]), [
    ['2026-11-27', 6, 4, 4, 3],
    ['2026-11-20', 2, 1, 2, 0],
    ['2026-11-13', 1, 0, 0, 0],
    ['2026-11-06', 0, 0, 0, 0],
  ])
})

test('a call log that has not updated: phone figures are held back, not shown as zero', { skip: SKIP }, async () => {
  await imported(new Date(NOW.getTime() - 2 * 24 * 60 * MIN)) // last imported on Wednesday morning
  const f = await figures()
  assert.equal(f.phones, null)
  assert.equal(f.phonesStale, true)
  assert.equal(f.callers.firstTime, null)
  assert.equal(f.waiting.callers, null)
  assert.equal(f.leads.total, 6, 'website leads do not depend on the call log')
  assert.equal(f.waiting.leads, 2)
  // A week the import had finished with is still shown.
  assert.deepEqual(f.history.map((w) => [w.answered, w.notAnswered]), [[null, null], [2, 0], [0, 0], [0, 0]])
  // Imported a moment ago, but the run was cut off before it had read everything.
  await imported(new Date(NOW.getTime() - MIN))
  assert.equal((await figures()).phones.answered, 4)
  await db.query('UPDATE rc_call_sync_state SET last_truncated = TRUE')
  assert.equal((await figures()).phones, null)
  assert.deepEqual((await figures()).history.map((w) => w.answered), [null, null, null, null])
  // Never imported at all: nothing about phones, for any week.
  await db.query('DELETE FROM rc_call_sync_state')
  assert.deepEqual((await figures()).history.map((w) => w.answered), [null, null, null, null])
})

test('a young call log: no first-time callers without a history, no week it does not cover', { skip: SKIP }, async () => {
  await db.query('DELETE FROM rc_calls WHERE started_at < $1', [at('2026-11-23', 0)]) // the log now starts on Nov 24
  const f = await figures()
  assert.equal(f.callers.firstTime, null, 'every caller would look new')
  assert.equal(f.phones.answered, 4, 'the week itself is covered')
  assert.deepEqual(f.history.map((w) => [w.firstTimeCallers, w.answered]), [[null, 4], [null, null], [null, null], [null, null]])
  assert.equal(f.callers.previous, null)
  assert.equal(f.callers.average4, null)
  // 30 days of history before the week is enough.
  await addCall({ when: new Date(PERIOD.start.getTime() - 30 * 24 * 60 * MIN), number: '+15045550198', direction: 'outbound' })
  assert.equal((await figures()).callers.firstTime, 4)
  assert.equal(P4.key, '2026-10-30')
  assert.equal(P2.key, '2026-11-13')
  assert.equal(P1.key, '2026-11-20')
})

// --- sending ---------------------------------------------------------------------------

test('off unless switched on, and only on Friday morning', { skip: SKIP }, async () => {
  assert.deepEqual(await run(NOW, { WEEKLY_DIGEST_ENABLED: '' }), { status: 'off' })
  assert.deepEqual(await run(NOW, { WEEKLY_DIGEST_ENABLED: 'yes' }), { status: 'off' }, 'only exactly "true"')
  assert.deepEqual(await run(at('2026-12-03', 12)), { status: 'not_due' })
  assert.deepEqual(await run(at('2026-12-04', 6, 59)), { status: 'not_due' })
  assert.equal(mail.calls.length, 0)
  assert.deepEqual(await rows(), [])
})

test('sent to Juan once, however many times it runs, with the week’s figures and nobody’s details', { skip: SKIP }, async () => {
  assert.deepEqual(await run(), { status: 'sent', week: '2026-11-27' })
  assert.deepEqual(await run(new Date(NOW.getTime() + 5 * MIN)), { status: 'already', week: '2026-11-27' })
  assert.deepEqual(await run(at('2026-12-04', 15)), { status: 'already', week: '2026-11-27' })
  assert.equal(mail.calls.length, 1, 'the provider was called once')
  const [msg] = mail.sent
  assert.equal(msg.to, 'juan@camulaw.com')
  assert.equal(msg.subject, 'Campos Muños — Weekly digest, Nov 27 – Dec 3')
  assert.equal(msg.idempotencyKey, 'weekly-digest:2026-11-27:juan@camulaw.com')
  assert.match(msg.text, /Website leads 6 \(last week 2 · 4-week average 1\)/)
  assert.match(msg.text, /First-time callers 4/)
  assert.match(msg.text, /Answered 4\n\s+Not answered 3\n\s+Not called back 1/)
  assert.match(msg.text, /Needs attention 3/)
  assert.match(msg.text, /Asylum 3/)
  assert.match(msg.text, /youtube \/ paid_video · daca-nov 2/)
  // The four charts go with it, each shown in the HTML by its cid.
  assert.deepEqual(msg.attachments.map((a) => a.filename), ['leads.png', 'first-time-callers.png', 'answered.png', 'not-answered.png'])
  for (const a of msg.attachments) {
    assert.equal(a.contentType, 'image/png')
    assert.ok(Buffer.from(a.content, 'base64').subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), `${a.filename} is a PNG`)
    assert.ok(msg.html.includes(`src="cid:${a.inlineContentId}"`), `${a.filename} is in the email`)
  }
  // Counts only: no name, address, number or message of anyone seeded.
  for (const body of [msg.html, msg.text]) {
    assert.doesNotMatch(body, /Prueba|Ana|Carmen|Ejemplo|@example\.test|Mensaje privado|555/)
  }
  assert.deepEqual(await rows(), [{ week: '2026-11-27', last_day: '2026-12-03', status: 'sent', attempts: 1, recipient: 'juan@camulaw.com', provider_id: 'em_1', error: null }])
  assert.deepEqual(await events(), [{ action: 'digest.sent', outcome: 'ok', details: { week: '2026-11-27' } }])
})

test('two instances at 7:00 send one email', { skip: SKIP }, async () => {
  const results = await Promise.all([run(), run(), run()])
  assert.deepEqual(results.map((r) => r.status).sort(), ['already', 'already', 'sent'])
  assert.equal(mail.calls.length, 1)
})

test('a failure that may pass is tried again later; one that will not is not', { skip: SKIP }, async () => {
  mail.queue.push({ ok: false, error: 'rate_limit_exceeded: slow down', transient: true })
  const first = await run()
  assert.equal(first.status, 'failed')
  assert.equal(first.final, false)
  assert.equal((await run(new Date(NOW.getTime() + 5 * MIN))).status, 'already', 'not again within ten minutes')
  assert.equal((await run(new Date(NOW.getTime() + 11 * MIN))).status, 'sent')
  assert.deepEqual((await rows()).map((r) => [r.status, r.attempts, r.error]), [['sent', 2, null]])
  assert.deepEqual((await events()).map((e) => e.action), ['digest.sent'], 'a failure that was retried is not a line in the log')

  await seed()
  mail.queue.push({ ok: false, error: 'validation_error: the domain is not verified', transient: false })
  const refused = await run()
  assert.equal(refused.status, 'failed')
  assert.equal(refused.final, true)
  assert.equal((await run(new Date(NOW.getTime() + 60 * MIN))).status, 'already')
  assert.equal(mail.calls.length, 1)
  assert.deepEqual((await rows()).map((r) => [r.status, r.attempts]), [['failed', MAX_ATTEMPTS]])
  assert.deepEqual(await events(), [{ action: 'digest.failed', outcome: 'failed', details: { week: '2026-11-27', reason: 'validation_error' } }])
})

test('it gives up after five attempts', { skip: SKIP }, async () => {
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    mail.queue.push({ ok: false, error: 'application_error: down', transient: true })
    const r = await run(new Date(NOW.getTime() + i * 11 * MIN))
    assert.equal(r.status, 'failed')
    assert.equal(r.final, i === MAX_ATTEMPTS - 1)
  }
  assert.equal((await run(new Date(NOW.getTime() + 6 * 11 * MIN))).status, 'already')
  assert.equal(mail.calls.length, MAX_ATTEMPTS)
  assert.deepEqual((await events()).map((e) => e.action), ['digest.failed'])
})

test('a send cut off midway is taken up again, and goes out once', { skip: SKIP }, async () => {
  // The process died after claiming the week: the row says 'sending'.
  await db.query("INSERT INTO weekly_digests (period_start, period_end, status, attempts, recipient, updated_at) VALUES ('2026-11-27', '2026-12-03', 'sending', 1, 'juan@camulaw.com', $1)", [NOW])
  assert.equal((await run(new Date(NOW.getTime() + 5 * MIN))).status, 'already', 'it may still be on its way')
  assert.equal((await run(new Date(NOW.getTime() + 16 * MIN))).status, 'sent')
  assert.equal(mail.calls.length, 1)
  assert.equal(mail.sent.length, 1)
  assert.deepEqual((await rows()).map((r) => [r.status, r.attempts]), [['sent', 2]])
})

test('an email that went out but whose answer was lost is not sent again, even when the figures have moved', { skip: SKIP }, async () => {
  mail.queue.push({ lost: true })
  const first = await run()
  assert.equal(first.status, 'failed')
  assert.equal(first.final, false)
  assert.equal(mail.sent.length, 1, 'it did reach Juan')
  // Meanwhile B is called back, so a second email would not be the same one.
  await addCall({ when: at('2026-12-04', 7, 5), number: B, direction: 'outbound' })
  assert.equal((await run(new Date(NOW.getTime() + 11 * MIN))).status, 'sent', 'the provider’s refusal of the changed email means the first one went')
  assert.equal(mail.calls.length, 2)
  assert.equal(mail.sent.length, 1, 'one email, not two')
  assert.deepEqual((await rows()).map((r) => [r.status, r.attempts, r.error]), [['sent', 2, null]])
  assert.deepEqual((await events()).map((e) => e.action), ['digest.sent'])
})

test('the same refusal on a first attempt is a failure: nothing of ours went out', { skip: SKIP }, async () => {
  // Someone else used this week's key (another service on the same email account).
  mail.queue.push({ ok: false, error: 'invalid_idempotent_request: this key was used with a different email', transient: false })
  const r = await run()
  assert.equal(r.status, 'failed')
  assert.equal(r.final, true)
  assert.equal(mail.sent.length, 0)
  assert.deepEqual((await rows()).map((x) => x.status), ['failed'], 'the week is not recorded as sent')
  assert.deepEqual((await events()).map((e) => [e.action, e.outcome]), [['digest.failed', 'failed']])
})

test('nothing leaves a server that is not production, and the allowlist limits production too', { skip: SKIP }, async () => {
  assert.deepEqual(await run(NOW, { NODE_ENV: 'development' }), { status: 'skipped', reason: 'not_production' })
  assert.deepEqual(await run(NOW, { REMINDER_EMAIL_ALLOWLIST: 'tech@camulaw.com' }), { status: 'skipped', reason: 'not_on_allowlist' })
  assert.deepEqual(await run(NOW, { WEEKLY_DIGEST_TO: 'nobody' }), { status: 'skipped', reason: 'no_recipient' })
  assert.deepEqual(await run(NOW, {}, { mailer: null }), { status: 'skipped', reason: 'email_not_configured' })
  assert.equal(mail.calls.length, 0)
  assert.deepEqual(await rows(), [], 'a week that could not be sent is not used up')
  // Development, to the one test address.
  const DEV = { NODE_ENV: 'development', REMINDER_EMAIL_ALLOWLIST: 'tech@camulaw.com', WEEKLY_DIGEST_TO: 'tech@camulaw.com' }
  assert.equal((await run(NOW, DEV)).status, 'sent')
  assert.equal(mail.sent[0].to, 'tech@camulaw.com')
  // ...which does not use up the week for Juan, even on the same database:
  // production still sends his, once.
  assert.equal((await run()).status, 'sent')
  assert.equal((await run(NOW, DEV)).status, 'already')
  assert.equal((await run()).status, 'already')
  assert.deepEqual(mail.sent.map((m) => m.to), ['tech@camulaw.com', 'juan@camulaw.com'])
  assert.deepEqual((await rows()).map((r) => [r.recipient, r.status]), [['juan@camulaw.com', 'sent'], ['tech@camulaw.com', 'sent']])
})

test('the card’s state: on or off, who, when next, and the last one', { skip: SKIP }, async () => {
  const off = await statusFor({ env: { NODE_ENV: 'production', RESEND_API_KEY: 're_test_key' }, now: at('2026-12-03', 12) })
  assert.equal(off.on, false)
  assert.equal(off.switch, 'WEEKLY_DIGEST_ENABLED')
  assert.equal(off.recipient, 'juan@camulaw.com')
  assert.deepEqual(off.canSend, { ok: true, reason: null })
  assert.equal(off.nextDueAt.toISOString(), NOW.toISOString())
  assert.equal(off.last, null)
  // Everyone it goes to, each with their own state.
  const both = await digestStatus(db, { env: { NODE_ENV: 'production', RESEND_API_KEY: 're_test_key' }, now: NOW })
  assert.deepEqual(both.recipients, [
    { address: 'juan@camulaw.com', canSend: { ok: true, reason: null }, last: null },
    { address: 'office@camulaw.com', canSend: { ok: true, reason: null }, last: null },
  ])
  assert.deepEqual((await digestStatus(db, { env: { NODE_ENV: 'production', WEEKLY_DIGEST_TO: 'nobody' }, now: NOW })).recipients, [])
  assert.deepEqual((await statusFor({ env: { NODE_ENV: 'production' }, now: NOW })).canSend, { ok: false, reason: 'email_not_configured' })
  assert.deepEqual((await statusFor({ env: {}, now: NOW })).canSend, { ok: false, reason: 'not_production' })
  await run()
  const on = await statusFor({ env: { ...ON, RESEND_API_KEY: 're_test_key' }, now: new Date(NOW.getTime() + MIN) })
  assert.equal(on.on, true)
  assert.equal(on.nextDueAt.toISOString(), at('2026-12-11', 7).toISOString())
  assert.equal(on.last.week, '2026-11-27')
  assert.equal(on.last.status, 'sent')
  assert.equal(on.last.willRetry, false)
  assert.equal(new Date(on.last.sentAt).toISOString(), NOW.toISOString())
  // A development machine's send to its test address is not shown as Juan's.
  assert.equal((await statusFor({ env: { ...ON, WEEKLY_DIGEST_TO: 'tech@camulaw.com' }, now: NOW }, 'tech@camulaw.com')).last, null)

  // Not sent yet, and still to be tried; then out of attempts.
  await seed()
  mail.queue.push({ ok: false, error: 'application_error: down', transient: true })
  await run()
  const env = { ...ON, RESEND_API_KEY: 're_test_key' }
  const retrying = (await statusFor({ env, now: new Date(NOW.getTime() + MIN) })).last
  assert.deepEqual([retrying.status, retrying.willRetry], ['failed', true])
  assert.equal((await statusFor({ env, now: at('2026-12-06', 12) })).last.willRetry, false, 'the week is no longer due')
  await db.query('UPDATE weekly_digests SET attempts = $1', [MAX_ATTEMPTS])
  assert.equal((await statusFor({ env, now: new Date(NOW.getTime() + MIN) })).last.willRetry, false)
  // Cut off on its last attempt: nothing will take it up again, so it is not "being sent".
  await db.query("UPDATE weekly_digests SET status = 'sending', updated_at = $1", [NOW])
  assert.equal((await statusFor({ env, now: new Date(NOW.getTime() + 5 * MIN) })).last.status, 'sending')
  assert.equal((await statusFor({ env, now: new Date(NOW.getTime() + 20 * MIN) })).last.status, 'failed')
})

// --- two recipients ----------------------------------------------------------------------

test('it goes to Juan and to the office: the same email, each of them once', { skip: SKIP }, async () => {
  const r = await runAll()
  assert.deepEqual(r, { status: 'sent', week: '2026-11-27', results: [
    { recipient: 'juan@camulaw.com', status: 'sent', week: '2026-11-27' },
    { recipient: 'office@camulaw.com', status: 'sent', week: '2026-11-27' },
  ] })
  assert.deepEqual(mail.sent.map((m) => m.to), ['juan@camulaw.com', 'office@camulaw.com'])
  const [juan, office] = mail.sent
  assert.equal(office.subject, juan.subject)
  assert.equal(office.html, juan.html, 'the same digest, not one built a moment later')
  assert.equal(office.text, juan.text)
  assert.notEqual(office.idempotencyKey, juan.idempotencyKey)
  const again = await runAll(new Date(NOW.getTime() + 5 * MIN))
  assert.equal(again.status, 'already')
  assert.deepEqual(again.results.map((x) => x.status), ['already', 'already'])
  assert.equal(mail.calls.length, 2)
  assert.deepEqual((await rows()).map((x) => [x.recipient, x.status, x.attempts]), [['juan@camulaw.com', 'sent', 1], ['office@camulaw.com', 'sent', 1]])
  assert.deepEqual((await events()).map((e) => e.action), ['digest.sent', 'digest.sent'])
  // No address is written to the activity log.
  assert.doesNotMatch(JSON.stringify(await events()), /@/)
})

test('one recipient’s failure does not hold up the other, and only theirs is tried again', { skip: SKIP }, async () => {
  mail.queue.push({ ok: false, error: 'rate_limit_exceeded: slow down', transient: true }) // Juan's, the first to go
  const first = await runAll()
  assert.equal(first.status, 'sent', 'something went out')
  assert.deepEqual(first.results.map((x) => [x.recipient, x.status]), [['juan@camulaw.com', 'failed'], ['office@camulaw.com', 'sent']])
  assert.deepEqual(mail.sent.map((m) => m.to), ['office@camulaw.com'])
  const second = await runAll(new Date(NOW.getTime() + 11 * MIN))
  assert.deepEqual(second.results.map((x) => [x.recipient, x.status]), [['juan@camulaw.com', 'sent'], ['office@camulaw.com', 'already']])
  assert.deepEqual(mail.sent.map((m) => m.to), ['office@camulaw.com', 'juan@camulaw.com'])
  assert.equal(mail.calls.length, 3)
})

test('someone added after it went out gets theirs alone; nobody gets a second', { skip: SKIP }, async () => {
  assert.equal((await run()).status, 'sent') // Friday 7:00, to Juan only
  const later = await runAll(at('2026-12-04', 16)) // the office is added that afternoon
  assert.deepEqual(later.results.map((x) => [x.recipient, x.status]), [['juan@camulaw.com', 'already'], ['office@camulaw.com', 'sent']])
  assert.deepEqual(mail.sent.map((m) => m.to), ['juan@camulaw.com', 'office@camulaw.com'])
  // On a server that may only email one of them, the other is skipped and theirs is not used up.
  await seed()
  const dev = await runAll(NOW, { NODE_ENV: 'development', REMINDER_EMAIL_ALLOWLIST: 'office@camulaw.com' })
  assert.deepEqual(dev.results, [{ recipient: 'juan@camulaw.com', status: 'skipped', reason: 'not_on_allowlist' }, { recipient: 'office@camulaw.com', status: 'sent', week: '2026-11-27' }])
  assert.deepEqual((await rows()).map((x) => x.recipient), ['office@camulaw.com'])
})

test('figures that cannot be read fail everyone for this run, and all are tried again', { skip: SKIP }, async () => {
  let queries = 0
  const broken = { query: async (...args) => { if (/FROM submissions s WHERE s\.created_at/.test(String(args[0]))) { queries++; throw Object.assign(new Error('gone'), { code: '57P01' }) } return db.query(...args) } }
  const r = await runWeeklyDigest(broken, { env: ON, mailer, now: NOW })
  assert.deepEqual(r.results.map((x) => [x.status, x.final, x.error]), [['failed', false, '57P01'], ['failed', false, '57P01']])
  assert.equal(queries, 1, 'the digest is built once per run, not once per recipient')
  assert.equal(mail.calls.length, 0)
  assert.deepEqual((await runAll(new Date(NOW.getTime() + 11 * MIN))).results.map((x) => x.status), ['sent', 'sent'])
})

// --- text messages -----------------------------------------------------------------------

const T1 = '+15045550131', T2 = '+15045550132', T3 = '+15045550133', T6 = '+15045550136', T7 = '+15045550137', T8 = '+15045550138', T9 = '+15045550139', T10 = '+15045550140', T11 = '+15045550141', T12 = '+15045550142'
// When the inbox first copied texts in: it holds the 90 days before that.
const COPIED = at('2026-12-01', 9)
let textSeq = 0
async function addText({ when, number, direction = 'in', kind = 'reply', copied = COPIED }) {
  const conv = (await db.query(
    `INSERT INTO sms_conversations (phone_key, number) VALUES (cm_phone_key($1), $1)
     ON CONFLICT (phone_key) DO UPDATE SET number = EXCLUDED.number RETURNING id`, [number]
  )).rows[0].id
  await db.query(
    `INSERT INTO sms_messages (conversation_id, rc_message_id, direction, body, kind, status, at, created_at)
     VALUES ($1, $2, $3, 'Mensaje privado de prueba', $4, $5, $6, $7)`,
    [conv, `tx-${++textSeq}`, direction, kind, direction === 'in' ? 'received' : 'sent', when, copied]
  )
}
const textsRead = (when, truncated = false) => db.query(
  `INSERT INTO automation_state (key, last_attempt_at, last_success_at, details) VALUES ('sms_inbox', $1, $1, $2)
   ON CONFLICT (key) DO UPDATE SET last_success_at = $1, details = $2`,
  [when, JSON.stringify({ lastOkAt: when.toISOString(), truncated })]
)

async function seedTexts() {
  await textsRead(new Date(NOW.getTime() - MIN))
  await addText({ when: at('2026-12-01', 10), number: T1 }) // a new number, two texts
  await addText({ when: at('2026-12-01', 10, 5), number: T1 })
  await addText({ when: at('2026-10-20', 10), number: T2 }) // had texted in October
  await addText({ when: at('2026-12-01', 11), number: T2 })
  await addText({ when: at('2026-12-01', 12), number: T3, direction: 'out' }) // the firm wrote first
  await addText({ when: at('2026-12-01', 12, 30), number: T3 })
  await addText({ when: at('2026-12-01', 13), number: '72000' }) // a short code
  await addText({ when: at('2026-12-01', 13, 5), number: '+15045550135', kind: 'opt_out' }) // STOP
  await addText({ when: at('2026-12-01', 14), number: B }) // called on Monday, texted on Tuesday: a first-time caller
  await addText({ when: at('2026-11-30', 9), number: T6 }) // texted on Monday morning...
  await addCall({ when: at('2026-11-30', 15, 30), number: T6 }) // ...and called that afternoon: new by text, not a first-time caller
  await addText({ when: at('2026-12-02', 9), number: G }) // an existing client (who has also called)
  await addText({ when: at('2026-12-02', 9, 5), number: LEAD_PHONE }) // this week's website lead (who has also called)
  // A client and a website lead who have only ever texted: known to the firm, so not new by text.
  const quiet = (await db.query("INSERT INTO billing_clients (display_name, created_at) VALUES ('Teresa Ejemplo', $1) RETURNING id", [at('2026-10-01', 9)])).rows[0].id
  await db.query('INSERT INTO billing_client_contacts (client_id, phone_e164) VALUES ($1, $2)', [quiet, T7])
  await addText({ when: at('2026-12-02', 10), number: T7 })
  await addLead({ when: at('2026-11-10', 10), status: 'contacted', phone: T8 })
  await addText({ when: at('2026-12-02', 10, 5), number: T8 })
  // A number hidden from the portal by hand (never marked in Calls).
  await db.query('INSERT INTO wa_hidden_numbers (wa_id) VALUES ($1)', ['15045550140'])
  await addText({ when: at('2026-12-02', 10, 10), number: T10 })
  await addText({ when: at('2026-12-02', 9, 10), number: F }) // a number staff marked spam
  await db.query("INSERT INTO rc_ignored_numbers (counterpart_key, number, reason) VALUES (cm_phone_key($1), $1, 'staff_test')", [T9])
  await addText({ when: at('2026-12-02', 9, 15), number: T9 }) // a colleague's own phone
  await addText({ when: PERIOD.start, number: T11 }) // the first instant of the week
  await addText({ when: at('2026-12-04', 0, 30), number: '+15045550143' }) // after the week ended
  await addText({ when: at('2026-11-24', 10), number: T12 }) // last week: one new number
}

test('texts: how many came in, from how many numbers, and who is new by text', { skip: SKIP }, async () => {
  const before = await figures()
  assert.equal(before.texts, null)
  assert.equal(before.textsState, 'never', 'texts are not read into the inbox: the digest says nothing about them')
  await seedTexts()
  const f = await figures()
  assert.equal(f.textsState, 'ok')
  // T1 (2), T2, T3, B, T6, two clients, two leads, T11. Not: the short code, the STOP, the spam number,
  // the colleague's phone, the hidden number, the firm's own text, the text after the week ended.
  assert.equal(f.texts.received, 11)
  assert.equal(f.texts.people, 10)
  // T1, T6 and T11. Not T2 (texted in October), T3 (the firm wrote first), B (had called first), the clients, the leads.
  assert.equal(f.texts.newByText, 3)
  assert.equal(f.texts.previous, 1)
  assert.equal(f.texts.average4, 0.25)
  // Nobody is in two figures: T6 texted before calling, so is not a first-time caller too; B is, having called first.
  assert.equal(f.callers.firstTime, 4)
  assert.equal(f.phones.answered, 5, 'T6’s call is still a call')
  // A week's count is what was true when it ended.
  await addLead({ when: at('2026-12-04', 0, 10), phone: T1 })
  assert.equal((await figures()).texts.newByText, 3)
  // Someone the firm had already called is not new.
  await addCall({ when: at('2026-11-20', 10), number: T11, direction: 'outbound' })
  assert.equal((await figures()).texts.newByText, 2)
  // And it is in the email, with nobody's words or number.
  const [msg] = (await runAll(), mail.sent)
  assert.match(msg.text, /New contacts by text 2 \(last week 1 · 4-week average 0\)/)
  assert.match(msg.text, /Texts received 11 \(from 10 numbers\)/)
  for (const body of [msg.html, msg.text]) assert.doesNotMatch(body, /Mensaje privado|555|72000/)
})

test('texts the portal cannot vouch for are held back, not shown as zero', { skip: SKIP }, async () => {
  await seedTexts()
  // Not read since Wednesday morning.
  await textsRead(new Date(NOW.getTime() - 2 * 24 * 60 * MIN))
  let f = await figures()
  assert.deepEqual([f.texts, f.textsState], [null, 'stale'])
  // Read a minute ago, but the read was cut off.
  await textsRead(new Date(NOW.getTime() - MIN), true)
  assert.deepEqual([(await figures()).texts, (await figures()).textsState], [null, 'stale'])
  await textsRead(new Date(NOW.getTime() - MIN))
  assert.equal((await figures()).texts.received, 11)
  // The call log is out of date: the texts are counted, but who had called before is not known.
  await imported(new Date(NOW.getTime() - 2 * 24 * 60 * MIN))
  f = await figures()
  assert.equal(f.texts.received, 11)
  assert.equal(f.texts.newByText, null)
  await imported(new Date(NOW.getTime() - 10 * MIN))
  // The inbox holds the 90 days before it first copied texts in. First copied on Feb 18: it reaches back to
  // Nov 20, which covers the week but is not enough history to call anyone new.
  await db.query('UPDATE sms_messages SET created_at = $1', [at('2027-02-18', 9)])
  f = await figures()
  assert.equal(f.texts.received, 11)
  assert.equal(f.texts.newByText, null)
  assert.equal(f.texts.previous, null)
  // First copied on Mar 1: it reaches back to Dec 1, which does not cover the week.
  await db.query('UPDATE sms_messages SET created_at = $1', [at('2027-03-01', 9)])
  assert.deepEqual([(await figures()).texts, (await figures()).textsState], [null, 'stale'])
})

// --- the administrator's card, over HTTP -------------------------------------------------

async function call(method, path, { body, cookie } = {}) {
  const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: body === undefined || method === 'GET' ? undefined : JSON.stringify(body) })
  const raw = await res.text()
  let json = null
  try { json = JSON.parse(raw) } catch { /* not JSON */ }
  return { status: res.status, json, raw, cookie: res.headers.get('set-cookie')?.split(';')[0] }
}
const signIn = async (email, password) => {
  const r = await call('POST', '/api/auth/login', { body: { email, password } })
  assert.equal(r.status, 200, r.raw)
  return r.cookie
}

test('preview and test send are the administrator’s alone, and a test is not the week’s digest', { skip: SKIP }, async () => {
  const dev = await signIn('dev@example.test', pw.dev)
  const front = await signIn('yoletty@example.test', pw.front)
  for (const [method, path] of [['GET', '/api/digest'], ['GET', '/api/digest/preview'], ['POST', '/api/digest/test']]) {
    assert.equal((await call(method, path, { body: {} })).status, 401, `${path} signed out`)
    assert.equal((await call(method, path, { cookie: front, body: {} })).status, 403, `${path} as the front desk`)
  }
  const status = await call('GET', '/api/digest', { cookie: dev })
  assert.equal(status.status, 200, status.raw)
  assert.equal(status.json.on, false)
  assert.deepEqual(status.json.recipients.map((r) => [r.address, r.canSend.reason, r.last]), [
    ['juan@camulaw.com', 'not_on_allowlist', null], ['office@camulaw.com', 'not_on_allowlist', null],
  ], 'this server may only email the allowlist, and neither of them is on it')

  const preview = await call('GET', '/api/digest/preview', { cookie: dev })
  assert.equal(preview.status, 200, preview.raw)
  assert.match(preview.json.subject, /^Campos Muños — Weekly digest, /)
  assert.match(preview.json.html, /Website leads/)
  // A page cannot show cid: pictures: the preview carries the charts written in.
  assert.doesNotMatch(preview.json.html, /cid:/)
  assert.equal(preview.json.html.match(/src="data:image\/png;base64,/g)?.length, 4)
  assert.equal(mail.calls.length, 0, 'a preview sends nothing')

  const sent = await call('POST', '/api/digest/test', { cookie: dev, body: {} })
  assert.equal(sent.status, 200, sent.raw)
  assert.deepEqual(sent.json, { ok: true, to: 'dev@example.test' })
  assert.equal(mail.sent.length, 1)
  assert.equal(mail.sent[0].to, 'dev@example.test')
  assert.match(mail.sent[0].subject, /^\[TEST\] Campos Muños — Weekly digest, /)
  assert.deepEqual(await rows(), [], 'the week is still to be sent')
  // A second test is a second email, not swallowed as a repeat of the first.
  assert.equal((await call('POST', '/api/digest/test', { cookie: dev, body: {} })).status, 200)
  assert.equal(mail.sent.length, 2)
  // And it is in the activity log, under the administrator's name.
  // (so is the front desk's refused attempt).
  let logged = []
  for (let i = 0; i < 40 && logged.length < 3; i++) {
    logged = (await db.query("SELECT actor_email, outcome FROM staff_activity WHERE action = 'digest.test_sent' ORDER BY id")).rows
    if (logged.length < 3) await new Promise((r) => setTimeout(r, 25))
  }
  assert.deepEqual(logged, [{ actor_email: 'yoletty@example.test', outcome: 'denied' }, { actor_email: 'dev@example.test', outcome: 'ok' }, { actor_email: 'dev@example.test', outcome: 'ok' }])
})
