<template>
  <!-- How a figure moved against the period before (format.js delta()).
       Green when the move is good news, red when it is not, grey when there
       is nothing to compare or nothing changed. The arrow is decoration; the
       words carry the meaning. -->
  <span v-if="delta" :class="[tone, size === 'sm' ? 'text-[11px] px-1.5 py-px' : 'text-[12px] px-2 py-0.5']"
    class="inline-flex items-center gap-1 rounded-full font-semibold whitespace-normal tabular-nums ring-1 ring-inset">
    <svg v-if="delta.dir === 'up' || delta.dir === 'down'" width="9" height="9" viewBox="0 0 10 10" aria-hidden="true"
      :style="{ transform: delta.dir === 'down' ? 'rotate(180deg)' : '' }">
      <path d="M5 1.5 L8.5 6 H6 V8.5 H4 V6 H1.5 Z" fill="currentColor" />
    </svg>
    {{ text }}
  </span>
</template>

<script setup>
import { computed } from 'vue'
import { useT } from '../../i18n/translator.js'
import { RESULTS } from '../../i18n/results.js'

// delta: { dir, good, value, unit } from format.js; format(value, unit) words the amount.
const props = defineProps({
  delta: { type: Object, default: null },
  format: { type: Function, required: true },
  size: { type: String, default: 'md' },
})
const { t } = useT(RESULTS)
const text = computed(() => {
  const d = props.delta
  if (d?.dir === 'none') return t('delta.none')
  if (d?.dir === 'same') return t('delta.same')
  return t(d?.dir === 'up' ? 'delta.up' : 'delta.down', { value: props.format(d.value, d.unit) })
})
const tone = computed(() => {
  const d = props.delta
  if (d?.good === true) return 'bg-green-50 text-green-700 ring-green-200'
  if (d?.good === false) return 'bg-red-50 text-red-800 ring-red-200'
  return 'bg-gray-50 text-gray-600 ring-gray-200'
})
</script>
