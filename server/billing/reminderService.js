// Reminder workflow over the database: evaluate → draft → approve → dispatch
// → receipts, plus the automatic cancellation pass.
//
// Safety rules, all enforced here on the server:
//   - Evaluation only ever creates DRAFTS. Nothing is sent without a staff
//     approval (approveReminders), and approval re-checks eligibility.
//   - The dispatcher sends only approved reminders, only inside the sending
//     window, only with WHATSAPP_SENDING_ENABLED=true for the real provider,
//     and re-checks eligibility right before each send.
//   - A message row is written before the provider is called. A send whose
//     outcome is uncertain becomes 'unknown' and is never resent
//     automatically; staff decide after checking the WhatsApp app.
//   - Claiming uses FOR UPDATE SKIP LOCKED, so two instances never send the
//     same reminder.
import {
  evaluateReminders, renderMessage, formatDueDate, cancellationReason, sendingWindow, normalizePhone, relevantDueDate,
} from './reminders.js'
import { seedReminderDefaults, AUTOPAY_ACTIONS } from './reminderModel.js'
import { whatsappSendingEnabled } from './providers/whatsapp/index.js'
import { fromInvoiceRow, todayInFirmTz } from './importService.js'
import { audit } from './audit.js'
import { applyEarlyReceipts } from './whatsappInbound.js'

export const MAX_ATTEMPTS = 3
export const PENDING_SEND_TIMEOUT_MINUTES = 10
const DISPATCH_BATCH = 20
// Automatic cancellation only touches reminders nobody is sending. Once the
// dispatcher has claimed one ('queued'), only the dispatcher moves it, after
// its own last-moment check; otherwise a cancel could land mid-send and the
// record would say "cancelled" for a message that went out.
const CANCELLABLE = ['draft', 'approved']

export function validTimeZone(tz) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true } catch { return false }
}

export class ReminderError extends Error {
  constructor(message, status = 400, code = 'reminder_error') {
    super(message)
    this.status = status
    this.code = code
  }
}

// --- settings, rules, templates ----------------------------------------------------

export const DEFAULT_REMINDER_SETTINGS = {
  timeZone: 'America/Chicago', days: [1, 2, 3, 4, 5], startHour: 9, endHour: 18, staleAfterDays: 10,
  // Every client gets the Spanish message and then the English one,
  // whatever language is on their contact.
  bothLanguages: false,
}

// Only the known settings, each from the given value or its default; any
// other key in a request or an old saved row is dropped.
const knownSettings = (value) => Object.fromEntries(
  Object.keys(DEFAULT_REMINDER_SETTINGS).map((k) => [k, value && value[k] !== undefined ? value[k] : DEFAULT_REMINDER_SETTINGS[k]])
)

export async function getReminderSettings(db) {
  const row = (await db.query("SELECT value FROM billing_settings WHERE key = 'reminders'")).rows[0]
  return knownSettings(row?.value)
}

export async function saveReminderSettings(db, value, { actorId }) {
  const before = await getReminderSettings(db)
  const v = knownSettings(value && typeof value === 'object' ? value : {})
  const ok = Number.isInteger(v.startHour) && Number.isInteger(v.endHour) && v.startHour >= 0 && v.endHour <= 24 && v.startHour < v.endHour
    && Array.isArray(v.days) && v.days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    && Number.isInteger(v.staleAfterDays) && v.staleAfterDays >= 1 && v.staleAfterDays <= 60
    && validTimeZone(v.timeZone) && typeof v.bothLanguages === 'boolean'
  if (!ok) throw new ReminderError('Check the sending hours, days and freshness limit')
  await db.query(
    `INSERT INTO billing_settings (key, value, updated_by) VALUES ('reminders', $1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [JSON.stringify(v), actorId]
  )
  // Drafts nobody has approved yet follow the language choice; an approved
  // reminder is sent as it was approved.
  const redrafted = before.bothLanguages !== v.bothLanguages ? await redraft(db) : 0
  await audit(db, { actorId, action: 'reminders.settings_saved', entityType: 'settings', entityId: 'reminders', details: { bothLanguages: v.bothLanguages, redrafted } })
  return { ...v, redrafted }
}

// Where WhatsApp consent comes from. Off: each client's opt-in is recorded
// on the contacts page. On: the firm takes consent on its intake forms and
// payment plan agreements, so every client with a number counts as having
// agreed. An opt-out (a STOP reply, or one recorded by staff) still wins.
export const DEFAULT_CONSENT_POLICY = { firmPolicy: false, basis: 'Signed intake form or payment plan agreement' }

export async function getConsentPolicy(db) {
  const row = (await db.query("SELECT value, updated_at FROM billing_settings WHERE key = 'consent'")).rows[0]
  return { ...DEFAULT_CONSENT_POLICY, ...(row?.value || {}), updatedAt: row?.updated_at ?? null }
}

export async function saveConsentPolicy(db, { firmPolicy, basis } = {}, { actorId }) {
  if (typeof firmPolicy !== 'boolean') throw new ReminderError('Choose whether the firm policy applies')
  const text = String(basis ?? '').trim()
  if (text.length < 3 || text.length > 200 || /[\r\n\t]/.test(text)) throw new ReminderError('Say where consent is taken, in one line (for example: signed intake form or payment plan agreement)')
  const v = { firmPolicy, basis: text }
  await db.query(
    `INSERT INTO billing_settings (key, value, updated_by) VALUES ('consent', $1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [JSON.stringify(v), actorId]
  )
  await audit(db, { actorId, action: 'reminders.consent_policy_saved', entityType: 'settings', entityId: 'consent', details: v })
  // Switching the policy off withdraws the consent it gave: pending reminders
  // resting on it are cancelled now rather than at send time.
  if (!firmPolicy) await cancelIneligible(db, { actorId })
  return getConsentPolicy(db)
}

const firmConsentOf = (policy) => (policy.firmPolicy ? { basis: policy.basis } : null)

/** Seed the example rules and templates (switched off) where missing. */
export const ensureDefaults = seedReminderDefaults

export async function loadRules(db) {
  return (await db.query('SELECT * FROM billing_reminder_rules ORDER BY trigger DESC, days DESC')).rows.map((r) => ({
    key: r.key, label: r.label, trigger: r.trigger, days: r.days, action: r.action, templateKey: r.template_key, enabled: r.enabled,
    autopayAction: r.autopay_action || 'same', autopayTemplateKey: r.autopay_template_key ?? null,
    planStatus: r.plan_status ?? null,
  }))
}

export async function loadTemplates(db) {
  return (await db.query('SELECT * FROM billing_message_templates ORDER BY key')).rows.map((t) => ({
    key: t.key, metaName: t.meta_name, category: 'utility', params: t.params, languages: t.languages, metaApproved: t.meta_approved,
  }))
}

export async function saveRule(db, key, patch, { actorId, now = new Date() }) {
  const cur = (await db.query('SELECT * FROM billing_reminder_rules WHERE key = $1', [key])).rows[0]
  if (!cur) throw new ReminderError('Rule not found', 404, 'not_found')
  // A status rule fires on the report, not on a day: its days do not apply.
  const days = cur.trigger === 'status' ? cur.days : (patch.days ?? cur.days)
  const enabled = patch.enabled ?? cur.enabled
  const label = patch.label ?? cur.label
  const autopayAction = patch.autopayAction ?? cur.autopay_action ?? 'same'
  const autopayTemplateKey = autopayAction === 'template' ? (patch.autopayTemplateKey ?? cur.autopay_template_key) : null
  if (!Number.isInteger(days) || days < 0 || days > 60) throw new ReminderError('Days must be between 0 and 60')
  if (typeof enabled !== 'boolean') throw new ReminderError('Enabled must be true or false')
  if (typeof label !== 'string' || !label.trim() || label.length > 80 || /[\r\n\t]/.test(label)) throw new ReminderError('Name: one line, up to 80 characters')
  if (!AUTOPAY_ACTIONS.includes(autopayAction)) throw new ReminderError('Autopay: same message, another message, or no message')
  if (autopayAction !== 'same' && cur.action !== 'whatsapp') throw new ReminderError('Only a WhatsApp rule has an autopay message')
  if (autopayAction === 'template') {
    if (typeof autopayTemplateKey !== 'string') throw new ReminderError('Choose the message clients on autopay get')
    const exists = (await db.query('SELECT 1 FROM billing_message_templates WHERE key = $1', [autopayTemplateKey])).rowCount
    if (!exists) throw new ReminderError('That message does not exist', 400)
  }
  if (cur.action === 'whatsapp' && enabled) {
    const t = (await db.query('SELECT meta_approved FROM billing_message_templates WHERE key = $1', [cur.template_key])).rows[0]
    if (!t) throw new ReminderError('This rule has no message template', 409, 'no_template')
  }
  await db.query(
    `UPDATE billing_reminder_rules SET days = $2, enabled = $3, label = $4, updated_by = $5, autopay_action = $6, autopay_template_key = $7, updated_at = NOW()
      WHERE key = $1`,
    [key, days, enabled, label.trim(), actorId, autopayAction, autopayTemplateKey]
  )
  await audit(db, { actorId, action: 'reminders.rule_saved', entityType: 'rule', entityId: key, details: { days, enabled, autopayAction, autopayTemplateKey } })
  // Drafts made under the old setting now hold the wrong message.
  if (autopayAction !== (cur.autopay_action ?? 'same') || autopayTemplateKey !== (cur.autopay_template_key ?? null)) {
    await cancelIneligible(db, { now, actorId })
  }
}

export async function saveTemplate(db, key, patch, { actorId }) {
  const cur = (await db.query('SELECT * FROM billing_message_templates WHERE key = $1', [key])).rows[0]
  if (!cur) throw new ReminderError('Template not found', 404, 'not_found')
  const languages = patch.languages ?? cur.languages
  const metaName = patch.metaName ?? cur.meta_name
  const metaApproved = patch.metaApproved ?? cur.meta_approved
  // Meta's own rules for a template name: lowercase letters, digits, underscores.
  if (typeof metaName !== 'string' || !/^[a-z0-9_]{1,512}$/.test(metaName)) throw new ReminderError('Template name: lowercase letters, digits and underscores, as in WhatsApp Manager')
  if (typeof metaApproved !== 'boolean') throw new ReminderError('Approved must be true or false')
  if (!languages || typeof languages !== 'object' || Array.isArray(languages)) throw new ReminderError('Each language needs a code and a body')
  for (const [lang, v] of Object.entries(languages)) {
    if (!['es', 'en'].includes(lang) || typeof v?.body !== 'string' || typeof v?.code !== 'string') throw new ReminderError('Each language needs a code and a body')
    if (!/^[a-z]{2,3}(_[A-Z]{2})?$/.test(v.code)) throw new ReminderError(`The ${lang} language code must look like es or en_US`)
    // WhatsApp's limit for a template body.
    if (!v.body.trim() || v.body.length > 1024) throw new ReminderError(`The ${lang} text must be 1 to 1024 characters`)
    const used = new Set([...v.body.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1])))
    for (let i = 1; i <= cur.params.length; i++) if (!used.has(i)) throw new ReminderError(`The ${lang} text must use {{${i}}}`)
    if ([...used].some((n) => n > cur.params.length)) throw new ReminderError(`The ${lang} text uses a placeholder that does not exist`)
  }
  // Only the two parts of each language the sender reads.
  const clean = Object.fromEntries(Object.entries(languages).map(([lang, v]) => [lang, { code: v.code, body: v.body }]))
  await db.query(
    `UPDATE billing_message_templates SET meta_name = $2, languages = $3, meta_approved = $4, updated_by = $5, updated_at = NOW() WHERE key = $1`,
    [key, metaName, JSON.stringify(clean), metaApproved, actorId]
  )
  await audit(db, { actorId, action: 'reminders.template_saved', entityType: 'template', entityId: key, details: { metaApproved } })
}

// --- contacts ------------------------------------------------------------------------

/** '+52 33 3456 7890', or national digits plus a calling code. Never guesses a country. */
export function toE164(phone, country) {
  const raw = String(phone ?? '').trim()
  if (!raw) return null
  if (raw.startsWith('+')) return normalizePhone(raw)
  const cc = String(country ?? '').replace(/\D/g, '')
  if (!cc) return null
  let national = raw.replace(/[\s\-().]/g, '')
  if (!/^\d+$/.test(national)) return null
  if (cc === '1' && national.length === 11 && national.startsWith('1')) national = national.slice(1)
  return normalizePhone(`+${cc}${national}`)
}

export async function upsertContact(db, clientId, { phone, country, firstName, language, timezone }, { actorId }) {
  const e164 = phone == null || phone === '' ? null : toE164(phone, country)
  if (phone && !e164) throw new ReminderError('Enter the number with its country (choose the country, or type it with +, e.g. +52 33 1234 5678)')
  if (language && !['es', 'en'].includes(language)) throw new ReminderError('Language must be es or en')
  if (timezone && !validTimeZone(timezone)) throw new ReminderError('Unknown time zone')
  const name = firstName == null ? null : String(firstName).trim()
  if (name && (name.length > 40 || /[\r\n\t]/.test(name))) throw new ReminderError('First name: one line, up to 40 characters')
  const prev = (await db.query('SELECT phone_e164 FROM billing_client_contacts WHERE client_id = $1', [clientId])).rows[0]
  const phoneChanged = prev && prev.phone_e164 !== e164
  await db.query(
    `INSERT INTO billing_client_contacts (client_id, phone_e164, first_name, language, timezone, phone_source)
     VALUES ($1, $2, $3, COALESCE($4, 'es'), $5, 'staff')
     ON CONFLICT (client_id) DO UPDATE SET phone_e164 = EXCLUDED.phone_e164, first_name = EXCLUDED.first_name,
       -- A number saved here is the staff's: later imports never replace it.
       phone_source = 'staff',
       language = EXCLUDED.language, timezone = EXCLUDED.timezone, updated_at = NOW(),
       -- Consent belongs to a number. A new number needs a new opt-in.
       opted_in_at = CASE WHEN billing_client_contacts.phone_e164 IS DISTINCT FROM EXCLUDED.phone_e164 THEN NULL ELSE billing_client_contacts.opted_in_at END,
       opt_in_source = CASE WHEN billing_client_contacts.phone_e164 IS DISTINCT FROM EXCLUDED.phone_e164 THEN NULL ELSE billing_client_contacts.opt_in_source END`,
    [clientId, e164, name || null, language || null, timezone || null]
  )
  if (phoneChanged) await cancelPendingForClient(db, clientId, 'number_changed', actorId)
  await audit(db, { actorId, action: 'contact.saved', entityType: 'client', entityId: clientId, details: { phoneChanged: Boolean(phoneChanged) } })
  return { phone: e164 }
}

export async function recordOptIn(db, clientId, { source }, { actorId }) {
  if (!source || String(source).trim().length < 3) throw new ReminderError('Say how the client agreed (for example: signed intake form, verbal at consultation)')
  const { rowCount } = await db.query(
    `UPDATE billing_client_contacts SET opted_in_at = NOW(), opt_in_source = $2, opt_in_recorded_by = $3,
       opted_out_at = NULL, opt_out_source = NULL, updated_at = NOW()
      WHERE client_id = $1 AND phone_e164 IS NOT NULL`,
    [clientId, String(source).trim().slice(0, 200), actorId]
  )
  if (!rowCount) throw new ReminderError('Save a WhatsApp number first', 409, 'no_phone')
  await audit(db, { actorId, action: 'contact.opted_in', entityType: 'client', entityId: clientId })
}

export async function recordOptOut(db, clientId, { source = 'staff' } = {}, { actorId }) {
  await db.query(
    `UPDATE billing_client_contacts SET opted_out_at = NOW(), opt_out_source = $2, updated_at = NOW() WHERE client_id = $1`,
    [clientId, source]
  )
  const n = await cancelPendingForClient(db, clientId, 'opted_out', actorId)
  await audit(db, { actorId, action: 'contact.opted_out', entityType: 'client', entityId: clientId, details: { cancelled: n } })
}

async function cancelPendingForClient(db, clientId, reason, actorId) {
  const { rowCount } = await db.query(
    `UPDATE billing_reminders SET state = 'cancelled', cancel_reason = $2, cancelled_by = $3, cancelled_at = NOW(), updated_at = NOW()
      WHERE client_id = $1 AND state = ANY($4) AND (action = 'whatsapp' OR $2::varchar NOT IN ('opted_out', 'number_changed'))`,
    [clientId, reason, actorId ?? null, CANCELLABLE]
  )
  return rowCount
}

// --- evaluation --------------------------------------------------------------------

async function loadWorld(db, { today, settings, consent }) {
  const invoices = (await db.query(
    `SELECT i.*, c.eimmigration_client_id FROM billing_invoices i JOIN billing_clients c ON c.id = i.client_id
      WHERE i.status IN ('unpaid', 'partial', 'overdue', 'paid', 'void', 'needs_review')`
  )).rows.map((r) => ({
    ...fromInvoiceRow(r),
    id: Number(r.id),
    clientId: Number(r.client_id),
    notInLatestReport: r.not_in_latest_report,
  }))
  const contacts = new Map((await db.query(
    'SELECT k.*, c.display_name FROM billing_client_contacts k JOIN billing_clients c ON c.id = k.client_id'
  )).rows.map((c) => [Number(c.client_id), {
    phone: c.phone_e164, language: c.language, optedInAt: c.opted_in_at, optInSource: c.opt_in_source, optedOutAt: c.opted_out_at, timezone: c.timezone,
    // Staff can set a preferred first name; otherwise the first word of the
    // name in eImmigration ("María" from "María García Pérez").
    firstName: c.first_name || String(c.display_name || '').trim().split(/\s+/)[0] || null,
  }]))
  return { invoices, contacts, today, staleAfterDays: settings.staleAfterDays, firmConsent: firmConsentOf(consent) }
}

/**
 * Cancel pending reminders whose obligation no longer qualifies (paid, due
 * date moved, voided, needs review, opted out, stale). Run after
 * every import, link change and contact change, and before every send.
 */
export async function cancelIneligible(db, { now = new Date(), actorId = null } = {}) {
  const settings = await getReminderSettings(db)
  const consent = await getConsentPolicy(db)
  const today = todayInFirmTz(now)
  const world = await loadWorld(db, { today, settings, consent })
  const byInvoice = new Map(world.invoices.map((i) => [i.id, i]))
  const pending = (await db.query('SELECT * FROM billing_reminders WHERE state = ANY($1)', [CANCELLABLE])).rows
  const rules = new Map((await loadRules(db)).map((r) => [r.key, r]))
  const triggers = new Map([...rules.values()].map((r) => [r.key, r.trigger]))
  let cancelled = 0
  for (const r of pending) {
    const inv = byInvoice.get(Number(r.invoice_id))
    // "Due on Oct 30" must not go out on Oct 31.
    const expired = triggers.get(r.rule_key) === 'before_due' && r.due_date && r.due_date < today
    let reason = expired ? 'expired' : inv
      ? cancellationReason(
        { obligationKey: r.obligation_key, ruleKey: r.rule_key, state: r.state, dueDate: r.due_date, templateKey: r.template_key },
        inv, world.contacts.get(Number(r.client_id)) || null,
        { today, staleAfterDays: settings.staleAfterDays, firmConsent: world.firmConsent, rule: rules.get(r.rule_key) },
      )
      : 'void'
    // A staff follow-up is a phone call, not a WhatsApp message: missing
    // consent is no reason to drop it.
    if (r.action === 'staff_followup' && reason === 'opted_out') reason = null
    if (!reason) continue
    const res = await db.query(
      `UPDATE billing_reminders SET state = 'cancelled', cancel_reason = $2, cancelled_at = NOW(), updated_at = NOW()
        WHERE id = $1 AND state = ANY($3)`,
      [r.id, reason, CANCELLABLE]
    )
    cancelled += res.rowCount
  }
  if (cancelled) await audit(db, { actorId, action: 'reminders.auto_cancelled', entityType: 'reminders', details: { cancelled } })
  return { cancelled }
}

/** Create drafts for everything eligible today. Never sends anything. */
export async function evaluate(db, { now = new Date(), actorId = null } = {}) {
  await ensureDefaults(db)
  const settings = await getReminderSettings(db)
  const today = todayInFirmTz(now)
  await cancelIneligible(db, { now, actorId })
  const world = await loadWorld(db, { today, settings, consent: await getConsentPolicy(db) })
  const rules = await loadRules(db)
  const templates = new Map((await loadTemplates(db)).map((t) => [t.key, t]))
  const existing = (await db.query('SELECT obligation_key, rule_key, state FROM billing_reminders')).rows
    .map((r) => ({ obligationKey: r.obligation_key, ruleKey: r.rule_key, state: r.state }))

  const { candidates, suppressed } = evaluateReminders({ ...world, rules, existing })
  let created = 0
  for (const c of candidates) {
    let preview = null
    let params = c.params
    let language = c.language
    let toPhone = null
    if (c.action === 'whatsapp') {
      const t = templates.get(c.templateKey)
      if (!t) continue
      let r
      try {
        r = renderDraft(t, { language: c.language, params: c.params, dueDate: c.dueDate, both: settings.bothLanguages })
      } catch {
        continue // a missing value (e.g. no name at all): no draft rather than a broken message
      }
      ;({ preview, language, params } = r)
      toPhone = world.contacts.get(c.clientId)?.phone ?? null
    }
    const res = await db.query(
      `INSERT INTO billing_reminders (obligation_key, rule_key, invoice_id, client_id, action, state, template_key, language,
          to_phone, params, preview, due_date, balance_cents, consent_basis)
       VALUES ($1, $2, $3, $4, $5, 'draft', $6, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (obligation_key, rule_key) DO NOTHING`,
      [c.obligationKey, c.ruleKey, c.invoiceId, c.clientId, c.action, c.templateKey, language, toPhone,
        JSON.stringify(params), preview, c.dueDate, c.balanceCents, c.consentBasis]
    )
    created += res.rowCount
  }
  await audit(db, { actorId, action: 'reminders.evaluated', entityType: 'reminders', details: { created, suppressed: suppressed.length } })
  return { created, suppressed }
}

/**
 * A draft's message, or with both languages on its two messages: Spanish
 * first, then English, each with the due date written in its own language.
 * params.messages lists them in sending order; the top-level fields stay the
 * first message's, as on a one-language draft. If the template has no English
 * version there is nothing to add, and the draft is the one message.
 */
export function renderDraft(template, { language, params, dueDate, both }) {
  const { bodyParams: _b, metaName: _m, languageCode: _l, messages: _s, ...raw } = params || {}
  const render = (lang) => renderMessage(template, lang, dueDate ? { ...raw, dueDate: formatDueDate(dueDate, lang) } : raw)
  if (both) {
    const parts = ['es', 'en'].map((lang) => ({ lang, r: render(lang) }))
    if (!parts.some((x) => x.r.fallback)) {
      const messages = parts.map(({ lang, r }) => ({ language: lang, metaName: r.metaName, languageCode: r.languageCode, bodyParams: r.bodyParams, preview: r.preview }))
      const [first] = messages
      return {
        language: 'es',
        preview: messages.map((m) => m.preview).join('\n\n'),
        params: { ...raw, dueDate: dueDate ? formatDueDate(dueDate, 'es') : raw.dueDate, bodyParams: first.bodyParams, metaName: first.metaName, languageCode: first.languageCode, messages },
      }
    }
  }
  const r = render(language)
  return {
    language: r.fallback ? 'es' : language,
    preview: r.preview,
    params: { ...raw, dueDate: dueDate ? formatDueDate(dueDate, language) : raw.dueDate, bodyParams: r.bodyParams, metaName: r.metaName, languageCode: r.languageCode },
  }
}

/** Re-render every unapproved draft after the language choice changed. */
async function redraft(db) {
  const { bothLanguages } = await getReminderSettings(db)
  const templates = new Map((await loadTemplates(db)).map((t) => [t.key, t]))
  const drafts = (await db.query(
    `SELECT r.id, r.template_key, r.params, r.due_date, k.language AS contact_language
       FROM billing_reminders r LEFT JOIN billing_client_contacts k ON k.client_id = r.client_id
      WHERE r.state = 'draft' AND r.action = 'whatsapp'`
  )).rows
  let n = 0
  for (const d of drafts) {
    const t = templates.get(d.template_key)
    if (!t) continue
    const language = ['es', 'en'].includes(d.contact_language) ? d.contact_language : 'es'
    let r
    try {
      r = renderDraft(t, { language, params: d.params, dueDate: d.due_date, both: bothLanguages })
    } catch {
      continue // left as it was; it can still be cancelled
    }
    n += (await db.query(
      "UPDATE billing_reminders SET language = $2, params = $3, preview = $4, updated_at = NOW() WHERE id = $1 AND state = 'draft'",
      [d.id, r.language, JSON.stringify(r.params), r.preview]
    )).rowCount
  }
  return n
}

// --- staff actions ----------------------------------------------------------------

export async function approveReminders(db, ids, { actorId, now = new Date() }) {
  if (!Array.isArray(ids) || !ids.length) throw new ReminderError('Choose at least one reminder')
  // Re-check first: an import since the draft was made may have settled it.
  await cancelIneligible(db, { now, actorId })
  const { rows } = await db.query(
    `UPDATE billing_reminders SET state = 'approved', approved_by = $2, approved_at = NOW(), updated_at = NOW()
      WHERE id = ANY($1::bigint[]) AND state = 'draft' AND action = 'whatsapp' RETURNING id`,
    [ids, actorId]
  )
  // Staff follow-ups are tasks: "approving" one means it was handled.
  const tasks = await db.query(
    `UPDATE billing_reminders SET state = 'cancelled', cancel_reason = 'staff', cancelled_by = $2, cancelled_at = NOW(), updated_at = NOW()
      WHERE id = ANY($1::bigint[]) AND state = 'draft' AND action = 'staff_followup'`,
    [ids, actorId]
  )
  await audit(db, { actorId, action: 'reminders.approved', entityType: 'reminders', details: { approved: rows.length, tasksDone: tasks.rowCount } })
  return { approved: rows.map((r) => Number(r.id)), tasksDone: tasks.rowCount, notApproved: ids.length - rows.length - tasks.rowCount }
}

export async function cancelReminder(db, id, { actorId }) {
  const { rowCount } = await db.query(
    `UPDATE billing_reminders SET state = 'cancelled', cancel_reason = 'staff', cancelled_by = $2, cancelled_at = NOW(), updated_at = NOW()
      WHERE id = $1 AND state = ANY($3)`,
    [id, actorId, [...CANCELLABLE, 'unknown']]
  )
  if (!rowCount) throw new ReminderError('Only a reminder that has not been sent can be cancelled (one being sent right now cannot)', 409, 'bad_state')
  await audit(db, { actorId, action: 'reminders.cancelled', entityType: 'reminder', entityId: id })
}

// Cancelled reminders that never reached anyone: never marked sent, and no
// send attempt other than a definite failure. One that may have arrived
// ('unknown', or anything Meta accepted) is never cleared.
const CLEARABLE_SQL = `r.state = 'cancelled' AND r.sent_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM billing_messages m WHERE m.reminder_id = r.id AND m.status <> 'failed')`

/** How many cancelled reminders "Start over" would clear. */
export async function countClearable(db) {
  return Number((await db.query(`SELECT COUNT(*)::int AS n FROM billing_reminders r WHERE ${CLEARABLE_SQL}`)).rows[0].n)
}

/**
 * Start over: delete cancelled reminders that were never sent, so the same
 * payment and stage can be drafted again, then check for due reminders.
 * A cancelled reminder otherwise blocks its payment and stage for good.
 * Failed attempts stay in billing_messages (their reminder link is cleared),
 * and the activity log keeps what was cleared.
 */
export async function clearCancelled(db, { now = new Date(), actorId = null } = {}) {
  const cleared = (await db.query(
    `DELETE FROM billing_reminders r WHERE ${CLEARABLE_SQL}
     RETURNING r.id, r.obligation_key, r.rule_key, r.cancel_reason`
  )).rows
  if (cleared.length) {
    await audit(db, {
      actorId, action: 'reminders.cleared_cancelled', entityType: 'reminders',
      details: { cleared: cleared.length, reminders: cleared.map((r) => ({ id: Number(r.id), obligation: r.obligation_key, rule: r.rule_key, reason: r.cancel_reason })) },
    })
  }
  const ev = await evaluate(db, { now, actorId })
  return { cleared: cleared.length, created: ev.created, suppressed: ev.suppressed }
}

/** Retry only a definite failure (never 'unknown'), and only a few times. */
/**
 * Put a failed reminder back to approved. A failure the portal judged that
 * retrying cannot fix (a template Meta does not have, a wrong number) can
 * still be retried with `afterFix`: someone fixed the cause outside the
 * portal (the template approved, the sending number changed), which the
 * portal has no way to see. The route allows that only to people who change
 * the reminder setup.
 */
export async function retryReminder(db, id, { actorId, afterFix = false }) {
  const r = (await db.query('SELECT state, attempts, last_error_retryable FROM billing_reminders WHERE id = $1', [id])).rows[0]
  if (!r) throw new ReminderError('Reminder not found', 404, 'not_found')
  if (r.state !== 'failed') throw new ReminderError('Only a failed reminder can be retried. A reminder whose delivery is unknown must be checked in WhatsApp first.', 409, 'bad_state')
  if (!r.last_error_retryable && afterFix !== true) throw new ReminderError('This failure will not go away by retrying (wrong number, template, or a rejected message). Fix the cause first.', 409, 'not_retryable')
  if (r.attempts >= MAX_ATTEMPTS) throw new ReminderError(`Already tried ${r.attempts} times`, 409, 'too_many_attempts')
  const { rowCount } = await db.query("UPDATE billing_reminders SET state = 'approved', approved_by = $2, approved_at = NOW(), updated_at = NOW() WHERE id = $1 AND state = 'failed'", [id, actorId])
  if (!rowCount) throw new ReminderError('This reminder changed while you were looking at it. Reload and try again.', 409, 'bad_state')
  await audit(db, { actorId, action: 'reminders.retried', entityType: 'reminder', entityId: id, details: r.last_error_retryable ? {} : { afterFix: true } })
}

/** Staff confirm an 'unknown' send arrived (seen in the WhatsApp app). */
export async function resolveUnknown(db, id, { delivered, actorId }) {
  const state = delivered ? 'sent' : 'failed'
  const { rowCount } = await db.query(
    `UPDATE billing_reminders SET state = $2, last_error_retryable = CASE WHEN $2::varchar = 'failed' THEN TRUE ELSE last_error_retryable END,
       last_error = CASE WHEN $2::varchar = 'failed' THEN 'Confirmed not delivered by staff' ELSE last_error END, updated_at = NOW()
      WHERE id = $1 AND state = 'unknown'`,
    [id, state]
  )
  if (!rowCount) throw new ReminderError('This reminder is not awaiting confirmation', 409, 'bad_state')
  await audit(db, { actorId, action: 'reminders.unknown_resolved', entityType: 'reminder', entityId: id, details: { delivered: Boolean(delivered) } })
}

// --- dispatch ------------------------------------------------------------------------

/**
 * Send approved reminders. Safe to call often and from several instances.
 * Returns what happened; never throws for one bad reminder.
 */
export async function dispatch(db, provider, { now = new Date(), env = process.env, log } = {}) {
  // One switch for every sender. A simulated "send" still consumes the one
  // reminder allowed per payment and stage, so simulation must be as
  // deliberate as the real thing (it is how a demo is run on purpose).
  if (!whatsappSendingEnabled(env)) return { skipped: 'sending_disabled' }
  const settings = await getReminderSettings(db)
  const firmConsent = firmConsentOf(await getConsentPolicy(db))
  await markStalePendingUnknown(db)
  await cancelIneligible(db, { now })

  const today = todayInFirmTz(now)
  const rules = new Map((await loadRules(db)).map((r) => [r.key, r]))
  const triggers = new Map([...rules.values()].map((r) => [r.key, r.trigger]))
  const templateRows = (await db.query('SELECT key, meta_approved, languages FROM billing_message_templates')).rows
  const approvedTemplates = new Set(templateRows.filter((t) => t.meta_approved).map((t) => t.key))
  // The language code is the template's, not part of the approved wording, so
  // a correction to it reaches drafts made before it.
  const codeOf = (key, lang) => templateRows.find((t) => t.key === key)?.languages?.[lang]?.code

  // Meta delivers only templates it approved. A reminder whose template is
  // not ticked yet is left where it is, not picked up and put back: picked
  // up, it would hold one of this send's places, and enough of them waiting
  // (a whole month of autopay reminders) left room for two real sends a click.
  const waitingOnMeta = provider.mode === 'meta'
  const claimed = (await db.query(
    `UPDATE billing_reminders SET state = 'queued', queued_at = NOW(), updated_at = NOW()
      WHERE id IN (SELECT id FROM billing_reminders WHERE state = 'approved' AND action = 'whatsapp'
                     AND (NOT $2 OR template_key = ANY($3::text[]))
                   ORDER BY approved_at LIMIT $1 FOR UPDATE SKIP LOCKED)
      RETURNING *`,
    [DISPATCH_BATCH, waitingOnMeta, [...approvedTemplates]]
  )).rows
  // RETURNING has no order: send oldest approval first, as promised.
  claimed.sort((x, y) => new Date(x.approved_at) - new Date(y.approved_at) || Number(x.id) - Number(y.id))

  const result = { sent: 0, failed: 0, unknown: 0, cancelled: 0, waiting: 0, templateNotApproved: 0, nextOpenAt: null }
  if (waitingOnMeta) {
    result.templateNotApproved = Number((await db.query(
      `SELECT count(*) AS n FROM billing_reminders
        WHERE state = 'approved' AND action = 'whatsapp' AND NOT (template_key = ANY($1::text[]))`,
      [[...approvedTemplates]]
    )).rows[0].n)
  }
  const release = (id) => db.query("UPDATE billing_reminders SET state = 'approved', updated_at = NOW() WHERE id = $1 AND state = 'queued'", [id])
  const guarded = (sql, params) => db.query(sql, params) // every reminder UPDATE below carries AND state = 'queued'

  for (const r of claimed) {
    // Last look, with fresh data, right before this one message.
    const inv = (await db.query(
      `SELECT i.*, c.eimmigration_client_id FROM billing_invoices i LEFT JOIN billing_clients c ON c.id = i.client_id WHERE i.id = $1`,
      [r.invoice_id]
    )).rows[0]
    const k = (await db.query('SELECT * FROM billing_client_contacts WHERE client_id = $1', [r.client_id])).rows[0]
    const contact = k ? { phone: k.phone_e164, optedInAt: k.opted_in_at, optedOutAt: k.opted_out_at } : null

    const window = sendingWindow(now.toISOString(), { ...settings, timeZone: k?.timezone && validTimeZone(k.timezone) ? k.timezone : settings.timeZone })
    if (!window.open) {
      await release(r.id)
      result.waiting++
      if (!result.nextOpenAt || window.nextOpenAt < result.nextOpenAt) result.nextOpenAt = window.nextOpenAt
      continue
    }

    let reason = null
    if (triggers.get(r.rule_key) === 'before_due' && r.due_date && r.due_date < today) reason = 'expired'
    else if (!inv) reason = 'void'
    else {
      reason = cancellationReason(
        { obligationKey: r.obligation_key, ruleKey: r.rule_key, state: 'approved', dueDate: r.due_date, templateKey: r.template_key },
        { ...fromInvoiceRow(inv), id: Number(inv.id), notInLatestReport: inv.not_in_latest_report },
        contact, { today, staleAfterDays: settings.staleAfterDays, firmConsent, rule: rules.get(r.rule_key) },
      )
    }
    if (!reason && (!k?.phone_e164 || k.phone_e164 !== r.to_phone)) reason = 'number_changed'
    if (reason) {
      const c = await guarded("UPDATE billing_reminders SET state = 'cancelled', cancel_reason = $2, cancelled_at = NOW(), updated_at = NOW() WHERE id = $1 AND state = 'queued'", [r.id, reason])
      result.cancelled += c.rowCount
      continue
    }
    if (provider.mode === 'meta' && !approvedTemplates.has(r.template_key)) {
      // Meta only delivers templates it approved; the portal must say so first.
      await release(r.id)
      continue
    }

    // One message, or with both languages Spanish then English. Each language
    // has its own idempotency key; a retry sends only the ones not already
    // delivered, and a failure stops the rest so English never arrives alone.
    const p = r.params || {}
    const parts = (Array.isArray(p.messages) && p.messages.length ? p.messages : [{ language: r.language, metaName: p.metaName, languageCode: p.languageCode, bodyParams: p.bodyParams }])
      .map((m, i) => ({ ...m, suffix: i === 0 ? '' : `-${m.language}`, languageCode: codeOf(r.template_key, m.language) || m.languageCode }))
    const done = parts.length > 1
      ? new Set((await db.query("SELECT idempotency_key FROM billing_messages WHERE reminder_id = $1 AND status IN ('sent', 'delivered', 'read')", [r.id])).rows
        .map((m) => m.idempotency_key.match(/-[a-z]{2}$/)?.[0] ?? ''))
      : new Set()

    const attempt = r.attempts + 1
    let outcome = 'sent'
    let error = null
    let counted = false
    const receipts = []
    for (const part of parts) {
      if (done.has(part.suffix)) continue
      const idempotencyKey = `reminder-${r.id}-attempt-${attempt}${part.suffix}`
      const msg = (await db.query(
        `INSERT INTO billing_messages (reminder_id, provider_mode, simulated, to_phone, template_name, language_code, body_params, idempotency_key, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending') ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
        [r.id, provider.mode, provider.mode === 'mock', r.to_phone, part.metaName, part.languageCode, JSON.stringify(part.bodyParams || []), idempotencyKey]
      )).rows[0]
      if (!msg) { outcome = 'taken'; break } // this attempt was already started by someone
      if (!counted) {
        await guarded('UPDATE billing_reminders SET attempts = $2, simulated = $3 WHERE id = $1 AND state = \'queued\'', [r.id, attempt, provider.mode === 'mock'])
        counted = true
      }

      let res
      try {
        res = await provider.sendTemplate({
          to: r.to_phone, templateName: part.metaName, languageCode: part.languageCode, bodyParams: part.bodyParams || [], idempotencyKey,
        })
      } catch (err) {
        res = { ok: false, outcome: 'unknown', error: { code: err.code || 'exception', message: 'Send threw', retryable: false } }
      }
      try {
        if (res.ok) {
          await db.query("UPDATE billing_messages SET status = 'sent', provider_message_id = $2, updated_at = NOW() WHERE id = $1", [msg.id, res.providerMessageId])
          receipts.push(res.providerMessageId)
          continue
        }
        if (res.outcome === 'failed') {
          await db.query("UPDATE billing_messages SET status = 'failed', error_code = $2, error_message = $3, updated_at = NOW() WHERE id = $1", [msg.id, String(res.error?.code ?? ''), String(res.error?.message ?? '').slice(0, 300)])
          outcome = 'failed'
          error = res.error
        } else {
          await db.query("UPDATE billing_messages SET status = 'unknown', error_code = $2, updated_at = NOW() WHERE id = $1", [msg.id, String(res.error?.code ?? 'unknown')])
          outcome = 'unknown'
        }
      } catch (err) {
        // Recording failed after the provider answered. The message row stays
        // 'pending' and is turned into 'unknown' by the next run; the batch goes on.
        log?.error?.({ err: err.message, reminderId: Number(r.id) }, 'Could not record a send result')
        outcome = 'unrecorded'
      }
      break
    }

    // A delivery receipt can arrive between the two messages and move the
    // reminder on, so the result is written over any sent state too.
    const live = "AND state IN ('queued', 'sent', 'delivered', 'read')"
    try {
      if (outcome === 'sent') {
        await db.query(`UPDATE billing_reminders SET state = CASE WHEN state = 'queued' THEN 'sent' ELSE state END, sent_at = COALESCE(sent_at, NOW()), last_error = NULL, updated_at = NOW() WHERE id = $1 ${live}`, [r.id])
        result.sent++
        for (const id of receipts) await applyEarlyReceipts(db, id)
      } else if (outcome === 'failed') {
        await db.query(
          `UPDATE billing_reminders SET state = 'failed', last_error = $2, last_error_retryable = $3, updated_at = NOW() WHERE id = $1 ${live}`,
          [r.id, `${error?.code ?? 'failed'}: ${String(error?.message ?? '').slice(0, 200)}`, Boolean(error?.retryable)]
        )
        result.failed++
      } else if (outcome === 'unknown') {
        await db.query(`UPDATE billing_reminders SET state = 'unknown', last_error = 'Delivery could not be confirmed. Check WhatsApp before resending.', updated_at = NOW() WHERE id = $1 ${live}`, [r.id])
        result.unknown++
      } else if (outcome === 'taken') {
        await guarded("UPDATE billing_reminders SET state = 'unknown', updated_at = NOW() WHERE id = $1 AND state = 'queued'", [r.id])
        result.unknown++
      } else {
        result.unknown++
      }
    } catch (err) {
      log?.error?.({ err: err.message, reminderId: Number(r.id) }, 'Could not record a send result')
      result.unknown++
    }
  }
  if (claimed.length) {
    log?.info?.({ ...result, mode: provider.mode }, 'Reminder dispatch')
    await audit(db, { action: 'reminders.dispatched', entityType: 'reminders', details: { sent: result.sent, failed: result.failed, unknown: result.unknown, cancelled: result.cancelled, waiting: result.waiting, mode: provider.mode } })
  }
  const nothingElse = !result.sent && !result.failed && !result.unknown && !result.cancelled && !result.templateNotApproved
  if (result.waiting && nothingElse) return { ...result, skipped: 'outside_hours' }
  return result
}

/** A message stuck in 'pending' means the process died mid-send. */
async function markStalePendingUnknown(db) {
  const stale = (await db.query(
    `UPDATE billing_messages SET status = 'unknown', error_code = 'interrupted', updated_at = NOW()
      WHERE status = 'pending' AND created_at < NOW() - ($1 || ' minutes')::interval RETURNING reminder_id`,
    [String(PENDING_SEND_TIMEOUT_MINUTES)]
  )).rows
  for (const s of stale) {
    await db.query("UPDATE billing_reminders SET state = 'unknown', updated_at = NOW() WHERE id = $1 AND state = 'queued'", [s.reminder_id])
  }
  // Claimed but died before writing the message row: nothing was sent, so it
  // is safe to put back in the approved queue.
  await db.query(
    `UPDATE billing_reminders r SET state = 'approved', updated_at = NOW()
      WHERE r.state = 'queued' AND r.queued_at < NOW() - ($1 || ' minutes')::interval
        AND NOT EXISTS (SELECT 1 FROM billing_messages m
                         WHERE m.idempotency_key = 'reminder-' || r.id || '-attempt-' || (r.attempts + 1)
                            OR m.idempotency_key = 'reminder-' || r.id || '-attempt-' || r.attempts AND r.attempts > 0 AND m.created_at > r.queued_at)`,
    [String(PENDING_SEND_TIMEOUT_MINUTES)]
  )
}

export { relevantDueDate }
export default {
  ensureDefaults, evaluate, cancelIneligible, approveReminders, cancelReminder, retryReminder, resolveUnknown, dispatch,
  upsertContact, recordOptIn, recordOptOut, saveRule, saveTemplate, getReminderSettings, saveReminderSettings,
}
