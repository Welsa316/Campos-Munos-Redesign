import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  GRACE_DAYS, daysBetween, addDays, relevantDueDate, amountDueCents, formatDueDate, evaluateReminders, planStatus,
  renderMessage, cancellationReason, sendingWindow, assertTransition, normalizePhone, templateFor,
} from './reminders.js'
import { DEFAULT_TEMPLATES, TRANSITIONS, REMINDER_STATES, obligationKey } from './reminderModel.js'

const TODAY = '2026-11-02'

const rule = (over = {}) => ({ key: 'r', label: 'r', trigger: 'before_due', days: 3, action: 'whatsapp', templateKey: 'payment_due_soon', enabled: true, ...over })
const DUE_IN_3 = rule({ key: 'due_in_3', days: 3 })
const DUE_TOMORROW = rule({ key: 'due_tomorrow', days: 1 })
const OVERDUE_3 = rule({ key: 'overdue_3', trigger: 'after_due', days: 3, templateKey: 'payment_overdue' })
const OVERDUE_7 = rule({ key: 'overdue_7', trigger: 'after_due', days: 7, templateKey: 'payment_overdue' })
const FOLLOWUP_14 = rule({ key: 'followup_14', trigger: 'after_due', days: 14, action: 'staff_followup', templateKey: null })

const invoice = (over = {}) => ({
  id: 10, externalInvoiceId: 'INV-1', clientId: 7, clientName: 'Juan Pérez',
  status: 'unpaid', balanceCents: 123456, dueDate: '2026-11-05', nextInstallmentDate: null, nextInstallmentCents: null, paymentPlanText: null,
  reportDate: '2026-11-01', notInLatestReport: false, currency: 'USD', ...over,
})
const contact = (over = {}) => ({ phone: '15045550101', language: 'es', optedInAt: '2026-10-01T15:00:00Z', optedOutAt: null, firstName: 'Juan', ...over })

function run({ invoices = [invoice()], contacts = new Map([[7, contact()]]), rules = [DUE_IN_3], existing = [], today = TODAY, staleAfterDays, firmConsent = null } = {}) {
  return evaluateReminders({ invoices, contacts, rules, existing, today, firmConsent, ...(staleAfterDays != null ? { staleAfterDays } : {}) })
}
const reasons = (r) => r.suppressed.map((s) => s.reason)
const keys = (r) => r.candidates.map((c) => c.ruleKey)

// ---- dates ----------------------------------------------------------------

test('daysBetween counts calendar days across DST and month/year ends', () => {
  assert.equal(daysBetween('2026-11-01', '2026-11-02'), 1) // US DST ends 2026-11-01
  assert.equal(daysBetween('2026-03-07', '2026-03-09'), 2) // US DST starts 2026-03-08
  assert.equal(daysBetween('2026-12-31', '2027-01-01'), 1)
  assert.equal(daysBetween('2028-02-28', '2028-03-01'), 2)
  assert.equal(daysBetween('2026-11-05', '2026-11-02'), -3)
  assert.equal(addDays('2026-11-05', -3), '2026-11-02')
  assert.throws(() => daysBetween('2026-02-30', '2026-03-01'), /Impossible/)
  assert.throws(() => daysBetween('11/02/2026', '2026-11-03'), /YYYY-MM-DD/)
})

test('relevantDueDate: plan uses next installment, no plan uses due date, plan without installment is null', () => {
  assert.equal(relevantDueDate(invoice()), '2026-11-05')
  assert.equal(relevantDueDate(invoice({ paymentPlanText: '$200/mo', nextInstallmentDate: '2026-11-20' })), '2026-11-20')
  assert.equal(relevantDueDate(invoice({ nextInstallmentDate: '2026-11-20' })), '2026-11-20')
  assert.equal(relevantDueDate(invoice({ paymentPlanText: '$200/mo', nextInstallmentDate: null })), null)
  assert.equal(relevantDueDate(invoice({ dueDate: null })), null)
})

test('formatDueDate in Spanish and English', () => {
  assert.equal(formatDueDate('2026-11-05', 'es'), '5 de noviembre de 2026')
  assert.equal(formatDueDate('2026-01-31', 'en'), 'January 31, 2026')
})

// ---- firing days ------------------------------------------------------------

test('before_due fires exactly on due − N and produces the exact candidate', () => {
  const r = run()
  assert.deepEqual(r.suppressed, [])
  assert.deepEqual(r.candidates, [{
    invoiceId: 10, externalInvoiceId: 'INV-1', clientId: 7, obligationKey: 'INV-1@2026-11-05', ruleKey: 'due_in_3',
    action: 'whatsapp', templateKey: 'payment_due_soon', language: 'es', dueDate: '2026-11-05', balanceCents: 123456,
    consentBasis: 'Recorded opt-in',
    params: { clientFirstName: 'Juan', amountDue: '$1,234.56', dueDate: '5 de noviembre de 2026' },
  }])
})

test('due tomorrow fires on due − 1, in English for an English contact', () => {
  const r = run({ rules: [DUE_TOMORROW], invoices: [invoice({ dueDate: '2026-11-03' })], contacts: new Map([[7, contact({ language: 'en' })]]) })
  assert.deepEqual(keys(r), ['due_tomorrow'])
  assert.deepEqual(r.candidates[0].params, { clientFirstName: 'Juan', amountDue: '$1,234.56', dueDate: 'November 3, 2026' })
  assert.equal(r.candidates[0].language, 'en')
})

test('a rule does not fire the day before its day, and nothing is reported', () => {
  const r = run({ invoices: [invoice({ dueDate: '2026-11-06' })] }) // day is 11-03
  assert.deepEqual(r, { candidates: [], suppressed: [] })
})

test('after_due fires on due + N for an overdue invoice', () => {
  const r = run({ rules: [OVERDUE_3], invoices: [invoice({ status: 'overdue', dueDate: '2026-10-30' })] })
  assert.deepEqual(keys(r), ['overdue_3'])
  assert.equal(r.candidates[0].templateKey, 'payment_overdue')
  assert.equal(r.candidates[0].params.dueDate, '30 de octubre de 2026')
})

test('after_due treats an unpaid invoice whose due date has since passed as overdue', () => {
  const r = run({ rules: [OVERDUE_3], invoices: [invoice({ status: 'unpaid', dueDate: '2026-10-30' })] })
  assert.deepEqual(keys(r), ['overdue_3'])
})

test('after_due needs overdue and before_due needs unpaid/partial; a mismatch generates nothing', () => {
  assert.deepEqual(run({ rules: [OVERDUE_3], invoices: [invoice({ status: 'overdue', dueDate: '2026-10-30' })] }).candidates.length, 1)
  // stored "overdue" but due date in the future (inconsistent data) → no before_due reminder
  assert.deepEqual(run({ invoices: [invoice({ status: 'overdue' })] }), { candidates: [], suppressed: [] })
  assert.deepEqual(keys(run({ invoices: [invoice({ status: 'partial' })] })), ['due_in_3'])
})

// ---- catch-up grace ---------------------------------------------------------

test(`catch-up: a rule still fires up to ${GRACE_DAYS} days after its day, not ${GRACE_DAYS + 1}`, () => {
  assert.equal(GRACE_DAYS, 2)
  const r1 = run({ rules: [OVERDUE_3], invoices: [invoice({ status: 'overdue', dueDate: '2026-10-28' })] }) // day 10-31, lag 2
  assert.deepEqual(keys(r1), ['overdue_3'])
  const r2 = run({ rules: [OVERDUE_3], invoices: [invoice({ status: 'overdue', dueDate: '2026-10-27' })] }) // lag 3
  assert.deepEqual(r2, { candidates: [], suppressed: [] })
})

test('catch-up never sends a before_due reminder once the due date has passed', () => {
  // due_tomorrow day = 10-31, lag 2 (within grace) but due date 11-01 is past
  const r = run({ rules: [DUE_TOMORROW], invoices: [invoice({ dueDate: '2026-11-01' })] })
  assert.deepEqual(r, { candidates: [], suppressed: [] })
  // on the due date itself the catch-up still fires
  assert.deepEqual(keys(run({ rules: [DUE_TOMORROW], invoices: [invoice({ dueDate: '2026-11-02' })] })), ['due_tomorrow'])
})

test('catch-up never fires an earlier stage once a later stage exists for the obligation', () => {
  const inv = invoice({ dueDate: '2026-11-03' }) // due_in_3 day 10-31 (lag 2), due_tomorrow day 11-02 (lag 0)
  const both = run({ rules: [DUE_IN_3, DUE_TOMORROW], invoices: [inv] })
  assert.deepEqual(keys(both), ['due_tomorrow'])
  assert.deepEqual(both.suppressed, [{ invoiceId: 10, externalInvoiceId: 'INV-1', clientId: 7, obligationKey: 'INV-1@2026-11-03', ruleKey: 'due_in_3', reason: 'already_handled', detail: 'superseded by due_tomorrow' }])
  const later = run({ rules: [DUE_IN_3, DUE_TOMORROW], invoices: [invoice({ dueDate: '2026-11-04' })], // due_in_3 lag 1
    existing: [{ obligationKey: 'INV-1@2026-11-04', ruleKey: 'due_tomorrow', state: 'draft' }] })
  assert.deepEqual(later.candidates, [])
  assert.deepEqual(reasons(later), ['already_handled'])
  assert.equal(later.suppressed[0].detail, 'superseded by due_tomorrow')
})

// ---- payment plans ----------------------------------------------------------

test('payment plan reminds about the next installment, not the invoice due date', () => {
  const inv = invoice({ dueDate: '2026-09-01', paymentPlanText: '$200 monthly', nextInstallmentDate: '2026-11-05', nextInstallmentCents: 20000, status: 'partial' })
  const r = run({ invoices: [inv], rules: [DUE_IN_3, OVERDUE_3, OVERDUE_7] })
  assert.deepEqual(keys(r), ['due_in_3'])
  assert.equal(r.candidates[0].obligationKey, 'INV-1@2026-11-05')
  assert.equal(r.candidates[0].dueDate, '2026-11-05')
})

test('a past invoice due date with a future installment does not produce an overdue reminder', () => {
  // invoice due 10-30 → overdue_3 day would be today; the installment is 11-20
  const inv = invoice({ dueDate: '2026-10-30', paymentPlanText: '$200 monthly', nextInstallmentDate: '2026-11-20', status: 'partial' })
  assert.deepEqual(run({ invoices: [inv], rules: [OVERDUE_3] }), { candidates: [], suppressed: [] })
})

test('payment plan quotes the next installment, not the whole balance', () => {
  const inv = invoice({ balanceCents: 450000, paymentPlanText: '$300 monthly', nextInstallmentDate: '2026-11-05', nextInstallmentCents: 30000, status: 'partial' })
  const r = run({ invoices: [inv] })
  assert.deepEqual(r.candidates[0].params, { clientFirstName: 'Juan', amountDue: '$300.00', dueDate: '5 de noviembre de 2026' })
  assert.equal(r.candidates[0].balanceCents, 450000)
  // an installment date alone (no plan text) is still a plan
  assert.equal(run({ invoices: [{ ...inv, paymentPlanText: null }] }).candidates[0].params.amountDue, '$300.00')
})

test('an overdue installment quotes the installment too', () => {
  const inv = invoice({ balanceCents: 450000, paymentPlanText: '$300 monthly', nextInstallmentDate: '2026-10-30', nextInstallmentCents: 30000, status: 'overdue' })
  const r = run({ invoices: [inv], rules: [OVERDUE_3] })
  assert.deepEqual(keys(r), ['overdue_3'])
  assert.equal(r.candidates[0].params.amountDue, '$300.00')
})

test('a final installment larger than what is left quotes the balance', () => {
  const inv = invoice({ balanceCents: 12500, paymentPlanText: '$300 monthly', nextInstallmentDate: '2026-11-05', nextInstallmentCents: 30000, status: 'partial' })
  assert.equal(run({ invoices: [inv] }).candidates[0].params.amountDue, '$125.00')
})

test('plan with no installment amount: messages are held, staff follow-ups still fire', () => {
  const inv = invoice({ balanceCents: 450000, paymentPlanText: '$300 monthly', nextInstallmentDate: '2026-10-19', nextInstallmentCents: null, status: 'overdue' })
  const r = run({ invoices: [inv], rules: [FOLLOWUP_14, { ...OVERDUE_7, days: 14, key: 'overdue_14' }] })
  assert.deepEqual(keys(r), ['followup_14'])
  assert.deepEqual(reasons(r), ['no_installment_amount'])
  assert.equal(run({ invoices: [{ ...inv, nextInstallmentCents: 0 }], rules: [{ ...OVERDUE_7, days: 14, key: 'overdue_14' }] }).suppressed[0].reason, 'no_installment_amount')
})

test('amountDueCents: balance without a plan, capped installment with one, null when the plan has no amount', () => {
  assert.equal(amountDueCents(invoice()), 123456)
  assert.equal(amountDueCents(invoice({ paymentPlanText: 'monthly', nextInstallmentDate: '2026-11-05', nextInstallmentCents: 20000 })), 20000)
  assert.equal(amountDueCents(invoice({ paymentPlanText: 'monthly', nextInstallmentDate: '2026-11-05', nextInstallmentCents: 999999 })), 123456)
  assert.equal(amountDueCents(invoice({ paymentPlanText: 'monthly', nextInstallmentDate: '2026-11-05' })), null)
  // installment amount without any plan marker is ignored
  assert.equal(amountDueCents(invoice({ nextInstallmentCents: 20000 })), 123456)
})

test('plan with no next installment: one no_due_date entry per open invoice', () => {
  const r = run({ invoices: [invoice({ paymentPlanText: '$200 monthly', nextInstallmentDate: null })], rules: [DUE_IN_3, OVERDUE_3] })
  assert.deepEqual(r.suppressed, [{ invoiceId: 10, externalInvoiceId: 'INV-1', clientId: 7, obligationKey: null, ruleKey: null, reason: 'no_due_date' }])
  assert.deepEqual(r.candidates, [])
  // a paid invoice with no due date is not worth reporting
  assert.deepEqual(run({ invoices: [invoice({ dueDate: null, status: 'paid', balanceCents: 0 })] }).suppressed, [])
})

// ---- suppression reasons ----------------------------------------------------

const only = (opts) => {
  const r = run(opts)
  assert.deepEqual(r.candidates, [])
  assert.equal(r.suppressed.length, 1)
  return r.suppressed[0].reason
}

test('suppression: each reason code', () => {
  assert.equal(only({ invoices: [invoice({ status: 'needs_review' })] }), 'needs_review')
  assert.equal(only({ invoices: [invoice({ status: 'void' })] }), 'void')
  assert.equal(only({ invoices: [invoice({ status: 'paid', balanceCents: 0 })] }), 'paid')
  assert.equal(only({ invoices: [invoice({ balanceCents: 0 })] }), 'no_balance')
  assert.equal(only({ invoices: [invoice({ balanceCents: null })] }), 'no_balance')
  assert.equal(only({ invoices: [invoice({ notInLatestReport: true })] }), 'not_in_latest_report')
  assert.equal(only({ invoices: [invoice({ reportDate: null })] }), 'stale')
  assert.equal(only({ contacts: new Map() }), 'no_contact')
  assert.equal(only({ contacts: new Map([[7, contact({ phone: '555' })]]) }), 'no_contact')
  assert.equal(only({ contacts: new Map([[7, contact({ optedInAt: null })]]) }), 'no_opt_in')
  assert.equal(only({ contacts: new Map([[7, contact({ optedOutAt: '2026-10-15T00:00:00Z' })]]) }), 'opted_out')
  assert.equal(only({ existing: [{ obligationKey: 'INV-1@2026-11-05', ruleKey: 'due_in_3', state: 'sent' }] }), 'already_handled')
  assert.equal(only({ rules: [{ ...DUE_IN_3, enabled: false }] }), 'rule_disabled')
})

test('paid suppresses even when everything else would qualify', () => {
  const r = run({ invoices: [invoice({ status: 'paid', balanceCents: 0 })], rules: [DUE_IN_3] })
  assert.deepEqual(r.candidates, [])
  assert.deepEqual(r.suppressed, [{ invoiceId: 10, externalInvoiceId: 'INV-1', clientId: 7, obligationKey: 'INV-1@2026-11-05', ruleKey: 'due_in_3', reason: 'paid' }])
})

test('stale boundary: report exactly staleAfterDays old is fresh, one more day is stale', () => {
  assert.deepEqual(keys(run({ invoices: [invoice({ reportDate: '2026-10-23' })] })), ['due_in_3'])
  assert.equal(only({ invoices: [invoice({ reportDate: '2026-10-22' })] }), 'stale')
  assert.equal(only({ invoices: [invoice({ reportDate: '2026-10-30' })], staleAfterDays: 2 }), 'stale')
})

test('already_handled covers a staff-cancelled reminder so it never regenerates', () => {
  assert.equal(only({ existing: [{ obligationKey: 'INV-1@2026-11-05', ruleKey: 'due_in_3', state: 'cancelled' }] }), 'already_handled')
  // a reminder for an older obligation (different due date) does not block the new one
  assert.deepEqual(keys(run({ existing: [{ obligationKey: 'INV-1@2026-10-05', ruleKey: 'due_in_3', state: 'cancelled' }] })), ['due_in_3'])
})

test('opted out after opting in suppresses; opting in again later restores', () => {
  assert.equal(only({ contacts: new Map([[7, contact({ optedInAt: '2026-10-01T00:00:00Z', optedOutAt: '2026-10-10T00:00:00Z' })]]) }), 'opted_out')
  assert.deepEqual(keys(run({ contacts: new Map([[7, contact({ optedInAt: '2026-10-20T00:00:00Z', optedOutAt: '2026-10-10T00:00:00Z' })]]) })), ['due_in_3'])
})

// ---- firm-wide consent ----------------------------------------------------------

const FIRM = { basis: 'Signed intake form or payment plan agreement' }

test('firm policy: a client with a number and no recorded opt-in gets a reminder, and its basis is kept', () => {
  const none = new Map([[7, contact({ optedInAt: null })]])
  assert.deepEqual(reasons(run({ contacts: none })), ['no_opt_in'], 'without the policy, no opt-in means no reminder')
  const r = run({ contacts: none, firmConsent: FIRM })
  assert.deepEqual(keys(r), ['due_in_3'])
  assert.equal(r.candidates[0].consentBasis, 'Firm policy: Signed intake form or payment plan agreement')
})

test('firm policy never reaches a client who opted out, with or without an earlier opt-in', () => {
  const stopOnly = new Map([[7, contact({ optedInAt: null, optedOutAt: '2026-10-20T15:00:00Z' })]])
  assert.deepEqual(reasons(run({ contacts: stopOnly, firmConsent: FIRM })), ['opted_out'])
  const inThenOut = new Map([[7, contact({ optedInAt: '2026-10-01T15:00:00Z', optedOutAt: '2026-10-20T15:00:00Z' })]])
  assert.deepEqual(reasons(run({ contacts: inThenOut, firmConsent: FIRM })), ['opted_out'])
})

test('firm policy still needs a number, and a recorded opt-in stays the stated basis', () => {
  assert.deepEqual(reasons(run({ contacts: new Map([[7, contact({ phone: null, optedInAt: null })]]), firmConsent: FIRM })), ['no_contact'])
  const r = run({ contacts: new Map([[7, contact({ optInSource: 'verbal at consultation' })]]), firmConsent: FIRM })
  assert.equal(r.candidates[0].consentBasis, 'Opt-in: verbal at consultation')
})

test('cancellation: a pending reminder resting on the firm policy is cancelled once the policy is off', () => {
  const rem = { obligationKey: obligationKey('INV-1', '2026-11-05'), ruleKey: 'due_in_3', state: 'approved' }
  const noOptIn = contact({ optedInAt: null })
  assert.equal(cancellationReason(rem, invoice(), noOptIn, { today: TODAY, firmConsent: FIRM }), null)
  assert.equal(cancellationReason(rem, invoice(), noOptIn, { today: TODAY }), 'opted_out')
  const stopped = contact({ optedInAt: null, optedOutAt: '2026-10-20T15:00:00Z' })
  assert.equal(cancellationReason(rem, invoice(), stopped, { today: TODAY, firmConsent: FIRM }), 'opted_out')
})

test('suppression is not flooded: only rules whose day (incl. grace) is today are reported', () => {
  const r = run({ invoices: [invoice({ status: 'void' })], rules: [DUE_IN_3, DUE_TOMORROW, OVERDUE_3, OVERDUE_7, FOLLOWUP_14] })
  assert.deepEqual(r.suppressed.map((s) => [s.ruleKey, s.reason]), [['due_in_3', 'void']])
})

test('staff_followup creates a task candidate with no message, even without WhatsApp consent', () => {
  const r = run({ rules: [FOLLOWUP_14], invoices: [invoice({ status: 'overdue', dueDate: '2026-10-19' })], contacts: new Map() })
  assert.deepEqual(r.suppressed, [])
  assert.deepEqual(r.candidates, [{
    invoiceId: 10, externalInvoiceId: 'INV-1', clientId: 7, obligationKey: 'INV-1@2026-10-19', ruleKey: 'followup_14',
    action: 'staff_followup', templateKey: null, language: 'es', dueDate: '2026-10-19', balanceCents: 123456, consentBasis: null, params: null,
  }])
  assert.equal(only({ rules: [FOLLOWUP_14], invoices: [invoice({ status: 'paid', balanceCents: 0, dueDate: '2026-10-19' })] }), 'paid')
})

test('a contact language other than es/en uses es', () => {
  assert.equal(run({ contacts: new Map([[7, contact({ language: 'pt' })]]) }).candidates[0].language, 'es')
})

// ---- rendering --------------------------------------------------------------

const DUE_SOON = DEFAULT_TEMPLATES.find((t) => t.key === 'payment_due_soon')
const OVERDUE = DEFAULT_TEMPLATES.find((t) => t.key === 'payment_overdue')
const P = { clientFirstName: 'Juan', amountDue: '$1,234.56', dueDate: '5 de noviembre de 2026' }

test('renderMessage in Spanish: the firm\'s wording with the real due date, nothing else filled in', () => {
  assert.deepEqual(renderMessage(DUE_SOON, 'es', P), {
    metaName: 'payment_due_soon', languageCode: 'es', language: 'es', fallback: false,
    bodyParams: ['5 de noviembre de 2026'],
    preview: [
      'Este es un mensaje automático de Campos Munos Law, LLC.',
      'Buenos días,',
      'Este es un recordatorio de que su próximo pago vence el 5 de noviembre de 2026.',
      'Le enviamos un enlace de pago por correo electrónico y por mensaje de texto (SMS). Puede utilizar ese enlace para hacer su pago.',
      'Si tiene alguna pregunta sobre su balance o plan de pago, por favor contacte a nuestra oficina al 504-910-6508 durante horario laboral, de lunes a viernes, de 9:30 a.m. a 4:30 p.m.',
      'Gracias por su confianza,\nEquipo CML',
    ].join('\n\n'),
  })
})

test('renderMessage in English: exact preview and en code', () => {
  const r = renderMessage(OVERDUE, 'en', { ...P, dueDate: 'October 30, 2026' })
  assert.equal(r.languageCode, 'en')
  assert.equal(r.fallback, false)
  assert.equal(r.preview, [
    'This is an automated message from Campos Munos Law, LLC.',
    'Good day,',
    'Your payment was due on October 30, 2026, and we have not yet received it. We have sent your payment link to your email address. We kindly ask that you complete your payment as soon as possible.',
    'If you have any questions regarding your balance or payment plan, please contact our office at 504-910-6508 during business hours, Monday through Friday, from 9:30 a.m. to 4:30 p.m.',
    'Thank you for your trust,\nCML Team',
  ].join('\n\n'))
})

test('a client with no first name on file still gets a reminder', () => {
  assert.equal(renderMessage(DUE_SOON, 'es', { ...P, clientFirstName: null }).bodyParams.length, 1)
})

test('every template fits WhatsApp\'s 1,024-character body limit and uses each blank it declares', () => {
  for (const t of DEFAULT_TEMPLATES) {
    for (const [lang, v] of Object.entries(t.languages)) {
      assert.ok(v.body.length <= 1024, `${t.key} ${lang} is ${v.body.length} characters`)
      for (let i = 1; i <= t.params.length; i++) assert.ok(v.body.includes(`{{${i}}}`), `${t.key} ${lang} never uses {{${i}}}`)
      assert.equal(/^\{\{|\}\}$/.test(v.body.trim()), false, `${t.key} ${lang}: Meta rejects a body that starts or ends with a blank`)
    }
  }
})

test('renderMessage falls back to Spanish for an unknown language and says so', () => {
  const r = renderMessage(DUE_SOON, 'fr', P)
  assert.equal(r.language, 'es')
  assert.equal(r.languageCode, 'es')
  assert.equal(r.fallback, true)
})

test('renderMessage throws on a missing or blank param and ignores extra ones', () => {
  assert.throws(() => renderMessage(DUE_SOON, 'es', { ...P, dueDate: null }), /dueDate/)
  assert.throws(() => renderMessage(DUE_SOON, 'es', { ...P, dueDate: '  ' }), /dueDate/)
  const r = renderMessage(DUE_SOON, 'es', { ...P, caseType: 'asylum', dueDate: '5 de\n noviembre de 2026' })
  assert.deepEqual(r.bodyParams, ['5 de noviembre de 2026'])
  assert.equal(r.preview.includes('asylum'), false)
})

test('renderMessage throws when the body uses a placeholder with no declared param', () => {
  const bad = { ...DUE_SOON, languages: { es: { code: 'es', body: 'Hola {{1}} {{4}}' } } }
  assert.throws(() => renderMessage(bad, 'es', P), /\{\{4\}\}/)
})

// ---- cancellation -----------------------------------------------------------

const pending = (over = {}) => ({ obligationKey: 'INV-1@2026-11-05', ruleKey: 'due_in_3', state: 'approved', dueDate: '2026-11-05', ...over })
const cancel = (rem, inv, c = contact(), today = TODAY) => cancellationReason(rem, inv, c, { today, staleAfterDays: 10 })

test('cancellation: nothing to cancel when all is still true', () => {
  assert.equal(cancel(pending(), invoice()), null)
})

test('cancellation: each reason', () => {
  assert.equal(cancel(pending(), invoice({ status: 'paid', balanceCents: 0 })), 'settled')
  assert.equal(cancel(pending(), invoice({ balanceCents: 0 })), 'settled')
  assert.equal(cancel(pending(), invoice({ status: 'void' })), 'void')
  assert.equal(cancel(pending(), null), 'void')
  assert.equal(cancel(pending(), invoice({ status: 'needs_review' })), 'needs_review')
  assert.equal(cancel(pending(), invoice({ balanceCents: null })), 'no_balance')
  assert.equal(cancel(pending(), invoice({ dueDate: '2026-11-12' })), 'due_date_changed')
  assert.equal(cancel(pending(), invoice(), contact({ optedOutAt: '2026-10-20T00:00:00Z' })), 'opted_out')
  assert.equal(cancel(pending(), invoice(), null), 'opted_out')
  assert.equal(cancel(pending(), invoice({ reportDate: '2026-10-01' })), 'stale')
  assert.equal(cancel(pending(), invoice({ notInLatestReport: true })), 'stale')
})

test('cancellation precedence: settled beats due_date_changed, opted_out and stale', () => {
  const inv = invoice({ status: 'paid', balanceCents: 0, dueDate: '2026-12-01', reportDate: '2026-10-01' })
  assert.equal(cancel(pending(), inv, contact({ optedOutAt: '2026-10-20T00:00:00Z' })), 'settled')
  assert.equal(cancel(pending(), invoice({ status: 'void', balanceCents: 0 })), 'void')
  assert.equal(cancel(pending(), invoice({ status: 'needs_review', balanceCents: 0 })), 'needs_review')
  assert.equal(cancel(pending(), invoice({ dueDate: '2026-12-01' }), null), 'due_date_changed')
  assert.equal(cancel(pending(), invoice({ reportDate: '2026-10-01' }), null), 'opted_out')
})

test('cancellation only applies to pending reminders', () => {
  for (const state of ['draft', 'approved', 'queued']) assert.equal(cancel(pending({ state }), invoice({ status: 'paid', balanceCents: 0 })), 'settled')
  for (const state of ['sent', 'delivered', 'read', 'failed', 'unknown', 'cancelled']) assert.equal(cancel(pending({ state }), invoice({ status: 'paid', balanceCents: 0 })), null)
})

test('a new installment date is a new obligation: old reminder cancels, new one generates', () => {
  const moved = invoice({ paymentPlanText: '$200 monthly', nextInstallmentDate: '2026-12-05', nextInstallmentCents: 20000, status: 'partial' })
  assert.notEqual(obligationKey('INV-1', relevantDueDate(moved)), 'INV-1@2026-11-05')
  assert.equal(cancel(pending(), moved), 'due_date_changed')
  const r = run({ invoices: [moved], today: '2026-12-02', existing: [{ obligationKey: 'INV-1@2026-11-05', ruleKey: 'due_in_3', state: 'cancelled' }],
    contacts: new Map([[7, contact()]]) })
  // report from 11-01 is stale by 12-02, so a fresh report is needed first
  assert.deepEqual(reasons(r), ['stale'])
  const fresh = run({ invoices: [{ ...moved, reportDate: '2026-12-01' }], today: '2026-12-02', existing: [{ obligationKey: 'INV-1@2026-11-05', ruleKey: 'due_in_3', state: 'cancelled' }] })
  assert.deepEqual(fresh.candidates.map((c) => c.obligationKey), ['INV-1@2026-12-05'])
})

// ---- sending window ---------------------------------------------------------

// 2026-11-03 is a Tuesday, Central Standard Time (UTC−6).
test('sending window boundaries at 8:59, 9:00, 17:59 and 18:00 Chicago time', () => {
  assert.deepEqual(sendingWindow('2026-11-03T14:59:00Z'), { open: false, nextOpenAt: '2026-11-03T15:00:00.000Z' })
  assert.deepEqual(sendingWindow('2026-11-03T15:00:00Z'), { open: true, nextOpenAt: '2026-11-03T15:00:00.000Z' })
  assert.deepEqual(sendingWindow('2026-11-03T23:59:00Z'), { open: true, nextOpenAt: '2026-11-03T23:59:00.000Z' })
  assert.deepEqual(sendingWindow('2026-11-04T00:00:00Z'), { open: false, nextOpenAt: '2026-11-04T15:00:00.000Z' })
})

test('sending window is closed at the weekend and reopens Monday 9:00', () => {
  // Friday 2026-11-06 18:30 CST → Monday 11-09 09:00 CST
  assert.deepEqual(sendingWindow('2026-11-07T00:30:00Z'), { open: false, nextOpenAt: '2026-11-09T15:00:00.000Z' })
  // Saturday noon
  assert.deepEqual(sendingWindow('2026-11-07T18:00:00Z'), { open: false, nextOpenAt: '2026-11-09T15:00:00.000Z' })
})

test('sending window across DST: March (CST→CDT) and November (CDT→CST)', () => {
  // Fri 2026-03-06 19:00 CST; DST starts Sun 03-08; Monday 09:00 is CDT (UTC−5)
  assert.deepEqual(sendingWindow('2026-03-07T01:00:00Z'), { open: false, nextOpenAt: '2026-03-09T14:00:00.000Z' })
  assert.equal(sendingWindow('2026-03-09T14:00:00Z').open, true)
  assert.equal(sendingWindow('2026-03-09T13:59:00Z').open, false)
  // Fri 2026-10-30 19:00 CDT; DST ends Sun 11-01; Monday 09:00 is CST (UTC−6)
  assert.deepEqual(sendingWindow('2026-10-31T00:00:00Z'), { open: false, nextOpenAt: '2026-11-02T15:00:00.000Z' })
  assert.equal(sendingWindow('2026-11-02T14:30:00Z').open, false)
})

test('sending window honours a custom zone and days', () => {
  assert.deepEqual(sendingWindow('2026-11-07T14:00:00Z', { timeZone: 'America/New_York', days: [6], startHour: 9, endHour: 12 }), { open: true, nextOpenAt: '2026-11-07T14:00:00.000Z' })
  assert.throws(() => sendingWindow('not a date'), /Invalid/)
})

// ---- transitions ------------------------------------------------------------

test('assertTransition allows exactly the listed transitions', () => {
  for (const from of REMINDER_STATES) {
    for (const to of REMINDER_STATES) {
      if (TRANSITIONS[from].includes(to)) assert.equal(assertTransition(from, to), true)
      else assert.throws(() => assertTransition(from, to), /Illegal/, `${from} → ${to}`)
    }
  }
  assert.throws(() => assertTransition('sent', 'approved'), /Illegal/)
  assert.throws(() => assertTransition('cancelled', 'draft'), /Illegal/)
  assert.throws(() => assertTransition('bogus', 'draft'), /Illegal/)
})

// ---- phone ------------------------------------------------------------------

test('normalizePhone', () => {
  assert.equal(normalizePhone('(504) 555-0101'), '15045550101')
  assert.equal(normalizePhone('504.555.0101'), '15045550101')
  assert.equal(normalizePhone('+1 504-555-0101'), '15045550101')
  assert.equal(normalizePhone('1 504 555 0101'), '15045550101')
  assert.equal(normalizePhone('+52 1 55 1234 5678'), '5215512345678')
  assert.equal(normalizePhone('+502 5555 1234'), '50255551234')
  assert.equal(normalizePhone('5045550101', '52'), '525045550101')
  assert.equal(normalizePhone('555-0101'), null) // 7 digits
  assert.equal(normalizePhone('+1234567890123456'), null) // 16 digits
  assert.equal(normalizePhone('(555) 555-5555'), null) // all same after country code
  assert.equal(normalizePhone('0000000000'), null)
  assert.equal(normalizePhone('504-555-0101 ext 2'), null)
  assert.equal(normalizePhone('(104) 555-0101'), null) // NANP area code cannot start with 1
  assert.equal(normalizePhone(''), null)
  assert.equal(normalizePhone(null), null)
})

// ---- autopay ----------------------------------------------------------------------

const AUTOPAY_DUE = rule({ key: 'due_in_3', days: 3, autopayAction: 'template', autopayTemplateKey: 'payment_autopay_reminder' })
const AUTOPAY_SKIP = rule({ key: 'overdue_3', trigger: 'after_due', days: 3, templateKey: 'payment_overdue', autopayAction: 'skip' })

test('a client on autopay gets the rule\'s autopay message; everyone else, the usual one', () => {
  const invoices = [invoice({ id: 1, clientId: 7, autopay: true }), invoice({ id: 2, clientId: 7, externalInvoiceId: 'INV-2', autopay: false }),
    invoice({ id: 3, clientId: 7, externalInvoiceId: 'INV-3', autopay: null })]
  const r = run({ invoices, rules: [AUTOPAY_DUE] })
  assert.deepEqual(r.candidates.map((c) => [c.invoiceId, c.templateKey]),
    [[1, 'payment_autopay_reminder'], [2, 'payment_due_soon'], [3, 'payment_due_soon']])
})

test('a rule set to send clients on autopay nothing skips them and says why', () => {
  const invoices = [invoice({ autopay: true, dueDate: '2026-10-30', status: 'overdue' })]
  const r = run({ invoices, rules: [AUTOPAY_SKIP] })
  assert.deepEqual(r.candidates, [])
  assert.deepEqual(reasons(r), ['autopay'])
  // "Same message" sends the rule's own template to them too.
  const same = run({ invoices, rules: [{ ...AUTOPAY_SKIP, autopayAction: 'same' }] })
  assert.deepEqual(same.candidates.map((c) => c.templateKey), ['payment_overdue'])
})

test('a draft whose message no longer fits the client\'s autopay is cancelled', () => {
  const rem = { obligationKey: obligationKey('INV-1', '2026-11-05'), ruleKey: 'due_in_3', state: 'draft', templateKey: 'payment_due_soon' }
  const opts = { today: TODAY, rule: AUTOPAY_DUE }
  assert.equal(cancellationReason(rem, invoice({ autopay: false }), contact(), opts), null)
  assert.equal(cancellationReason(rem, invoice({ autopay: true }), contact(), opts), 'autopay_changed')
  assert.equal(cancellationReason({ ...rem, templateKey: 'payment_autopay_reminder' }, invoice({ autopay: true }), contact(), opts), null)
  assert.equal(templateFor(FOLLOWUP_14, invoice({ autopay: true })), null, 'a staff task has no message to choose')
})

test('the autopay template is the firm\'s message 2, with the real date', () => {
  const t = DEFAULT_TEMPLATES.find((x) => x.key === 'payment_autopay_reminder')
  const es = renderMessage(t, 'es', { dueDate: '15 de enero de 2027' })
  const en = renderMessage(t, 'en', { dueDate: 'January 15, 2027' })
  // As the firm revised it on 2026-12-17: the date holds unless the retainer says otherwise.
  assert.match(es.preview, /se procesará automáticamente el 15 de enero de 2027, a menos que se indique lo contrario en su contrato de representación \(retainer\)\. No se requiere ninguna acción/)
  assert.match(en.preview, /will be processed automatically on January 15, 2027, unless otherwise stated in your retainer\. No action is required/)
  assert.equal(es.languageCode, 'es')
  assert.equal(en.languageCode, 'en')
  assert.doesNotMatch(es.preview + en.preview, /enlace de pago|payment link/, 'no payment link for a client whose card is charged')
})

// The firm's messages 3, 4 and 6, word for word: Meta approves this exact
// text, so a drifted word here is a message that no longer matches it.
test('received, partial and completed are the firm\'s messages 3, 4 and 6, with no blanks', () => {
  const RECEIVED_ES = 'Recibimos su pago. ¡Gracias por la oportunidad de asistirle en su caso de inmigración! Hemos enviado una confirmación automática de pago a su correo electrónico desde office@camulaw.com. Si no la recibió, por favor háganoslo saber.'
  const RECEIVED_EN = 'We have received your payment. Thank you for the opportunity to assist you with your immigration case! We have sent an automatic payment confirmation to your email address from office@camulaw.com. If you did not receive it, please let us know.'
  const CONTACT_ES = 'Si tiene alguna pregunta sobre su balance o plan de pago, por favor contacte a nuestra oficina al 504-910-6508 durante horario laboral, de lunes a viernes, de 9:30 a.m. a 4:30 p.m.'
  const CONTACT_EN = 'If you have any questions regarding your balance or payment plan, please contact our office at 504-910-6508 during business hours, Monday through Friday, from 9:30 a.m. to 4:30 p.m.'
  const es = (...middle) => ['Este es un mensaje automático de Campos Munos Law, LLC.', 'Buenos días,', ...middle, CONTACT_ES, 'Gracias por su confianza,\nEquipo CML'].join('\n\n')
  const en = (...middle) => ['This is an automated message from Campos Munos Law, LLC.', 'Good day,', ...middle, CONTACT_EN, 'Thank you for your trust,\nCML Team'].join('\n\n')
  const expected = {
    payment_received: { es: es(RECEIVED_ES), en: en(RECEIVED_EN) },
    payment_partial: {
      es: es(RECEIVED_ES, 'Sin embargo, el pago que recibimos no cubre el monto completo de su pago mensual. Hemos enviado su enlace de pago a su correo electrónico. Le pedimos amablemente que complete el resto de su pago lo antes posible.'),
      en: en(RECEIVED_EN, 'However, the payment we received does not cover your full monthly payment amount. We have sent your payment link to your email address. We kindly ask that you complete the rest of your payment as soon as possible.'),
    },
    payment_plan_completed: {
      es: es(RECEIVED_ES, '¡Felicitaciones! Su plan de pagos para esta factura ya ha sido completamente pagado y no queda ningún saldo en este caso; sin embargo, tenga en cuenta que podría tener otro saldo pendiente si tiene otros casos activos con nuestra firma.'),
      en: en(RECEIVED_EN, 'Congratulations — your payment plan for this invoice is now fully paid off, and there is no remaining balance on this case, though please note you may still have a separate balance if you have other active cases with our firm.'),
    },
  }
  for (const [key, langs] of Object.entries(expected)) {
    const t = DEFAULT_TEMPLATES.find((x) => x.key === key)
    assert.ok(t, `${key} is a template`)
    assert.equal(t.metaName, key, 'the name to approve in WhatsApp Manager')
    for (const [lang, text] of Object.entries(langs)) {
      const r = renderMessage(t, lang, {})
      assert.equal(r.preview, text, `${key} ${lang}`)
      assert.deepEqual(r.bodyParams, [], `${key} ${lang} sends no values`)
      assert.equal(r.languageCode, lang)
    }
  }
})

// ---- status rules (from the monthly payment-plan report) ----------------------

const STATUS = (planStatus, templateKey) => rule({ key: `status_${planStatus}`, trigger: 'status', days: 0, planStatus, templateKey })
const S_COMPLETED = STATUS('completed', 'payment_plan_completed')
const S_PAID = STATUS('paid', 'payment_received')
const S_PARTIAL = STATUS('partial', 'payment_partial')
const S_OUTSTANDING = STATUS('outstanding', 'payment_overdue')
const STATUS_RULES = [S_COMPLETED, S_PAID, S_PARTIAL, S_OUTSTANDING]
// A row of a December report dated the 17th, due on the 15th, $500 a month.
const planRow = (over = {}) => invoice({
  status: 'overdue', balanceCents: 250000, dueDate: null, nextInstallmentDate: '2026-12-15', nextInstallmentCents: 50000,
  monthDueDate: '2026-12-15', paidThisMonthCents: 0, reportDate: '2026-12-17', ...over,
})
const DEC17 = '2026-12-17'

test('planStatus reads the firm\'s statuses from the report, on the report\'s date', () => {
  assert.equal(planStatus(planRow({ status: 'paid', balanceCents: 0, paidThisMonthCents: 50000 })), 'completed')
  assert.equal(planStatus(planRow({ status: 'unpaid', paidThisMonthCents: 50000, nextInstallmentDate: '2027-01-15' })), 'paid')
  assert.equal(planStatus(planRow({ paidThisMonthCents: 100000 })), 'paid') // more than the installment
  assert.equal(planStatus(planRow({ paidThisMonthCents: 20000 })), 'partial')
  assert.equal(planStatus(planRow()), 'outstanding')
  // Pending: the due date had not come on the report's date, whatever today is.
  assert.equal(planStatus(planRow({ status: 'unpaid', nextInstallmentDate: '2026-12-20', monthDueDate: '2026-12-20' })), null)
  assert.equal(planStatus(planRow({ monthDueDate: '2026-12-17' })), null) // due on the report's own date
  // Not a monthly payment-plan report, or nothing to go on.
  assert.equal(planStatus(planRow({ paidThisMonthCents: null })), null)
  assert.equal(planStatus(planRow({ monthDueDate: null })), null)
  assert.equal(planStatus(planRow({ status: 'needs_review' })), null)
  assert.equal(planStatus(planRow({ nextInstallmentCents: null })), null)
  assert.equal(planStatus(planRow({ status: 'paid', balanceCents: 0, paidThisMonthCents: null })), null)
})

test('planStatus: the report\'s own Status wins over the figures', () => {
  // Marked Paid by hand with $0 this month (paid early): received, not "not received".
  assert.equal(planStatus(planRow({ status: 'unpaid', monthStatus: 'paid', nextInstallmentDate: '2027-01-15' })), 'paid')
  assert.equal(planStatus(planRow({ monthStatus: 'paid' })), 'paid')
  assert.equal(planStatus(planRow({ status: 'unpaid', paidThisMonthCents: 50000, monthStatus: 'outstanding' })), 'outstanding')
  assert.equal(planStatus(planRow({ monthStatus: 'partial' })), 'partial')
  assert.equal(planStatus(planRow({ monthStatus: 'pending' })), null)
  // Agreeing, or absent: as before.
  assert.equal(planStatus(planRow({ monthStatus: 'outstanding' })), 'outstanding')
  assert.equal(planStatus(planRow({ monthStatus: null })), 'outstanding')
  // Never past what the invoice itself allows.
  assert.equal(planStatus(planRow({ status: 'needs_review', monthStatus: 'paid' })), null)
  assert.equal(planStatus(planRow({ status: 'paid', balanceCents: 0, monthStatus: 'paid', paidThisMonthCents: 50000 })), 'completed')
})

test('status rules: a client the report marks Paid gets "received", and no "not received" from either kind of rule', () => {
  const inv = planRow({ id: 9, clientId: 9, externalInvoiceId: 'V', status: 'unpaid', monthStatus: 'paid', nextInstallmentDate: '2027-01-15' })
  const contacts = new Map([[9, contact()]])
  for (const today of [DEC17, '2026-12-18', '2026-12-22']) {
    const r = run({ invoices: [inv], contacts, rules: [...STATUS_RULES, OVERDUE_3], today })
    assert.deepEqual(r.candidates.map((c) => [c.ruleKey, c.templateKey]), [['status_paid', 'payment_received']], today)
  }
})

test('status rules draft every completed, paid, partial and outstanding client the day the report says so', () => {
  const invoices = [
    planRow({ id: 1, clientId: 1, externalInvoiceId: 'A', status: 'paid', balanceCents: 0, paidThisMonthCents: 50000 }),
    planRow({ id: 2, clientId: 2, externalInvoiceId: 'B', status: 'unpaid', paidThisMonthCents: 50000, nextInstallmentDate: '2027-01-15' }),
    planRow({ id: 3, clientId: 3, externalInvoiceId: 'C', paidThisMonthCents: 20000 }),
    planRow({ id: 4, clientId: 4, externalInvoiceId: 'D' }),
    planRow({ id: 5, clientId: 5, externalInvoiceId: 'E', status: 'unpaid', nextInstallmentDate: '2026-12-28', monthDueDate: '2026-12-28' }),
  ]
  const contacts = new Map([1, 2, 3, 4, 5].map((id) => [id, contact()]))
  const r = run({ invoices, contacts, rules: STATUS_RULES, today: DEC17 })
  assert.deepEqual(r.candidates.map((c) => [c.externalInvoiceId, c.ruleKey, c.templateKey, c.obligationKey]), [
    ['A', 'status_completed', 'payment_plan_completed', 'A@plan'],
    ['B', 'status_paid', 'payment_received', 'B@2026-12'],
    ['C', 'status_partial', 'payment_partial', 'C@2026-12'],
    ['D', 'status_outstanding', 'payment_overdue', 'D@2026-12'],
  ])
  // The due date still fills the message's {{1}}: this month's installment.
  const d = r.candidates[3]
  assert.equal(d.dueDate, '2026-12-15')
  assert.deepEqual(d.params, { clientFirstName: 'Juan', amountDue: '$500.00', dueDate: '15 de diciembre de 2026' })
  assert.equal(r.candidates[1].dueDate, '2026-12-15') // paid: the installment it paid, not next month's
  assert.equal(r.candidates[0].params.amountDue, null)
  assert.deepEqual(r.suppressed, [])
})

test('status rules: once per installment (and once per plan for completed), with the usual checks', () => {
  const out = planRow()
  assert.deepEqual(keys(run({ invoices: [out], rules: [S_OUTSTANDING], today: DEC17, existing: [{ obligationKey: 'INV-1@2026-12', ruleKey: 'status_outstanding', state: 'sent' }] })), [])
  // Next month is a new installment.
  const jan = planRow({ monthDueDate: '2027-01-15', nextInstallmentDate: '2027-01-15', reportDate: '2027-01-17' })
  assert.deepEqual(keys(run({ invoices: [jan], rules: [S_OUTSTANDING], today: '2027-01-17', existing: [{ obligationKey: 'INV-1@2026-12', ruleKey: 'status_outstanding', state: 'sent' }] })), ['status_outstanding'])
  // Completed: thanked once, however many monthly reports still list them.
  const done = planRow({ status: 'paid', balanceCents: 0, paidThisMonthCents: 0, monthDueDate: '2027-01-15', reportDate: '2027-01-17' })
  assert.deepEqual(reasons(run({ invoices: [done], rules: [S_COMPLETED], today: '2027-01-17', existing: [{ obligationKey: 'INV-1@plan', ruleKey: 'status_completed', state: 'sent' }] })), ['already_handled'])
  // The usual reasons, reported only for the status the client is in.
  assert.deepEqual(reasons(run({ invoices: [out], rules: [{ ...S_OUTSTANDING, enabled: false }, S_PAID], today: DEC17 })), ['rule_disabled'])
  assert.deepEqual(reasons(run({ invoices: [out], rules: [S_OUTSTANDING], today: '2026-12-28' })), ['stale'])
  assert.deepEqual(reasons(run({ invoices: [{ ...out, notInLatestReport: true }], rules: [S_OUTSTANDING], today: DEC17 })), ['not_in_latest_report'])
  assert.deepEqual(reasons(run({ invoices: [out], contacts: new Map(), rules: [S_OUTSTANDING], today: DEC17 })), ['no_contact'])
  assert.deepEqual(reasons(run({ invoices: [out], contacts: new Map([[7, contact({ optedInAt: null })]]), rules: [S_OUTSTANDING], today: DEC17 })), ['no_opt_in'])
  assert.deepEqual(reasons(run({ invoices: [{ ...out, autopay: true }], rules: [{ ...S_OUTSTANDING, autopayAction: 'skip' }], today: DEC17 })), ['autopay'])
})

test('one "not received" per installment: a status message and the overdue rules never both go out', () => {
  const out = planRow()
  // The report came first: overdue_3 on the 18th is covered by it.
  const later = run({ invoices: [out], rules: [S_OUTSTANDING, OVERDUE_3], today: '2026-12-18', existing: [{ obligationKey: 'INV-1@2026-12', ruleKey: 'status_outstanding', state: 'approved' }] })
  assert.deepEqual(keys(later), [])
  assert.deepEqual(later.suppressed.map((s) => [s.ruleKey, s.reason, s.detail ?? null]), [
    ['status_outstanding', 'already_handled', null], ['overdue_3', 'already_handled', 'covered by status_outstanding'],
  ])
  // Both due on the same day: the status message goes, the overdue one waits on it.
  assert.deepEqual(keys(run({ invoices: [out], rules: [S_OUTSTANDING, OVERDUE_3], today: '2026-12-18' })), ['status_outstanding'])
  // An overdue reminder already went: the report's "not received" is not repeated.
  const first = run({ invoices: [out], rules: [S_OUTSTANDING, OVERDUE_3], today: DEC17, existing: [{ obligationKey: 'INV-1@2026-12-15', ruleKey: 'overdue_3', state: 'sent' }] })
  assert.deepEqual(first.suppressed.map((s) => [s.reason, s.detail]), [['already_handled', 'covered by overdue_3']])
  // A cancelled one covers nothing, and the date rules' own stages are untouched.
  assert.deepEqual(keys(run({ invoices: [out], rules: [OVERDUE_3], today: '2026-12-18', existing: [{ obligationKey: 'INV-1@2026-12', ruleKey: 'status_outstanding', state: 'cancelled' }] })), ['overdue_3'])
  assert.deepEqual(keys(run({ invoices: [{ ...out, paidThisMonthCents: null }], rules: [OVERDUE_7], today: '2026-12-22', existing: [{ obligationKey: 'INV-1@2026-12-15', ruleKey: 'overdue_3', state: 'sent' }] })), ['overdue_7'])
})

test('cancellation of a status message follows the newest report', () => {
  const pending = (ruleKey, key = 'INV-1@2026-12', templateKey = 'payment_overdue') => ({ obligationKey: key, ruleKey, state: 'draft', templateKey })
  const opts = (r) => ({ today: DEC17, rule: r })
  const paid = planRow({ status: 'unpaid', paidThisMonthCents: 50000, nextInstallmentDate: '2027-01-15' })
  assert.equal(cancellationReason(pending('status_outstanding'), planRow(), contact(), opts(S_OUTSTANDING)), null)
  assert.equal(cancellationReason(pending('status_outstanding'), paid, contact(), opts(S_OUTSTANDING)), 'settled')
  assert.equal(cancellationReason(pending('status_outstanding'), planRow({ paidThisMonthCents: 20000 }), contact(), opts(S_OUTSTANDING)), 'status_changed')
  // A thank-you is not "settled" by the payment it thanks for.
  assert.equal(cancellationReason(pending('status_paid', 'INV-1@2026-12', 'payment_received'), paid, contact(), opts(S_PAID)), null)
  assert.equal(cancellationReason(pending('status_completed', 'INV-1@plan', 'payment_plan_completed'), planRow({ status: 'paid', balanceCents: 0 }), contact(), opts(S_COMPLETED)), null)
  // Next month's report: last month's unsent message is out of date.
  const jan = planRow({ monthDueDate: '2027-01-15', nextInstallmentDate: '2027-01-15', reportDate: '2027-01-17' })
  assert.equal(cancellationReason(pending('status_outstanding'), jan, contact(), { today: '2027-01-17', rule: S_OUTSTANDING }), 'status_changed')
  assert.equal(cancellationReason(pending('status_outstanding'), planRow(), contact({ optedOutAt: '2026-12-01T00:00:00Z' }), opts(S_OUTSTANDING)), 'opted_out')
  assert.equal(cancellationReason(pending('status_outstanding'), planRow(), contact(), { today: '2026-12-28', rule: S_OUTSTANDING }), 'stale')
  assert.equal(cancellationReason(pending('status_outstanding'), planRow({ status: 'void' }), contact(), opts(S_OUTSTANDING)), 'void')
})
