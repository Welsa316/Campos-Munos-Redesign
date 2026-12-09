<template>
  <!-- The one inbox: website messages, WhatsApp chats and texts in a single
       list, newest first. Every row wears its channel (icon, colour, name for
       screen readers); the chips filter to one channel and count who is
       waiting there. Opening a row shows that channel's own conversation
       beside the list. -->
  <div class="h-full flex flex-col bg-white lg:border-r border-gray-200">
    <div class="px-4 pt-3 pb-2.5 border-b border-gray-100 space-y-2">
      <div class="flex items-center gap-2">
        <label class="relative flex-1 min-w-0">
          <span class="sr-only">{{ t('search.label') }}</span>
          <FaIcon name="magnifying-glass" class="absolute left-3 top-1/2 -translate-y-1/2 text-xs text-gray-400 pointer-events-none" />
          <input ref="searchField" v-model="query" type="text" inputmode="search" enterkeyhint="search" autocomplete="off" spellcheck="false" maxlength="80"
            :placeholder="t('search.placeholder')" class="form-input ib-search" @keydown.esc="query = ''" />
          <button v-if="query" type="button" @click="query = ''" :aria-label="t('search.clear')"
            class="ib-tap absolute right-1.5 top-1/2 -translate-y-1/2 w-7 h-7 rounded-full text-gray-500 hover:text-gray-900 hover:bg-gray-100 flex items-center justify-center transition-colors">
            <FaIcon name="xmark" class="text-xs" />
          </button>
        </label>
        <button type="button" @click="refresh()" :disabled="loading" :aria-label="t('refresh')"
          class="flex-shrink-0 p-2.5 rounded-lg text-gray-500 hover:text-brand-navy hover:bg-brand-surface transition-colors disabled:opacity-50">
          <FaIcon name="arrows-rotate" :spin="loading" class="text-xs" />
        </button>
      </div>

      <!-- Which channel. Shown only to someone with more than one. -->
      <!-- Equal tiles, so the row is the same width in either language and
           however many are waiting: the channel's mark, how many are
           waiting on it, its name underneath. -->
      <div v-if="channels.length > 1" class="ib-chips" role="group" :aria-label="t('channels.label')">
        <button v-for="c in ['all', ...channels]" :key="c" type="button" @click="setChannel(c)" :aria-pressed="channel === c"
          :class="channel === c ? 'ib-chip-on' : ''" class="ib-chip" :data-tone="c === 'all' ? undefined : CHANNEL[c].tone">
          <span class="ib-chip-top">
            <FaIcon :name="c === 'all' ? 'layer-group' : CHANNEL[c].icon" class="ib-chip-icon" />
            <span v-if="waitingFor(c)" class="ib-chip-count tabular-nums">{{ waitingFor(c) }}<span class="sr-only"> {{ t('channel.waiting', { count: waitingFor(c) }).replace(/^\d+\s*/, '') }}</span></span>
          </span>
          <span class="ib-chip-name">{{ t(`channel.${c}`) }}</span>
        </button>
      </div>

      <!-- Which conversations. A search looks in all of them, so it takes their place. -->
      <div v-if="!searching" class="flex bg-brand-surface rounded-lg p-0.5" role="group" :aria-label="t('views.label')">
        <button v-for="v in VIEWS" :key="v" type="button" @click="setView(v)" :aria-pressed="view === v"
          :class="view === v ? 'bg-white shadow-sm text-gray-900' : 'text-gray-600 hover:text-gray-900'"
          class="flex-1 text-xs font-ui font-medium px-2 py-1.5 rounded-md transition-colors whitespace-nowrap">{{ t(`view.${v}`) }}</button>
      </div>

      <!-- What only one channel has: a WhatsApp label, a website message's status. -->
      <select v-if="channel === 'whatsapp' && labels.length" v-model="label" :aria-label="t('filter.label')" class="ib-select">
        <option :value="null">{{ t('filter.label.all') }}</option>
        <option v-for="l in labels" :key="l.id" :value="l.id">{{ l.name }}</option>
      </select>
      <select v-if="channel === 'web' && !searching" v-model="leadStatus" :aria-label="t('filter.status')" class="ib-select">
        <option :value="null">{{ t('filter.status.all') }}</option>
        <option v-for="s in LEAD_STATUSES" :key="s.key" :value="s.key">{{ tm(`status.${s.key}`) }}</option>
      </select>
    </div>

    <!-- How many: said once the server has (a list shown early from what was
         on screen is only its top, see reset below). -->
    <p v-if="rows.length && settled" :role="searching ? 'status' : undefined" class="px-5 pt-3 pb-1 text-[11px] font-ui text-gray-500 tabular-nums">
      {{ searching ? t('search.count', { count: rows.length }) : t(next ? 'count.more' : 'count', { count: rows.length }) }}
    </p>
    <div v-if="!rows.length" class="flex-1 flex items-center justify-center p-8 text-center" :role="error ? 'alert' : 'status'">
      <p v-if="loading" class="text-sm text-gray-500 font-ui"><FaIcon name="spinner" spin class="mr-2" />{{ searching ? t('search.searching') : t('loading') }}</p>
      <div v-else-if="error">
        <p class="text-sm text-gray-600 font-ui mb-3">{{ t('load_error') }}</p>
        <button type="button" @click="refresh()" class="text-brand-navy text-sm font-ui font-semibold underline">{{ t('try_again') }}</button>
      </div>
      <p v-else class="text-sm text-gray-500 font-ui">
        {{ searching ? t('search.none', { q: query.trim() }) : (label || leadStatus) ? t('empty.filtered') : t(`empty.${view}`) }}
      </p>
    </div>

    <!-- relative: the screen-reader-only text in each row is absolutely
         placed, and without a positioned box here it would sit in the page
         instead of this scrolling list and make the whole page scroll. -->
    <ul v-else ref="listEl" class="relative flex-1 overflow-y-auto divide-y divide-gray-100">
      <li v-for="r in rows" :key="r.key" :data-entry-color="colorOf(r) || undefined">
        <button type="button" @click="$emit('select', rowTarget(r))" :aria-current="isSelected(r) ? 'true' : undefined"
          :class="isSelected(r) ? 'bg-brand-navy/[0.06]' : 'hover:bg-brand-surface/70'" class="w-full text-left pl-4 pr-5 py-3.5 transition-colors">
          <div class="flex items-start gap-3">
            <!-- The channel, and on it a dot when someone is waiting. -->
            <span class="ib-badge" :data-tone="CHANNEL[r.channel].tone" :title="t(`channel.${r.channel}.long`)">
              <FaIcon :name="CHANNEL[r.channel].icon" />
              <span v-if="r.waiting" class="ib-dot" aria-hidden="true"></span>
            </span>
            <div class="flex-1 min-w-0">
              <div class="flex items-baseline gap-2">
                <p :class="r.waiting ? 'font-semibold' : 'font-medium'" class="text-sm font-ui text-gray-900 truncate flex-1">
                  <span class="sr-only">{{ t(`channel.${r.channel}.long`) }}. </span>{{ r.name || r.phoneShown || t('row.no_name') }}
                </p>
                <span class="text-[11px] font-ui text-gray-600 whitespace-nowrap tabular-nums">{{ relTime(r.at) }}</span>
              </div>
              <!-- A search shows the words that matched; otherwise the latest message. -->
              <p v-if="searching && r.match" class="text-xs font-ui text-gray-600 truncate mt-0.5">
                <template v-for="(part, i) in markMatches(r.match, query)" :key="i"><mark v-if="part.hit" class="ib-mark">{{ part.text }}</mark><template v-else>{{ part.text }}</template></template>
              </p>
              <p v-else class="text-xs font-ui text-gray-600 truncate mt-0.5">
                <span v-if="r.lastDirection === 'out'">{{ t('row.you') }}</span>
                <template v-if="KIND_ICON[r.previewType]"><FaIcon :name="KIND_ICON[r.previewType]" class="mr-1 text-[10px]" />{{ t(`kind.${r.previewType}`) }}</template>
                <template v-else>{{ r.preview || '—' }}</template>
              </p>
              <p class="flex flex-wrap items-center gap-x-2 gap-y-1 mt-1.5 text-[11px] font-ui text-gray-600">
                <span v-if="r.waiting" class="sr-only">{{ t('row.waiting') }}</span>
                <!-- A website message: where it is in the pipeline, and what it is about. -->
                <template v-if="r.lead">
                  <span :class="statusMeta(r.lead.status).pill" class="inline-flex items-center px-2 py-0.5 rounded-full ring-1 font-medium">{{ tm(`status.${r.lead.status}`) }}</span>
                  <span v-if="r.lead.consultationType" class="truncate max-w-[9rem]">{{ consultationLabel(r.lead.consultationType, lang === 'es' ? 'es' : 'en') }}</span>
                  <span v-if="r.lead.noteCount" class="inline-flex items-center gap-1 whitespace-nowrap"><FaIcon name="note-sticky" class="text-[9px]" />{{ r.lead.noteCount }}<span class="sr-only"> {{ t('row.notes', { count: r.lead.noteCount }).replace(/^\d+\s*/, '') }}</span></span>
                </template>
                <!-- A chat: who has it. -->
                <template v-else>
                  <span v-if="r.assignee" class="inline-flex items-center gap-1 text-brand-navy"><FaIcon name="user" class="text-[9px]" />{{ r.assignee.name }}</span>
                  <span v-else>{{ t('row.unassigned') }}</span>
                  <span v-if="r.name" class="whitespace-nowrap">{{ r.phoneShown }}</span>
                </template>
                <span v-if="r.closed && (searching || view !== 'closed')" class="whitespace-nowrap">· {{ t(r.channel === 'web' ? 'row.archived' : 'row.closed') }}</span>
                <!-- The same number on another channel. -->
                <span v-if="r.also.length" class="inline-flex items-center gap-1" :title="alsoText(r)">
                  <span class="sr-only">{{ alsoText(r) }}</span>
                  <span v-for="a in r.also" :key="a.channel" class="ib-also" :data-tone="CHANNEL[a.channel].tone" aria-hidden="true"><FaIcon :name="CHANNEL[a.channel].icon" /></span>
                </span>
              </p>
              <p v-if="r.labels.length" class="flex flex-wrap items-center gap-1 mt-1.5">
                <LabelChip v-for="l in r.labels.slice(0, 3)" :key="l.id" :name="l.name" :color="l.color" />
                <span v-if="r.labels.length > 3" class="text-[11px] font-ui text-gray-600 tabular-nums">+{{ r.labels.length - 3 }}</span>
              </p>
            </div>
          </div>
        </button>
      </li>
      <li v-if="next" class="p-3 text-center">
        <button type="button" @click="loadOlder" :disabled="loadingOlder" class="text-xs font-ui font-semibold text-brand-navy hover:underline disabled:opacity-50">
          {{ loadingOlder ? t('loading_older') : t('load_older') }}
        </button>
      </li>
    </ul>

    <!-- Numbers kept out of the portal (a coworker, a personal chat): WhatsApp and texts alike. -->
    <button v-if="can('whatsapp.delete')" type="button" @click="$emit('hidden')"
      class="flex-shrink-0 border-t border-gray-100 px-5 py-2.5 text-left text-xs font-ui font-medium text-gray-600 hover:text-brand-navy hover:bg-brand-surface transition-colors">
      <FaIcon name="eye-slash" class="mr-1.5 text-[11px]" />{{ t('hidden.link') }}
    </button>
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted, onUnmounted, onActivated, onDeactivated } from 'vue'
import { useAuth } from '../../composables/useAuth.js'
import { useApi, latestOnly } from '../../composables/useApi.js'
import { useVisiblePoll } from '../../composables/useVisiblePoll.js'
import FaIcon from '../../components/FaIcon.vue'
import LabelChip from '../whatsapp/LabelChip.vue'
import { formatPhone } from '../../utils/phone.js'
import { toDate } from '../../utils/text.js'
import { markMatches, KIND_ICON } from '../../utils/whatsappFiles.js'
import { LEAD_STATUSES, statusMeta } from '../../data/leadStatuses.js'
import { consultationLabel } from '../../data/consultationTypes.js'
import { entryColor, settleEntryColors } from '../../components/colors/entryColorStore.js'
import { ensureEntryColorStyles } from '../../data/entryColors.js'
import { useT } from '../../i18n/translator.js'
import { INBOX } from '../../i18n/inbox.js'
import { MESSAGES } from '../../i18n/messages.js'
import { CHANNEL, rowTarget, sameTarget, mergePages } from './channels.js'
import { createListCache } from './listCache.js'

const props = defineProps({
  // The conversation open beside the list: { channel, id }, or null.
  selected: { type: Object, default: null },
})
// waiting: { web, whatsapp, sms } counts, each time they are read.
const emit = defineEmits(['select', 'hidden', 'waiting'])

const { can } = useAuth()
const { get, post } = useApi()
const { t, lang } = useT(INBOX)
const { t: tm } = useT(MESSAGES)
ensureEntryColorStyles()

const VIEWS = ['open', 'unread', 'mine', 'closed']
const channels = ref([])
const channel = ref('all')
const view = ref('open')
const query = ref('')
const label = ref(null)
const leadStatus = ref(null)
const labels = ref([])
const rows = ref([])
const older = ref([])
const next = ref(null)
const counts = ref({})
const loading = ref(true)
const loadingOlder = ref(false)
const error = ref(false)
const listEl = ref(null)
const searchField = ref(null)
// Two letters before anything is searched: one matches nearly everything.
const searching = computed(() => query.value.trim().length >= 2)
const latest = latestOnly()
// The lists read so far, so that going back to one shows it at once
// (listCache.js). shownFor: the filters the rows on screen belong to.
// settled: those rows are the list as the server gave it, or all of it;
// false while they are only its top, shown early.
const cache = createListCache()
let shownFor = null
const settled = ref(true)
const filters = () => ({ channel: channel.value, view: view.value, label: label.value, leadStatus: leadStatus.value, q: searching.value ? query.value.trim() : '' })

const isSelected = (r) => sameTarget(props.selected, r)
const waitingFor = (c) => (c === 'all' ? Object.values(counts.value).reduce((n, v) => n + (Number(v) || 0), 0) : Number(counts.value[c]) || 0)
const colorOf = (r) => (r.lead ? entryColor('lead', r.id, r.lead.color) : null)
const alsoText = (r) => t('row.also', { channels: r.also.map((a) => t(`channel.${a.channel}`)).join(', ') })
// Meta's and RingCentral's numbers are digits with a country code: US ones read as (504) 555-0142.
const shown = (phone) => {
  const d = String(phone ?? '').replace(/\D/g, '')
  if (!d) return ''
  return /^1?\d{10}$/.test(d) ? formatPhone(d) : (String(phone).includes('@') ? phone : `+${d}`)
}
const dress = (list) => list.map((r) => ({ ...r, phoneShown: shown(r.phone) }))

// What the filters ask for, the same for a page, a poll and "Load older".
function ask(cursor = null, f = filters()) {
  const only = f.channel === 'all' ? undefined : f.channel
  if (f.q) {
    return post('/api/inbox/search', { q: f.q, channel: only, label: f.label ?? undefined, ...(cursor || {}) })
  }
  const p = new URLSearchParams({ view: f.view })
  if (only) p.set('channel', only)
  if (f.label && only === 'whatsapp') p.set('label', String(f.label))
  if (f.leadStatus && only === 'web') p.set('status', f.leadStatus)
  if (cursor) { p.set('before', cursor.before); p.set('key', cursor.key) }
  return get(`/api/inbox?${p}`)
}

// Once the list of every channel is up, each channel's own list is read
// quietly behind it and kept, so the first switch to WhatsApp, Text or
// Website has no wait either. Once per view; a read that failed is tried
// again at the next poll.
const warming = new Set()
function warm(f) {
  if (f.channel !== 'all' || f.q || f.label || f.leadStatus || channels.value.length < 2) return
  for (const c of channels.value) {
    const one = { ...f, channel: c }
    const key = `${c} ${f.view}`
    if (cache.has(one) || warming.has(key)) continue
    warming.add(key)
    ask(null, one)
      // She may have opened it herself meanwhile: hers is the newer reading.
      .then((r) => { if (!cache.has(one)) cache.put(one, { rows: dress(r.rows), next: r.next }) })
      .catch(() => {})
      .finally(() => warming.delete(key))
  }
}

async function load({ silent = false } = {}) {
  if (!silent) { loading.value = true; error.value = false }
  const started = Date.now()
  const asked = filters()
  // A load that a newer one has overtaken leaves "loading" to the newer one.
  let current = false
  try {
    const r = await latest(() => ask(null, asked))
    // A slow answer for filters she has since changed is dropped.
    if (!r.current) return
    current = true
    settleEntryColors('lead', started)
    channels.value = r.value.channels
    const fresh = dress(r.value.rows)
    cache.put(asked, { rows: fresh, next: r.value.next })
    rows.value = mergePages(fresh, older.value)
    // Older pages were loaded: the end of the list is theirs to say.
    if (!older.value.length) next.value = r.value.next
    shownFor = asked
    settled.value = true
    error.value = false
    warm(asked)
  } catch {
    // Only the newest load's failure arrives here.
    current = true
    // A quiet re-read that failed says nothing, unless someone is watching a spinner for it.
    if (!silent || loading.value) error.value = true
  } finally {
    if (current) loading.value = false
  }
}

async function loadOlder() {
  if (!next.value || loadingOlder.value) return
  loadingOlder.value = true
  try {
    const r = await ask(next.value)
    const have = new Set(rows.value.map((x) => x.key))
    const add = dress(r.rows).filter((x) => !have.has(x.key))
    older.value = [...older.value, ...add]
    rows.value = [...rows.value, ...add]
    next.value = r.next
  } catch {
    error.value = true
  } finally {
    loadingOlder.value = false
  }
}

function loadCounts() {
  get('/api/inbox/waiting').then((c) => { counts.value = c; emit('waiting', c) }).catch(() => {})
}
function loadLabels() {
  if (!can('whatsapp.view')) return
  get('/api/whatsapp/labels').then((l) => {
    labels.value = l
    if (label.value && !l.some((x) => x.id === label.value)) label.value = null
  }).catch(() => {})
}

// A different list, not a newer copy of this one: start from its top.
// The server takes a moment to answer, and until it did the old list used
// to stay on screen under the new filter. Now the new list is shown at
// once from what is on hand: the page as it was last read, else the rows on
// screen that belong in it (the true top of it, see listCache.js), else a
// spinner rather than the wrong conversations. The server is asked either
// way, and its answer is what stays.
function reset() {
  const to = filters()
  const now = cache.instant(to, shownFor && { filter: shownFor, rows: rows.value, next: next.value, whole: settled.value && !next.value })
  older.value = []
  rows.value = now ? now.rows : []
  next.value = now ? now.next : null
  settled.value = now ? now.exact || now.whole : true
  shownFor = now ? to : null
  listEl.value?.scrollTo({ top: 0 })
  load()
}
function setChannel(c) {
  channel.value = c
  // A filter belongs to its channel.
  if (c !== 'whatsapp') label.value = null
  if (c !== 'web') leadStatus.value = null
  reset()
}
function setView(v) { view.value = v; reset() }
watch([label, leadStatus], reset)

// Typing searches after a short pause.
let searchTimer = null
watch(() => query.value.trim(), (now, before) => {
  clearTimeout(searchTimer)
  if (now.length < 2 && before.length < 2) return
  searchTimer = setTimeout(reset, now.length < 2 ? 0 : 250)
})

/** Read the list again now (something changed in the open conversation). */
function refresh({ silent = false } = {}) {
  loadCounts()
  loadLabels()
  return load({ silent })
}

// --- times ---------------------------------------------------------------------
const localeOf = () => (lang.value === 'es' ? 'es-US' : 'en-US')
function relTime(value) {
  const d = toDate(value)
  if (!d) return ''
  const now = new Date()
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString(localeOf(), { hour: 'numeric', minute: '2-digit' })
  const y = new Date(now); y.setDate(y.getDate() - 1)
  if (d.toDateString() === y.toDateString()) return t('yesterday')
  return d.toLocaleDateString(localeOf(), d.getFullYear() === now.getFullYear() ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' })
}

// --- live: the same polling as each channel had on its own page ----------------------
const poll = useVisiblePoll(() => refresh({ silent: true }), 15000)
onMounted(() => { refresh(); poll.start() })
// Kept alive with the page (App.vue): refreshed on return, quiet while away.
let activations = 0
onActivated(() => { if (activations++ === 0) return; poll.start(); poll.tick() })
onDeactivated(() => poll.stop())
onUnmounted(() => { poll.stop(); clearTimeout(searchTimer) })

defineExpose({ refresh, focusTop: () => searchField.value?.focus() })
</script>

<style scoped>
.ib-search { padding: 0.5rem 2.25rem 0.5rem 2rem; font-size: 0.875rem; }
.ib-select {
  width: 100%; padding: 0.5rem 0.625rem; border-radius: 0.75rem;
  background: var(--input-bg); border: 1px solid var(--input-border); color: var(--text-primary);
  font-family: var(--font-ui); font-size: 0.75rem;
}
.ib-select:focus { outline: none; border-color: var(--primary-ring); box-shadow: 0 0 0 2px var(--focus-ring); }
/* A phone zooms the page when a field's text is under 16px. */
@media (pointer: coarse) {
  .ib-search, .ib-select { font-size: 1rem; }
  .ib-tap { width: 2.25rem; height: 2.25rem; }
}

/* A channel's colour family: a soft ground and a strong mark, from the
   portal's entry colours (data/entryColors.js), which have a light and a
   dark form. Three that are far apart, so a glance tells them: blue for
   the website, green for WhatsApp, purple for texts. Set once here, used
   by the chips, the row badge and the "also on" marks. */
[data-tone="web"] { --tone-soft: var(--ec-blue-tint); --tone: var(--ec-blue-edge); }
[data-tone="whatsapp"] { --tone-soft: var(--ec-green-tint); --tone: var(--ec-green-edge); }
[data-tone="sms"] { --tone-soft: var(--ec-purple-tint); --tone: var(--ec-purple-edge); }

.ib-chips { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: 0.375rem; }
.ib-chip {
  display: flex; flex-direction: column; align-items: center; gap: 0.1875rem; min-width: 0; padding: 0.4375rem 0.25rem 0.375rem;
  border-radius: 0.75rem; border: 1px solid var(--border); background: var(--surface); color: var(--text-secondary);
  font-family: var(--font-ui); font-size: 0.6875rem; font-weight: 600;
  transition: border-color 0.15s ease, background-color 0.15s ease, color 0.15s ease;
}
.ib-chip:hover { border-color: var(--border-strong); color: var(--text-primary); }
.ib-chip-top { display: inline-flex; align-items: center; gap: 0.3125rem; height: 1.125rem; }
.ib-chip-icon { font-size: 0.875rem; color: var(--tone, var(--text-muted)); }
.ib-chip-name { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* Chosen: the filled look, and aria-pressed says so too. */
.ib-chip-on, .ib-chip-on:hover { background: var(--inverse-bg); border-color: var(--inverse-bg); color: var(--text-on-primary); }
.ib-chip-on .ib-chip-icon { color: inherit; }
.ib-chip-count {
  min-width: 1.0625rem; padding: 0 0.25rem; border-radius: 9999px; text-align: center;
  background: var(--danger-solid); color: #fff; font-size: 0.625rem; font-weight: 700; line-height: 1.0625rem;
}

.ib-badge {
  position: relative; flex-shrink: 0; width: 2rem; height: 2rem; border-radius: 9999px; margin-top: 0.0625rem;
  display: inline-flex; align-items: center; justify-content: center;
  background: var(--tone-soft); color: var(--tone); font-size: 0.875rem;
}
.ib-dot {
  position: absolute; top: -0.125rem; right: -0.125rem; width: 0.625rem; height: 0.625rem; border-radius: 9999px;
  background: var(--danger-solid); box-shadow: 0 0 0 2px var(--surface);
}
.ib-also {
  width: 1.125rem; height: 1.125rem; border-radius: 9999px; display: inline-flex; align-items: center; justify-content: center;
  background: var(--tone-soft); color: var(--tone); font-size: 0.5625rem;
}
/* Where a search matched: weight and the theme's own highlight. */
.ib-mark { background-color: var(--warning-soft); color: var(--text-primary); font-weight: 600; border-radius: 0.125rem; padding: 0 0.0625rem; }
</style>
