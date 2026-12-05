<template>
  <!-- Forward one message to another chat. WhatsApp only lets the firm write
       to someone who wrote in the last 24 hours, so chats outside that are
       listed but cannot be chosen, and say why. The message goes out as a
       new one from the firm: there is no "forwarded" mark. -->
  <transition name="fade">
    <div v-if="open" ref="overlayRef" class="fixed inset-0 z-(--z-dialog) flex items-center justify-center p-4"
      role="dialog" aria-modal="true" aria-labelledby="wa-fwd-title" aria-describedby="wa-fwd-what"
      @keydown.esc="close" @keydown.tab="trapFocus" @click.self="close">
      <div class="absolute inset-0 bg-black/50" aria-hidden="true"></div>

      <form @submit.prevent="confirm" class="relative w-full max-w-[460px] max-h-[calc(100dvh-2rem)] flex flex-col bg-white rounded-3xl shadow-2xl font-ui">
        <div class="px-6 pt-6 pb-1 flex items-start justify-between gap-3 flex-shrink-0">
          <h2 id="wa-fwd-title" class="font-ui text-[19px] font-semibold tracking-tight text-gray-900">{{ t('forward.title') }}</h2>
          <button @click="close" type="button" :aria-label="t('dialog.close')"
            class="w-8 h-8 flex-shrink-0 rounded-full hover:bg-gray-100 text-gray-500 hover:text-gray-700 flex items-center justify-center transition-colors">
            <FaIcon name="xmark" />
          </button>
        </div>

        <div class="px-6 pt-2 flex-shrink-0 space-y-3">
          <!-- What is being forwarded. -->
          <p class="rounded-xl bg-brand-surface px-3.5 py-2.5 text-[13px] text-gray-800 leading-relaxed line-clamp-3 break-words">
            <span v-if="message?.media" class="font-semibold"><FaIcon :name="KIND_ICON[message.media.kind] || 'file-lines'" class="mr-1.5 text-[11px]" />{{ mediaWord }}<span v-if="message.body">: </span></span>{{ message?.body }}
          </p>
          <p id="wa-fwd-what" class="text-[12px] text-gray-600 leading-snug">{{ t('forward.what') }}</p>
          <label class="relative block">
            <span class="sr-only">{{ t('search.label') }}</span>
            <FaIcon name="magnifying-glass" class="absolute left-3 top-1/2 -translate-y-1/2 text-xs text-gray-400 pointer-events-none" />
            <input ref="searchRef" v-model="query" type="text" inputmode="search" autocomplete="off" :placeholder="t('search.placeholder')" class="form-input wa-field" />
          </label>
        </div>

        <div class="px-6 pt-2 flex-1 min-h-0 overflow-y-auto">
          <p v-if="loading && !chats.length" class="py-6 text-center text-[13px] text-gray-600" role="status"><FaIcon name="spinner" spin class="mr-2" />{{ t('list.loading') }}</p>
          <p v-else-if="!chats.length" class="py-6 text-center text-[13px] text-gray-600">{{ query.trim() ? t('search.none', { q: query.trim() }) : t('forward.none') }}</p>
          <ul v-else role="radiogroup" :aria-label="t('forward.to')" class="divide-y divide-gray-100">
            <li v-for="c in chats" :key="c.id">
              <label :class="c.windowOpen ? 'cursor-pointer hover:bg-brand-surface' : 'opacity-60'" class="flex items-center gap-3 px-2 py-2.5 rounded-lg transition-colors">
                <input v-model="target" type="radio" name="wa-fwd-to" :value="c.id" :disabled="!c.windowOpen" class="w-4 h-4 flex-shrink-0 accent-brand-navy" />
                <span class="min-w-0 flex-1">
                  <span class="block text-[13px] font-semibold text-gray-900 truncate">{{ c.name || waPhone(c.phone) }}</span>
                  <span class="block text-[12px] text-gray-600 truncate">{{ c.windowOpen ? (c.name ? waPhone(c.phone) : '') : t('forward.closed_window') }}</span>
                </span>
              </label>
            </li>
          </ul>
        </div>

        <div class="px-6 pb-6 pt-3 flex-shrink-0">
          <p v-if="error" role="alert" class="mb-3 text-[13px] text-brand-red">{{ error }}</p>
          <div class="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
            <button type="button" @click="close" class="px-5 py-2.5 rounded-full text-[13px] font-semibold text-gray-600 hover:bg-gray-100">{{ t('cancel') }}</button>
            <button type="submit" :disabled="busy || !target"
              class="px-5 py-2.5 rounded-full bg-brand-navy text-white text-[13px] font-semibold hover:bg-brand-navy-dark disabled:opacity-45 disabled:cursor-not-allowed">
              <FaIcon :name="busy ? 'spinner' : 'share'" :spin="busy" class="mr-1.5 text-xs" />{{ busy ? t('forward.sending') : t('forward.confirm') }}
            </button>
          </div>
        </div>
      </form>
    </div>
  </transition>
</template>

<script setup>
import { ref, computed, watch, nextTick } from 'vue'
import { useApi, latestOnly } from '../../composables/useApi.js'
import FaIcon from '../../components/FaIcon.vue'
import { useT } from '../../i18n/translator.js'
import { WHATSAPP } from '../../i18n/whatsapp.js'
import { KIND_ICON } from '../../utils/whatsappFiles.js'

const props = defineProps({
  open: { type: Boolean, default: false },
  // The chat the message is in, and the message as the thread shows it.
  conversationId: { type: Number, default: null },
  message: { type: Object, default: null },
  waPhone: { type: Function, required: true },
})
const emit = defineEmits(['close', 'forwarded'])
const { get, post } = useApi()
const { t } = useT(WHATSAPP)

const query = ref('')
const chats = ref([])
const target = ref(null)
const loading = ref(false)
const busy = ref(false)
const error = ref('')
const overlayRef = ref(null)
const searchRef = ref(null)
let previouslyFocused = null
let timer = null
// One key per forward: a retried or double-clicked send goes out once.
let clientKey = ''
const latest = latestOnly()

const mediaWord = computed(() => {
  const m = props.message?.media
  return m ? t(`kind.${m.kind === 'audio' && m.voice ? 'voice' : m.kind}`) : ''
})

async function load() {
  loading.value = true
  try {
    const q = query.value.trim()
    // Search words go in the body: an address is kept in request logs.
    const r = await latest(() => (q.length >= 2 ? post('/api/whatsapp/conversations/search', { q }) : get('/api/whatsapp/conversations?view=open')))
    if (!r.current) return
    // Not back to the chat it came from; chats that can be written to first.
    chats.value = r.value.filter((c) => c.id !== props.conversationId).sort((a, b) => Number(b.windowOpen) - Number(a.windowOpen))
    if (!chats.value.some((c) => c.id === target.value && c.windowOpen)) target.value = null
    error.value = ''
  } catch (e) {
    error.value = e.message || t('list.load_error')
  } finally {
    loading.value = false
  }
}

watch(query, () => {
  clearTimeout(timer)
  timer = setTimeout(load, 250)
})

watch(() => props.open, (open) => {
  if (!open) {
    clearTimeout(timer)
    if (previouslyFocused?.isConnected && previouslyFocused.focus) previouslyFocused.focus()
    previouslyFocused = null
    return
  }
  previouslyFocused = document.activeElement
  query.value = ''
  chats.value = []
  target.value = null
  busy.value = false
  error.value = ''
  clientKey = crypto.randomUUID()
  load()
  nextTick(() => searchRef.value?.focus())
})

async function confirm() {
  if (busy.value || !target.value || !props.message) return
  busy.value = true
  error.value = ''
  try {
    const r = await post(`/api/whatsapp/conversations/${props.conversationId}/forward`, { messageKey: props.message.key, toConversationId: target.value, clientKey })
    if (r.message.status === 'failed') {
      // Not sent: a new key, so trying again really tries again.
      clientKey = crypto.randomUUID()
      error.value = r.message.error || t('reply.rejected')
      return
    }
    const to = chats.value.find((c) => c.id === target.value)
    emit('forwarded', { toId: target.value, name: to?.name || props.waPhone(to?.phone ?? '') })
  } catch (e) {
    // Same key on the next try: if this one did arrive, it is not sent twice.
    error.value = e.message || t('reply.failed')
    load()
  } finally {
    busy.value = false
  }
}

function close() { if (!busy.value) emit('close') }

function trapFocus(e) {
  if (!overlayRef.value) return
  const f = overlayRef.value.querySelectorAll('button:not([disabled]), input:not([disabled])')
  if (!f.length) return
  if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus() }
  else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus() }
}
</script>

<style scoped>
.wa-field { padding: 0.5rem 0.75rem 0.5rem 2rem; font-size: 0.875rem; }
/* A phone zooms the page when a field's text is under 16px. */
@media (pointer: coarse) { .wa-field { font-size: 1rem; } }
</style>
