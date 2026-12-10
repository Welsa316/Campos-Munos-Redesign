// Text messages in the staff inbox, and the one list that holds every
// channel. Real HTTP and a real Postgres; a stand-in for RingCentral;
// synthetic people and 555-01xx numbers.
//
// Own database: <TEST_DATABASE_URL's name>_smsinbox (created if missing;
// must contain "test"; schema dropped and rebuilt).
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { execFileSync } from 'child_process'
import pg from 'pg'
import jwt from 'jsonwebtoken'

const __dirname = dirname(fileURLToPath(import.meta.url))
const BASE_URL = process.env.TEST_DATABASE_URL || ''
const baseName = (() => { try { return new URL(BASE_URL).pathname.slice(1) } catch { return '' } })()
const SKIP = !BASE_URL ? 'set TEST_DATABASE_URL to run' : (!/test/i.test(baseName) ? 'TEST_DATABASE_URL must name a *test* database' : false)
const DB_NAME = `${baseName}_smsinbox`
const URL_ = (() => { try { const u = new URL(BASE_URL); u.pathname = `/${DB_NAME}`; return u.toString() } catch { return '' } })()

let server, base, db, inbox
const cookies = {}
const ids = {}
const clock = { t: new Date('2026-12-08T18:00:00Z') }
const minutesAgo = (m) => new Date(clock.t.getTime() - m * 60000)
const daysAgo = (d) => minutesAgo(d * 24 * 60)

// RingCentral's message store, and what the portal asked it to send.
const rc = { store: [], sent: [], seq: 1000, capability: { available: true, sender: '+15049106508' }, backoff: null, nextSend: null,
  // Pictures and files: what each text's record lists, and the bytes behind each.
  lists: new Map(), files: new Map(), asked: [] }
const sms = {
  attachments: async (messageId) => {
    rc.asked.push(['list', messageId])
    if (rc.backoff) return { ok: false, rateLimited: true }
    const list = rc.lists.get(String(messageId))
    return list ? { ok: true, attachments: list } : { ok: false, gone: true }
  },
  download: async (messageId, attachmentId, { maxBytes }) => {
    rc.asked.push(['file', messageId, attachmentId])
    if (rc.backoff) return { ok: false, rateLimited: true, error: { code: 'rate_limited' } }
    const f = rc.files.get(`${messageId}/${attachmentId}`)
    if (!f) return { ok: false, gone: true, error: { code: 'http_404' } }
    if (f.bytes.length > maxBytes) return { ok: false, tooLarge: true, byteSize: f.bytes.length, error: { code: 'too_large' } }
    return { ok: true, bytes: f.bytes, mimeType: f.type }
  },
  messages: async ({ dateFrom }) => Object.assign(rc.store.filter((m) => m.at >= dateFrom).sort((a, b) => a.at - b.at), { truncated: false }),
  capability: async () => rc.capability,
  backoffUntil: async () => rc.backoff,
  send: async (msg) => {
    rc.sent.push(msg)
    const forced = rc.nextSend
    rc.nextSend = null
    if (forced) return forced
    const id = String(++rc.seq)
    // RingCentral keeps what it sends: the next read finds it there.
    rc.store.push({ id, direction: 'out', otherKey: msg.to.replace(/^\+1/, ''), otherNumber: msg.to, text: msg.text, at: new Date(clock.t), status: 'Sent', errorCode: null, hasAttachment: false })
    return { ok: true, id, status: 'Queued' }
  },
}
const key10 = (n) => n.replace(/^\+1/, '')
// A text in RingCentral's store.
function stored(direction, number, text, at, extra = {}) {
  const m = { id: String(++rc.seq), direction, otherKey: key10(number), otherNumber: number, text, at, status: direction === 'out' ? 'Delivered' : 'Received', errorCode: null, hasAttachment: false, ...extra }
  rc.store.push(m)
  return m
}
const sync = () => inbox.syncSmsMessages(db, sms, { now: new Date(clock.t) })
const tick = (minutes = 1) => { clock.t = new Date(clock.t.getTime() + minutes * 60000) }
const convId = async (number) => Number((await db.query('SELECT id FROM sms_conversations WHERE phone_key = $1', [key10(number)])).rows[0]?.id)
const k = () => `k-${Math.random().toString(36).slice(2)}-${Date.now()}`

async function call(method, path, { body, cookie = cookies.front } = {}) {
  const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* empty */ }
  return { status: res.status, json }
}
const thread = async (number, opts) => (await call('GET', `/api/sms/conversations/${await convId(number)}`, opts)).json
const say = (number, body, opts = {}) => convId(number).then((id) => call('POST', `/api/sms${opts.off ? '-off' : ''}/conversations/${id}/messages`, { body: { body, clientKey: k() }, cookie: opts.cookie }))
const lead = async (first, last, phone, { consent = false, at = clock.t, message = 'Hola' } = {}) => Number((await db.query(
  `INSERT INTO submissions (first_name, last_name, email, phone, message, created_at, sms_consent_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
  [first, last, `${first.toLowerCase()}@example.test`, phone, message, at, consent ? at : null]
)).rows[0].id)

before(async () => {
  if (SKIP) return
  process.env.JWT_SECRET = 'sms-inbox-test-secret-0123456789abcdef'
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
  execFileSync(process.execPath, [join(__dirname, 'db', 'migrate.js')], { env: { ...process.env, DATABASE_URL: URL_, LOG_LEVEL: 'silent' }, stdio: 'pipe' })
  db = new pg.Pool({ connectionString: URL_ })
  inbox = await import('./sms/inbox.js')

  const staff = await import('./scripts/staff.js')
  const quiet = () => {}
  await staff.run(db, 'create', { email: 'front@example.test', name: 'Front', role: 'front_desk' }, quiet)
  // The Office Manager reads and manages texts but does not send them.
  await staff.run(db, 'create', { email: 'manager@example.test', name: 'Manager', role: 'office_manager' }, quiet)
  // The billing paralegal has WhatsApp and texts, not website messages.
  await staff.run(db, 'create', { email: 'para@example.test', name: 'Para', role: 'billing_paralegal' }, quiet)
  await staff.run(db, 'create', { email: 'notexts@example.test', name: 'Notexts', role: 'front_desk' }, quiet)
  await db.query(`UPDATE admin_users SET capability_revokes = '{sms.view,sms.send,sms.manage}' WHERE email = 'notexts@example.test'`)
  for (const key of ['front', 'manager', 'para', 'notexts']) {
    const email = `${key}@example.test`
    const u = (await db.query('SELECT id, token_version FROM admin_users WHERE email = $1', [email])).rows[0]
    ids[key] = u.id
    cookies[key] = `token=${jwt.sign({ id: u.id, email, tv: u.token_version }, process.env.JWT_SECRET)}`
  }

  const express = (await import('express')).default
  const cookieParser = (await import('cookie-parser')).default
  const { createSmsRouter } = await import('./routes/sms.js')
  const { createInboxRouter } = await import('./routes/inbox.js')
  const { createContactsRouter } = await import('./routes/contacts.js')
  const { createWhatsappInboxRouter } = await import('./routes/whatsappInbox.js')
  const app = express()
  app.use(cookieParser())
  app.use(express.json())
  const now = () => new Date(clock.t)
  app.use('/api/sms', createSmsRouter({ env: { SMS_INBOX_SENDING_ENABLED: 'true' }, sms, now }))
  // As production is until an administrator switches sending on.
  app.use('/api/sms-off', createSmsRouter({ env: {}, sms, now }))
  app.use('/api/inbox', createInboxRouter({ env: { SMS_INBOX_ENABLED: 'true' }, now }))
  // As production is until an administrator switches reading on.
  app.use('/api/inbox-off', createInboxRouter({ env: {}, now }))
  app.use('/api/contacts', createContactsRouter({ db }))
  app.use('/api/whatsapp', createWhatsappInboxRouter({ env: {}, now }))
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

// --- reading -------------------------------------------------------------------------

test('the first read brings in the last 90 days, both directions, as conversations', { skip: SKIP }, async () => {
  const ana = '+15045550101'
  stored('in', ana, 'Buenas tardes, ¿tienen cita para mañana?', daysAgo(40))
  stored('out', ana, 'Sí, a las 10. La esperamos.', new Date(daysAgo(40).getTime() + 60000))
  stored('in', ana, 'Gracias', minutesAgo(3), { hasAttachment: true })
  stored('in', '+15045550102', 'older than the inbox keeps', daysAgo(120))
  const auto = stored('out', '+15045550103', 'Recibimos su mensaje.', minutesAgo(50))
  await db.query(`INSERT INTO automation_messages (channel, purpose, to_key, idempotency_key, status, provider_id) VALUES ('sms', 'lead_ack', '5045550103', 'ack-1', 'sent', $1)`, [auto.id])

  assert.deepEqual(await sync(), { read: 4, new: 4, updated: 0, optOuts: 0 })
  assert.equal(await convId('+15045550102'), NaN, 'nothing older than 90 days is asked for')
  const t = await thread(ana)
  assert.deepEqual(t.messages.map((m) => [m.direction, m.body, m.origin]), [
    ['in', 'Buenas tardes, ¿tienen cita para mañana?', 'client'],
    // Nobody here sent it: someone answered in RingCentral's own app.
    ['out', 'Sí, a las 10. La esperamos.', 'ringcentral'],
    ['in', 'Gracias', 'client'],
  ])
  assert.equal(t.messages[1].status, 'delivered')
  assert.equal(t.messages[2].attachment, true, 'a picture came with it; the thread says so')
  // A text an automation sent is named as one.
  assert.equal((await thread('+15045550103')).messages[0].origin, 'automatic')

  // The next read asks only for the last few minutes again (so nothing that
  // arrived during a read is missed), and what it has already is not added twice.
  tick()
  assert.deepEqual(await sync(), { read: 1, new: 0, updated: 0, optOuts: 0 })
  assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM sms_messages')).rows[0].n, 4)
})

test('a later read only asks for what is new, and a sent text’s delivery catches up', { skip: SKIP }, async () => {
  const number = '+15045550104'
  const out = stored('out', number, 'Su cita es el martes', minutesAgo(5), { status: 'Sent' })
  await sync()
  assert.equal((await thread(number)).messages[0].status, 'sent')
  tick(2)
  out.status = 'DeliveryFailed'
  out.errorCode = 'SMS-CAR-411'
  assert.equal((await sync()).updated, 1)
  const m = (await thread(number)).messages[0]
  assert.deepEqual([m.status, m.error], ['failed', 'SMS-CAR-411'])
  // The carrier says the number cannot take texts: the automations' list learns it too.
  assert.equal((await db.query(`SELECT reason FROM automation_suppressions WHERE address_key = '5045550104' AND removed_at IS NULL`)).rows[0].reason, 'invalid')
})

test('a colleague’s own phone and a hidden number stay out of the inbox', { skip: SKIP }, async () => {
  await db.query(`INSERT INTO rc_ignored_numbers (counterpart_key, number, reason) VALUES ('5045550190', '+15045550190', 'staff_test')`)
  await db.query(`INSERT INTO wa_hidden_numbers (wa_id) VALUES ('15045550191')`)
  stored('in', '+15045550190', 'running late, start without me', minutesAgo(3))
  stored('in', '+15045550191', 'personal', minutesAgo(3))
  tick()
  await sync()
  assert.equal((await db.query(`SELECT COUNT(*)::int AS n FROM sms_conversations WHERE phone_key IN ('5045550190', '5045550191')`)).rows[0].n, 0)
  assert.equal((await db.query(`SELECT COUNT(*)::int AS n FROM sms_messages WHERE body IN ('running late, start without me', 'personal')`)).rows[0].n, 0, 'not even the words are kept')
})

// --- who may be texted ---------------------------------------------------------------

test('a reply goes out from the firm’s number, once, and the thread shows who sent it', { skip: SKIP }, async () => {
  const number = '+15045550110'
  stored('in', number, '¿Me pueden llamar?', minutesAgo(3))
  tick()
  await sync()
  assert.deepEqual((await thread(number)).reply, { allowed: true })
  rc.sent.length = 0
  const id = await convId(number)
  const clientKey = k()
  const r = await call('POST', `/api/sms/conversations/${id}/messages`, { body: { body: '  Claro, la llamamos hoy.  ', clientKey } })
  assert.equal(r.status, 201)
  assert.deepEqual(rc.sent, [{ from: '+15049106508', to: number, text: 'Claro, la llamamos hoy.' }])
  // The same click again sends nothing more.
  assert.equal((await call('POST', `/api/sms/conversations/${id}/messages`, { body: { body: 'Claro, la llamamos hoy.', clientKey } })).status, 200)
  assert.equal(rc.sent.length, 1)
  // The next read finds the same text in RingCentral: still one row, now delivered.
  rc.store[rc.store.length - 1].status = 'Delivered'
  tick()
  await sync()
  const t = await thread(number, { cookie: cookies.manager })
  assert.deepEqual(t.messages.map((m) => [m.direction, m.origin, m.by, m.status]), [['in', 'client', null, null], ['out', 'portal', 'Front', 'delivered']])
  // Answering claimed the conversation.
  assert.equal(t.assignee.name, 'Front')
})

test('nobody is texted who has not written or agreed to it', { skip: SKIP }, async () => {
  // A website lead who did not tick the box: no conversation can be started.
  const quiet = await lead('Silvia', 'Sinpermiso', '(504) 555-0120')
  const refused = await call('POST', '/api/sms/conversations', { body: { leadId: quiet } })
  assert.deepEqual([refused.status, refused.json.code], [409, 'no_consent'])
  assert.equal(await convId('+15045550120'), NaN)

  // One who did: a conversation is made, and a first text may go.
  const agreed = await lead('Carla', 'Conpermiso', '504-555-0121', { consent: true })
  const opened = await call('POST', '/api/sms/conversations', { body: { leadId: agreed } })
  assert.equal(opened.status, 200)
  assert.equal(opened.json.id, await convId('+15045550121'))
  assert.equal((await call('POST', '/api/sms/conversations', { body: { leadId: agreed } })).json.id, opened.json.id, 'the same conversation the second time')
  rc.sent.length = 0
  assert.equal((await say('+15045550121', 'Hola Carla, le escribe el despacho.')).status, 201)
  assert.equal(rc.sent[0].to, '+15045550121')
  assert.equal((await thread('+15045550121')).lead.name, 'Carla Conpermiso')

  // Someone the firm only ever texted from RingCentral, who never wrote back and never agreed.
  stored('out', '+15045550122', 'Le llamamos del despacho', minutesAgo(3))
  tick()
  await sync()
  const cold = await say('+15045550122', 'Otro mensaje')
  assert.deepEqual([cold.status, cold.json.code], [409, 'no_consent'])
  assert.equal(rc.sent.length, 1)
})

test('STOP is honoured: no text from the portal, and the automations’ list learns it; START lifts it', { skip: SKIP }, async () => {
  const number = '+15045550130'
  stored('in', number, 'Hola', minutesAgo(4))
  stored('in', number, ' Stop. ', minutesAgo(2))
  tick()
  assert.equal((await sync()).optOuts, 1)
  const t = await thread(number)
  assert.deepEqual([t.reply.allowed, t.reply.code], [false, 'opted_out'])
  assert.equal(t.messages[1].optOut, true)
  rc.sent.length = 0
  assert.equal((await say(number, 'Solo una cosa más')).status, 409)
  assert.equal(rc.sent.length, 0)
  assert.equal((await db.query(`SELECT reason FROM automation_suppressions WHERE address_key = '5045550130' AND removed_at IS NULL`)).rows[0].reason, 'opt_out')

  stored('in', number, 'START', new Date(clock.t))
  tick()
  await sync()
  assert.equal((await thread(number)).reply.allowed, true)
  assert.equal((await db.query(`SELECT 1 FROM automation_suppressions WHERE address_key = '5045550130' AND removed_at IS NULL`)).rowCount, 0)

  // On the do-not-text list for another reason (a staff member put them there).
  await db.query(`INSERT INTO automation_suppressions (channel, address_key, reason, source) VALUES ('sms', '5045550130', 'staff', 'staff')`)
  assert.equal((await thread(number)).reply.code, 'opted_out')
})

test('a STOP from weeks ago, found in the history, still stops a text but is not replayed onto the list', { skip: SKIP }, async () => {
  // A fresh inbox reading its history for the first time.
  await db.query(`DELETE FROM automation_state WHERE key = 'sms_inbox'`)
  const number = '+15045550131'
  stored('in', number, 'STOP', daysAgo(30))
  tick()
  assert.equal((await sync()).optOuts, 0, 'someone may have lifted it by hand since')
  assert.equal((await db.query(`SELECT 1 FROM automation_suppressions WHERE address_key = '5045550131'`)).rowCount, 0)
  assert.equal((await thread(number)).reply.code, 'opted_out', 'the thread itself says they asked to stop')
})

test('sending waits for the switch, for texts to be readable, and for RingCentral to be able to send', { skip: SKIP }, async () => {
  const number = '+15045550140'
  stored('in', number, 'Hola', minutesAgo(4))
  tick()
  await sync()
  rc.sent.length = 0
  // Switched off (as it is until an administrator turns it on): readable, not sendable.
  const off = await say(number, 'Hola', { off: true })
  assert.deepEqual([off.status, off.json.code], [409, 'sending_disabled'])
  // RingCentral cannot send from the number.
  rc.capability = { available: false, sender: null, reason: 'no_sms_number' }
  assert.equal((await say(number, 'Hola')).json.code, 'cannot_send')
  rc.capability = { available: true, sender: '+15049106508' }
  // RingCentral asked the portal to slow down.
  rc.backoff = new Date(clock.t.getTime() + 60000)
  assert.equal((await say(number, 'Hola')).json.code, 'busy')
  rc.backoff = null
  // Texts have not been read for 40 minutes: a STOP could be sitting unread.
  tick(40)
  assert.equal((await say(number, 'Hola')).json.code, 'not_reading')
  assert.equal(rc.sent.length, 0)
  await sync()
  assert.equal((await say(number, 'Hola')).status, 201)
  // Empty, and too long.
  assert.equal((await say(number, '   ')).status, 400)
  assert.equal((await say(number, 'x'.repeat(1001))).status, 400)
})

test('a send RingCentral never answered is shown as unknown, then settled by what RingCentral holds', { skip: SKIP }, async () => {
  const number = '+15045550141'
  stored('in', number, 'Hola', minutesAgo(3))
  tick()
  await sync()
  rc.nextSend = { ok: false, outcome: 'unknown', code: 'timeout' }
  const r = await say(number, '¿Sigue ahí?')
  assert.equal(r.json.message.status, 'unknown')
  // It did go out: RingCentral has it.
  stored('out', number, '¿Sigue ahí?', new Date(clock.t), { status: 'Delivered' })
  tick()
  assert.equal((await sync()).updated, 1)
  const outs = (await thread(number)).messages.filter((m) => m.direction === 'out')
  assert.deepEqual(outs.map((m) => [m.body, m.status, m.origin]), [['¿Sigue ahí?', 'delivered', 'portal']], 'one text, not two')

  // A refusal that means "this person opted out at the carrier" stops further texts.
  rc.nextSend = { ok: false, outcome: 'failed', code: 'SMS-UP-413', retryable: false }
  assert.equal((await say(number, 'Otra')).json.message.status, 'failed')
  assert.equal((await thread(number)).reply.code, 'opted_out')
})

test('texts are read, sent and managed only by accounts allowed to', { skip: SKIP }, async () => {
  const number = '+15045550150'
  stored('in', number, 'Hola', minutesAgo(2))
  tick()
  await sync()
  const id = await convId(number)
  // No sms.view at all.
  assert.equal((await call('GET', `/api/sms/conversations/${id}`, { cookie: cookies.notexts })).status, 403)
  // The Office Manager manages but does not send.
  assert.equal((await call('GET', `/api/sms/conversations/${id}`, { cookie: cookies.manager })).status, 200)
  assert.equal((await say(number, 'Hola', { cookie: cookies.manager })).status, 403)
  assert.equal((await call('POST', `/api/sms/conversations/${id}/notes`, { body: { body: 'Prefiere llamadas por la tarde' }, cookie: cookies.manager })).status, 201)
  assert.equal((await call('PUT', `/api/sms/conversations/${id}/assignee`, { body: { accountId: ids.front }, cookie: cookies.manager })).status, 200)
  assert.equal((await call('PUT', `/api/sms/conversations/${id}/assignee`, { body: { accountId: ids.notexts }, cookie: cookies.manager })).status, 400, 'not to someone who cannot read texts')
  assert.equal((await call('PUT', `/api/sms/conversations/${id}/name`, { body: { name: ' Doña   Elena ' }, cookie: cookies.manager })).json.savedName, 'Doña Elena')
  assert.equal((await call('PUT', `/api/sms/conversations/${id}/status`, { body: { status: 'closed' }, cookie: cookies.manager })).status, 200)
  const t = await thread(number)
  assert.deepEqual([t.savedName, t.status, t.assignee.name, t.notes[0].body], ['Doña Elena', 'closed', 'Front', 'Prefiere llamadas por la tarde'])
  // She writes again: the conversation is open again.
  stored('in', number, '¿Sigue en pie lo de mañana?', new Date(clock.t))
  tick()
  await sync()
  assert.equal((await thread(number)).status, 'open')
})

// --- the one inbox -------------------------------------------------------------------------

test('the inbox lists every channel together, newest first, and each account sees only its channels', { skip: SKIP }, async () => {
  const { recordEvent } = await import('./db/whatsappEvents.js')
  const wa = async (phone, body, at, name = 'Cliente') => recordEvent({
    key: `message:wamid.${phone}.${at.getTime()}`, kind: 'message', messageId: `wamid.${phone}.${at.getTime()}`, status: null, from: phone, contactName: name, recipient: null,
    messageType: 'text', phoneNumber: null, phoneNumberId: null, displayPhoneNumber: null, wabaId: null, timestamp: at, raw: { text: { body } },
  })
  // One person on all three channels, and others on one each.
  const shared = '+15045550160'
  tick(5)
  await lead('Rosa', 'Núñez', '(504) 555-0160', { at: minutesAgo(3), message: 'Quiero una consulta de asilo' })
  await wa('15045550160', 'Les escribí también por la página', minutesAgo(2), 'Rosa N.')
  stored('in', shared, 'Y por mensaje de texto', minutesAgo(1))
  await wa('15045550161', 'Solo por WhatsApp', minutesAgo(4), 'Luis')
  tick()
  await sync()

  const all = (await call('GET', '/api/inbox')).json
  assert.deepEqual(all.channels, ['web', 'whatsapp', 'sms'])
  const top = all.rows.slice(0, 4).map((r) => [r.channel, r.preview])
  assert.deepEqual(top, [
    ['sms', 'Y por mensaje de texto'], ['whatsapp', 'Les escribí también por la página'], ['web', 'Quiero una consulta de asilo'], ['whatsapp', 'Solo por WhatsApp'],
  ])
  assert.ok(all.rows.every((r, i) => i === 0 || new Date(all.rows[i - 1].at) >= new Date(r.at)), 'newest first throughout')
  // Each row names the other channels that number has a conversation on.
  const text = all.rows[0]
  assert.deepEqual(text.also.map((a) => a.channel).sort(), ['web', 'whatsapp'])
  assert.deepEqual(all.rows[3].also, [], 'Luis is only on WhatsApp')
  // What only a website message has rides along on its row.
  assert.deepEqual([all.rows[2].name, all.rows[2].lead.status, all.rows[2].waiting], ['Rosa Núñez', 'new', true])

  // The filter is exact.
  for (const channel of ['web', 'whatsapp', 'sms']) {
    const only = (await call('GET', `/api/inbox?channel=${channel}`)).json.rows
    assert.ok(only.length > 0 && only.every((r) => r.channel === channel), channel)
  }
  // The billing paralegal has no website messages: none are listed, asked for or not, and none are named as "also".
  const para = (await call('GET', '/api/inbox', { cookie: cookies.para })).json
  assert.deepEqual(para.channels, ['whatsapp', 'sms'])
  assert.ok(para.rows.every((r) => r.channel !== 'web' && r.also.every((a) => a.channel !== 'web')))
  assert.deepEqual((await call('GET', '/api/inbox?channel=web', { cookie: cookies.para })).json.rows, [])
  // Without texts: no text rows.
  assert.ok((await call('GET', '/api/inbox', { cookie: cookies.notexts })).json.rows.every((r) => r.channel !== 'sms'))
  assert.equal((await call('GET', '/api/inbox', { cookie: '' })).status, 401)
  // Until texts are read into the portal they are not offered as a channel at all.
  const off = (await call('GET', '/api/inbox-off')).json
  assert.deepEqual(off.channels, ['web', 'whatsapp'])
  assert.ok(off.rows.length > 0 && off.rows.every((r) => r.channel !== 'sms' && r.also.every((a) => a.channel !== 'sms')))
  assert.deepEqual(Object.keys((await call('GET', '/api/inbox-off/waiting')).json).sort(), ['web', 'whatsapp'])
})

test('the inbox pages by time across channels without losing or repeating a row, even rows that share an instant', { skip: SKIP }, async () => {
  const everything = (await call('GET', '/api/inbox')).json.rows.map((r) => r.key)
  // Two of the website messages above were stored in the same millisecond.
  const sameInstant = (await db.query(`SELECT COUNT(*)::int AS n FROM (SELECT created_at FROM submissions GROUP BY created_at HAVING COUNT(*) > 1) x`)).rows[0].n
  assert.ok(sameInstant > 0, 'the case this test is for is present')
  const { listInbox } = await import('./inbox/list.js')
  const seen = []
  let next = null
  for (let page = 0; page < 40; page++) {
    const r = await listInbox(db, { accountId: ids.front, before: next ? new Date(next.before) : null, beforeKey: next?.key ?? null, limit: 3, now: new Date(clock.t) })
    seen.push(...r.rows.map((x) => x.key))
    next = r.next
    if (!next) break
  }
  assert.deepEqual(seen, everything)
  assert.equal(new Set(seen).size, seen.length)
  // Over HTTP, with the cursor a page answers with.
  const first = (await call('GET', '/api/inbox?channel=web')).json
  assert.equal(first.next, null, 'everything fits on one page here')
})

test('views and search work across channels, and search words never ride in the address', { skip: SKIP }, async () => {
  // Someone has read Carla's website message: it is no longer waiting.
  await db.query(`UPDATE submissions SET is_read = TRUE WHERE first_name = 'Carla'`)
  const waiting = (await call('GET', '/api/inbox?view=unread')).json.rows
  assert.ok(waiting.length > 0 && waiting.every((r) => r.waiting))
  assert.ok(waiting.some((r) => r.channel === 'web') && !waiting.some((r) => r.name === 'Carla Conpermiso'))
  assert.ok((await call('GET', '/api/inbox')).json.rows.some((r) => r.name === 'Carla Conpermiso'), 'still in the inbox, just not waiting')
  const counts = (await call('GET', '/api/inbox/waiting')).json
  for (const channel of ['web', 'whatsapp', 'sms']) assert.equal(counts[channel], waiting.filter((r) => r.channel === channel).length, channel)
  assert.deepEqual(Object.keys((await call('GET', '/api/inbox/waiting', { cookie: cookies.para })).json).sort(), ['sms', 'whatsapp'])

  // Mine: what I answered or was given.
  const mine = (await call('GET', '/api/inbox?view=mine')).json.rows
  assert.ok(mine.length > 0 && mine.every((r) => r.assignee?.name === 'Front'))
  // Closed: archived website messages and closed chats.
  await db.query(`UPDATE submissions SET is_archived = TRUE WHERE first_name = 'Silvia'`)
  const closed = (await call('GET', '/api/inbox?view=closed')).json.rows
  assert.ok(closed.some((r) => r.channel === 'web' && r.name === 'Silvia Sinpermiso') && closed.every((r) => r.closed))

  // One search, every channel, accents or not, open or closed.
  const find = async (q, channel) => (await call('POST', '/api/inbox/search', { body: { q, channel } })).json.rows
  assert.deepEqual((await find('nunez')).map((r) => r.channel).sort(), ['sms', 'web'], 'the lead by name, and her texts by the name on her lead')
  assert.deepEqual((await find('mensaje de texto')).map((r) => [r.channel, r.match]), [['sms', 'Y por mensaje de texto']])
  assert.deepEqual((await find('(504) 555-0160')).map((r) => r.channel).sort(), ['sms', 'web', 'whatsapp'])
  assert.deepEqual((await find('(504) 555-0160', 'whatsapp')).map((r) => r.channel), ['whatsapp'])
  assert.deepEqual((await find('sinpermiso')).map((r) => r.closed), [true], 'an archived message is still found')
  assert.deepEqual(await find('%'), [])
  // A filter only one channel has narrows the list to that channel.
  const byStatus = (await call('GET', '/api/inbox?status=new')).json.rows
  assert.ok(byStatus.length > 0 && byStatus.every((r) => r.channel === 'web' && r.lead.status === 'new'))
  assert.deepEqual((await call('GET', '/api/inbox?status=retained')).json.rows, [])
  const label = (await db.query(`INSERT INTO wa_labels (name, color) VALUES ('Urgente', 'red') RETURNING id`)).rows[0].id
  await db.query(`INSERT INTO wa_conversation_labels (conversation_id, label_id) SELECT id, $1 FROM wa_conversations WHERE wa_id = '15045550161'`, [label])
  assert.deepEqual((await call('GET', `/api/inbox?label=${label}`)).json.rows.map((r) => [r.channel, r.name, r.labels.map((l) => l.name)]), [['whatsapp', 'Luis', ['Urgente']]])
  // In the address the words search nothing: this is the plain list.
  const viaAddress = (await call('GET', `/api/inbox?q=${encodeURIComponent('mensaje de texto')}`)).json.rows
  assert.deepEqual(viaAddress.map((r) => r.key), (await call('GET', '/api/inbox')).json.rows.map((r) => r.key))
})

// The database is a trip away from the API, and every trip is paid for in
// full: queries sent together cost one, queries sent one after another cost
// one each. This counts the trips a piece of work waits through.
function countingTrips(pool) {
  const sent = []
  let finished = 0
  return {
    query: async (...args) => {
      const q = { after: finished, end: null }
      sent.push(q)
      try { return await pool.query(...args) } finally { q.end = ++finished }
    },
    // The longest run of queries each sent only once the one before had answered.
    trips() {
      const depth = new Map()
      for (const q of [...sent].sort((a, b) => a.end - b.end)) {
        depth.set(q, 1 + Math.max(0, ...sent.filter((p) => p.end !== null && p.end <= q.after).map((p) => depth.get(p) || 0)))
      }
      return Math.max(0, ...depth.values())
    },
    count: () => sent.length,
  }
}

test('a page of the inbox waits on the database twice, and its counts once, however many channels it reads', { skip: SKIP }, async () => {
  const { listInbox, inboxWaiting } = await import('./inbox/list.js')
  const now = new Date(clock.t)
  const page = countingTrips(db)
  const listed = await listInbox(page, { accountId: ids.front, now })
  // The page this is about: every channel on it, names looked up, other channels named.
  assert.deepEqual([...new Set(listed.rows.map((r) => r.channel))].sort(), ['sms', 'web', 'whatsapp'])
  assert.ok(listed.rows.some((r) => r.channel === 'sms' && r.name === 'Rosa Núñez'), 'a text is still named from the lead on file')
  assert.ok(listed.rows.some((r) => r.also.length > 0))
  assert.ok(page.count() >= 6, `the page is several queries (${page.count()})`)
  assert.equal(page.trips(), 2, 'the lists together, then what the listed rows need')
  // The same page over HTTP is the same rows: nothing was lost to the reordering.
  assert.deepEqual((await call('GET', '/api/inbox')).json.rows.map((r) => [r.key, r.name, r.also.length]), listed.rows.map((r) => [r.key, r.name, r.also.length]))

  for (const channel of ['web', 'whatsapp', 'sms']) {
    const one = countingTrips(db)
    const rows = (await listInbox(one, { channels: [channel], accountId: ids.front, now })).rows
    assert.ok(rows.length > 0 && one.trips() <= 2, `${channel}: ${one.trips()} trips`)
  }
  const counts = countingTrips(db)
  const waiting = await inboxWaiting(counts, { now })
  assert.deepEqual(Object.keys(waiting).sort(), ['sms', 'web', 'whatsapp'])
  assert.equal(counts.trips(), 1)
})

// --- a name for a number, and chats marked read ------------------------------------------

const waChat = async (phone, body, at, name = 'Perfil de WhatsApp') => {
  const { recordEvent } = await import('./db/whatsappEvents.js')
  await recordEvent({
    key: `message:wamid.${phone}.${at.getTime()}`, kind: 'message', messageId: `wamid.${phone}.${at.getTime()}`, status: null, from: phone, contactName: name, recipient: null,
    messageType: 'text', phoneNumber: null, phoneNumberId: null, displayPhoneNumber: null, wabaId: null, timestamp: at, raw: { text: { body } },
  })
  return Number((await db.query('SELECT id FROM wa_conversations WHERE wa_id = $1', [phone])).rows[0].id)
}
const callFrom = async (number, at) => Number((await db.query(
  `INSERT INTO rc_calls (rc_record_id, direction, started_at, outcome, classification, classifier_version, scope, counterpart_number, counterpart_key, is_primary, caller_id_name)
   VALUES ($1, 'inbound', $2, 'missed', 'not_answered', 99, 'account', $3, cm_phone_key($3), TRUE, 'WIRELESS CALLER') RETURNING id`,
  [`rec-${number}-${at.getTime()}`, at, number]
)).rows[0].id)

test('a name saved for a number shows on its texts, its WhatsApp chat and its calls, from wherever it was saved', { skip: SKIP }, async () => {
  const { getCall } = await import('./integrations/ringcentral/callLog.js')
  const number = '+15045550170'
  tick()
  stored('in', number, 'Buenas, soy yo otra vez', minutesAgo(1))
  await sync()
  const smsId = await convId(number)
  const waId = await waChat('15045550170', 'Hola', minutesAgo(2), 'Mami')
  const callId = await callFrom(number, minutesAgo(3))
  // Before: each channel names the number its own way.
  assert.notEqual((await getCall(db, callId)).nameSource, 'saved')
  assert.equal((await call('GET', `/api/whatsapp/conversations/${waId}`)).json.savedName, null)

  // Saved once, on the text conversation.
  assert.equal((await call('PUT', `/api/sms/conversations/${smsId}/name`, { body: { name: '  Elena   Ruiz ' } })).json.savedName, 'Elena Ruiz')
  assert.equal((await thread(number)).savedName, 'Elena Ruiz')
  assert.equal((await call('GET', `/api/whatsapp/conversations/${waId}`)).json.savedName, 'Elena Ruiz', 'the WhatsApp chat of the same number')
  const shown = await getCall(db, callId)
  assert.deepEqual([shown.name, shown.nameSource, shown.savedName], ['Elena Ruiz', 'saved', 'Elena Ruiz'], 'and its calls, before the carrier name')
  const rows = (await call('GET', '/api/inbox')).json.rows.filter((r) => r.phoneKey === '5045550170')
  assert.deepEqual(rows.map((r) => [r.channel, r.name]).sort(), [['sms', 'Elena Ruiz'], ['whatsapp', 'Elena Ruiz']])

  // Changed from a call: everywhere follows.
  assert.equal((await call('PUT', '/api/contacts/name', { body: { callId, name: 'Elena Ruiz (hermana de Ana)' } })).json.savedName, 'Elena Ruiz (hermana de Ana)')
  assert.equal((await thread(number)).savedName, 'Elena Ruiz (hermana de Ana)')
  assert.equal((await call('GET', `/api/whatsapp/conversations/${waId}`)).json.savedName, 'Elena Ruiz (hermana de Ana)')

  // Cleared from WhatsApp: gone from all three.
  await call('PUT', `/api/whatsapp/conversations/${waId}/name`, { body: { name: '' } })
  assert.equal((await thread(number)).savedName, null)
  assert.equal((await getCall(db, callId)).nameSource === 'saved', false)

  // Only accounts that work calls may name a caller from a call; a withheld number has nothing to name.
  assert.equal((await call('PUT', '/api/contacts/name', { body: { callId, name: 'X' }, cookie: cookies.para })).status, 403)
  const withheld = Number((await db.query(
    `INSERT INTO rc_calls (rc_record_id, direction, started_at, outcome, classification, classifier_version, scope, counterpart_number, counterpart_key, is_primary)
     VALUES ('rec-withheld-name', 'inbound', $1, 'missed', 'not_answered', 99, 'account', '', '', TRUE) RETURNING id`, [minutesAgo(1)]
  )).rows[0].id)
  assert.equal((await call('PUT', '/api/contacts/name', { body: { callId: withheld, name: 'Alguien' } })).status, 400)
  assert.equal((await call('PUT', '/api/contacts/name', { body: { callId, name: 'x'.repeat(81) } })).status, 400)
  // The name stays out of the activity log.
  const logged = (await db.query(`SELECT details::text FROM billing_audit_events WHERE action LIKE '%.name_saved'`)).rows.map((r) => r.details).join(' ')
  assert.ok(!logged.includes('Elena'))
})

test('names saved on chats before names were shared are kept, and the move happens once', { skip: SKIP }, async () => {
  const waId = await waChat('15045550172', 'Hola', minutesAgo(1))
  // As a chat's name was stored until now: on the chat itself.
  await db.query(`UPDATE wa_conversations SET saved_name = 'Don Tomás', saved_name_by = $2, saved_name_at = $3 WHERE id = $1`, [waId, ids.front, clock.t])
  const migrate = () => execFileSync(process.execPath, [join(__dirname, 'db', 'migrate.js')], { env: { ...process.env, DATABASE_URL: URL_, LOG_LEVEL: 'silent' }, stdio: 'pipe' })
  migrate()
  assert.equal((await call('GET', `/api/whatsapp/conversations/${waId}`)).json.savedName, 'Don Tomás')
  assert.equal((await db.query('SELECT saved_name FROM wa_conversations WHERE id = $1', [waId])).rows[0].saved_name, null, 'moved, not copied')
  // Cleared afterwards, it stays cleared through the next deploy.
  await call('PUT', `/api/whatsapp/conversations/${waId}/name`, { body: { name: '' } })
  migrate()
  assert.equal((await call('GET', `/api/whatsapp/conversations/${waId}`)).json.savedName, null)
})

test('a chat marked read stops waiting until the person writes again', { skip: SKIP }, async () => {
  const number = '+15045550171'
  tick()
  stored('in', number, 'Necesito ayuda', minutesAgo(1))
  await sync()
  const smsId = await convId(number)
  const waId = await waChat('15045550171', 'Hola, ¿están abiertos?', minutesAgo(1))
  const waitingRow = async (channel, id) => (await call('GET', '/api/inbox')).json.rows.find((r) => r.channel === channel && r.id === id)?.waiting
  assert.equal(await waitingRow('sms', smsId), true)
  assert.equal(await waitingRow('whatsapp', waId), true)
  const before = (await call('GET', '/api/inbox/waiting')).json

  // What marking the imported history read does: read through now.
  await db.query('UPDATE sms_conversations SET read_through = $2 WHERE id = $1', [smsId, clock.t])
  await db.query('UPDATE wa_conversations SET read_through = $2 WHERE id = $1', [waId, clock.t])
  assert.equal(await waitingRow('sms', smsId), false)
  assert.equal(await waitingRow('whatsapp', waId), false)
  const after = (await call('GET', '/api/inbox/waiting')).json
  assert.deepEqual([after.sms, after.whatsapp], [before.sms - 1, before.whatsapp - 1], 'the counts drop by those two')
  assert.ok(!(await call('GET', '/api/inbox?view=unread')).json.rows.some((r) => r.id === smsId && r.channel === 'sms'))
  // Still open, still in the inbox: read, not closed.
  assert.equal((await thread(number)).status, 'open')

  // They write again: waiting again.
  tick()
  stored('in', number, '¿Me pueden llamar?', minutesAgo(0))
  await sync()
  await waChat('15045550171', 'Sigo esperando', new Date(clock.t))
  assert.equal(await waitingRow('sms', smsId), true)
  assert.equal(await waitingRow('whatsapp', waId), true)
})

// --- pictures that come with texts ---------------------------------------------------------

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('synthetic photo')])
const copyMedia = () => import('./sms/media.js').then((m) => m.copySmsMedia(db, sms, { now: new Date(clock.t) }))
// A text with something attached, as RingCentral lists it (listed: false is a
// text read before pictures were kept: only "it had one" is known).
function withFiles(number, text, files, { listed = true, at = minutesAgo(2) } = {}) {
  const m = stored('in', number, text, at, { hasAttachment: true })
  const list = files.map((f, i) => ({ id: String(7000 + rc.seq * 10 + i), kind: f.kind || 'image', mime: f.type, filename: f.filename ?? null }))
  if (listed) m.attachments = list
  rc.lists.set(m.id, list)
  list.forEach((a, i) => { if (files[i].bytes) rc.files.set(`${m.id}/${a.id}`, { bytes: files[i].bytes, type: files[i].type }) })
  return m
}
async function fetchFile(id, cookie = cookies.front) {
  const res = await fetch(`${base}/api/sms/media/${id}`, { headers: { Cookie: cookie } })
  return { status: res.status, type: res.headers.get('content-type'), disposition: res.headers.get('content-disposition'), nosniff: res.headers.get('x-content-type-options'), bytes: Buffer.from(await res.arrayBuffer()) }
}
const lastMessage = async (number) => (await thread(number)).messages.at(-1)

test('a picture that comes with a text is copied once and shown in the thread to those who read texts', { skip: SKIP }, async () => {
  const num = '+15045550180'
  const m = withFiles(num, 'mira la carta', [{ type: 'image/jpeg', bytes: JPEG }, { type: 'text/html', kind: 'document', filename: 'carta.html', bytes: Buffer.from('<script>alert(1)</script>') }])
  tick()
  await sync()
  let msg = await lastMessage(num)
  assert.equal(msg.body, 'mira la carta')
  assert.deepEqual(msg.media.map((f) => [f.kind, f.status]), [['image', 'pending'], ['document', 'pending']], 'listed with the text, waiting to be copied')

  await copyMedia()
  msg = await lastMessage(num)
  assert.deepEqual(msg.media.map((f) => [f.kind, f.status, f.mime]), [['image', 'stored', 'image/jpeg'], ['document', 'stored', 'application/octet-stream']])
  assert.equal(msg.attachmentState, null)

  const photo = await fetchFile(msg.media[0].id)
  assert.equal(photo.status, 200)
  assert.ok(photo.bytes.equals(JPEG), 'the bytes RingCentral had')
  assert.equal(photo.type, 'image/jpeg')
  assert.match(photo.disposition, /^inline; filename\*=UTF-8''text-image-\d+\.jpg$/)
  assert.equal(photo.nosniff, 'nosniff')
  // A page a stranger sent never runs on the portal's address: it downloads.
  const page = await fetchFile(msg.media[1].id)
  assert.equal(page.type, 'application/octet-stream')
  assert.match(page.disposition, /^attachment; filename\*=UTF-8''carta\.html$/)

  assert.equal((await fetchFile(msg.media[0].id, cookies.notexts)).status, 403, 'not for an account without texts')
  assert.equal((await fetchFile(msg.media[0].id, '')).status, 401)

  // Copied once: the next runs and reads ask RingCentral for nothing more.
  const before = rc.asked.length
  tick(); await sync(); await copyMedia()
  assert.equal(rc.asked.filter(([, id]) => id === m.id).length, 2, 'two files, each fetched once')
  assert.equal(rc.asked.length, before)
})

test('a text read before pictures were kept has its list asked for, and what RingCentral no longer has says so', { skip: SKIP }, async () => {
  const num = '+15045550181'
  const old = withFiles(num, 'foto', [{ type: 'image/png', bytes: Buffer.from('png-bytes') }], { listed: false, at: minutesAgo(4) })
  const lost = withFiles(num, '', [{ type: 'image/jpeg' }], { listed: false, at: minutesAgo(3) })
  rc.lists.delete(lost.id) // its record is gone from RingCentral
  const gone = withFiles(num, 'otra', [{ type: 'image/jpeg' }], { at: minutesAgo(2) }) // listed, but the file is gone
  const huge = withFiles(num, 'video', [{ type: 'video/mp4', kind: 'video', bytes: Buffer.alloc(16 * 1024 * 1024 + 1) }], { at: minutesAgo(1) })
  tick()
  await sync()
  let msgs = (await thread(num)).messages
  assert.deepEqual(msgs.map((x) => [x.media.length, x.attachmentState]), [[0, 'pending'], [0, 'pending'], [1, null], [1, null]])

  await copyMedia()
  msgs = (await thread(num)).messages
  const byBody = Object.fromEntries(msgs.map((x) => [x.body ?? '', x]))
  assert.deepEqual(byBody.foto.media.map((f) => [f.status, f.mime]), [['stored', 'image/png']], 'listed late, then copied')
  assert.equal(byBody[''].attachmentState, 'gone', 'RingCentral no longer has the text: not available')
  assert.equal(byBody.otra.media[0].status, 'failed')
  assert.equal(byBody.video.media[0].status, 'too_large')
  assert.equal(rc.asked.filter(([what, id]) => what === 'list' && id === old.id).length, 1)

  // Nothing more is asked about any of them.
  const before = rc.asked.length
  clock.t = new Date(clock.t.getTime() + 24 * 3600 * 1000)
  await copyMedia()
  assert.equal(rc.asked.length, before)
  // A file RingCentral no longer has is not asked for again; a file too large is never re-fetched.
  assert.equal(rc.asked.filter(([what, id]) => what === 'file' && id === gone.id).length, 1)
  assert.equal(rc.asked.filter(([what, id]) => what === 'file' && id === huge.id).length, 1)
})

test('while RingCentral says to wait nothing is asked, and the wait costs no try', { skip: SKIP }, async () => {
  const num = '+15045550182'
  withFiles(num, 'espera', [{ type: 'image/jpeg', bytes: JPEG }])
  tick()
  await sync()
  const before = rc.asked.length
  rc.backoff = new Date(clock.t.getTime() + 60000)
  await copyMedia()
  assert.equal(rc.asked.length, before, 'not even asked')
  rc.backoff = null
  await copyMedia()
  const msg = await lastMessage(num)
  assert.equal(msg.media[0].status, 'stored')
  const row = (await db.query('SELECT attempts FROM sms_media WHERE id = $1', [msg.media[0].id])).rows[0]
  assert.equal(row.attempts, 1)
})

test('a hidden number’s pictures are not fetched, and stop being served once it is hidden', { skip: SKIP }, async () => {
  const num = '+15045550183'
  withFiles(num, 'uno', [{ type: 'image/jpeg', bytes: JPEG }])
  tick()
  await sync()
  await copyMedia()
  const shown = (await lastMessage(num)).media[0]
  assert.equal((await fetchFile(shown.id)).status, 200)
  // A second picture arrives, then the number is hidden before it is copied.
  const later = withFiles(num, 'dos', [{ type: 'image/jpeg', bytes: JPEG }])
  tick()
  await sync()
  await db.query(`INSERT INTO wa_hidden_numbers (wa_id) VALUES ('15045550183')`)
  await copyMedia()
  assert.equal(rc.asked.some(([what, id]) => what === 'file' && id === later.id), false, 'not fetched')
  assert.equal((await fetchFile(shown.id)).status, 404, 'no longer served')
})

// --- RingCentral's side, without the network ---------------------------------------------

test('texts are read from RingCentral one conversation at a time: a text to several people is left out', async () => {
  const { listSmsMessages } = await import('./integrations/ringcentral/sms.js')
  const pages = [
    { records: [
      { id: 1, type: 'SMS', direction: 'Inbound', from: { phoneNumber: '+15045550170' }, to: [{ phoneNumber: '+15049106508' }], subject: 'Hola', creationTime: '2026-12-08T15:00:00Z', messageStatus: 'Received' },
      { id: 2, type: 'SMS', direction: 'Outbound', from: { phoneNumber: '+15049106508' }, to: [{ phoneNumber: '+15045550170', messageStatus: 'Delivered' }], subject: 'Buenas', creationTime: '2026-12-08T15:01:00Z' },
      { id: 3, type: 'SMS', direction: 'Outbound', from: { phoneNumber: '+15049106508' }, to: [{ phoneNumber: '+15045550171' }, { phoneNumber: '+15045550172' }], subject: 'A todos', creationTime: '2026-12-08T15:02:00Z', messageStatus: 'Sent' },
    ], paging: { totalPages: 2 } },
    { records: [
      { id: 4, type: 'SMS', direction: 'Inbound', from: { phoneNumber: '+15045550173' }, to: [{ phoneNumber: '+15049106508' }], subject: '', creationTime: '2026-12-08T14:00:00Z', attachments: [{ type: 'MmsImage' }] },
      { id: 5, type: 'Fax', direction: 'Inbound', from: { phoneNumber: '+15045550174' }, creationTime: '2026-12-08T14:30:00Z' },
      { id: 6, type: 'SMS', direction: 'Inbound', from: { name: 'no number' }, subject: 'x', creationTime: '2026-12-08T14:40:00Z' },
    ], paging: { totalPages: 2 } },
  ]
  const asked = []
  const fetchImpl = async (url) => {
    const u = new URL(url)
    asked.push(Object.fromEntries(u.searchParams))
    const body = pages[Number(u.searchParams.get('page')) - 1]
    return { status: 200, ok: true, headers: { get: () => null }, text: async () => JSON.stringify(body), json: async () => body }
  }
  const config = { configured: true, serverUrl: 'https://platform.ringcentral.com' }
  const out = await listSmsMessages(null, config, { dateFrom: new Date('2026-09-09T00:00:00Z'), deps: { getToken: async () => 't', fetchImpl } })
  assert.deepEqual(out.map((m) => [m.id, m.direction, m.otherKey, m.text, m.status, m.hasAttachment]), [
    ['4', 'in', '5045550173', '', null, true],
    ['1', 'in', '5045550170', 'Hola', 'Received', false],
    ['2', 'out', '5045550170', 'Buenas', 'Delivered', false],
  ])
  assert.equal(out.truncated, false)
  assert.deepEqual(asked.map((q) => [q.messageType, q.page, q.direction]), [['SMS', '1', undefined], ['SMS', '2', undefined]], 'both directions, every page')
  // Stopped at the page limit: it says so instead of looking complete.
  assert.equal((await listSmsMessages(null, config, { dateFrom: new Date(), deps: { getToken: async () => 't', fetchImpl }, maxPages: 1 })).truncated, true)
})

test('a text’s pictures are listed and fetched by id from RingCentral only, and a file past the limit is not kept', async () => {
  const { mediaAttachments, downloadSmsAttachment, smsMessageAttachments } = await import('./integrations/ringcentral/sms.js')
  assert.deepEqual(mediaAttachments({ attachments: [
    { id: 11, type: 'Text', contentType: 'text/plain' },
    { id: 12, type: 'MmsAttachment', contentType: 'application/smil' },
    { id: 13, type: 'MmsAttachment', contentType: 'image/jpeg; name=a.jpg' },
    { id: 14, type: 'MmsAttachment', contentType: 'audio/amr', fileName: ' voice.amr ' },
    { id: 15, type: 'MmsAttachment', contentType: 'application/pdf', fileName: 'carta.pdf' },
    { id: '../16', type: 'MmsAttachment', contentType: 'image/png' },
  ] }), [
    { id: '13', kind: 'image', mime: 'image/jpeg', filename: null },
    { id: '14', kind: 'audio', mime: 'audio/amr', filename: 'voice.amr' },
    { id: '15', kind: 'document', mime: 'application/pdf', filename: 'carta.pdf' },
  ], 'the words, the layout file and a malformed id are left out')

  const urls = []
  const body = (bytes, type = 'image/jpeg', status = 200, extra = {}) => ({
    status, ok: status < 300,
    headers: { get: (h) => ({ 'content-type': type, ...extra })[h.toLowerCase()] ?? null },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
    text: async () => JSON.stringify({ attachments: [{ id: 21, type: 'MmsAttachment', contentType: 'image/png', uri: 'https://elsewhere.example/steal' }] }),
  })
  let next = () => body(JPEG)
  const fetchImpl = async (url, init) => { urls.push([url, init.headers.Authorization]); return next() }
  const config = { configured: true, serverUrl: 'https://platform.ringcentral.com' }
  const deps = { getToken: async () => 'tok', fetchImpl }

  const ok = await downloadSmsAttachment(null, config, '555', '21', { maxBytes: 1000, deps })
  assert.equal(ok.ok, true)
  assert.ok(ok.bytes.equals(JPEG))
  assert.equal(ok.mimeType, 'image/jpeg')
  // The address is built from the ids; a record's own uri is never followed.
  assert.deepEqual(urls.at(-1), ['https://platform.ringcentral.com/restapi/v1.0/account/~/extension/~/message-store/555/content/21', 'Bearer tok'])
  const listed = await smsMessageAttachments(null, config, '555', { deps })
  assert.deepEqual(listed.attachments, [{ id: '21', kind: 'image', mime: 'image/png', filename: null }])
  assert.ok(urls.every(([u]) => u.startsWith('https://platform.ringcentral.com/restapi/')), 'the token goes nowhere else')

  const asked = urls.length
  assert.equal((await downloadSmsAttachment(null, config, '../me', '21', { maxBytes: 1000, deps })).ok, false)
  assert.equal((await downloadSmsAttachment(null, config, '555', '21/../../x', { maxBytes: 1000, deps })).ok, false)
  assert.equal(urls.length, asked, 'a bad id is refused before anything is asked')

  const big = await downloadSmsAttachment(null, config, '555', '21', { maxBytes: 4, deps })
  assert.deepEqual([big.ok, big.tooLarge, big.byteSize], [false, true, JPEG.length])
  // As Node's fetch really answers: a stream, read in pieces, cut off past the limit.
  const streamed = (bytes) => ({ ...body(bytes), body: new Blob([bytes]).stream(), arrayBuffer: undefined })
  next = () => streamed(JPEG)
  const piece = await downloadSmsAttachment(null, config, '555', '21', { maxBytes: 1000, deps })
  assert.ok(piece.ok && piece.bytes.equals(JPEG), 'a stream is read whole')
  next = () => streamed(Buffer.alloc(300 * 1024))
  const cut = await downloadSmsAttachment(null, config, '555', '21', { maxBytes: 100 * 1024, deps })
  assert.deepEqual([cut.ok, cut.tooLarge], [false, true], 'a file with no stated size stops at the limit')
  next = () => body(Buffer.alloc(10), 'image/jpeg', 200, { 'content-length': '99999999' })
  assert.equal((await downloadSmsAttachment(null, config, '555', '21', { maxBytes: 1000, deps })).tooLarge, true, 'a declared size past the limit is not read')
  next = () => body(Buffer.alloc(0), 'application/json', 404)
  assert.equal((await downloadSmsAttachment(null, config, '555', '21', { maxBytes: 1000, deps })).gone, true)
  next = () => body(Buffer.alloc(0), 'application/json', 429, { 'retry-after': '30' })
  assert.equal((await downloadSmsAttachment(null, config, '555', '21', { maxBytes: 1000, deps })).rateLimited, true)
})
