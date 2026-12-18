// Payment-reminder engine (Milestone D). Pure: no I/O, no clock reads, no
// randomness. The service layer passes everything in, including `today`.
// Shapes, states and reason codes live in reminderModel.js.
//
// What this decides:
//   - which (invoice, rule) pairs become reminder candidates today, and why
//     the others that were due today did not (evaluateReminders)
//   - the exact WhatsApp template parameters and preview text (renderMessage)
//   - whether a pending reminder must be cancelled (cancellationReason)
//   - whether the firm's sending window is open now (sendingWindow)
//
// Dates are 'YYYY-MM-DD' strings in the firm's calendar, compared as calendar
// days via Date.UTC so no time zone can shift them.

import { TRANSITIONS, PENDING_STATES, SUPPRESSION_REASONS, CANCEL_REASONS, obligationKey } from './reminderModel.js'
import { formatCents } from './money.js'
import { phoneDigits } from '../utils/phone.js'

/**
 * Catch-up grace. A rule's day is due − N (before_due) or due + N (after_due).
 * If the evaluation did not run on that exact day (server down, weekend job
 * skipped), the rule still fires on any of the next GRACE_DAYS days. Limits:
 *   - a before_due rule never fires after the due date itself;
 *   - an earlier stage never fires once a later stage of the same trigger and
 *     action exists for the obligation (in `existing`, or firing in this run).
 * Idempotency comes from `existing`, not from the grace: the service must
 * record every generated reminder so the next day's run sees it.
 */
export const GRACE_DAYS = 2

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const DAY_MS = 86400000

function toUtcMs(s) {
  const m = DATE_RE.exec(String(s ?? ''))
  if (!m) throw new TypeError(`Expected a 'YYYY-MM-DD' date, got ${JSON.stringify(s)}`)
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const ms = Date.UTC(y, mo - 1, d)
  const back = new Date(ms)
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) {
    throw new TypeError(`Impossible date ${JSON.stringify(s)}`)
  }
  return ms
}

/** Calendar days from a to b (positive when b is later). */
export function daysBetween(a, b) {
  return Math.round((toUtcMs(b) - toUtcMs(a)) / DAY_MS)
}

/** 'YYYY-MM-DD' plus n calendar days. */
export function addDays(date, n) {
  return new Date(toUtcMs(date) + n * DAY_MS).toISOString().slice(0, 10)
}

/**
 * The date a reminder is about. On a payment plan (plan text or a next
 * installment date present) it is the next installment, and null when the
 * plan gives none; otherwise the invoice due date. Mirrors reconcile.js
 * deriveStatus so status and reminders agree on what "due" means.
 */
export function relevantDueDate(invoice) {
  if (onPaymentPlan(invoice)) return invoice.nextInstallmentDate || null
  return invoice.dueDate || null
}

/**
 * The amount a reminder quotes. On a payment plan it is the next installment,
 * capped at the balance so a short final installment is quoted as what is
 * left, and null when the plan gives no amount (quoting the whole balance to
 * someone paying monthly would be wrong). Otherwise the invoice balance.
 */
export function amountDueCents(invoice) {
  if (!onPaymentPlan(invoice)) return invoice.balanceCents
  const installment = invoice.nextInstallmentCents
  if (installment == null || installment <= 0) return null
  return Math.min(installment, invoice.balanceCents)
}

function onPaymentPlan(invoice) {
  return Boolean(invoice.paymentPlanText) || invoice.nextInstallmentDate != null
}

/**
 * Where a client stands this month, by the latest monthly payment-plan report
 * (the firm's own statuses on that report):
 *   completed    nothing left to pay
 *   paid         paid this month's installment in full
 *   partial      paid part of it, and the due date had passed on the report's date
 *   outstanding  paid nothing, and the due date had passed on the report's date
 * null otherwise: still pending (due date not reached), or not from such a
 * report (no "Paid This Month" or due day), or nothing reliable to go on.
 * Judged on the report's date, not today's: the report is the evidence, and
 * it says nothing about payments made since. The report's own Status column
 * (invoice.monthStatus) wins over the figures when it is there.
 */
export function planStatus(invoice) {
  if (invoice.paidThisMonthCents == null || !invoice.monthDueDate || !invoice.reportDate) return null
  if (invoice.status === 'paid' && invoice.balanceCents === 0) return 'completed'
  if (!['unpaid', 'partial', 'overdue'].includes(invoice.status) || !(invoice.balanceCents > 0)) return null
  // The report's own Status, when it has one, decides: staff set it by hand
  // when the figures are wrong for the month (paid early, paid elsewhere).
  // The importer keeps 'completed' only with nothing left, which ends above.
  const reported = invoice.monthStatus
  if (reported === 'paid' || reported === 'partial' || reported === 'outstanding') return reported
  if (reported === 'pending' || reported === 'completed') return null
  const installment = invoice.nextInstallmentCents
  if (installment == null || installment <= 0) return null
  if (invoice.paidThisMonthCents >= installment) return 'paid'
  if (invoice.monthDueDate >= invoice.reportDate) return null
  return invoice.paidThisMonthCents > 0 ? 'partial' : 'outstanding'
}

/**
 * What a status message is about: this month's installment ('3354@2026-12'),
 * or for a completed plan the plan itself ('3354@plan'), so a client is
 * thanked for finishing once, however many reports still list them.
 */
export function statusObligationKey(invoice, status) {
  return obligationKey(invoice.externalInvoiceId, status === 'completed' ? 'plan' : invoice.monthDueDate.slice(0, 7))
}

/** '3354|2026-12' from '3354@2026-12' or '3354@2026-12-15'; null for '3354@plan'. */
function installmentOf(key) {
  const at = String(key ?? '').lastIndexOf('@')
  const month = String(key).slice(at + 1, at + 8)
  return at > 0 && /^\d{4}-\d{2}$/.test(month) ? `${String(key).slice(0, at)}|${month}` : null
}

/**
 * Rules that tell a client this month's payment did not (fully) arrive. A
 * client gets that from one kind of rule per installment: the status message
 * the report prompted, or the date-based overdue messages, not both.
 */
const isStatusNotReceived = (rule) => rule.trigger === 'status' && (rule.planStatus === 'outstanding' || rule.planStatus === 'partial')
const isDateNotReceived = (rule) => rule.trigger === 'after_due' && rule.action === 'whatsapp'

const MONTHS_ES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre']
const MONTHS_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

/** es: '5 de noviembre de 2026'; en: 'November 5, 2026'. */
export function formatDueDate(date, language) {
  toUtcMs(date)
  const [y, m, d] = date.split('-').map(Number)
  if (language === 'en') return `${MONTHS_EN[m - 1]} ${d}, ${y}`
  return `${d} de ${MONTHS_ES[m - 1]} de ${y}`
}

const SUPPORTED_LANGUAGES = ['es', 'en']
const languageOf = (contact) => (SUPPORTED_LANGUAGES.includes(contact?.language) ? contact.language : 'es')

const timeOf = (iso) => {
  if (iso == null) return null
  const t = Date.parse(iso)
  return Number.isNaN(t) ? null : t
}

/**
 * Opted out = an opt-out timestamp later than the latest opt-in (or with no
 * opt-in at all). Opting in again after an opt-out restores consent.
 * An unparseable opt-out timestamp counts as opted out (fail closed).
 */
/**
 * The template a messaging rule sends for this invoice, or null when the
 * rule sends a client on autopay nothing. Only a report that says Yes counts
 * as autopay: an invoice the report says nothing about gets the rule's own
 * message.
 */
export function templateFor(rule, invoice) {
  if (rule.action === 'staff_followup') return null
  if (invoice?.autopay !== true) return rule.templateKey
  if (rule.autopayAction === 'skip') return null
  if (rule.autopayAction === 'template' && rule.autopayTemplateKey) return rule.autopayTemplateKey
  return rule.templateKey
}

function isOptedOut(contact) {
  if (!contact || contact.optedOutAt == null) return false
  const out = timeOf(contact.optedOutAt)
  const inn = timeOf(contact.optedInAt)
  if (out == null || inn == null) return true
  return out >= inn
}

function hasOptIn(contact) {
  return Boolean(contact) && timeOf(contact.optedInAt) != null
}

/**
 * Consent to message this contact: a recorded opt-in, or the firm's policy
 * (consent taken on intake forms and payment plan agreements) when it is on.
 * Never decides opt-outs: isOptedOut is checked first and always wins, so
 * turning the policy on does not reach anyone who replied STOP.
 */
function hasConsent(contact, firmConsent) {
  return hasOptIn(contact) || Boolean(firmConsent)
}

/** What a reminder's consent rests on, kept with the reminder. */
function consentBasisOf(contact, firmConsent) {
  if (hasOptIn(contact)) return contact.optInSource ? `Opt-in: ${contact.optInSource}` : 'Recorded opt-in'
  return firmConsent ? `Firm policy: ${firmConsent.basis}` : null
}

/**
 * Status as of `today`. The stored status was derived at import time; an
 * unpaid/partial invoice whose relevant due date has since passed is overdue
 * by the same rule reconcile.js uses (relevantDue < asOfDate).
 */
function effectiveStatus(invoice, due, today) {
  if ((invoice.status === 'unpaid' || invoice.status === 'partial') && due && due < today) return 'overdue'
  return invoice.status
}

/** The day a rule fires for a given due date. */
const fireDayOf = (rule, due) => addDays(due, rule.trigger === 'before_due' ? -rule.days : rule.days)

/** Is today inside the rule's day + grace (and, for before_due, not past due)? */
function inWindow(rule, due, today) {
  const lag = daysBetween(fireDayOf(rule, due), today)
  if (lag < 0 || lag > GRACE_DAYS) return false
  if (rule.trigger === 'before_due' && today > due) return false
  return true
}

/** True when `later` is a later stage than `earlier` (same trigger and action). */
function isLaterStage(later, earlier) {
  if (later.key === earlier.key || later.trigger !== earlier.trigger || later.action !== earlier.action) return false
  return later.trigger === 'before_due' ? later.days < earlier.days : later.days > earlier.days
}

/**
 * Decide today's reminder candidates.
 *
 * Suppression precedence for one (invoice, rule) whose day (incl. grace) is
 * today — the first match is reported:
 *   rule_disabled, void, paid, needs_review, no_balance, not_in_latest_report,
 *   stale, no_contact, opted_out, no_opt_in, already_handled.
 * staff_followup rules skip the messaging checks (contact, opt-out,
 * opt-in): they create a task for staff, not a message. The eImmigration
 * report is the only source: no other system has to know the client.
 * no_due_date is reported once per open invoice (ruleKey null), because
 * without a due date no rule has a day.
 * Status rules (trigger 'status') ignore the day: each fires once per client
 * and installment when planStatus matches its planStatus, with the
 * not_in_latest_report, stale and messaging checks above. A client gets one
 * "not received" message per installment, from a status rule or from the
 * after_due WhatsApp rules, whichever came first (already_handled, with a
 * "covered by" detail, for the other).
 * A status that does not fit the trigger (after_due needs 'overdue',
 * before_due needs 'unpaid'/'partial') produces nothing and no entry: it is
 * not a reminder that "would have been due today".
 *
 * @returns {{ candidates: object[], suppressed: object[] }}
 */
export function evaluateReminders({ invoices, contacts, rules, existing = [], today, staleAfterDays = 10, firmConsent = null }) {
  toUtcMs(today)
  const handled = new Set(existing.map((r) => `${r.obligationKey}|${r.ruleKey}`))
  const rulesByKey = new Map(rules.map((r) => [r.key, r]))
  const existingRulesByObligation = new Map()
  for (const r of existing) {
    const rule = rulesByKey.get(r.ruleKey)
    if (!rule) continue
    if (!existingRulesByObligation.has(r.obligationKey)) existingRulesByObligation.set(r.obligationKey, [])
    existingRulesByObligation.get(r.obligationKey).push(rule)
  }
  const staleBefore = addDays(today, -staleAfterDays)
  // Installments that already have a "not received" message of each kind
  // (one nobody cancelled), so the other kind does not repeat it.
  const notReceived = { status: new Map(), date: new Map() }
  for (const r of existing) {
    const rule = rulesByKey.get(r.ruleKey)
    const inst = installmentOf(r.obligationKey)
    if (!rule || !inst || r.state === 'cancelled') continue
    if (isStatusNotReceived(rule)) notReceived.status.set(inst, rule.key)
    else if (isDateNotReceived(rule)) notReceived.date.set(inst, rule.key)
  }
  const statusRules = rules.filter((r) => r.trigger === 'status')
  const dateRules = rules.filter((r) => r.trigger !== 'status')

  const candidates = []
  const suppressed = []

  for (const inv of invoices) {
    const base = { invoiceId: inv.id, externalInvoiceId: inv.externalInvoiceId, clientId: inv.clientId }

    // Status rules first: one message per status per installment, as soon as
    // the report shows it, whatever the day.
    const standing = planStatus(inv)
    for (const rule of standing ? statusRules : []) {
      if (rule.planStatus !== standing) continue
      const key = statusObligationKey(inv, standing)
      const inst = installmentOf(key)
      const contact = contacts.get(inv.clientId) || null
      let reason = null
      let detail
      if (!rule.enabled) reason = 'rule_disabled'
      else if (inv.notInLatestReport) reason = 'not_in_latest_report'
      else if (inv.reportDate < staleBefore) reason = 'stale'
      else if (!contact || !normalizePhone(contact.phone)) reason = 'no_contact'
      else if (isOptedOut(contact)) reason = 'opted_out'
      else if (!hasConsent(contact, firmConsent)) reason = 'no_opt_in'
      else if (templateFor(rule, inv) === null) reason = 'autopay'
      else if (handled.has(`${key}|${rule.key}`)) reason = 'already_handled'
      else if (isStatusNotReceived(rule) && inst && notReceived.date.has(inst)) {
        reason = 'already_handled'
        detail = `covered by ${notReceived.date.get(inst)}`
      }
      if (reason) {
        suppressed.push({ ...base, obligationKey: key, ruleKey: rule.key, reason, ...(detail ? { detail } : {}) })
        continue
      }
      if (isStatusNotReceived(rule) && inst) notReceived.status.set(inst, rule.key)
      const language = languageOf(contact)
      const amount = standing === 'completed' ? null : amountDueCents(inv)
      candidates.push({
        ...base,
        obligationKey: key,
        ruleKey: rule.key,
        action: 'whatsapp',
        templateKey: templateFor(rule, inv),
        language,
        // This month's installment date: the {{1}} of any message that quotes one.
        dueDate: inv.monthDueDate,
        balanceCents: inv.balanceCents,
        consentBasis: consentBasisOf(contact, firmConsent),
        params: {
          clientFirstName: contact.firstName ? String(contact.firstName).trim() || null : null,
          amountDue: amount ? formatCents(amount) : null,
          dueDate: formatDueDate(inv.monthDueDate, language),
        },
      })
    }

    const due = relevantDueDate(inv)
    const open = inv.status !== 'void' && inv.status !== 'paid' && inv.status !== 'needs_review' && inv.balanceCents > 0

    if (!due) {
      if (open) suppressed.push({ ...base, obligationKey: null, ruleKey: null, reason: 'no_due_date' })
      continue
    }

    const key = obligationKey(inv.externalInvoiceId, due)
    const status = effectiveStatus(inv, due, today)
    const contact = contacts.get(inv.clientId) || null
    const firing = []

    for (const rule of dateRules) {
      if (!inWindow(rule, due, today)) continue
      const messaging = rule.action !== 'staff_followup'
      let reason = null
      if (!rule.enabled) reason = 'rule_disabled'
      else if (inv.status === 'void') reason = 'void'
      else if (inv.status === 'paid') reason = 'paid'
      else if (inv.status === 'needs_review') reason = 'needs_review'
      else if (inv.balanceCents == null || inv.balanceCents <= 0) reason = 'no_balance'
      else if (rule.trigger === 'after_due' && status !== 'overdue') continue
      else if (rule.trigger === 'before_due' && status !== 'unpaid' && status !== 'partial') continue
      else if (inv.notInLatestReport) reason = 'not_in_latest_report'
      else if (!inv.reportDate || inv.reportDate < staleBefore) reason = 'stale'
      else if (messaging && amountDueCents(inv) == null) reason = 'no_installment_amount'
      else if (messaging && (!contact || !normalizePhone(contact.phone))) reason = 'no_contact'
      else if (messaging && isOptedOut(contact)) reason = 'opted_out'
      else if (messaging && !hasConsent(contact, firmConsent)) reason = 'no_opt_in'
      else if (messaging && templateFor(rule, inv) === null) reason = 'autopay'
      else if (handled.has(`${key}|${rule.key}`)) reason = 'already_handled'
      else if (isDateNotReceived(rule) && notReceived.status.has(installmentOf(key))) {
        suppressed.push({ ...base, obligationKey: key, ruleKey: rule.key, reason: 'already_handled', detail: `covered by ${notReceived.status.get(installmentOf(key))}` })
        continue
      }
      else {
        const later = (existingRulesByObligation.get(key) || []).find((r) => isLaterStage(r, rule))
        if (later) {
          suppressed.push({ ...base, obligationKey: key, ruleKey: rule.key, reason: 'already_handled', detail: `superseded by ${later.key}` })
          continue
        }
      }
      if (reason) {
        suppressed.push({ ...base, obligationKey: key, ruleKey: rule.key, reason })
        continue
      }
      firing.push(rule)
    }

    for (const rule of firing) {
      const later = firing.find((r) => isLaterStage(r, rule))
      if (later) {
        suppressed.push({ ...base, obligationKey: key, ruleKey: rule.key, reason: 'already_handled', detail: `superseded by ${later.key}` })
        continue
      }
      const language = languageOf(contact)
      const isMessage = rule.action !== 'staff_followup'
      candidates.push({
        ...base,
        obligationKey: key,
        ruleKey: rule.key,
        action: isMessage ? 'whatsapp' : 'staff_followup',
        templateKey: isMessage ? templateFor(rule, inv) : null,
        language,
        dueDate: due,
        balanceCents: inv.balanceCents,
        consentBasis: isMessage ? consentBasisOf(contact, firmConsent) : null,
        params: isMessage
          ? {
              clientFirstName: contact.firstName ? String(contact.firstName).trim() || null : null,
              amountDue: formatCents(amountDueCents(inv)),
              dueDate: formatDueDate(due, language),
            }
          : null,
      })
    }
  }

  for (const s of suppressed) {
    if (!(s.reason in SUPPRESSION_REASONS)) throw new Error(`Unknown suppression reason ${s.reason}`)
  }
  return { candidates, suppressed }
}

/**
 * Render a template for one language. Unknown or missing language falls back
 * to 'es' (the firm's primary audience) and says so with fallback: true.
 * Only values named in template.params are used, in that order. A missing or
 * blank value throws: a half-filled message must never reach a client.
 * Whitespace runs (incl. newlines) collapse to one space, as WhatsApp rejects
 * newlines and long space runs inside template parameters.
 */
export function renderMessage(template, language, params) {
  const lang = template.languages?.[language] ? language : 'es'
  const variant = template.languages?.[lang]
  if (!variant) throw new Error(`Template ${template.key} has no '${language}' or 'es' version`)
  const bodyParams = template.params.map((name) => {
    const v = params?.[name]
    const s = v == null ? '' : String(v).replace(/\s+/g, ' ').trim()
    if (!s) throw new Error(`Template ${template.key}: missing value for '${name}'`)
    return s
  })
  const preview = variant.body.replace(/\{\{(\d+)\}\}/g, (_, n) => {
    const v = bodyParams[Number(n) - 1]
    if (v === undefined) throw new Error(`Template ${template.key} (${lang}) uses {{${n}}} but declares ${bodyParams.length} params`)
    return v
  })
  return { metaName: template.metaName, languageCode: variant.code, language: lang, fallback: lang !== language, bodyParams, preview }
}

/**
 * Should this pending reminder be cancelled now? Returns a CANCEL_REASONS
 * code or null. Non-pending reminders (sent, failed, …) always return null.
 *
 * Precedence (first match wins), most informative for staff first:
 *   void          invoice voided (or no longer present at all)
 *   needs_review  invoice now needs review (checked before settled: a zero
 *                 balance under review is not a confirmed payment)
 *   settled       status paid, or balance exactly 0
 *   no_balance    balance unknown or negative
 *   due_date_changed  the obligation moved (new installment / new date)
 *   opted_out     opted out, or no usable contact / opt-in any more
 *   stale         report older than staleAfterDays, or invoice absent from
 *                 the latest full report
 * settled precedes due_date_changed: paying an installment usually moves the
 * next installment date, and "paid" is the truth staff need to see.
 */
export function cancellationReason(reminder, invoice, contact, { today, staleAfterDays = 10, firmConsent = null, rule = null } = {}) {
  if (!PENDING_STATES.includes(reminder.state)) return null
  if (rule?.trigger === 'status') return statusCancellationReason(reminder, invoice, contact, rule, { today, staleAfterDays, firmConsent })
  let reason = null
  if (!invoice || invoice.status === 'void') reason = 'void'
  else if (invoice.status === 'needs_review') reason = 'needs_review'
  else if (invoice.status === 'paid' || invoice.balanceCents === 0) reason = 'settled'
  else if (invoice.balanceCents == null || invoice.balanceCents < 0) reason = 'no_balance'
  else if (reminder.obligationKey !== obligationKey(invoice.externalInvoiceId, relevantDueDate(invoice))) reason = 'due_date_changed'
  else if (!contact || !normalizePhone(contact.phone) || !hasConsent(contact, firmConsent) || isOptedOut(contact)) reason = 'opted_out'
  else if (invoice.notInLatestReport || !invoice.reportDate || invoice.reportDate < addDays(today, -staleAfterDays)) reason = 'stale'
  // Drafted before the client's autopay (or the rule's autopay setting)
  // changed: the message it holds is no longer the one they should get.
  else if (rule && reminder.templateKey && templateFor(rule, invoice) !== reminder.templateKey) reason = 'autopay_changed'
  if (reason && !(reason in CANCEL_REASONS)) throw new Error(`Unknown cancel reason ${reason}`)
  return reason
}

/**
 * cancellationReason for a status message. It stands while the latest report
 * still shows the client in the status it was drafted for, for the same
 * installment. A paid or finished plan is no reason to cancel a thank-you,
 * only a "not received" one (settled); any other move is status_changed.
 */
function statusCancellationReason(reminder, invoice, contact, rule, { today, staleAfterDays, firmConsent }) {
  let reason = null
  if (!invoice || invoice.status === 'void') reason = 'void'
  else if (invoice.status === 'needs_review') reason = 'needs_review'
  else {
    const now = planStatus(invoice)
    if (now !== rule.planStatus || reminder.obligationKey !== statusObligationKey(invoice, now)) {
      reason = (now === 'paid' || now === 'completed') && isStatusNotReceived(rule) ? 'settled' : 'status_changed'
    } else if (!contact || !normalizePhone(contact.phone) || !hasConsent(contact, firmConsent) || isOptedOut(contact)) reason = 'opted_out'
    else if (invoice.notInLatestReport || !invoice.reportDate || invoice.reportDate < addDays(today, -staleAfterDays)) reason = 'stale'
    else if (reminder.templateKey && templateFor(rule, invoice) !== reminder.templateKey) reason = 'autopay_changed'
  }
  if (reason && !(reason in CANCEL_REASONS)) throw new Error(`Unknown cancel reason ${reason}`)
  return reason
}

const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
const formatters = new Map()
function formatterFor(timeZone) {
  if (!formatters.has(timeZone)) {
    formatters.set(timeZone, new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', weekday: 'short',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    }))
  }
  return formatters.get(timeZone)
}

function localParts(ms, timeZone) {
  const p = Object.fromEntries(formatterFor(timeZone).formatToParts(new Date(ms)).map((x) => [x.type, x.value]))
  return { y: +p.year, m: +p.month, d: +p.day, hour: +p.hour, minute: +p.minute, second: +p.second, weekday: WEEKDAYS[p.weekday] }
}

/** UTC ms of a wall-clock time in a zone (two passes settle DST offsets). */
function zonedToUtc(y, m, d, hour, timeZone) {
  const wall = Date.UTC(y, m - 1, d, hour)
  let guess = wall
  for (let i = 0; i < 2; i++) {
    const p = localParts(guess, timeZone)
    const offset = Date.UTC(p.y, p.m - 1, p.d, p.hour, p.minute, p.second) - guess
    guess = wall - offset
  }
  return guess
}

/**
 * Is the firm's sending window open at nowIso? Window: local [startHour,
 * endHour) on the given weekdays (0 = Sunday … 6 = Saturday) in timeZone.
 * nextOpenAt is nowIso (normalised) when open, else the next opening instant.
 * Holidays are out of scope: the service or staff must hold reminders then.
 */
export function sendingWindow(nowIso, { timeZone = 'America/Chicago', days = [1, 2, 3, 4, 5], startHour = 9, endHour = 18 } = {}) {
  const now = Date.parse(nowIso)
  if (Number.isNaN(now)) throw new TypeError(`Invalid instant ${JSON.stringify(nowIso)}`)
  if (!days.length || !(startHour < endHour)) throw new RangeError('Sending window has no open hours')
  const p = localParts(now, timeZone)
  const open = days.includes(p.weekday) && p.hour >= startHour && p.hour < endHour
  if (open) return { open: true, nextOpenAt: new Date(now).toISOString() }
  const todayLocal = Date.UTC(p.y, p.m - 1, p.d)
  for (let i = 0; i <= 7; i++) {
    if (i === 0 && p.hour >= startHour) continue
    const dt = new Date(todayLocal + i * DAY_MS)
    if (!days.includes(dt.getUTCDay())) continue
    const at = zonedToUtc(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate(), startHour, timeZone)
    return { open: false, nextOpenAt: new Date(at).toISOString() }
  }
  throw new RangeError('No opening found within a week')
}

/** Throws on any transition not listed in TRANSITIONS. */
export function assertTransition(from, to) {
  if (!TRANSITIONS[from]?.includes(to)) throw new Error(`Illegal reminder transition ${from} → ${to}`)
  return true
}

/** E.164 digits (no '+'), or null: the server's one set of phone rules (utils/phone.js). */
export function normalizePhone(raw, defaultCountry = '1') {
  return phoneDigits(raw, { defaultCountry })
}

export default {
  GRACE_DAYS, daysBetween, addDays, relevantDueDate, planStatus, statusObligationKey, formatDueDate, evaluateReminders,
  renderMessage, cancellationReason, sendingWindow, assertTransition, normalizePhone,
}
