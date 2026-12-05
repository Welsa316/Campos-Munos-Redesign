<template>
  <!-- Labels for one chat, and the firm's list of labels, in one place:
       tick the ones this chat carries; make, rename, recolour or delete a
       label right where it is chosen. Labels are the firm's own notes:
       nothing here reaches WhatsApp or the client. Each change is saved as
       it is made, so there is no Save button to forget. -->
  <transition name="fade">
    <div v-if="open" ref="overlayRef" class="fixed inset-0 z-(--z-dialog) flex items-center justify-center p-4"
      role="dialog" aria-modal="true" aria-labelledby="wa-labels-title" aria-describedby="wa-labels-what"
      @keydown.esc="close" @keydown.tab="trapFocus" @click.self="close">
      <div class="absolute inset-0 bg-black/50" aria-hidden="true"></div>

      <div class="relative w-full max-w-[460px] max-h-[calc(100dvh-2rem)] flex flex-col bg-white rounded-3xl shadow-2xl font-ui">
        <div class="px-6 pt-6 pb-1 flex items-start justify-between gap-3 flex-shrink-0">
          <h2 id="wa-labels-title" class="font-ui text-[19px] font-semibold tracking-tight text-gray-900">{{ t('labels.title') }}</h2>
          <button ref="closeRef" @click="close" type="button" :aria-label="t('dialog.close')"
            class="w-8 h-8 flex-shrink-0 rounded-full hover:bg-gray-100 text-gray-500 hover:text-gray-700 flex items-center justify-center transition-colors">
            <FaIcon name="xmark" />
          </button>
        </div>
        <p id="wa-labels-what" class="px-6 text-[13px] text-gray-700 leading-relaxed flex-shrink-0">{{ t('labels.what') }}</p>

        <div class="px-6 pt-4 pb-6 overflow-y-auto">
          <p v-if="loading" class="text-[13px] text-gray-600" role="status"><FaIcon name="spinner" spin class="mr-2" />{{ t('labels.loading') }}</p>
          <p v-else-if="!labels.length" class="text-[13px] text-gray-600">{{ canManage ? t('labels.none_manage') : t('labels.none') }}</p>

          <ul v-else class="space-y-1">
            <li v-for="l in labels" :key="l.id">
              <!-- Renaming or recolouring, in place. -->
              <form v-if="editing?.id === l.id" class="rounded-xl bg-brand-surface p-3 space-y-2.5" @submit.prevent="saveEdit">
                <label :for="`wa-label-name-${l.id}`" class="sr-only">{{ t('labels.name') }}</label>
                <input :id="`wa-label-name-${l.id}`" v-model="editing.name" v-focus type="text" :maxlength="MAX_NAME" autocomplete="off" class="form-input wa-field" />
                <ColorRow v-model="editing.color" :label="t('labels.color')" />
                <div class="flex gap-2">
                  <button type="submit" :disabled="busy || !editing.name.trim()" class="wa-btn-primary">{{ t('labels.save') }}</button>
                  <button type="button" class="wa-btn-quiet" @click="editing = null">{{ t('cancel') }}</button>
                </div>
              </form>
              <ConfirmInline v-else-if="deleting === l.id" tone="danger" :title="t('labels.delete_q', { name: l.name })"
                :body="t('labels.delete_body', { count: l.chats ?? 0 })" :confirm-label="t('labels.delete_confirm')" :cancel-label="t('cancel')"
                :busy="busy" @confirm="remove(l)" @cancel="deleting = null" />
              <div v-else class="flex items-center gap-1 rounded-xl hover:bg-brand-surface transition-colors">
                <label class="flex flex-1 min-w-0 items-center gap-3 px-2.5 py-2 cursor-pointer">
                  <input type="checkbox" class="w-4 h-4 flex-shrink-0 accent-brand-navy" :checked="chosen.has(l.id)" :disabled="!canManage || busy" @change="toggle(l)" />
                  <LabelChip :name="l.name" :color="l.color" />
                </label>
                <template v-if="canManage">
                  <button type="button" class="wa-icon-btn" :aria-label="t('labels.edit_aria', { name: l.name })" :title="t('labels.edit')" @click="startEdit(l)"><FaIcon name="pen" class="text-[11px]" /></button>
                  <button type="button" class="wa-icon-btn hover:text-brand-red" :aria-label="t('labels.delete_aria', { name: l.name })" :title="t('labels.delete')" @click="deleting = l.id; editing = null"><FaIcon name="trash" class="text-[11px]" /></button>
                </template>
              </div>
            </li>
          </ul>

          <form v-if="canManage && !loading" class="mt-4 pt-4 border-t border-gray-100 space-y-2.5" @submit.prevent="create">
            <label for="wa-label-new" class="block text-[12px] font-semibold text-gray-700">{{ t('labels.new') }}</label>
            <input id="wa-label-new" v-model="draft.name" type="text" :maxlength="MAX_NAME" autocomplete="off" :placeholder="t('labels.new_placeholder')" class="form-input wa-field" />
            <ColorRow v-model="draft.color" :label="t('labels.color')" />
            <button type="submit" :disabled="busy || !draft.name.trim()" class="wa-btn-primary">
              <FaIcon name="plus" class="mr-1.5 text-[11px]" />{{ t('labels.add') }}
            </button>
          </form>
          <p v-if="error" role="alert" class="mt-3 text-[13px] text-brand-red">{{ error }}</p>
          <p class="sr-only" role="status">{{ said }}</p>
        </div>
      </div>
    </div>
  </transition>
</template>

<script setup>
import { ref, reactive, watch, nextTick, h } from 'vue'
import { useApi } from '../../composables/useApi.js'
import FaIcon from '../../components/FaIcon.vue'
import ConfirmInline from '../../components/ConfirmInline.vue'
import LabelChip from './LabelChip.vue'
import { ENTRY_COLORS } from '../../data/entryColors.js'
import { COLOURS } from '../../i18n/colours.js'
import { useT } from '../../i18n/translator.js'
import { WHATSAPP } from '../../i18n/whatsapp.js'

const props = defineProps({
  open: { type: Boolean, default: false },
  conversationId: { type: Number, default: null },
  // Ids of the labels the chat carries now.
  selected: { type: Array, default: () => [] },
  canManage: { type: Boolean, default: false },
})
// changed: the chat's labels or the list of labels is different now.
const emit = defineEmits(['close', 'changed'])
const { get, post, put, del } = useApi()
const { t } = useT(WHATSAPP)
const { t: colourName } = useT(COLOURS)

const MAX_NAME = 30
const labels = ref([])
const chosen = ref(new Set())
const loading = ref(false)
const busy = ref(false)
const error = ref('')
const said = ref('')
const editing = ref(null)
const deleting = ref(null)
const draft = reactive({ name: '', color: 'blue' })
const overlayRef = ref(null)
const closeRef = ref(null)
let previouslyFocused = null

const vFocus = { mounted: (el) => el.focus() }

// The ten colours as a radio group: each named for screen readers and on
// hover, the chosen one marked with a check as well as a ring.
const ColorRow = {
  props: { modelValue: String, label: String },
  emits: ['update:modelValue'],
  setup(p, { emit: send }) {
    const move = (e, i) => {
      const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key]
      if (!step) return
      e.preventDefault()
      const next = ENTRY_COLORS[(i + step + ENTRY_COLORS.length) % ENTRY_COLORS.length]
      send('update:modelValue', next)
      nextTick(() => e.currentTarget?.parentElement?.querySelector(`[data-swatch="${next}"]`)?.focus())
    }
    return () => h('div', { role: 'radiogroup', 'aria-label': p.label, class: 'flex flex-wrap gap-0.5 -mx-[0.1875rem]' }, ENTRY_COLORS.map((k, i) => h('button', {
      type: 'button', role: 'radio', 'aria-checked': String(p.modelValue === k), 'aria-label': colourName(`name.${k}`), title: colourName(`name.${k}`),
      tabindex: p.modelValue === k ? 0 : -1, 'data-swatch': k, class: ['wa-swatch', p.modelValue === k ? 'wa-swatch-on' : ''],
      onClick: () => send('update:modelValue', k), onKeydown: (e) => move(e, i),
    }, p.modelValue === k ? h(FaIcon, { name: 'check', class: 'text-[10px]' }) : undefined)))
  },
}

async function load() {
  loading.value = true
  error.value = ''
  try {
    labels.value = await get('/api/whatsapp/labels')
  } catch (e) {
    error.value = e.message || t('action_failed')
  } finally {
    loading.value = false
  }
}

watch(() => props.open, (open) => {
  if (!open) {
    if (previouslyFocused?.isConnected && previouslyFocused.focus) previouslyFocused.focus()
    previouslyFocused = null
    return
  }
  previouslyFocused = document.activeElement
  chosen.value = new Set(props.selected)
  editing.value = null
  deleting.value = null
  draft.name = ''
  said.value = ''
  load()
  nextTick(() => closeRef.value?.focus())
})

async function run(fn) {
  if (busy.value) return false
  busy.value = true
  error.value = ''
  try {
    await fn()
    return true
  } catch (e) {
    error.value = e.message || t('action_failed')
    return false
  } finally {
    busy.value = false
  }
}

// Ticking a label saves at once. On a refusal the tick goes back.
async function toggle(label) {
  const next = new Set(chosen.value)
  const adding = !next.has(label.id)
  if (adding) next.add(label.id); else next.delete(label.id)
  const before = chosen.value
  chosen.value = next
  const ok = await run(() => put(`/api/whatsapp/conversations/${props.conversationId}/labels`, { labelIds: [...next] }))
  if (!ok) { chosen.value = before; await load(); return }
  label.chats = Math.max(0, (label.chats ?? 0) + (adding ? 1 : -1))
  said.value = t(adding ? 'labels.added' : 'labels.removed', { name: label.name })
  emit('changed')
}

async function create() {
  const name = draft.name.trim()
  if (!name) return
  let made = null
  if (!(await run(async () => { made = await post('/api/whatsapp/labels', { name, color: draft.color }) }))) return
  draft.name = ''
  await load()
  // A label made from a chat is meant for that chat.
  const row = labels.value.find((l) => l.id === made.id)
  if (row && props.conversationId) await toggle(row)
  else emit('changed')
}

function startEdit(l) {
  deleting.value = null
  editing.value = { id: l.id, name: l.name, color: l.color }
}

async function saveEdit() {
  const e = editing.value
  if (!e?.name.trim()) return
  if (!(await run(() => put(`/api/whatsapp/labels/${e.id}`, { name: e.name.trim(), color: e.color })))) return
  editing.value = null
  await load()
  emit('changed')
}

async function remove(l) {
  if (!(await run(() => del(`/api/whatsapp/labels/${l.id}`)))) return
  deleting.value = null
  const next = new Set(chosen.value)
  next.delete(l.id)
  chosen.value = next
  said.value = t('labels.deleted', { name: l.name })
  await load()
  emit('changed')
  nextTick(() => closeRef.value?.focus())
}

function close() { if (!busy.value) emit('close') }

function trapFocus(e) {
  if (!overlayRef.value) return
  const f = [...overlayRef.value.querySelectorAll('button:not([disabled]), input:not([disabled])')].filter((el) => el.tabIndex !== -1)
  if (!f.length) return
  if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus() }
  else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus() }
}
</script>

<style scoped>
.wa-field { padding: 0.5rem 0.75rem; font-size: 0.875rem; }
/* A phone zooms the page when a field's text is under 16px. */
@media (pointer: coarse) { .wa-field { font-size: 1rem; } }
.wa-btn-primary {
  display: inline-flex; align-items: center; padding: 0.5rem 1rem; border-radius: 9999px;
  background-color: var(--primary); color: var(--text-on-primary); font-size: 13px; font-weight: 600;
}
.wa-btn-primary:hover:not(:disabled) { background-color: var(--primary-hover); }
.wa-btn-primary:disabled { opacity: 0.45; cursor: not-allowed; }
.wa-btn-quiet { padding: 0.5rem 1rem; border-radius: 9999px; color: var(--text-secondary); font-size: 13px; font-weight: 600; }
.wa-btn-quiet:hover { background-color: var(--divider); }
.wa-icon-btn {
  width: 2rem; height: 2rem; flex-shrink: 0; border-radius: 0.5rem; color: var(--text-muted);
  display: flex; align-items: center; justify-content: center; transition: color 0.15s ease, background-color 0.15s ease;
}
.wa-icon-btn:hover { background-color: var(--surface); color: var(--text-primary); }
/* Room for a finger. */
@media (pointer: coarse) { .wa-icon-btn { width: 2.5rem; height: 2.5rem; } }
</style>

<!-- The colour swatches are drawn by a render function, outside this
     file's scope, and the dark theme is a mark on <html>: plain rules.
     Same rings and check as the portal's colour picker (ColorSwatchMenu). -->
<style>
.wa-swatch {
  width: 1.75rem; height: 1.75rem; border-radius: 9999px; margin: 0.1875rem;
  display: inline-flex; align-items: center; justify-content: center;
  color: #fff; transition: box-shadow 0.15s ease;
}
.wa-swatch svg { filter: drop-shadow(0 0 1px rgb(0 0 0 / 0.6)); }
[data-scheme="dark"] .wa-swatch { color: #111820; }
[data-scheme="dark"] .wa-swatch svg { filter: none; }
.wa-swatch:hover { box-shadow: 0 0 0 2px var(--surface), 0 0 0 4px var(--border-strong); }
.wa-swatch-on, .wa-swatch-on:hover { box-shadow: 0 0 0 2px var(--surface), 0 0 0 4px var(--text-primary); }
.wa-swatch:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--surface), 0 0 0 4px var(--focus-ring); }
@media (pointer: coarse) { .wa-swatch { width: 2.25rem; height: 2.25rem; } }
</style>
