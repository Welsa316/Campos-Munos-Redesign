import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseReport } from './parsers/index.js'
import { parseCsv } from './parsers/csv.js'
import { detectMapping, applyManualMapping, detectReportType } from './columnMapping.js'
import { normalizeRows, statusHintFrom, paymentTypeFrom, dayOfMonth, dayInMonth } from './normalize.js'
import { toInvoiceRecord, mergeWithExisting } from './reconcile.js'

const REPORT_DATE = '2026-10-29'

function load(name, opts = {}) {
  const table = parseReport(readFileSync(new URL(`../fixtures/billing/${name}`, import.meta.url)), { filename: name })
  const mapping = detectMapping(table.headers)
  const reportType = opts.reportType || detectReportType(mapping).reportType
  return { table, mapping, reportType, ...normalizeRows(table, mapping, { reportType, reportDate: REPORT_DATE, ...opts }) }
}
const codes = (rec) => rec.issues.map((i) => `${i.severity}:${i.code}`).sort()
const byId = (list, id) => list.find((r) => r.externalInvoiceId === id)
const amounts = (inv) => [inv.totalCents, inv.paidCents, inv.balanceCents]

test('invoice_summary.csv: every row, exact cents, dates and hints', () => {
  const r = load('invoice_summary.csv')
  assert.equal(r.reportType, 'invoice_summary')
  assert.equal(r.reportDate, REPORT_DATE)
  assert.deepEqual(r.issues, [])
  assert.equal(r.payments.length, 0)
  assert.equal(r.invoices.length, 14)
  const expected = {
    'INV-1001': [150000, 150000, 0, 'paid'],
    'INV-1002': [200000, 50000, 150000, 'open'],
    'INV-1003': [75000, 0, 75000, 'open'],
    'INV-1004': [120000, 20000, 100000, 'open'],
    'INV-1005': [90000, 0, 0, 'void'],
    'INV-1006': [600000, 200000, 400000, 'open'],
    'INV-1007': [30000, 30000, 0, 'paid'],
    'INV-1008': [45050, 0, 45050, 'open'],
    'INV-1009': [100000, 25025, 74975, 'open'],
    'INV-1010': [40000, 0, 40000, 'open'],
    'INV-1011': [65000, 65000, 0, 'paid'],
    'INV-1012': [100000, 10000, 90000, 'open'],
    'INV-1013': [100000, 30000, 80000, 'open'],
    'INV-1014': [12000, 0, 12000, null],
  }
  for (const [id, [t, p, b, hint]] of Object.entries(expected)) {
    const inv = byId(r.invoices, id)
    assert.deepEqual([...amounts(inv), inv.statusHint], [t, p, b, hint], id)
    assert.equal(inv.currency, 'USD')
    assert.equal(inv.kind, 'invoice')
  }
  const first = r.invoices[0]
  assert.equal(first.rowNumber, 1)
  assert.equal(first.invoiceDate, '2026-01-05')
  assert.equal(first.dueDate, '2026-02-04')
  assert.equal(first.lastPaymentDate, '2026-01-20')
  assert.equal(first.raw['Invoice Total'], '$1,500.00')
  assert.equal(first.raw['Client Name'], 'Prueba Uno')
  // Payment plan invoice
  const plan = byId(r.invoices, 'INV-1006')
  assert.equal(plan.paymentPlanText, 'Monthly $500 x 12')
  assert.equal(plan.nextInstallmentDate, '2026-11-15')
  assert.equal(plan.nextInstallmentCents, 50000)
  assert.equal(plan.dueDate, '2027-02-01')
  // One client, three invoices
  assert.deepEqual(r.invoices.filter((i) => i.externalClientId === 'EIM-C-0007').map((i) => i.externalInvoiceId), ['INV-1007', 'INV-1008', 'INV-1009'])
  // Same name, different ids: kept apart, never merged
  const anas = r.invoices.filter((i) => i.clientName === 'Ana Ejemplo')
  assert.deepEqual(anas.map((i) => i.externalClientId), ['EIM-C-0008', 'EIM-C-0009'])
  // Accented name preserved
  assert.equal(byId(r.invoices, 'INV-1012').clientName, 'Prueba Ñandú Pérez')
})

test('balance mismatch is flagged as an error and NOT fixed', () => {
  const r = load('invoice_summary.csv')
  const inv = byId(r.invoices, 'INV-1013')
  assert.deepEqual(codes(inv), ['error:balance_mismatch'])
  assert.deepEqual(amounts(inv), [100000, 30000, 80000]) // stated values kept
  // Every consistent row has no issue.
  const clean = r.invoices.filter((i) => !['INV-1013', 'INV-1014'].includes(i.externalInvoiceId))
  for (const i of clean) assert.deepEqual(i.issues, [], i.externalInvoiceId)
})

test('void with zero balance is not a mismatch; unknown status warns', () => {
  const r = load('invoice_summary.csv')
  assert.deepEqual(byId(r.invoices, 'INV-1005').issues, [])
  const unknown = byId(r.invoices, 'INV-1014')
  assert.equal(unknown.sourceStatus, 'Sent to collections')
  assert.deepEqual(codes(unknown), ['warning:unknown_status'])
})

test('outstanding_only.csv with staff-chosen type', () => {
  const r = load('outstanding_only.csv', { reportType: 'outstanding_only' })
  assert.deepEqual(r.invoices.map((i) => [i.externalInvoiceId, i.balanceCents, i.totalCents, i.paidCents, i.dueDate]), [
    ['INV-1002', 150000, null, null, '2026-12-15'],
    ['INV-1003', 75000, null, null, '2026-11-30'],
    ['INV-1004', 100000, null, null, '2026-08-01'],
    ['INV-1008', 45050, null, null, '2026-12-09'],
  ])
  for (const i of r.invoices) assert.deepEqual(i.issues, [])
})

test('payments.csv: types, refunds, negatives, duplicates', () => {
  const r = load('payments.csv')
  assert.equal(r.reportType, 'payment_transactions')
  assert.equal(r.invoices.length, 0)
  assert.deepEqual(
    r.payments.map((p) => [p.rowNumber, p.externalPaymentId, p.paymentDate, p.amountCents, p.paymentType, codes(p).join(',')]),
    [
      [1, 'PAY-5001', '2026-01-20', 150000, 'payment', ''],
      [2, 'PAY-5002', '2026-09-10', 50000, 'payment', ''],
      [3, 'PAY-5003', '2026-10-15', 200000, 'payment', ''],
      [4, 'PAY-5004', '2026-02-01', 30000, 'payment', 'error:has_duplicates'],
      [5, 'PAY-5004', '2026-02-01', 3000, 'payment', 'error:duplicate_in_file'],
      [6, 'PAY-5005', '2026-08-20', 5000, 'credit', ''],
      [7, 'PAY-5006', '2026-08-22', 2500, 'refund', ''],
      [8, 'PAY-5007', '2026-09-25', 4000, 'payment', 'error:negative_payment'],
      [9, 'PAY-5008', '2026-05-01', 65000, 'payment', ''],
      [10, 'PAY-5008', '2026-05-01', 65000, 'payment', 'warning:repeated_row'],
      [11, 'PAY-5009', '2026-07-15', 30000, 'payment', 'error:unknown_payment_type'],
    ],
  )
  const p2 = r.payments[1]
  assert.equal(p2.method, 'Check')
  assert.equal(p2.reference, 'Check 1042')
  assert.equal(p2.externalInvoiceId, 'INV-1002')
  assert.equal(p2.externalClientId, 'EIM-C-0002')
  assert.equal(p2.kind, 'payment')
})

test('mixed.csv: rows routed by their own values', () => {
  const r = load('mixed.csv')
  assert.equal(r.reportType, 'mixed')
  assert.deepEqual(r.invoices.map((i) => [i.rowNumber, i.externalInvoiceId, ...amounts(i)]), [
    [1, 'INV-1002', 200000, 50000, 150000],
    [3, 'INV-1003', 75000, 0, 75000],
    [4, 'INV-1006', 600000, 200000, 400000],
  ])
  assert.deepEqual(r.payments.map((p) => [p.rowNumber, p.externalPaymentId, p.externalInvoiceId, p.paymentDate, p.amountCents, p.paymentType]), [
    [2, 'PAY-5002', 'INV-1002', '2026-09-10', 50000, 'payment'],
    [5, 'PAY-5003', 'INV-1006', '2026-10-15', 200000, 'payment'],
  ])
  // Invoice ids repeated on payment rows are not invoice duplicates.
  for (const rec of [...r.invoices, ...r.payments]) assert.deepEqual(rec.issues, [])
})

test('mixed row with both invoice amounts and payment values is an invoice with a warning', () => {
  const t = parseCsv('Invoice #,Client ID,Balance Due,Payment Amount\nINV-1,C-1,10.00,5.00\n')
  const r = normalizeRows(t, detectMapping(t.headers), { reportType: 'mixed', reportDate: REPORT_DATE })
  assert.equal(r.invoices.length, 1)
  assert.equal(r.payments.length, 0)
  assert.deepEqual(codes(r.invoices[0]), ['warning:payment_values_ignored'])
})

test('with_title_rows.csv', () => {
  const r = load('with_title_rows.csv')
  assert.deepEqual(r.invoices.map((i) => [i.externalInvoiceId, ...amounts(i)]), [
    ['INV-1001', 150000, 150000, 0],
    ['INV-1003', 75000, 0, 75000],
  ])
})

test('semicolon.csv: European amounts parsed, ambiguous ones and day-first dates flagged', () => {
  const r = load('semicolon.csv')
  const [a, b] = r.invoices
  assert.equal(a.clientName, 'Prueba; Veinte')
  assert.deepEqual(amounts(a), [125000, null, 100000])
  assert.deepEqual(a.issues.map((i) => `${i.field}:${i.code}`).sort(), ['dueDate:invalid_date', 'paidAmount:invalid_money'])
  assert.equal(a.statusHint, 'open') // "Pendiente"
  assert.deepEqual(amounts(b), [200000, 200000, 0])
  assert.equal(b.statusHint, 'paid') // "Pagada"
  assert.equal(b.dueDate, '2026-01-31')
  assert.deepEqual(b.issues, [])
})

test('invoice_summary.xlsx normalizes like the CSV', () => {
  const r = load('invoice_summary.xlsx')
  assert.deepEqual(r.invoices.map((i) => [i.externalInvoiceId, i.invoiceDate, i.dueDate, ...amounts(i), i.statusHint]), [
    ['INV-1001', '2026-01-05', '2026-02-04', 150000, 150000, 0, 'paid'],
    ['INV-1002', '2026-09-01', '2026-12-15', 200000, 50000, 150000, 'open'],
    ['INV-1009', null, '2026-09-09', 100000, 25025, 74975, 'open'],
    ['INV-1012', '2026-09-20', '2026-12-20', 100000, 10000, 90000, 'open'],
  ])
  for (const i of r.invoices) assert.deepEqual(i.issues, [], i.externalInvoiceId)
})

const table = (csv) => parseCsv(csv)

test('duplicate invoice ids: conflicting → errors on both; identical → repeated_row warning', () => {
  const t = table('Invoice #,Client ID,Total,Paid,Balance\nINV-1,C-1,10.00,0,10.00\nINV-1,C-1,12.00,0,12.00\nINV-2,C-2,5,0,5\nINV-2,C-2,5,0,5\n INV-1 ,C-1,10.00,0,10.00\n')
  const r = normalizeRows(t, detectMapping(t.headers), { reportType: 'invoice_summary', reportDate: REPORT_DATE })
  assert.deepEqual(r.invoices.map((i) => [i.rowNumber, i.externalInvoiceId, codes(i).join(',')]), [
    [1, 'INV-1', 'error:has_duplicates'],
    [2, 'INV-1', 'error:duplicate_in_file'],
    [3, 'INV-2', ''],
    [4, 'INV-2', 'warning:repeated_row'],
    // Whitespace around an id is collapsed for comparison, but the raw cells
    // differ, so it is not byte-identical.
    [5, 'INV-1', 'error:duplicate_in_file'],
  ])
})

test('contradictions are flagged, never corrected', () => {
  const t = table('Invoice #,Client ID,Total,Paid,Balance,Status\nA,C,100.00,150.00,0.00,Paid\nB,C,100.00,0,120.00,Open\nC,C,100.00,40.00,60.00,Paid\nD,C,100.00,100.00,0.00,Open\n')
  const r = normalizeRows(t, detectMapping(t.headers), { reportType: 'invoice_summary', reportDate: REPORT_DATE })
  const [a, b, c, d] = r.invoices
  assert.deepEqual(codes(a), ['error:balance_mismatch', 'warning:paid_exceeds_total'])
  assert.deepEqual(amounts(a), [10000, 15000, 0])
  assert.deepEqual(codes(b), ['error:balance_exceeds_total', 'error:balance_mismatch'])
  assert.deepEqual(codes(c), ['warning:status_balance_conflict'])
  assert.deepEqual(codes(d), ['warning:status_balance_conflict'])
})

test('per-field parse errors and missing ids', () => {
  const t = table('Invoice #,Client ID,Total,Balance,Due Date\n,C,10.00,10.00,1/1/2026\nX,C,ten,10.00,2/30/2026\nY,C,10.005,10.00,\n')
  const r = normalizeRows(t, detectMapping(t.headers), { reportType: 'invoice_summary', reportDate: REPORT_DATE })
  assert.deepEqual(r.invoices[0].issues.map((i) => `${i.field}:${i.code}:${i.severity}`), ['externalInvoiceId:missing:error'])
  assert.deepEqual(r.invoices[1].issues.map((i) => `${i.field}:${i.code}:${i.severity}`), ['totalAmount:invalid_money:error', 'dueDate:invalid_date:error'])
  assert.equal(r.invoices[1].totalCents, null)
  assert.equal(r.invoices[1].dueDate, null)
  assert.deepEqual(r.invoices[2].issues.map((i) => `${i.field}:${i.code}`), ['totalAmount:invalid_money'])
})

test('payment rows: missing amount is an error; negative refund is fine', () => {
  const t = table('Payment ID,Payment Amount,Payment Date,Type\nP1,,1/1/2026,Payment\nP2,-25.00,1/2/2026,Reembolso\nP3,-5.00,1/2/2026,Credit\nP4,0,,Ajuste\n')
  const r = normalizeRows(t, detectMapping(t.headers), { reportType: 'payment_transactions', reportDate: REPORT_DATE })
  const [p1, p2, p3, p4] = r.payments
  assert.deepEqual(codes(p1), ['error:missing'])
  assert.equal(p1.amountCents, null)
  assert.deepEqual([p2.amountCents, p2.paymentType, codes(p2).join()], [2500, 'refund', ''])
  assert.deepEqual([p3.amountCents, p3.paymentType, codes(p3).join()], [500, 'credit', 'error:negative_payment'])
  assert.deepEqual([p4.amountCents, p4.paymentType, codes(p4).sort().join()], [0, 'adjustment', 'warning:missing,warning:zero_amount'])
})

test('ids and names: whitespace trimmed and collapsed; raw kept as-is', () => {
  const t = table('Invoice #,Client ID,Client Name,Balance\n  INV-9 ,  EIM-C-0099 ,"  Prueba    Nueve  ",1.00\n')
  const r = normalizeRows(t, detectMapping(t.headers), { reportType: 'invoice_summary', reportDate: REPORT_DATE })
  const i = r.invoices[0]
  assert.equal(i.externalInvoiceId, 'INV-9')
  assert.equal(i.externalClientId, 'EIM-C-0099')
  assert.equal(i.clientName, 'Prueba Nueve')
  assert.equal(i.raw['Client Name'], '  Prueba    Nueve  ')
})

test('report date: option, agreeing column, conflicting column, absent', () => {
  const mk = (rows) => table(`Invoice #,Client ID,Balance,Report Date\n${rows}`)
  const run = (t, opts = {}) => normalizeRows(t, detectMapping(t.headers), { reportType: 'invoice_summary', ...opts })
  const agree = run(mk('A,C,1,10/28/2026\nB,C,1,2026-10-28\n'))
  assert.equal(agree.reportDate, '2026-10-28')
  assert.deepEqual(agree.issues, [])
  const conflict = run(mk('A,C,1,10/28/2026\nB,C,1,10/27/2026\n'))
  assert.equal(conflict.reportDate, null)
  assert.deepEqual(conflict.issues.map((i) => i.code), ['report_date_conflict'])
  const override = run(mk('A,C,1,10/28/2026\n'), { reportDate: '10/29/2026' })
  assert.equal(override.reportDate, '2026-10-29')
  const none = normalizeRows(table('Invoice #,Balance\nA,1\n'), detectMapping(['Invoice #', 'Balance']), { reportType: 'invoice_summary' })
  assert.equal(none.reportDate, null)
  assert.deepEqual(none.issues.map((i) => [i.code, i.severity]), [['no_report_date', 'warning']])
  assert.throws(() => run(mk('A,C,1,\n'), { reportDate: '2/30/2026' }), /reportDate/)
})

test('currency column and default currency', () => {
  const t = table('Invoice #,Client ID,Balance,Currency\nA,C,1.00,usd\nB,C,1.00,EUR\nC,C,1.00,dollars?\nD,C,1.00,\n')
  const r = normalizeRows(t, detectMapping(t.headers), { reportType: 'invoice_summary', reportDate: REPORT_DATE })
  assert.deepEqual(r.invoices.map((i) => [i.currency, codes(i).join()]), [
    ['USD', ''], ['EUR', 'warning:non_default_currency'], ['USD', 'error:invalid_currency'], ['USD', ''],
  ])
})

test('blank rows are skipped and counted; row numbers still match the file', () => {
  const t = table('Invoice #,Client ID,Balance\nA,C,1\n,,\nB,C,2\n')
  const r = normalizeRows(t, detectMapping(t.headers), { reportType: 'invoice_summary', reportDate: REPORT_DATE })
  assert.deepEqual(r.invoices.map((i) => [i.rowNumber, i.externalInvoiceId]), [[1, 'A'], [3, 'B']])
  assert.equal(r.skippedBlankRows, 1)
})

test('implausible dates (e.g. a year read as an Excel serial) warn', () => {
  const t = table('Invoice #,Client ID,Balance,Due Date\nA,C,1,2026\n')
  const r = normalizeRows(t, applyManualMapping(t.headers, {}), { reportType: 'invoice_summary', reportDate: REPORT_DATE })
  assert.deepEqual(codes(r.invoices[0]), ['warning:implausible_date'])
})

test('status and payment-type vocabulary', () => {
  for (const s of ['Void', 'VOIDED', 'Cancelled', 'canceled', 'Anulada', 'Cancelada']) assert.equal(statusHintFrom(s), 'void', s)
  for (const s of ['Paid', 'pagada', 'Paid in Full']) assert.equal(statusHintFrom(s), 'paid', s)
  for (const s of ['Open', 'Unpaid', 'Partial', 'Partially Paid', 'Overdue', 'Pendiente', 'Vencida']) assert.equal(statusHintFrom(s), 'open', s)
  for (const s of ['Draft', 'Sent to collections', 'Paid?']) assert.equal(statusHintFrom(s), s === 'Paid?' ? 'paid' : null, s)
  assert.equal(statusHintFrom(''), null)
  assert.equal(paymentTypeFrom(''), 'payment')
  assert.equal(paymentTypeFrom('Pago'), 'payment')
  assert.equal(paymentTypeFrom('Crédito'), 'credit')
  assert.equal(paymentTypeFrom('Write-off'), 'adjustment')
  assert.equal(paymentTypeFrom('Ajuste'), 'adjustment')
  assert.equal(paymentTypeFrom('Refund'), 'refund')
  assert.equal(paymentTypeFrom('Reembolso'), 'refund')
  assert.equal(paymentTypeFrom('Credit card payment'), null) // not guessed
})

test('unknown report type is refused', () => {
  assert.throws(() => normalizeRows(table('a\n1\n'), detectMapping(['a']), { reportType: 'guess' }), /Unknown report type/)
})

test('client phone: US numbers without a code, other countries with +, anything else warned and left out', () => {
  const table = parseCsv('ID Cliente,Cliente,Factura,Saldo,Teléfono\n'
    + 'C1,Ana,INV-1,100.00,(504) 555-0101\n'
    + 'C2,Bea,INV-2,100.00,+52 33 1234 5678\n'
    + 'C3,Cruz,INV-3,100.00,555-0103\n'
    + 'C4,Dora,INV-4,100.00,\n')
  const mapping = detectMapping(table.headers)
  const { invoices } = normalizeRows(table, mapping, { reportType: 'invoice_summary', reportDate: REPORT_DATE })
  assert.deepEqual(invoices.map((i) => i.clientPhone), ['15045550101', '523312345678', null, null])
  assert.deepEqual(invoices[2].issues.map((i) => `${i.severity}:${i.code}`), ['warning:invalid_phone'])
  assert.deepEqual(invoices[3].issues.filter((i) => i.field === 'clientPhone'), [], 'a blank phone is not a problem')
})

// ---- monthly payment-plan reports (the firm's "Payment Plan Report") -----------

// Same columns as the real report; the last two rows are its totals and notes.
const PLAN_HEADERS = 'Client Name,Client ID,Phone,Attorney,Case Name,Case #,Invoice #,Balance Remaining,Monthly Payment,Paid This Month,Payment Due Date,Autopay,Status'
const planReport = (rows) => parseCsv([PLAN_HEADERS, ...rows].join('\n') + '\n')
const planRow = ({ id, due = '15th', monthly = '50', paid = '0', status = 'Pending', balance = '100', autopay = 'No' }) =>
  `Prueba ${id},C${id},(504) 555-0100,Juan,Prueba,2026-9999,INV-${id},${balance},${monthly},${paid},${due},${autopay},${status}`
const readPlan = (rows, reportDate = '2026-12-10') => {
  const t = planReport(rows)
  return normalizeRows(t, detectMapping(t.headers), { reportType: 'invoice_summary', reportDate })
}
const plan = (r, id) => r.invoices.find((i) => i.externalInvoiceId === `INV-${id}`)

test('payment-plan report: its columns map on their own, and a month\'s Status is not read as the invoice\'s', () => {
  const fields = detectMapping(PLAN_HEADERS.split(',')).fields
  const named = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, PLAN_HEADERS.split(',')[v]]))
  assert.deepEqual(named, {
    clientName: 'Client Name', externalClientId: 'Client ID', clientPhone: 'Phone', externalInvoiceId: 'Invoice #',
    balanceAmount: 'Balance Remaining', nextInstallmentAmount: 'Monthly Payment', paidThisMonth: 'Paid This Month', dueDate: 'Payment Due Date',
    autopay: 'Autopay', monthStatus: 'Status',
  })
  assert.equal(fields.invoiceStatus, undefined, 'the month\'s Status is never the invoice\'s')
  // Without a "Paid This Month" column, a Status column is still offered as the invoice status.
  assert.equal(detectMapping(['Invoice #', 'Balance Due', 'Status']).fields.invoiceStatus, 2)
})

test('payment-plan report: "15th" is the next installment, on that day of the report\'s month', () => {
  const r = readPlan([planRow({ id: 1 }), planRow({ id: 2, due: '25th' }), planRow({ id: 3, due: '1st', status: 'Outstanding' })])
  assert.deepEqual(r.invoices.map((i) => [i.nextInstallmentDate, i.dueDate]), [['2026-12-15', null], ['2026-12-25', null], ['2026-12-01', null]])
  assert.deepEqual(r.invoices.flatMap((i) => i.issues), [], 'an ordinary month raises nothing')
  // A day the month does not have is its last day.
  assert.equal(plan(readPlan([planRow({ id: 4, due: '30th' })], '2027-02-10'), 4).nextInstallmentDate, '2027-02-28')
})

test('payment-plan report: a month paid in full moves the next installment to next month, across the new year too', () => {
  const r = readPlan([planRow({ id: 1, paid: '50', status: 'Paid' }), planRow({ id: 2, paid: '60', due: '25th', status: 'Paid' }), planRow({ id: 3, paid: '0' })])
  assert.equal(plan(r, 1).nextInstallmentDate, '2027-01-15')
  assert.equal(plan(r, 2).nextInstallmentDate, '2027-01-25')
  assert.equal(plan(r, 3).nextInstallmentDate, '2026-12-15')
  // So on the 18th the client who paid is not overdue, and the one who did not is.
  const on18 = (inv) => toInvoiceRecord(inv, { asOfDate: '2026-12-18', reportDate: '2026-12-18' }).status
  assert.notEqual(on18(plan(r, 1)), 'overdue')
  assert.equal(on18(plan(r, 3)), 'overdue')
})

test('payment-plan report: part of a month paid keeps this month\'s date and says so', () => {
  const inv = plan(readPlan([planRow({ id: 1, paid: '20' })]), 1)
  assert.equal(inv.nextInstallmentDate, '2026-12-15')
  assert.deepEqual(inv.issues.map((i) => `${i.severity}:${i.code}`), ['warning:partial_this_month'])
  assert.match(inv.issues[0].message, /\$20\.00 of this month's \$50\.00/)
})

test('payment-plan report: the report\'s own Status is kept, and wins over the figures when staff set it by hand', () => {
  const r = readPlan([
    planRow({ id: 1, paid: '0', status: 'Paid' }), // paid early: the export shows $0 this month
    planRow({ id: 2, paid: '0', status: 'Outstanding' }),
    planRow({ id: 3, paid: '50', status: 'Paid' }),
    planRow({ id: 4, paid: '0', due: '28th', status: 'Pending' }),
    planRow({ id: 5, paid: '50', balance: '0', status: 'Completed' }),
  ], '2026-12-17')
  assert.deepEqual(r.invoices.map((i) => i.monthStatus), ['paid', 'outstanding', 'paid', 'pending', 'completed'])
  // Marked Paid, so this month is done: the next installment is January's,
  // and on the 18th the client is not overdue.
  const early = plan(r, 1)
  assert.equal(early.nextInstallmentDate, '2027-01-15')
  assert.notEqual(toInvoiceRecord(early, { asOfDate: '2026-12-18', reportDate: '2026-12-17' }).status, 'overdue')
  assert.deepEqual(early.issues.map((i) => `${i.severity}:${i.code}`), ['warning:month_status_overrides_figures'])
  assert.equal(early.issues[0].message, 'The report marks this client Paid, but the figures say Outstanding ($0.00 paid this month). The report\'s status is used.')
  // Where the Status and the figures agree, nothing is said.
  assert.deepEqual(r.invoices.slice(1).flatMap((i) => i.issues), [])
  assert.equal(plan(r, 2).nextInstallmentDate, '2026-12-15')
})

test('payment-plan report: a Status that cannot be trusted or read leaves the figures to decide', () => {
  const r = readPlan([
    planRow({ id: 1, paid: '0', balance: '100', status: 'Completed' }),
    planRow({ id: 2, paid: '0', status: 'On hold' }),
  ], '2026-12-17')
  assert.deepEqual(r.invoices.map((i) => i.monthStatus), [null, null])
  assert.deepEqual(r.invoices.map((i) => i.issues.map((x) => x.code)), [['completed_with_balance'], ['unknown_month_status']])
  assert.equal(plan(r, 2).nextInstallmentDate, '2026-12-15')
  // Spanish works too.
  assert.equal(plan(readPlan([planRow({ id: 3, paid: '0', status: 'Pagado' })], '2026-12-17'), 3).monthStatus, 'paid')
})

test('payment-plan report: a day of the month needs the report date; a full date is left as given', () => {
  const t = planReport([planRow({ id: 1 })])
  const noDate = normalizeRows(t, detectMapping(t.headers), { reportType: 'invoice_summary' })
  assert.deepEqual(noDate.invoices[0].issues.map((i) => `${i.severity}:${i.code}`), ['error:day_needs_report_date'])
  assert.equal(noDate.invoices[0].nextInstallmentDate, null)
  const full = plan(readPlan([planRow({ id: 2, due: '12/20/2026', paid: '50' })]), 2)
  assert.deepEqual([full.dueDate, full.nextInstallmentDate], ['2026-12-20', null], 'an explicit date is never moved')
})

test('payment-plan report: totals and notes under the table are one line, not an error each', () => {
  // The real report ends with totals, a note, and a legend whose definitions
  // sit in the Client ID column.
  const r = readPlan([planRow({ id: 1 }), ',,,,,,,"$1,000",$50,$0,,,', 'Note: autopay = card on file,,,,,,,,,,,,',
    'Paid,Paid this month is equal to or more than the monthly payment,,,,,,,,,,,'])
  assert.equal(r.invoices.length, 1)
  assert.deepEqual(r.issues.filter((i) => i.code === 'note_rows_skipped').map((i) => i.message), [
    '3 rows look like totals, notes or a legend (no invoice ID, and no client ID or amounts) and were left out.',
  ])
  // A client row missing only its invoice ID is still an error the preview shows.
  const half = readPlan(['Prueba 9,C9,(504) 555-0100,Juan,Prueba,2026-9999,,100,50,0,15th,No,Pending'])
  assert.deepEqual(half.invoices[0].issues.map((i) => i.code), ['missing'])
})

test('payment-plan report: re-importing keeps the date the new report gives, even when the balance moved', () => {
  const existing = { externalInvoiceId: 'INV-1', nextInstallmentDate: '2026-12-15', nextInstallmentCents: 5000, balanceCents: 10000 }
  const inv = plan(readPlan([planRow({ id: 1, paid: '50', balance: '50', status: 'Paid' })]), 1)
  const mapped = Object.keys(detectMapping(PLAN_HEADERS.split(',')).fields)
  assert.equal(mergeWithExisting(existing, inv, mapped).nextInstallmentDate, '2027-01-15')
  // Last month's hand-set status is never carried into a report that has none.
  const bare = plan(readPlan([planRow({ id: 1, status: '' })]), 1)
  assert.equal(mergeWithExisting({ ...existing, monthStatus: 'paid' }, bare, mapped).monthStatus, null)
})

test('dayOfMonth and dayInMonth', () => {
  assert.deepEqual(['1st', '2nd', '3rd', '22nd', '31st', '15TH', ' 15th '].map(dayOfMonth), [1, 2, 3, 22, 31, 15, 15])
  assert.deepEqual(['15', '32nd', '0th', 'fifteenth', '15th of the month', '', null].map(dayOfMonth), [null, null, null, null, null, null, null])
  assert.equal(dayInMonth('2026-12-10', 31, 1), '2027-01-31')
  assert.equal(dayInMonth('2028-01-31', 30, 1), '2028-02-29')
})

test('payment-plan report: Autopay is read as Yes or No, and anything else is flagged, not guessed', () => {
  const r = readPlan([
    planRow({ id: 1, autopay: 'Yes' }), planRow({ id: 2, autopay: 'No' }), planRow({ id: 3, autopay: 'Sí' }),
    planRow({ id: 4, autopay: '' }), planRow({ id: 5, autopay: 'Card' }),
  ])
  assert.deepEqual([1, 2, 3, 4, 5].map((id) => plan(r, id).autopay), [true, false, true, null, null])
  assert.deepEqual(plan(r, 5).issues.map((i) => `${i.severity}:${i.code}`), ['warning:unknown_autopay'])
  assert.deepEqual(plan(r, 4).issues, [], 'a blank cell says nothing and raises nothing')
})
