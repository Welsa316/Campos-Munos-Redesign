<template>
  <!-- One text conversation: what the person wrote, what the firm answered
       (from here, from RingCentral's own app, or automatically), internal
       notes, and a reply box that says plainly when a text cannot be sent
       and why. Days are marked once, not on every message. -->
  <div class="h-full flex flex-col min-w-0 bg-white" data-tone="sms">
    <div v-if="!detail" class="flex-1 flex flex-col items-center justify-center gap-3 px-6 text-center">
      <template v-if="error">
        <p role="alert" class="text-sm font-ui text-gray-600">{{ error }}</p>
        <div class="flex gap-4 text-sm font-ui">
          <button type="button" @click="load()" class="font-semibold text-brand-navy underline">{{ ti('try_again') }}</button>
          <button type="button" @click="$emit('back')" class="font-semibold text-brand-navy underline lg:hidden">{{ t('back') }}</button>
        </div>
      </template>
      <p v-else role="status" class="text-sm font-ui text-gray-500"><FaIcon name="spinner" spin class="mr-2" />{{ t('loading') }}</p>
    </div>

    <template v-else>
      <div class="px-5 sm:px-6 py-4 border-b border-gray-100 flex-shrink-0">
        <div class="flex items-start gap-3">
          <button type="button" @click="$emit('back')" :aria-label="t('back')" class="p-2 -ml-2 rounded-lg text-gray-500 hover:text-brand-navy hover:bg-brand-surface transition-colors lg:hidden">
            <FaIcon name="arrow-left" />
          </button>
          <span class="st-badge" :title="ti('channel.sms.long')"><FaIcon name="comment-sms" /></span>
          <div class="flex-1 min-w-0">
            <form v-if="nameEditing" @submit.prevent="saveName" class="flex flex-wrap items-center gap-2">
              <label for="sms-name" class="sr-only">{{ t('name.label') }}</label>
              <input id="sms-name" ref="nameField" v-model="nameDraft" type="text" maxlength="80" autocomplete="off" :placeholder="t('name.placeholder')"
                class="form-input st-name-field" @keydown.esc.stop="stopName" />
              <button type="submit" :disabled="busy === 'name'" class="px-3.5 py-2 rounded-lg bg-brand-navy text-white text-xs font-ui font-semibold hover:bg-brand-navy-dark disabled:opacity-50">{{ t('name.save') }}</button>
              <button type="button" @click="stopName" class="px-3 py-2 rounded-lg text-xs font-ui font-semibold text-gray-600 hover:bg-brand-surface">{{ t('cancel') }}</button>
              <p class="basis-full text-xs font-ui text-gray-600">{{ t('name.help') }}</p>
            </form>
            <div v-else class="flex items-center gap-1 min-w-0">
              <h2 class="font-heading text-xl text-gray-900 truncate"><span class="sr-only">{{ ti('channel.sms.long') }}: </span>{{ title }}</h2>
              <button v-if="can('sms.manage')" ref="nameBtn" type="button" @click="startName" :aria-label="t(detail.savedName ? 'name.edit' : 'name.add')" :title="t(detail.savedName ? 'name.edit' : 'name.add')"
                class="flex-shrink-0 p-2 rounded-lg text-gray-500 hover:text-brand-navy hover:bg-brand-surface transition-colors">
                <FaIcon name="pen" class="text-[11px]" />
              </button>
            </div>
            <p class="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm font-ui mt-0.5">
              <a :href="`tel:${detail.phone}`" class="text-brand-navy hover:text-brand-navy-light"><FaIcon name="phone" class="mr-1.5 text-xs" />{{ phoneShown }}</a>
              <span v-if="detail.client && detail.client !== title" class="text-gray-500 text-xs">{{ t('on_file', { name: detail.client }) }}</span>
              <button v-if="detail.lead && can('crm.view')" type="button" @click="$emit('open', { channel: 'web', id: detail.lead.id })" class="text-xs text-brand-navy underline">
                {{ t('lead', { name: detail.lead.name || ti('row.no_name') }) }}
              </button>
            </p>
          </div>
          <button v-if="can('sms.manage')" type="button" @click="toggleClosed" :disabled="Boolean(busy)" :title="detail.status === 'closed' ? t('reopen') : t('close')"
            class="flex-shrink-0 -mr-2 px-3 py-2 rounded-lg text-xs font-ui font-semibold text-gray-600 hover:text-brand-navy hover:bg-brand-surface transition-colors">
            <FaIcon :name="detail.status === 'closed' ? 'rotate-left' : 'check'" class="sm:mr-1.5" /><span class="sr-only sm:not-sr-only">{{ detail.status === 'closed' ? t('reopen') : t('close') }}</span>
          </button>
        </div>
        <div class="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs font-ui">
          <label v-if="can('sms.manage')" class="inline-flex items-center gap-2 text-gray-600">
            {{ t('assigned_to') }}
            <select :value="detail.assignee?.id ?? ''" @change="reassign($event.target.value)" :disabled="Boolean(busy)"
              class="text-xs font-ui px-2 py-1 rounded-lg border border-gray-300 bg-white focus:border-brand-navy focus:outline-none">
              <option value="">{{ t('nobody_option') }}</option>
              <option v-for="a in assignees" :key="a.id" :value="a.id">{{ a.name }}</option>
            </select>
          </label>
          <span v-else class="text-gray-600">{{ t('assigned_to_name', { name: detail.assignee?.name || t('nobody') }) }}</span>
        </div>
        <p v-if="actionError" role="alert" class="mt-2 text-xs font-ui text-brand-red">{{ actionError }}</p>
      </div>

      <!-- Not a live region (it would read the whole thread out on every refresh); a new text is announced below. -->
      <p class="sr-only" role="status">{{ arrivalNote }}</p>
      <div ref="threadEl" class="relative flex-1 overflow-y-auto px-5 sm:px-6 py-5">
        <p v-if="!detail.messages.length" class="text-center text-sm text-gray-500 font-ui">{{ t('no_messages') }}</p>
        <template v-for="group in days" :key="group.day">
          <p class="st-day"><span>{{ group.label }}</span></p>
          <div v-for="m in group.messages" :key="m.key" :class="m.direction === 'out' ? 'flex justify-end' : 'flex'" class="mt-2.5">
            <div class="max-w-[85%] sm:max-w-[70%]">
              <div :class="m.direction === 'in' ? 'st-in' : 'st-out'" class="st-bubble">
                <p v-if="m.origin === 'automatic' || m.origin === 'ringcentral'" class="st-origin">{{ t(`origin.${m.origin}`) }}</p>
                <p v-if="m.body" class="text-gray-800 text-sm font-ui leading-relaxed whitespace-pre-wrap break-words">{{ m.body }}</p>
                <!-- Pictures and files that came with the text (MMS), copied from RingCentral. -->
                <div v-if="m.media?.length" class="flex flex-col gap-2" :class="m.body ? 'mt-2' : ''">
                  <MessageMedia v-for="f in m.media" :key="f.id" :media="f" source="sms" />
                </div>
                <p v-else-if="m.attachmentState" class="flex items-start gap-2 text-xs font-ui text-gray-700" :class="m.body ? 'mt-1.5' : ''">
                  <FaIcon :name="m.attachmentState === 'pending' ? 'clock' : 'circle-exclamation'" class="mt-0.5 text-[11px] text-gray-500" />
                  <span>{{ t(m.attachmentState === 'pending' ? 'attachment_pending' : 'attachment_gone') }}</span>
                </p>
              </div>
              <p :class="m.direction === 'out' ? 'justify-end mr-1' : 'ml-1'" class="flex flex-wrap items-center gap-x-1 text-[11px] text-gray-500 font-ui mt-1 tabular-nums">
                <span v-if="m.direction === 'out' && m.by">{{ m.by }} · </span>{{ clock(m.at) }}
                <template v-if="m.direction === 'out' && m.status">
                  · <span :class="m.status === 'failed' ? 'text-brand-red font-semibold' : m.status === 'unknown' ? 'text-amber-800 font-semibold' : ''">{{ t(`status.${m.status}`) }}</span>
                </template>
              </p>
              <p v-if="m.optOut || m.optIn" class="st-flag ml-1"><FaIcon :name="m.optOut ? 'ban' : 'check'" class="mr-1.5 text-[10px]" />{{ t(m.optOut ? 'opt_out' : 'opt_in') }}</p>
              <p v-if="m.status === 'failed'" class="text-[11px] text-brand-red font-ui mt-0.5 text-right mr-1">{{ t('failed_hint', { code: m.error }) }}</p>
              <p v-if="m.status === 'unknown'" class="text-[11px] text-amber-800 font-ui mt-0.5 text-right mr-1">{{ t('unknown_hint') }}</p>
            </div>
          </div>
        </template>
      </div>

      <!-- Internal notes: staff only, never sent. -->
      <div class="border-t border-gray-100 flex-shrink-0">
        <button type="button" @click="notesOpen = !notesOpen" :aria-expanded="notesOpen" aria-controls="sms-notes"
          class="w-full flex items-center justify-between px-5 py-2.5 hover:bg-brand-surface transition-colors">
          <span class="flex items-center gap-2 text-xs font-ui font-semibold text-gray-700">
            <FaIcon name="note-sticky" class="text-brand-navy/70 text-[11px]" />{{ t('notes.heading') }}
            <span v-if="detail.notes.length" class="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-brand-navy/10 text-brand-navy text-[10px] font-bold tabular-nums">{{ detail.notes.length }}</span>
          </span>
          <FaIcon :name="notesOpen ? 'chevron-up' : 'chevron-down'" class="text-[10px] text-gray-400" />
        </button>
        <div v-if="notesOpen" id="sms-notes" class="px-5 pb-4">
          <form v-if="can('sms.manage')" @submit.prevent="addNote" class="flex items-start gap-2 mb-3">
            <label for="sms-note" class="sr-only">{{ t('notes.add_label') }}</label>
            <textarea id="sms-note" v-model="noteDraft" rows="2" maxlength="2000" :disabled="busy === 'note'" :placeholder="t('notes.placeholder')" class="form-input resize-none text-sm flex-1"></textarea>
            <button type="submit" :disabled="busy === 'note' || !noteDraft.trim()" class="bg-brand-navy text-white font-ui font-medium text-xs px-4 py-2.5 rounded-xl disabled:opacity-40 disabled:cursor-not-allowed flex-shrink-0">{{ busy === 'note' ? t('notes.saving') : t('notes.add') }}</button>
          </form>
          <p v-if="!detail.notes.length" class="text-xs text-gray-500 font-ui">{{ t('notes.none') }}</p>
          <ul v-else class="space-y-2 max-h-48 overflow-y-auto">
            <li v-for="n in detail.notes" :key="n.id" class="bg-brand-surface rounded-lg px-3 py-2">
              <p class="text-xs text-gray-800 font-ui leading-relaxed whitespace-pre-wrap break-words">{{ n.body }}</p>
              <p class="text-[11px] text-gray-500 font-ui mt-1">{{ n.author || t('notes.staff') }} · {{ fullTime(n.at) }}</p>
            </li>
          </ul>
        </div>
      </div>

      <!-- Reply -->
      <div v-if="can('sms.send')" class="border-t border-gray-200 px-5 sm:px-6 py-4 flex-shrink-0 bg-white">
        <p v-if="!detail.reply.allowed" class="text-xs font-ui text-gray-600 bg-brand-surface rounded-lg px-3 py-2.5">
          <FaIcon name="circle-info" class="text-brand-navy/70 mr-1.5" />{{ detail.reply.message }}
        </p>
        <form v-else @submit.prevent="send" class="relative flex items-end gap-2 sm:gap-3">
          <label for="sms-reply" class="sr-only">{{ t('reply.label') }}</label>
          <textarea id="sms-reply" ref="replyField" v-model="draft" rows="2" :maxlength="MAX" :disabled="busy === 'send'" :placeholder="t('reply.placeholder', { name: title })"
            class="form-input resize-none text-sm flex-1"
            @keydown.enter.meta="(e) => { if (!isComposing(e)) { e.preventDefault(); send() } }" @keydown.enter.ctrl="(e) => { if (!isComposing(e)) { e.preventDefault(); send() } }"></textarea>
          <EmojiPicker v-model="draft" :field="replyField" :maxlength="MAX" :disabled="busy === 'send'" />
          <button type="submit" :disabled="busy === 'send' || !draft.trim()"
            class="bg-brand-navy text-white font-ui font-semibold text-sm min-w-11 px-3.5 sm:px-5 py-3 rounded-xl disabled:opacity-40 disabled:cursor-not-allowed flex-shrink-0">
            <FaIcon :name="busy === 'send' ? 'spinner' : 'paper-plane'" :spin="busy === 'send'" class="text-xs sm:mr-1.5" /><span class="sr-only sm:not-sr-only">{{ t('reply.send') }}</span>
          </button>
        </form>
        <p v-if="detail.reply.allowed && draft.length > MAX - 200" class="mt-1.5 text-[11px] font-ui text-gray-600 tabular-nums">{{ t('reply.count', { used: draft.length, max: MAX }) }}</p>
        <p v-if="sendError" role="alert" class="mt-2 text-xs font-ui text-brand-red">{{ sendError }}</p>
      </div>
    </template>
  </div>
</template>

<script setup>
import { ref, computed, nextTick, onMounted, onUnmounted, onActivated, onDeactivated } from 'vue'
import { useAuth } from '../../composables/useAuth.js'
import { useApi } from '../../composables/useApi.js'
import { useVisiblePoll } from '../../composables/useVisiblePoll.js'
import FaIcon from '../../components/FaIcon.vue'
import EmojiPicker from '../../components/EmojiPicker.vue'
import MessageMedia from '../whatsapp/MessageMedia.vue'
import { formatPhone } from '../../utils/phone.js'
import { toDate, isComposing } from '../../utils/text.js'
import { toast } from '../../composables/useToast.js'
import { useT, clockCount } from '../../i18n/translator.js'
import { INBOX } from '../../i18n/inbox.js'
import { groupByDay } from './threadDays.js'
import { ensureEntryColorStyles } from '../../data/entryColors.js'

const props = defineProps({ conversationId: { type: Number, required: true } })
// changed: the list beside this should read itself again. open: show another conversation ({ channel, id }).
const emit = defineEmits(['back', 'changed', 'open'])
const { can } = useAuth()
const { get, post, put } = useApi()
const { t: ti, lang } = useT(INBOX)
const t = (key, vars) => ti(`sms.${key}`, vars)

const MAX = 1000
ensureEntryColorStyles()
const detail = ref(null)
const error = ref('')
const assignees = ref([])
const busy = ref('')
const actionError = ref('')
const sendError = ref('')
const draft = ref('')
const noteDraft = ref('')
const notesOpen = ref(false)
const nameEditing = ref(false)
const nameDraft = ref('')
const nameField = ref(null)
const nameBtn = ref(null)
const replyField = ref(null)
const threadEl = ref(null)
const arrivalNote = ref('')
// One key per text being written: a retried or double-clicked send goes out once.
let clientKey = crypto.randomUUID()

const phoneShown = computed(() => {
  const d = String(detail.value?.phone ?? '').replace(/\D/g, '')
  return /^1?\d{10}$/.test(d) ? formatPhone(d) : detail.value?.phone || ''
})
const title = computed(() => (detail.value ? detail.value.savedName || detail.value.client || detail.value.lead?.name || phoneShown.value : ''))

const localeOf = () => (lang.value === 'es' ? 'es-US' : 'en-US')
const clock = (value) => toDate(value)?.toLocaleTimeString(localeOf(), { hour: 'numeric', minute: '2-digit' }) ?? ''
const dayWord = (d, now = new Date()) => {
  if (d.toDateString() === now.toDateString()) return t('day.today')
  const y = new Date(now); y.setDate(y.getDate() - 1)
  if (d.toDateString() === y.toDateString()) return t('day.yesterday')
  return d.toLocaleDateString(localeOf(), d.getFullYear() === now.getFullYear() ? { weekday: 'short', month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' })
}
const days = computed(() => groupByDay(detail.value?.messages ?? [], (d) => dayWord(d)))
function fullTime(value) {
  const d = toDate(value)
  if (!d) return ''
  const time = clock(d)
  const today = d.toDateString() === new Date().toDateString()
  return today ? t('today_at', { time, count: clockCount(time) }) : t('day_at', { day: dayWord(d), time, count: clockCount(time) })
}

async function load({ silent = false, scroll = false } = {}) {
  if (!silent) error.value = ''
  try {
    const d = await get(`/api/sms/conversations/${props.conversationId}`)
    const grew = !detail.value || d.messages.length > detail.value.messages.length
    const last = d.messages[d.messages.length - 1]
    if (detail.value && grew && last?.direction === 'in') arrivalNote.value = t('arrival', { name: title.value })
    detail.value = d
    if (scroll || grew) { await nextTick(); threadEl.value?.scrollTo({ top: threadEl.value.scrollHeight }) }
  } catch (err) {
    if (!silent) { detail.value = null; error.value = err.message || t('open_error') }
  }
}

async function send() {
  const body = draft.value.trim()
  if (!body || busy.value === 'send') return
  busy.value = 'send'
  sendError.value = ''
  try {
    const r = await post(`/api/sms/conversations/${props.conversationId}/messages`, { body, clientKey })
    if (r.message.status === 'failed') sendError.value = t('reply.rejected')
    else draft.value = ''
    clientKey = crypto.randomUUID()
    await load({ scroll: true })
    emit('changed')
  } catch (err) {
    // Same key on the next try: if this one did reach the server, it is not sent twice.
    sendError.value = err.message || t('reply.failed')
    await load({ silent: true })
  } finally {
    busy.value = ''
  }
}

async function act(name, fn) {
  busy.value = name
  actionError.value = ''
  try {
    await fn()
    await load({ silent: true })
    emit('changed')
    return true
  } catch (err) {
    actionError.value = err.message || t('action_failed')
    return false
  } finally {
    busy.value = ''
  }
}
const reassign = (value) => act('assign', () => put(`/api/sms/conversations/${props.conversationId}/assignee`, { accountId: value ? Number(value) : null }))
const toggleClosed = () => act('status', () => put(`/api/sms/conversations/${props.conversationId}/status`, { status: detail.value.status === 'closed' ? 'open' : 'closed' }))
async function addNote() {
  const body = noteDraft.value.trim()
  if (!body) return
  if (await act('note', () => post(`/api/sms/conversations/${props.conversationId}/notes`, { body }))) noteDraft.value = ''
}

function startName() {
  nameDraft.value = detail.value?.savedName || ''
  nameEditing.value = true
  nextTick(() => { nameField.value?.focus(); nameField.value?.select() })
}
function stopName() {
  nameEditing.value = false
  nextTick(() => nameBtn.value?.focus())
}
async function saveName() {
  const name = nameDraft.value.trim()
  if (!(await act('name', () => put(`/api/sms/conversations/${props.conversationId}/name`, { name })))) return
  stopName()
  toast({ text: t(name ? 'name.saved' : 'name.cleared') })
}

// Live: a new text shows while the conversation is open.
const poll = useVisiblePoll(() => load({ silent: true }), 15000)
onMounted(() => {
  load({ scroll: true })
  if (can('sms.manage')) get('/api/sms/assignees').then((a) => { assignees.value = a }).catch(() => {})
  poll.start()
})
let activations = 0
onActivated(() => { if (activations++ === 0) return; poll.start(); poll.tick() })
onDeactivated(() => poll.stop())
onUnmounted(() => poll.stop())
</script>

<style scoped>
/* Texts are purple throughout the inbox (InboxList.vue). */
[data-tone="sms"] { --tone-soft: var(--ec-purple-tint); --tone: var(--ec-purple-edge); }
.st-badge {
  flex-shrink: 0; width: 2.25rem; height: 2.25rem; border-radius: 9999px; margin-top: 0.125rem;
  display: inline-flex; align-items: center; justify-content: center; background: var(--tone-soft); color: var(--tone); font-size: 1rem;
}
.st-name-field { flex: 1 1 12rem; min-width: 0; max-width: 22rem; padding: 0.5rem 0.75rem; font-size: 0.9375rem; }
@media (pointer: coarse) { .st-name-field { font-size: 1rem; } }
/* A day, once: a hairline with the day's name on it. */
.st-day { display: flex; align-items: center; gap: 0.75rem; margin: 1.25rem 0 0.25rem; color: var(--text-muted); font-family: var(--font-ui); font-size: 11px; font-weight: 600; }
.st-day:first-child { margin-top: 0; }
.st-day::before, .st-day::after { content: ''; flex: 1; height: 1px; background: var(--divider); }
.st-bubble { border-radius: 1rem; padding: 0.625rem 0.875rem; }
.st-in { background: var(--app-bg); border-top-left-radius: 0.25rem; }
/* What the firm sent wears the channel's colour. */
.st-out { background: var(--tone-soft); border-top-right-radius: 0.25rem; }
/* Small type: the page's own secondary text colour, which holds 4.5:1 on the tint in every theme (the channel colour alone did not in the dark one). */
.st-origin { margin-bottom: 0.25rem; color: var(--text-secondary); font-family: var(--font-ui); font-size: 10px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; }
.st-flag { display: inline-flex; align-items: center; margin-top: 0.375rem; padding: 0.1875rem 0.5rem; border-radius: 9999px; background: var(--warning-soft); color: var(--warning); font-family: var(--font-ui); font-size: 11px; font-weight: 600; }
</style>
