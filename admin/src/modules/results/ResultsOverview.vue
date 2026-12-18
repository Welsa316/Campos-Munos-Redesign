<template>
  <!-- The Results overview (the administrator's Home and the Results page):
       four figures against the period before, the chart beside the hours by
       task, and a rail with the goal and the one thing that stands out. Home
       adds the period and the latest activity. Container queries, not the
       window, decide the layout, so it holds beside the dock at any width.
       Everything arrives in motion: each card settles in, every figure
       counts up (and counts from the old value to the new one when a
       refresh brings new numbers), the goal bar fills, the task columns
       rise, the activity rows step in. Reduced motion shows it all at once. -->
  <div class="rd-canvas">
    <div class="results-overview font-ui">
      <ul class="rd-kpis" role="list">
        <li v-for="(k, i) in kpis" :key="k.key" class="rd-card rd-kpi rd-enter" :style="{ '--enter-delay': `${45 + i * 20}ms` }">
          <div class="rd-kpi-heading">
            <h2 class="font-ui">{{ k.label }}</h2>
            <span class="rd-icon-tile"><FaIcon :name="k.icon" /></span>
          </div>
          <p class="rd-kpi-value tabular-nums">
            <CountUp v-if="k.num != null" :value="k.num" :format="k.show" :delay="45 + i * 20" minor-class="rd-money-minor" />
            <template v-else>—</template>
          </p>
          <div class="rd-kpi-comparison rd-late">
            <DeltaBadge :delta="k.delta" :format="k.formatDelta" size="sm" />
            <span v-if="k.before" class="tabular-nums">{{ k.before }}</span>
          </div>
          <p class="rd-kpi-note rd-late">{{ k.sub }}</p>
        </li>
      </ul>

      <section class="rd-card rd-chart rd-enter" :aria-labelledby="`${uid}-chart`">
        <div class="rd-card-heading">
          <h2 :id="`${uid}-chart`" class="font-ui">{{ chartTitle || t('chart.heading') }}</h2>
          <FaIcon name="chart-line" class="rd-heading-icon" />
        </div>
        <ResultsChart :metrics="metrics" :buckets="data.current.buckets" :previous-buckets="data.previous.buckets" :step="data.current.step" />
      </section>

      <TaskHoursCard class="rd-enter" :tasks="cur.tasks" />

      <aside class="rd-rail" :aria-label="t('rail.heading')">
        <slot name="rail-top" />
        <h2 class="rd-rail-heading font-ui">{{ t('rail.heading') }}</h2>
        <!-- The goal: on the theme's navigation colour, the one dark card. -->
        <section class="rd-goal rd-enter" :aria-labelledby="`${uid}-goal`">
          <div class="rd-goal-heading">
            <span class="rd-goal-icon"><FaIcon name="clock" /></span>
            <h2 :id="`${uid}-goal`" class="font-ui">{{ t('goal.title') }}</h2>
          </div>
          <div class="rd-goal-figure tabular-nums">
            <CountUp :value="cur.totalHours" :format="(v) => fmt.hours(v, locale)" :delay="70" />
            <p>{{ t('goal.of', { goal: fmt.hours(goal.target, locale) }) }}</p>
          </div>
          <p class="rd-goal-progress">{{ progressWords[0] }}<CountUp :value="goal.progress" :format="(v) => fmt.percent(v, locale)" :delay="70" />{{ progressWords[1] }}</p>
          <div class="rd-goal-track" role="progressbar" :aria-valuenow="Math.round(goal.progress * 100)" aria-valuemin="0" aria-valuemax="100"
            :aria-labelledby="`${uid}-goal`" :aria-valuetext="`${fmt.hours(cur.totalHours, locale)} h ${t('goal.of', { goal: fmt.hours(goal.target, locale) })}`">
            <span :style="{ width: `${Math.min(100, goal.progress * 100)}%` }"></span>
          </div>
          <p class="rd-goal-target">{{ goal.kind === 'month' ? t('goal.month', { goal: fmt.hours(goal.target, locale) }) : t('goal.period', { goal: fmt.hours(goal.target, locale), days: goal.days }) }}</p>
          <p class="rd-goal-pace rd-late"><FaIcon name="chart-line" />{{ goalLine }}</p>
          <button v-if="editable" type="button" class="rd-goal-edit" @click="$emit('edit-goal')">{{ t('goal.change') }}</button>
        </section>

        <section class="rd-card rd-insight rd-enter" :aria-labelledby="`${uid}-insight`">
          <div class="rd-insight-heading">
            <span class="rd-insight-icon"><FaIcon name="bolt" /></span>
            <h2 :id="`${uid}-insight`" class="font-ui">{{ t('insight.title') }}</h2>
          </div>
          <p :key="insightText" class="rd-insight-copy rd-late">{{ insightText }}</p>
          <p v-if="insightRow" class="rd-insight-note rd-late">{{ t('insight.note') }}</p>
        </section>
      </aside>

      <RecentActivity v-if="showActivity" class="rd-enter" :items="activity" :failed="activityFailed" :now="activityNow" />
    </div>
  </div>
</template>

<script setup>
import { computed, useId } from 'vue'
import { useT } from '../../i18n/translator.js'
import { RESULTS } from '../../i18n/results.js'
import FaIcon from '../../components/FaIcon.vue'
import ResultsChart from './ResultsChart.vue'
import DeltaBadge from './DeltaBadge.vue'
import TaskHoursCard from './TaskHoursCard.vue'
import RecentActivity from './RecentActivity.vue'
import CountUp from './CountUp.vue'
import * as fmt from './format.js'

// data: GET /api/results. editable: the page offers "Change the goal" (Home does not).
const props = defineProps({
  data: { type: Object, required: true },
  editable: { type: Boolean, default: false },
  // The chart card's title ("This month so far" on Home).
  chartTitle: { type: String, default: '' },
  // Home: the latest lines of the activity log (RecentActivity.vue).
  showActivity: { type: Boolean, default: false },
  activity: { type: Array, default: null },
  activityFailed: { type: Boolean, default: false },
  activityNow: { type: Number, default: () => Date.now() },
})
defineEmits(['edit-goal'])
const { t, locale } = useT(RESULTS)
const uid = useId()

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

const metrics = computed(() => {
  const c = cur.value, p = prev.value, l = locale.value
  return [
    {
      key: 'hours', label: t('metric.hours'),
      value: c.totalHours, headlineFor: (v) => `${fmt.hours(v, l)} h`,
      delta: fmt.delta(c.totalHours, p.totalHours, { kind: 'hours' }), formatDelta: deltaWords('hours'),
      points: c.hoursPoints, previousPoints: p.hoursPoints,
      format: (v) => `${fmt.hours(v, l)} h`, axis: (v) => fmt.hours(v, l),
    },
    {
      key: 'collected', label: t('metric.collected'),
      value: c.collected.cents, headlineFor: (v) => fmt.money(v, l),
      delta: fmt.delta(c.collected.cents, p.collected.cents, { kind: 'money' }), formatDelta: deltaWords('money'),
      points: c.collected.points, previousPoints: p.collected.points,
      format: (v) => fmt.moneyText(v, l), axis: (v) => fmt.moneyShort(v, l),
    },
    {
      key: 'callbacks', label: t('metric.callbacks'),
      value: c.calls.calledBack, headlineFor: (v) => fmt.count(v, l),
      delta: fmt.delta(c.calls.calledBack, p.calls.calledBack), formatDelta: deltaWords('count'),
      points: c.calls.calledBackPoints, previousPoints: p.calls.calledBackPoints,
      format: (v) => fmt.count(v, l), axis: (v) => fmt.count(v, l),
    },
    {
      key: 'reminders', label: t('metric.reminders'),
      value: c.reminders.sent, headlineFor: (v) => fmt.count(v, l),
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

// "{percent} of goal" around a percent that counts up.
const progressWords = computed(() => t('goal.progress', { percent: '\u0000' }).split('\u0000'))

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
      num: callable ? c.calls.callBackRate : null, show: (v) => fmt.percent(v, l),
      delta: callable && p.calls.callBackRate != null ? fmt.delta(c.calls.callBackRate, p.calls.callBackRate, { kind: 'rate' }) : fmt.delta(null, null),
      formatDelta: deltaWords('rate'),
      sub: callable ? t('kpi.callbacks_sub', { back: fmt.count(c.calls.calledBack, l), callable: fmt.count(callable, l), waiting: fmt.count(c.calls.waiting, l) }) : t('kpi.callbacks_none'),
      before: p.calls.callBackRate != null ? before(fmt.percent(p.calls.callBackRate, l)) : '',
    },
    {
      key: 'speed', icon: 'clock', label: t('kpi.speed'),
      num: c.calls.medianMinutesToCallBack, show: (v) => fmt.duration(v),
      delta: fmt.delta(c.calls.medianMinutesToCallBack, p.calls.medianMinutesToCallBack, { kind: 'minutes', lowerIsBetter: true }),
      formatDelta: deltaWords('minutes'),
      sub: t('kpi.speed_sub'),
      before: p.calls.medianMinutesToCallBack != null ? before(fmt.duration(p.calls.medianMinutesToCallBack)) : '',
    },
    {
      key: 'reminders', icon: 'bell', label: t('kpi.reminders'),
      num: c.reminders.delivered, show: (v) => fmt.count(v, l),
      delta: fmt.delta(c.reminders.delivered, p.reminders.delivered), formatDelta: deltaWords('count'),
      sub: c.reminders.sent
        ? t('kpi.reminders_sub', { rate: fmt.percent(c.reminders.deliveredRate, l), sent: fmt.count(c.reminders.sent, l), read: fmt.count(c.reminders.read, l) })
        : t('kpi.reminders_none'),
      before: before(fmt.count(p.reminders.delivered, l)),
    },
    {
      key: 'paid', icon: 'file-invoice-dollar', label: t('kpi.paid', { days: paid.days }),
      num: paid.cents, show: (v) => fmt.money(v, l),
      delta: fmt.delta(paid.cents, paidBefore.cents, { kind: 'money' }), formatDelta: deltaWords('money'),
      sub: paid.clients ? t('kpi.paid_sub', { count: paid.clients }) : t('kpi.paid_none'),
      before: before(fmt.moneyText(paidBefore.cents, l)),
    },
  ]
})
</script>

<!-- The overview's layout and cards (shared with TaskHoursCard and RecentActivity). -->
<style src="./resultsDashboard.css"></style>
