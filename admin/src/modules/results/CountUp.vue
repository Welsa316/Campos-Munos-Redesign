<template>
  <!-- A figure that counts to its value: from zero when it first appears,
       from the old value when it changes (a refresh, another period). The
       server render and reduced motion show the final figure straight away.
       format(n) returns text, or { main, minor } for money (the cents set
       smaller, in minorClass). -->
  <span class="tabular-nums">{{ parts.main }}<span v-if="parts.minor" :class="minorClass">{{ parts.minor }}</span></span>
</template>

<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'

const props = defineProps({
  value: { type: Number, required: true },
  format: { type: Function, required: true },
  minorClass: { type: String, default: '' },
  // ms; the chart's headline and every card share it.
  duration: { type: Number, default: 700 },
  delay: { type: Number, default: 0 },
})

const shown = ref(props.value)
const parts = computed(() => {
  const out = props.format(shown.value)
  return typeof out === 'string' ? { main: out, minor: '' } : out
})

// The portal's settle curve, cubic-bezier(0.22, 1, 0.36, 1), close enough.
const ease = (t) => 1 - (1 - t) ** 4
const still = () => typeof window === 'undefined' || !window.requestAnimationFrame
  || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
let frame = 0
function run(from, to) {
  cancelAnimationFrame(frame)
  if (still() || from === to) { shown.value = to; return }
  let start = 0
  shown.value = from
  const step = (now) => {
    if (!start) start = now + props.delay
    const t = Math.min(1, Math.max(0, (now - start) / props.duration))
    shown.value = t >= 1 ? to : from + (to - from) * ease(t)
    if (t < 1) frame = requestAnimationFrame(step)
  }
  frame = requestAnimationFrame(step)
}

// Set before the first paint, so the final figure never flashes first.
onMounted(() => run(0, props.value))
watch(() => props.value, (to) => run(shown.value, to))
onBeforeUnmount(() => cancelAnimationFrame(frame))
</script>
