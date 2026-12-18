// /api/billing — staff portal billing section (docs/billing-automation-plan.md).
//
// Every route needs a signed-in staff session and names the capability it
// requires (server/auth/capabilities.js): reading the invoice list needs
// billing.status, the rest of billing's records billing.view, and each kind
// of change its own capability (billing.import, .reminders, .configure). The cross-origin write check in httpSecurity.js
// applies to all of it.
//
// Logs carry ids and counts only.
import { Router, raw } from 'express'
import { param } from 'express-validator'
import getPool from '../db/pool.js'
import requireAuth from '../middleware/auth.js'
import requireCapability, { can } from '../middleware/requireCapability.js'
import validate from '../middleware/validate.js'
import { escapeCsvField } from '../utils/sanitize.js'
import {
  createImportJob, previewImport, approveImport, cancelImport, MAX_UPLOAD_BYTES, ImportError, todayInFirmTz,
} from '../billing/importService.js'
import { createFileImportBillingProvider, createEImmigrationApiProvider } from '../billing/providers/billing/index.js'
import { audit } from '../billing/audit.js'
import {
  evaluate as evaluateReminders, cancelIneligible, countClearable, clearCancelled, approveReminders, cancelReminder, retryReminder, resolveUnknown, dispatch,
  upsertContact, recordOptIn, recordOptOut, saveRule, saveTemplate, loadRules, loadTemplates,
  getReminderSettings, saveReminderSettings, getConsentPolicy, saveConsentPolicy, ReminderError,
} from '../billing/reminderService.js'
import { createWhatsAppProvider, whatsappSendingEnabled, whatsappNumberIds } from '../billing/providers/whatsapp/index.js'
import { handleWhatsAppEvent } from '../billing/whatsappInbound.js'
import { SUPPRESSION_REASONS, CANCEL_REASONS } from '../billing/reminderModel.js'
import { loadRingCentralConfig } from '../integrations/ringcentral/config.js'
import { getConnectionStatus as getRingCentralStatus } from '../integrations/ringcentral/service.js'
import { emailCard } from '../utils/emailConfig.js'

const idParam = (name) => param(name).isInt({ min: 1, max: 2147483647 }).withMessage('Invalid id')

export function createBillingRouter({ db = null, env = process.env, whatsappProvider = null, now = () => new Date() } = {}) {
  const router = Router()
  const pool = () => db || getPool()
  const fileSource = createFileImportBillingProvider()

  // WhatsApp sender, one per process. The mock reports its simulated
  // receipts through the same handler as Meta's webhook.
  let whatsapp = whatsappProvider
  let whatsappError = null
  const getWhatsApp = () => {
    if (whatsapp) return whatsapp
    try {
      whatsapp = createWhatsAppProvider(env, {
        sender: 'reminders',
        onStatus: (st) => handleWhatsAppEvent(pool(), {
          kind: 'status', key: `status:${st.providerMessageId}:${st.status}`, messageId: st.providerMessageId,
          status: st.status, raw: { errors: st.errors }, timestamp: st.timestamp,
        }).catch(() => {}),
      })
    } catch (err) {
      whatsappError = err.message
      throw new ReminderError(`WhatsApp is misconfigured: ${err.message}`, 503, 'whatsapp_config')
    }
    return whatsapp
  }

  router.use(requireAuth)
  // Every route names its capability (server/auth/capabilities.js); an
  // account without it gets 403, whatever its role is called.
  const need = requireCapability
  const actor = (req) => req.admin?.id ?? null

  const wrap = (fn) => async (req, res) => {
    try {
      await fn(req, res)
    } catch (err) {
      if (err instanceof ImportError || err instanceof ReminderError) {
        return res.status(err.status).json({ error: err.message, code: err.code })
      }
      req.log?.error({ err }, 'Billing route error')
      res.status(500).json({ error: 'Internal server error' })
    }
  }

  // --- overview --------------------------------------------------------------

  router.get('/overview', need('billing.view'), wrap(async (_req, res) => {
    const db = pool()
    const [totals, upcoming, attention, lastImport, drafts] = await Promise.all([
      db.query(`SELECT status, COUNT(*)::int AS n, COALESCE(SUM(CASE WHEN balance_cents > 0 THEN balance_cents END), 0)::bigint AS owed
                  FROM billing_invoices GROUP BY status`),
      db.query(`SELECT external_invoice_id, client_name, COALESCE(next_installment_date, due_date) AS due, balance_cents
                  FROM billing_invoices
                 WHERE status IN ('unpaid', 'partial') AND balance_cents > 0
                   AND COALESCE(next_installment_date, due_date) >= $1::date
                 ORDER BY due ASC LIMIT 8`, [todayInFirmTz(now())]),
      db.query(`SELECT COUNT(*) FILTER (WHERE status = 'needs_review')::int AS needs_review,
                       COUNT(*) FILTER (WHERE status = 'overdue')::int AS overdue,
                       COUNT(*) FILTER (WHERE not_in_latest_report)::int AS absent
                  FROM billing_invoices`),
      db.query(`SELECT id, filename, report_type, report_date, applied_at, stats FROM billing_import_jobs
                 WHERE status = 'applied' ORDER BY applied_at DESC LIMIT 1`),
      // Drafts a rule created that wait for a person to approve (Home card).
      db.query(`SELECT COUNT(*)::int AS n, MIN(created_at) AS oldest FROM billing_reminders WHERE state = 'draft'`),
    ])
    const byStatus = Object.fromEntries(totals.rows.map((r) => [r.status, { count: r.n, owedCents: Number(r.owed) }]))
    const verifiedOwed = ['unpaid', 'partial', 'overdue'].reduce((s, k) => s + (byStatus[k]?.owedCents || 0), 0)
    res.json({
      verifiedOutstandingCents: verifiedOwed,
      byStatus,
      upcoming: upcoming.rows.map((r) => ({ invoiceId: r.external_invoice_id, clientName: r.client_name, dueDate: r.due, balanceCents: Number(r.balance_cents) })),
      attention: attention.rows[0],
      lastImport: lastImport.rows[0] || null,
      remindersAwaitingApproval: { count: drafts.rows[0].n, oldest: drafts.rows[0].oldest },
    })
  }))

  // --- invoices ----------------------------------------------------------------

  router.get('/invoices', need('billing.status'), wrap(async (req, res) => {
    const where = []
    const params = []
    const status = String(req.query.status || '')
    if (['paid', 'partial', 'unpaid', 'overdue', 'void', 'needs_review'].includes(status)) {
      params.push(status)
      where.push(`i.status = $${params.length}`)
    }
    if (req.query.absent === 'true') where.push('i.not_in_latest_report')
    const q = String(req.query.search || '').trim().slice(0, 100)
    if (q) {
      params.push(`%${q.replace(/[%_\\]/g, '\\$&')}%`)
      where.push(`(i.client_name ILIKE $${params.length} OR i.external_invoice_id ILIKE $${params.length} OR c.eimmigration_client_id ILIKE $${params.length})`)
    }
    const limit = Math.min(parseInt(req.query.limit, 10) || 200, 500)
    params.push(limit)
    const { rows } = await pool().query(
      `SELECT i.id, i.external_invoice_id, i.client_name, c.eimmigration_client_id, i.total_cents, i.paid_cents, i.balance_cents,
              i.balance_source, i.due_date, i.next_installment_date, i.status, i.review_reason, i.last_verified_at,
              i.last_report_date, i.not_in_latest_report, i.currency
         FROM billing_invoices i LEFT JOIN billing_clients c ON c.id = i.client_id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY CASE i.status WHEN 'needs_review' THEN 0 WHEN 'overdue' THEN 1 WHEN 'partial' THEN 2 WHEN 'unpaid' THEN 3 ELSE 4 END,
                 COALESCE(i.next_installment_date, i.due_date) NULLS LAST, i.id
        LIMIT $${params.length}`,
      params
    )
    res.json(rows.map(invoiceJson))
  }))

  router.get('/invoices/:id', need('billing.view'), idParam('id'), validate, wrap(async (req, res) => {
    const db = pool()
    const inv = (await db.query(
      `SELECT i.*, c.eimmigration_client_id FROM billing_invoices i LEFT JOIN billing_clients c ON c.id = i.client_id WHERE i.id = $1`,
      [req.params.id]
    )).rows[0]
    if (!inv) return res.status(404).json({ error: 'Invoice not found' })
    const [payments, revisions] = await Promise.all([
      db.query('SELECT id, external_payment_id, payment_date, amount_cents, payment_type, method, reference FROM billing_payments WHERE external_invoice_id = $1 ORDER BY payment_date NULLS LAST, id', [inv.external_invoice_id]),
      db.query('SELECT id, import_job_id, changes, created_at FROM billing_invoice_revisions WHERE invoice_id = $1 ORDER BY created_at DESC LIMIT 50', [inv.id]),
    ])
    res.json({
      ...invoiceJson(inv),
      invoiceDate: inv.invoice_date,
      sourceStatus: inv.source_status,
      paymentPlanText: inv.payment_plan_text,
      autopay: inv.autopay ?? null,
      nextInstallmentCents: num(inv.next_installment_cents),
      lastPaymentDate: inv.last_payment_date,
      payments: payments.rows.map((p) => ({ ...p, amount_cents: Number(p.amount_cents) })),
      revisions: revisions.rows,
    })
  }))

  // --- imports -------------------------------------------------------------------

  router.get('/imports', need('billing.view'), wrap(async (_req, res) => {
    const { rows } = await pool().query(
      `SELECT j.id, j.filename, j.status, j.report_type, j.report_date, j.file_size, j.stats, j.created_at, j.applied_at,
              j.raw_purged_at, u.email AS uploaded_by
         FROM billing_import_jobs j LEFT JOIN admin_users u ON u.id = j.uploaded_by
        ORDER BY j.created_at DESC LIMIT 100`
    )
    res.json(rows)
  }))

  router.post('/imports', need('billing.import'), 
    raw({ type: () => true, limit: MAX_UPLOAD_BYTES }),
    wrap(async (req, res) => {
      let filename = 'report'
      try { filename = decodeURIComponent(req.get('x-filename') || 'report') } catch { /* keep default */ }
      const job = await createImportJob(pool(), { buffer: req.body, filename, actorId: actor(req) })
      req.log?.info({ jobId: job.id, rows: job.rowCount }, 'Billing report uploaded')
      res.status(201).json(job)
    })
  )

  router.get('/imports/:id', need('billing.view'), idParam('id'), validate, wrap(async (req, res) => {
    const db = pool()
    const job = (await db.query(
      `SELECT id, filename, status, report_type, report_date, headers, mapping, stats, errors, created_at, previewed_at, applied_at,
              raw_purged_at, raw_file, file_sha256
         FROM billing_import_jobs WHERE id = $1`, [req.params.id]
    )).rows[0]
    if (!job) return res.status(404).json({ error: 'Import not found' })
    // A few rows so staff can see what each column holds while mapping.
    let sampleRows = []
    if (job.raw_file && job.status !== 'applied') {
      try { sampleRows = fileSource.readReport(job.raw_file, { filename: job.filename }).rows.slice(0, 3) } catch { /* shown as unreadable elsewhere */ }
    }
    const duplicate = (await db.query(
      `SELECT id, applied_at FROM billing_import_jobs WHERE file_sha256 = $1 AND status = 'applied' AND id <> $2 ORDER BY id DESC LIMIT 1`,
      [job.file_sha256, job.id]
    )).rows[0] || null
    delete job.raw_file
    delete job.file_sha256
    job.sampleRows = sampleRows
    job.duplicateOf = duplicate
    const filter = String(req.query.filter || '')
    const conds = ['job_id = $1']
    if (filter === 'problems') conds.push(`(action IN ('skip', 'stale') OR jsonb_array_length(issues) > 0)`)
    else if (['insert', 'update', 'unchanged', 'skip', 'stale'].includes(filter)) conds.push(`action = '${filter}'`)
    const rows = (await db.query(
      `SELECT row_number, kind, record, issues, action, changes FROM billing_import_rows
        WHERE ${conds.join(' AND ')} ORDER BY row_number, kind LIMIT 500`, [req.params.id]
    )).rows
    res.json({ ...job, rows })
  }))

  router.post('/imports/:id/preview', need('billing.import'), idParam('id'), validate, wrap(async (req, res) => {
    const result = await previewImport(pool(), Number(req.params.id), {
      mapping: req.body?.mapping || null,
      reportType: req.body?.reportType || null,
      reportDate: req.body?.reportDate || null,
      actorId: actor(req),
      now: now(),
    })
    res.json(result)
  }))

  router.post('/imports/:id/approve', need('billing.import'), idParam('id'), validate, wrap(async (req, res) => {
    const db = pool()
    const result = await approveImport(db, Number(req.params.id), { actorId: actor(req) })
    // A newer report may have settled or re-dated something a reminder is
    // waiting to chase: cancel those before anyone can approve or send them.
    result.remindersCancelled = (await cancelIneligible(db, { now: now(), actorId: actor(req) })).cancelled
    req.log?.info({ jobId: result.jobId, ...result.applied }, 'Billing import applied')
    res.json(result)
  }))

  router.post('/imports/:id/cancel', need('billing.import'), idParam('id'), validate, wrap(async (req, res) => {
    res.json(await cancelImport(pool(), Number(req.params.id), { actorId: actor(req) }))
  }))

  router.get('/imports/:id/exceptions.csv', need('billing.view'), idParam('id'), validate, wrap(async (req, res) => {
    const rows = (await pool().query(
      `SELECT row_number, kind, record, issues, action FROM billing_import_rows
        WHERE job_id = $1 AND (action IN ('skip', 'stale') OR jsonb_array_length(issues) > 0)
        ORDER BY row_number, kind`, [req.params.id]
    )).rows
    const header = ['Row', 'Type', 'Invoice ID', 'Payment ID', 'Client ID', 'Client name', 'Action', 'Problems']
    const lines = [header.map(escapeCsvField).join(',')]
    for (const r of rows) {
      const input = r.record?.input || {}
      const problems = [...(r.issues || []).map((i) => `${i.severity}: ${i.message}`), r.record?.reason].filter(Boolean).join(' | ')
      lines.push([r.row_number, r.kind, input.externalInvoiceId, input.externalPaymentId, input.externalClientId, input.clientName, r.action, problems]
        .map((v) => escapeCsvField(v == null ? '' : String(v))).join(','))
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8')
    res.setHeader('Content-Disposition', `attachment; filename="import-${req.params.id}-exceptions.csv"`)
    res.setHeader('Cache-Control', 'no-store')
    res.send('﻿' + lines.join('\r\n'))
  }))

  // --- reminders (WhatsApp) -------------------------------------------------------

  router.get('/reminders', need('billing.view'), wrap(async (req, res) => {
    const db = pool()
    const state = String(req.query.state || '')
    const groups = {
      drafts: ["state = 'draft'"], approved: ["state IN ('approved', 'queued')"], sent: ["state IN ('sent', 'delivered', 'read')"],
      problems: ["state IN ('failed', 'unknown')"], cancelled: ["state = 'cancelled'"],
    }
    const where = groups[state] || ["state <> 'cancelled'"]
    const rows = (await db.query(
      `SELECT r.id, r.rule_key, r.action, r.state, r.language, r.to_phone, r.preview, r.due_date, r.balance_cents, r.attempts,
              r.last_error, r.last_error_retryable, r.simulated, r.cancel_reason, r.created_at, r.approved_at, r.sent_at,
              r.delivered_at, r.read_at, r.cancelled_at, i.external_invoice_id, i.status AS invoice_status, i.autopay, r.template_key, c.display_name AS client_name,
              (SELECT jsonb_agg(jsonb_build_object('language', m->>'language', 'preview', m->>'preview'))
                 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.params->'messages') = 'array' THEN r.params->'messages' ELSE '[]'::jsonb END) m) AS messages,
              u.email AS approved_by
         FROM billing_reminders r
         LEFT JOIN billing_invoices i ON i.id = r.invoice_id
         LEFT JOIN billing_clients c ON c.id = r.client_id
         LEFT JOIN admin_users u ON u.id = r.approved_by
        WHERE ${where.join(' AND ')}
        ORDER BY r.created_at DESC LIMIT 300`
    )).rows
    const counts = Object.fromEntries((await db.query(`SELECT state, COUNT(*)::int AS n FROM billing_reminders GROUP BY state`)).rows.map((r) => [r.state, r.n]))
    const responses = (await db.query('SELECT COUNT(*)::int AS n FROM billing_inbound_reviews WHERE handled_at IS NULL')).rows[0].n
    const settings = await getReminderSettings(db)
    let mode = env.WHATSAPP_PROVIDER?.trim().toLowerCase() === 'meta' ? 'meta' : 'mock'
    res.json({
      reminders: rows.map((r) => ({ ...r, balance_cents: r.balance_cents == null ? null : Number(r.balance_cents), to_phone: maskPhone(r.to_phone) })),
      counts, unhandledResponses: responses, settings,
      provider: { mode, sendingEnabled: whatsappSendingEnabled(env), configError: whatsappError },
      cancelReasons: CANCEL_REASONS,
    })
  }))

  router.post('/reminders/evaluate', need('billing.reminders'), wrap(async (req, res) => {
    const r = await evaluateReminders(pool(), { now: now(), actorId: actor(req) })
    const reasons = {}
    for (const s of r.suppressed) reasons[s.reason] = (reasons[s.reason] || 0) + 1
    res.json({ created: r.created, suppressed: Object.entries(reasons).map(([reason, count]) => ({ reason, label: SUPPRESSION_REASONS[reason] || reason, count })) })
  }))

  // Start over: clear cancelled reminders nobody received, then draft again.
  router.get('/reminders/clearable', need('billing.configure'), wrap(async (_req, res) => {
    res.json({ count: await countClearable(pool()) })
  }))

  router.post('/reminders/clear-cancelled', need('billing.configure'), wrap(async (req, res) => {
    if (req.body?.confirm !== true) return res.status(400).json({ error: 'Confirm clearing the cancelled reminders' })
    const r = await clearCancelled(pool(), { now: now(), actorId: actor(req) })
    const reasons = {}
    for (const s of r.suppressed) reasons[s.reason] = (reasons[s.reason] || 0) + 1
    res.json({ cleared: r.cleared, created: r.created, suppressed: Object.entries(reasons).map(([reason, count]) => ({ reason, label: SUPPRESSION_REASONS[reason] || reason, count })) })
  }))

  router.post('/reminders/approve', need('billing.reminders'), wrap(async (req, res) => {
    if (!Array.isArray(req.body?.ids)) return res.status(400).json({ error: 'Send the reminder ids as a list' })
    const ids = req.body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0)
    res.json(await approveReminders(pool(), ids, { actorId: actor(req), now: now() }))
  }))

  router.post('/reminders/:id/cancel', need('billing.reminders'), idParam('id'), validate, wrap(async (req, res) => {
    await cancelReminder(pool(), Number(req.params.id), { actorId: actor(req) })
    res.json({ ok: true })
  }))

  router.post('/reminders/:id/retry', need('billing.reminders'), idParam('id'), validate, wrap(async (req, res) => {
    // "The cause is fixed" overrides the portal's own judgment, so it belongs
    // to the people who change the reminder setup.
    const afterFix = req.body?.afterFix === true
    if (afterFix && !can(req, 'billing.configure')) return res.status(403).json({ error: 'Only someone who changes the reminder setup can retry this failure', code: 'forbidden' })
    await retryReminder(pool(), Number(req.params.id), { actorId: actor(req), afterFix })
    res.json({ ok: true })
  }))

  router.post('/reminders/:id/resolve', need('billing.reminders'), idParam('id'), validate, wrap(async (req, res) => {
    await resolveUnknown(pool(), Number(req.params.id), { delivered: req.body?.delivered === true, actorId: actor(req) })
    res.json({ ok: true })
  }))

  // Sends approved reminders now (still inside the hours, still gated).
  router.post('/reminders/dispatch', need('billing.reminders'), wrap(async (req, res) => {
    res.json(await dispatch(pool(), getWhatsApp(), { now: now(), env, log: req.log }))
  }))

  // Reads only: the default rules and templates are seeded by db/migrate.js.
  router.get('/reminders/config', need('billing.view'), wrap(async (_req, res) => {
    const db = pool()
    res.json({ rules: await loadRules(db), templates: await loadTemplates(db), settings: await getReminderSettings(db), consent: await getConsentPolicy(db) })
  }))

  router.put('/reminders/rules/:key', need('billing.configure'), wrap(async (req, res) => {
    await saveRule(pool(), String(req.params.key), req.body || {}, { actorId: actor(req), now: now() })
    res.json({ ok: true })
  }))

  router.put('/reminders/templates/:key', need('billing.configure'), wrap(async (req, res) => {
    await saveTemplate(pool(), String(req.params.key), req.body || {}, { actorId: actor(req) })
    res.json({ ok: true })
  }))

  router.put('/reminders/settings', need('billing.configure'), wrap(async (req, res) => {
    res.json(await saveReminderSettings(pool(), req.body || {}, { actorId: actor(req) }))
  }))

  // --- contacts & consent ----------------------------------------------------------

  // The firm-wide consent policy: read by anyone who works the contacts list,
  // changed only by an administrator.
  router.get('/consent', need('whatsapp.contacts'), wrap(async (_req, res) => {
    res.json(await getConsentPolicy(pool()))
  }))

  router.put('/consent', need('billing.configure'), wrap(async (req, res) => {
    res.json(await saveConsentPolicy(pool(), req.body || {}, { actorId: actor(req) }))
  }))

  router.get('/contacts', need('whatsapp.contacts'), wrap(async (req, res) => {
    const rows = (await pool().query(
      `SELECT c.id AS client_id, c.display_name, c.eimmigration_client_id,
              k.phone_e164, k.phone_source, k.first_name, k.language, k.timezone, k.opted_in_at, k.opt_in_source, k.opted_out_at, k.opt_out_source,
              (SELECT COUNT(*)::int FROM billing_client_contacts k2 WHERE k2.phone_e164 = k.phone_e164 AND k2.client_id <> c.id) AS shared_with,
              COALESCE((SELECT SUM(balance_cents) FROM billing_invoices i WHERE i.client_id = c.id AND i.balance_cents > 0 AND i.status IN ('unpaid','partial','overdue')), 0)::bigint AS owed
         FROM billing_clients c LEFT JOIN billing_client_contacts k ON k.client_id = c.id
        ORDER BY c.display_name NULLS LAST, c.id`
    )).rows
    // The amount owed is billing information: shown only to accounts that may
    // read payment status.
    const showOwed = can(req, 'billing.status')
    res.json(rows.map((r) => ({ ...r, owed: showOwed ? Number(r.owed) : null })))
  }))

  router.put('/contacts/:clientId', need('whatsapp.contacts'), idParam('clientId'), validate, wrap(async (req, res) => {
    res.json({ ok: true, ...(await upsertContact(pool(), Number(req.params.clientId), req.body || {}, { actorId: actor(req) })) })
  }))

  router.post('/contacts/:clientId/opt-in', need('whatsapp.contacts'), idParam('clientId'), validate, wrap(async (req, res) => {
    await recordOptIn(pool(), Number(req.params.clientId), { source: req.body?.source }, { actorId: actor(req) })
    res.json({ ok: true })
  }))

  router.post('/contacts/:clientId/opt-out', need('whatsapp.contacts'), idParam('clientId'), validate, wrap(async (req, res) => {
    await recordOptOut(pool(), Number(req.params.clientId), { source: 'staff' }, { actorId: actor(req) })
    res.json({ ok: true })
  }))

  router.get('/responses', need('billing.reminders'), wrap(async (req, res) => {
    const db = pool()
    const handled = req.query.handled === 'true'
    const rows = (await db.query(
      `SELECT r.id, r.kind, r.received_at, r.handled_at, r.from_phone, r.body, c.display_name AS client_name, e.payload
         FROM billing_inbound_reviews r
         LEFT JOIN billing_clients c ON c.id = r.client_id
         LEFT JOIN whatsapp_events e ON e.event_key = r.event_key
        WHERE (r.handled_at IS NOT NULL) = $1
        ORDER BY r.received_at DESC LIMIT 200`, [handled]
    )).rows
    res.json(rows.map((r) => ({
      id: Number(r.id), kind: r.kind, receivedAt: r.received_at, handledAt: r.handled_at, clientName: r.client_name,
      phone: maskPhone(r.from_phone), text: r.body ?? r.payload?.text?.body ?? r.payload?.button?.text ?? null,
    })))
  }))

  router.post('/responses/:id/handled', need('billing.reminders'), idParam('id'), validate, wrap(async (req, res) => {
    const { rowCount } = await pool().query('UPDATE billing_inbound_reviews SET handled_at = NOW(), handled_by = $2 WHERE id = $1 AND handled_at IS NULL', [req.params.id, actor(req)])
    if (!rowCount) return res.status(404).json({ error: 'Already handled or not found' })
    res.json({ ok: true })
  }))

  // --- integrations ------------------------------------------------------------------

  /**
   * The RingCentral card, by the same rule as the others: green only when the
   * account was authorised through OAuth (an authenticated token exchange)
   * and the latest token call did not fail. Variable names, never values.
   */
  async function ringCentralCard(db, env, canManage) {
    const card = { key: 'ringcentral', name: 'RingCentral', canManage }
    const cfg = loadRingCentralConfig(env)
    const anySet = ['RINGCENTRAL_CLIENT_ID', 'RINGCENTRAL_CLIENT_SECRET', 'RINGCENTRAL_SERVER_URL', 'RINGCENTRAL_REDIRECT_URI']
      .some((k) => String(env[k] ?? '').trim())
    if (!cfg.configured) {
      return anySet
        ? { ...card, state: 'configuration_error', detail: `Fix on the API service: ${cfg.problems.join('; ')}` }
        : { ...card, state: 'not_configured', detail: 'Set RINGCENTRAL_CLIENT_ID, RINGCENTRAL_CLIENT_SECRET, RINGCENTRAL_SERVER_URL and RINGCENTRAL_REDIRECT_URI on the API service.' }
    }
    const s = await getRingCentralStatus(db, cfg)
    const c = s.connection
    const env_ = cfg.environment === 'sandbox' ? 'sandbox' : 'production'
    if (s.status === 'not_connected') {
      return { ...card, state: 'not_connected', detail: `Credentials set (${env_}). An administrator connects the firm's account to finish.` }
    }
    if (s.status === 'needs_reauth') {
      return { ...card, state: 'needs_reauth', detail: `RingCentral stopped accepting the saved authorisation (${c.lastErrorCode || 'expired'}). Connect again.` }
    }
    if (c.environmentMismatch || c.encryptionKeyMatches === false) {
      return { ...card, state: 'error', detail: c.environmentMismatch
        ? 'Connected to a different RingCentral environment than the server now uses. Connect again.'
        : 'The token encryption key changed since connecting. Connect again.' }
    }
    if (c.lastErrorCode) {
      return { ...card, state: 'error', detail: `Last token check failed (${c.lastErrorCode}) at ${new Date(c.lastErrorAt).toISOString()}. It retries automatically.` }
    }
    const verified = c.lastRefreshedAt || c.connectedAt
    return { ...card, state: 'connected', detail: `Authorised ${new Date(c.connectedAt).toISOString()}${c.connectedBy ? ` by ${c.connectedBy}` : ''} (${env_}). Last verified ${new Date(verified).toISOString()}.` }
  }

  router.get('/integrations', need('integrations.view'), wrap(async (_req, res) => {
    const db = pool()
    const lastImport = (await db.query("SELECT applied_at FROM billing_import_jobs WHERE status = 'applied' ORDER BY applied_at DESC LIMIT 1")).rows[0]
    const ringcentral = await ringCentralCard(db, env, can(_req, 'integrations.manage'))

    const waConfigured = Boolean(env.WHATSAPP_VERIFY_TOKEN && env.META_APP_SECRET)
    const waMode = env.WHATSAPP_PROVIDER?.trim().toLowerCase() === 'meta' ? 'meta' : 'mock'
    const waSendConfigured = Boolean(env.WHATSAPP_ACCESS_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID)
    const numbers = whatsappNumberIds(env)
    const remindersOwnNumber = numbers.reminders !== numbers.main
    res.json([
      { key: 'eimmigration_import', name: 'eImmigration report importer', state: 'connected',
        detail: lastImport ? `Last import applied ${lastImport.applied_at.toISOString()}` : 'No report imported yet' },
      { key: 'eimmigration_api', name: 'eImmigration API', ...pick(createEImmigrationApiProvider(env).describe()) },
      { key: 'whatsapp', name: 'WhatsApp Cloud API',
        state: waMode === 'mock' ? 'mock' : !waSendConfigured ? 'configuration_error' : whatsappSendingEnabled(env) ? 'unverified' : 'disabled',
        detail: waMode === 'mock'
          ? `Simulated sending; no message reaches anyone. Webhook ${waConfigured ? 'secrets set (receiving)' : 'secrets not set'}.`
          : !waSendConfigured ? 'WHATSAPP_PROVIDER=meta but the access token or phone number id is missing'
            : `${whatsappSendingEnabled(env) ? 'Sending switched on. Confirm with a test message to a staff phone.' : 'Configured, but sending is switched off (WHATSAPP_SENDING_ENABLED)'}${remindersOwnNumber ? ' Payment reminders go out from their own number (WHATSAPP_REMINDERS_PHONE_NUMBER_ID); Inbox replies go from the number the client wrote to.' : ''}` },
      ringcentral,
      emailCard(env),
    ])
  }))

  return router
}

// Show staff enough of a number to recognise it, not the whole thing.
function maskPhone(p) {
  if (!p) return null
  const s = String(p)
  return s.length > 4 ? `+${s.slice(0, s.length - 4).replace(/\d/g, '•')}${s.slice(-4)}` : s
}

function pick({ status, detail }) {
  return { state: status, detail }
}

const num = (v) => (v == null ? null : Number(v))

function invoiceJson(r) {
  return {
    id: Number(r.id),
    invoiceId: r.external_invoice_id,
    clientName: r.client_name,
    eimmigrationClientId: r.eimmigration_client_id ?? null,
    totalCents: num(r.total_cents),
    paidCents: num(r.paid_cents),
    balanceCents: num(r.balance_cents),
    balanceSource: r.balance_source,
    dueDate: r.due_date,
    nextInstallmentDate: r.next_installment_date,
    status: r.status,
    reviewReason: r.review_reason,
    lastVerifiedAt: r.last_verified_at,
    lastReportDate: r.last_report_date,
    notInLatestReport: r.not_in_latest_report,
    currency: r.currency,
  }
}

export default createBillingRouter
