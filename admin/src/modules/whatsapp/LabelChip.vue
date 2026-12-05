<template>
  <!-- A label on a chat: its colour as a dot and a soft tint, its name in
       the page's own text colour (so every theme keeps its contrast). The
       colour is decoration; the name is what it says. -->
  <span class="wa-chip" :style="{ '--chip-tint': `var(--ec-${color}-tint)`, '--chip-edge': `var(--ec-${color}-edge)` }">
    <span class="wa-chip-dot" aria-hidden="true"></span><span class="truncate">{{ name }}</span>
  </span>
</template>

<script setup>
import { ensureEntryColorStyles } from '../../data/entryColors.js'

defineProps({
  name: { type: String, required: true },
  color: { type: String, default: 'gray' },
})
ensureEntryColorStyles()
</script>

<style scoped>
.wa-chip {
  display: inline-flex; align-items: center; gap: 0.375rem; min-width: 0; max-width: 11rem;
  padding: 0.125rem 0.5rem; border-radius: 9999px;
  background-color: var(--chip-tint); color: var(--text-primary);
  font-family: var(--font-ui); font-size: 11px; font-weight: 500; line-height: 1.5;
}
.wa-chip-dot { width: 0.4375rem; height: 0.4375rem; border-radius: 9999px; background-color: var(--chip-edge); flex-shrink: 0; }
</style>
