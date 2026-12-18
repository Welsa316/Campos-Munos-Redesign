<template>
  <!-- The latest lines of the activity log (GET /api/activity), already
       filtered and worded by the page. Never made up: until the log answers
       it says it is loading, and an empty log says so. The rows step in one
       after another when they arrive. -->
  <section class="rd-card rd-activity" :aria-labelledby="`${uid}-heading`" :aria-busy="items == null">
    <div class="rd-card-heading">
      <div>
        <h2 :id="`${uid}-heading`" class="font-ui">{{ t('activity.heading') }}</h2>
        <p class="rd-card-intro">{{ t('activity.intro') }}</p>
      </div>
      <router-link :to="{ name: 'Activity' }" class="rd-link">{{ t('activity.open') }}<FaIcon name="arrow-right" class="text-[10px]" /></router-link>
    </div>
    <p v-if="items == null" class="rd-activity-note" role="status">{{ failed ? t('activity.failed_load') : t('activity.loading') }}</p>
    <ul v-else-if="items.length" class="rd-activity-list" role="list">
      <li v-for="(item, i) in items" :key="item.id" class="rd-activity-row" :style="{ '--i': i }">
        <span class="rd-activity-icon" :class="`rd-activity-${item.outcome}`"><FaIcon :name="iconFor(item)" /></span>
        <div class="min-w-0">
          <p class="rd-activity-label">{{ item.label }}</p>
          <div class="rd-activity-meta">
            <span>{{ t('activity.by', { who: item.who }) }}</span>
            <span v-if="item.count > 1" class="tabular-nums">{{ t('activity.times', { count: item.count }) }}</span>
            <span v-if="item.outcome !== 'ok'" class="rd-status" :class="`rd-status-${item.outcome}`">{{ t(`activity.${item.outcome}`) }}</span>
          </div>
        </div>
        <time v-if="validDate(item.at)" :datetime="new Date(item.at).toISOString()" :title="absoluteTime(item.at)" class="rd-activity-time tabular-nums">{{ relativeTime(item.at) }}</time>
        <span v-else class="rd-activity-time">{{ t('activity.unknown_time') }}</span>
      </li>
    </ul>
    <div v-else class="rd-activity-empty rd-late">
      <span class="rd-activity-icon"><FaIcon name="clock-rotate-left" /></span>
      <div><p>{{ t('activity.empty') }}</p><p>{{ t('activity.empty_note') }}</p></div>
    </div>
  </section>
</template>

<script setup>
import { useId } from 'vue'
import { useT } from '../../i18n/translator.js'
import { RESULTS } from '../../i18n/results.js'
import FaIcon from '../../components/FaIcon.vue'

// items: null while loading, else [{ id, action, label, who, at, outcome: 'ok' | 'denied' | 'failed', count }].
// now: the moment the relative times count from (when the rows arrived).
const props = defineProps({
  items: { type: Array, default: null },
  failed: { type: Boolean, default: false },
  now: { type: Number, default: () => Date.now() },
})
const { t, locale } = useT(RESULTS)
const uid = useId()

const validDate = (value) => value != null && Number.isFinite(new Date(value).getTime())
function iconFor(item) {
  if (item.outcome === 'denied') return 'ban'
  if (item.outcome === 'failed') return 'circle-exclamation'
  const a = item.action
  if (/^billing\.|import/.test(a)) return 'file-invoice-dollar'
  if (/^reminders\./.test(a)) return 'bell'
  if (/^calls\./.test(a)) return 'phone-volume'
  if (/^(whatsapp|sms|lead)\./.test(a)) return 'comments'
  if (/^contacts\./.test(a)) return 'user-check'
  if (/^digest\./.test(a)) return 'envelope-open-text'
  if (/^team\./.test(a)) return 'users'
  return 'check'
}
function relativeTime(at) {
  const seconds = (new Date(at).getTime() - props.now) / 1000
  const abs = Math.abs(seconds)
  const [unit, divisor] = abs < 60 ? ['second', 1] : abs < 3600 ? ['minute', 60] : abs < 86400 ? ['hour', 3600]
    : abs < 2592000 ? ['day', 86400] : abs < 31536000 ? ['month', 2592000] : ['year', 31536000]
  return new Intl.RelativeTimeFormat(locale.value, { numeric: 'auto' }).format(Math.round(seconds / divisor), unit)
}
const absoluteTime = (at) => new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/Chicago' }).format(new Date(at))
</script>
