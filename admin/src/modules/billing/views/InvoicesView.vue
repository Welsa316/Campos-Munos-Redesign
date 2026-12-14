<template>
  <div class="max-w-[1320px] mx-auto px-4 sm:px-6 py-6">
    <section class="bg-white rounded-xl ring-1 ring-gray-200">
      <header class="px-4 sm:px-5 py-4 border-b border-gray-100 space-y-3">
        <div class="flex flex-wrap items-center gap-3">
          <h2 class="text-sm font-ui font-semibold text-gray-900">
            {{ t('invoices.heading') }} <span class="text-gray-500 font-normal">{{ invoices.length }}<span v-if="invoices.length >= 500">+</span></span>
          </h2>
          <div class="relative ml-auto w-full sm:w-72">
            <i class="fa-solid fa-magnifying-glass absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-xs" aria-hidden="true"></i>
            <input v-model="search" type="search" :placeholder="t('invoices.search_placeholder')" :aria-label="t('invoices.search_label')"
              class="w-full text-xs font-ui pl-8 pr-3 py-2 rounded-lg bg-brand-surface border border-gray-300 focus:bg-white text-gray-700" />
          </div>
        </div>
        <div class="flex flex-wrap gap-1.5" role="group" :aria-label="t('invoices.filter_label')">
          <button v-for="f in FILTERS" :key="f.key" @click="setFilter(f.key)" :aria-pressed="filter === f.key"
            :class="filter === f.key ? 'bg-brand-navy text-white ring-brand-navy' : 'bg-brand-surface text-gray-600 ring-transparent hover:text-gray-900'"
            class="text-[11px] font-ui font-semibold px-2.5 py-1 rounded-full ring-1 whitespace-nowrap transition-colors">{{ t(f.label) }}</button>
        </div>
      </header>

      <p v-if="error" role="alert" class="m-4 text-sm font-ui text-brand-red bg-red-50 rounded-lg px-4 py-3">{{ error }}</p>
      <p v-else-if="loading && !invoices.length" class="p-8 text-center text-sm text-gray-500 font-ui">{{ t('loading') }}</p>
      <p v-else-if="!invoices.length" class="p-8 text-center text-sm text-gray-500 font-ui">{{ t(search || filter ? 'invoices.none_match' : 'invoices.none_yet') }}</p>

      <template v-else>
        <!-- Desktop: full table -->
        <div class="hidden md:block overflow-x-auto">
          <table class="w-full text-xs font-ui">
            <thead class="bg-white">
              <tr class="text-[10px] uppercase tracking-[0.1em] text-gray-500 border-b border-gray-100">
                <th scope="col" class="text-left font-semibold px-5 py-2.5">{{ t('col.client') }}</th>
                <th scope="col" class="text-left font-semibold px-2 py-2.5">{{ t('col.invoice') }}</th>
                <th scope="col" class="text-right font-semibold px-2 py-2.5">{{ t('col.total') }}</th>
                <th scope="col" class="text-right font-semibold px-2 py-2.5">{{ t('col.paid') }}</th>
                <th scope="col" class="text-right font-semibold px-2 py-2.5">{{ t('col.balance') }}</th>
                <th scope="col" class="text-left font-semibold px-2 py-2.5">{{ t('col.due') }}</th>
                <th scope="col" class="text-left font-semibold px-2 py-2.5">{{ t('col.status') }}</th>
                <th scope="col" class="text-left font-semibold px-5 py-2.5">{{ t('col.verified') }}</th>
              </tr>
            </thead>
            <tbody>
              <!-- The client's name is the control (Enter and Space, a name for screen
                   readers); clicking anywhere on the row is a mouse convenience. -->
              <tr v-for="inv in invoices" :key="inv.id" @click="open(inv.id)"
                :class="canOpen ? 'hover:bg-brand-surface/60 cursor-pointer focus-within:bg-brand-surface' : ''"
                class="border-b border-gray-50">
                <td class="px-5 py-3">
                  <button v-if="canOpen" type="button" @click.stop="open(inv.id)" class="block text-left text-gray-900 font-medium hover:underline">{{ inv.clientName || '—' }}</button>
                  <span v-else class="block text-gray-900 font-medium">{{ inv.clientName || '—' }}</span>
                  <span class="block text-[10px] text-gray-500">{{ inv.eimmigrationClientId || t('invoices.no_client_id') }}</span>
                </td>
                <td class="px-2 py-3 text-gray-700 whitespace-nowrap">{{ inv.invoiceId }}</td>
                <td class="px-2 py-3 text-right tabular-nums text-gray-700">{{ money(inv.totalCents) }}</td>
                <td class="px-2 py-3 text-right tabular-nums text-gray-700">{{ money(inv.paidCents) }}</td>
                <td class="px-2 py-3 text-right tabular-nums font-semibold text-gray-900">
                  {{ money(inv.balanceCents) }}
                  <span v-if="inv.balanceSource === 'computed'" class="block text-[9px] font-normal text-gray-500" :title="t('invoices.computed_hint')">{{ t('invoices.computed') }}</span>
                </td>
                <td class="px-2 py-3 whitespace-nowrap text-gray-700 tabular-nums">
                  {{ shortDate(inv.nextInstallmentDate || inv.dueDate) }}
                  <span v-if="inv.nextInstallmentDate" class="block text-[9px] text-gray-500">{{ t('invoices.next_installment') }}</span>
                </td>
                <td class="px-2 py-3"><StatusPill :status="inv.status" /></td>
                <td class="px-5 py-3 text-gray-500 whitespace-nowrap tabular-nums">
                  {{ shortDate(inv.lastReportDate) }}
                  <span v-if="inv.notInLatestReport" class="block text-[9px] text-amber-700 font-semibold">{{ t('invoices.not_in_latest') }}</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- Phone: one card per invoice -->
        <ul class="md:hidden divide-y divide-gray-100">
          <li v-for="inv in invoices" :key="inv.id">
            <button @click="open(inv.id)" :disabled="!canOpen" class="w-full text-left px-4 py-3.5 enabled:hover:bg-brand-surface/60">
              <div class="flex items-start justify-between gap-3">
                <div class="min-w-0">
                  <p class="text-sm font-ui font-medium text-gray-900 truncate">{{ inv.clientName || '—' }}</p>
                  <p class="text-[11px] font-ui text-gray-500">{{ inv.invoiceId }} · {{ t('due_on', { date: shortDate(inv.nextInstallmentDate || inv.dueDate) }) }}</p>
                </div>
                <p class="text-sm font-ui font-semibold tabular-nums text-gray-900">{{ money(inv.balanceCents) }}</p>
              </div>
              <div class="mt-2"><StatusPill :status="inv.status" /></div>
            </button>
          </li>
        </ul>
      </template>
    </section>

    <!-- Detail panel -->
    <div v-if="selectedId" ref="panelRef" class="fixed inset-0 z-30 flex" role="dialog" aria-modal="true" aria-labelledby="inv-detail-h" @keydown.esc="close" @keydown.tab="trapTab(panelRef, $event)">
      <button class="flex-1 scrim-soft" :aria-label="t('invoices.close_details')" @click="close"></button>
      <div class="w-full max-w-xl bg-white shadow-2xl flex flex-col">
        <div class="px-5 py-4 border-b border-gray-100 flex items-start gap-3">
          <div class="min-w-0 flex-1">
            <h2 id="inv-detail-h" class="font-heading text-xl text-gray-900 truncate">{{ detail?.clientName || t('col.invoice') }}</h2>
            <p class="text-xs font-ui text-gray-500 mt-0.5">{{ detail?.invoiceId }} <span v-if="detail?.eimmigrationClientId">· {{ t('invoices.client_id', { id: detail.eimmigrationClientId }) }}</span></p>
          </div>
          <button ref="closeBtn" @click="close" class="p-2 rounded-lg text-gray-500 hover:bg-brand-surface" :aria-label="t('close')">
            <i class="fa-solid fa-xmark" aria-hidden="true"></i>
          </button>
        </div>
        <LoadError v-if="detailError" :message="detailError" @retry="open(selectedId)" />
        <div v-else-if="!detail" class="p-8 text-center text-sm text-gray-500 font-ui">{{ t('loading') }}</div>
        <div v-else class="flex-1 overflow-y-auto p-5 space-y-5 text-xs font-ui">
          <div class="flex flex-wrap items-center gap-2">
            <StatusPill :status="detail.status" />
            <span v-if="detail.sourceStatus" class="text-gray-500">{{ t('invoices.source_status', { status: detail.sourceStatus }) }}</span>
          </div>
          <p v-if="detail.reviewReason" class="bg-violet-50 text-violet-900 rounded-lg px-3 py-2">{{ detail.reviewReason }}</p>
          <p v-if="detail.notInLatestReport" class="bg-amber-50 text-amber-900 rounded-lg px-3 py-2">{{ t('invoices.absent_note') }}</p>

          <dl class="grid grid-cols-2 gap-x-4 gap-y-3">
            <div v-for="f in detailFields" :key="f.label">
              <dt class="text-[10px] uppercase tracking-[0.1em] text-gray-500 font-semibold">{{ f.label }}</dt>
              <dd class="text-gray-900 mt-0.5 tabular-nums">{{ f.value }}</dd>
            </div>
          </dl>

          <section>
            <h3 class="text-[10px] uppercase tracking-[0.1em] text-gray-500 font-semibold mb-2">{{ t('detail.payments') }}</h3>
            <p v-if="!detail.payments.length" class="text-gray-500">{{ t('detail.no_payments') }}</p>
            <ul v-else class="divide-y divide-gray-100 ring-1 ring-gray-100 rounded-lg">
              <li v-for="p in detail.payments" :key="p.id" class="px-3 py-2 flex items-center gap-3">
                <span class="tabular-nums text-gray-700 w-24">{{ shortDate(p.payment_date) }}</span>
                <span class="flex-1 text-gray-600 capitalize">{{ p.payment_type }}<span v-if="p.method"> · {{ p.method }}</span></span>
                <span class="tabular-nums font-semibold text-gray-900">{{ money(p.amount_cents) }}</span>
              </li>
            </ul>
          </section>

          <section>
            <h3 class="text-[10px] uppercase tracking-[0.1em] text-gray-500 font-semibold mb-2">monday.com</h3>
            <p v-if="!detail.mondayLinks.length" class="text-gray-500">{{ notLinked[0] }}<router-link :to="{ name: 'BillingMatching' }" class="text-brand-navy underline">{{ t('detail.link_it') }}</router-link>{{ notLinked[1] }}</p>
            <ul v-else><li v-for="l in detail.mondayLinks" :key="l.external_id" class="text-gray-700">{{ l.external_label || l.external_id }} <span class="text-gray-500">({{ t(l.method === 'manual' ? 'detail.linked_by_staff' : 'detail.matched_by_id') }})</span></li></ul>
          </section>

          <section>
            <h3 class="text-[10px] uppercase tracking-[0.1em] text-gray-500 font-semibold mb-2">{{ t('history') }}</h3>
            <ol class="space-y-2">
              <li v-for="r in detail.revisions" :key="r.id" class="ring-1 ring-gray-100 rounded-lg px-3 py-2">
                <p class="text-gray-500">{{ shortDate(r.created_at) }} · {{ t('detail.import_no', { id: r.import_job_id }) }}</p>
                <p class="text-gray-800 mt-1">{{ invoiceHistory(r.changes, lang) }}</p>
              </li>
            </ol>
          </section>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useBillingApi } from '../api.js'
import { money as moneyIn, shortDate as dateIn } from '../format.js'
import { invoiceHistory, around } from '../billingText.js'
import { useT } from '../../../i18n/translator.js'
import { BILLING } from '../../../i18n/billing.js'
import { can } from '../../../composables/useAuth.js'

// The list is basic payment status (billing.status); an invoice's payments,
// revisions and monday.com links are billing records (billing.view).
const canOpen = can('billing.view')
import StatusPill from '../components/StatusPill.vue'
import LoadError from '../../../components/LoadError.vue'
import { latestOnly } from '../../../composables/useApi.js'
import { trapTab, rememberFocus } from '../../../utils/focusTrap.js'

// label: a word in i18n/billing.js.
const FILTERS = [
  { key: '', label: 'filter.all' },
  { key: 'overdue', label: 'filter.overdue' },
  { key: 'needs_review', label: 'filter.needs_review' },
  { key: 'partial', label: 'filter.partial' },
  { key: 'unpaid', label: 'filter.unpaid' },
  { key: 'paid', label: 'filter.paid' },
  { key: 'void', label: 'filter.void' },
  { key: 'absent', label: 'filter.absent' },
]

const { t, lang, locale } = useT(BILLING)
const money = (cents) => moneyIn(cents, locale.value)
const shortDate = (value) => dateIn(value, locale.value)
// "Client not linked yet. {link}." around the link.
const notLinked = computed(() => around(t('detail.not_linked'), 'link'))

const api = useBillingApi()
const route = useRoute()
const router = useRouter()
const invoices = ref([])
const loading = ref(true)
const error = ref('')
const search = ref(String(route.query.search || ''))
const filter = ref(route.query.absent === 'true' ? 'absent' : String(route.query.status || ''))
const selectedId = ref(null)
const detail = ref(null)
const closeBtn = ref(null)

let timer = null
watch(search, () => {
  clearTimeout(timer)
  timer = setTimeout(load, 250)
})

function setFilter(key) {
  filter.value = key
  router.replace({ query: key === 'absent' ? { absent: 'true' } : key ? { status: key } : {} })
  load()
}

// A slow answer for an earlier filter or search never replaces a newer one.
const latestList = latestOnly()
async function load() {
  loading.value = true
  error.value = ''
  try {
    const params = {}
    if (filter.value === 'absent') params.absent = 'true'
    else if (filter.value) params.status = filter.value
    if (search.value.trim()) params.search = search.value.trim()
    const r = await latestList(() => api.invoices(params))
    if (r.current) invoices.value = r.value
  } catch (err) {
    error.value = t('invoices.load_error', { message: err.message })
  } finally {
    loading.value = false
  }
}

// The panel is modal: focus starts on its close button, Tab stays inside, and
// focus returns to the row that opened it. A failed detail load is shown in
// the panel; the list behind it stays.
const panelRef = ref(null)
const detailError = ref('')
let opener = null
async function open(id) {
  if (!canOpen) return
  if (!selectedId.value) opener = rememberFocus()
  selectedId.value = id
  detail.value = null
  detailError.value = ''
  await nextTick()
  closeBtn.value?.focus()
  try {
    const d = await api.invoice(id)
    if (selectedId.value === id) detail.value = d
  } catch (err) {
    if (selectedId.value === id) detailError.value = t('invoices.detail_error', { message: err.message })
  }
}
function close() {
  selectedId.value = null
  detail.value = null
  detailError.value = ''
  opener?.restore()
  opener = null
}

const detailFields = computed(() => {
  const d = detail.value
  if (!d) return []
  return [
    { label: t('detail.invoice_total'), value: money(d.totalCents) },
    { label: t('detail.amount_paid'), value: money(d.paidCents) },
    { label: t('detail.balance'), value: `${money(d.balanceCents)}${d.balanceSource === 'computed' ? t('detail.computed') : ''}` },
    { label: t('detail.invoice_date'), value: shortDate(d.invoiceDate) },
    { label: t('detail.due_date'), value: shortDate(d.dueDate) },
    { label: t('detail.payment_plan'), value: d.paymentPlanText || '—' },
    { label: t('detail.autopay'), value: d.autopay == null ? '—' : t(d.autopay ? 'detail.yes' : 'detail.no') },
    { label: t('detail.next_installment'), value: d.nextInstallmentDate ? `${shortDate(d.nextInstallmentDate)} · ${money(d.nextInstallmentCents)}` : '—' },
    { label: t('detail.last_payment'), value: shortDate(d.lastPaymentDate) },
    { label: t('detail.report_date'), value: shortDate(d.lastReportDate) },
    { label: t('detail.last_verified'), value: shortDate(d.lastVerifiedAt) },
  ]
})

onMounted(load)
</script>
