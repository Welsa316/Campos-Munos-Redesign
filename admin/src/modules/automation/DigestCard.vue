<template>
  <!-- The weekly digest to Juan (GET /api/digest, server/digest/): is it on,
       who it goes to, when the next is due, what happened to the last one.
       Preview and a test to yourself work while it is off, so the figures
       can be read against the portal before he ever receives one. Switching
       it ON is a variable on the API service, never a button here. -->
  <section class="bg-white rounded-xl ring-1 ring-gray-200" aria-labelledby="dg-h">
    <header class="px-5 py-4 border-b border-gray-100">
      <h2 id="dg-h" class="text-sm font-ui font-semibold text-gray-900">{{ t('dg.title') }}</h2>
      <p class="text-xs text-gray-600 mt-1 leading-relaxed">{{ t('dg.about') }}</p>
    </header>

    <LoadError v-if="error && !status" :message="error" class="m-5" @retry="load" />
    <p v-else-if="!status" class="px-5 py-4 text-[13px] text-gray-500" aria-busy="true"><FaIcon name="spinner" spin class="mr-2" />{{ t('loading') }}</p>

    <template v-else>
      <dl class="divide-y divide-gray-100">
        <div class="row">
          <dt>{{ t('dg.state') }}</dt>
          <dd>
            <span :class="CHIP[text.chip.tone]" class="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold">{{ text.chip.label }}</span>
            <p v-if="text.why" class="text-xs text-gray-700 font-medium leading-relaxed mt-1.5">{{ text.why }}</p>
          </dd>
        </div>
        <div class="row">
          <dt>{{ t('dg.to') }}</dt>
          <dd><span v-for="a in text.to" :key="a" class="block break-all">{{ a }}</span></dd>
        </div>
        <div class="row">
          <dt>{{ t('dg.next') }}</dt>
          <dd>{{ text.next }}</dd>
        </div>
        <div class="row">
          <dt>{{ t('dg.last') }}</dt>
          <dd>
            <p v-for="(l, i) in text.last" :key="i" :class="[l.tone === 'warn' ? 'text-amber-900' : '', i ? 'mt-1' : '']">
              <span v-if="l.who" class="font-semibold break-all">{{ l.who }}: </span>{{ l.text }}
            </p>
          </dd>
        </div>
      </dl>

      <div class="px-5 py-4 border-t border-gray-100">
        <div class="flex flex-wrap gap-2">
          <button type="button" class="btn-quiet" :aria-expanded="open" aria-controls="dg-preview" :disabled="busy === 'preview'" @click="togglePreview">
            <FaIcon :name="busy === 'preview' ? 'spinner' : open ? 'chevron-up' : 'chevron-down'" :spin="busy === 'preview'" class="text-[10px]" />{{ t(open ? 'dg.hide_preview' : 'dg.preview') }}
          </button>
          <button type="button" class="btn-quiet" :disabled="Boolean(busy)" @click="sendTest">
            <FaIcon :name="busy === 'test' ? 'spinner' : 'paper-plane'" :spin="busy === 'test'" class="text-[11px]" />{{ t('dg.test') }}
          </button>
        </div>
        <p v-if="notice" role="status" class="text-sm text-emerald-900 bg-emerald-50 rounded-lg px-4 py-3 mt-3">{{ notice }}</p>
        <p v-if="error" role="alert" class="text-sm text-brand-red bg-red-50 rounded-lg px-4 py-3 mt-3">{{ error }}</p>

        <div id="dg-preview" v-show="open" class="mt-4">
          <p class="text-xs text-gray-600 leading-relaxed">{{ t('dg.preview_about') }}</p>
          <p v-if="busy === 'preview' && !preview" class="text-[13px] text-gray-500 mt-3" aria-busy="true">{{ t('dg.preview_loading') }}</p>
          <template v-if="preview">
            <p class="text-[13px] font-semibold text-gray-900 mt-3 break-words">{{ preview.subject }}</p>
            <!-- An email is read on white whatever the portal's theme. Sandboxed: nothing in it can run. -->
            <iframe :srcdoc="frame" sandbox="" :title="t('dg.preview_title')" class="mt-2 w-full h-[34rem] rounded-lg ring-1 ring-gray-200 bg-white"></iframe>
          </template>
        </div>
      </div>
    </template>
  </section>
</template>

<script setup>
import { ref, computed, onMounted } from 'vue'
import FaIcon from '../../components/FaIcon.vue'
import LoadError from '../../components/LoadError.vue'
import { useApi } from '../../composables/useApi.js'
import { useT } from '../../i18n/translator.js'
import { AUTOMATION } from '../../i18n/automation.js'
import { digestCardText } from './digestText.js'

const { get, post } = useApi()
const { t, lang } = useT(AUTOMATION)
const status = ref(null)
const preview = ref(null)
const open = ref(false)
const busy = ref(null)
const error = ref('')
const notice = ref('')

const CHIP = { good: 'bg-emerald-50 text-emerald-800', warn: 'bg-amber-50 text-amber-800', quiet: 'bg-gray-100 text-gray-600' }
const text = computed(() => digestCardText(status.value, lang.value))
// The email's own HTML, on a white page with room around it.
const frame = computed(() => (preview.value
  ? `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{margin:0;padding:24px 16px;background:#ffffff;}</style></head><body>${preview.value.html}</body></html>`
  : ''))

async function load() {
  error.value = ''
  try {
    status.value = await get('/api/digest')
  } catch (e) {
    error.value = e.message
  }
}

async function togglePreview() {
  if (open.value) { open.value = false; return }
  open.value = true
  busy.value = 'preview'
  error.value = ''
  try {
    // Fetched again each time it is opened: the figures are as of now.
    preview.value = await get('/api/digest/preview')
  } catch (e) {
    error.value = e.message
    open.value = Boolean(preview.value)
  } finally {
    busy.value = null
  }
}

async function sendTest() {
  busy.value = 'test'
  error.value = ''
  notice.value = ''
  try {
    const r = await post('/api/digest/test', {})
    notice.value = t('dg.test_sent', { to: r.to })
  } catch (e) {
    error.value = e.message
  } finally {
    busy.value = null
  }
}

onMounted(load)
</script>

<style scoped>
.row { display: grid; gap: 0.25rem 1rem; padding: 0.75rem 1.25rem; font-size: 13px; }
.row dt { color: var(--color-gray-600); font-size: 12px; }
.row dd { color: var(--color-gray-900); min-width: 0; }
@media (min-width: 768px) { .row { grid-template-columns: 9rem minmax(0, 1fr); align-items: baseline; } }
.btn-quiet {
  display: inline-flex; align-items: center; gap: 0.4rem; min-height: 2.75rem; padding: 0.375rem 0.75rem; border-radius: 0.5rem;
  font-size: 12px; font-weight: 600; color: var(--text-link); box-shadow: inset 0 0 0 1px var(--color-gray-300);
  transition: background-color 160ms ease;
}
@media (min-width: 640px) { .btn-quiet { min-height: 0; } }
.btn-quiet:hover { background: var(--surface-hover); }
.btn-quiet:focus-visible { outline: 2px solid var(--primary-ring); outline-offset: 1px; }
.btn-quiet:disabled { opacity: 0.5; }
</style>
