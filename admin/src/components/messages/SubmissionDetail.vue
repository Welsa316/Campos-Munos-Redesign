<template>
  <!-- On a phone the lead, its thread and the reply box scroll as one, so
       the reply box is always reachable however tall the lead's details
       (reminders, notes) grow; wider screens keep the thread scrolling
       between a fixed header and reply box. -->
  <div class="h-full flex flex-col bg-white max-md:overflow-y-auto">
    <!-- Empty state -->
    <div v-if="!submission" class="flex-1 flex items-center justify-center">
      <div class="text-center">
        <i class="fa-solid fa-envelope-open text-4xl text-gray-200 mb-4" aria-hidden="true"></i>
        <p class="text-gray-500 font-ui text-sm">{{ t('detail.select') }}</p>
      </div>
    </div>

    <template v-else>
      <!-- Contact info header -->
      <div :data-entry-color="color || undefined" class="p-6 border-b border-gray-100 flex-shrink-0">
        <div class="flex items-start justify-between gap-3">
          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-2 mb-1">
              <h2 class="font-heading text-2xl text-gray-900 break-words min-w-0">{{ submission.first_name }} {{ submission.last_name }}</h2>
              <span v-if="submission.source === 'chat'" class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-brand-navy/10 text-brand-navy text-[10px] font-ui font-semibold uppercase tracking-wider">
                <i class="fa-solid fa-comment-dots text-[10px]" aria-hidden="true"></i>
                {{ t('detail.chat') }}
              </span>
            </div>
            <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm font-ui">
              <a :href="'mailto:' + submission.email" class="text-brand-navy hover:text-brand-navy-light transition-colors break-all">
                <i class="fa-solid fa-envelope mr-1.5 text-xs" aria-hidden="true"></i>{{ submission.email }}
              </a>
              <a :href="telHref(submission.phone)" class="text-brand-navy hover:text-brand-navy-light transition-colors">
                <i class="fa-solid fa-phone mr-1.5 text-xs" aria-hidden="true"></i>{{ formatPhone(submission.phone) }}
              </a>
            </div>
            <div class="flex flex-wrap items-center gap-3 text-xs font-ui mt-2">
              <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-brand-navy/10 text-brand-navy font-semibold uppercase tracking-wider">
                <i class="fa-solid fa-briefcase text-[10px]" aria-hidden="true"></i>
                {{ consultationLabel(submission.consultation_type, lang) }}
              </span>
              <span v-if="submission.location" class="inline-flex items-center gap-1.5 text-gray-500">
                <i class="fa-solid fa-location-dot text-[10px]" aria-hidden="true"></i>
                {{ formatCountry(submission.location) }}
              </span>
              <ColorPickerButton v-if="canRemind" kind="lead" :id="submission.id" :color="submission.color" :targets="[submission]" />
            </div>

            <!-- The campaign link that brought them, when there was one -->
            <dl v-if="campaign.length" data-campaign class="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs font-ui mt-2.5">
              <div v-for="row in campaign" :key="row.key" class="flex items-baseline gap-1.5 min-w-0">
                <dt class="text-gray-500 whitespace-nowrap">{{ t(`campaign.${row.key}`) }}</dt>
                <!-- Whoever built the link chose the length: two lines at most, the rest on hover and in the export -->
                <dd class="text-gray-900 font-medium [overflow-wrap:anywhere] line-clamp-2" :title="row.value">{{ row.value }}</dd>
              </div>
            </dl>

            <!-- Pipeline status -->
            <div class="relative mt-3 inline-block">
              <button
                @click.stop="statusOpen = !statusOpen"
                :disabled="!canManage"
                :aria-expanded="statusOpen"
                :aria-label="canManage ? t('status.change') : t('status.current', { status: t(`status.${statusMeta(submission.status).key}`) })"
                :class="statusMeta(submission.status).pill"
                class="inline-flex items-center gap-2 text-xs font-ui font-semibold px-3 py-1.5 rounded-full ring-1 whitespace-nowrap transition-transform active:scale-95"
              >
                <span :class="statusMeta(submission.status).dot" class="w-2 h-2 rounded-full" aria-hidden="true"></span>
                {{ t(`status.${statusMeta(submission.status).key}`) }}
                <i v-if="canManage" class="fa-solid fa-chevron-down text-[9px] opacity-60" aria-hidden="true"></i>
              </button>
              <div v-if="statusOpen"
                class="absolute left-0 top-full mt-1 z-30 w-52 bg-white rounded-xl shadow-lg ring-1 ring-gray-200 py-1">
                <button
                  v-for="st in LEAD_STATUSES"
                  :key="st.key"
                  @click.stop="pickStatus(st.key)"
                  class="w-full text-left px-3 py-2 hover:bg-brand-surface transition-colors flex items-center gap-2"
                >
                  <span :class="st.dot" class="w-2 h-2 rounded-full flex-shrink-0" aria-hidden="true"></span>
                  <span class="flex-1 min-w-0">
                    <span class="block text-xs font-ui font-semibold text-gray-800">{{ t(`status.${st.key}`) }}</span>
                    <span class="block text-[10px] text-gray-500 font-ui leading-tight">{{ t(`status.${st.key}.hint`) }}</span>
                  </span>
                  <i v-if="submission.status === st.key" class="fa-solid fa-check text-[10px] text-brand-navy" aria-hidden="true"></i>
                </button>
              </div>
            </div>
          </div>
          <div class="flex items-center gap-2">
            <span v-if="!submission.is_read" class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full whitespace-nowrap bg-brand-red/10 text-brand-red text-xs font-ui font-medium">
              <span class="w-1.5 h-1.5 rounded-full bg-brand-red" aria-hidden="true"></span>
              {{ t('list.unread') }}
            </span>
            <!-- Start (or open) a text conversation with this person. The server
                 decides whether a text may go: they wrote first, or agreed on the form. -->
            <button
              v-if="texting && canText && submission.phone"
              type="button"
              @click="$emit('text', submission.id)"
              class="inline-flex items-center gap-1.5 px-2.5 py-2 rounded-lg text-xs font-ui font-semibold text-gray-600 hover:text-brand-navy hover:bg-brand-surface transition-colors"
              :title="ti('lead.text.title')"
            >
              <FaIcon name="comment-sms" class="text-sm" /><span class="hidden sm:inline">{{ ti('lead.text') }}</span><span class="sr-only sm:hidden">{{ ti('lead.text.title') }}</span>
            </button>
            <button
              v-if="submission.is_read && canManage"
              @click="markUnread"
              :disabled="markingUnread"
              class="p-2 rounded-lg text-gray-500 hover:text-brand-navy hover:bg-brand-surface transition-colors"
              :title="t('detail.mark_unread')"
              :aria-label="t('detail.mark_unread')"
            >
              <i class="fa-solid fa-envelope text-sm" aria-hidden="true"></i>
            </button>
            <button
              v-if="canManage"
              ref="archiveBtn"
              @click="toggleArchive"
              :disabled="archiving"
              class="p-2 rounded-lg text-gray-500 hover:text-brand-navy hover:bg-brand-surface transition-colors"
              :title="submission.is_archived ? t('detail.move_inbox_title') : t('detail.archive')"
              :aria-label="submission.is_archived ? t('detail.move_inbox') : t('detail.archive')"
            >
              <i :class="submission.is_archived ? 'fa-solid fa-inbox' : 'fa-solid fa-archive'" class="text-sm" aria-hidden="true"></i>
            </button>
            <!-- Back button for mobile -->
            <button v-if="showBack" @click="$emit('back')" :aria-label="t('detail.back')" class="p-2 rounded-lg text-gray-500 hover:text-brand-navy hover:bg-brand-surface transition-colors lg:hidden">
              <i class="fa-solid fa-arrow-left" aria-hidden="true"></i>
            </button>
          </div>
        </div>
        <!-- Callback reminders on this lead (while it is not archived). -->
        <FollowUpReminders class="mt-3" compact
          :target="{ kind: 'submission', id: submission.id }" :can-set="canRemind && !submission.is_archived" />
        <p v-if="actionError" role="alert" class="mt-3 text-xs font-ui text-amber-700">
          <i class="fa-solid fa-triangle-exclamation mr-1" aria-hidden="true"></i>{{ actionError }}
        </p>
      </div>

      <!-- What needs a person now: a text reply, possible spam, a message that failed. -->
      <LeadAutomation v-if="submission.automation" show="alerts" class="flex-shrink-0" :submission="submission" :can-manage="canManage" @changed="$emit('noteAdded')" />

      <!-- Conversation thread -->
      <div class="flex-1 overflow-y-auto p-6 space-y-4 max-md:flex-none max-md:overflow-visible">
        <template v-for="item in threadItems" :key="`${item.type}-${item.id}`">
          <!-- User message (initial submission or chat follow-up) -->
          <div v-if="item.type === 'user'" class="max-w-[85%]">
            <div class="bg-brand-surface rounded-2xl rounded-tl-sm p-5">
              <p class="text-gray-800 text-sm font-ui leading-relaxed whitespace-pre-wrap break-words">{{ item.body }}</p>
            </div>
            <p class="text-xs text-gray-500 font-ui mt-1.5 ml-1">
              {{ formatDate(item.timestamp) }}
            </p>
          </div>

          <!-- Admin reply -->
          <div v-else-if="item.type === 'reply'" class="flex justify-end">
            <div class="max-w-[85%]">
              <div class="bg-brand-navy/[0.08] rounded-2xl rounded-tr-sm p-5">
                <p class="text-gray-800 text-sm font-ui leading-relaxed whitespace-pre-wrap break-words">{{ item.body }}</p>
              </div>
              <p class="text-xs text-gray-500 font-ui mt-1.5 mr-1 text-right">
                <span v-if="item.by">{{ item.by }} · </span>{{ formatDate(item.timestamp) }}
              </p>
            </div>
          </div>
        </template>
      </div>

      <!-- Internal notes: staff-only running log, never sent to the client. -->
      <div class="border-t border-gray-100 flex-shrink-0">
        <button
          @click="notesOpen = !notesOpen"
          :aria-expanded="notesOpen"
          class="w-full flex items-center justify-between px-5 py-2.5 hover:bg-brand-surface transition-colors"
        >
          <span class="flex items-center gap-2 text-xs font-ui font-semibold text-gray-700">
            <i class="fa-solid fa-note-sticky text-brand-navy/70 text-[11px]" aria-hidden="true"></i>
            {{ t('notes.heading') }}
            <span v-if="notes.length" class="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-brand-navy/10 text-brand-navy text-[10px] font-bold tabular-nums">
              {{ notes.length }}
            </span>
          </span>
          <i :class="notesOpen ? 'fa-chevron-up' : 'fa-chevron-down'" class="fa-solid text-[10px] text-gray-400" aria-hidden="true"></i>
        </button>

        <div v-if="notesOpen" class="px-5 pb-4">
          <form v-if="canManage" @submit.prevent="addNote" class="flex items-start gap-2 mb-3">
            <label for="lead-note" class="sr-only">{{ t('notes.add_label') }}</label>
            <textarea
              id="lead-note"
              v-model="noteDraft"
              rows="2"
              maxlength="5000"
              :disabled="savingNote"
              :placeholder="t('notes.placeholder')"
              class="form-input resize-none text-sm flex-1"
              @keydown.enter.exact="(e) => { if (!isComposing(e)) { e.preventDefault(); addNote() } }"
            ></textarea>
            <button
              type="submit"
              :disabled="savingNote || !noteDraft.trim()"
              class="bg-brand-navy text-white font-ui font-medium text-xs px-4 py-2.5 rounded-xl btn-magnetic disabled:opacity-40 disabled:cursor-not-allowed disabled:transform-none flex-shrink-0"
            >{{ savingNote ? t('notes.saving') : t('notes.add') }}</button>
          </form>

          <p v-if="notes.length === 0" class="text-xs text-gray-500 font-ui italic">
            {{ t('notes.empty') }}
          </p>
          <ul v-else class="space-y-2 max-h-48 overflow-y-auto">
            <li v-for="note in notes" :key="note.id" class="group bg-brand-surface rounded-lg px-3 py-2">
              <div class="flex items-start gap-2">
                <div class="flex-1 min-w-0">
                  <p class="text-xs text-gray-800 font-ui leading-relaxed whitespace-pre-wrap break-words">{{ note.body }}</p>
                  <p class="text-[10px] text-gray-500 font-ui mt-1"><span v-if="note.author_name">{{ note.author_name }} · </span>{{ formatDate(note.created_at) }}</p>
                </div>
                <!-- Shown on hover with a mouse; always shown on touch, which has no hover. -->
                <button
                  v-if="canManage"
                  type="button"
                  @click="confirmingNoteId = note.id"
                  :aria-expanded="confirmingNoteId === note.id"
                  :disabled="deletingNoteId === note.id"
                  :aria-label="t('notes.delete_aria', { when: formatDate(note.created_at) })"
                  class="flex-shrink-0 p-1.5 rounded-md text-gray-500 hover:text-brand-red hover:bg-brand-red/10 transition-[opacity,color,background-color] pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100 pointer-fine:group-focus-within:opacity-100 focus-visible:opacity-100 disabled:opacity-40"
                >
                  <FaIcon :name="deletingNoteId === note.id ? 'spinner' : 'trash'" :spin="deletingNoteId === note.id" class="text-[10px]" />
                </button>
              </div>
              <div v-if="confirmingNoteId === note.id" role="alertdialog" :aria-labelledby="`note-del-${note.id}`" v-alert-focus class="mt-2 flex flex-wrap items-center gap-2" @keydown.esc.stop="confirmingNoteId = null">
                <p :id="`note-del-${note.id}`" class="text-[11px] font-ui text-gray-700 flex-1 min-w-[10rem]">{{ t('notes.delete_confirm') }}</p>
                <button type="button" @click="removeNote(note)" class="px-2.5 py-1 rounded-md bg-brand-red text-white text-[11px] font-ui font-semibold hover:bg-brand-red-light">{{ t('notes.delete') }}</button>
                <button type="button" data-autofocus @click="confirmingNoteId = null" class="px-2.5 py-1 rounded-md text-[11px] font-ui font-semibold text-gray-600 hover:bg-white">{{ t('notes.keep') }}</button>
              </div>
            </li>
          </ul>
        </div>
      </div>

      <!-- This person's calls and other enquiries (contacts history), by number. -->
      <div class="border-t border-gray-100 flex-shrink-0">
        <button type="button" @click="historyOpen = !historyOpen" :aria-expanded="historyOpen" :aria-controls="`lead-history-${submission.id}`"
          class="w-full flex items-center justify-between px-5 py-2.5 hover:bg-brand-surface transition-colors">
          <span class="flex items-center gap-2 text-xs font-ui font-semibold text-gray-700">
            <FaIcon name="clock-rotate-left" class="text-brand-navy/70 text-[11px]" />{{ t('history.heading') }}
          </span>
          <FaIcon :name="historyOpen ? 'chevron-up' : 'chevron-down'" class="text-[10px] text-gray-400" />
        </button>
        <div v-if="historyOpen" :id="`lead-history-${submission.id}`" class="px-5 pb-4 max-h-80 overflow-y-auto">
          <ContactHistory :submission-id="submission.id" />
        </div>
      </div>

      <!-- What the portal did and will do on its own for this lead. -->
      <LeadAutomation v-if="submission.automation" show="panel" class="flex-shrink-0" :submission="submission" :can-manage="canManage" @changed="$emit('noteAdded')" />

      <!-- Reply box — keyed by submission so a half-typed draft never carries
           over to a different client when the admin switches messages. -->
      <ReplyBox
        v-if="canManage"
        :key="submission.id"
        :submissionId="submission.id"
        @replied="$emit('replied', $event)"
      />
    </template>
  </div>
</template>

<script setup>
import { ref, computed, watch, nextTick, onBeforeUnmount, onMounted, onUnmounted } from 'vue'
import { useApi } from '../../composables/useApi.js'
import { consultationLabel } from '../../data/consultationTypes.js'
import { countryLabel } from '../../data/countries.js'
import { useT } from '../../i18n/translator.js'
import { MESSAGES } from '../../i18n/messages.js'
import { INBOX } from '../../i18n/inbox.js'
import { threadDate } from './messagesText.js'
import { campaignRows } from './campaignText.js'
import { formatPhone, telHref } from '../../utils/phone.js'
import ReplyBox from './ReplyBox.vue'
import ContactHistory from '../../modules/contacts/ContactHistory.vue'
import FaIcon from '../FaIcon.vue'
import { vAlertFocus } from '../../directives/alertFocus.js'
import { isComposing } from '../../utils/text.js'
import { LEAD_STATUSES, statusMeta } from '../../data/leadStatuses.js'
import { can } from '../../composables/useAuth.js'
import FollowUpReminders from '../../modules/reminders/FollowUpReminders.vue'
import ColorPickerButton from '../colors/ColorPickerButton.vue'
import { entryColor } from '../colors/entryColorStore.js'
import LeadAutomation from '../../modules/automation/LeadAutomation.vue'

const { t, lang } = useT(MESSAGES)
const { t: ti } = useT(INBOX)
const formatCountry = (code) => countryLabel(code, lang.value)

const props = defineProps({
  submission: { type: Object, default: null },
  showBack: { type: Boolean, default: false },
  // Set when the front desk opened this lead via the notes button in the list.
  startWithNotesOpen: { type: Boolean, default: false },
  // Texts are read into the portal (the inbox lists them as a channel): offer to text this person.
  texting: { type: Boolean, default: false },
})

const emit = defineEmits(['replied', 'back', 'archived', 'unread', 'setStatus', 'noteAdded', 'text'])

const { patch, post, del } = useApi()
// Read-only accounts (crm.view alone) see the lead but cannot change it.
const canManage = computed(() => can('crm.manage'))
// Texting from the portal is its own permission.
const canText = computed(() => can('sms.send'))
// Callback reminders on a lead: whoever works leads, or answers the phones.
const canRemind = computed(() => can('crm.view') && (can('crm.manage') || can('calls.exclude')))
// The lead's shared colour (components/colors/); the same people can change it.
const color = computed(() => (props.submission ? entryColor('lead', props.submission.id, props.submission.color) : null))

// The ad campaign whose link brought this lead (campaignText.js); [] for most.
const campaign = computed(() => campaignRows(props.submission))

// --- Pipeline status ---
const statusOpen = ref(false)
function pickStatus(status) {
  statusOpen.value = false
  if (!props.submission || props.submission.status === status) return
  emit('setStatus', { id: props.submission.id, status })
}
function closeStatusMenu(event) {
  if (event.type === 'keydown' && event.key !== 'Escape') return
  statusOpen.value = false
}
onMounted(() => {
  document.addEventListener('click', closeStatusMenu)
  document.addEventListener('keydown', closeStatusMenu)
})
onUnmounted(() => {
  document.removeEventListener('click', closeStatusMenu)
  document.removeEventListener('keydown', closeStatusMenu)
})

// --- Internal notes ---
const notesOpen = ref(props.startWithNotesOpen)
// Closed by default: the conversation comes first.
const historyOpen = ref(false)
const noteDraft = ref('')
const savingNote = ref(false)
// Read from the loaded submission so the background poll keeps the log current.
const notes = computed(() => props.submission?.notes || [])

watch(() => props.submission?.id, () => {
  // A different lead is on screen — never carry a half-typed note across.
  noteDraft.value = ''
  savingNote.value = false
  confirmingNoteId.value = null
  statusOpen.value = false
  notesOpen.value = props.startWithNotesOpen
})
watch(() => props.startWithNotesOpen, (open) => { if (open) notesOpen.value = true })

const deletingNoteId = ref(null)

// A note is a deliberate record, so deleting one asks first, inline (focus
// moves to the question and back to the trash button: vAlertFocus).
const confirmingNoteId = ref(null)

async function removeNote(note) {
  if (deletingNoteId.value || !props.submission) return
  confirmingNoteId.value = null
  deletingNoteId.value = note.id
  try {
    await del(`/api/submissions/${props.submission.id}/notes/${note.id}`)
    emit('noteAdded') // reuse the refresh path so the log and count update
  } catch {
    showActionError(t('err.delete_note'))
  } finally {
    deletingNoteId.value = null
  }
}

async function addNote() {
  const body = noteDraft.value.trim()
  if (!body || savingNote.value || !props.submission) return
  savingNote.value = true
  try {
    await post(`/api/submissions/${props.submission.id}/notes`, { body })
    noteDraft.value = ''
    emit('noteAdded')
  } catch {
    showActionError(t('err.save_note'))
  } finally {
    savingNote.value = false
  }
}
const archiving = ref(false)
const markingUnread = ref(false)
const actionError = ref('')
const archiveBtn = ref(null)

let errorTimer = null
function showActionError(msg) {
  actionError.value = msg
  if (errorTimer) clearTimeout(errorTimer)
  errorTimer = setTimeout(() => { actionError.value = '' }, 5000)
}
onBeforeUnmount(() => { if (errorTimer) clearTimeout(errorTimer) })

// Re-flag a message the admin already opened (opening auto-marks it read) so it
// resurfaces as unread for whoever reads the inbox next.
async function markUnread() {
  if (!props.submission || markingUnread.value) return
  markingUnread.value = true
  actionError.value = ''
  try {
    await patch(`/api/submissions/${props.submission.id}/read`, { read: false })
    emit('unread', props.submission.id)
    // The button removes itself once the message is unread — move focus to a
    // stable control so keyboard/AT users don't get dropped to <body>.
    nextTick(() => archiveBtn.value?.focus())
  } catch {
    showActionError(t('err.mark_unread'))
  } finally {
    markingUnread.value = false
  }
}

// Interleave the original message, any follow-up chat messages, and admin replies, all sorted by timestamp.
const threadItems = computed(() => {
  if (!props.submission) return []
  const items = [
    {
      type: 'user',
      id: `initial-${props.submission.id}`,
      body: props.submission.message || t('detail.no_message'),
      timestamp: props.submission.created_at,
    },
    ...(props.submission.chat_messages || []).map(m => ({
      type: 'user',
      id: `chat-${m.id}`,
      body: m.body,
      timestamp: m.sent_at,
    })),
    ...(props.submission.replies || []).map(r => ({
      type: 'reply',
      id: `reply-${r.id}`,
      body: r.body,
      by: r.sent_by_name,
      timestamp: r.sent_at,
    })),
  ]
  return items.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp))
})

async function toggleArchive() {
  if (!props.submission || archiving.value) return
  const wasArchived = props.submission.is_archived
  archiving.value = true
  actionError.value = ''
  try {
    // Send the explicit target state so concurrent/stale tabs converge on the
    // same result instead of flip-flopping through the server's NOT-toggle.
    await patch(`/api/submissions/${props.submission.id}/archive`, { archived: !wasArchived })
    emit('archived')
  } catch {
    showActionError(wasArchived ? t('err.move_inbox') : t('err.archive'))
  } finally {
    archiving.value = false
  }
}

const formatDate = (value) => threadDate(value, new Date(), lang.value)
</script>
