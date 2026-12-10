<template>
  <!-- A photo, voice note, video or document in a message. The file is
       fetched with the session when the message scrolls into view (photos,
       audio) or when asked for (video, a download). Boxes keep a fixed size
       while loading, so the thread does not jump as photos arrive. -->
  <div ref="root" class="wa-media">
    <!-- Not in the portal (yet). -->
    <p v-if="media.status !== 'stored'" class="flex items-start gap-2 wa-sub font-ui text-gray-700">
      <FaIcon :name="media.status === 'pending' ? 'clock' : 'circle-exclamation'" class="mt-0.5 text-[11px] text-gray-500" />
      <span>{{ notHere }}</span>
    </p>

    <template v-else-if="isPicture">
      <button v-if="url" type="button" class="wa-thumb block rounded-xl overflow-hidden" :aria-label="t('media.open_photo')" @click="openViewer">
        <img :src="url" :alt="media.kind === 'sticker' ? t('kind.sticker') : t('kind.image')" class="w-full h-full" :class="media.kind === 'sticker' ? 'object-contain' : 'object-cover'" draggable="false" />
      </button>
      <div v-else class="wa-thumb rounded-xl bg-gray-100 flex items-center justify-center" :role="failed ? undefined : 'status'">
        <button v-if="failed" type="button" class="text-xs font-ui font-semibold text-brand-navy underline px-3 py-2" @click="load">{{ t('media.retry') }}</button>
        <template v-else><FaIcon name="spinner" spin class="text-gray-500" /><span class="sr-only">{{ t('media.loading') }}</span></template>
      </div>
    </template>

    <template v-else-if="media.kind === 'audio'">
      <p class="flex items-center gap-1.5 wa-meta font-ui font-semibold text-gray-700 mb-1.5">
        <FaIcon name="microphone" class="text-[10px]" />{{ media.voice ? t('kind.voice') : t('kind.audio') }}
      </p>
      <!-- A browser that cannot play this format still offers the file. -->
      <audio v-if="url && !unplayable" :src="url" controls preload="metadata" class="wa-audio" @error="unplayable = true"></audio>
      <div v-else-if="!url && !failed" class="wa-audio rounded-full bg-gray-100 flex items-center justify-center" role="status">
        <FaIcon name="spinner" spin class="text-gray-500 text-xs" /><span class="sr-only">{{ t('media.loading') }}</span>
      </div>
      <p v-if="unplayable" class="wa-sub font-ui text-gray-700 mb-1.5">{{ t('media.cannot_play') }}</p>
      <button v-if="failed || unplayable" type="button" class="text-xs font-ui font-semibold text-brand-navy underline" @click="failed ? load() : download()">
        {{ failed ? t('media.retry') : t('media.download') }}
      </button>
    </template>

    <template v-else-if="media.kind === 'video'">
      <video v-if="url && showVideo" :src="url" controls autoplay playsinline class="rounded-xl max-h-80 max-w-full bg-black"></video>
      <button v-else type="button" :disabled="loading" class="wa-file" @click="playVideo">
        <span class="wa-file-icon"><FaIcon :name="loading ? 'spinner' : 'play'" :spin="loading" /></span>
        <span class="min-w-0 text-left">
          <span class="block wa-sub font-semibold text-gray-900">{{ t('media.play_video') }}</span>
          <span class="block wa-meta text-gray-600 tabular-nums">{{ sizeText }}</span>
        </span>
      </button>
      <p v-if="failed" role="alert" class="mt-1 wa-meta font-ui text-brand-red">{{ t('media.load_failed') }}</p>
    </template>

    <template v-else>
      <button type="button" :disabled="loading" class="wa-file" @click="download">
        <span class="wa-file-icon"><FaIcon :name="loading ? 'spinner' : 'file-lines'" :spin="loading" /></span>
        <span class="min-w-0 text-left flex-1">
          <span class="block wa-sub font-semibold text-gray-900 break-words">{{ media.filename || t('kind.document') }}</span>
          <span class="block wa-meta text-gray-600 tabular-nums">{{ [typeText, sizeText].filter(Boolean).join(' · ') }}</span>
        </span>
        <FaIcon name="download" class="text-xs text-brand-navy flex-shrink-0" />
        <span class="sr-only">{{ t('media.download') }}</span>
      </button>
      <p v-if="failed" role="alert" class="mt-1 wa-meta font-ui text-brand-red">{{ t('media.load_failed') }}</p>
    </template>

    <!-- The photo at full size. -->
    <Teleport to="body">
      <div v-if="viewing" ref="viewer" class="fixed inset-0 z-(--z-dialog) flex flex-col bg-black/90" role="dialog" aria-modal="true" :aria-label="t('media.viewer')"
        @keydown.esc.stop="closeViewer" @keydown.tab="trapFocus" @click.self="closeViewer">
        <div class="flex justify-end gap-2 p-3 flex-shrink-0">
          <button type="button" class="wa-viewer-btn" @click="download"><FaIcon name="download" class="mr-1.5 text-xs" />{{ t('media.download') }}</button>
          <button ref="closeBtn" type="button" class="wa-viewer-btn" @click="closeViewer"><FaIcon name="xmark" class="mr-1.5 text-xs" />{{ t('dialog.close') }}</button>
        </div>
        <div class="flex-1 min-h-0 flex items-center justify-center px-3 pb-3" @click.self="closeViewer">
          <img :src="url" :alt="t('kind.image')" class="max-w-full max-h-full object-contain rounded-lg" />
        </div>
      </div>
    </Teleport>
  </div>
</template>

<script setup>
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import FaIcon from '../../components/FaIcon.vue'
import { useT } from '../../i18n/translator.js'
import { WHATSAPP } from '../../i18n/whatsapp.js'
import { mediaUrl, saveAs, fileNameFor, formatBytes } from './files.js'

const props = defineProps({
  // { id, kind, status, mime, filename, size, voice } as the API gives it.
  media: { type: Object, required: true },
  // 'whatsapp', or 'sms' for a picture that came with a text (RingCentral).
  source: { type: String, default: 'whatsapp' },
})
const { t, locale } = useT(WHATSAPP)

const root = ref(null)
const url = ref('')
const loading = ref(false)
const failed = ref(false)
const unplayable = ref(false)
const showVideo = ref(false)
const viewing = ref(false)
const viewer = ref(null)
const closeBtn = ref(null)
let opener = null
let observer = null

const isPicture = computed(() => props.media.kind === 'image' || props.media.kind === 'sticker')
// Photos and audio are fetched as they come into view; the rest on request.
const eager = computed(() => props.media.status === 'stored' && (isPicture.value || props.media.kind === 'audio'))
const sizeText = computed(() => (props.media.size == null ? '' : formatBytes(props.media.size, locale.value)))
const typeText = computed(() => (/\.([A-Za-z0-9]{1,5})$/.exec(props.media.filename || '')?.[1] || '').toUpperCase())
const kindWord = computed(() => t(`kind.${props.media.kind === 'audio' && props.media.voice ? 'voice' : props.media.kind}`))
const notHere = computed(() => {
  if (props.media.status === 'too_large') return t('media.too_large', { kind: kindWord.value, size: sizeText.value })
  const from = props.source === 'sms' ? '_text' : ''
  if (props.media.status === 'pending') return t(`media.pending${from}`, { kind: kindWord.value })
  return t(`media.gone${from}`, { kind: kindWord.value })
})

async function load() {
  if (url.value || loading.value || props.media.status !== 'stored') return url.value
  loading.value = true
  failed.value = false
  try {
    url.value = await mediaUrl(props.media.id, props.source)
  } catch {
    failed.value = true
  } finally {
    loading.value = false
  }
  return url.value
}

async function download() {
  const href = await load()
  if (href) saveAs(href, fileNameFor(props.media, props.source))
}

async function playVideo() {
  if (await load()) showVideo.value = true
}

function openViewer(e) {
  opener = e.currentTarget
  viewing.value = true
  nextTick(() => closeBtn.value?.focus())
}
function closeViewer() {
  viewing.value = false
  if (opener?.isConnected) opener.focus()
  opener = null
}
function trapFocus(e) {
  const f = viewer.value?.querySelectorAll('button') ?? []
  if (!f.length) return
  if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus() }
  else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus() }
}

function watchForView() {
  observer?.disconnect()
  observer = null
  if (!eager.value || url.value) return
  if (typeof IntersectionObserver === 'undefined' || !root.value) { load(); return }
  observer = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) { observer?.disconnect(); observer = null; load() }
  }, { rootMargin: '400px 0px' })
  observer.observe(root.value)
}

onMounted(watchForView)
// 'pending' becomes 'stored' while the thread is open: start then.
watch(() => [props.media.id, props.media.status], watchForView)
onBeforeUnmount(() => observer?.disconnect())
</script>

<style scoped>
/* Positioned, so the screen-reader-only text inside (which is absolutely
   placed) stays in the thread's scroll box. Without it that text sits at
   its place in the whole page and makes the page itself scroll. */
.wa-media { position: relative; }
/* A photo's box: the same size loading and loaded. */
.wa-thumb { width: min(16rem, 62vw); height: min(12rem, 46vw); }
.wa-audio { width: min(17rem, 64vw); height: 2.5rem; display: flex; }
.wa-file {
  display: flex; align-items: center; gap: 0.75rem; width: min(18rem, 66vw); text-align: left;
  padding: 0.5rem 0.75rem 0.5rem 0.5rem; border-radius: 0.75rem;
  background-color: var(--surface); border: 1px solid var(--border);
  font-family: var(--font-ui); transition: border-color 0.15s ease;
}
.wa-file:hover:not(:disabled) { border-color: var(--border-strong); }
.wa-file:disabled { opacity: 0.7; }
.wa-file-icon {
  width: 2.25rem; height: 2.25rem; flex-shrink: 0; border-radius: 0.5rem;
  display: flex; align-items: center; justify-content: center;
  background-color: var(--app-bg); color: var(--text-secondary); font-size: 0.875rem;
}
/* On the photo viewer's dark ground, whatever the theme. */
.wa-viewer-btn {
  display: inline-flex; align-items: center; padding: 0.5rem 0.875rem; border-radius: 9999px;
  background-color: rgba(255, 255, 255, 0.14); color: #fff;
  font-family: var(--font-ui); font-size: 13px; font-weight: 600;
}
.wa-viewer-btn:hover { background-color: rgba(255, 255, 255, 0.24); }
.wa-viewer-btn:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
/* Sizes follow the person's chat text size, as in WhatsAppView. */
.wa-sub { font-size: calc(0.75rem * var(--wa-s, 1)); }
.wa-meta { font-size: calc(11px * var(--wa-s, 1)); }
</style>
