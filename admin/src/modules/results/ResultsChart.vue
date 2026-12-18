<template>
  <!-- One figure at a time, this period against the period before. The tabs
       carry each figure's total and how it moved; the chart below draws the
       chosen one. Hover, or focus the chart and use the arrow keys, to read
       a point. -->
  <div class="results-chart flex flex-col min-w-0">
    <div role="tablist" :aria-label="t('chart.metrics')" class="rc-tabs"
      @keydown="tabKeys">
      <button v-for="(m, i) in metrics" :key="m.key" :id="`rc-tab-${uid}-${m.key}`" ref="tabEls" type="button" role="tab"
        :aria-selected="m.key === active.key" :aria-controls="`rc-panel-${uid}`" :tabindex="m.key === active.key ? 0 : -1"
        @click="select(i)"
        :class="m.key === active.key ? 'rc-tab-selected' : 'rc-tab-idle'"
        class="rc-tab text-left min-w-0">
        <span class="rc-tab-label block text-[12px] font-semibold text-gray-600 leading-tight">{{ m.label }}</span>
        <span class="mt-2 flex flex-col items-start gap-2">
          <span class="text-[20px] sm:text-[22px] font-semibold tracking-tight text-gray-900 tabular-nums leading-none">
            {{ m.headline.main }}<span v-if="m.headline.minor" class="text-[0.6em] text-gray-500 align-[0.35em]">{{ m.headline.minor }}</span>
          </span>
          <DeltaBadge :delta="m.delta" :format="m.formatDelta" size="sm" />
        </span>
      </button>
    </div>

    <div class="mt-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <!-- Legend: the solid line is this period, the dashed one the period before. -->
      <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-gray-600">
        <span class="inline-flex items-center gap-1.5"><span class="w-4 h-[3px] rounded-full" style="background: var(--chart-1)"></span>{{ t('chart.current') }}</span>
        <span class="inline-flex items-center gap-1.5">
          <svg width="16" height="3" aria-hidden="true"><line x1="0" y1="1.5" x2="16" y2="1.5" stroke="var(--text-muted)" stroke-width="2" stroke-dasharray="3 3" /></svg>
          {{ t('chart.previous') }}
        </span>
      </div>
      <div role="radiogroup" :aria-label="t('chart.type')" class="flex rounded-lg ring-1 ring-gray-300 p-0.5 bg-white" @keydown="typeKeys">
        <button v-for="(k, i) in TYPES" :key="k.key" type="button" role="radio" :aria-checked="type === k.key" :tabindex="type === k.key ? 0 : -1"
          :title="t(`chart.${k.key}`)" :aria-label="t(`chart.${k.key}`)" @click="type = k.key" ref="typeEls" :data-i="i"
          :class="type === k.key ? 'bg-brand-navy text-white' : 'text-gray-600 hover:bg-brand-surface'"
          class="w-11 h-11 rounded-lg inline-flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-navy">
          <svg width="16" height="14" viewBox="0 0 16 14" fill="none" aria-hidden="true">
            <path v-if="k.key === 'area'" d="M1 12 L5 6 L9 8 L15 2 L15 13 L1 13 Z" fill="currentColor" opacity="0.85" />
            <path v-else-if="k.key === 'line'" d="M1 11 L5 5 L9 8 L15 2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
            <g v-else fill="currentColor"><rect x="1" y="7" width="3" height="6" rx="0.5" /><rect x="6.5" y="3" width="3" height="10" rx="0.5" /><rect x="12" y="5" width="3" height="8" rx="0.5" /></g>
          </svg>
        </button>
      </div>
    </div>

    <div :id="`rc-panel-${uid}`" role="tabpanel" :aria-labelledby="`rc-tab-${uid}-${active.key}`" class="mt-2 relative">
      <div ref="plot" tabindex="0" role="group" aria-roledescription="chart" :aria-label="t('chart.label', { metric: active.label })" :aria-describedby="`rc-live-${uid}`"
        class="relative select-none rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-navy"
        @pointermove="onPointer" @pointerleave="hover = null" @focus="onFocus" @blur="hover = null" @keydown="plotKeys">
        <svg v-if="width" :width="width" :height="H" :viewBox="`0 0 ${width} ${H}`" class="block max-w-full overflow-visible" aria-hidden="true">
          <defs>
            <linearGradient :id="`rc-fill-${uid}`" x1="0" x2="0" y1="0" y2="1">
              <stop offset="0%" style="stop-color: var(--chart-1); stop-opacity: 0.2" />
              <stop offset="100%" style="stop-color: var(--chart-1); stop-opacity: 0" />
            </linearGradient>
          </defs>
          <!-- grid and y axis -->
          <g>
            <template v-for="tk in scale.ticks" :key="tk">
              <line :x1="PAD.l" :x2="width - PAD.r" :y1="y(tk)" :y2="y(tk)" stroke="var(--divider)" stroke-width="1" :stroke-dasharray="tk ? '3 4' : ''" />
              <text :x="PAD.l - 8" :y="y(tk)" dy="0.32em" text-anchor="end" class="rc-axis">{{ active.axis(tk) }}</text>
            </template>
            <text v-for="i in xTicks" :key="`x${i}`" :x="x(i)" :y="H - 6" :text-anchor="i === 0 && n > 1 ? 'start' : i === n - 1 && n > 1 ? 'end' : 'middle'" class="rc-axis">{{ xLabel(i) }}</text>
          </g>
          <g>
            <!-- the period before: dashed line (or ghost bars) -->
            <template v-if="type === 'bars'">
              <rect v-for="(v, i) in prevPts" :key="`p${i}`" :x="barX(i) + barW * 0.58" :y="y(v)" :width="barW * 0.42" :height="Math.max(0, y(0) - y(v))"
                fill="none" stroke="var(--text-muted)" stroke-width="1" stroke-dasharray="2 2" rx="1.5" />
              <rect v-for="(v, i) in curPts" :key="`c${i}`" :x="barX(i)" :y="y(v)" :width="barW * (prevPts.length ? 0.55 : 1)" :height="Math.max(0, y(0) - y(v))"
                rx="2" :style="{ fill: 'var(--chart-1)', opacity: hover == null || hover === i ? 1 : 0.55 }" />
            </template>
            <template v-else>
              <path v-if="prevPts.length > 1" :d="linePath(prevPts)" fill="none" stroke="var(--text-muted)" stroke-width="1.6" stroke-dasharray="4 4" stroke-linejoin="round" />
              <path v-if="type === 'area' && n > 1" :d="areaPath(curPts)" :fill="`url(#rc-fill-${uid})`" />
              <path v-if="n > 1" :d="linePath(curPts)" fill="none" stroke="var(--chart-1)" stroke-width="2.25" stroke-linejoin="round" stroke-linecap="round" />
              <circle v-if="n === 1" :cx="x(0)" :cy="y(curPts[0])" r="4" fill="var(--chart-1)" />
            </template>
            <!-- average and peak -->
            <g v-if="hasData && n > 1">
              <line :x1="PAD.l" :x2="width - PAD.r" :y1="y(avg)" :y2="y(avg)" stroke="var(--chart-1)" stroke-width="1" stroke-dasharray="1 4" opacity="0.7" />
              <text :x="width - PAD.r" :y="y(avg) - 5" text-anchor="end" class="rc-axis rc-halo">{{ t('chart.average') }} {{ active.axis(avg) }}</text>
              <circle v-if="type !== 'bars'" :cx="x(peak)" :cy="y(curPts[peak])" r="3.5" fill="var(--surface)" stroke="var(--chart-1)" stroke-width="2" />
            </g>
          </g>
          <!-- what the pointer or the arrow keys point at -->
          <g v-if="hover != null">
            <line :x1="x(hover)" :x2="x(hover)" :y1="PAD.t" :y2="y(0)" stroke="var(--border-strong)" stroke-width="1" />
            <circle v-if="hover < prevPts.length && type !== 'bars'" :cx="x(hover)" :cy="y(prevPts[hover])" r="3.5" fill="var(--surface)" stroke="var(--text-muted)" stroke-width="1.5" />
            <circle v-if="type !== 'bars'" :cx="x(hover)" :cy="y(curPts[hover])" r="4.5" fill="var(--chart-1)" stroke="var(--surface)" stroke-width="2" />
          </g>
        </svg>
        <p v-if="!hasData" class="absolute inset-0 flex items-center justify-center text-[13px] text-gray-500 pointer-events-none">{{ t('chart.empty') }}</p>

        <div v-if="hover != null && width" aria-hidden="true" :style="tipStyle"
          class="rc-tooltip absolute top-1 z-10 pointer-events-none rounded-xl bg-white px-3 py-2.5 text-[12px]">
          <p class="font-semibold text-gray-900">{{ bucketLabel(buckets[hover]) }}</p>
          <p class="mt-1 flex items-center justify-between gap-4">
            <span class="inline-flex items-center gap-1.5 text-gray-600"><span class="w-2 h-2 rounded-full" style="background: var(--chart-1)"></span>{{ t('chart.current') }}</span>
            <span class="font-semibold text-gray-900 tabular-nums">{{ active.format(curPts[hover]) }}</span>
          </p>
          <p v-if="hover < prevPts.length" class="mt-0.5 flex items-center justify-between gap-4">
            <span class="inline-flex items-center gap-1.5 text-gray-600"><span class="w-2 h-2 rounded-full ring-1 ring-gray-400"></span>{{ bucketLabel(previousBuckets[hover]) }}</span>
            <span class="font-medium text-gray-700 tabular-nums">{{ active.format(prevPts[hover]) }}</span>
          </p>
        </div>
      </div>
      <p :id="`rc-live-${uid}`" class="sr-only" aria-live="polite">{{ liveText }}</p>

      <p class="rc-caption mt-3 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-gray-600 tabular-nums">
        <span class="font-semibold text-gray-800">{{ t('chart.total', { value: active.format(curTotal) }) }}</span>
        <span v-if="prevPts.length">{{ t('chart.before', { value: active.format(prevTotal) }) }}</span>
        <span v-if="hasData && n > 1">{{ t('chart.peak_on', { value: active.format(curPts[peak]), date: bucketLabel(buckets[peak]) }) }}</span>
      </p>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onBeforeUnmount, nextTick, useId, watch } from 'vue'
import { useT } from '../../i18n/translator.js'
import { RESULTS } from '../../i18n/results.js'
import { niceScale, spreadTicks, shortDay, monthName } from './format.js'
import DeltaBadge from './DeltaBadge.vue'

/**
 * metrics: [{ key, label, headline: { main, minor }, delta, formatDelta,
 *             points, previousPoints, format(n), axis(n) }]
 * buckets / previousBuckets: each point's first day ('YYYY-MM-DD'); step: day | week | month
 */
const props = defineProps({
  metrics: { type: Array, required: true },
  buckets: { type: Array, required: true },
  previousBuckets: { type: Array, default: () => [] },
  step: { type: String, default: 'day' },
  // Taller plot (Home, where the chart is the page).
  tall: { type: Boolean, default: false },
})
const { t, locale } = useT(RESULTS)
const uid = useId()

const TYPES = [{ key: 'area' }, { key: 'line' }, { key: 'bars' }]
const type = ref('area')
const index = ref(0)
const active = computed(() => props.metrics[Math.min(index.value, props.metrics.length - 1)])
const tabEls = ref([])
const typeEls = ref([])
function select(i) { index.value = i }
function roving(e, count, current, set, els) {
  const k = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key]
  let next = k ? (current + k + count) % count : e.key === 'Home' ? 0 : e.key === 'End' ? count - 1 : null
  if (next == null) return
  e.preventDefault()
  set(next)
  nextTick(() => els.value?.[next]?.focus())
}
const tabKeys = (e) => roving(e, props.metrics.length, index.value, select, tabEls)
const typeKeys = (e) => roving(e, TYPES.length, TYPES.findIndex((k) => k.key === type.value), (i) => { type.value = TYPES[i].key }, typeEls)

// --- geometry ---------------------------------------------------------------------
const plot = ref(null)
const width = ref(0)
const H = computed(() => (width.value && width.value < 480 ? (props.tall ? 220 : 190) : props.tall ? 340 : 240))
const PAD = { l: 48, r: 12, t: 14, b: 26 }
let ro = null
onMounted(() => {
  const measure = () => { width.value = Math.round(plot.value?.clientWidth || 0) }
  measure()
  if (typeof ResizeObserver !== 'undefined') { ro = new ResizeObserver(measure); ro.observe(plot.value) }
})
onBeforeUnmount(() => ro?.disconnect())

const curPts = computed(() => active.value.points.map((v) => Number(v) || 0))
const n = computed(() => curPts.value.length)
// The period before, point for point (as many as this period has).
const prevPts = computed(() => (active.value.previousPoints || []).slice(0, n.value).map((v) => Number(v) || 0))
const sumOf = (xs) => xs.reduce((a, b) => a + b, 0)
const curTotal = computed(() => sumOf(curPts.value))
const prevTotal = computed(() => sumOf(prevPts.value))
const hasData = computed(() => curPts.value.some((v) => v > 0) || prevPts.value.some((v) => v > 0))
const avg = computed(() => (n.value ? curTotal.value / n.value : 0))
const peak = computed(() => curPts.value.reduce((best, v, i, a) => (v > a[best] ? i : best), 0))
const scale = computed(() => niceScale(Math.max(...curPts.value, ...prevPts.value, 0)))

const innerW = computed(() => Math.max(1, width.value - PAD.l - PAD.r))
const band = computed(() => innerW.value / Math.max(1, n.value))
const barW = computed(() => Math.max(2, Math.min(28, band.value * 0.7)))
const barX = (i) => PAD.l + i * band.value + (band.value - barW.value) / 2
const x = (i) => (type.value === 'bars' || n.value === 1 ? PAD.l + (i + 0.5) * band.value : PAD.l + (i * innerW.value) / (n.value - 1))
const y = (v) => PAD.t + (1 - v / scale.value.max) * (H.value - PAD.t - PAD.b)
const linePath = (pts) => pts.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ')
const areaPath = (pts) => `${linePath(pts)} L${x(pts.length - 1).toFixed(1)},${y(0)} L${x(0).toFixed(1)},${y(0)} Z`

const xTicks = computed(() => spreadTicks(n.value, width.value < 480 ? 4 : 6))
const spansYears = computed(() => props.buckets.length && props.buckets[0].slice(0, 4) !== props.buckets[props.buckets.length - 1].slice(0, 4))
function xLabel(i) {
  const day = props.buckets[i]
  if (!day) return ''
  return props.step === 'month' ? monthName(day, locale.value, spansYears.value).slice(0, spansYears.value ? 20 : 3) : shortDay(day, locale.value)
}
function bucketLabel(day) {
  if (!day) return ''
  if (props.step === 'month') return monthName(day, locale.value, true)
  if (props.step === 'week') return t('chart.week_of', { date: shortDay(day, locale.value) })
  return shortDay(day, locale.value, { withYear: true })
}

// --- reading a point ------------------------------------------------------------------
const hover = ref(null)
function onPointer(e) {
  if (!n.value || !width.value) return
  const rect = plot.value.getBoundingClientRect()
  const px = e.clientX - rect.left
  let best = 0
  for (let i = 1; i < n.value; i++) if (Math.abs(x(i) - px) < Math.abs(x(best) - px)) best = i
  hover.value = best
}
// A parent can replace the period while a point is being read: keep the
// highlighted point inside the new period.
watch([n, () => active.value.key], () => {
  if (hover.value != null) hover.value = n.value ? Math.min(hover.value, n.value - 1) : null
})
function onFocus() { if (hover.value == null && n.value) hover.value = n.value - 1 }
function plotKeys(e) {
  if (!n.value) return
  const cur = hover.value ?? n.value - 1
  const next = { ArrowRight: Math.min(n.value - 1, cur + 1), ArrowLeft: Math.max(0, cur - 1), Home: 0, End: n.value - 1 }[e.key]
  if (next == null) { if (e.key === 'Escape') hover.value = null; return }
  e.preventDefault()
  hover.value = next
}
const tipStyle = computed(() => {
  // Wide enough for the Spanish labels; never wider than the chart.
  const w = Math.min(244, width.value)
  const left = Math.min(Math.max(0, x(hover.value) - w / 2), Math.max(0, width.value - w))
  return { left: `${left}px`, width: `${w}px` }
})
const liveText = computed(() => {
  const i = hover.value
  if (i == null) return ''
  return t('chart.point', {
    date: bucketLabel(props.buckets[i]),
    value: active.value.format(curPts.value[i]),
    previousDate: bucketLabel(props.previousBuckets[i]) || '—',
    previous: i < prevPts.value.length ? active.value.format(prevPts.value[i]) : '—',
  })
})
</script>

<style scoped>
.rc-axis { font-size: 11px; fill: var(--text-muted); font-variant-numeric: tabular-nums; }
/* Readable where it crosses a line: a ring of the card's own colour. */
.rc-halo { paint-order: stroke; stroke: var(--surface); stroke-width: 4px; stroke-linejoin: round; }
/* The figures as underlined tabs: two by two in a narrow card, four abreast
   once the card is wide enough. Switching figures redraws in place. */
.results-chart { container-type: inline-size; }
.rc-tabs { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px 14px; }
.rc-tab { border-bottom: 2px solid var(--divider); padding: 0 0 13px; overflow-wrap: anywhere; transition: border-color 0.15s; }
.rc-tab-label { min-height: 2.6em; }
.rc-tab-selected { border-color: var(--primary-ring); }
.rc-tab-idle:hover { border-color: var(--border-strong); }
.rc-tab:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
.rc-caption { border-top: 1px solid var(--divider); padding-top: 14px; line-height: 1.7; }
.rc-tooltip { border: 1px solid var(--border-strong); }
@container (min-width: 380px) { .rc-tabs { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
</style>
