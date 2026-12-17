// Shared contract for payment reminders over WhatsApp (Milestone D,
// docs/billing-automation-plan.md section 8). The engine (reminders.js),
// the messaging providers (providers/whatsapp/*), the service layer and the
// portal all agree on these shapes.
//
// The separate states the firm asked for:
//   1. eligible   — the engine decides an obligation qualifies (not stored;
//                   an evaluation result)
//   2. draft      — stored with the rendered message, awaiting staff
//   3. approved   — a staff member approved it; waits for the sending window
//   4. queued     — claimed by the dispatcher for one send attempt
//   5. sent       — the provider accepted it and returned a message id
//   6. delivered / read — receipts from the webhook (or the mock)
// Side exits: failed (definitely not sent), unknown (the request may have
// reached the provider; never retried automatically), cancelled (by staff or
// because the obligation changed or was settled).

export const REMINDER_STATES = ['draft', 'approved', 'queued', 'sent', 'delivered', 'read', 'failed', 'unknown', 'cancelled']

/** States in which a reminder still counts as pending work (cancellable). */
export const PENDING_STATES = ['draft', 'approved', 'queued']

/** Allowed transitions. Anything else is a bug and must throw. */
export const TRANSITIONS = {
  draft: ['approved', 'cancelled'],
  approved: ['queued', 'cancelled'],
  queued: ['sent', 'failed', 'unknown', 'approved'], // 'approved' = released untouched (window closed, lock lost)
  sent: ['delivered', 'read', 'failed'],
  delivered: ['read'],
  read: [],
  failed: ['approved'], // staff retry, only when the failure was definite
  unknown: ['sent', 'delivered', 'read', 'failed', 'cancelled'], // a late receipt can resolve it
  cancelled: [],
}

/**
 * A reminder rule. Configurable in the portal; these are only examples.
 * @typedef {Object} ReminderRule
 * @property {string} key            stable id, e.g. 'due_in_3'
 * @property {string} label          for staff
 * @property {'before_due'|'after_due'|'status'} trigger
 * @property {number} days           0..60; before_due 1 = due tomorrow; unused by 'status'
 * @property {'completed'|'paid'|'partial'|'outstanding'|null} planStatus  a 'status' rule's
 *           client status in the latest monthly payment-plan report (reminders.js planStatus)
 * @property {'whatsapp'|'staff_followup'} action  staff_followup creates no message, only a task
 * @property {string|null} templateKey
 * @property {boolean} enabled
 * @property {'same'|'template'|'skip'} autopayAction  what a client on autopay gets:
 *           the same message, autopayTemplateKey instead, or no message
 * @property {string|null} autopayTemplateKey
 */
// Before the due date, a client on autopay gets the firm's autopay reminder
// (no payment link: the charge is automatic). After it, everyone outstanding
// gets "payment not received", as in the firm's own instructions.
const AUTOPAY_REMINDER = { autopayAction: 'template', autopayTemplateKey: 'payment_autopay_reminder' }
const AUTOPAY_SAME = { autopayAction: 'same', autopayTemplateKey: null }
export const AUTOPAY_ACTIONS = ['same', 'template', 'skip']
export const PLAN_STATUSES = ['completed', 'paid', 'partial', 'outstanding']
// Status rules: one draft per client as soon as a monthly payment-plan report
// shows where they stand, with the firm's messages 6, 3, 4 and 5 (plan
// completed, payment received, partial payment, payment not received).
const STATUS_RULE = { trigger: 'status', days: 0, action: 'whatsapp', enabled: false, ...AUTOPAY_SAME }
export const DEFAULT_RULES = [
  { key: 'due_in_3', label: 'Payment due in 3 days', trigger: 'before_due', days: 3, action: 'whatsapp', templateKey: 'payment_due_soon', enabled: false, ...AUTOPAY_REMINDER },
  { key: 'due_tomorrow', label: 'Payment due tomorrow', trigger: 'before_due', days: 1, action: 'whatsapp', templateKey: 'payment_due_soon', enabled: false, ...AUTOPAY_REMINDER },
  { key: 'overdue_3', label: 'Overdue by 3 days', trigger: 'after_due', days: 3, action: 'whatsapp', templateKey: 'payment_overdue', enabled: false, ...AUTOPAY_SAME },
  { key: 'overdue_7', label: 'Overdue by 7 days', trigger: 'after_due', days: 7, action: 'whatsapp', templateKey: 'payment_overdue', enabled: false, ...AUTOPAY_SAME },
  { key: 'followup_14', label: 'Staff follow-up: overdue 14 days', trigger: 'after_due', days: 14, action: 'staff_followup', templateKey: null, enabled: false, ...AUTOPAY_SAME },
  { key: 'status_completed', label: 'Payment plan completed', planStatus: 'completed', templateKey: 'payment_plan_completed', ...STATUS_RULE },
  { key: 'status_paid', label: 'Monthly payment received', planStatus: 'paid', templateKey: 'payment_received', ...STATUS_RULE },
  { key: 'status_partial', label: 'Monthly payment partly paid', planStatus: 'partial', templateKey: 'payment_partial', ...STATUS_RULE },
  { key: 'status_outstanding', label: 'Monthly payment not received', planStatus: 'outstanding', templateKey: 'payment_overdue', ...STATUS_RULE },
]

/**
 * A message template. Must match a template APPROVED IN META'S WHATSAPP
 * MANAGER (name, language code, category 'utility', parameter order) before
 * anything is sent for real. The bodies below are editable examples only.
 * Never include case details, immigration status or anything confidential.
 * @typedef {Object} MessageTemplate
 * @property {string} key
 * @property {string} metaName         the name approved in WhatsApp Manager
 * @property {'utility'} category
 * @property {string[]} params         ordered: values for {{1}}, {{2}}, …
 * @property {Object<string, {code: string, body: string}>} languages  'es' | 'en'
 */
// The firm's own wording (its "Payment Plan WhatsApp Messages", messages 1,
// 2 and 5), one language per message. The fixed "15" became {{1}}, the real
// due date, so one template serves every due day. Messages 3, 4 and 6
// (received, partial, completed) carry nothing that changes per client, so
// they have no blanks and are copied as written.
const paragraphs = (...p) => p.join('\n\n')
// Message 2 as the firm revised it on 2026-12-17: the charge date holds
// "unless otherwise stated in your retainer".
const AUTOPAY_ES = '¡Esperamos que se encuentre bien! Queremos recordarle que usted está inscrito en nuestro sistema de pagos automáticos (autopay) y su pago mensual se procesará automáticamente el {{1}}, a menos que se indique lo contrario en su contrato de representación (retainer). No se requiere ninguna acción de su parte — este es únicamente un recordatorio de cortesía.'
const AUTOPAY_EN = 'We hope you are doing well! We would like to remind you that you are enrolled in our automatic payment system (autopay), and your monthly payment will be processed automatically on {{1}}, unless otherwise stated in your retainer. No action is required from you — this is simply a courtesy reminder.'
// Wording the firm has since replaced, word for word as it shipped. A stored
// template still holding one of these is upgraded on deploy even if staff
// saved it or ticked it approved: it is the firm's own superseded text, not
// an edit of theirs, and they resubmit the new text to Meta themselves.
// Anything else they wrote is left alone.
const AUTOPAY_ES_2026_12_14 = '¡Esperamos que se encuentre bien! Queremos recordarle que usted está inscrito en nuestro sistema de pagos automáticos (autopay) y su pago mensual se procesará automáticamente el {{1}}. No se requiere ninguna acción de su parte — este es únicamente un recordatorio de cortesía.'
const AUTOPAY_EN_2026_12_14 = 'We hope you are doing well! We would like to remind you that you are enrolled in our automatic payment system (autopay), and your monthly payment will be processed automatically on {{1}}. No action is required from you — this is simply a courtesy reminder.'
const RECEIVED_ES = 'Recibimos su pago. ¡Gracias por la oportunidad de asistirle en su caso de inmigración! Hemos enviado una confirmación automática de pago a su correo electrónico desde office@camulaw.com. Si no la recibió, por favor háganoslo saber.'
const RECEIVED_EN = 'We have received your payment. Thank you for the opportunity to assist you with your immigration case! We have sent an automatic payment confirmation to your email address from office@camulaw.com. If you did not receive it, please let us know.'
const CONTACT_ES = 'Si tiene alguna pregunta sobre su balance o plan de pago, por favor contacte a nuestra oficina al 504-910-6508 durante horario laboral, de lunes a viernes, de 9:30 a.m. a 4:30 p.m.'
const CONTACT_EN = 'If you have any questions regarding your balance or payment plan, please contact our office at 504-910-6508 during business hours, Monday through Friday, from 9:30 a.m. to 4:30 p.m.'

export const DEFAULT_TEMPLATES = [
  {
    key: 'payment_due_soon',
    metaName: 'payment_due_soon',
    category: 'utility',
    params: ['dueDate'],
    languages: {
      es: {
        code: 'es',
        body: paragraphs(
          'Este es un mensaje automático de Campos Munos Law, LLC.',
          'Buenos días,',
          'Este es un recordatorio de que su próximo pago vence el {{1}}.',
          'Le enviamos un enlace de pago por correo electrónico y por mensaje de texto (SMS). Puede utilizar ese enlace para hacer su pago.',
          CONTACT_ES,
          'Gracias por su confianza,\nEquipo CML',
        ),
      },
      en: {
        code: 'en',
        body: paragraphs(
          'This is an automated message from Campos Munos Law, LLC.',
          'Good day,',
          'This is a reminder that your next payment is due on {{1}}.',
          'We have sent you a payment link by email and text message (SMS). You may use that link to make your payment.',
          CONTACT_EN,
          'Thank you for your trust,\nCML Team',
        ),
      },
    },
  },
  {
    key: 'payment_overdue',
    metaName: 'payment_overdue',
    category: 'utility',
    params: ['dueDate'],
    languages: {
      es: {
        code: 'es',
        body: paragraphs(
          'Este es un mensaje automático de Campos Munos Law, LLC.',
          'Buenos días,',
          'Su pago venció el {{1}} y aún no lo hemos recibido. Hemos enviado su enlace de pago a su correo electrónico. Le pedimos amablemente que complete su pago lo antes posible.',
          CONTACT_ES,
          'Gracias por su confianza,\nEquipo CML',
        ),
      },
      en: {
        code: 'en',
        body: paragraphs(
          'This is an automated message from Campos Munos Law, LLC.',
          'Good day,',
          'Your payment was due on {{1}}, and we have not yet received it. We have sent your payment link to your email address. We kindly ask that you complete your payment as soon as possible.',
          CONTACT_EN,
          'Thank you for your trust,\nCML Team',
        ),
      },
    },
  },
  {
    key: 'payment_autopay_reminder',
    metaName: 'payment_autopay_reminder',
    category: 'utility',
    params: ['dueDate'],
    languages: {
      es: {
        code: 'es',
        body: paragraphs(
          'Este es un mensaje automático de Campos Munos Law, LLC.',
          'Buenos días,',
          AUTOPAY_ES,
          'Valoramos sinceramente la oportunidad de apoyarle con su caso de inmigración.',
          CONTACT_ES,
          'Gracias por su confianza,\nEquipo CML',
        ),
      },
      en: {
        code: 'en',
        body: paragraphs(
          'This is an automated message from Campos Munos Law, LLC.',
          'Good day,',
          AUTOPAY_EN,
          'We truly value the opportunity to support you with your immigration case.',
          CONTACT_EN,
          'Thank you for your trust,\nCML Team',
        ),
      },
    },
  },
  {
    key: 'payment_received',
    metaName: 'payment_received',
    category: 'utility',
    params: [],
    languages: {
      es: {
        code: 'es',
        body: paragraphs(
          'Este es un mensaje automático de Campos Munos Law, LLC.',
          'Buenos días,',
          RECEIVED_ES,
          CONTACT_ES,
          'Gracias por su confianza,\nEquipo CML',
        ),
      },
      en: {
        code: 'en',
        body: paragraphs(
          'This is an automated message from Campos Munos Law, LLC.',
          'Good day,',
          RECEIVED_EN,
          CONTACT_EN,
          'Thank you for your trust,\nCML Team',
        ),
      },
    },
  },
  {
    key: 'payment_partial',
    metaName: 'payment_partial',
    category: 'utility',
    params: [],
    languages: {
      es: {
        code: 'es',
        body: paragraphs(
          'Este es un mensaje automático de Campos Munos Law, LLC.',
          'Buenos días,',
          RECEIVED_ES,
          'Sin embargo, el pago que recibimos no cubre el monto completo de su pago mensual. Hemos enviado su enlace de pago a su correo electrónico. Le pedimos amablemente que complete el resto de su pago lo antes posible.',
          CONTACT_ES,
          'Gracias por su confianza,\nEquipo CML',
        ),
      },
      en: {
        code: 'en',
        body: paragraphs(
          'This is an automated message from Campos Munos Law, LLC.',
          'Good day,',
          RECEIVED_EN,
          'However, the payment we received does not cover your full monthly payment amount. We have sent your payment link to your email address. We kindly ask that you complete the rest of your payment as soon as possible.',
          CONTACT_EN,
          'Thank you for your trust,\nCML Team',
        ),
      },
    },
  },
  {
    key: 'payment_plan_completed',
    metaName: 'payment_plan_completed',
    category: 'utility',
    params: [],
    languages: {
      es: {
        code: 'es',
        body: paragraphs(
          'Este es un mensaje automático de Campos Munos Law, LLC.',
          'Buenos días,',
          RECEIVED_ES,
          '¡Felicitaciones! Su plan de pagos para esta factura ya ha sido completamente pagado y no queda ningún saldo en este caso; sin embargo, tenga en cuenta que podría tener otro saldo pendiente si tiene otros casos activos con nuestra firma.',
          CONTACT_ES,
          'Gracias por su confianza,\nEquipo CML',
        ),
      },
      en: {
        code: 'en',
        body: paragraphs(
          'This is an automated message from Campos Munos Law, LLC.',
          'Good day,',
          RECEIVED_EN,
          'Congratulations — your payment plan for this invoice is now fully paid off, and there is no remaining balance on this case, though please note you may still have a separate balance if you have other active cases with our firm.',
          CONTACT_EN,
          'Thank you for your trust,\nCML Team',
        ),
      },
    },
  },
]

const autopayBody = (lang, sentence) => lang === 'es'
  ? paragraphs('Este es un mensaje automático de Campos Munos Law, LLC.', 'Buenos días,', sentence, 'Valoramos sinceramente la oportunidad de apoyarle con su caso de inmigración.', CONTACT_ES, 'Gracias por su confianza,\nEquipo CML')
  : paragraphs('This is an automated message from Campos Munos Law, LLC.', 'Good day,', sentence, 'We truly value the opportunity to support you with your immigration case.', CONTACT_EN, 'Thank you for your trust,\nCML Team')
export const RETIRED_WORDING = {
  payment_autopay_reminder: { es: [autopayBody('es', AUTOPAY_ES_2026_12_14)], en: [autopayBody('en', AUTOPAY_EN_2026_12_14)] },
}

/** Why an obligation does not get a reminder (shown to staff). */
export const SUPPRESSION_REASONS = {
  no_contact: 'No WhatsApp number on file',
  no_opt_in: 'Client has not opted in to WhatsApp messages',
  opted_out: 'Client opted out of WhatsApp messages',
  needs_review: 'Invoice needs review',
  void: 'Invoice is void',
  paid: 'Invoice is paid',
  no_balance: 'Nothing owed',
  no_due_date: 'No due date to remind about',
  no_installment_amount: 'On a payment plan but the report gives no installment amount',
  stale: 'Billing data is older than the freshness limit',
  not_in_latest_report: 'Invoice missing from the latest full report',
  already_handled: 'A reminder for this payment and stage already exists',
  rule_disabled: 'Rule is switched off',
  autopay: 'Client is on autopay, and this rule sends them nothing',
}

/** Why a pending reminder was cancelled automatically. */
export const CANCEL_REASONS = {
  settled: 'Payment confirmed by a newer report',
  due_date_changed: 'The due date changed',
  void: 'Invoice voided',
  needs_review: 'Invoice now needs review',
  no_balance: 'Nothing owed any more',
  opted_out: 'Client opted out',
  // No longer produced (monday.com is not used); kept so older cancelled
  // reminders still show their reason.
  unlinked: 'Client link removed',
  stale: 'Billing data went stale before sending',
  staff: 'Cancelled by staff',
  expired: 'Not approved before the due date it was about',
  number_changed: 'The client\u2019s WhatsApp number changed',
  autopay_changed: 'The client\u2019s autopay changed, so this is no longer the right message',
  status_changed: 'A newer report shows the client in a different status',
}

/**
 * The obligation a reminder is about: one invoice at one due date. If the
 * due date moves (a new installment, a renegotiated date), it is a different
 * obligation and pending reminders for the old one are cancelled.
 */
export const obligationKey = (externalInvoiceId, dueDate) => `${externalInvoiceId}@${dueDate}`

/**
 * Messaging provider interface (providers/whatsapp/mock.js, meta.js).
 *
 *   mode: 'mock' | 'meta'
 *   describe() → { mode, configured, graphVersion, phoneNumberId?, otherPhoneNumberIds? }   (no secrets)
 *   sendTemplate({ to, templateName, languageCode, bodyParams, idempotencyKey }) →
 *       { ok: true,  providerMessageId, simulated }
 *     | { ok: false, outcome: 'failed'|'unknown', error: { code, message, retryable }, simulated }
 *     'failed'  = the provider definitely did not accept it (safe to retry later)
 *     'unknown' = it may have been accepted (timeout after sending, 5xx with a
 *                 body we cannot read): NEVER resend automatically.
 *   to: E.164 digits without '+', e.g. '15045550101'.
 *   bodyParams: string[] for the template body's {{1}}, {{2}}, …
 *   Every send also takes an optional `from` (a phone number id of the firm's);
 *   meta sends from it when it is one of the configured numbers.
 *
 * The mock never touches the network; it reports receipts through the same
 * path the real webhook uses, marked simulated.
 */

export default {
  REMINDER_STATES, PENDING_STATES, TRANSITIONS, DEFAULT_RULES, DEFAULT_TEMPLATES, AUTOPAY_ACTIONS, PLAN_STATUSES,
  SUPPRESSION_REASONS, CANCEL_REASONS, obligationKey,
}

/**
 * Seed the example rules and templates (switched off) where missing. Run by
 * db/migrate.js on every deploy and before an evaluation, never by a read.
 */
export async function seedReminderDefaults(db) {
  for (const r of DEFAULT_RULES) {
    await db.query(
      `INSERT INTO billing_reminder_rules (key, label, trigger, days, action, template_key, enabled, autopay_action, autopay_template_key, plan_status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (key) DO NOTHING`,
      [r.key, r.label, r.trigger, r.days, r.action, r.templateKey, r.enabled, r.autopayAction, r.autopayTemplateKey, r.planStatus ?? null]
    )
  }
  // A template nobody has touched follows the wording here. Once staff save
  // it or mark it approved in WhatsApp Manager, it is theirs: the approved
  // text must match Meta's word for word, so it is never replaced under them.
  for (const t of DEFAULT_TEMPLATES) {
    await db.query(
      `INSERT INTO billing_message_templates (key, meta_name, params, languages) VALUES ($1, $2, $3, $4)
       ON CONFLICT (key) DO UPDATE SET params = EXCLUDED.params, languages = EXCLUDED.languages, updated_at = NOW()
       WHERE billing_message_templates.updated_by IS NULL AND NOT billing_message_templates.meta_approved
         AND (billing_message_templates.params IS DISTINCT FROM EXCLUDED.params
           OR billing_message_templates.languages IS DISTINCT FROM EXCLUDED.languages)`,
      [t.key, t.metaName, JSON.stringify(t.params), JSON.stringify(t.languages)]
    )
  }
  for (const [key, langs] of Object.entries(RETIRED_WORDING)) {
    const current = DEFAULT_TEMPLATES.find((t) => t.key === key)
    for (const [lang, olds] of Object.entries(langs)) {
      await db.query(
        `UPDATE billing_message_templates SET languages = jsonb_set(languages, ARRAY[$2::text, 'body'], to_jsonb($3::text)), updated_at = NOW()
          WHERE key = $1 AND languages->$2->>'body' = ANY($4::text[])`,
        [key, lang, current.languages[lang].body, olds]
      )
    }
  }
  // The English templates were first set up as en_US, which WhatsApp Manager
  // calls "English (US)". The firm's are "English" (en), and Meta refuses a
  // send whose code names a language the template does not have (132001).
  // Staff cannot edit the code in the portal, so every en_US came from here.
  await db.query(
    `UPDATE billing_message_templates SET languages = jsonb_set(languages, '{en,code}', '"en"'), updated_at = NOW()
      WHERE languages->'en'->>'code' = 'en_US'`
  )
}
