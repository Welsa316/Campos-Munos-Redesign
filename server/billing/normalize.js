// Turn a ParsedTable plus a confirmed ColumnMapping into NormalizedInvoice /
// NormalizedPayment records (see ./model.js). Nothing here fixes data: every
// parse failure, contradiction or ambiguity becomes a RowIssue for staff, and
// the stated values are kept as the source gave them.
//
// Row routing:
//   payment_transactions          every row is a payment
//   invoice_summary, outstanding_only  every row is an invoice
//   mixed  a row is a PAYMENT row when it has a value in paymentAmount,
//          paymentDate or externalPaymentId AND no value in totalAmount,
//          paidAmount or balanceAmount. Every other row is an invoice row (a
//          row with both gets a 'payment_values_ignored' warning).
// Fully blank rows are skipped (counted in skippedBlankRows).

import { REPORT_TYPES } from './model.js'
import { parseMoneyToCents, formatCents } from './money.js'
import { parseDate, daysInMonth } from './dates.js'
import { normalizePhone } from './reminders.js'

const STATUS_HINTS = {
  void: ['void', 'voided', 'cancelled', 'canceled', 'anulada', 'anulado', 'cancelada', 'cancelado'],
  paid: ['paid', 'paid in full', 'fully paid', 'pagada', 'pagado', 'pagada en su totalidad', 'pagado en su totalidad'],
  open: [
    'open', 'unpaid', 'partial', 'partially paid', 'part paid', 'overdue', 'past due', 'due', 'outstanding',
    'pendiente', 'vencida', 'vencido', 'parcial', 'parcialmente pagada', 'pagada parcialmente', 'abierta', 'no pagada',
  ],
}

const PAYMENT_TYPE_WORDS = {
  payment: ['payment', 'pago', 'payment received', 'pago recibido', 'abono'],
  credit: ['credit', 'credito', 'credit memo', 'nota de credito'],
  adjustment: ['adjustment', 'ajuste', 'write off', 'writeoff', 'write-off', 'castigo'],
  refund: ['refund', 'reembolso', 'devolucion'],
}

/** Lowercase, strip accents, collapse punctuation/space. */
function plain(s) {
  return String(s).normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9-]+/g, ' ').trim()
}

const STATUS_LOOKUP = new Map()
for (const [hint, words] of Object.entries(STATUS_HINTS)) for (const w of words) STATUS_LOOKUP.set(plain(w), hint)
const TYPE_LOOKUP = new Map()
for (const [type, words] of Object.entries(PAYMENT_TYPE_WORDS)) for (const w of words) TYPE_LOOKUP.set(plain(w), type)

/** @returns {'void'|'paid'|'open'|null} */
export function statusHintFrom(text) {
  if (text === null || text === undefined || String(text).trim() === '') return null
  return STATUS_LOOKUP.get(plain(text)) || null
}

/** @returns {'payment'|'credit'|'adjustment'|'refund'|null} null = unrecognised text */
export function paymentTypeFrom(text) {
  if (text === null || text === undefined || String(text).trim() === '') return 'payment'
  return TYPE_LOOKUP.get(plain(text)) || null
}

const collapse = (s) => s.replace(/\s+/g, ' ').trim()

/** Yes / No in a report cell (either language), or null when it is neither. */
/** Lowercase, strip accents and punctuation, collapse spaces. */
export function normalizeName(name) {
  if (name == null) return ''
  return String(name)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function yesOrNo(text) {
  const t = String(text ?? '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  if (['yes', 'y', 'si', 's', 'true', 'x', '1', 'enrolled', 'on'].includes(t)) return true
  if (['no', 'n', 'false', '0', 'off', 'not enrolled'].includes(t)) return false
  return null
}

const MONTH_STATUS_WORDS = {
  completed: ['completed', 'complete', 'paid off', 'completado', 'completada', 'terminado', 'terminada'],
  paid: ['paid', 'pagado', 'pagada'],
  partial: ['partial', 'partially paid', 'parcial', 'pago parcial'],
  pending: ['pending', 'pendiente'],
  outstanding: ['outstanding', 'overdue', 'past due', 'not received', 'atrasado', 'atrasada', 'vencido', 'vencida', 'no recibido', 'no pagado'],
}
const MONTH_STATUS_LOOKUP = new Map(Object.entries(MONTH_STATUS_WORDS).flatMap(([k, words]) => words.map((w) => [plain(w), k])))

/**
 * A monthly payment-plan report's own status for the month:
 * 'completed' | 'paid' | 'partial' | 'pending' | 'outstanding', or null for
 * a blank or unrecognised cell.
 */
export function monthStatusFrom(text) {
  if (text === null || text === undefined || String(text).trim() === '') return null
  return MONTH_STATUS_LOOKUP.get(plain(text)) || null
}

/**
 * The month's status the figures give, by the report's own rule (its legend):
 * nothing left is completed; this month's installment paid in full is paid;
 * before the due date is pending; after it, something paid is partial and
 * nothing is outstanding. null when a figure is missing.
 */
export function monthStatusFromFigures({ balanceCents, installmentCents, paidThisMonthCents, monthDueDate, reportDate }) {
  if (balanceCents === null || paidThisMonthCents === null || !monthDueDate || !reportDate) return null
  if (balanceCents <= 0) return 'completed'
  if (installmentCents === null || installmentCents <= 0) return null
  if (paidThisMonthCents >= installmentCents) return 'paid'
  if (monthDueDate >= reportDate) return 'pending'
  return paidThisMonthCents > 0 ? 'partial' : 'outstanding'
}

const MONTH_STATUS_LABEL = { completed: 'Completed', paid: 'Paid', partial: 'Partial', pending: 'Pending', outstanding: 'Outstanding' }

/** "15th", "1st", "22nd": a day of the month, or null for anything else. */
export function dayOfMonth(text) {
  const m = /^(\d{1,2})\s*(st|nd|rd|th)$/i.exec(String(text ?? '').trim())
  if (!m) return null
  const d = Number(m[1])
  return d >= 1 && d <= 31 ? d : null
}

/**
 * That day in the month of `date` ('YYYY-MM-DD'), moved on by `addMonths`.
 * A day the month does not have is its last day (the 30th in February is
 * the 28th or 29th).
 */
export function dayInMonth(date, day, addMonths = 0) {
  const [y0, m0] = date.split('-').map(Number)
  const index = y0 * 12 + (m0 - 1) + addMonths
  const y = Math.floor(index / 12)
  const m = (index % 12) + 1
  const d = Math.min(day, daysInMonth(y, m))
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

function normalizeCurrency(text, fallback) {
  if (text === null) return { currency: fallback, error: null }
  const t = text.trim().toUpperCase()
  if (t === '$' || t === 'US$' || t === 'US DOLLAR' || t === 'US DOLLARS' || t === 'DOLLARS') return { currency: 'USD', error: null }
  if (/^[A-Z]{3}$/.test(t)) return { currency: t, error: null }
  return { currency: fallback, error: `"${text}" is not a currency code` }
}

/**
 * @param {import('./model.js').ParsedTable} table
 * @param {import('./model.js').ColumnMapping} mapping
 * @param {{ reportType: string, reportDate?: string|null, defaultCurrency?: string }} opts
 * @returns {{ invoices: import('./model.js').NormalizedInvoice[],
 *             payments: import('./model.js').NormalizedPayment[],
 *             issues: import('./model.js').RowIssue[],
 *             reportDate: string|null,
 *             skippedBlankRows: number }}
 */
export function normalizeRows(table, mapping, { reportType, reportDate = null, defaultCurrency = 'USD' } = {}) {
  if (!REPORT_TYPES.includes(reportType)) throw new Error(`Unknown report type "${reportType}"`)
  if (!/^[A-Z]{3}$/.test(defaultCurrency)) throw new Error(`defaultCurrency must be an ISO 4217 code, got "${defaultCurrency}"`)
  const headers = table.headers
  const fields = (mapping && mapping.fields) || {}
  const fileIssues = []

  const cell = (row, key) => {
    const idx = fields[key]
    if (idx === undefined || idx === null) return null
    const v = row[idx]
    if (v === undefined || v === null) return null
    const t = String(v).replace(/ /g, ' ').trim()
    return t === '' ? null : t
  }
  const text = (row, key) => {
    const v = cell(row, key)
    return v === null ? null : collapse(v)
  }

  // ---- report date -------------------------------------------------------
  let resolvedReportDate = null
  if (reportDate !== null && reportDate !== undefined && reportDate !== '') {
    const r = parseDate(reportDate)
    if (r.error || !r.date) throw new Error(`reportDate option: ${r.error || 'blank'}`)
    resolvedReportDate = r.date
  } else if (fields.reportDate !== undefined) {
    const seen = new Set()
    let bad = 0
    for (const row of table.rows) {
      const v = cell(row, 'reportDate')
      if (v === null) continue
      const r = parseDate(v)
      if (r.error) bad++
      else seen.add(r.date)
    }
    if (seen.size === 1 && bad === 0) resolvedReportDate = [...seen][0]
    else if (seen.size > 1) fileIssues.push({ field: 'reportDate', code: 'report_date_conflict', severity: 'warning', message: `Rows disagree on the report date (${[...seen].sort().join(', ')}); enter the report date manually.` })
    else if (bad > 0) fileIssues.push({ field: 'reportDate', code: 'invalid_date', severity: 'warning', message: 'The report date column could not be read; enter the report date manually.' })
  }
  if (!resolvedReportDate && !fileIssues.some((i) => i.field === 'reportDate')) {
    fileIssues.push({ field: 'reportDate', code: 'no_report_date', severity: 'warning', message: 'The file has no report date column. Enter the date the report was generated before previewing.' })
  }

  const invoices = []
  const payments = []
  let skippedBlankRows = 0
  let skippedNoteRows = 0

  table.rows.forEach((row, i) => {
    const rowNumber = i + 1
    if (row.every((c) => String(c ?? '').trim() === '')) { skippedBlankRows++; return }
    const raw = {}
    headers.forEach((h, k) => { raw[h] = row[k] === undefined ? '' : String(row[k]) })

    let isPayment
    if (reportType === 'payment_transactions') isPayment = true
    else if (reportType === 'mixed') {
      const hasPay = ['paymentAmount', 'paymentDate', 'externalPaymentId'].some((k) => cell(row, k) !== null)
      const hasInv = ['totalAmount', 'paidAmount', 'balanceAmount'].some((k) => cell(row, k) !== null)
      isPayment = hasPay && !hasInv
    } else isPayment = false

    // Formatted reports put totals, notes and a legend under the table. A row
    // with no invoice ID and either no client ID or no amount at all is one
    // of those, not a client: it could never be imported, and listing each
    // as an error every month would teach staff to ignore errors. They are
    // counted once instead. A client row missing only its invoice ID still
    // carries amounts, so it stays an error.
    const NOTE_AMOUNTS = ['totalAmount', 'paidAmount', 'balanceAmount', 'nextInstallmentAmount', 'paidThisMonth']
    if (!isPayment && fields.externalInvoiceId !== undefined && text(row, 'externalInvoiceId') === null
      && (text(row, 'externalClientId') === null || NOTE_AMOUNTS.every((k) => cell(row, k) === null))) {
      skippedNoteRows++
      return
    }

    const issues = []
    const issue = (field, code, severity, message) => issues.push({ field, code, severity, message })
    const money = (key) => {
      const v = cell(row, key)
      const r = parseMoneyToCents(v)
      if (r.error) issue(key, 'invalid_money', 'error', `${key}: ${r.error}`)
      return r.cents
    }
    const date = (key) => {
      const v = cell(row, key)
      const r = parseDate(v)
      if (r.error) issue(key, 'invalid_date', 'error', `${key}: ${r.error}`)
      else if (r.date && (r.date < '2000-01-01' || r.date > '2100-12-31')) {
        issue(key, 'implausible_date', 'warning', `${key}: "${v}" was read as ${r.date}; check the column holds dates.`)
      }
      return r.date
    }
    // The client's WhatsApp number. Ten digits are read as a US number;
    // anything else needs its country code (+52 ...). An unreadable number is
    // left out, never guessed.
    const phoneText = text(row, 'clientPhone')
    const clientPhone = phoneText === null ? null : normalizePhone(phoneText)
    if (phoneText !== null && !clientPhone) {
      issue('clientPhone', 'invalid_phone', 'warning', `Phone "${phoneText}" could not be read as a WhatsApp number (10-digit US, or with + and the country code); it was not imported.`)
    }
    const cur = normalizeCurrency(cell(row, 'currency'), defaultCurrency)
    if (cur.error) issue('currency', 'invalid_currency', 'error', cur.error)
    else if (cur.currency !== defaultCurrency) issue('currency', 'non_default_currency', 'warning', `Row is in ${cur.currency}, not ${defaultCurrency}.`)

    if (isPayment) {
      const amountRaw = money('paymentAmount')
      if (cell(row, 'paymentAmount') === null) issue('paymentAmount', 'missing', 'error', 'Payment row has no amount.')
      const typeText = text(row, 'paymentType')
      let paymentType = paymentTypeFrom(typeText)
      if (paymentType === null) {
        issue('paymentType', 'unknown_payment_type', 'error', `Transaction type "${typeText}" is not recognised; it must be a payment, credit, adjustment or refund.`)
        paymentType = 'payment'
      }
      let amountCents = amountRaw
      if (amountRaw !== null && amountRaw < 0) {
        amountCents = -amountRaw
        if (paymentType !== 'refund') {
          issue('paymentAmount', 'negative_payment', 'error', `A ${paymentType} of a negative amount is ambiguous (refund? reversal? correction?); it is not imported until staff decide.`)
        }
      } else if (amountRaw === 0) {
        issue('paymentAmount', 'zero_amount', 'warning', 'Payment amount is zero.')
      }
      const paymentDate = date('paymentDate')
      if (paymentDate === null && cell(row, 'paymentDate') === null) issue('paymentDate', 'missing', 'warning', 'Payment row has no date.')
      payments.push({
        kind: 'payment',
        rowNumber,
        externalPaymentId: text(row, 'externalPaymentId'),
        externalInvoiceId: text(row, 'externalInvoiceId'),
        externalClientId: text(row, 'externalClientId'),
        clientName: text(row, 'clientName'),
        clientPhone,
        paymentDate,
        amountCents,
        paymentType,
        method: text(row, 'paymentMethod'),
        reference: text(row, 'paymentReference'),
        currency: cur.currency,
        issues,
        raw,
      })
      return
    }

    // ---- invoice row ------------------------------------------------------
    const externalInvoiceId = text(row, 'externalInvoiceId')
    if (externalInvoiceId === null) issue('externalInvoiceId', 'missing', 'error', 'Invoice row has no invoice ID.')
    const totalCents = money('totalAmount')
    const paidCents = money('paidAmount')
    const balanceCents = money('balanceAmount')
    const nextInstallmentCents = money('nextInstallmentAmount')
    const invoiceDate = date('invoiceDate')
    // A monthly payment-plan report gives the day a plan is due ("15th")
    // rather than a date. It is that day in the report's own month, and it is
    // the plan's next installment, whichever date column it sits in.
    const dueDay = dayOfMonth(cell(row, 'dueDate'))
    const installmentDay = dayOfMonth(cell(row, 'nextInstallmentDate'))
    const dueDate = dueDay === null ? date('dueDate') : null
    let nextInstallmentDate = installmentDay === null ? date('nextInstallmentDate') : null
    const day = installmentDay ?? (nextInstallmentDate === null ? dueDay : null)
    let installmentFromDay = false
    // This month's installment date, kept even when a covered month moves
    // nextInstallmentDate on: the status messages (paid, partial, not
    // received) are about this month's installment, and quote its date.
    let monthDueDate = null
    if (day !== null) {
      if (!resolvedReportDate) {
        const key = installmentDay !== null ? 'nextInstallmentDate' : 'dueDate'
        issue(key, 'day_needs_report_date', 'error', `"${cell(row, key)}" is a day of the month: enter the report date so it can be read as a date.`)
      } else {
        nextInstallmentDate = dayInMonth(resolvedReportDate, day)
        monthDueDate = nextInstallmentDate
        installmentFromDay = true
      }
    }
    // What was paid towards this month's installment. When it covers the
    // installment, this month is done and the next one falls due next month;
    // without that, a client who already paid would read as overdue.
    const paidThisMonthCents = money('paidThisMonth')
    // The report's own status for the month. Staff sometimes set it by hand
    // over the figures (a client who paid early shows $0 this month but is
    // marked Paid): when the two disagree the report's status decides, and
    // the row says so.
    const monthStatusText = text(row, 'monthStatus')
    let monthStatus = installmentFromDay ? monthStatusFrom(monthStatusText) : null
    if (installmentFromDay && monthStatusText !== null && monthStatus === null) {
      issue('monthStatus', 'unknown_month_status', 'warning', `Status "${monthStatusText}" is not Completed, Paid, Partial, Pending or Outstanding, so the figures decide this client's messages.`)
    }
    if (monthStatus === 'completed' && balanceCents !== null && balanceCents > 0) {
      issue('monthStatus', 'completed_with_balance', 'warning', `The report marks this plan Completed, but ${formatCents(balanceCents)} is left, so the figures decide this client's messages.`)
      monthStatus = null
    }
    const figuresStatus = installmentFromDay
      ? monthStatusFromFigures({ balanceCents, installmentCents: nextInstallmentCents, paidThisMonthCents, monthDueDate, reportDate: resolvedReportDate })
      : null
    if (monthStatus && figuresStatus && monthStatus !== figuresStatus) {
      issue('monthStatus', 'month_status_overrides_figures', 'warning', `The report marks this client ${MONTH_STATUS_LABEL[monthStatus]}, but the figures say ${MONTH_STATUS_LABEL[figuresStatus]} (${formatCents(paidThisMonthCents ?? 0)} paid this month). The report's status is used.`)
    }
    if (installmentFromDay && paidThisMonthCents !== null && nextInstallmentCents !== null && nextInstallmentCents > 0) {
      const figuresPaid = paidThisMonthCents >= nextInstallmentCents
      const monthPaid = monthStatus === 'paid' || ((monthStatus === null || monthStatus === 'completed') && figuresPaid)
      if (monthPaid) {
        nextInstallmentDate = dayInMonth(resolvedReportDate, day, 1)
      } else if (paidThisMonthCents > 0 && paidThisMonthCents < nextInstallmentCents && monthStatus !== 'partial') {
        issue('paidThisMonth', 'partial_this_month', 'warning', `Paid ${formatCents(paidThisMonthCents)} of this month's ${formatCents(nextInstallmentCents)}. A reminder for this month would say the payment was not received: check it before approving.`)
      }
    }
    const lastPaymentDate = date('lastPaymentDate')
    const autopayText = text(row, 'autopay')
    const autopay = autopayText === null ? null : yesOrNo(autopayText)
    if (autopayText !== null && autopay === null) {
      issue('autopay', 'unknown_autopay', 'warning', `Autopay "${autopayText}" is not Yes or No, so this client is treated as not on autopay.`)
    }
    const sourceStatus = text(row, 'invoiceStatus')
    const statusHint = statusHintFrom(sourceStatus)
    if (sourceStatus !== null && statusHint === null) {
      issue('invoiceStatus', 'unknown_status', 'warning', `Status "${sourceStatus}" is not recognised; balances decide the status.`)
    }
    if (reportType === 'mixed' && ['paymentAmount', 'paymentDate', 'externalPaymentId'].some((k) => cell(row, k) !== null)) {
      issue('_row', 'payment_values_ignored', 'warning', 'Row has invoice amounts and payment values; it was read as an invoice and its payment columns were not imported.')
    }

    // Contradictions: reported, never resolved here.
    // A voided invoice legitimately shows total > 0 with balance 0, so the
    // arithmetic check does not apply to it; a void with money still owed does.
    const voidSettled = statusHint === 'void' && balanceCents === 0
    if (statusHint === 'void' && balanceCents !== null && balanceCents !== 0) {
      issue('invoiceStatus', 'void_with_balance', 'warning', 'Status says void but a balance is stated.')
    }
    if (!voidSettled && totalCents !== null && paidCents !== null && balanceCents !== null && totalCents - paidCents !== balanceCents) {
      issue('balanceAmount', 'balance_mismatch', 'error', `Total ${formatCents(totalCents)} minus paid ${formatCents(paidCents)} is ${formatCents(totalCents - paidCents)}, but the report states a balance of ${formatCents(balanceCents)}. Which figure is right cannot be decided automatically.`)
    }
    if (totalCents !== null && balanceCents !== null && balanceCents > totalCents) {
      issue('balanceAmount', 'balance_exceeds_total', 'error', 'The stated balance is larger than the invoice total.')
    }
    if (totalCents !== null && paidCents !== null && paidCents > totalCents) {
      issue('paidAmount', 'paid_exceeds_total', 'warning', 'More has been paid than the invoice total (overpayment or a data error).')
    }
    if (balanceCents !== null && balanceCents < 0) issue('balanceAmount', 'negative_balance', 'warning', 'The balance is negative (a credit owed to the client?).')
    if (totalCents !== null && totalCents < 0) issue('totalAmount', 'negative_total', 'warning', 'The invoice total is negative.')
    if (paidCents !== null && paidCents < 0) issue('paidAmount', 'negative_paid', 'warning', 'The amount paid is negative.')
    if (statusHint === 'paid' && balanceCents !== null && balanceCents > 0) {
      issue('invoiceStatus', 'status_balance_conflict', 'warning', 'Status says paid but a balance remains.')
    }
    if (statusHint === 'open' && balanceCents === 0) {
      issue('invoiceStatus', 'status_balance_conflict', 'warning', 'Status says open but the balance is zero.')
    }

    invoices.push({
      kind: 'invoice',
      rowNumber,
      externalInvoiceId,
      externalClientId: text(row, 'externalClientId'),
      clientName: text(row, 'clientName'),
      clientPhone,
      invoiceDate,
      dueDate,
      totalCents,
      paidCents,
      balanceCents,
      sourceStatus,
      statusHint,
      paymentPlanText: text(row, 'paymentPlan'),
      nextInstallmentDate,
      nextInstallmentCents,
      installmentFromDay,
      // Only a monthly payment-plan report (a day of the month and a "Paid
      // This Month" column) says how this month stands; anything else null.
      monthDueDate: installmentFromDay ? monthDueDate : null,
      paidThisMonthCents: installmentFromDay ? paidThisMonthCents : null,
      monthStatus,
      autopay,
      lastPaymentDate,
      currency: cur.currency,
      issues,
      raw,
    })
  })

  flagDuplicates(invoices, 'externalInvoiceId', 'Invoice')
  flagDuplicates(payments, 'externalPaymentId', 'Payment')
  if (skippedNoteRows) {
    fileIssues.push({ field: '_row', code: 'note_rows_skipped', severity: 'warning', message: `${skippedNoteRows} ${skippedNoteRows === 1 ? 'row looks' : 'rows look'} like totals, notes or a legend (no invoice ID, and no client ID or amounts) and ${skippedNoteRows === 1 ? 'was' : 'were'} left out.` })
  }

  return { invoices, payments, issues: fileIssues, reportDate: resolvedReportDate, skippedBlankRows, skippedNoteRows }
}

/**
 * Second and later rows with an id already seen get 'duplicate_in_file'
 * (error), or 'repeated_row' (warning) when every cell is identical to the
 * first. The first row gets a 'has_duplicates' ERROR when any later row
 * conflicts with it, because which row is right is unknown.
 */
function flagDuplicates(records, idKey, label) {
  const first = new Map()
  for (const rec of records) {
    const id = rec[idKey]
    if (id === null) continue
    const sig = JSON.stringify(Object.values(rec.raw))
    const prev = first.get(id)
    if (!prev) { first.set(id, { rec, sig, conflicted: false }); continue }
    if (prev.sig === sig) {
      rec.issues.push({ field: idKey, code: 'repeated_row', severity: 'warning', message: `${label} ${id} repeats row ${prev.rec.rowNumber} exactly; it is counted once.` })
    } else {
      rec.issues.push({ field: idKey, code: 'duplicate_in_file', severity: 'error', message: `${label} ${id} already appears on row ${prev.rec.rowNumber} with different values.` })
      if (!prev.conflicted) {
        prev.conflicted = true
        prev.rec.issues.push({ field: idKey, code: 'has_duplicates', severity: 'error', message: `${label} ${id} appears again later in the file with different values; which row is right is unknown.` })
      }
    }
  }
}

export default { normalizeRows, statusHintFrom, paymentTypeFrom }
