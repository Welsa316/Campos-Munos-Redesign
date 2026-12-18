// End-to-end simulated reminder flow over the real HTTP API and Postgres,
// with the mock WhatsApp sender. Synthetic data.
//
// Uses its own database (<TEST_DATABASE_URL's name>_reminders, created if
// missing) so it can run in parallel with billingFlow.test.js. Same safety
// rule: the name must contain "test".
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { execFileSync } from 'child_process'
import pg from 'pg'
import jwt from 'jsonwebtoken'

const __dirname = dirname(fileURLToPath(import.meta.url))
const FIX = join(__dirname, '..', 'fixtures', 'billing')
const BASE_URL = process.env.TEST_DATABASE_URL || ''
const baseName = (() => { try { return new URL(BASE_URL).pathname.slice(1) } catch { return '' } })()
const SKIP = !BASE_URL ? 'set TEST_DATABASE_URL to run' : (!/test/i.test(baseName) ? 'TEST_DATABASE_URL must name a *test* database' : false)
const DB_NAME = `${baseName}_reminders`
const URL_ = (() => { try { const u = new URL(BASE_URL); u.pathname = `/${DB_NAME}`; return u.toString() } catch { return '' } })()

const PORTAL = 'http://portal.test'
// The scenario's clock, moved by the test.
let nowIso = '2026-11-27T16:00:00Z' // Friday 10:00 Central
const CLOCK = () => new Date(nowIso)

let server, base, adminCookie, staffCookie, db, wa, inbound, midBatchProvider, scriptedProvider

before(async () => {
  if (SKIP) return
  process.env.JWT_SECRET = 'reminder-flow-test-secret-0123456789abcdef'
  process.env.NODE_ENV = 'test'
  const admin = new pg.Client({ connectionString: BASE_URL })
  await admin.connect()
  const exists = (await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [DB_NAME])).rowCount
  if (!exists) await admin.query(`CREATE DATABASE "${DB_NAME.replace(/"/g, '')}"`)
  await admin.end()
  const c = new pg.Client({ connectionString: URL_ })
  await c.connect()
  await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;')
  await c.end()
  process.env.DATABASE_URL = URL_
  execFileSync(process.execPath, [join(__dirname, '..', 'db', 'migrate.js')], { env: { ...process.env, DATABASE_URL: URL_, LOG_LEVEL: 'silent' }, stdio: 'pipe' })

  db = new pg.Pool({ connectionString: URL_ })
  const users = await db.query(
    `INSERT INTO admin_users (email, password_hash, role) VALUES ('admin@example.test', 'x', 'admin'), ('staff@example.test', 'x', 'staff') RETURNING id, token_version`
  )
  const cookie = (u) => `token=${jwt.sign({ id: u.id, email: 'x', tv: u.token_version }, process.env.JWT_SECRET)}`
  adminCookie = cookie(users.rows[0])
  staffCookie = cookie(users.rows[1])

  const { addFallbackHandlers } = await import('../app.js')
  const { createMockWhatsAppProvider } = await import('./providers/whatsapp/mock.js')
  inbound = await import('./whatsappInbound.js')
  const { createBillingRouter } = await import('../routes/billing.js')
  const express = (await import('express')).default
  const cookieParser = (await import('cookie-parser')).default
  wa = createMockWhatsAppProvider({
    // Receipts go through the same handler as Meta's webhook.
    onStatus: (st) => inbound.handleWhatsAppEvent(db, {
      kind: 'status', key: `status:${st.providerMessageId}:${st.status}`, messageId: st.providerMessageId,
      status: st.status, raw: { errors: st.errors }, timestamp: st.timestamp,
    }),
  })
  const app = express()
  app.use(cookieParser())
  app.use(express.json({ limit: '100kb' }))
  app.use('/api/billing', createBillingRouter({ env: { WHATSAPP_PROVIDER: 'mock', WHATSAPP_SENDING_ENABLED: 'true' }, whatsappProvider: wa, now: CLOCK }))
  // The real provider, never enabled: proves the sending gate.
  const metaLike = { mode: 'meta', describe: () => ({}), sendTemplate: async () => { throw new Error('must not be called') } }
  app.use('/api/billing-meta', createBillingRouter({ env: { WHATSAPP_PROVIDER: 'meta' }, whatsappProvider: metaLike, now: CLOCK }))
  // A provider whose delivery receipt reaches us before its send call even
  // returns (Meta can be that fast): the receipt must not be lost.
  let fastN = 0
  const fast = {
    mode: 'mock',
    describe: () => ({ mode: 'mock' }),
    async sendTemplate() {
      const id = `wamid.FAST.${++fastN}`
      await inbound.handleWhatsAppEvent(db, { kind: 'status', key: `status:${id}:delivered`, messageId: id, status: 'delivered', raw: {} })
      return { ok: true, providerMessageId: id, simulated: true }
    },
  }
  app.use('/api/billing-fast', createBillingRouter({ env: { WHATSAPP_PROVIDER: 'mock', WHATSAPP_SENDING_ENABLED: 'true' }, whatsappProvider: fast, now: CLOCK }))
  // Simulated sending without the switch: must not send either.
  app.use('/api/billing-off', createBillingRouter({ env: { WHATSAPP_PROVIDER: 'mock' }, whatsappProvider: wa, now: CLOCK }))
  // A sender that, mid-batch, sees the next reminder's invoice get paid
  // (an import approved while the batch is being sent).
  const midBatch = {
    mode: 'mock',
    describe: () => ({ mode: 'mock' }),
    sent: [],
    async sendTemplate(req) {
      midBatch.sent.push(req.idempotencyKey)
      await db.query("UPDATE billing_invoices SET status = 'paid', balance_cents = 0, paid_cents = total_cents WHERE external_invoice_id = 'INV-1004'")
      return { ok: true, providerMessageId: `wamid.MID.${midBatch.sent.length}`, simulated: true }
    },
  }
  midBatchProvider = midBatch
  // A sender run from a script, one step per message: 'ok', 'fail' (a
  // retryable failure), or 'deliver-previous-then-fail' (the receipt for the
  // message sent just before arrives, then this one fails).
  const scripted = {
    mode: 'mock',
    describe: () => ({ mode: 'mock' }),
    sent: [],
    plan: [],
    async sendTemplate(req) {
      scripted.sent.push({ key: req.idempotencyKey, languageCode: req.languageCode, bodyParams: req.bodyParams })
      const step = scripted.plan.shift() || 'ok'
      if (step === 'deliver-previous-then-fail') {
        const prev = `wamid.SCRIPT.${scripted.sent.length - 1}`
        await inbound.handleWhatsAppEvent(db, { kind: 'status', key: `status:${prev}:delivered`, messageId: prev, status: 'delivered', raw: {} })
      }
      if (step !== 'ok') return { ok: false, outcome: 'failed', error: { code: 130429, message: 'Simulated: rate limit hit', retryable: true } }
      return { ok: true, providerMessageId: `wamid.SCRIPT.${scripted.sent.length}`, simulated: true }
    },
  }
  scriptedProvider = scripted
  app.use('/api/billing-script', createBillingRouter({ env: { WHATSAPP_PROVIDER: 'mock', WHATSAPP_SENDING_ENABLED: 'true' }, whatsappProvider: scripted, now: CLOCK }))
  app.use('/api/billing-mid', createBillingRouter({ env: { WHATSAPP_PROVIDER: 'mock', WHATSAPP_SENDING_ENABLED: 'true' }, whatsappProvider: midBatch, now: CLOCK }))
  addFallbackHandlers(app)
  server = app.listen(0)
  await new Promise((r) => server.once('listening', r))
  base = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  if (SKIP) return
  server?.closeAllConnections?.()
  server?.close()
  await db?.end()
  const { default: getPool } = await import('../db/pool.js')
  await getPool().end().catch(() => {})
})

async function call(method, path, { body, cookie = adminCookie, raw, headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      Origin: PORTAL, ...(cookie ? { Cookie: cookie } : {}),
      ...(raw ? { 'Content-Type': 'application/octet-stream' } : body ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: raw ?? (body && method !== 'GET' ? JSON.stringify(body) : undefined),
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* not json */ }
  return { status: res.status, json, text }
}

async function importCsv(csv, reportDate) {
  const up = await call('POST', '/api/billing/imports', { raw: Buffer.from(csv), headers: { 'X-Filename': 'r.csv' } })
  assert.equal(up.status, 201, up.text)
  const pv = await call('POST', `/api/billing/imports/${up.json.id}/preview`, { body: { reportType: 'invoice_summary', reportDate } })
  assert.equal(pv.json.ready, true, JSON.stringify(pv.json.fieldWarnings))
  const ap = await call('POST', `/api/billing/imports/${up.json.id}/approve`)
  assert.equal(ap.status, 200, ap.text)
  return ap.json
}

const clientId = async (eim) => Number((await db.query('SELECT id FROM billing_clients WHERE eimmigration_client_id = $1', [eim])).rows[0].id)
const reminders = async () => (await db.query('SELECT id, rule_key, state, cancel_reason, client_id, attempts FROM billing_reminders ORDER BY id')).rows.map((r) => ({ ...r, id: Number(r.id) }))
const enable = (key, days) => call('PUT', `/api/billing/reminders/rules/${key}`, { body: { enabled: true, ...(days != null ? { days } : {}) } })

test('reminder flow, end to end, with simulated WhatsApp', { skip: SKIP }, async (t) => {
  const summary = fs.readFileSync(join(FIX, 'invoice_summary.csv'), 'utf8')

  await t.test('setup: import (the report is the only source; nothing else is linked)', async () => {
    await importCsv(summary, '2026-11-26')
    assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM billing_client_links')).rows[0].n, 0)
  })

  let c3
  await t.test('staff cannot touch reminders or consent', async () => {
    c3 = await clientId('EIM-C-0003')
    for (const [m, p] of [['POST', '/api/billing/reminders/evaluate'], ['POST', '/api/billing/reminders/approve'], ['POST', '/api/billing/reminders/dispatch'],
      ['PUT', `/api/billing/contacts/${c3}`], ['POST', `/api/billing/contacts/${c3}/opt-in`], ['PUT', '/api/billing/reminders/rules/due_in_3'], ['GET', '/api/billing/contacts']]) {
      assert.equal((await call(m, p, { cookie: staffCookie, body: {} })).status, 403, `${m} ${p}`)
    }
  })

  await t.test('rules start switched off: nothing is drafted', async () => {
    const r = await call('POST', '/api/billing/reminders/evaluate')
    assert.equal(r.json.created, 0)
  })

  await t.test('no number / no consent → no draft, with the reason', async () => {
    assert.equal((await enable('due_in_3')).status, 200)
    let r = await call('POST', '/api/billing/reminders/evaluate')
    assert.equal(r.json.created, 0)
    assert.ok(r.json.suppressed.some((s) => s.reason === 'no_contact'), JSON.stringify(r.json.suppressed))
    assert.equal((await call('PUT', `/api/billing/contacts/${c3}`, { body: { country: '1', phone: '(504) 555-0103', language: 'es' } })).status, 200)
    r = await call('POST', '/api/billing/reminders/evaluate')
    assert.equal(r.json.created, 0)
    assert.ok(r.json.suppressed.some((s) => s.reason === 'no_opt_in'))
    assert.equal((await call('POST', `/api/billing/contacts/${c3}/opt-in`, { body: { source: '' } })).status, 400, 'consent needs a stated source')
  })

  await t.test('5–6. consent recorded → one draft, rendered in Spanish; re-evaluating never duplicates', async () => {
    assert.equal((await call('POST', `/api/billing/contacts/${c3}/opt-in`, { body: { source: 'signed intake form' } })).status, 200)
    const r = await call('POST', '/api/billing/reminders/evaluate')
    assert.equal(r.json.created, 1)
    assert.equal((await call('POST', '/api/billing/reminders/evaluate')).json.created, 0)
    const list = (await call('GET', '/api/billing/reminders?state=drafts')).json.reminders
    assert.equal(list.length, 1)
    assert.match(list[0].preview, /su próximo pago vence el 30 de noviembre de 2026\./)
    assert.match(list[0].to_phone, /0103$/)
    assert.ok(!list[0].to_phone.includes('504555'), 'number is masked in the queue')
    // The Home card for billing accounts counts the same draft.
    assert.equal((await call('GET', '/api/billing/overview')).json.remindersAwaitingApproval.count, 1)
  })

  await t.test('nothing is sent before approval', async () => {
    const d = await call('POST', '/api/billing/reminders/dispatch')
    assert.equal(d.json.sent, 0)
    assert.equal(wa.getSentLog().length, 0)
  })

  await t.test('approve → send → simulated delivery and read receipts', async () => {
    const [r] = await reminders()
    const ap = await call('POST', '/api/billing/reminders/approve', { body: { ids: [r.id] } })
    assert.deepEqual(ap.json.approved, [r.id])
    const d = await call('POST', '/api/billing/reminders/dispatch')
    assert.equal(d.json.sent, 1)
    const log = wa.getSentLog()
    assert.equal(log.length, 1)
    assert.equal(log[0].to, '15045550103')
    assert.equal(log[0].templateName, 'payment_due_soon')
    assert.equal(log[0].languageCode, 'es')
    assert.deepEqual(log[0].bodyParams, ['30 de noviembre de 2026'])
    await wa.flushReceipts()
    const after_ = (await reminders())[0]
    assert.equal(after_.state, 'read')
    const msg = (await db.query('SELECT status, simulated FROM billing_messages')).rows[0]
    assert.deepEqual(msg, { status: 'read', simulated: true })
  })

  await t.test('duplicate and out-of-order receipts change nothing', async () => {
    const m = (await db.query('SELECT provider_message_id FROM billing_messages')).rows[0]
    for (const status of ['delivered', 'sent', 'read']) {
      await inbound.handleWhatsAppEvent(db, { kind: 'status', key: `status:${m.provider_message_id}:${status}`, messageId: m.provider_message_id, status, raw: {} })
    }
    assert.equal((await reminders())[0].state, 'read')
    assert.equal((await call('POST', '/api/billing/reminders/dispatch')).json.sent, 0, 'never resent')
    assert.equal(wa.getSentLog().length, 1)
  })

  await t.test('8–9. a pending reminder is cancelled when a newer report shows the payment', async () => {
    nowIso = '2026-11-29T16:00:00Z' // Sunday: outside sending hours
    assert.equal((await enable('due_tomorrow')).status, 200)
    assert.equal((await call('POST', '/api/billing/reminders/evaluate')).json.created, 1)
    const pending = (await reminders()).find((r) => r.rule_key === 'due_tomorrow')
    await call('POST', '/api/billing/reminders/approve', { body: { ids: [pending.id] } })
    const d = await call('POST', '/api/billing/reminders/dispatch')
    assert.equal(d.json.skipped, 'outside_hours')
    // The client pays; the next export shows it.
    const paid = summary.replace('INV-1003,10/1/2026,11/30/2026,$750.00,$0.00,$750.00,Unpaid,,,,', 'INV-1003,10/1/2026,11/30/2026,$750.00,$750.00,$0.00,Paid,,,,11/28/2026')
    const ap = await importCsv(paid, '2026-11-29')
    assert.equal(ap.remindersCancelled, 1)
    const r = (await reminders()).find((x) => x.id === pending.id)
    assert.deepEqual([r.state, r.cancel_reason], ['cancelled', 'settled'])
    nowIso = '2026-11-30T16:00:00Z' // Monday, window open
    assert.equal((await call('POST', '/api/billing/reminders/dispatch')).json.sent, 0)
    assert.equal(wa.getSentLog().length, 1, '10. still exactly one message ever sent')
  })

  await t.test('a client who replies STOP is opted out and their pending reminders cancelled', async () => {
    const c2 = await clientId('EIM-C-0002')
    await call('PUT', `/api/billing/contacts/${c2}`, { body: { phone: '+1 504 555 0102', language: 'en' } })
    await call('POST', `/api/billing/contacts/${c2}/opt-in`, { body: { source: 'verbal at consultation' } })
    const inv = (await db.query("SELECT id FROM billing_invoices WHERE external_invoice_id = 'INV-1002'")).rows[0].id
    await db.query(`INSERT INTO billing_reminders (obligation_key, rule_key, invoice_id, client_id, action, state, to_phone, due_date)
                    VALUES ('INV-1002@2026-12-15', 'due_in_3', $1, $2, 'whatsapp', 'approved', '15045550102', '2026-12-15')`, [inv, c2])
    // A reply that merely contains the word is NOT an opt-out.
    await inbound.handleWhatsAppEvent(db, { kind: 'message', key: 'message:wamid.T1', from: '15045550102', raw: { text: { body: 'Alto el costo, no puedo pagar todo' } } })
    assert.equal((await db.query('SELECT opted_out_at FROM billing_client_contacts WHERE client_id = $1', [c2])).rows[0].opted_out_at, null)
    await inbound.handleWhatsAppEvent(db, { kind: 'message', key: 'message:wamid.T2', from: '15045550102', raw: { text: { body: 'BAJA' } } })
    const r = (await db.query("SELECT state, cancel_reason FROM billing_reminders WHERE obligation_key = 'INV-1002@2026-12-15'")).rows[0]
    assert.deepEqual(r, { state: 'cancelled', cancel_reason: 'opted_out' })
    const replies = (await call('GET', '/api/billing/responses')).json
    assert.equal(replies.length, 1, 'the real question waits for staff; the opt-out is recorded as handled')
    assert.match(replies[0].text, /no puedo pagar/)
  })

  await t.test('failures: definite → retry allowed; uncertain → never retried, staff confirm', async () => {
    const c4 = await clientId('EIM-C-0004')
    const inv = (await db.query("SELECT id FROM billing_invoices WHERE external_invoice_id = 'INV-1004'")).rows[0].id
    const seed = async (rule, phone) => {
      const key = 'INV-1004@2026-08-01'
      await call('PUT', `/api/billing/contacts/${c4}`, { body: { phone: `+${phone}`, language: 'es' } })
      await call('POST', `/api/billing/contacts/${c4}/opt-in`, { body: { source: 'intake form' } })
      return Number((await db.query(`INSERT INTO billing_reminders (obligation_key, rule_key, invoice_id, client_id, action, state, to_phone, due_date, template_key, language, params, approved_at)
        VALUES ($1, $6, $2, $3, 'whatsapp', 'approved', $4, '2026-08-01', 'payment_overdue', 'es', $5, NOW()) RETURNING id`,
      [key, inv, c4, phone, JSON.stringify({ metaName: 'payment_overdue', languageCode: 'es', bodyParams: ['Prueba', '$1,000.00', '1 de agosto de 2026'] }), rule])).rows[0].id)
    }
    const retryable = await seed('overdue_3', '15045551111')
    let d = await call('POST', '/api/billing/reminders/dispatch')
    assert.equal(d.json.failed, 1)
    assert.equal((await call('POST', `/api/billing/reminders/${retryable}/retry`)).status, 200)
    await db.query("UPDATE billing_reminders SET state = 'cancelled' WHERE id = $1", [retryable])

    const unknown = await seed('overdue_7', '15045552222')
    d = await call('POST', '/api/billing/reminders/dispatch')
    assert.equal(d.json.unknown, 1)
    const r = await call('POST', `/api/billing/reminders/${unknown}/retry`)
    assert.equal(r.status, 409, 'an unconfirmed send is never retried blindly')
    assert.equal((await call('POST', '/api/billing/reminders/dispatch')).json.sent, 0)
    assert.equal((await call('POST', `/api/billing/reminders/${unknown}/resolve`, { body: { delivered: false } })).status, 200)
    assert.equal((await call('POST', `/api/billing/reminders/${unknown}/retry`)).status, 200, 'after staff confirm it did not arrive')
  })

  await t.test('a receipt that arrives before the send call returns is applied, not lost', async () => {
    const c4 = await clientId('EIM-C-0004')
    const inv = (await db.query("SELECT id FROM billing_invoices WHERE external_invoice_id = 'INV-1004'")).rows[0].id
    await call('PUT', `/api/billing/contacts/${c4}`, { body: { phone: '+1 504 555 0104', language: 'es' } })
    await call('POST', `/api/billing/contacts/${c4}/opt-in`, { body: { source: 'intake form' } })
    const id = Number((await db.query(`INSERT INTO billing_reminders (obligation_key, rule_key, invoice_id, client_id, action, state, to_phone, due_date, template_key, language, params, approved_at)
      VALUES ('INV-1004@2026-08-01', 'fast_receipt', $1, $2, 'whatsapp', 'approved', '15045550104', '2026-08-01', 'payment_overdue', 'es', $3, NOW()) RETURNING id`,
    [inv, c4, JSON.stringify({ metaName: 'payment_overdue', languageCode: 'es', bodyParams: ['Prueba', '$1,000.00', '1 de agosto de 2026'] })])).rows[0].id)
    const d = await call('POST', '/api/billing-fast/reminders/dispatch')
    assert.equal(d.json.sent, 1, d.text)
    const r = (await db.query('SELECT state, delivered_at IS NOT NULL AS d FROM billing_reminders WHERE id = $1', [id])).rows[0]
    assert.deepEqual(r, { state: 'delivered', d: true })
    assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM billing_early_receipts')).rows[0].n, 0)
  })

  await t.test('a draft keeps its wording but is sent with the template\'s current language code', async () => {
    // Drafted while English was still en_US, which Meta refused with 132001.
    const c4 = await clientId('EIM-C-0004')
    const inv = (await db.query("SELECT id FROM billing_invoices WHERE external_invoice_id = 'INV-1004'")).rows[0].id
    await call('PUT', `/api/billing/contacts/${c4}`, { body: { phone: '+1 504 555 0104', language: 'en' } })
    await call('POST', `/api/billing/contacts/${c4}/opt-in`, { body: { source: 'intake form' } })
    await db.query(`INSERT INTO billing_reminders (obligation_key, rule_key, invoice_id, client_id, action, state, to_phone, due_date, template_key, language, params, approved_at)
      VALUES ('INV-1004@2026-08-01', 'old_english_code', $1, $2, 'whatsapp', 'approved', '15045550104', '2026-08-01', 'payment_overdue', 'en', $3, NOW())`,
    [inv, c4, JSON.stringify({ metaName: 'payment_overdue', languageCode: 'en_US', bodyParams: ['August 1, 2026'] })])
    const d = await call('POST', '/api/billing/reminders/dispatch')
    assert.equal(d.json.sent, 1, d.text)
    const last = wa.getSentLog().at(-1)
    assert.equal(last.templateName, 'payment_overdue')
    assert.equal(last.languageCode, 'en')
    assert.deepEqual(last.bodyParams, ['August 1, 2026'])
    const msg = (await db.query('SELECT language_code FROM billing_messages ORDER BY id DESC LIMIT 1')).rows[0]
    assert.equal(msg.language_code, 'en')
  })

  await t.test('the real provider never sends while WHATSAPP_SENDING_ENABLED is off', async () => {
    const d = await call('POST', '/api/billing-meta/reminders/dispatch')
    assert.equal(d.json.skipped, 'sending_disabled')
  })

  await t.test('changing a number clears consent', async () => {
    const c3b = await clientId('EIM-C-0003')
    await call('PUT', `/api/billing/contacts/${c3b}`, { body: { phone: '+1 504 555 0999', language: 'es' } })
    const k = (await db.query('SELECT opted_in_at FROM billing_client_contacts WHERE client_id = $1', [c3b])).rows[0]
    assert.equal(k.opted_in_at, null)
  })


  // --- regression tests for the review of the reminder code -------------------

  const seedApproved = async ({ rule, clientEim, invoice, dueDate, phone, approvedAt = 'NOW()' }) => {
    const cid = await clientId(clientEim)
    const inv = (await db.query('SELECT id FROM billing_invoices WHERE external_invoice_id = $1', [invoice])).rows[0].id
    return Number((await db.query(`INSERT INTO billing_reminders (obligation_key, rule_key, invoice_id, client_id, action, state, to_phone, due_date, template_key, language, params, approved_at)
      VALUES ($1, $2, $3, $4, 'whatsapp', 'approved', $5, $6, 'payment_overdue', 'es', $7, ${approvedAt}) RETURNING id`,
    [`${invoice}@${dueDate}`, rule, inv, cid, phone, dueDate, JSON.stringify({ metaName: 'payment_overdue', languageCode: 'es', bodyParams: ['Prueba', '$1.00', 'x'] })])).rows[0].id)
  }

  await t.test('simulated sending also needs WHATSAPP_SENDING_ENABLED', async () => {
    const d = await call('POST', '/api/billing-off/reminders/dispatch')
    assert.equal(d.json.skipped, 'sending_disabled')
  })

  await t.test('numbers need a country; a bare 10-digit number is not assumed to be American', async () => {
    const c1 = await clientId('EIM-C-0001')
    assert.equal((await call('PUT', `/api/billing/contacts/${c1}`, { body: { phone: '33 1234 5678', language: 'es' } })).status, 400)
    const ok = await call('PUT', `/api/billing/contacts/${c1}`, { body: { phone: '33 1234 5678', country: '52', language: 'es' } })
    assert.equal(ok.json.phone, '523312345678')
    const bad = await call('PUT', `/api/billing/contacts/${c1}`, { body: { phone: '+52 33 1234 5678', firstName: 'A\nB', language: 'es' } })
    assert.equal(bad.status, 400, 'a first name cannot carry a new line into a message')
  })

  await t.test('the sending window follows the client\'s time zone', async () => {
    nowIso = '2026-11-30T16:00:00Z' // 10:00 Central, 08:00 Pacific
    const c4 = await clientId('EIM-C-0004')
    await call('PUT', `/api/billing/contacts/${c4}`, { body: { phone: '+1 504 555 0144', language: 'es', timezone: 'America/Los_Angeles' } })
    await call('POST', `/api/billing/contacts/${c4}/opt-in`, { body: { source: 'intake form' } })
    const id = await seedApproved({ rule: 'tz_test', clientEim: 'EIM-C-0004', invoice: 'INV-1004', dueDate: '2026-08-01', phone: '15045550144' })
    let d = await call('POST', '/api/billing/reminders/dispatch')
    assert.equal(d.json.sent, 0)
    assert.equal((await db.query('SELECT state FROM billing_reminders WHERE id = $1', [id])).rows[0].state, 'approved', 'waits for 9:00 in Los Angeles')
    await call('PUT', `/api/billing/contacts/${c4}`, { body: { phone: '+1 504 555 0144', language: 'es', timezone: 'America/Chicago' } })
    await call('POST', `/api/billing/contacts/${c4}/opt-in`, { body: { source: 'intake form' } })
    d = await call('POST', '/api/billing/reminders/dispatch')
    assert.equal(d.json.sent, 1)
  })

  await t.test('a staff follow-up is not cancelled for lack of WhatsApp consent', async () => {
    const c6 = await clientId('EIM-C-0006')
    const inv = (await db.query("SELECT id FROM billing_invoices WHERE external_invoice_id = 'INV-1006'")).rows[0].id
    const id = Number((await db.query(`INSERT INTO billing_reminders (obligation_key, rule_key, invoice_id, client_id, action, state, due_date)
      VALUES ('INV-1006@2026-11-15', 'followup_14', $1, $2, 'staff_followup', 'draft', '2026-11-15') RETURNING id`, [inv, c6])).rows[0].id)
    const ap = await call('POST', '/api/billing/reminders/approve', { body: { ids: [id] } })
    assert.equal(ap.json.tasksDone, 1, 'the follow-up survived to be marked done')
    assert.equal((await call('POST', '/api/billing/reminders/approve', { body: { ids: 'x' } })).status, 400)
  })

  await t.test('a failure that retrying cannot fix is not retryable', async () => {
    const id = await seedApproved({ rule: 'bad_number', clientEim: 'EIM-C-0004', invoice: 'INV-1004', dueDate: '2026-08-01', phone: '15045550144' })
    await db.query("UPDATE billing_reminders SET state = 'failed', last_error_retryable = FALSE, attempts = 1 WHERE id = $1", [id])
    const r = await call('POST', `/api/billing/reminders/${id}/retry`)
    assert.equal(r.status, 409)
    assert.equal(r.json.code, 'not_retryable')

    // Once the cause is fixed outside the portal (the template approved, the
    // sending number changed), someone who changes the reminder setup can
    // say so and retry. Someone who only works the reminders cannot.
    const u = (await db.query(
      "INSERT INTO admin_users (email, password_hash, role) VALUES ('paralegal-retry@example.test', 'x', 'billing_paralegal') RETURNING id, token_version")).rows[0]
    const paralegal = `token=${jwt.sign({ id: u.id, email: 'x', tv: u.token_version }, process.env.JWT_SECRET)}`
    assert.equal((await call('POST', `/api/billing/reminders/${id}/retry`, { cookie: paralegal, body: { afterFix: true } })).status, 403)
    assert.equal((await call('POST', `/api/billing/reminders/${id}/retry`, { body: { afterFix: 'yes' } })).json.code, 'not_retryable', 'only a real true counts')
    const state = async () => (await db.query('SELECT state FROM billing_reminders WHERE id = $1', [id])).rows[0].state
    assert.equal(await state(), 'failed')

    const ok = await call('POST', `/api/billing/reminders/${id}/retry`, { body: { afterFix: true } })
    assert.equal(ok.status, 200, ok.text)
    assert.equal(await state(), 'approved', 'back in the queue for the next send')
    const logged = (await db.query("SELECT details FROM billing_audit_events WHERE action = 'reminders.retried' AND entity_id = $1", [String(id)])).rows
    assert.deepEqual(logged.map((l) => l.details), [{ afterFix: true }], 'the activity log says it was retried after a fix')
    await db.query("UPDATE billing_reminders SET state = 'cancelled' WHERE id = $1", [id])
  })

  await t.test('reminders waiting on Meta\'s approval do not crowd a send out', async () => {
    // A month of autopay reminders, approved first, waiting for Meta to
    // approve their template; then one whose template Meta approved. Each
    // send has twenty places: the waiting ones must not take them.
    const { dispatch } = await import('./reminderService.js')
    const waiting = []
    for (let i = 0; i < 21; i++) {
      const id = await seedApproved({ rule: `wait_${i}`, clientEim: 'EIM-C-0004', invoice: 'INV-1004', dueDate: '2026-08-01', phone: '15045550144', approvedAt: "NOW() - INTERVAL '1 hour'" })
      await db.query("UPDATE billing_reminders SET template_key = 'payment_autopay_reminder' WHERE id = $1", [id])
      waiting.push(id)
    }
    const ready = await seedApproved({ rule: 'ready_1', clientEim: 'EIM-C-0004', invoice: 'INV-1004', dueDate: '2026-08-01', phone: '15045550144' })
    await db.query("UPDATE billing_message_templates SET meta_approved = (key = 'payment_overdue')")
    const sent = []
    const meta = { mode: 'meta', describe: () => ({}), async sendTemplate(req) { sent.push(req.templateName); return { ok: true, providerMessageId: `wamid.META.${sent.length}` } } }
    try {
      const r = await dispatch(db, meta, { now: CLOCK(), env: { WHATSAPP_SENDING_ENABLED: 'true' } })
      assert.equal(r.sent, 1, 'the reminder Meta can deliver goes out on the first click')
      assert.equal(r.templateNotApproved, 21, 'the waiting ones are still counted')
      assert.deepEqual(sent, ['payment_overdue'], 'nothing is sent with a template Meta has not approved')
      assert.equal((await db.query('SELECT state FROM billing_reminders WHERE id = $1', [ready])).rows[0].state, 'sent')
      const left = (await db.query("SELECT count(*) AS n FROM billing_reminders WHERE id = ANY($1) AND state = 'approved'", [waiting])).rows[0].n
      assert.equal(Number(left), 21, 'the waiting ones stay approved, ready for when Meta approves')
    } finally {
      await db.query('UPDATE billing_message_templates SET meta_approved = FALSE')
      await db.query("UPDATE billing_reminders SET state = 'cancelled' WHERE id = ANY($1)", [waiting])
    }
  })

  await t.test('a payment confirmed while a batch is being sent stops the later message', async () => {
    const a = await seedApproved({ rule: 'batch_a', clientEim: 'EIM-C-0004', invoice: 'INV-1004', dueDate: '2026-08-01', phone: '15045550144', approvedAt: "NOW() - INTERVAL '2 minutes'" })
    const b = await seedApproved({ rule: 'batch_b', clientEim: 'EIM-C-0004', invoice: 'INV-1004', dueDate: '2026-08-01', phone: '15045550144', approvedAt: "NOW() - INTERVAL '1 minute'" })
    const d = await call('POST', '/api/billing-mid/reminders/dispatch')
    assert.equal(d.json.sent, 1, d.text)
    assert.equal(midBatchProvider.sent.length, 1, 'only the first went out')
    const rows = (await db.query('SELECT id, state, cancel_reason FROM billing_reminders WHERE id = ANY($1) ORDER BY id', [[a, b]])).rows
    assert.deepEqual(rows.map((r) => [r.state, r.cancel_reason]), [['sent', null], ['cancelled', 'settled']])
  })

  await t.test('a STOP from a number shared by several clients opts all of them out', async () => {
    const c1 = await clientId('EIM-C-0001')
    const c4 = await clientId('EIM-C-0004')
    await call('PUT', `/api/billing/contacts/${c1}`, { body: { phone: '+1 504 555 0144', language: 'es' } })
    await call('POST', `/api/billing/contacts/${c1}/opt-in`, { body: { source: 'intake form' } })
    const listed = (await call('GET', '/api/billing/contacts')).json.find((c) => c.client_id === String(c4) || Number(c.client_id) === c4)
    assert.equal(listed.shared_with, 1, 'the contacts screen shows the number is shared')
    await inbound.handleWhatsAppEvent(db, { kind: 'message', key: 'message:wamid.SHARED', from: '15045550144', raw: { text: { body: 'stop' } } })
    const out = (await db.query('SELECT client_id FROM billing_client_contacts WHERE opted_out_at IS NOT NULL AND client_id = ANY($1)', [[c1, c4]])).rows
    assert.equal(out.length, 2)
  })

  await t.test('Meta\'s 521 form of a Mexican number matches the 52 number on file', async () => {
    const c3 = await clientId('EIM-C-0003')
    await call('PUT', `/api/billing/contacts/${c3}`, { body: { phone: '33 1234 9999', country: '52', language: 'es' } })
    await call('POST', `/api/billing/contacts/${c3}/opt-in`, { body: { source: 'intake form' } })
    await inbound.handleWhatsAppEvent(db, { kind: 'message', key: 'message:wamid.MX', from: '5213312349999', raw: { text: { body: 'BAJA' } } })
    assert.notEqual((await db.query('SELECT opted_out_at FROM billing_client_contacts WHERE client_id = $1', [c3])).rows[0].opted_out_at, null)
  })

  await t.test('a STOP whose handling failed once is retried, not lost', async () => {
    const c2 = await clientId('EIM-C-0002')
    await call('PUT', `/api/billing/contacts/${c2}`, { body: { phone: '+1 504 555 0122', language: 'en' } })
    await call('POST', `/api/billing/contacts/${c2}/opt-in`, { body: { source: 'intake form' } })
    // Stored by the webhook, but billing never got to it.
    await db.query(`INSERT INTO whatsapp_events (event_key, kind, wa_message_id, from_wa_id, message_type, payload, received_at)
      VALUES ('message:wamid.LOST', 'message', 'wamid.LOST', '15045550122', 'text', '{"text":{"body":"STOP"}}', NOW() - INTERVAL '5 minutes')`)
    const { sweepUnhandled } = inbound
    const r = await sweepUnhandled(db)
    assert.equal(r.handled, 1)
    assert.notEqual((await db.query('SELECT opted_out_at FROM billing_client_contacts WHERE client_id = $1', [c2])).rows[0].opted_out_at, null)
    assert.equal((await sweepUnhandled(db)).handled, 0, 'handled once')
  })

  await t.test('audit trail covers consent, approval and sending without names or numbers', async () => {
    const rows = (await db.query('SELECT action, details FROM billing_audit_events')).rows
    const actions = new Set(rows.map((r) => r.action))
    for (const a of ['contact.opted_in', 'contact.opted_out', 'reminders.evaluated', 'reminders.approved', 'reminders.dispatched', 'reminders.auto_cancelled']) {
      assert.ok(actions.has(a), a)
    }
    const dump = JSON.stringify(rows)
    assert.ok(!/Prueba|504555|15045/.test(dump))
  })
})

test('reminder settings, rules and templates keep only known, typed values', { skip: SKIP }, async (t) => {
  await t.test('settings: unknown keys are dropped, not stored', async () => {
    const saved = await call('PUT', '/api/billing/reminders/settings', { body: { startHour: 8, endHour: 17, days: [1, 2, 3], injected: 'x', __proto__: { y: 1 } } })
    assert.equal(saved.status, 200, saved.text)
    assert.equal(saved.json.startHour, 8)
    assert.equal('injected' in saved.json, false)
    const stored = (await db.query("SELECT value FROM billing_settings WHERE key = 'reminders'")).rows[0].value
    assert.deepEqual(Object.keys(stored).sort(), ['bothLanguages', 'days', 'endHour', 'staleAfterDays', 'startHour', 'timeZone'])
  })

  await t.test('rules: enabled is a boolean and the name is one short line', async () => {
    for (const body of [{ enabled: 'yes' }, { enabled: 1 }, { label: 'a\nb' }, { label: { x: 1 } }, { label: 'x'.repeat(81) }, { label: '  ' }]) {
      assert.equal((await call('PUT', '/api/billing/reminders/rules/due_tomorrow', { body })).status, 400, JSON.stringify(body))
    }
    assert.equal((await call('PUT', '/api/billing/reminders/rules/due_tomorrow', { body: { label: 'Due tomorrow' } })).status, 200)
  })

  await t.test('templates: approval is strictly true/false, names and codes as Meta has them, nothing extra kept', async () => {
    const cfg = await call('GET', '/api/billing/reminders/config')
    const tpl = cfg.json.templates.find((x) => x.key === 'payment_due_soon')
    for (const body of [{ metaApproved: 'true' }, { metaApproved: 1 }, { metaName: 'Payment Due!' }, { metaName: 42 }, { languages: [] },
      { languages: { ...tpl.languages, es: { ...tpl.languages.es, code: 'es-<x>' } } }, { languages: { es: { code: 'es', body: '{{1}}{{2}}{{3}}'.padEnd(1025, '.') } } }]) {
      assert.equal((await call('PUT', '/api/billing/reminders/templates/payment_due_soon', { body })).status, 400, JSON.stringify(body).slice(0, 80))
    }
    const ok = await call('PUT', '/api/billing/reminders/templates/payment_due_soon', { body: { metaApproved: false, languages: { ...tpl.languages, es: { ...tpl.languages.es, extra: 'x' } } } })
    assert.equal(ok.status, 200, ok.text)
    const stored = (await db.query("SELECT languages FROM billing_message_templates WHERE key = 'payment_due_soon'")).rows[0].languages
    assert.deepEqual(Object.keys(stored.es).sort(), ['body', 'code'])
  })

  await t.test('an untouched template takes the new wording on deploy; one staff saved or marked approved keeps its own', async () => {
    const { seedReminderDefaults, DEFAULT_TEMPLATES } = await import('./reminderModel.js')
    const OLD_PARAMS = ['clientFirstName', 'amountDue', 'dueDate']
    const OLD = { es: { code: 'es', body: 'Hola {{1}}, tiene un pago de {{2}} con vencimiento el {{3}}.' } }
    const adminId = (await db.query("SELECT id FROM admin_users WHERE role = 'admin' LIMIT 1")).rows[0].id
    const setOld = (key, { approved = false, by = null } = {}) => db.query(
      'UPDATE billing_message_templates SET params = $2, languages = $3, meta_approved = $4, updated_by = $5 WHERE key = $1',
      [key, JSON.stringify(OLD_PARAMS), JSON.stringify(OLD), approved, by])
    const stored = async (key) => (await db.query('SELECT params, languages FROM billing_message_templates WHERE key = $1', [key])).rows[0]

    await setOld('payment_due_soon')
    await setOld('payment_overdue', { approved: true })
    await seedReminderDefaults(db)
    const fresh = DEFAULT_TEMPLATES.find((x) => x.key === 'payment_due_soon')
    assert.deepEqual(await stored('payment_due_soon'), { params: ['dueDate'], languages: fresh.languages })
    assert.deepEqual(await stored('payment_overdue'), { params: OLD_PARAMS, languages: OLD }, 'approved in WhatsApp Manager: left alone')

    await setOld('payment_due_soon', { by: adminId })
    await seedReminderDefaults(db)
    assert.deepEqual(await stored('payment_due_soon'), { params: OLD_PARAMS, languages: OLD }, 'saved by staff: left alone')

    // Back to the shipped wording for the tests that follow.
    await db.query('UPDATE billing_message_templates SET meta_approved = FALSE, updated_by = NULL')
    await seedReminderDefaults(db)
  })

  await t.test('received, partial and completed arrive on deploy and can be marked approved, with no blanks to fill', async () => {
    const keys = ['payment_partial', 'payment_plan_completed', 'payment_received']
    const rows = (await db.query('SELECT key, meta_name, params, meta_approved FROM billing_message_templates WHERE key = ANY($1) ORDER BY key', [keys])).rows
    assert.deepEqual(rows.map((r) => [r.key, r.meta_name, r.params, r.meta_approved]), keys.map((k) => [k, k, [], false]))

    const listed = await call('GET', '/api/billing/reminders/config')
    assert.equal(listed.status, 200, listed.text)
    const tpl = listed.json.templates.find((x) => x.key === 'payment_received')
    assert.ok(tpl, 'staff see it in the portal')

    const wrong = await call('PUT', '/api/billing/reminders/templates/payment_received', { body: { metaApproved: true, languages: { ...tpl.languages, es: { ...tpl.languages.es, body: `${tpl.languages.es.body} {{1}}` } } } })
    assert.equal(wrong.status, 400, 'a blank the portal cannot fill is refused')
    const ok = await call('PUT', '/api/billing/reminders/templates/payment_received', { body: { metaApproved: true, languages: tpl.languages } })
    assert.equal(ok.status, 200, ok.text)
    assert.equal((await db.query("SELECT meta_approved FROM billing_message_templates WHERE key = 'payment_received'")).rows[0].meta_approved, true)
    await db.query("UPDATE billing_message_templates SET meta_approved = FALSE, updated_by = NULL WHERE key = 'payment_received'")
  })

  await t.test('the firm\'s superseded autopay wording is replaced on deploy, even once saved and approved; other text is not', async () => {
    const { seedReminderDefaults, DEFAULT_TEMPLATES, RETIRED_WORDING } = await import('./reminderModel.js')
    const adminId = (await db.query("SELECT id FROM admin_users WHERE role = 'admin' LIMIT 1")).rows[0].id
    const fresh = DEFAULT_TEMPLATES.find((x) => x.key === 'payment_autopay_reminder').languages
    const old = RETIRED_WORDING.payment_autopay_reminder
    const stored = async () => (await db.query("SELECT languages, meta_approved, updated_by FROM billing_message_templates WHERE key = 'payment_autopay_reminder'")).rows[0]

    await db.query("UPDATE billing_message_templates SET languages = $1, meta_approved = TRUE, updated_by = $2 WHERE key = 'payment_autopay_reminder'",
      [JSON.stringify({ es: { code: 'es', body: old.es[0] }, en: { code: 'en', body: old.en[0] } }), adminId])
    await seedReminderDefaults(db)
    let s = await stored()
    assert.equal(s.languages.es.body, fresh.es.body)
    assert.equal(s.languages.en.body, fresh.en.body)
    assert.match(s.languages.en.body, /unless otherwise stated in your retainer/)
    assert.equal(s.meta_approved, true, 'the approval tick is theirs to change')
    assert.equal(s.languages.es.code, 'es')

    const mine = 'Texto propio del personal con {{1}}.'
    await db.query("UPDATE billing_message_templates SET languages = jsonb_set(languages, '{es,body}', to_jsonb($1::text)) WHERE key = 'payment_autopay_reminder'", [mine])
    await seedReminderDefaults(db)
    s = await stored()
    assert.equal(s.languages.es.body, mine, 'wording staff wrote themselves is never replaced')

    await db.query('UPDATE billing_message_templates SET meta_approved = FALSE, updated_by = NULL')
    await seedReminderDefaults(db)
  })

  await t.test('an English template set up as en_US becomes en on deploy, even once approved, and keeps its wording', async () => {
    const { seedReminderDefaults } = await import('./reminderModel.js')
    const adminId = (await db.query("SELECT id FROM admin_users WHERE role = 'admin' LIMIT 1")).rows[0].id
    const before_ = (await db.query("SELECT languages FROM billing_message_templates WHERE key = 'payment_due_soon'")).rows[0].languages
    const old = { ...before_, en: { ...before_.en, code: 'en_US', body: before_.en.body + ' (firm wording)' } }
    await db.query("UPDATE billing_message_templates SET languages = $1, meta_approved = TRUE, updated_by = $2 WHERE key = 'payment_due_soon'", [JSON.stringify(old), adminId])
    await seedReminderDefaults(db)
    const after_ = (await db.query("SELECT languages FROM billing_message_templates WHERE key = 'payment_due_soon'")).rows[0].languages
    assert.deepEqual(after_, { ...old, en: { ...old.en, code: 'en' } })

    await db.query('UPDATE billing_message_templates SET meta_approved = FALSE, updated_by = NULL')
    await seedReminderDefaults(db)
  })

  await t.test('reading the reminders pages writes nothing', async () => {
    const row = (await db.query("SELECT * FROM billing_reminder_rules WHERE key = 'overdue_7'")).rows[0]
    await db.query("DELETE FROM billing_reminder_rules WHERE key = 'overdue_7'")
    try {
      assert.equal((await call('GET', '/api/billing/reminders')).status, 200)
      assert.equal((await call('GET', '/api/billing/reminders/config')).status, 200)
      assert.equal((await db.query("SELECT 1 FROM billing_reminder_rules WHERE key = 'overdue_7'")).rowCount, 0, 'not re-seeded by a read')
    } finally {
      await db.query('INSERT INTO billing_reminder_rules SELECT (json_populate_record(NULL::billing_reminder_rules, $1::json)).*', [JSON.stringify(row)])
    }
  })
})

test('autopay: the report decides which reminder each client gets', { skip: SKIP }, async (t) => {
  const HEAD = 'Client Name,Client ID,Phone,Attorney,Case Name,Case #,Invoice #,Balance Remaining,Monthly Payment,Paid This Month,Payment Due Date,Autopay,Status'
  const report = (ap1, ap2) => [HEAD,
    `Ana Auto,AUTO-1,,Juan,Prueba,2026-1,AP-1,1500,500,0,15th,${ap1},Pending`,
    `Beto Manual,AUTO-2,,Juan,Prueba,2026-2,AP-2,1500,500,0,15th,${ap2},Pending`].join('\n') + '\n'
  const draftOf = async (inv) => (await db.query(
    `SELECT r.state, r.template_key, r.preview, r.cancel_reason FROM billing_reminders r JOIN billing_invoices i ON i.id = r.invoice_id
      WHERE i.external_invoice_id = $1 AND r.rule_key = 'due_in_3' ORDER BY r.id DESC LIMIT 1`, [inv])).rows[0]
  nowIso = '2026-12-12T16:00:00Z' // three days before the 15th

  await t.test('setup: import, consent', async () => {
    await importCsv(report('Yes', 'No'), '2026-12-10')
    const stored = (await db.query("SELECT external_invoice_id, autopay FROM billing_invoices WHERE external_invoice_id LIKE 'AP-%' ORDER BY 1")).rows
    assert.deepEqual(stored, [{ external_invoice_id: 'AP-1', autopay: true }, { external_invoice_id: 'AP-2', autopay: false }])
    for (const [eim, phone] of [['AUTO-1', '+1 504 555 0201'], ['AUTO-2', '+1 504 555 0202']]) {
      const id = await clientId(eim)
      assert.equal((await call('PUT', `/api/billing/contacts/${id}`, { body: { phone, language: 'es' } })).status, 200)
      assert.equal((await call('POST', `/api/billing/contacts/${id}/opt-in`, { body: { source: 'intake form' } })).status, 200)
    }
    assert.equal((await enable('due_in_3', 3)).status, 200)
  })

  await t.test('the client on autopay is drafted the autopay reminder; the other, the payment-link one', async () => {
    const r = await call('POST', '/api/billing/reminders/evaluate')
    assert.ok(r.json.created >= 2, r.text)
    const ap1 = await draftOf('AP-1')
    const ap2 = await draftOf('AP-2')
    assert.equal(ap1.template_key, 'payment_autopay_reminder')
    assert.match(ap1.preview, /se procesará automáticamente el 15 de diciembre de 2026, a menos que se indique lo contrario en su contrato de representación \(retainer\)\./)
    assert.equal(ap2.template_key, 'payment_due_soon')
    assert.match(ap2.preview, /Le enviamos un enlace de pago/)
    const listed = (await call('GET', '/api/billing/reminders?state=drafts')).json.reminders
    assert.deepEqual(listed.filter((x) => x.external_invoice_id?.startsWith('AP-')).map((x) => [x.external_invoice_id, x.autopay]).sort(),
      [['AP-1', true], ['AP-2', false]], 'the queue says who is on autopay')
  })

  await t.test('a newer report that enrols the other client cancels their payment-link draft', async () => {
    await importCsv(report('Yes', 'Yes'), '2026-12-11')
    assert.deepEqual({ ...(await draftOf('AP-2')), preview: undefined }, { state: 'cancelled', template_key: 'payment_due_soon', preview: undefined, cancel_reason: 'autopay_changed' })
    assert.equal((await draftOf('AP-1')).state, 'draft', 'the autopay draft still fits')
  })

  await t.test('a rule set to send clients on autopay nothing cancels their drafts and drafts no more', async () => {
    const bad = await call('PUT', '/api/billing/reminders/rules/due_in_3', { body: { autopayAction: 'template', autopayTemplateKey: 'no_such_template' } })
    assert.equal(bad.status, 400, bad.text)
    const ok = await call('PUT', '/api/billing/reminders/rules/due_in_3', { body: { autopayAction: 'skip' } })
    assert.equal(ok.status, 200, ok.text)
    assert.equal((await draftOf('AP-1')).cancel_reason, 'autopay_changed')
    const r = await call('POST', '/api/billing/reminders/evaluate')
    assert.ok(r.json.suppressed.some((s) => s.reason === 'autopay'), r.text)
    const rule = (await call('GET', '/api/billing/reminders/config')).json.rules.find((x) => x.key === 'due_in_3')
    assert.deepEqual([rule.autopayAction, rule.autopayTemplateKey], ['skip', null])
  })

  await t.test('on the first deploy, existing "due soon" rules switch to the autopay reminder; overdue ones keep theirs', async () => {
    await db.query('ALTER TABLE billing_reminder_rules DROP COLUMN autopay_action, DROP COLUMN autopay_template_key')
    const { applyBillingSchema } = await import('../db/billingSchema.js')
    await applyBillingSchema(db)
    const rows = (await db.query('SELECT key, autopay_action, autopay_template_key FROM billing_reminder_rules ORDER BY key')).rows
    assert.deepEqual(Object.fromEntries(rows.map((r) => [r.key, [r.autopay_action, r.autopay_template_key]])), {
      due_in_3: ['template', 'payment_autopay_reminder'], due_tomorrow: ['template', 'payment_autopay_reminder'],
      followup_14: ['same', null], overdue_3: ['same', null], overdue_7: ['same', null],
      status_completed: ['same', null], status_outstanding: ['same', null], status_paid: ['same', null], status_partial: ['same', null],
    })
    // Deploying again changes nothing a staff member set since.
    await db.query("UPDATE billing_reminder_rules SET autopay_action = 'skip', autopay_template_key = NULL WHERE key = 'due_tomorrow'")
    await applyBillingSchema(db)
    assert.equal((await db.query("SELECT autopay_action FROM billing_reminder_rules WHERE key = 'due_tomorrow'")).rows[0].autopay_action, 'skip')
  })
})

test('both languages: every client gets the Spanish message, then the English one', { skip: SKIP }, async (t) => {
  const HEAD = 'Client Name,Client ID,Phone,Attorney,Case Name,Case #,Invoice #,Balance Remaining,Monthly Payment,Paid This Month,Payment Due Date,Autopay,Status'
  const report = [HEAD,
    'Ena English,BL-1,,Juan,Prueba,2026-3,BL-INV-1,1500,500,0,17th,No,Pending',
    'Esa Spanish,BL-2,,Juan,Prueba,2026-4,BL-INV-2,1500,500,0,17th,No,Pending'].join('\n') + '\n'
  const draftOf = async (inv) => (await db.query(
    `SELECT r.id, r.state, r.language, r.preview, r.params FROM billing_reminders r JOIN billing_invoices i ON i.id = r.invoice_id
      WHERE i.external_invoice_id = $1 AND r.rule_key = 'due_in_3' ORDER BY r.id DESC LIMIT 1`, [inv])).rows[0]
  const setBoth = async (on) => {
    const cur = (await call('GET', '/api/billing/reminders/config')).json.settings
    const r = await call('PUT', '/api/billing/reminders/settings', { body: { ...cur, bothLanguages: on } })
    assert.equal(r.status, 200, r.text)
    return r.json
  }
  const ES = '17 de diciembre de 2026'
  const EN = 'December 17, 2026'
  nowIso = '2026-12-14T16:00:00Z' // Monday 10:00 Central, three days before the 17th

  await t.test('setup: one English-speaking client, one Spanish-speaking; off by default', async () => {
    await db.query("UPDATE billing_reminders SET state = 'cancelled' WHERE state IN ('draft', 'approved', 'queued', 'failed', 'unknown')")
    await importCsv(report, '2026-12-14')
    for (const [eim, phone, language] of [['BL-1', '+1 504 555 0301', 'en'], ['BL-2', '+1 504 555 0302', 'es']]) {
      const id = await clientId(eim)
      assert.equal((await call('PUT', `/api/billing/contacts/${id}`, { body: { phone, language } })).status, 200)
      assert.equal((await call('POST', `/api/billing/contacts/${id}/opt-in`, { body: { source: 'intake form' } })).status, 200)
    }
    assert.equal((await enable('due_in_3', 3)).status, 200)
    assert.equal((await call('GET', '/api/billing/reminders/config')).json.settings.bothLanguages, false)
    const r = await call('POST', '/api/billing/reminders/evaluate')
    assert.ok(r.json.created >= 2, r.text)
    const d = await draftOf('BL-INV-1')
    assert.equal(d.language, 'en')
    assert.equal(d.params.messages, undefined)
    assert.match(d.preview, new RegExp(EN))
    assert.doesNotMatch(d.preview, new RegExp(ES))
  })

  await t.test('only true or false is accepted', async () => {
    const cur = (await call('GET', '/api/billing/reminders/config')).json.settings
    assert.equal((await call('PUT', '/api/billing/reminders/settings', { body: { ...cur, bothLanguages: 'yes' } })).status, 400)
  })

  await t.test('switching it on rewrites the waiting drafts: Spanish first, then English', async () => {
    const res = await setBoth(true)
    assert.ok(res.redrafted >= 2, JSON.stringify(res))
    for (const inv of ['BL-INV-1', 'BL-INV-2']) {
      const d = await draftOf(inv)
      assert.equal(d.language, 'es')
      assert.deepEqual(d.params.messages.map((m) => [m.language, m.bodyParams]), [['es', [ES]], ['en', [EN]]])
      assert.ok(d.preview.indexOf(ES) >= 0 && d.preview.indexOf(ES) < d.preview.indexOf(EN), d.preview)
    }
    const listed = (await call('GET', '/api/billing/reminders?state=drafts')).json.reminders.find((x) => x.external_invoice_id === 'BL-INV-1')
    assert.deepEqual(listed.messages.map((m) => m.language), ['es', 'en'], 'the queue shows both messages')
    assert.match(listed.messages[1].preview, new RegExp(EN))
  })

  await t.test('switching it off puts each draft back in the client\'s own language', async () => {
    await setBoth(false)
    const d = await draftOf('BL-INV-1')
    assert.equal(d.language, 'en')
    assert.equal(d.params.messages, undefined)
    assert.deepEqual(d.params.bodyParams, [EN])
    assert.doesNotMatch(d.preview, new RegExp(ES))
    await setBoth(true)
  })

  await t.test('new drafts come in both languages too', async () => {
    const old = await draftOf('BL-INV-2')
    await db.query('DELETE FROM billing_reminders WHERE id = $1', [old.id])
    await call('POST', '/api/billing/reminders/evaluate')
    const d = await draftOf('BL-INV-2')
    assert.notEqual(d.id, old.id)
    assert.deepEqual(d.params.messages.map((m) => m.language), ['es', 'en'])
  })

  await t.test('approved: one reminder, two WhatsApp messages, Spanish first', async () => {
    const ids = [(await draftOf('BL-INV-1')).id, (await draftOf('BL-INV-2')).id].map(Number)
    assert.deepEqual((await call('POST', '/api/billing/reminders/approve', { body: { ids } })).json.approved.sort(), [...ids].sort())
    const before = wa.getSentLog().length
    const d = await call('POST', '/api/billing/reminders/dispatch')
    assert.equal(d.json.sent, 2, d.text)
    const log = wa.getSentLog().slice(before)
    assert.deepEqual(log.map((m) => [m.to, m.languageCode, m.bodyParams[0]]), [
      ['15045550301', 'es', ES], ['15045550301', 'en', EN],
      ['15045550302', 'es', ES], ['15045550302', 'en', EN],
    ])
    const keys = (await db.query('SELECT idempotency_key FROM billing_messages WHERE reminder_id = $1 ORDER BY id', [ids[0]])).rows.map((m) => m.idempotency_key)
    assert.deepEqual(keys, [`reminder-${ids[0]}-attempt-1`, `reminder-${ids[0]}-attempt-1-en`])
    await wa.flushReceipts()
    assert.equal((await draftOf('BL-INV-1')).state, 'read')
  })

  const seed = async (rule) => {
    const c = await clientId('BL-1')
    const inv = (await db.query("SELECT id FROM billing_invoices WHERE external_invoice_id = 'BL-INV-1'")).rows[0].id
    const msg = (language, code, p) => ({ language, metaName: 'payment_due_soon', languageCode: code, bodyParams: [p], preview: p })
    return Number((await db.query(`INSERT INTO billing_reminders (obligation_key, rule_key, invoice_id, client_id, action, state, to_phone, due_date, template_key, language, params, approved_at)
      VALUES ('BL-INV-1@2026-12-17', $3, $1, $2, 'whatsapp', 'approved', '15045550301', '2026-12-17', 'payment_due_soon', 'es', $4, NOW()) RETURNING id`,
    [inv, c, rule, JSON.stringify({ metaName: 'payment_due_soon', languageCode: 'es', bodyParams: [ES], messages: [msg('es', 'es', ES), msg('en', 'en', EN)] })])).rows[0].id)
  }
  const stateOf = async (id) => (await db.query('SELECT state, last_error_retryable FROM billing_reminders WHERE id = $1', [id])).rows[0]

  await t.test('English fails after Spanish went out: the reminder shows the failure, and a retry sends only English', async () => {
    const id = await seed('bl_retry')
    scriptedProvider.sent.length = 0
    // Spanish goes out; its delivery receipt lands while English is being sent, and English fails.
    scriptedProvider.plan = ['ok', 'deliver-previous-then-fail']
    const d = await call('POST', '/api/billing-script/reminders/dispatch')
    assert.equal(d.json.failed, 1, d.text)
    assert.deepEqual(await stateOf(id), { state: 'failed', last_error_retryable: true })
    assert.equal((await call('POST', `/api/billing/reminders/${id}/retry`)).status, 200)
    const again = await call('POST', '/api/billing-script/reminders/dispatch')
    assert.equal(again.json.sent, 1, again.text)
    assert.deepEqual(scriptedProvider.sent.map((m) => [m.key, m.languageCode]), [
      [`reminder-${id}-attempt-1`, 'es'], [`reminder-${id}-attempt-1-en`, 'en'], [`reminder-${id}-attempt-2-en`, 'en'],
    ], 'Spanish is never sent twice')
    const r = (await db.query('SELECT state, sent_at IS NOT NULL AS s, delivered_at IS NOT NULL AS d FROM billing_reminders WHERE id = $1', [id])).rows[0]
    assert.deepEqual(r, { state: 'sent', s: true, d: true }, 'English is on its way; the Spanish delivery is kept')
  })

  await t.test('Spanish fails: English is not sent on its own', async () => {
    const id = await seed('bl_es_fails')
    scriptedProvider.sent.length = 0
    scriptedProvider.plan = ['fail']
    const d = await call('POST', '/api/billing-script/reminders/dispatch')
    assert.equal(d.json.failed, 1, d.text)
    assert.deepEqual(scriptedProvider.sent.map((m) => m.languageCode), ['es'])
    assert.equal((await stateOf(id)).state, 'failed')
    await setBoth(false)
  })
})

test('start over: cancelled reminders nobody received are cleared and drafted again', { skip: SKIP }, async (t) => {
  const HEAD = 'Client Name,Client ID,Phone,Attorney,Case Name,Case #,Invoice #,Balance Remaining,Monthly Payment,Paid This Month,Payment Due Date,Autopay,Status'
  const INVOICES = ['SO-INV-1', 'SO-INV-2', 'SO-INV-3', 'SO-INV-4']
  const report = [HEAD, ...INVOICES.map((inv, i) => `Cliente ${i + 1},SO-${i + 1},,Juan,Prueba,2026-${i + 10},${inv},1500,500,0,20th,No,Pending`)].join('\n') + '\n'
  const stateOf = async () => Object.fromEntries((await db.query(
    `SELECT i.external_invoice_id AS inv, string_agg(r.state, ',' ORDER BY r.id) AS states FROM billing_reminders r JOIN billing_invoices i ON i.id = r.invoice_id
      WHERE i.external_invoice_id LIKE 'SO-INV-%' AND r.rule_key = 'due_in_3' GROUP BY 1`)).rows.map((r) => [r.inv, r.states]))
  const reminderOf = async (inv) => Number((await db.query(
    `SELECT r.id FROM billing_reminders r JOIN billing_invoices i ON i.id = r.invoice_id WHERE i.external_invoice_id = $1 ORDER BY r.id DESC LIMIT 1`, [inv])).rows[0].id)
  const attempt = (reminderId, status) => db.query(
    `INSERT INTO billing_messages (reminder_id, provider_mode, simulated, to_phone, template_name, language_code, body_params, idempotency_key, status)
     VALUES ($1, 'meta', FALSE, '15045550400', 'payment_due_soon', 'es', '[]', $2, $3)`, [reminderId, `so-${reminderId}-${status}`, status])
  nowIso = '2026-12-17T16:00:00Z' // Thursday 10:00 Central, three days before the 20th

  await t.test('setup: four drafts, all cancelled by staff; some had send attempts', async () => {
    await db.query("UPDATE billing_reminders SET state = 'sent', sent_at = NOW() WHERE state <> 'sent'") // only this test's reminders are cancelled
    await importCsv(report, '2026-12-17')
    for (let i = 1; i <= 4; i++) {
      const id = await clientId(`SO-${i}`)
      assert.equal((await call('PUT', `/api/billing/contacts/${id}`, { body: { phone: `+1 504 555 04${10 + i}`, language: 'es' } })).status, 200)
      assert.equal((await call('POST', `/api/billing/contacts/${id}/opt-in`, { body: { source: 'intake form' } })).status, 200)
    }
    assert.equal((await enable('due_in_3', 3)).status, 200)
    assert.equal((await call('POST', '/api/billing/reminders/evaluate')).json.created, 4)
    for (const inv of INVOICES) assert.equal((await call('POST', `/api/billing/reminders/${await reminderOf(inv)}/cancel`)).status, 200)
    await attempt(await reminderOf('SO-INV-2'), 'failed') // definitely never arrived
    await attempt(await reminderOf('SO-INV-3'), 'unknown') // might have arrived
    await attempt(await reminderOf('SO-INV-4'), 'sent') // Meta accepted it
  })

  await t.test('while cancelled, the same payment and stage are never drafted again', async () => {
    assert.equal((await call('POST', '/api/billing/reminders/evaluate')).json.created, 0)
    assert.deepEqual(await stateOf(), { 'SO-INV-1': 'cancelled', 'SO-INV-2': 'cancelled', 'SO-INV-3': 'cancelled', 'SO-INV-4': 'cancelled' })
  })

  await t.test('only people who change the reminder setup can start over, and only when they confirm', async () => {
    // A billing paralegal works the reminders but does not change their setup.
    const u = (await db.query(
      "INSERT INTO admin_users (email, password_hash, role) VALUES ('paralegal@example.test', 'x', 'billing_paralegal') RETURNING id, token_version")).rows[0]
    const paralegal = `token=${jwt.sign({ id: u.id, email: 'x', tv: u.token_version }, process.env.JWT_SECRET)}`
    assert.equal((await call('POST', '/api/billing/reminders/evaluate', { cookie: paralegal })).status, 200, 'can work the reminders')
    for (const cookie of [staffCookie, paralegal]) {
      assert.equal((await call('GET', '/api/billing/reminders/clearable', { cookie })).status, 403)
      assert.equal((await call('POST', '/api/billing/reminders/clear-cancelled', { cookie, body: { confirm: true } })).status, 403)
    }
    assert.equal((await call('POST', '/api/billing/reminders/clear-cancelled', { body: {} })).status, 400)
    assert.equal((await call('GET', '/api/billing/reminders/clearable')).json.count, 2, 'the two that never reached anyone')
  })

  await t.test('start over clears what nobody received and drafts it again; what may have arrived stays', async () => {
    const failedId = await reminderOf('SO-INV-2')
    const r = await call('POST', '/api/billing/reminders/clear-cancelled', { body: { confirm: true } })
    assert.equal(r.status, 200, r.text)
    assert.deepEqual({ cleared: r.json.cleared, created: r.json.created }, { cleared: 2, created: 2 })
    assert.deepEqual(await stateOf(), { 'SO-INV-1': 'draft', 'SO-INV-2': 'draft', 'SO-INV-3': 'cancelled', 'SO-INV-4': 'cancelled' })
    // The failed attempt is kept as history, no longer tied to a reminder.
    assert.equal((await db.query("SELECT reminder_id FROM billing_messages WHERE idempotency_key = $1", [`so-${failedId}-failed`])).rows[0].reminder_id, null)
    assert.equal((await call('GET', '/api/billing/reminders/clearable')).json.count, 0)
  })

  await t.test('the activity log records what was cleared, without names or numbers', async () => {
    const row = (await db.query("SELECT details FROM billing_audit_events WHERE action = 'reminders.cleared_cancelled' ORDER BY id DESC LIMIT 1")).rows[0]
    assert.equal(row.details.cleared, 2)
    assert.deepEqual(row.details.reminders.map((x) => x.rule).sort(), ['due_in_3', 'due_in_3'])
    assert.ok(!/Cliente|504555|15045/.test(JSON.stringify(row.details)))
  })
})

test('status rules: the monthly payment-plan report drafts every completed, paid, partial and outstanding client', { skip: SKIP }, async (t) => {
  const HEAD = 'Client Name,Client ID,Phone,Case Name,Case #,Invoice #,Balance Remaining,Monthly Payment,Paid This Month,Payment Due Date,Autopay,Status'
  const row = (n, balance, paid, day, status) => `Cliente ${n},ST-${n},(504) 555-04${String(n).padStart(2, '0')},Caso,2026-${n},ST-INV-${n},${balance},500,${paid},${day},No,${status}`
  const december = [HEAD,
    row(1, 0, 500, '15th', 'Completed'),
    row(2, 1500, 500, '15th', 'Paid'),
    row(3, 1500, 200, '15th', 'Partial'),
    row(4, 2000, 0, '15th', 'Outstanding'),
    row(5, 2000, 0, '28th', 'Pending'),
    // Marked Paid by hand: paid early, so the export shows $0 this month.
    row(6, 3250, 0, '15th', 'Paid')].join('\n') + '\n'
  const STATUS_KEYS = ['status_completed', 'status_paid', 'status_partial', 'status_outstanding']
  const byInvoice = async () => Object.fromEntries((await db.query(
    `SELECT i.external_invoice_id AS inv, string_agg(r.rule_key || ':' || r.state || COALESCE(':' || r.cancel_reason, ''), ',' ORDER BY r.id) AS rs
       FROM billing_reminders r JOIN billing_invoices i ON i.id = r.invoice_id
      WHERE i.external_invoice_id LIKE 'ST-INV-%' GROUP BY 1 ORDER BY 1`)).rows.map((r) => [r.inv, r.rs]))

  await t.test('setup: the December report, numbers from it, firm-wide consent', async () => {
    nowIso = '2026-12-17T16:00:00Z' // Thursday 10:00 Central
    await db.query("UPDATE billing_reminders SET state = 'cancelled' WHERE state IN ('draft', 'approved', 'queued', 'failed', 'unknown')")
    assert.equal((await call('PUT', '/api/billing/consent', { body: { firmPolicy: true, basis: 'Signed payment plan agreement' } })).status, 200)
    await importCsv(december, '2026-12-17')
    const inv = (await db.query("SELECT external_invoice_id, month_due_date, paid_this_month_cents FROM billing_invoices WHERE external_invoice_id = 'ST-INV-2'")).rows[0]
    assert.deepEqual([inv.month_due_date, Number(inv.paid_this_month_cents)], ['2026-12-15', 50000])
  })

  await t.test('switched off, nothing is drafted; the four rules are listed, and days do not apply to them', async () => {
    assert.equal((await call('POST', '/api/billing/reminders/evaluate')).status, 200)
    assert.deepEqual(await byInvoice(), {})
    const rules = (await call('GET', '/api/billing/reminders/config')).json.rules.filter((r) => r.trigger === 'status')
    assert.deepEqual(rules.map((r) => [r.key, r.planStatus, r.templateKey, r.enabled]).sort(), [
      ['status_completed', 'completed', 'payment_plan_completed', false],
      ['status_outstanding', 'outstanding', 'payment_overdue', false],
      ['status_paid', 'paid', 'payment_received', false],
      ['status_partial', 'partial', 'payment_partial', false],
    ])
    assert.equal((await enable('status_paid', 9)).status, 200)
    assert.equal((await db.query("SELECT days FROM billing_reminder_rules WHERE key = 'status_paid'")).rows[0].days, 0)
  })

  await t.test('switched on: one draft per client, the day the report arrives, pending clients wait', async () => {
    for (const key of [...STATUS_KEYS, 'overdue_3']) assert.equal((await enable(key)).status, 200)
    const r = await call('POST', '/api/billing/reminders/evaluate')
    assert.equal(r.status, 200, r.text)
    assert.deepEqual(await byInvoice(), {
      'ST-INV-1': 'status_completed:draft', 'ST-INV-2': 'status_paid:draft',
      'ST-INV-3': 'status_partial:draft', 'ST-INV-4': 'status_outstanding:draft',
      'ST-INV-6': 'status_paid:draft',
    })
    // The due date is still the message's placeholder.
    const out = (await db.query(
      "SELECT r.preview, r.due_date, r.to_phone FROM billing_reminders r JOIN billing_invoices i ON i.id = r.invoice_id WHERE i.external_invoice_id = 'ST-INV-4'")).rows[0]
    assert.match(out.preview, /15 de diciembre de 2026/)
    assert.equal(out.due_date, '2026-12-15')
    assert.equal(out.to_phone, '15045550404')
    // Evaluating again drafts nothing new.
    await call('POST', '/api/billing/reminders/evaluate')
    assert.equal(Object.values(await byInvoice()).join(',').split(',').length, 5)
  })

  await t.test('the next day, "overdue by 3 days" does not repeat the report\'s "not received"', async () => {
    nowIso = '2026-12-18T16:00:00Z'
    const r = await call('POST', '/api/billing/reminders/evaluate')
    assert.equal(r.status, 200, r.text)
    assert.equal((await byInvoice())['ST-INV-4'], 'status_outstanding:draft')
    assert.equal((await byInvoice())['ST-INV-6'], 'status_paid:draft', 'marked Paid: no "overdue by 3 days" either')
  })

  await t.test('a newer report where the client paid: "not received" is withdrawn, "received" is drafted', async () => {
    await importCsv(december.replace(row(4, 2000, 0, '15th', 'Outstanding'), row(4, 1500, 500, '15th', 'Paid')), '2026-12-18')
    assert.equal((await call('POST', '/api/billing/reminders/evaluate')).status, 200)
    const now = await byInvoice()
    assert.equal(now['ST-INV-4'], 'status_outstanding:cancelled:settled,status_paid:draft')
    assert.equal(now['ST-INV-2'], 'status_paid:draft', 'the others are left as they were')
  })

  await t.test('cleanup', async () => {
    for (const key of [...STATUS_KEYS, 'overdue_3']) await call('PUT', `/api/billing/reminders/rules/${key}`, { body: { enabled: false } })
    await call('PUT', '/api/billing/consent', { body: { firmPolicy: false, basis: 'Signed payment plan agreement' } })
  })
})
