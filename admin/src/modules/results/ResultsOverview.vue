<template>
  <!-- The Results landing (and the administrator's Home): the chart beside
       the goal and the one thing that stands out, then four figures against
       the period before. One short fade on load; nothing moves on scroll. -->
  <div class="ro-in flex flex-col gap-3 sm:gap-4">
    <div class="grid grid-cols-1 lg:grid-cols-3 gap-3 sm:gap-4">
      <section :class="large ? 'sm:p-6 rounded-3xl' : 'sm:p-5 rounded-2xl'" class="ro-card lg:col-span-2 bg-white ring-1 ring-gray-200 p-4 min-w-0" :aria-label="t('page.title')" style="--i: 0">
        <ResultsChart :metrics="metrics" :buckets="data.current.buckets" :previous-buckets="data.previous.buckets" :step="data.current.step" :tall="large" />
      </section>

      <div class="flex flex-col gap-3 sm:gap-4 min-w-0">
        <!-- The goal: on the theme's navigation colour, the one dark card. -->
        <section :class="large ? 'p-6 sm:p-7 rounded-3xl' : 'p-5 rounded-2xl'" class="ro-card glass glass-navy flex flex-col" style="--i: 1" :aria-labelledby="`ro-goal-${uid}`">
          <div class="flex items-start justify-between gap-3">
            <h3 :id="`ro-goal-${uid}`" class="font-ui text-[13px] font-semibold text-glass-navy-ink opacity-85 flex items-center gap-1.5">
              <FaIcon name="clock" class="text-[12px]" />{{ t('goal.title') }}
            </h3>
            <button v-if="editable" type="button" @click="$emit('edit-goal')"
              class="text-[12px] font-semibold text-glass-navy-ink opacity-85 hover:opacity-100 underline underline-offset-2 decoration-1 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--summary-b-text)]">{{ t('goal.change') }}</button>
          </div>
          <p class="mt-4 flex items-baseline gap-2 text-glass-navy-ink">
            <span :class="large ? 'text-[56px] sm:text-[64px]' : 'text-[44px]'" class="font-light tracking-tight leading-none tabular-nums">{{ fmt.hours(data.current.totalHours, locale) }}</span>
            <span class="text-[15px] opacity-80">{{ t('goal.of', { goal: fmt.hours(goal.target, locale) }) }}</span>
          </p>
          <div class="mt-4 h-2 rounded-full overflow-hidden" style="background: color-mix(in srgb, var(--summary-b-text) 20%, transparent)"
            role="progressbar" :aria-valuenow="Math.round(goal.progress * 100)" aria-valuemin="0" aria-valuemax="100" :aria-labelledby="`ro-goal-${uid}`">
            <div class="h-full rounded-full ro-bar" :style="{ width: `${Math.max(goal.progress > 0 ? 2 : 0, goal.progress * 100)}%`, background: 'var(--summary-b-text)' }"></div>
          </div>
          <p class="mt-3 text-[12px] text-glass-navy-ink opacity-80 flex flex-wrap justify-between gap-x-3 gap-y-1">
            <span>{{ goal.kind === 'month' ? t('goal.month', { goal: fmt.hours(goal.target, locale) }) : t('goal.period', { goal: fmt.hours(goal.target, locale), days: goal.days }) }}</span>
            <span class="font-semibold opacity-100">{{ goalLine }}</span>
          </p>
        </section>

        <section :class="large ? 'p-6 sm:p-7 rounded-3xl' : 'p-5 rounded-2xl'" class="ro-card bg-white ring-1 ring-gray-200 flex-1 flex flex-col" style="--i: 2" :aria-labelledby="`ro-insight-${uid}`">
          <h3 :id="`ro-insight-${uid}`" class="font-ui text-[13px] font-semibold text-gray-600 flex items-center gap-1.5">
            <FaIcon name="bolt" class="text-[12px] text-brand-navy" />{{ t('insight.title') }}
          </h3>
          <p :class="large ? 'text-[17px] sm:text-[19px]' : 'text-[15px]'" class="mt-2.5 leading-snug text-gray-900 font-medium">{{ insightText }}</p>
          <p v-if="insightRow" class="mt-auto pt-3 text-[11.5px] text-gray-500">{{ t('insight.note') }}</p>
        </section>
      </div>
    </div>

    <ul class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3 sm:gap-4" role="list">
      <li v-for="(k, i) in kpis" :key="k.key" :style="{ '--i': 3 + i }"
        :class="large ? 'rounded-3xl p-5 sm:p-6' : 'rounded-2xl p-4 sm:p-5'"
        class="ro-card bg-white ring-1 ring-gray-200 hover:ring-gray-300 transition-colors flex flex-col min-w-0">
        <p class="text-[12.5px] font-semibold text-gray-600 flex items-center gap-1.5">
          <FaIcon :name="k.icon" class="text-[12px] text-gray-400" />{{ k.label }}
        </p>
        <p class="mt-2.5 flex items-baseline justify-between gap-2 flex-wrap">
          <span :class="large ? 'text-[38px] sm:text-[42px]' : 'text-[30px]'" class="font-light tracking-tight leading-none text-gray-900 tabular-nums">
            {{ k.value.main }}<span v-if="k.value.minor" class="text-[0.55em] text-gray-500 align-[0.6em]">{{ k.value.minor }}</span>
          </span>
          <DeltaBadge :delta="k.delta" :format="k.formatDelta" />
        </p>
        <p class="mt-2 text-[12px] text-gray-600 leading-snug">{{ k.sub }}</p>
        <p v-if="k.before" class="mt-0.5 text-[11.5px] text-gray-500 tabular-nums">{{ k.before }}</p>
      </li>
    </ul>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { useT } from '../../i18n/translator.js'
import { RESULTS } from '../../i18n/results.js'
import FaIcon from '../../components/FaIcon.vue'
import ResultsChart from './ResultsChart.vue'
import DeltaBadge from './DeltaBadge.vue'
import * as fmt from './format.js'

// data: GET /api/results. editable: the page offers "Change the goal" (Home does not).
const props = defineProps({
  data: { type: Object, required: true },
  editable: { type: Boolean, default: false },
  // Home: the overview is the whole page, so everything runs bigger.
  large: { type: Boolean, default: false },
})
defineEmits(['edit-goal'])
const { t, locale } = useT(RESULTS)
const uid = Math.random().toString(36).slice(2, 8)

const cur = computed(() => props.data.current)
const prev = computed(() => props.data.previous)

// "12 %", "3 pts", or the difference in the figure's own units.
const deltaWords = (kind) => (value, unit) => {
  if (unit === 'pct') return locale.value === 'es-US' ? `${value} %` : `${value}%`
  if (unit === 'pts') return `${value} pts`
  if (kind === 'money') return fmt.moneyText(value, locale.value)
  if (kind === 'hours') return `${fmt.hours(value, locale.value)} h`
  if (kind === 'minutes') return fmt.duration(value)
  return fmt.count(value, locale.value)
}
const plain = (s) => ({ main: s, minor: '' })

const metrics = computed(() => {
  const c = cur.value, p = prev.value, l = locale.value
  return [
    {
      key: 'hours', label: t('metric.hours'),
      headline: plain(`${fmt.hours(c.totalHours, l)} h`),
      delta: fmt.delta(c.totalHours, p.totalHours, { kind: 'hours' }), formatDelta: deltaWords('hours'),
      points: c.hoursPoints, previousPoints: p.hoursPoints,
      format: (v) => `${fmt.hours(v, l)} h`, axis: (v) => fmt.hours(v, l),
    },
    {
      key: 'collected', label: t('metric.collected'),
      headline: fmt.money(c.collected.cents, l),
      delta: fmt.delta(c.collected.cents, p.collected.cents, { kind: 'money' }), formatDelta: deltaWords('money'),
      points: c.collected.points, previousPoints: p.collected.points,
      format: (v) => fmt.moneyText(v, l), axis: (v) => fmt.moneyShort(v, l),
    },
    {
      key: 'callbacks', label: t('metric.callbacks'),
      headline: plain(fmt.count(c.calls.calledBack, l)),
      delta: fmt.delta(c.calls.calledBack, p.calls.calledBack), formatDelta: deltaWords('count'),
      points: c.calls.calledBackPoints, previousPoints: p.calls.calledBackPoints,
      format: (v) => fmt.count(v, l), axis: (v) => fmt.count(v, l),
    },
    {
      key: 'reminders', label: t('metric.reminders'),
      headline: plain(fmt.count(c.reminders.sent, l)),
      delta: fmt.delta(c.reminders.sent, p.reminders.sent), formatDelta: deltaWords('count'),
      points: c.reminders.sentPoints, previousPoints: p.reminders.sentPoints,
      format: (v) => fmt.count(v, l), axis: (v) => fmt.count(v, l),
    },
  ]
})

const goal = computed(() => fmt.goalFor({
  fromDay: cur.value.from, toDay: cur.value.to, today: props.data.today,
  totalHours: cur.value.totalHours, goalHours: props.data.settings.goalHours,
}))
const goalLine = computed(() => {
  const g = goal.value, l = locale.value
  if (g.progress >= 1) return t('goal.reached')
  if (g.pace != null) return t('goal.pace', { hours: fmt.hours(g.pace, l) })
  return t('goal.left', { hours: fmt.hours(g.target - cur.value.totalHours, l) })
})

const insightRow = computed(() => fmt.insight(cur.value, prev.value, locale.value))
const insightText = computed(() => (insightRow.value ? t(insightRow.value.key, insightRow.value.vars) : t('insight.none')))

// Four figures the chart's tabs do not already show (hours and money live
// there and in the goal): how well missed calls are returned, how fast, and
// what the payment reminders reached and brought in.
const kpis = computed(() => {
  const c = cur.value, p = prev.value, l = locale.value
  const callable = c.calls.missed - c.calls.withheld
  const before = (v) => t('delta.vs', { value: v })
  const paid = c.reminders.paidAfter, paidBefore = p.reminders.paidAfter
  return [
    {
      key: 'callbacks', icon: 'phone-volume', label: t('kpi.callbacks'),
      value: plain(callable ? fmt.percent(c.calls.callBackRate, l) : '—'),
      delta: callable && p.calls.callBackRate != null ? fmt.delta(c.calls.callBackRate, p.calls.callBackRate, { kind: 'rate' }) : fmt.delta(null, null),
      formatDelta: deltaWords('rate'),
      sub: callable ? t('kpi.callbacks_sub', { back: fmt.count(c.calls.calledBack, l), callable: fmt.count(callable, l), waiting: fmt.count(c.calls.waiting, l) }) : t('kpi.callbacks_none'),
      before: p.calls.callBackRate != null ? before(fmt.percent(p.calls.callBackRate, l)) : '',
    },
    {
      key: 'speed', icon: 'clock', label: t('kpi.speed'),
      value: plain(fmt.duration(c.calls.medianMinutesToCallBack)),
      delta: fmt.delta(c.calls.medianMinutesToCallBack, p.calls.medianMinutesToCallBack, { kind: 'minutes', lowerIsBetter: true }),
      formatDelta: deltaWords('minutes'),
      sub: t('kpi.speed_sub'),
      before: p.calls.medianMinutesToCallBack != null ? before(fmt.duration(p.calls.medianMinutesToCallBack)) : '',
    },
    {
      key: 'reminders', icon: 'bell', label: t('kpi.reminders'),
      value: plain(fmt.count(c.reminders.delivered, l)),
      delta: fmt.delta(c.reminders.delivered, p.reminders.delivered), formatDelta: deltaWords('count'),
      sub: c.reminders.sent
        ? t('kpi.reminders_sub', { rate: fmt.percent(c.reminders.deliveredRate, l), sent: fmt.count(c.reminders.sent, l), read: fmt.count(c.reminders.read, l) })
        : t('kpi.reminders_none'),
      before: before(fmt.count(p.reminders.delivered, l)),
    },
    {
      key: 'paid', icon: 'file-invoice-dollar', label: t('kpi.paid', { days: paid.days }),
      value: fmt.money(paid.cents, l),
      delta: fmt.delta(paid.cents, paidBefore.cents, { kind: 'money' }), formatDelta: deltaWords('money'),
      sub: paid.clients ? t('kpi.paid_sub', { count: paid.clients }) : t('kpi.paid_none'),
      before: before(fmt.moneyText(paidBefore.cents, l)),
    },
  ]
})
</script>

<style scoped>
/* One short, staggered fade on load (the cards carry --i). */
.ro-in .ro-card { animation: ro-in 0.45s cubic-bezier(0.22, 1, 0.36, 1) both; animation-delay: calc(var(--i, 0) * 60ms); }
@keyframes ro-in { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
.ro-bar { transition: width 0.6s cubic-bezier(0.22, 1, 0.36, 1); }
@media (prefers-reduced-motion: reduce) {
  .ro-in .ro-card { animation: none; }
  .ro-bar { transition: none; }
}
</style>
