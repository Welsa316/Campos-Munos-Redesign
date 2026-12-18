<template>
  <div class="h-dvh flex flex-col bg-brand-surface overflow-hidden">
    <PortalHeader :title="t('page.title')" />

    <div class="flex-1 overflow-y-auto overflow-x-hidden">
      <div class="max-w-[1240px] mx-auto px-4 sm:px-6 py-6 flex flex-col gap-4 sm:gap-5 font-ui">
        <div class="flex flex-col lg:flex-row lg:items-end lg:justify-between gap-3">
          <div class="min-w-0">
            <h2 class="font-ui text-[22px] sm:text-[26px] font-semibold tracking-tight text-gray-900">{{ t('heading') }}</h2>
            <p class="text-[13px] text-gray-600 mt-1 max-w-2xl">{{ t('intro') }}</p>
          </div>
          <!-- The period: presets, or any two days. -->
          <form class="flex flex-wrap items-end gap-2" :aria-label="t('period.label')" @submit.prevent="loadCustom">
            <div role="radiogroup" :aria-label="t('period.label')" class="flex flex-wrap rounded-lg ring-1 ring-gray-300 p-0.5 bg-white" @keydown="presetKeys">
              <button v-for="(p, i) in PRESETS" :key="p" ref="presetEls" type="button" role="radio" :aria-checked="preset === p"
                :tabindex="preset === p || (!preset && i === 0) ? 0 : -1" @click="choose(p)"
                :class="preset === p ? 'bg-brand-navy text-white' : 'text-gray-600 hover:bg-brand-surface'"
                class="h-8 px-2.5 rounded-md text-[12px] font-semibold whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-navy">{{ t(`preset.${p}`) }}</button>
            </div>
            <div class="flex items-end gap-2">
              <label class="text-[11px] font-semibold text-gray-700">{{ t('filters.from') }}
                <input v-model="from" type="date" :max="to || today || undefined" @change="loadCustom"
                  class="mt-1 block h-9 text-[13px] px-2 rounded-lg bg-white border border-gray-300 focus:border-brand-navy focus:outline-none" />
              </label>
              <label class="text-[11px] font-semibold text-gray-700">{{ t('filters.to') }}
                <input v-model="to" type="date" :min="from || undefined" :max="today || undefined" @change="loadCustom"
                  class="mt-1 block h-9 text-[13px] px-2 rounded-lg bg-white border border-gray-300 focus:border-brand-navy focus:outline-none" />
              </label>
            </div>
          </form>
        </div>

        <p v-if="data" class="text-[12.5px] text-gray-600 -mt-1 sm:-mt-2 tabular-nums">
          <span class="font-semibold text-gray-800">{{ fmt.rangeText(data.current.from, data.current.to, locale) }}</span>
          · {{ t('compared', { range: fmt.rangeText(data.previous.from, data.previous.to, locale) }) }}
        </p>

        <p v-if="loading && !data" class="py-16 text-center text-sm text-gray-500" role="status">{{ t('loading') }}</p>
        <div v-else-if="failed && !data" class="bg-white rounded-2xl ring-1 ring-gray-200"><LoadError :message="t('load_failed')" @retry="load" /></div>
        <p v-if="rangeError" role="alert" class="text-sm text-red-800 bg-red-50 rounded-lg px-4 py-3">{{ rangeError }}</p>

        <template v-if="data">
          <div :aria-busy="loading" :class="loading ? 'opacity-70' : ''" class="transition-opacity">
            <ResultsOverview :key="`${data.current.from}|${data.current.to}`" :data="data" editable @edit-goal="focusGoal" />
          </div>

          <!-- The detail behind each figure. -->
          <div class="grid grid-cols-1 lg:grid-cols-3 gap-3 sm:gap-4">
            <section v-for="g in groups" :key="g.key" class="bg-white rounded-2xl ring-1 ring-gray-200 p-4 sm:p-5 min-w-0" :aria-labelledby="`rv-${g.key}`">
              <h3 :id="`rv-${g.key}`" class="font-ui text-[14px] font-semibold text-gray-900 flex items-center gap-2">
                <FaIcon :name="g.icon" class="text-[13px] text-gray-400" />{{ g.title }}
              </h3>
              <dl class="mt-3 divide-y divide-gray-100">
                <div v-for="r in g.rows" :key="r.label" class="py-2 flex items-baseline justify-between gap-3">
                  <dt class="text-[13px] text-gray-600 min-w-0">{{ r.label }}</dt>
                  <dd class="text-right tabular-nums">
                    <span class="text-[14px] font-semibold text-gray-900">{{ r.value }}</span>
                    <span v-if="r.before != null" class="block text-[11px] text-gray-500">{{ t('delta.vs', { value: r.before }) }}</span>
                  </dd>
                </div>
              </dl>
              <p v-if="g.note" class="mt-3 text-[12px] text-gray-500 leading-snug">{{ g.note }}</p>
            </section>
          </div>

          <!-- How the hours are worked out, with the minutes and the goal to change. -->
          <section class="bg-white rounded-2xl ring-1 ring-gray-200 p-4 sm:p-6" aria-labelledby="rv-hours">
            <h3 id="rv-hours" class="font-ui text-[15px] font-semibold text-gray-900">{{ t('hours.heading') }}</h3>
            <p class="text-[13px] text-gray-600 mt-1 max-w-3xl">{{ t('hours.intro') }}</p>

            <form class="mt-4" @submit.prevent="save" novalidate>
              <div class="hidden md:grid grid-cols-[minmax(0,1fr)_6rem_8.5rem_5rem] gap-4 px-1 pb-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-gray-500 border-b border-gray-200">
                <span>{{ t('hours.task') }}</span><span class="text-right">{{ t('hours.done') }}</span><span>{{ t('hours.minutes') }}</span><span class="text-right">{{ t('hours.hours') }}</span>
              </div>
              <ul role="list" class="divide-y divide-gray-100">
                <li v-for="task in data.current.tasks" :key="task.key"
                  class="py-3 grid grid-cols-[minmax(0,1fr)_auto] md:grid-cols-[minmax(0,1fr)_6rem_8.5rem_5rem] gap-x-4 gap-y-2 items-center px-1">
                  <div class="min-w-0 col-span-2 md:col-span-1">
                    <p class="text-[13.5px] font-semibold text-gray-900">{{ t(`task.${task.key}`) }}</p>
                    <p class="text-[12px] text-gray-500 leading-snug">{{ t(`task.${task.key}.about`) }}</p>
                  </div>
                  <p class="text-[13px] text-gray-700 tabular-nums md:text-right">
                    <span class="md:hidden text-gray-500">{{ t('hours.done') }} </span>{{ fmt.count(task.count, locale) }}
                  </p>
                  <label class="flex items-center gap-2 text-[12px] text-gray-600 justify-self-end md:justify-self-start">
                    <span class="sr-only">{{ t('hours.minutes') }}: {{ t(`task.${task.key}`) }}</span>
                    <input v-model.number="draft.minutes[task.key]" type="number" inputmode="numeric" min="0" max="600" step="1"
                      class="w-20 h-9 text-[13px] text-right tabular-nums px-2 rounded-lg bg-white border border-gray-300 focus:border-brand-navy focus:outline-none" />
                    <span aria-hidden="true">min</span>
                  </label>
                  <p class="text-[13px] font-semibold text-gray-900 tabular-nums text-right col-span-2 md:col-span-1 -mt-1 md:mt-0">
                    <span class="md:hidden font-normal text-gray-500">{{ t('hours.hours') }} </span>{{ fmt.hours(draftHours(task), locale) }} h
                  </p>
                </li>
              </ul>
              <div class="mt-2 pt-3 border-t border-gray-200 flex flex-col md:flex-row md:items-end md:justify-between gap-4">
                <label class="text-[12px] font-semibold text-gray-700">{{ t('hours.goal') }}
                  <input ref="goalInput" v-model.number="draft.goalHours" type="number" inputmode="numeric" min="1" max="600" step="1"
                    class="mt-1 block w-28 h-9 text-[13px] text-right tabular-nums px-2 rounded-lg bg-white border border-gray-300 focus:border-brand-navy focus:outline-none" />
                  <span class="block mt-1 font-normal text-gray-500">{{ t('hours.goal_hint') }}</span>
                </label>
                <div class="flex items-center gap-3 md:justify-end">
                  <p class="text-[13px] text-gray-700 tabular-nums">{{ t('hours.total') }} <span class="font-semibold text-gray-900">{{ fmt.hours(draftTotal, locale) }} h</span></p>
                  <span class="text-[12px]" :class="saveState === 'failed' || saveState === 'invalid' ? 'text-red-800' : 'text-green-700'" role="status">{{ saveMessage }}</span>
                  <button type="submit" :disabled="!dirty || saveState === 'saving'"
                    class="h-9 px-4 rounded-lg bg-brand-navy text-white text-[13px] font-semibold hover:bg-brand-navy-dark disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-brand-navy">
                    {{ saveState === 'saving' ? t('hours.saving') : t('hours.save') }}
                  </button>
                </div>
              </div>
            </form>
          </section>
        </template>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, reactive, computed, onMounted, nextTick } from 'vue'
import { useApi, latestOnly } from '../../composables/useApi.js'
import { useT } from '../../i18n/translator.js'
import { RESULTS } from '../../i18n/results.js'
import PortalHeader from '../../components/portal/PortalHeader.vue'
import FaIcon from '../../components/FaIcon.vue'
import LoadError from '../../components/LoadError.vue'
import ResultsOverview from './ResultsOverview.vue'
import * as fmt from './format.js'

const { get, put } = useApi()
const { t, locale } = useT(RESULTS)

const PRESETS = ['this_month', 'last_month', 'last_90', 'this_year', 'since_launch']
const data = ref(null)
const loading = ref(false)
const failed = ref(false)
const rangeError = ref('')
const preset = ref('this_month')
const from = ref('')
const to = ref('')
const today = computed(() => data.value?.today || '')

const latest = latestOnly()
async function load(range = {}) {
  loading.value = true
  failed.value = false
  rangeError.value = ''
  const q = range.from ? `?from=${range.from}&to=${range.to}` : ''
  try {
    const r = await latest(() => get(`/api/results${q}`))
    if (!r.current) return
    const d = r.value
    data.value = d
    from.value = d.current.from
    to.value = d.current.to
    resetDraft()
  } catch (e) {
    if (e?.status === 400) rangeError.value = e.message || t('load_failed')
    else failed.value = true
  } finally {
    loading.value = false
  }
}

const shift = (day, n) => { const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10) }
function rangeOf(p) {
  const day = today.value
  if (!day) return {}
  if (p === 'this_month') return { from: `${day.slice(0, 8)}01`, to: day }
  if (p === 'last_month') { const end = shift(`${day.slice(0, 8)}01`, -1); return { from: `${end.slice(0, 8)}01`, to: end } }
  if (p === 'last_90') return { from: shift(day, -89), to: day }
  if (p === 'this_year') return { from: `${day.slice(0, 4)}-01-01`, to: day }
  return { from: data.value?.since || `${day.slice(0, 4)}-01-01`, to: day }
}
function choose(p) { preset.value = p; load(rangeOf(p)) }
function loadCustom() {
  if (!from.value || !to.value) return
  preset.value = PRESETS.find((p) => { const r = rangeOf(p); return r.from === from.value && r.to === to.value }) || ''
  load({ from: from.value, to: to.value })
}
const presetEls = ref([])
function presetKeys(e) {
  const k = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key]
  if (!k) return
  e.preventDefault()
  const i = (Math.max(0, PRESETS.indexOf(preset.value)) + k + PRESETS.length) % PRESETS.length
  choose(PRESETS[i])
  nextTick(() => presetEls.value?.[i]?.focus())
}

// --- the detail panels --------------------------------------------------------------
const groups = computed(() => {
  const c = data.value.current, p = data.value.previous, l = locale.value
  const n = (v) => fmt.count(v, l)
  const callsNote = !c.calls.complete && c.calls.logStartsAt
    ? t('calls.log_starts', { date: new Date(c.calls.logStartsAt).toLocaleDateString(l, { month: 'long', day: 'numeric', year: 'numeric' }) })
    : ''
  const importedOn = data.value.lastImportAt
    ? new Date(data.value.lastImportAt).toLocaleDateString(l, { month: 'long', day: 'numeric', year: 'numeric' })
    : null
  return [
    {
      key: 'calls', icon: 'phone-volume', title: t('calls.heading'), note: callsNote,
      rows: [
        { label: t('calls.missed'), value: n(c.calls.missed), before: n(p.calls.missed) },
        { label: t('calls.called_back'), value: n(c.calls.calledBack), before: n(p.calls.calledBack) },
        { label: t('calls.median'), value: fmt.duration(c.calls.medianMinutesToCallBack), before: fmt.duration(p.calls.medianMinutesToCallBack) },
        { label: t('calls.handled'), value: n(c.calls.handled) },
        { label: t('calls.waiting'), value: n(c.calls.waiting) },
        { label: t('calls.withheld'), value: n(c.calls.withheld) },
        { label: t('calls.after_hours'), value: n(c.calls.afterHours), before: n(p.calls.afterHours) },
      ],
    },
    {
      key: 'reminders', icon: 'bell', title: t('reminders.heading'),
      note: importedOn ? t('collected.note', { date: importedOn }) : t('collected.no_report'),
      rows: [
        { label: t('reminders.sent'), value: n(c.reminders.sent), before: n(p.reminders.sent) },
        { label: t('reminders.clients'), value: n(c.reminders.clients) },
        { label: t('reminders.delivered'), value: n(c.reminders.delivered), before: n(p.reminders.delivered) },
        { label: t('reminders.read'), value: n(c.reminders.read) },
        { label: t('reminders.failed'), value: n(c.reminders.failed) },
        { label: t('reminders.paid_after', { days: c.reminders.paidAfter.days }), value: fmt.moneyText(c.reminders.paidAfter.cents, l) },
      ],
    },
    {
      key: 'inbox', icon: 'inbox', title: t('inbox.heading'),
      rows: [
        { label: t('inbox.leads'), value: n(c.inbox.leads), before: n(p.inbox.leads) },
        { label: t('inbox.whatsapp_in'), value: n(c.inbox.whatsappIn), before: n(p.inbox.whatsappIn) },
        { label: t('inbox.sms_in'), value: n(c.inbox.smsIn), before: n(p.inbox.smsIn) },
        { label: t('inbox.replies'), value: n(c.inbox.whatsappOut + c.inbox.smsOut + c.inbox.emailOut), before: n(p.inbox.whatsappOut + p.inbox.smsOut + p.inbox.emailOut) },
      ],
    },
  ]
})

// --- the minutes and the goal ---------------------------------------------------------
const draft = reactive({ minutes: {}, goalHours: 20 })
const saveState = ref('')
function resetDraft() {
  draft.minutes = { ...data.value.settings.minutes }
  draft.goalHours = data.value.settings.goalHours
}
const validMinutes = (v) => Number.isInteger(v) && v >= 0 && v <= 600
const draftHours = (task) => (validMinutes(draft.minutes[task.key]) ? (task.count * draft.minutes[task.key]) / 60 : task.hours)
const draftTotal = computed(() => (data.value ? data.value.current.tasks.reduce((a, task) => a + draftHours(task), 0) : 0))
const changedMinutes = computed(() => {
  if (!data.value) return {}
  const saved = data.value.settings.minutes
  return Object.fromEntries(Object.entries(draft.minutes).filter(([k, v]) => v !== saved[k]))
})
const dirty = computed(() => data.value && (Object.keys(changedMinutes.value).length > 0 || draft.goalHours !== data.value.settings.goalHours))
const saveMessage = computed(() => ({ saved: t('hours.saved'), failed: t('hours.failed'), invalid: t('hours.invalid') }[saveState.value] || ''))

async function save() {
  const minutes = changedMinutes.value
  const goalChanged = draft.goalHours !== data.value.settings.goalHours
  if (!Object.values(minutes).every(validMinutes) || (goalChanged && !(Number.isInteger(draft.goalHours) && draft.goalHours >= 1 && draft.goalHours <= 600))) {
    saveState.value = 'invalid'
    return
  }
  saveState.value = 'saving'
  try {
    await put('/api/results/settings', {
      ...(Object.keys(minutes).length ? { minutes } : {}),
      ...(goalChanged ? { goalHours: draft.goalHours } : {}),
    })
    await load({ from: data.value.current.from, to: data.value.current.to })
    saveState.value = 'saved'
  } catch {
    saveState.value = 'failed'
  }
}

const goalInput = ref(null)
function focusGoal() {
  goalInput.value?.scrollIntoView({ block: 'center', behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
  goalInput.value?.focus({ preventScroll: true })
}

onMounted(() => load())
</script>
