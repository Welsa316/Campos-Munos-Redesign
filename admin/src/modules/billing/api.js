// Billing API client, and the formatting and lists shared by the billing
// views. Their words are in i18n/billing.js.
import { useApi, rawFetch, goToLogin } from '../../composables/useApi.js'

export function useBillingApi() {
  const { get, post } = useApi()
  return {
    overview: () => get('/api/billing/overview'),
    invoices: (params = {}) => get(`/api/billing/invoices?${new URLSearchParams(params)}`),
    invoice: (id) => get(`/api/billing/invoices/${id}`),
    imports: () => get('/api/billing/imports'),
    importJob: (id, filter = '') => get(`/api/billing/imports/${id}${filter ? `?filter=${filter}` : ''}`),
    preview: (id, body) => post(`/api/billing/imports/${id}/preview`, body),
    approve: (id) => post(`/api/billing/imports/${id}/approve`, {}),
    cancel: (id) => post(`/api/billing/imports/${id}/cancel`, {}),
    integrations: () => get('/api/billing/integrations'),
  }
}

/** Upload a report file as raw bytes (no multipart dependency). */
export async function uploadReport(file) {
  const res = await rawFetch('/api/billing/imports', {
    method: 'POST',
    body: file,
    headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(file.name) },
  })
  if (res.status === 401) { goToLogin(); throw new Error('Unauthorized') }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || 'Upload failed')
  return data
}

// Formatting lives in format.js (importable without the API client).
export { money, shortDate } from './format.js'

/** The report types an import can be, in the order the picker lists them. */
export const REPORT_TYPES = ['invoice_summary', 'outstanding_only', 'payment_transactions', 'mixed']

/** The importer's fields, in the order the mapping form lists them. */
export const FIELD_KEYS = [
  'externalClientId', 'clientName', 'clientPhone', 'externalInvoiceId',
  'invoiceDate', 'dueDate', 'totalAmount', 'paidAmount',
  'balanceAmount', 'invoiceStatus', 'paymentPlan',
  'nextInstallmentDate', 'nextInstallmentAmount', 'paidThisMonth', 'monthStatus', 'autopay',
  'lastPaymentDate', 'currency', 'reportDate',
  'externalPaymentId', 'paymentDate', 'paymentAmount',
  'paymentMethod', 'paymentReference', 'paymentType',
]
