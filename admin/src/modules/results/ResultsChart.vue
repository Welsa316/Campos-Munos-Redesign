<template>
  <!-- One figure at a time, this period against the period before. A pill
       slides between the figures; the chosen one's total counts up with how
       it moved, and the chart below draws itself in: the line traces from
       left to right, the area and points fade in behind it, bars rise one
       after another. Switching figure or chart type crossfades and draws
       again. Hover, or focus the chart and use the arrow keys, to read a
       point. Reduced motion shows everything at once. -->
  <div class="results-chart flex flex-col min-w-0">
    <div ref="tablist" role="tablist" :aria-label="t('chart.metrics')" class="rc-seg" @keydown="tabKeys">
      <span class="rc-seg-pill" :class="{ 'rc-seg-pill-ready': pillReady }" :style="pillStyle" aria-hidden="true"></span>
      <button v-for="(m, i) in metrics" :key="m.key" :id="`rc-tab-${uid}-${m.key}`" ref="tabEls" type="button" role="tab"
        :aria-selected="m.key === active.key" :aria-controls="`rc-panel-${uid}`" :tabindex="m.key === active.key ? 0 : -1"
        @click="select(i)" :class="m.key === active.key ? 'rc-seg-on' : ''" class="rc-seg-tab">{{ m.label }}</button>
    </div>

    <div :id="`rc-panel-${uid}`" role="tabpanel" :aria-labelledby="`rc-tab-${uid}-${active.key}`" class="mt-5">
      <!-- The figure, how it moved, and its peak. -->
      <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
        <CountUp :key="active.key" :value="active.value" :format="active.headlineFor" class="rc-value" minor-class="rc-minor" />
        <span :key="`d-${active.key}`" class="rc-late inline-flex flex-wrap items-center gap-x-2 gap-y-1">
          <DeltaBadge :delta="active.delta" :format="active.formatDelta" />
          <span class="text-[12px] text-gray-500">{{ t('chart.vs_previous') }}</span>
        </span>
      </div>
      <p v-if="curTotal > 0 && n > 1" :key="`p-${active.key}`" class="rc-late mt-2 flex items-center gap-1.5 text-[12.5px] text-gray-600">
        <FaIcon name="bolt" class="text-[11px] text-brand-navy" />
        <span>{{ t('chart.peak_on', { value: active.format(curPts[peak]), date: bucketLabel(buckets[peak]) }) }}</span>
      </p>

      <div class="mt-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <!-- Legend: the solid line is this period, the dashed one the period before. -->
        <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-gray-600">
          <span class="inline-flex items-center gap-1.5"><span class="w-4 h-[3px] rounded-full" style="background: var(--chart-1)"></span>{{ t('chart.current') }}</span>
          <span class="inline-flex items-center gap-1.5">
            <svg width="16" height="3" aria-hidden="true"><line x1="0" y1="1.5" x2="16" y2="1.5" stroke="var(--text-muted)" stroke-width="2" stroke-dasharray="3 3" /></svg>
            {{ t('chart.previous') }}
          </span>
        </div>
        <div role="radiogroup" :aria-label="t('chart.type')" class="rc-types" @keydown="typeKeys">
          <button v-for="(k, i) in TYPES" :key="k.key" type="button" role="radio" :aria-checked="type === k.key" :tabindex="type === k.key ? 0 : -1"
            :title="t(`chart.${k.key}`)" :aria-label="t(`chart.${k.key}`)" @click="type = k.key" ref="typeEls" :data-i="i"
            :class="type === k.key ? 'rc-type-on' : ''" class="rc-type">
            <svg width="16" height="14" viewBox="0 0 16 14" fill="none" aria-hidden="true">
              <path v-if="k.key === 'area'" d="M1 12 C3 12 3 6 5 6 S7 8 9 8 S13 2 15 2 L15 13 L1 13 Z" fill="currentColor" opacity="0.85" />
              <path v-else-if="k.key === 'line'" d="M1 11 C3 11 3 5 5 5 S7 8 9 8 S13 2 15 2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
              <g v-else fill="currentColor"><rect x="1" y="7" width="3" height="6" rx="0.5" /><rect x="6.5" y="3" width="3" height="10" rx="0.5" /><rect x="12" y="5" width="3" height="8" rx="0.5" /></g>
            </svg>
          </button>
        </div>
      </div>

      <div ref="plot" tabindex="0" role="group" aria-roledescription="chart" :aria-label="t('chart.label', { metric: active.label })" :aria-describedby="`rc-live-${uid}`"
        :style="{ height: `${H}px` }"
        class="mt-2 relative select-none rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-navy"
        @pointermove="onPointer" @pointerleave="hover = null" @focus="onFocus" @blur="hover = null" @keydown="plotKeys">
        <Transition name="rc-swap" mode="out-in">
          <svg v-if="width" :key="drawKey" :width="width" :height="H" :viewBox="`0 0 ${width} ${H}`" class="block max-w-full overflow-visible" aria-hidden="true">
            <defs>
              <linearGradient :id="`rc-fill-${uid}`" gradientUnits="userSpaceOnUse" x1="0" x2="0" :y1="PAD.t" :y2="y(0)">
                <stop offset="0%" style="stop-color: var(--chart-1); stop-opacity: 0.3" />
                <stop offset="55%" style="stop-color: var(--chart-1); stop-opacity: 0.1" />
                <stop offset="100%" style="stop-color: var(--chart-1); stop-opacity: 0" />
              </linearGradient>
              <linearGradient :id="`rc-stroke-${uid}`" gradientUnits="userSpaceOnUse" :x1="PAD.l" :x2="width - PAD.r" y1="0" y2="0">
                <stop offset="0%" style="stop-color: var(--chart-1); stop-opacity: 0.4" />
                <stop offset="35%" style="stop-color: var(--chart-1); stop-opacity: 0.9" />
                <stop offset="100%" style="stop-color: var(--chart-1); stop-opacity: 1" />
              </linearGradient>
            </defs>
            <!-- grid and axes -->
            <g class="rc-fade">
              <template v-for="tk in scale.ticks" :key="tk">
                <line :x1="PAD.l" :x2="width - PAD.r" :y1="y(tk)" :y2="y(tk)" stroke="var(--divider)" stroke-width="1" :stroke-dasharray="tk ? '3 4' : ''" />
                <text :x="PAD.l - 8" :y="y(tk)" dy="0.32em" text-anchor="end" class="rc-axis">{{ active.axis(tk) }}</text>
              </template>
              <text v-for="i in xTicks" :key="`x${i}`" :x="x(i)" :y="H - 6" :text-anchor="i === 0 && n > 1 ? 'start' : i === n - 1 && n > 1 ? 'end' : 'middle'" class="rc-axis">{{ xLabel(i) }}</text>
            </g>
            <template v-if="type === 'bars'">
              <!-- ghost bars for the period before, then this period's, rising in turn -->
              <rect v-for="(v, i) in prevPts" :key="`p${i}`" :x="barX(i) + barW * 0.58" :y="y(v)" :width="barW * 0.42" :height="Math.max(0, y(0) - y(v))"
                fill="none" stroke="var(--text-muted)" stroke-width="1" stroke-dasharray="2 2" rx="1.5" class="rc-rise" :style="{ '--i': i }" />
              <rect v-for="(v, i) in curPts" :key="`c${i}`" :x="barX(i)" :y="y(v)" :width="barW * (prevPts.length ? 0.55 : 1)" :height="Math.max(0, y(0) - y(v))"
                rx="2.5" fill="var(--chart-1)" :fill-opacity="hover == null || hover === i ? 1 : 0.5" class="rc-rise" :style="{ '--i': i }" />
            </template>
            <template v-else>
              <path v-if="prevPts.length > 1" :d="smooth(prevPts)" fill="none" stroke="var(--text-muted)" stroke-width="1.6" stroke-dasharray="5 5" stroke-linecap="round" class="rc-fade" />
              <path v-if="type === 'area' && n > 1" :d="areaPath(curPts)" :fill="`url(#rc-fill-${uid})`" class="rc-fade rc-after-line" />
              <path v-if="n > 1" :d="smooth(curPts)" fill="none" :stroke="`url(#rc-stroke-${uid})`" stroke-width="2.6" stroke-linejoin="round" stroke-linecap="round" pathLength="1" class="rc-draw" />
              <g v-if="n > 1" class="rc-fade rc-after-line">
                <circle v-for="(v, i) in curPts" :key="`d${i}`" :cx="x(i)" :cy="y(v)" r="2.2" fill="var(--chart-1)" fill-opacity="0.55" />
              </g>
              <circle v-if="n" :cx="x(n - 1)" :cy="y(curPts[n - 1])" r="4" fill="var(--chart-1)" class="rc-fade rc-after-line" />
            </template>
            <!-- average and peak -->
            <g v-if="hasData && n > 1" class="rc-fade rc-after-line">
              <line :x1="PAD.l" :x2="width - PAD.r" :y1="y(avg)" :y2="y(avg)" stroke="var(--chart-1)" stroke-width="1" stroke-dasharray="2 5" opacity="0.7" />
              <text :x="width - PAD.r" :y="y(avg) - 5" text-anchor="end" class="rc-axis rc-halo">{{ t('chart.average') }}</text>
              <g v-if="type !== 'bars' && peak !== n - 1">
                <circle :cx="x(peak)" :cy="y(curPts[peak])" r="6.5" fill="var(--chart-1)" fill-opacity="0.12" />
                <circle :cx="x(peak)" :cy="y(curPts[peak])" r="4.5" fill="var(--surface)" stroke="var(--chart-1)" stroke-width="1.8" />
              </g>
            </g>
            <!-- what the pointer or the arrow keys point at -->
            <g v-if="hover != null">
              <line :x1="x(hover)" :x2="x(hover)" :y1="PAD.t" :y2="y(0)" stroke="var(--border-strong)" stroke-width="1" stroke-dasharray="3 3" />
              <circle v-if="hover < prevPts.length && type !== 'bars'" :cx="x(hover)" :cy="y(prevPts[hover])" r="3.5" fill="var(--surface)" stroke="var(--text-muted)" stroke-width="1.5" />
              <circle v-if="type !== 'bars'" :cx="x(hover)" :cy="y(curPts[hover])" r="4.5" fill="var(--chart-1)" stroke="var(--surface)" stroke-width="2" />
            </g>
          </svg>
        </Transition>
        <p v-if="!hasData" class="rc-late absolute inset-0 flex items-center justify-center text-[13px] text-gray-500 pointer-events-none">{{ t('chart.empty') }}</p>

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

      <!-- The period before and the average, counting in like the figure. -->
      <dl class="rc-summary">
        <div v-if="prevPts.length">
          <dt>{{ t('chart.previous') }}</dt>
          <dd><CountUp :key="`b-${active.key}`" :value="prevTotal" :format="active.headlineFor" minor-class="rc-minor" /></dd>
        </div>
        <div v-if="n > 1">
          <dt>{{ t(`chart.avg_${step}`) }}</dt>
          <dd><CountUp :key="`a-${active.key}`" :value="avg" :format="active.format" /></dd>
        </div>
      </dl>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onBeforeUnmount, nextTick, useId, watch } from 'vue'
import { useT } from '../../i18n/translator.js'
import { RESULTS } from '../../i18n/results.js'
import { niceScale, spreadTicks, shortDay, monthName } from './format.js'
import FaIcon from '../../components/FaIcon.vue'
import DeltaBadge from './DeltaBadge.vue'
import CountUp from './CountUp.vue'

/**
 * metrics: [{ key, label, value, headlineFor(n), delta, formatDelta,
 *             points, previousPoints, format(n), axis(n) }]
 *   value: the period's total; headlineFor(n) words it (text, or { main, minor } for money).
 * buckets / previousBuckets: each point's first day ('YYYY-MM-DD'); step: day | week | month
 */
const props = defineProps({
  metrics: { type: Array, required: true },
  buckets: { type: Array, required: true },
  previousBuckets: { type: Array, default: () => [] },
  step: { type: String, default: 'day' },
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

// --- the pill that slides behind the chosen figure --------------------------------
const tablist = ref(null)
const pillStyle = ref({ opacity: 0 })
// The first placement does not slide: the pill appears where it belongs.
const pillReady = ref(false)
function placePill() {
  const el = tabEls.value?.[index.value]
  if (!el) return
  pillStyle.value = { width: `${el.offsetWidth}px`, height: `${el.offsetHeight}px`, transform: `translate(${el.offsetLeft}px, ${el.offsetTop}px)` }
}
watch([index, locale], () => nextTick(placePill))

// --- geometry ---------------------------------------------------------------------
const plot = ref(null)
const width = ref(0)
const H = computed(() => (width.value && width.value < 480 ? 200 : 250))
const PAD = { l: 48, r: 12, t: 14, b: 26 }
let ro = null
let readyFrame = 0
onMounted(() => {
  const measure = () => { width.value = Math.round(plot.value?.clientWidth || 0); placePill() }
  measure()
  if (typeof requestAnimationFrame !== 'undefined') readyFrame = requestAnimationFrame(() => { pillReady.value = true })
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(measure)
    ro.observe(plot.value)
    if (tablist.value) ro.observe(tablist.value)
  }
})
onBeforeUnmount(() => { ro?.disconnect(); if (readyFrame) cancelAnimationFrame(readyFrame) })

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
// A new figure, chart type or set of points draws again (a refresh that
// brings new numbers included); hovering and resizing do not.
const drawKey = computed(() => `${active.value.key}|${type.value}|${curPts.value.join(',')}|${prevPts.value.join(',')}`)

const innerW = computed(() => Math.max(1, width.value - PAD.l - PAD.r))
const band = computed(() => innerW.value / Math.max(1, n.value))
const barW = computed(() => Math.max(2, Math.min(28, band.value * 0.7)))
const barX = (i) => PAD.l + i * band.value + (band.value - barW.value) / 2
const x = (i) => (type.value === 'bars' || n.value === 1 ? PAD.l + (i + 0.5) * band.value : PAD.l + (i * innerW.value) / (n.value - 1))
const y = (v) => PAD.t + (1 - v / scale.value.max) * (H.value - PAD.t - PAD.b)
// A smooth curve through every point. Each control point sits level with its
// own end, so the curve never overshoots a point (and never dips below zero).
function smooth(pts) {
  let d = `M${x(0).toFixed(1)},${y(pts[0]).toFixed(1)}`
  for (let i = 1; i < pts.length; i++) {
    const mid = ((x(i - 1) + x(i)) / 2).toFixed(1)
    d += ` C${mid},${y(pts[i - 1]).toFixed(1)} ${mid},${y(pts[i]).toFixed(1)} ${x(i).toFixed(1)},${y(pts[i]).toFixed(1)}`
  }
  return d
}
const areaPath = (pts) => `${smooth(pts)} L${x(pts.length - 1).toFixed(1)},${y(0)} L${x(0).toFixed(1)},${y(0)} Z`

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
.results-chart { container-type: inline-size; }

/* The figures: a segmented control with a pill that slides to the chosen
   one (two by two in a narrow card, four abreast once there is room). */
.rc-seg { position: relative; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 2px; padding: 4px; border-radius: 12px; background: var(--surface-subtle); }
@container (min-width: 470px) { .rc-seg { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
.rc-seg-pill { position: absolute; top: 0; left: 0; border-radius: 9px; background: var(--surface); border: 1px solid var(--border-strong); pointer-events: none; }
.rc-seg-pill-ready { transition: transform 0.42s cubic-bezier(0.3, 1.2, 0.5, 1), width 0.42s cubic-bezier(0.3, 1.2, 0.5, 1), height 0.42s cubic-bezier(0.3, 1.2, 0.5, 1); }
.rc-seg-tab { position: relative; z-index: 1; min-height: 40px; padding: 6px 8px; border-radius: 9px; font-size: 12.5px; font-weight: 500; line-height: 1.25; color: var(--text-secondary); transition: color 0.2s; overflow-wrap: anywhere; }
.rc-seg-tab:hover, .rc-seg-on { color: var(--text-primary); }
.rc-seg-on { font-weight: 600; }
.rc-seg-tab:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 1px; }

/* The chosen figure, large; its cents smaller and quieter. */
.rc-value { font-size: 44px; font-weight: 600; line-height: 1; letter-spacing: -0.04em; color: var(--text-primary); }
:deep(.rc-minor) { font-size: 0.5em; color: var(--text-muted); vertical-align: 0.6em; letter-spacing: -0.02em; }
@container (max-width: 380px) { .rc-value { font-size: 36px; } }
/* What follows the figure settles in once it has counted most of the way. */
.rc-late { animation: rc-in 0.4s cubic-bezier(0.22, 1, 0.36, 1) 0.35s both; }

/* Chart type: a quieter segmented control. */
.rc-types { display: inline-flex; gap: 2px; padding: 3px; border-radius: 11px; background: var(--surface-subtle); }
.rc-type { width: 44px; height: 38px; display: inline-flex; align-items: center; justify-content: center; border-radius: 8px; border: 1px solid transparent; color: var(--text-secondary); transition: color 0.15s, background-color 0.15s, border-color 0.15s; }
.rc-type:hover { color: var(--text-primary); }
.rc-type-on { background: var(--surface); border-color: var(--border-strong); color: var(--text-link); }
.rc-type:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 1px; }

/* Drawing in: the line traces itself, the area, points and references fade
   in behind it, bars rise one after another (at most half a second of
   stagger however many there are). */
.rc-draw { stroke-dasharray: 1; stroke-dashoffset: 1; animation: rc-trace 1.1s cubic-bezier(0.22, 1, 0.36, 1) 0.1s forwards; }
@keyframes rc-trace { to { stroke-dashoffset: 0; } }
.rc-fade { animation: rc-fade-in 0.45s ease-out both; }
.rc-after-line { animation-delay: 0.45s; animation-duration: 0.6s; }
@keyframes rc-fade-in { from { opacity: 0; } to { opacity: 1; } }
.rc-rise { transform-box: fill-box; transform-origin: 50% 100%; animation: rc-rise 0.5s cubic-bezier(0.22, 1, 0.36, 1) both; animation-delay: min(calc(var(--i, 0) * 22ms), 500ms); }
@keyframes rc-rise { from { transform: scaleY(0.04); opacity: 0; } to { transform: none; opacity: 1; } }
@keyframes rc-in { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }

/* Switching figure or chart type: the old chart lifts away, the new one settles in. */
.rc-swap-leave-active { transition: opacity 0.14s ease-in, transform 0.14s ease-in; }
.rc-swap-enter-active { transition: opacity 0.28s cubic-bezier(0.22, 1, 0.36, 1), transform 0.28s cubic-bezier(0.22, 1, 0.36, 1); }
.rc-swap-leave-to { opacity: 0; transform: translateY(-6px); }
.rc-swap-enter-from { opacity: 0; transform: translateY(6px); }

.rc-tooltip { border: 1px solid var(--border-strong); animation: rc-in 0.16s cubic-bezier(0.22, 1, 0.36, 1) both; }

.rc-summary { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 12px; margin-top: 14px; padding-top: 14px; border-top: 1px solid var(--divider); }
.rc-summary dt { font-size: 12px; color: var(--text-muted); }
.rc-summary dd { margin-top: 2px; font-size: 18px; font-weight: 600; letter-spacing: -0.02em; color: var(--text-primary); }

/* Reduced motion: everything is drawn and placed from the first frame. */
@media (prefers-reduced-motion: reduce) {
  .rc-draw { stroke-dasharray: none; stroke-dashoffset: 0; animation: none; }
  .rc-fade, .rc-rise, .rc-late, .rc-tooltip { animation: none; }
  .rc-seg-pill-ready, .rc-swap-enter-active, .rc-swap-leave-active { transition: none; }
}
</style>
