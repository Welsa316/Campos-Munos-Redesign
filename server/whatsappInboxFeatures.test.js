// The WhatsApp inbox beyond text: photos, voice notes and documents (in and
// out), search, labels, saved names and forwarding. Real HTTP and a real
// Postgres; synthetic people, numbers and files.
//
// Uses its own database (<TEST_DATABASE_URL's name>_wafeatures, created if
// missing). The name must contain "test"; the schema is dropped and rebuilt.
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
const DB_NAME = `${baseName}_wafeatures`
const URL_ = (() => { try { const u = new URL(BASE_URL); u.pathname = `/${DB_NAME}`; return u.toString() } catch { return '' } })()
const migrate = () => execFileSync(process.execPath, [join(__dirname, 'db', 'migrate.js')], { env: { ...process.env, DATABASE_URL: URL_, LOG_LEVEL: 'silent' }, stdio: 'pipe' })

let server, base, db
const cookies = {}

// Files as their first bytes say they are.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('synthetic png body')])
const PDF = Buffer.from('%PDF-1.7\nsynthetic pdf body')
const OGG = Buffer.from('OggS synthetic voice note')
const PROGRAM = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64, 1)])

// What Meta holds, by media id, and everything the portal asked it to do.
const atMeta = new Map()
const sent = []
const uploaded = []
let nextSend = null
const sender = {
  mode: 'mock',
  describe: () => ({ mode: 'mock' }),
  sendTemplate: async () => { throw new Error('not used') },
  sendText: async (m) => { sent.push({ type: 'text', ...m }); return { ok: true, providerMessageId: `wamid.T.${Math.random().toString(36).slice(2)}`, simulated: true } },
  uploadMedia: async (f) => { uploaded.push(f); return { ok: true, mediaId: `UP${uploaded.length}` } },
  sendMedia: async (m) => {
    sent.push({ type: 'file', ...m })
    const forced = nextSend
    nextSend = null
    return forced || { ok: true, providerMessageId: `wamid.F.${Math.random().toString(36).slice(2)}`, simulated: true }
  },
  downloadMedia: async (id) => atMeta.get(id) ?? { ok: false, gone: true, error: { code: 'http_404' } },
}

before(async () => {
  if (SKIP) return
  process.env.JWT_SECRET = 'wa-features-test-secret-0123456789abcdef'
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
  migrate()
  db = new pg.Pool({ connectionString: URL_ })

  const staff = await import('./scripts/staff.js')
  const quiet = () => {}
  await staff.run(db, 'create', { email: 'front@example.test', name: 'Front', role: 'front_desk' }, quiet)
  await staff.run(db, 'create', { email: 'second@example.test', name: 'Second', role: 'front_desk' }, quiet)
  // The Office Manager role reads and manages but does not send.
  await staff.run(db, 'create', { email: 'manager@example.test', name: 'Manager', role: 'office_manager' }, quiet)
  await staff.run(db, 'create', { email: 'reader@example.test', name: 'Reader', role: 'front_desk' }, quiet)
  await db.query(`UPDATE admin_users SET capability_revokes = '{whatsapp.manage,whatsapp.send}' WHERE email = 'reader@example.test'`)
  for (const key of ['front', 'second', 'manager', 'reader']) {
    const email = `${key}@example.test`
    const u = (await db.query('SELECT id, token_version FROM admin_users WHERE email = $1', [email])).rows[0]
    cookies[key] = `token=${jwt.sign({ id: u.id, email, tv: u.token_version }, process.env.JWT_SECRET)}`
  }

  const express = (await import('express')).default
  const cookieParser = (await import('cookie-parser')).default
  const { createWhatsappInboxRouter } = await import('./routes/whatsappInbox.js')
  const app = express()
  app.use(cookieParser())
  app.use(express.json({ limit: '100kb' }))
  app.use('/api/whatsapp', createWhatsappInboxRouter({ env: { WHATSAPP_SENDING_ENABLED: 'true' }, whatsappProvider: sender }))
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

async function call(method, path, { body, cookie = cookies.front } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* empty */ }
  return { status: res.status, json }
}

async function upload(bytes, filename, { cookie = cookies.front } = {}) {
  const res = await fetch(`${base}/api/whatsapp/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(filename), Cookie: cookie },
    body: bytes,
  })
  return { status: res.status, json: await res.json().catch(() => null) }
}

async function fetchFile(id, { cookie = cookies.front } = {}) {
  const res = await fetch(`${base}/api/whatsapp/media/${id}`, { headers: { Cookie: cookie } })
  return { status: res.status, type: res.headers.get('content-type'), disposition: res.headers.get('content-disposition'), bytes: Buffer.from(await res.arrayBuffer()) }
}

// A message as the webhook stores it. raw is Meta's message object.
async function inbound(phone, messageType, raw, { name = 'Cliente', at = new Date(), numberId = null } = {}) {
  const id = `wamid.IN.${phone}.${Math.random().toString(36).slice(2)}`
  const { recordEvent } = await import('./db/whatsappEvents.js')
  await recordEvent({
    key: `message:${id}`, kind: 'message', messageId: id, status: null, from: phone, contactName: name, recipient: null,
    messageType, phoneNumberId: numberId, displayPhoneNumber: null, wabaId: null, timestamp: at, raw,
  })
}
const text = (phone, body, opts) => inbound(phone, 'text', { text: { body } }, opts)
const copy = async () => (await import('./whatsapp/media.js')).copyPendingMedia(db, sender)
const convId = async (phone) => Number((await db.query('SELECT id FROM wa_conversations WHERE wa_id = $1', [phone])).rows[0].id)
const thread = async (phone, cookie) => (await call('GET', `/api/whatsapp/conversations/${await convId(phone)}`, { cookie })).json
const search = async (q, label) => (await call('POST', '/api/whatsapp/conversations/search', { body: { q, label } })).json
const key = () => `k-${Math.random().toString(36).slice(2)}-${Date.now()}`

// --- Which firm number answers ---------------------------------------------------

test('a reply goes out from the firm number the client last wrote to, and their files are fetched from it', { skip: SKIP }, async () => {
  const phone = '15045553001'
  const MAIN = '111853225061046'
  const REMINDERS = '222853225061046'
  await text(phone, 'Hola', { numberId: MAIN, at: new Date(Date.now() - 60_000) })
  // The client answers a payment reminder, which came from the other number.
  atMeta.set('RECEIPT1', { ok: true, bytes: PNG, mimeType: 'image/png' })
  await inbound(phone, 'image', { image: { id: 'RECEIPT1', mime_type: 'image/png' } }, { numberId: REMINDERS })

  const asked = []
  const original = sender.downloadMedia
  sender.downloadMedia = async (id, opts) => { asked.push(opts?.from); return original(id, opts) }
  try { assert.deepEqual(await copy(), { copied: 1, failed: 0 }) } finally { sender.downloadMedia = original }
  assert.deepEqual(asked, [REMINDERS])

  sent.length = 0
  uploaded.length = 0
  const id = await convId(phone)
  assert.equal((await call('POST', `/api/whatsapp/conversations/${id}/messages`, { body: { body: 'Recibido', clientKey: key() } })).status, 201)
  const up = await upload(PDF, 'Recibo.pdf')
  assert.equal((await call('POST', `/api/whatsapp/conversations/${id}/messages`, { body: { body: '', clientKey: key(), mediaId: up.json.id } })).status, 201)
  assert.deepEqual(sent.map((m) => m.from), [REMINDERS, REMINDERS])
  assert.deepEqual(uploaded.map((f) => f.from), [REMINDERS])

  // When they write to the main number again, the answer follows them there.
  await text(phone, 'Otra pregunta', { numberId: MAIN })
  sent.length = 0
  await call('POST', `/api/whatsapp/conversations/${id}/messages`, { body: { body: 'Dígame', clientKey: key() } })
  assert.deepEqual(sent.map((m) => m.from), [MAIN])
})

// --- Files clients send ----------------------------------------------------------

test('a photo a client sends is copied from WhatsApp and can be opened in the thread', { skip: SKIP }, async () => {
  const phone = '15045551001'
  atMeta.set('MEDIA1', { ok: true, bytes: PNG, mimeType: 'image/png' })
  await inbound(phone, 'image', { image: { id: 'MEDIA1', mime_type: 'image/png', caption: 'Mi pasaporte' } })

  // Before the copy the thread says a photo is on its way, not nothing.
  const before_ = (await thread(phone)).messages[0]
  assert.equal(before_.body, 'Mi pasaporte')
  assert.deepEqual({ kind: before_.media.kind, status: before_.media.status, id: before_.media.id }, { kind: 'image', status: 'pending', id: null })

  assert.deepEqual(await copy(), { copied: 1, failed: 0 })
  const m = (await thread(phone)).messages[0]
  assert.equal(m.media.status, 'stored')
  assert.equal(m.media.size, PNG.length)

  // A colleague who may only read still sees it, byte for byte.
  const file = await fetchFile(m.media.id, { cookie: cookies.reader })
  assert.equal(file.status, 200)
  assert.equal(file.type, 'image/png')
  assert.ok(file.bytes.equals(PNG))
  assert.match(file.disposition, /^inline/)

  // A second pass has nothing left to do (the file is fetched once).
  assert.deepEqual(await copy(), { copied: 0, failed: 0 })
})

test('a voice note is marked as one, and a document keeps its name', { skip: SKIP }, async () => {
  const phone = '15045551002'
  atMeta.set('VOICE1', { ok: true, bytes: OGG, mimeType: 'audio/ogg; codecs=opus' })
  atMeta.set('DOC1', { ok: true, bytes: PDF, mimeType: 'application/pdf' })
  await inbound(phone, 'audio', { audio: { id: 'VOICE1', mime_type: 'audio/ogg; codecs=opus', voice: true } })
  await inbound(phone, 'document', { document: { id: 'DOC1', mime_type: 'application/pdf', filename: 'Acta de nacimiento.pdf' } })
  await copy()
  const [voice, doc] = (await thread(phone)).messages
  assert.deepEqual({ kind: voice.media.kind, voice: voice.media.voice, mime: voice.media.mime }, { kind: 'audio', voice: true, mime: 'audio/ogg' })
  assert.equal((await fetchFile(voice.media.id)).type, 'audio/ogg')
  assert.equal(doc.media.filename, 'Acta de nacimiento.pdf')
  assert.match((await fetchFile(doc.media.id)).disposition, /Acta%20de%20nacimiento\.pdf/)
  // The list names what arrived instead of showing a blank line.
  const row = (await call('GET', '/api/whatsapp/conversations?view=open')).json.find((c) => c.phone === phone)
  assert.equal(row.previewType, 'document')
})

test('a file that could run as a page is only ever handed over as a download', { skip: SKIP }, async () => {
  const phone = '15045551003'
  const page = Buffer.from('<html><script>alert(1)</script></html>')
  atMeta.set('HTML1', { ok: true, bytes: page, mimeType: 'text/html' })
  await inbound(phone, 'document', { document: { id: 'HTML1', mime_type: 'text/html', filename: 'form.html' } })
  await copy()
  const file = await fetchFile((await thread(phone)).messages[0].media.id)
  assert.equal(file.type, 'application/octet-stream')
  assert.match(file.disposition, /^attachment/)
})

test('a file WhatsApp cannot give yet is tried again; one it no longer has, or one too large, is said so', { skip: SKIP }, async () => {
  const phone = '15045551004'
  atMeta.set('LATE1', { ok: false, error: { code: 'network_error' } })
  atMeta.set('BIG1', { ok: false, tooLarge: true, byteSize: 50_000_000, error: { code: 'too_large' } })
  await inbound(phone, 'image', { image: { id: 'LATE1', mime_type: 'image/png' } })
  await inbound(phone, 'video', { video: { id: 'BIG1', mime_type: 'video/mp4' } })
  await inbound(phone, 'image', { image: { id: 'NEVER-AT-META', mime_type: 'image/png' } })
  assert.deepEqual(await copy(), { copied: 0, failed: 3 })
  const [late, big, gone] = (await thread(phone)).messages
  assert.equal(late.media.status, 'pending')
  assert.deepEqual({ status: big.media.status, size: big.media.size }, { status: 'too_large', size: 50_000_000 })
  assert.equal(gone.media.status, 'failed')

  // Not retried at once (the wait grows with each try)…
  atMeta.set('LATE1', { ok: true, bytes: PNG, mimeType: 'image/png' })
  assert.deepEqual(await copy(), { copied: 0, failed: 0 })
  // …but once the wait has passed it is, and the photo arrives.
  await db.query(`UPDATE wa_media SET updated_at = NOW() - INTERVAL '11 minutes' WHERE status = 'pending'`)
  assert.deepEqual(await copy(), { copied: 1, failed: 0 })
  assert.equal((await thread(phone)).messages[0].media.status, 'stored')
})

test('deleting a message deletes its file; deleting a chat deletes every file in it', { skip: SKIP }, async () => {
  const phone = '15045551005'
  atMeta.set('DEL1', { ok: true, bytes: PNG, mimeType: 'image/png' })
  atMeta.set('DEL2', { ok: true, bytes: PDF, mimeType: 'application/pdf' })
  await inbound(phone, 'image', { image: { id: 'DEL1', mime_type: 'image/png' } })
  await inbound(phone, 'document', { document: { id: 'DEL2', mime_type: 'application/pdf', filename: 'a.pdf' } })
  await copy()
  const [photo, doc] = (await thread(phone)).messages
  const id = await convId(phone)

  assert.equal((await call('DELETE', `/api/whatsapp/conversations/${id}/messages/${photo.key}`)).status, 200)
  assert.equal((await fetchFile(photo.media.id)).status, 404)
  assert.equal((await db.query('SELECT 1 FROM wa_media WHERE id = $1', [photo.media.id])).rowCount, 0, 'the bytes are gone, not just hidden')
  assert.equal((await fetchFile(doc.media.id)).status, 200, 'the other file in the chat is untouched')

  assert.equal((await call('DELETE', `/api/whatsapp/conversations/${id}`)).status, 200)
  assert.equal((await fetchFile(doc.media.id)).status, 404)
  assert.equal((await db.query('SELECT 1 FROM wa_media WHERE id = $1', [doc.media.id])).rowCount, 0)
  // And a later pass does not fetch them back.
  assert.deepEqual(await copy(), { copied: 0, failed: 0 })
})

test('a message deleted while its file was on the way leaves no file behind', { skip: SKIP }, async () => {
  const phone = '15045551006'
  await inbound(phone, 'image', { image: { id: 'RACE1', mime_type: 'image/png' } })
  const id = await convId(phone)
  const keyOf = (await thread(phone)).messages[0].key
  // Meta answers only after the message has been deleted from the portal.
  atMeta.set('RACE1', null)
  const original = sender.downloadMedia
  sender.downloadMedia = async () => {
    await call('DELETE', `/api/whatsapp/conversations/${id}/messages/${keyOf}`)
    return { ok: true, bytes: PNG, mimeType: 'image/png' }
  }
  try { await copy() } finally { sender.downloadMedia = original }
  assert.equal((await db.query(`SELECT 1 FROM wa_media m JOIN whatsapp_events e ON e.id = m.event_id WHERE e.from_wa_id = $1`, [phone])).rowCount, 0)
})

// --- Files staff send ------------------------------------------------------------

test('a document attached in the portal is sent with its caption and shows in the thread', { skip: SKIP }, async () => {
  const phone = '15045552001'
  await text(phone, 'Necesito la carta')
  const up = await upload(PDF, 'Carta de cita.pdf')
  assert.equal(up.status, 201)
  assert.deepEqual({ kind: up.json.kind, filename: up.json.filename, size: up.json.size }, { kind: 'document', filename: 'Carta de cita.pdf', size: PDF.length })

  sent.length = 0
  uploaded.length = 0
  const id = await convId(phone)
  const r = await call('POST', `/api/whatsapp/conversations/${id}/messages`, { body: { body: 'Aquí está', clientKey: key(), mediaId: up.json.id } })
  assert.equal(r.status, 201)
  assert.equal(r.json.message.status, 'sent')
  // Meta got the file itself, then a message naming the id it returned.
  assert.ok(uploaded[0].bytes.equals(PDF))
  assert.equal(uploaded[0].mimeType, 'application/pdf')
  assert.deepEqual(
    { to: sent[0].to, kind: sent[0].kind, mediaId: sent[0].mediaId, caption: sent[0].caption, filename: sent[0].filename },
    { to: phone, kind: 'document', mediaId: 'UP1', caption: 'Aquí está', filename: 'Carta de cita.pdf' }
  )
  const out = (await thread(phone, cookies.manager)).messages.find((m) => m.direction === 'out')
  assert.equal(out.body, 'Aquí está')
  assert.equal(out.media.filename, 'Carta de cita.pdf')
  assert.ok((await fetchFile(out.media.id, { cookie: cookies.manager })).bytes.equals(PDF))

  // The same attachment cannot ride on a second message.
  const again = await call('POST', `/api/whatsapp/conversations/${id}/messages`, { body: { body: '', clientKey: key(), mediaId: up.json.id } })
  assert.equal(again.status, 409)
  assert.equal(again.json.code, 'attachment_gone')
  assert.equal(sent.length, 1)
})

test('a photo can be sent with no words at all, and the list says what was sent', { skip: SKIP }, async () => {
  const phone = '15045552002'
  await text(phone, 'Hola')
  const up = await upload(PNG, 'foto.png')
  const id = await convId(phone)
  const r = await call('POST', `/api/whatsapp/conversations/${id}/messages`, { body: { body: '', clientKey: key(), mediaId: up.json.id } })
  assert.equal(r.status, 201)
  const row = (await call('GET', '/api/whatsapp/conversations?view=open')).json.find((c) => c.phone === phone)
  assert.deepEqual({ preview: row.preview, previewType: row.previewType, dir: row.lastDirection }, { preview: '[image]', previewType: 'image', dir: 'out' })
})

test('what a file is comes from its bytes: a program renamed .pdf is refused, and so is a photo over the limit', { skip: SKIP }, async () => {
  const renamed = await upload(PROGRAM, 'contract.pdf')
  assert.equal(renamed.status, 415)
  assert.equal(renamed.json.code, 'bad_type')
  const { MAX_IMAGE_BYTES, MAX_MEDIA_BYTES } = await import('./whatsapp/media.js')
  const bigPhoto = await upload(Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)]), 'big.png')
  assert.equal(bigPhoto.status, 413)
  const huge = await upload(Buffer.concat([PDF, Buffer.alloc(MAX_MEDIA_BYTES)]), 'huge.pdf')
  assert.equal(huge.status, 413)
  assert.equal(huge.json.code, 'too_large')
  assert.equal((await upload(Buffer.alloc(0), 'empty.pdf')).status, 400)
  // A path in the name is not kept.
  assert.equal((await upload(PDF, '../../etc/passwd.pdf')).json.filename, 'passwd.pdf')
})

test('an attachment belongs to the person who attached it, and sending needs the right to send', { skip: SKIP }, async () => {
  const phone = '15045552003'
  await text(phone, 'Hola')
  const id = await convId(phone)
  const mine = await upload(PDF, 'mine.pdf')
  const theirs = await call('POST', `/api/whatsapp/conversations/${id}/messages`, { body: { body: 'x', clientKey: key(), mediaId: mine.json.id }, cookie: cookies.second })
  assert.equal(theirs.status, 409)
  assert.equal(theirs.json.code, 'attachment_gone')
  // Not yet part of any message: nobody can open it as if it were.
  assert.equal((await fetchFile(mine.json.id)).status, 404)
  // The Office Manager reads the inbox but does not send: no attaching either.
  assert.equal((await upload(PDF, 'x.pdf', { cookie: cookies.manager })).status, 403)
  // Taking an attachment back removes it.
  assert.equal((await call('DELETE', `/api/whatsapp/uploads/${mine.json.id}`, { cookie: cookies.second })).status, 200)
  assert.equal((await db.query('SELECT 1 FROM wa_media WHERE id = $1', [mine.json.id])).rowCount, 1, 'only its owner can take it back')
  assert.equal((await call('DELETE', `/api/whatsapp/uploads/${mine.json.id}`)).status, 200)
  assert.equal((await db.query('SELECT 1 FROM wa_media WHERE id = $1', [mine.json.id])).rowCount, 0)
})

test('when WhatsApp refuses a file the attachment is kept, so it can be sent again without choosing it again', { skip: SKIP }, async () => {
  const phone = '15045552004'
  await text(phone, 'Hola')
  const id = await convId(phone)
  const up = await upload(PDF, 'retry.pdf')
  nextSend = { ok: false, outcome: 'failed', error: { code: 131000, message: 'Something went wrong' } }
  const first = await call('POST', `/api/whatsapp/conversations/${id}/messages`, { body: { body: '', clientKey: key(), mediaId: up.json.id } })
  assert.equal(first.json.message.status, 'failed')
  const second = await call('POST', `/api/whatsapp/conversations/${id}/messages`, { body: { body: '', clientKey: key(), mediaId: up.json.id } })
  assert.equal(second.status, 201)
  assert.equal(second.json.message.status, 'sent')
})

test('an attachment nobody sends is removed after an hour, and never one that was sent', { skip: SKIP }, async () => {
  const phone = '15045552005'
  await text(phone, 'Hola')
  const kept = await upload(PDF, 'sent.pdf')
  await call('POST', `/api/whatsapp/conversations/${await convId(phone)}/messages`, { body: { body: '', clientKey: key(), mediaId: kept.json.id } })
  const left = await upload(PDF, 'left.pdf')
  await db.query(`UPDATE wa_media SET created_at = NOW() - INTERVAL '2 hours' WHERE id = ANY($1)`, [[kept.json.id, left.json.id]])
  const { purgeUnsentUploads } = await import('./whatsapp/media.js')
  assert.equal(await purgeUnsentUploads(db), 1)
  assert.equal((await db.query('SELECT id FROM wa_media WHERE id = ANY($1)', [[kept.json.id, left.json.id]])).rows.map((r) => Number(r.id)).join(), String(kept.json.id))
})

// --- Search ----------------------------------------------------------------------

test('search finds a chat by what was said, by number, by any of its names, and in closed chats too', { skip: SKIP }, async () => {
  const ana = '15045553001'
  const luis = '15045553002'
  const rosa = '5215512345678' // a Mexican mobile as WhatsApp reports it
  await text(ana, 'Buenos días, quiero saber de mi caso de asilo', { name: 'Ana WhatsApp' })
  await text(luis, 'Gracias por todo', { name: 'Luis Peña' })
  await text(rosa, 'Hola', { name: 'R' })
  // On file under the other form of the same number.
  const client = (await db.query("INSERT INTO billing_clients (eimmigration_client_id, display_name) VALUES ('EIM-S-1', 'Rosa Muñoz Ibáñez') RETURNING id")).rows[0]
  await db.query('INSERT INTO billing_client_contacts (client_id, phone_e164) VALUES ($1, $2)', [client.id, '525512345678'])
  await call('PUT', `/api/whatsapp/conversations/${await convId(luis)}/status`, { body: { status: 'closed' } })

  const phones = (rows) => rows.map((c) => c.phone)
  // What a message said, without the accent the client typed.
  const byText = await search('buenos dias')
  assert.deepEqual(phones(byText), [ana])
  assert.match(byText[0].match, /Buenos días, quiero saber/)
  // The name set in WhatsApp, and a closed chat is still found.
  assert.deepEqual(phones(await search('pena')), [luis])
  // The client's name on file, typed plainly.
  assert.deepEqual(phones(await search('munoz ibanez')), [rosa])
  // Part of the number, typed the way people type numbers.
  assert.deepEqual(phones(await search('(504) 555-3001')), [ana])
  // A sent reply is searched too.
  await call('POST', `/api/whatsapp/conversations/${await convId(ana)}/messages`, { body: { body: 'Su cita es el martes', clientKey: key() } })
  assert.deepEqual(phones(await search('martes')), [ana])
  // % and _ mean themselves, not "anything".
  assert.deepEqual(await search('%'), [])
  assert.deepEqual(await search('_'), [])
  assert.deepEqual(await search('zzz-nothing-says-this'), [])
})

test('a search travels in the request body, never in its address, and can be narrowed to a label', { skip: SKIP }, async () => {
  const phone = '15045553004'
  const other = '15045553005'
  await text(phone, 'expediente-busqueda-xyz')
  await text(other, 'expediente-busqueda-xyz')
  // The address is what request logs keep: words put there search nothing.
  const viaAddress = (await call('GET', `/api/whatsapp/conversations?view=closed&q=${encodeURIComponent('expediente-busqueda-xyz')}`)).json
  // Both chats are open: had the words been honoured (a search covers open
  // and closed alike) they would be here. This is the plain closed list.
  assert.deepEqual(viaAddress.map((c) => c.phone).filter((p) => p === phone || p === other), [])
  assert.deepEqual(viaAddress, (await call('GET', '/api/whatsapp/conversations?view=closed')).json)
  assert.equal((await search('expediente-busqueda-xyz')).length, 2)

  const label = (await call('POST', '/api/whatsapp/labels', { body: { name: 'Búsqueda', color: 'blue' } })).json
  await call('PUT', `/api/whatsapp/conversations/${await convId(phone)}/labels`, { body: { labelIds: [label.id] } })
  assert.deepEqual((await search('expediente-busqueda-xyz', label.id)).map((c) => c.phone), [phone])
  // Reading is enough to search; no session is not.
  assert.equal((await call('POST', '/api/whatsapp/conversations/search', { body: { q: 'expediente' }, cookie: cookies.reader })).status, 200)
  assert.equal((await call('POST', '/api/whatsapp/conversations/search', { body: { q: 'expediente' }, cookie: '' })).status, 401)
  await call('DELETE', `/api/whatsapp/labels/${label.id}`)
})

test('a deleted message is not found by search', { skip: SKIP }, async () => {
  const phone = '15045553003'
  await text(phone, 'palabra-secreta-unica')
  assert.equal((await search('palabra-secreta-unica')).length, 1)
  const t = await thread(phone)
  await call('DELETE', `/api/whatsapp/conversations/${t.id}/messages/${t.messages[0].key}`)
  assert.deepEqual(await search('palabra-secreta-unica'), [])
})

// --- Saved names -------------------------------------------------------------------

test('a saved name is shown first, is searchable, and can be cleared', { skip: SKIP }, async () => {
  const phone = '15045554001'
  await text(phone, 'Hola', { name: '🌸🌸' })
  const id = await convId(phone)
  assert.equal((await call('PUT', `/api/whatsapp/conversations/${id}/name`, { body: { name: '  María   José Núñez ' } })).json.savedName, 'María José Núñez')
  assert.equal((await thread(phone, cookies.manager)).savedName, 'María José Núñez')
  const found = await search('maria jose nunez')
  assert.deepEqual(found.map((c) => [c.phone, c.name]), [[phone, 'María José Núñez']])

  // Reading is not enough to rename.
  assert.equal((await call('PUT', `/api/whatsapp/conversations/${id}/name`, { body: { name: 'X' }, cookie: cookies.reader })).status, 403)
  assert.equal((await call('PUT', `/api/whatsapp/conversations/${id}/name`, { body: { name: 'x'.repeat(81) } })).status, 400)

  await call('PUT', `/api/whatsapp/conversations/${id}/name`, { body: { name: '' } })
  assert.equal((await thread(phone)).savedName, null)
  assert.equal((await call('GET', '/api/whatsapp/conversations?view=open')).json.find((c) => c.phone === phone).name, '🌸🌸')
})

// --- Labels ------------------------------------------------------------------------

test('labels are made once, put on chats, filter the list, and come off everywhere when deleted', { skip: SKIP }, async () => {
  const a = '15045555001'
  const b = '15045555002'
  await text(a, 'Hola')
  await text(b, 'Hola')
  const docs = (await call('POST', '/api/whatsapp/labels', { body: { name: 'Faltan documentos', color: 'yellow' } })).json
  const paid = (await call('POST', '/api/whatsapp/labels', { body: { name: 'Pagado', color: 'green' } })).json
  // Same name in another case is the same label.
  const dup = await call('POST', '/api/whatsapp/labels', { body: { name: 'FALTAN DOCUMENTOS', color: 'red' } })
  assert.deepEqual([dup.status, dup.json.code], [409, 'label_exists'])
  assert.equal((await call('POST', '/api/whatsapp/labels', { body: { name: 'Otro', color: 'chartreuse' } })).status, 400)
  assert.equal((await call('POST', '/api/whatsapp/labels', { body: { name: 'Otro', color: 'red' }, cookie: cookies.reader })).status, 403)

  const idA = await convId(a)
  assert.equal((await call('PUT', `/api/whatsapp/conversations/${idA}/labels`, { body: { labelIds: [docs.id, paid.id] } })).status, 200)
  assert.equal((await call('PUT', `/api/whatsapp/conversations/${await convId(b)}/labels`, { body: { labelIds: [paid.id] } })).status, 200)
  assert.deepEqual((await thread(a, cookies.reader)).labels.map((l) => l.name), ['Faltan documentos', 'Pagado'])

  const withDocs = (await call('GET', `/api/whatsapp/conversations?view=open&label=${docs.id}`)).json
  assert.deepEqual(withDocs.map((c) => c.phone), [a])
  assert.deepEqual(withDocs[0].labels.map((l) => [l.name, l.color]), [['Faltan documentos', 'yellow'], ['Pagado', 'green']])
  assert.deepEqual((await call('GET', '/api/whatsapp/labels', { cookie: cookies.reader })).json.map((l) => [l.name, l.chats]), [['Faltan documentos', 1], ['Pagado', 2]])

  // Setting is exact: leaving one out takes it off.
  await call('PUT', `/api/whatsapp/conversations/${idA}/labels`, { body: { labelIds: [paid.id] } })
  assert.deepEqual((await thread(a)).labels.map((l) => l.name), ['Pagado'])

  // Renaming shows everywhere; deleting takes it off every chat.
  assert.equal((await call('PUT', `/api/whatsapp/labels/${paid.id}`, { body: { name: 'Al corriente', color: 'teal' } })).json.name, 'Al corriente')
  assert.deepEqual((await thread(b)).labels, [{ id: paid.id, name: 'Al corriente', color: 'teal' }])
  assert.equal((await call('DELETE', `/api/whatsapp/labels/${paid.id}`)).status, 200)
  assert.deepEqual((await thread(a)).labels, [])
  assert.deepEqual((await thread(b)).labels, [])
  // A label that no longer exists is refused whole, not half applied.
  const gone = await call('PUT', `/api/whatsapp/conversations/${idA}/labels`, { body: { labelIds: [docs.id, paid.id] } })
  assert.deepEqual([gone.status, gone.json.code], [409, 'label_gone'])
  assert.deepEqual((await thread(a)).labels, [])
})

// --- Forwarding --------------------------------------------------------------------

test('forwarding sends the words and a copy of the file to the other chat', { skip: SKIP }, async () => {
  const from = '15045556001'
  const to = '15045556002'
  atMeta.set('FWD1', { ok: true, bytes: PNG, mimeType: 'image/png' })
  await inbound(from, 'image', { image: { id: 'FWD1', mime_type: 'image/png', caption: 'Recibo de pago' } })
  await text(from, 'Solo texto')
  await text(to, 'Hola')
  await copy()
  const src = await thread(from)
  const [photo, words] = src.messages
  const toId = await convId(to)

  sent.length = 0
  uploaded.length = 0
  const k = key()
  const r = await call('POST', `/api/whatsapp/conversations/${src.id}/forward`, { body: { messageKey: photo.key, toConversationId: toId, clientKey: k } })
  assert.equal(r.status, 201)
  assert.ok(uploaded[0].bytes.equals(PNG))
  assert.deepEqual({ to: sent[0].to, kind: sent[0].kind, caption: sent[0].caption }, { to, kind: 'image', caption: 'Recibo de pago' })
  // The same click again forwards nothing more.
  assert.equal((await call('POST', `/api/whatsapp/conversations/${src.id}/forward`, { body: { messageKey: photo.key, toConversationId: toId, clientKey: k } })).status, 200)
  assert.equal(sent.length, 1)

  await call('POST', `/api/whatsapp/conversations/${src.id}/forward`, { body: { messageKey: words.key, toConversationId: toId, clientKey: key() } })
  assert.deepEqual({ type: sent[1].type, to: sent[1].to, body: sent[1].body }, { type: 'text', to, body: 'Solo texto' })

  // The copy is its own file: deleting the original leaves the forward whole.
  const fwd = (await thread(to)).messages.find((m) => m.direction === 'out' && m.media)
  assert.notEqual(fwd.media.id, photo.media.id)
  await call('DELETE', `/api/whatsapp/conversations/${src.id}/messages/${photo.key}`)
  assert.ok((await fetchFile(fwd.media.id)).bytes.equals(PNG))
})

test('forwarding follows the rules of the chat it goes to', { skip: SKIP }, async () => {
  const from = '15045556003'
  const quiet = '15045556004'
  await text(from, 'Reenviar esto')
  // The other client last wrote two days ago: WhatsApp's window is closed.
  await text(quiet, 'Hola', { at: new Date(Date.now() - 48 * 3600 * 1000) })
  const src = await thread(from)
  sent.length = 0
  const closed = await call('POST', `/api/whatsapp/conversations/${src.id}/forward`, { body: { messageKey: src.messages[0].key, toConversationId: await convId(quiet), clientKey: key() } })
  assert.deepEqual([closed.status, closed.json.code], [409, 'window_closed'])
  assert.equal(sent.length, 0)
  // The list already told the portal which chats can be written to.
  const rows = (await call('GET', '/api/whatsapp/conversations?view=open')).json
  assert.equal(rows.find((c) => c.phone === quiet).windowOpen, false)
  assert.equal(rows.find((c) => c.phone === from).windowOpen, true)

  // Not without the right to send, and never a message from another chat.
  const body = { messageKey: src.messages[0].key, toConversationId: src.id, clientKey: key() }
  assert.equal((await call('POST', `/api/whatsapp/conversations/${src.id}/forward`, { body, cookie: cookies.manager })).status, 403)
  const other = await call('POST', `/api/whatsapp/conversations/${await convId(quiet)}/forward`, { body })
  assert.equal(other.status, 404)
  assert.equal(sent.length, 0)
})

// --- The Meta side, without the network -----------------------------------------

test('the access token is only ever sent to Meta when fetching a file', async () => {
  const { createMetaWhatsAppProvider } = await import('./billing/providers/whatsapp/meta.js')
  const calls = []
  const respond = (body, { status = 200, headers = {} } = {}) => ({
    ok: status >= 200 && status < 300, status, headers: new Headers(headers),
    json: async () => body, arrayBuffer: async () => body,
  })
  let address = 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1'
  const provider = createMetaWhatsAppProvider({
    accessToken: 'TOKEN-123', phoneNumberId: '111853225061046',
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), auth: init?.headers?.Authorization })
      return String(url).startsWith('https://graph.facebook.com/')
        ? respond({ url: address, mime_type: 'image/png', file_size: PNG.length })
        : respond(PNG)
    },
  })
  const ok = await provider.downloadMedia('123456', { maxBytes: 1000 })
  assert.equal(ok.ok, true)
  assert.ok(ok.bytes.equals(PNG))
  assert.deepEqual(calls.map((c) => new URL(c.url).hostname), ['graph.facebook.com', 'lookaside.fbsbx.com'])

  // An address that is not Meta's is never fetched, so the token never leaves.
  for (const bad of ['https://evil.example/file', 'http://lookaside.fbsbx.com/x', 'https://fbsbx.com.evil.example/x']) {
    calls.length = 0
    address = bad
    const res = await provider.downloadMedia('123456')
    assert.equal(res.ok, false)
    assert.equal(res.error.code, 'unexpected_media_host')
    assert.equal(calls.length, 1, `nothing was sent to ${bad}`)
  }
  // An id that could change the request path is refused before any request.
  calls.length = 0
  assert.equal((await provider.downloadMedia('../me')).ok, false)
  assert.equal(calls.length, 0)
  // Over the limit: Meta's own size is believed before any bytes are fetched.
  address = 'https://lookaside.fbsbx.com/x'
  calls.length = 0
  const big = await provider.downloadMedia('123456', { maxBytes: 4 })
  assert.deepEqual({ ok: big.ok, tooLarge: big.tooLarge }, { ok: false, tooLarge: true })
  assert.equal(calls.length, 1)
})

test('a file goes to Meta as an upload, then a message that names it', async () => {
  const { createMetaWhatsAppProvider } = await import('./billing/providers/whatsapp/meta.js')
  const calls = []
  const provider = createMetaWhatsAppProvider({
    accessToken: 'TOKEN-123', phoneNumberId: '111853225061046',
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init })
      const body = String(url).endsWith('/media') ? { id: '987654321' } : { messages: [{ id: 'wamid.X' }] }
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }
    },
  })
  const up = await provider.uploadMedia({ bytes: PDF, mimeType: 'application/pdf', filename: 'Carta.pdf' })
  assert.deepEqual(up, { ok: true, mediaId: '987654321' })
  const form = calls[0].init.body
  assert.equal(form.get('messaging_product'), 'whatsapp')
  assert.equal(form.get('type'), 'application/pdf')
  assert.equal(form.get('file').name, 'Carta.pdf')
  assert.ok(Buffer.from(await form.get('file').arrayBuffer()).equals(PDF))

  const res = await provider.sendMedia({ to: '15045550142', kind: 'document', mediaId: up.mediaId, caption: 'Su carta', filename: 'Carta.pdf', idempotencyKey: 'k1' })
  assert.equal(res.ok, true)
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    messaging_product: 'whatsapp', recipient_type: 'individual', to: '15045550142', type: 'document',
    document: { id: '987654321', caption: 'Su carta', filename: 'Carta.pdf' },
  })
  // A voice note carries no caption, whatever the caller passes.
  await provider.sendMedia({ to: '15045550142', kind: 'audio', mediaId: up.mediaId, caption: 'x', idempotencyKey: 'k2' })
  assert.deepEqual(JSON.parse(calls[2].init.body).audio, { id: '987654321' })
  assert.equal((await provider.sendMedia({ to: '15045550142', kind: 'sticker', mediaId: up.mediaId, idempotencyKey: 'k3' })).ok, false)
})
