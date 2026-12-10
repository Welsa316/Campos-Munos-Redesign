<template>
  <div class="h-dvh flex flex-col bg-brand-surface overflow-hidden">
    <PortalHeader :title="t('page.title')" show-email />
    <CallDialog :visible="dialog.open" :number="dialog.number" :name="dialog.name" @close="dialog.open = false" />
    <ExcludeCallDialog :call="excluding" @close="excluding = null" @saved="afterExclude" />
    <ClearCallsDialog :open="clearing" @close="clearing = false" @cleared="afterClear" />
    <CallDetailCard :call="detailCall" :episode="detailEpisode" :return-to="detail.returnTo" :now="now"
      :can-call="canCall" :can-exclude="canExclude" :can-see-leads="canSeeLeads" :can-mark="detailCall ? canMark(detailCall) : false"
      :busy="Boolean(detailCall && busyId === detailCall.id)"
      :reminders="detailReminders" :can-remind="canRemind" @reminders-changed="loadReminders" @name-saved="load({ quiet: true })"
      @close="closeDetail" @callback="openCall" @handled="(c) => markHandled(c, detailEpisode)" @reopen="reopen" @exclude="(c) => startExclude(c, detailEpisode)" @count-again="countAgain" @open-call="openCallById" />

    <div ref="scroller" class="flex-1 overflow-y-auto">
      <div class="max-w-[1160px] mx-auto px-4 sm:px-6 pt-5 sm:pt-7 pb-10 space-y-4 font-ui">
        <!-- The three company-wide counts. Search and filters never change them. -->
        <div class="flex flex-wrap items-center gap-x-6 gap-y-4">
          <!-- Each count opens the list behind it. -->
          <ul class="flex flex-wrap items-center gap-x-2 sm:gap-x-3 gap-y-2" :aria-label="t('kpi.group')">
            <li v-for="(m, i) in metrics" :key="m.key" :class="i ? 'sm:pl-3 sm:border-l sm:border-gray-200' : ''">
              <button type="button" @click="openMetric(m.key)" :aria-label="t('kpi.show', { count: m.value, label: m.label })"
                class="flex items-center gap-3 min-h-11 px-2.5 py-1.5 rounded-xl hover:bg-white transition-colors">
                <span :class="m.tone" class="text-[30px] sm:text-[34px] font-light leading-none tracking-tight tabular-nums" aria-hidden="true">
                  <RollingNumber v-if="kpis" :value="m.value" />
                  <span v-else class="text-gray-400">–</span>
                </span>
                <span class="text-left text-[13px] leading-tight text-gray-600 max-w-[6.5rem]" aria-hidden="true">{{ m.label }}</span>
              </button>
            </li>
          </ul>
          <div class="ml-auto flex items-center gap-2">
            <span class="hidden sm:inline-flex items-center gap-1.5 text-[12px] text-gray-500" :title="sync?.lastSuccessAt ? fullDate(sync.lastSuccessAt) : ''">
              <span v-if="live" class="w-1.5 h-1.5 rounded-full bg-green-500" aria-hidden="true"></span>{{ updatedLabel }}
            </span>
            <button type="button" @click="refresh" :disabled="Boolean(refreshing) || !canRefresh" :aria-label="t('refresh')" :title="t('refresh')"
              class="w-11 h-11 sm:w-9 sm:h-9 inline-flex items-center justify-center rounded-lg text-gray-600 hover:text-gray-900 hover:bg-white disabled:opacity-50">
              <FaIcon name="arrows-rotate" :spin="Boolean(refreshing)" />
            </button>
            <button v-if="canCall" type="button" @click="openCall()"
              class="inline-flex items-center gap-2 min-h-11 sm:min-h-9 px-4 rounded-lg bg-brand-navy hover:bg-brand-navy-dark text-white text-[13px] font-semibold">
              <FaIcon name="phone" />{{ t('new_call') }}
            </button>
          </div>
        </div>

        <!-- Why the list might be empty or incomplete -->
        <p v-if="notice" role="status" :class="notice.tone" class="text-sm rounded-lg px-4 py-3 flex items-start gap-2">
          <FaIcon :name="notice.icon" class="mt-0.5 flex-shrink-0" />
          <span>{{ notice.text }}
            <router-link v-if="notice.link && canManageConnection" :to="{ name: 'Integrations' }" class="font-semibold underline ml-1">{{ t('open_integrations') }}</router-link>
          </span>
        </p>
        <p v-if="error" role="alert" class="text-sm text-brand-red bg-red-50 rounded-lg px-4 py-3">{{ error }}</p>

        <section class="bg-white rounded-2xl ring-1 ring-gray-200" :aria-label="t('section.calls')">
          <!-- Tabs, search, filters -->
          <div class="flex flex-wrap items-stretch gap-x-5 gap-y-3 px-4 sm:px-5 pt-3 sm:pt-0 border-b border-gray-100">
            <!-- Four lists. On a wide screen a row of underlined tabs; on a
                 phone the row cannot hold four names (least of all in
                 Spanish), so they are a two-by-two block of buttons, the
                 same look as the time range under Filters. -->
            <div class="calls-tabs order-2 sm:order-none w-full sm:w-auto" role="tablist" :aria-label="t('tabs.label')" @keydown="onTabKey">
              <button v-for="tb in TABS" :key="tb.key" :id="`calls-tab-${tb.key}`" type="button" role="tab"
                :aria-selected="tab === tb.key" :aria-controls="'calls-panel'" :tabindex="tab === tb.key ? 0 : -1" @click="setTab(tb.key)"
                class="calls-tab">
                {{ t(`tab.${tb.key}`) }}
                <span v-if="tb.key === 'attention' && kpis" :class="kpis.needsAttention ? 'bg-amber-100 text-amber-900' : 'bg-gray-100 text-gray-600'"
                  class="min-w-[22px] px-1.5 py-0.5 rounded-md text-[11px] font-bold tabular-nums text-center">
                  <RollingNumber :value="kpis.needsAttention" />
                </span>
              </button>
            </div>
            <div class="order-1 sm:order-none flex items-center gap-2 w-full sm:w-auto sm:ml-auto sm:py-3">
              <label class="relative flex-1 sm:w-64">
                <span class="sr-only">{{ t('search.label') }}</span>
                <FaIcon name="magnifying-glass" class="absolute left-3 top-1/2 -translate-y-1/2 text-xs text-gray-400" />
                <input v-model="search" type="search" :placeholder="t('search.placeholder')"
                  class="w-full min-h-11 sm:min-h-9 pl-8 pr-3 rounded-lg bg-brand-surface ring-1 ring-gray-200 focus:ring-2 focus:ring-brand-navy outline-none text-[13px] text-gray-900" />
              </label>
              <button type="button" @click="filtersOpen = !filtersOpen" :aria-expanded="filtersOpen" aria-controls="calls-filters"
                :class="filtersOpen || activeFilters ? 'ring-brand-navy text-gray-900' : 'ring-gray-200 text-gray-700'"
                class="inline-flex items-center gap-2 min-h-11 sm:min-h-9 px-3.5 rounded-lg ring-1 bg-white hover:bg-gray-50 text-[13px] font-semibold">
                <FaIcon name="sliders" />{{ t('filters') }}
                <span v-if="activeFilters" class="min-w-[18px] px-1 rounded bg-brand-navy text-white text-[11px] tabular-nums">{{ activeFilters }}</span>
              </button>
            </div>
          </div>

          <!-- Filters: the time range and outcome only apply to All calls;
               Needs attention always covers the last 90 days. -->
          <Transition name="drawer">
            <div v-if="filtersOpen" id="calls-filters" class="px-4 sm:px-5 py-4 border-b border-gray-100 bg-gray-50/60 flex flex-wrap items-end gap-x-5 gap-y-3 text-[13px]">
              <div v-if="tab === 'all'">
                <p class="flabel" id="calls-range-label">{{ t('filters.range') }}</p>
                <div class="inline-flex flex-wrap bg-white rounded-lg ring-1 ring-gray-200 p-0.5" role="group" aria-labelledby="calls-range-label">
                  <button v-for="r in rangeOptions(lang)" :key="r.key" type="button" @click="range = r.key" :aria-pressed="range === r.key" :data-range="r.key"
                    :class="range === r.key ? 'bg-brand-navy text-white' : 'text-gray-600 hover:text-gray-900'"
                    class="min-h-10 sm:min-h-8 px-3 rounded-md text-[12px] font-semibold transition-colors">{{ r.label }}</button>
                </div>
              </div>
              <!-- Any two days within the last 12 months (calls are kept that long). -->
              <div v-if="tab === 'all' && range === 'custom'" class="flex flex-wrap items-end gap-3" data-custom-range>
                <label class="block">
                  <span class="flabel">{{ t('filters.from') }}</span>
                  <input v-model="customFrom" type="date" :min="oldestDay" :max="customTo || todayKey" class="fselect" data-range-from />
                </label>
                <label class="block">
                  <span class="flabel">{{ t('filters.to') }}</span>
                  <input v-model="customTo" type="date" :min="customFrom || oldestDay" :max="todayKey" class="fselect" data-range-to />
                </label>
              </div>
              <!-- Outcomes, each with its count for the range; pressing one
                   again goes back to every call. -->
              <div v-if="tab === 'all'" class="basis-full" role="group" aria-labelledby="calls-outcome-label">
                <p class="flabel" id="calls-outcome-label">{{ t('filters.outcome') }}</p>
                <div class="grid grid-cols-3 md:grid-cols-4 lg:grid-cols-7 gap-1.5 sm:gap-2" data-outcome-filter>
                  <button v-for="o in outcomeOptions" :key="o.key" type="button" @click="setOutcome(o.key)" :aria-pressed="filter === o.key"
                    :class="filter === o.key ? 'ring-2 ring-brand-navy bg-white' : 'ring-1 ring-gray-200 bg-white hover:ring-gray-300'"
                    class="min-h-[64px] sm:min-h-[68px] flex flex-col justify-between rounded-xl px-2.5 sm:px-3 py-2 text-left transition-shadow">
                    <span class="block text-[11px] sm:text-[11.5px] font-medium leading-tight text-gray-600">{{ o.label }}</span>
                    <span :class="o.tone" class="block mt-1.5 text-[20px] sm:text-[22px] font-light leading-none tracking-tight tabular-nums">{{ o.count ?? '–' }}</span>
                  </button>
                </div>
              </div>
              <!-- Calls a RingCentral step proves were offered to one person. -->
              <label v-if="people.length" class="block">
                <span class="flabel">{{ t('filters.offered_to') }}</span>
                <select v-model="personFilter" class="fselect" data-person-filter>
                  <option value="">{{ t('filters.anyone') }}</option>
                  <option v-for="p in people" :key="p.extensionId" :value="p.extensionId">{{ p.name }}{{ p.extension ? t('filters.ext', { ext: p.extension }) : '' }}</option>
                </select>
              </label>
              <label class="inline-flex items-center gap-2 min-h-10 text-gray-700">
                <input v-model="businessHours" type="checkbox" class="w-4 h-4 accent-brand-navy" />{{ t('filters.business_hours') }} <span class="text-gray-500">{{ t('filters.business_hours_when') }}</span>
              </label>
              <button v-if="activeFilters" type="button" @click="clearNarrowing" class="min-h-10 font-semibold text-brand-navy underline">{{ t('filters.clear') }}</button>
            </div>
          </Transition>

          <div id="calls-panel" role="tabpanel" :aria-labelledby="`calls-tab-${tab}`">
            <!-- What this list is -->
            <div class="flex flex-wrap items-center gap-x-2 gap-y-1 px-4 sm:px-5 py-2.5 border-b border-gray-100 text-[12px] text-gray-600">
              <span class="font-semibold text-gray-800" aria-live="polite">{{ listSummary }}</span>
              <span aria-hidden="true">·</span><span>{{ scopeLabel }}</span>
              <template v-if="personRow"><span aria-hidden="true">·</span><span>{{ t('list.offered_to', { name: personRow.name }) }}</span></template>
              <template v-if="businessHours"><span aria-hidden="true">·</span><span>{{ t('list.business_hours') }}</span></template>
              <span class="ml-auto">{{ t(tab === 'attention' ? 'list.oldest_first' : tab === 'handled' ? 'list.recent_handled_first' : 'list.newest_first') }}</span>
              <!-- Administrators: empty the list in one go (after fixing the phone system's routing, say). -->
              <button v-if="tab === 'attention' && canClear && visibleCalls.length" type="button" @click="clearing = true" data-clear-list
                class="inline-flex items-center gap-1.5 min-h-9 -my-1.5 px-2.5 rounded-lg font-semibold text-brand-navy hover:bg-gray-50">
                <FaIcon name="check" />{{ t('list.clear') }}
              </button>
            </div>

            <!-- Never rang: why these calls are here and not in Needs attention. -->
            <div v-if="tab === 'never_rang'" class="px-4 sm:px-5 py-3 border-b border-gray-100" data-never-rang-note>
              <p class="max-w-[78ch] text-[13px] leading-relaxed text-gray-700">{{ t('never_rang.note') }}</p>
            </div>

            <!-- One person: what happened to the calls offered to them. -->
            <p v-if="personRow && tab === 'all'" class="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 sm:px-5 py-2.5 border-b border-gray-100 text-[13px] text-gray-700" data-person-summary>
              <span class="font-semibold text-gray-900">{{ personRow.name }}</span>
              <span>{{ t('person.offered', { count: counts.incoming || 0 }) }}</span>
              <span class="text-green-700">{{ t('person.answered', { count: counts.person_answered || 0 }) }}</span>
              <span class="text-brand-red">{{ t('person.not_answered', { count: counts.person_not_answered || 0 }) }}</span>
              <span class="text-gray-500 basis-full sm:basis-auto">{{ t('person.only') }}</span>
            </p>

            <!-- Column labels, wide screens only -->
            <div class="hidden lg:grid grid-cols-[var(--call-cols)] gap-x-5 px-5 py-2.5 border-b border-gray-100 text-[11px] font-semibold uppercase tracking-[0.1em] text-gray-500 calls-cols" aria-hidden="true">
              <span class="pl-12">{{ t('col.caller') }}</span><span>{{ t('col.what') }}</span><span>{{ t('col.received') }}</span><span class="text-right">{{ t('col.next') }}</span>
            </div>

            <div v-if="loading && !rows.length" class="py-16 text-center text-sm text-gray-500">
              <FaIcon name="spinner" spin class="mr-2" />{{ t('loading_calls') }}
            </div>

            <div v-else-if="!rows.length" class="px-6 py-14 text-center">
              <span :class="caughtUp ? 'bg-green-50 text-green-700' : 'bg-gray-100 text-gray-500'" class="mx-auto w-11 h-11 rounded-full inline-flex items-center justify-center">
                <FaIcon :name="caughtUp ? 'circle-check' : 'magnifying-glass'" />
              </span>
              <p class="mt-3 text-[15px] font-semibold text-gray-900">{{ t(caughtUp ? 'empty.caught_up' : 'empty.none') }}</p>
              <p class="mt-1 text-[13px] text-gray-600">{{ emptyText }}</p>
            </div>

            <!-- The list. Rows keep their ids, so a live update moves, adds or
                 removes only the rows that changed (the Animated List
                 behaviour); a new view fades in as a whole instead. -->
            <div v-else :key="renderedKey" class="panel-in calls-cols">
              <TransitionGroup tag="ul" :name="animateRows ? 'row' : 'row-still'" class="relative" @keydown="onListKey">
                <li v-for="r in rows" :key="r.key" :class="r.type === 'call' ? 'border-t border-gray-100 first:border-t-0 bg-white' : ''">
                  <h2 v-if="r.type === 'group'" class="font-ui flex items-center gap-3 px-4 sm:px-5 pb-2 text-[11px] font-semibold uppercase tracking-[0.1em]"
                    :class="[r.key === 'g-waiting' || r.key === 'g-try_again' ? 'text-amber-800' : 'text-gray-600', r.key === 'g-review' ? 'pt-6 border-t border-gray-100' : 'pt-4']">
                    <span class="whitespace-nowrap">{{ r.label }}<span v-if="r.hint" class="normal-case tracking-normal font-medium text-gray-500"> · {{ r.hint }}</span></span>
                    <span class="h-px flex-1 bg-gray-100" aria-hidden="true"></span>
                    <span class="normal-case tracking-normal font-medium text-gray-500 tabular-nums">{{ r.count }}</span>
                  </h2>
                  <!-- The review group says why it is there, in one line. -->
                  <p v-if="r.type === 'group' && r.note" class="px-4 sm:px-5 -mt-1 pb-2 font-ui text-[12.5px] text-gray-600">{{ r.note }}</p>
                  <!-- Nobody waiting, while the review group still has calls. -->
                  <p v-else-if="r.type === 'empty'" class="flex items-center gap-2 px-4 sm:px-5 py-4 font-ui text-[13px] text-gray-700">
                    <FaIcon name="circle-check" class="text-green-700" />{{ t('empty.nobody_waiting') }}
                  </p>
                  <CallRow v-else-if="r.type === 'call'" :c="r.call" :episode="r.episode" :now="now" :show-day="tab === 'attention'"
                    :can-call="canCall" :can-exclude="canExclude" :can-see-leads="canSeeLeads" :can-mark="canMark(r.call)"
                    :busy="busyId === r.call.id" :menu-open="menuId === r.call.id"
                    :reminders="remindersForEpisode(reminders, r.episode || { callIds: [r.call.id] })" :can-remind="canRemind && Boolean(r.call.number)" :remind-open="remindId === r.call.id"
                    @remind="startRemind" @remind-close="closeRemind" @reminded="afterRemind"
                    @open="(c, el) => openDetail(c, el, r.episode)" @callback="openCall" @handled="(c) => markHandled(c, r.episode)" @menu="toggleMenu"
                    @exclude="(c) => startExclude(c, r.episode)" @count-again="countAgain" @reopen="reopen" />
                </li>
              </TransitionGroup>
            </div>

            <!-- A long range comes in pages: the next one after the oldest call shown. -->
            <div v-if="tab === 'all' && truncated && rows.length" class="px-4 sm:px-5 py-3 border-t border-gray-100 flex justify-center">
              <button type="button" @click="loadOlder" :disabled="loadingOlder" :aria-busy="loadingOlder" data-load-older
                class="inline-flex items-center gap-2 min-h-11 px-4 rounded-xl ring-1 ring-gray-200 bg-white text-[13px] font-semibold text-brand-navy hover:bg-gray-50 disabled:opacity-60">
                <FaIcon :name="loadingOlder ? 'spinner' : 'chevron-down'" :spin="loadingOlder" />{{ t(loadingOlder ? 'loading' : 'older') }}
              </button>
            </div>

            <div class="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 sm:px-5 py-3 border-t border-gray-100 text-[12px] text-gray-600">
              <span>{{ t(`footer.${tab}`) }}</span>
              <span class="ml-auto inline-flex items-center gap-1.5"><FaIcon name="clock" class="text-gray-400" />{{ t('times_in') }}</span>
            </div>
          </div>
        </section>

        <!-- Calls left out of the counts, and where to see them (All calls). -->
        <div v-if="tab === 'all'" class="space-y-1.5 text-[12.5px] text-gray-600">
          <p v-if="counts.system && filter !== 'system'">
            {{ t('counts.system', { count: counts.system }) }}
            <button type="button" @click="filter = 'system'" class="font-semibold text-brand-navy underline">{{ t('counts.show', { count: counts.system }) }}</button>
          </p>
          <p v-if="counts.never_rang && filter !== 'never_rang'">
            {{ t('counts.never_rang', { count: counts.never_rang }) }}
            <button type="button" @click="filter = 'never_rang'" class="font-semibold text-brand-navy underline">{{ t('counts.show', { count: counts.never_rang }) }}</button>
          </p>
          <p v-if="counts.unconfirmed && filter !== 'unconfirmed'">
            {{ t('counts.unconfirmed', { count: counts.unconfirmed }) }}
            <button type="button" @click="filter = 'unconfirmed'" class="font-semibold text-brand-navy underline">{{ t('counts.show', { count: counts.unconfirmed }) }}</button>
          </p>
          <p v-if="counts.excluded && filter !== 'excluded'">
            {{ t('counts.excluded', { count: counts.excluded }) }}
            <button type="button" @click="filter = 'excluded'" class="font-semibold text-brand-navy underline">{{ t('counts.show', { count: counts.excluded }) }}</button>
          </p>
          <p v-if="truncated" class="text-gray-500">{{ t('counts.truncated_all', { count: calls.length }) }}</p>
        </div>
        <p v-else-if="truncated" class="text-[12.5px] text-gray-500">{{ t('counts.truncated_open', { count: calls.length }) }}</p>

        <div class="flex justify-end">
          <button type="button" @click="countsHelp = !countsHelp" :aria-expanded="countsHelp" aria-controls="calls-counts-help"
            class="inline-flex items-center gap-1.5 min-h-11 text-[12.5px] font-semibold text-brand-navy hover:underline">
            {{ t('help.toggle') }} <FaIcon name="circle-info" />
          </button>
        </div>
        <Transition name="drawer">
          <section v-if="countsHelp" id="calls-counts-help" class="bg-white rounded-2xl ring-1 ring-gray-200 px-5 py-4 text-[13px] text-gray-700 space-y-3" :aria-label="t('help.toggle')">
            <dl class="grid gap-3 sm:grid-cols-3">
              <div><dt class="font-semibold text-gray-900">{{ t('help.attention.title') }}</dt><dd class="mt-1">{{ t('help.attention') }}</dd></div>
              <div><dt class="font-semibold text-gray-900">{{ t('help.handled.title') }}</dt><dd class="mt-1">{{ t('help.handled') }}</dd></div>
              <div><dt class="font-semibold text-gray-900">{{ t('help.total.title') }}</dt><dd class="mt-1">{{ t('help.total') }}</dd></div>
            </dl>
            <p class="text-gray-600">{{ t('help.note') }}</p>
          </section>
        </Transition>
      </div>
    </div>

  </div>
</template>

<script setup>
import { ref, computed, watch, nextTick, onMounted, onUnmounted, onActivated, onDeactivated } from 'vue'
import { firmDateKey, zoneMidnightDaysAgo } from '../../utils/firmTime.js'
import { rangeOptions, RANGE_KEYS, KEEP_DAYS, rangeBounds, rangeLabel, customDays } from './callRanges.js'
import { useRouter, useRoute } from 'vue-router'
import { useAuth } from '../../composables/useAuth.js'
import { useApi, latestOnly } from '../../composables/useApi.js'
import PortalHeader from '../../components/portal/PortalHeader.vue'
import { useVisiblePoll } from '../../composables/useVisiblePoll.js'
import FaIcon from '../../components/FaIcon.vue'
import RollingNumber from '../../components/RollingNumber.vue'
import CallDialog from './CallDialog.vue'
import ExcludeCallDialog from './ExcludeCallDialog.vue'
import ClearCallsDialog from './ClearCallsDialog.vue'
import CallRow from './CallRow.vue'
import CallDetailCard from './CallDetailCard.vue'
import { toast } from '../../composables/useToast.js'
import { episodeSections, reviewSection, handledSections, daySections, animateChange, when, inline, reminderDue } from './callsInbox.js'
import { remindersApi } from '../reminders/remindersApi.js'
import { settleEntryColors } from '../../components/colors/entryColorStore.js'
import { remindersForEpisode } from '../reminders/reminderText.js'
import { useT } from '../../i18n/translator.js'
import { CALLS } from '../../i18n/calls.js'

const router = useRouter()
const route = useRoute()
const { can } = useAuth()
const { get, post, del } = useApi()
// The page's words follow the EN | ES switch (i18n/calls.js).
const { t, lang, locale } = useT(CALLS)

// Never rang: calls that ended at the phone system before any phone was
// offered them. Their own list, so they are kept and seen but are no one's
// missed call; it carries no count, which would read as work waiting.
const TABS = [{ key: 'attention' }, { key: 'handled' }, { key: 'never_rang' }, { key: 'all' }]
// Needs attention looks back this far (server: ATTENTION_DAYS).
const ATTENTION_DAYS = 90

// The Home card opens /calls?range=month&filter=unanswered&hours=business:
// a narrowed All calls. Without one, the page opens on Needs attention.
const range = ref('today')
// The two days of a "Dates…" range (YYYY-MM-DD, New Orleans days).
const customFrom = ref('')
const customTo = ref('')
const todayKey = firmDateKey(Date.now())
const oldestDay = firmDateKey(zoneMidnightDaysAgo(KEEP_DAYS - 1))
// The filters and the unanswered set come from the API with each list
// (server: OUTCOME_FILTERS, UNANSWERED_CLASSES), so the page never keeps its
// own copy to fall out of step. An unknown filter in a link is reset once
// the first answer says which ones exist.
const outcomeFilters = ref([])
const filter = ref('all')
// Calls offered to one person (a RingCentral extension id), and who can be picked.
const personFilter = ref('')
const businessHours = ref(false)
const tab = ref('attention')
const filtersOpen = ref(false)
function fromLink(q) {
  range.value = RANGE_KEYS.includes(q.range) ? q.range : 'today'
  if (range.value === 'custom') {
    const d = customDays({ from: q.from, to: q.to })
    customFrom.value = d.from
    customTo.value = d.to
  }
  filter.value = typeof q.filter === 'string' && /^[a-z_]{1,20}$/.test(q.filter) ? q.filter : 'all'
  personFilter.value = typeof q.person === 'string' && /^\d+$/.test(q.person) ? q.person : ''
  businessHours.value = q.hours === 'business'
  tab.value = q.tab === 'handled' || q.tab === 'never_rang' ? q.tab : q.tab === 'all' || q.range || q.filter || q.hours ? 'all' : 'attention'
  filtersOpen.value = Boolean(q.filter || q.hours || q.person)
  // /calls?call=<id> (a reminder's email or notification): that caller's card, once the list is in.
  const id = Number(q.call)
  pendingCall = Number.isSafeInteger(id) && id > 0 ? id : null
  if (pendingCall) tab.value = 'attention'
}
let pendingCall = null
fromLink(route.query)
const people = ref([])
const personRow = computed(() => people.value.find((p) => p.extensionId === personFilter.value) || null)
const search = ref('')
const searched = ref('')
const countsHelp = ref(false)

const calls = ref([])
// Needs attention: the open calls grouped per caller (server), and the
// review group with its own calls.
const episodes = ref([])
const review = ref([])
const reviewCalls = ref([])
const counts = ref({})
const kpis = ref(null)
const stamp = ref(null)
const sync = ref(null)
const connection = ref(null)
const configured = ref(true)
const canManageConnection = ref(false)
const truncated = ref(false)
const loading = ref(false)
const refreshing = ref(null)
const error = ref('')
const now = ref(Date.now())
const canSeeLeads = computed(() => can('crm.view'))
// RingOut (calls.place): your own phone rings first, then the client.
const canCall = computed(() => can('calls.place') && connection.value === 'connected')
const canRefresh = computed(() => configured.value && connection.value === 'connected')
// Marking calls handled or as needing no callback (calls.exclude).
const canExclude = computed(() => can('calls.exclude'))
// Clearing the whole list at once (calls.clear, administrators).
const canClear = computed(() => can('calls.clear'))
// Reminders on a call (calls.exclude, the same as marking calls handled). Any
// call with a number can have one; on a caller waiting in Needs attention it
// closes by itself once they are called back or marked handled.
const canRemind = computed(() => can('calls.exclude'))
const clearing = ref(false)
// Only calls counted as missed can be marked as needing no callback: a
// blocked number, or a call with no recorded outcome, is in no count. The
// review group's calls are the exception: they take the same actions.
const canMark = (c) => c.direction === 'inbound' && (c.needsReview || !['answered', 'system', 'unknown'].includes(c.classification))

const dialog = ref({ open: false, number: '', name: '' })
function openCall(c = null) {
  closeDetail({ restore: false })
  dialog.value = { open: true, number: c?.number || '', name: c?.name || '' }
}

// --- the list -------------------------------------------------------------------

// What the list shows. Changing it swaps the list in one fade; within one
// view, a reload animates only the rows that changed.
const customKey = computed(() => (range.value === 'custom' ? `${customFrom.value}~${customTo.value}` : ''))
const viewKey = computed(() => [tab.value, tab.value === 'all' ? range.value : '', tab.value === 'all' ? customKey.value : '', tab.value === 'all' ? filter.value : '', personFilter.value, businessHours.value, searched.value].join('|'))
const renderedKey = ref('')
const animateRows = ref(false)

// Each episode with its calls (oldest first), for its row and its card.
const callById = computed(() => new Map([...calls.value, ...reviewCalls.value].map((c) => [c.id, c])))
const withCalls = (ep) => ({ ...ep, calls: ep.callIds.map((id) => callById.value.get(id)).filter(Boolean) })
const allEpisodes = computed(() => [...episodes.value, ...review.value].map(withCalls))

const rows = computed(() => {
  const out = []
  if (tab.value === 'attention') {
    // One row per caller, keyed by the episode (its first call), so a new
    // call from the same person updates their row instead of adding one.
    const full = new Map(allEpisodes.value.map((e) => [e.id, e]))
    const push = (ep) => {
      const latest = callById.value.get(ep.latestCallId)
      if (latest) out.push({ type: 'call', key: ep.id, call: latest, episode: full.get(ep.id) })
    }
    const open = episodeSections(episodes.value, lang.value)
    for (const s of open) {
      out.push({ type: 'group', key: `g-${s.key}`, label: s.label, hint: s.hint, count: s.episodes.length })
      s.episodes.forEach(push)
    }
    const quiet = reviewSection(review.value, lang.value)
    if (quiet) {
      if (!open.length) out.push({ type: 'empty', key: 'empty' })
      out.push({ type: 'group', key: 'g-review', label: quiet.label, note: quiet.note, count: quiet.episodes.length })
      quiet.episodes.forEach(push)
    }
  } else if (tab.value === 'handled') {
    for (const d of handledSections(calls.value, now.value, lang.value)) {
      out.push({ type: 'group', key: `h-${d.key}`, label: d.label === d.date ? t('group.handled_date', { date: d.label }) : t('group.handled_day', { day: d.label.toLowerCase(), date: d.date }), count: d.calls.length })
      for (const c of d.calls) out.push({ type: 'call', key: c.id, call: c })
    }
  } else {
    for (const d of daySections(calls.value, now.value, lang.value)) {
      out.push({ type: 'group', key: `d-${d.key}`, label: d.label === d.date ? d.label : t('group.day_date', { day: d.label, date: d.date }), count: d.calls.length })
      for (const c of d.calls) out.push({ type: 'call', key: c.id, call: c })
    }
  }
  return out
})
const visibleCalls = computed(() => rows.value.filter((r) => r.type === 'call').map((r) => r.call))

const latestCalls = latestOnly()
async function load({ quiet = false } = {}) {
  if (!quiet) loading.value = true
  const key = viewKey.value
  try {
    const params = new URLSearchParams({ kpis: '1' })
    if (tab.value !== 'all') {
      // Needs attention, Handled and Never rang all look back ATTENTION_DAYS.
      params.set('from', new Date(Date.now() - ATTENTION_DAYS * 864e5).toISOString())
      params.set('to', new Date(Date.now() + 60 * 1000).toISOString())
      params.set('outcome', tab.value)
      params.set('limit', '500')
    } else {
      const { from, to } = rangeBounds(range.value, { from: customFrom.value, to: customTo.value })
      params.set('from', from.toISOString())
      params.set('to', to.toISOString())
      params.set('outcome', filter.value)
    }
    if (searched.value) params.set('q', searched.value)
    if (businessHours.value) params.set('businessHours', '1')
    if (personFilter.value) params.set('person', personFilter.value)
    // A slow answer for an earlier view is dropped. Reminders come with each
    // load: the change stamp moves when one is set, changed or closed.
    const started = Date.now()
    const r = await latestCalls(() => get(`/api/calls?${params}`))
    if (!r.current) return
    settleEntryColors('caller', started)
    loadReminders()
    const data = r.value
    // Same view: animate the few rows that changed. New view: no row motion.
    // Needs attention animates by caller (episode ids), the other views by call.
    const shown = (d, cs) => (d ? d.map((e) => e.id) : cs.map((c) => c.id))
    const was = tab.value === 'attention' ? shown([...episodes.value, ...review.value], []) : shown(null, calls.value)
    const next = data.episodes ? shown([...data.episodes, ...(data.review || [])], []) : shown(null, data.calls)
    animateRows.value = key === renderedKey.value && animateChange(was, next)
    renderedKey.value = key
    calls.value = data.calls
    episodes.value = data.episodes || []
    review.value = data.review || []
    reviewCalls.value = data.reviewCalls || []
    people.value = data.people || []
    if (Array.isArray(data.outcomeFilters)) {
      outcomeFilters.value = data.outcomeFilters
      if (!data.outcomeFilters.includes(filter.value)) filter.value = 'all'
    }
    counts.value = data.counts || {}
    if (data.kpis) kpis.value = data.kpis
    if (data.stamp) stamp.value = data.stamp
    truncated.value = data.truncated
    applyStatus(data)
    error.value = ''
    openPendingCall()
  } catch (e) {
    error.value = e.message
  } finally {
    loading.value = false
  }
}

// "Show older calls": the next page of a long range, after the oldest call
// shown. A reload of the view starts again from the newest.
const loadingOlder = ref(false)
async function loadOlder() {
  const last = calls.value[calls.value.length - 1]
  if (!last || loadingOlder.value || tab.value !== 'all') return
  loadingOlder.value = true
  const key = viewKey.value
  try {
    const { from, to } = rangeBounds(range.value, { from: customFrom.value, to: customTo.value })
    const params = new URLSearchParams({ from: from.toISOString(), to: to.toISOString(), outcome: filter.value, beforeAt: last.startedAt, beforeId: String(last.id) })
    if (searched.value) params.set('q', searched.value)
    if (businessHours.value) params.set('businessHours', '1')
    if (personFilter.value) params.set('person', personFilter.value)
    const data = await get(`/api/calls?${params}`)
    // The view changed meanwhile: this page belongs to the old one.
    if (key !== viewKey.value) return
    const seen = new Set(calls.value.map((c) => c.id))
    calls.value = [...calls.value, ...data.calls.filter((c) => !seen.has(c.id))]
    truncated.value = data.truncated
  } catch (e) {
    toast({ text: t('toast.older_failed', { error: e.message }), tone: 'error' })
  } finally {
    loadingOlder.value = false
  }
}

// --- callback reminders -----------------------------------------------------------

const reminders = ref([])
const latestReminders = latestOnly()
async function loadReminders() {
  try {
    const started = Date.now()
    const r = await latestReminders(() => remindersApi.forCalls())
    if (r.current) { reminders.value = r.value.reminders || []; settleEntryColors('reminder', started) }
  } catch { /* the list still works; the next load tries again */ }
}
// The Remind me panel open on one row (its latest call's id).
const remindId = ref(null)
function startRemind(c) {
  menuId.value = null
  remindId.value = c.id
}
function closeRemind({ restore = true } = {}) {
  const id = remindId.value
  remindId.value = null
  if (restore && id) nextTick(() => document.querySelector(`[data-menu="${id}"]`)?.focus())
}
async function afterRemind(r, { created }) {
  closeRemind()
  toast({ text: t(created ? 'toast.reminder_set' : 'toast.reminder_changed', { due: reminderDue(r, Date.now(), lang.value) }) })
  await loadReminders()
}
const detailReminders = computed(() => remindersForEpisode(reminders.value, detailEpisode.value || (detailCall.value ? { callIds: [detailCall.value.id] } : null)))

// Opened by /calls?call=<id>: the card of the caller that call belongs to,
// or a word that they no longer need a call back.
function openPendingCall() {
  if (!pendingCall || tab.value !== 'attention') return
  const id = pendingCall
  pendingCall = null
  router.replace({ query: Object.fromEntries(Object.entries(route.query).filter(([k]) => k !== 'call')) })
  const ep = allEpisodes.value.find((e) => e.callIds.includes(id) || e.id === id)
  const c = ep ? callById.value.get(ep.latestCallId) : null
  if (c) { openDetail(c, null, ep); return }
  // Not waiting in Needs attention (a reminder set on any other call): the
  // call on its own.
  get(`/api/calls/${id}`)
    .then((d) => { if (d?.call) openDetail(d.call, null) })
    .catch(() => toast({ text: t('toast.call_gone'), tone: 'info' }))
}
// A reminder's Open while this page is already showing.
watch(() => route.query.call, (v) => {
  if (!v) return
  fromLink(route.query)
  if (!loading.value) load({ quiet: true })
})

function applyStatus(data) {
  sync.value = data.sync
  connection.value = data.connection
  configured.value = data.configured
  canManageConnection.value = data.canManageConnection
}

async function refresh() {
  refreshing.value = 'sync'
  error.value = ''
  try {
    const data = await post('/api/calls/sync', {})
    applyStatus(data)
  } catch (e) {
    error.value = e.message
  } finally {
    refreshing.value = null
  }
  await load({ quiet: true })
}

function setTab(key) {
  if (tab.value === key) return
  tab.value = key
  menuId.value = null
}
function onTabKey(e) {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
  e.preventDefault()
  const i = TABS.findIndex((t) => t.key === tab.value)
  const next = e.key === 'Home' ? 0 : e.key === 'End' ? TABS.length - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + TABS.length) % TABS.length
  setTab(TABS[next].key)
  nextTick(() => document.getElementById(`calls-tab-${TABS[next].key}`)?.focus())
}
function setOutcome(key) { filter.value = filter.value === key && key !== 'all' ? 'all' : key }
function openMetric(key) {
  if (key === 'total') {
    setTab('all')
    range.value = 'today'
    filter.value = 'all'
  } else setTab(key)
}
function clearNarrowing() {
  businessHours.value = false
  filter.value = 'all'
  personFilter.value = ''
  router.replace({ query: {} })
}
const activeFilters = computed(() => (tab.value === 'all' && filter.value !== 'all' ? 1 : 0) + (personFilter.value ? 1 : 0) + (businessHours.value ? 1 : 0))

// Choosing "Dates…" starts from the last 30 days until two days are picked.
watch(range, (k) => {
  if (k !== 'custom' || (customFrom.value && customTo.value)) return
  const d = customDays({ from: customFrom.value, to: customTo.value })
  customFrom.value = d.from
  customTo.value = d.to
})
watch(viewKey, () => load())
let searchTimer = null
watch(search, () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { searched.value = search.value.trim() }, 300) })

// Up and down move between calls (each row's name), Home and End to the ends.
function onListKey(e) {
  if (!e.target.matches?.('[data-row-focus]') || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
  e.preventDefault()
  const all = [...e.currentTarget.querySelectorAll('[data-row-focus]')]
  const i = all.indexOf(e.target)
  const next = e.key === 'Home' ? 0 : e.key === 'End' ? all.length - 1 : Math.min(all.length - 1, Math.max(0, i + (e.key === 'ArrowDown' ? 1 : -1)))
  all[next]?.focus()
}

// After a call leaves the list, focus the call that took its place. A row
// still fading out is already gone as far as focus is concerned.
function focusAfter(id, index) {
  nextTick(() => {
    const staying = [...document.querySelectorAll('#calls-panel [data-row-focus]')].filter((b) => !b.closest('.row-leave-active'))
    const own = staying.find((b) => b.dataset.open === String(id))
    const target = own || staying[Math.min(index, staying.length - 1)] || document.getElementById(`calls-tab-${tab.value}`)
    target?.focus({ preventScroll: true })
  })
}
const indexOf = (id) => visibleCalls.value.findIndex((c) => c.id === id)

// --- row menu ---------------------------------------------------------------------

const menuId = ref(null)
function toggleMenu(id) {
  menuId.value = menuId.value === id ? null : id
  if (menuId.value) nextTick(() => document.querySelector(`#call-menu-${id} [role="menuitem"]`)?.focus())
}
function closeMenu({ restore = true } = {}) {
  const id = menuId.value
  menuId.value = null
  if (restore && id) nextTick(() => document.querySelector(`[data-menu="${id}"]`)?.focus())
}
function onDocPointer(e) { if (menuId.value && !e.target.closest('[data-row-menu]')) closeMenu({ restore: false }) }
function onDocKey(e) {
  if (e.key === 'Escape' && remindId.value && !detail.value.id) { e.preventDefault(); closeRemind() }
  if (e.key === 'Escape' && menuId.value) { e.preventDefault(); closeMenu() }
  if (e.key === 'Tab' && menuId.value && !e.target.closest?.('[data-row-menu]')) closeMenu({ restore: false })
}

// --- details card ---------------------------------------------------------------

// The card shows the call as the list last loaded it; once it leaves the
// list (handled from the card), the card closes.
// Opened from a caller's row, it also shows their episode (every call in
// it), kept up to date as the list reloads.
const detail = ref({ id: null, snap: null, episodeId: null, episodeSnap: null, returnTo: null })
const detailCall = computed(() => (detail.value.id == null ? null : callById.value.get(detail.value.id) || detail.value.snap))
const detailEpisode = computed(() => {
  if (detail.value.episodeId == null) return null
  return allEpisodes.value.find((e) => e.id === detail.value.episodeId) || detail.value.episodeSnap
})
function openDetail(c, opener, episode = null) {
  menuId.value = null
  detail.value = { id: c.id, snap: c, episodeId: episode?.id ?? null, episodeSnap: episode, returnTo: document.querySelector(`[data-open="${c.id}"]`) || opener || null }
}
// A call picked from a contact's history: opened in place when this list has
// it; otherwise it is in All calls under its own day.
async function openCallById(id) {
  const c = callById.value.get(id)
  // With the episode it belongs to, if any: never the previous caller's.
  const ep = allEpisodes.value.find((e) => e.callIds.includes(id)) || null
  if (c) { detail.value = { ...detail.value, id: c.id, snap: c, episodeId: ep?.id ?? null, episodeSnap: ep }; return }
  toast({ text: t('toast.not_in_list'), tone: 'info' })
}
function closeDetail({ restore = true } = {}) {
  if (detail.value.id == null) return
  const back = restore ? detail.value.returnTo : null
  detail.value = { id: null, snap: null, episodeId: null, episodeSnap: null, returnTo: null }
  if (back) nextTick(() => back.isConnected && back.focus({ preventScroll: true }))
}

// --- follow-up actions ------------------------------------------------------------
// Each waits for the server: a call is never shown as dealt with before the
// server has recorded it.

const busyId = ref(null)
const excluding = ref(null)
let excludedFrom = null
// From a caller's row, "this call" means every call of their episode.
function startExclude(c, episode = null) {
  menuId.value = null
  excludedFrom = { id: c.id, index: indexOf(c.id) }
  closeDetail({ restore: false })
  excluding.value = episode && episode.callIds.length > 1 ? { ...c, callIds: episode.callIds } : c
}
async function afterExclude() {
  const c = excluding.value
  excluding.value = null
  await load({ quiet: true })
  if (c) toast(c.name ? t('toast.excluded_named', { name: c.name }) : t('toast.excluded_anon'))
  if (excludedFrom) focusAfter(excludedFrom.id, excludedFrom.index)
}

async function afterClear(out) {
  clearing.value = false
  await load({ quiet: true })
  // The button that opened the dialog goes with the list; the tab keeps focus.
  nextTick(() => document.getElementById(`calls-tab-${tab.value}`)?.focus())
  if (!out?.cleared) return
  toast({
    text: t('toast.cleared', { count: out.cleared }),
    undo: async () => {
      await del(`/api/calls/handled/bulk/${out.batch}`)
      await load({ quiet: true })
    },
  })
}

// From a caller's row (or their card): every call of the episode at once,
// the calls the list showed. Undo reopens exactly the ones this marked.
async function markHandled(c, episode = null) {
  if (busyId.value) return
  menuId.value = null
  busyId.value = c.id
  error.value = ''
  const index = indexOf(c.id)
  try {
    if (episode) {
      const out = await post('/api/calls/episodes/handled', { callIds: episode.callIds })
      closeDetail({ restore: false })
      await load({ quiet: true })
      const marked = out.callIds || []
      const vars = { name: c.name, count: marked.length > 1 ? marked.length : 1 }
      toast({
        text: t(c.name ? 'toast.ep_handled_named' : 'toast.ep_handled_anon', vars),
        undo: marked.length ? async () => {
          await post('/api/calls/episodes/reopen', { callIds: marked })
          await load({ quiet: true })
          focusAfter(c.id, index)
        } : null,
      })
      focusAfter(c.id, index)
      return
    }
    await post(`/api/calls/${c.id}/handled`, {})
    closeDetail({ restore: false })
    await load({ quiet: true })
    toast({
      text: c.name ? t('toast.handled_named', { name: c.name }) : t('toast.handled_anon'),
      undo: async () => {
        await del(`/api/calls/${c.id}/handled`)
        await load({ quiet: true })
        focusAfter(c.id, index)
      },
    })
    focusAfter(c.id, index)
  } catch (e) {
    error.value = e.message
  } finally {
    busyId.value = null
  }
}

async function reopen(c) {
  if (busyId.value) return
  menuId.value = null
  busyId.value = c.id
  error.value = ''
  try {
    await del(`/api/calls/${c.id}/handled`)
    await load({ quiet: true })
    toast(c.name ? t('toast.reopened_named', { name: c.name }) : t('toast.reopened_anon'))
  } catch (e) {
    error.value = e.message
  } finally {
    busyId.value = null
  }
}

async function countAgain(c) {
  if (busyId.value) return
  menuId.value = null
  busyId.value = c.id
  error.value = ''
  try {
    await del(`/api/calls/${c.id}/exclusion`)
    await load({ quiet: true })
    toast(c.name ? t('toast.counted_named', { name: c.name }) : t('toast.counted_anon'))
    focusAfter(c.id, indexOf(c.id))
  } catch (e) {
    error.value = e.message
  } finally {
    busyId.value = null
  }
}

// --- live updates ---------------------------------------------------------------
// The server imports new calls every few minutes, and within about half a
// minute of a call ending once RingCentral's live events are registered.
// The page asks every 10 seconds whether anything changed (one small query)
// and reloads the list only when it did.

const POLL_MS = 10 * 1000
let tick = null
const live = computed(() => connection.value === 'connected' && Boolean(stamp.value))
async function checkChanges() {
  if (loading.value) return
  const r = await get('/api/calls/changes')
  if (r?.stamp && r.stamp !== stamp.value) await load({ quiet: true })
}
// Visible tab only; coming back moves the clock and checks at once.
const poll = useVisiblePoll(checkChanges, POLL_MS, { onShow: () => { now.value = Date.now() } })
function start() {
  stop()
  poll.start()
  tick = setInterval(() => { now.value = Date.now() }, 30 * 1000)
  document.addEventListener('pointerdown', onDocPointer)
  document.addEventListener('keydown', onDocKey)
}
function stop() {
  poll.stop()
  clearInterval(tick)
  tick = null
  document.removeEventListener('pointerdown', onDocPointer)
  document.removeEventListener('keydown', onDocKey)
}

// Kept alive between sections (App.vue): coming back shows the list at once
// and refreshes it in the background.
let activations = 0
onMounted(() => { load(); start() })
onActivated(() => {
  if (activations++ === 0) return
  now.value = Date.now()
  start()
  // Opened again by a link that narrows the list (the Home card): follow it.
  // The changed view reloads by itself; otherwise refresh in place.
  const before = viewKey.value
  if (Object.keys(route.query).length) fromLink(route.query)
  if (viewKey.value === before) load({ quiet: true })
})
onDeactivated(() => { stop(); menuId.value = null; remindId.value = null })
onUnmounted(() => { stop(); clearTimeout(searchTimer) })

// --- presentation -----------------------------------------------------------------

const metrics = computed(() => [
  { key: 'attention', label: t('kpi.attention'), value: kpis.value?.needsAttention ?? 0, tone: kpis.value?.needsAttention ? 'text-amber-800' : 'text-gray-900' },
  { key: 'handled', label: t('kpi.handled'), value: kpis.value?.handledToday ?? 0, tone: 'text-gray-900' },
  { key: 'total', label: t('kpi.total'), value: kpis.value?.totalToday ?? 0, tone: 'text-gray-900' },
])

// The outcome filters (each one a count from the server for the range).
const OUTCOMES = [
  { key: 'all', tone: 'text-gray-900', count: (c) => (c.incoming || 0) + (c.outgoing || 0) },
  { key: 'answered', tone: 'text-green-700', count: (c) => c.answered },
  { key: 'unanswered', tone: 'text-brand-red', count: (c) => (c.missed || 0) + (c.hung_up || 0) + (c.voicemail || 0) },
  { key: 'missed', tone: 'text-brand-red', count: (c) => c.missed },
  { key: 'hung_up', tone: 'text-orange-800', count: (c) => c.hung_up },
  { key: 'never_rang', tone: 'text-gray-700', count: (c) => c.never_rang },
  { key: 'voicemail', tone: 'text-amber-700', count: (c) => c.voicemail },
  { key: 'not_returned', tone: 'text-brand-red', count: (c) => c.not_returned },
  { key: 'handled', tone: 'text-green-700', count: (c) => c.handled },
  { key: 'outgoing', tone: 'text-brand-navy', count: (c) => c.outgoing },
  { key: 'unconfirmed', tone: 'text-gray-700', count: (c) => c.unconfirmed },
  { key: 'system', tone: 'text-gray-700', count: (c) => c.system },
  { key: 'excluded', tone: 'text-gray-700', count: (c) => c.excluded },
]
const outcomeOptions = computed(() => OUTCOMES
  .filter((o) => o.key === 'all' || !outcomeFilters.value.length || outcomeFilters.value.includes(o.key))
  .map((o) => ({ key: o.key, label: t(`outcome.${o.key}`), tone: o.tone, count: o.count(counts.value) ?? null })))

const listSummary = computed(() => {
  const n = visibleCalls.value.length
  if (tab.value === 'attention') {
    // Callers, and the unanswered calls behind them when that is more.
    const people = episodes.value.length
    const open = episodes.value.reduce((t, e) => t + e.attempts, 0)
    return t('list.callers', { count: people }) + (open > people ? t('list.open_calls', { count: open }) : '')
  }
  if (tab.value === 'handled') return t('list.handled', { count: n })
  if (tab.value === 'never_rang') return t('list.never_rang', { count: n })
  return t('list.calls', { count: n })
})
const scopeLabel = computed(() => {
  if (tab.value !== 'all') return t('list.last_days', { count: ATTENTION_DAYS })
  const r = rangeLabel(range.value, { from: customFrom.value, to: customTo.value }, Date.now(), lang.value)
  const o = filter.value !== 'all' && OUTCOMES.some((x) => x.key === filter.value) ? t(`outcome.${filter.value}`) : null
  return [r, o ? o.toLowerCase() : null].filter(Boolean).join(' · ')
})
const caughtUp = computed(() => tab.value === 'attention' && !searched.value && !activeFilters.value && connection.value === 'connected')

const fullDate = (d) => new Date(d).toLocaleString(locale.value, { timeZone: 'America/Chicago', dateStyle: 'medium', timeStyle: 'short' })
const updatedLabel = computed(() => {
  const at = sync.value?.lastSuccessAt
  if (!at) return t('updated.never')
  const mins = Math.max(0, Math.round((now.value - new Date(at).getTime()) / 60000))
  if (mins < 1) return t('updated.now')
  if (mins < 60) return t('updated.mins', { count: mins })
  return t('updated.at', { at: inline(when(at, now.value, lang.value), lang.value) })
})

// The sync's error codes, worded here (the server sends only the code).
const ERROR_CODES = ['missing_permission', 'rate_limited', 'network_error', 'needs_reauth', 'encryption_key_mismatch', 'environment_mismatch']
const errorText = (code) => (ERROR_CODES.includes(code) ? t(`err.${code}`) : t('err.other', { code }))
const notice = computed(() => {
  if (!configured.value) return { icon: 'circle-info', tone: 'text-amber-900 bg-amber-50', text: t('notice.not_configured'), link: true }
  if (connection.value === 'not_connected') return { icon: 'circle-info', tone: 'text-amber-900 bg-amber-50', text: t(canManageConnection.value ? 'notice.not_connected' : 'notice.not_connected_admin'), link: true }
  if (connection.value === 'needs_reauth') return { icon: 'triangle-exclamation', tone: 'text-amber-900 bg-amber-50', text: errorText('needs_reauth'), link: true }
  const code = sync.value?.lastErrorCode
  if (code) return { icon: 'triangle-exclamation', tone: 'text-amber-900 bg-amber-50', text: errorText(code), link: ['missing_permission', 'needs_reauth', 'encryption_key_mismatch', 'environment_mismatch'].includes(code) }
  if (sync.value?.directoryErrorCode) return { icon: 'triangle-exclamation', tone: 'text-amber-900 bg-amber-50', text: t(sync.value.directoryErrorCode === 'missing_permission' ? 'notice.directory_permission' : 'notice.directory_failed'), link: sync.value.directoryErrorCode === 'missing_permission' }
  if (sync.value?.scope === 'extension') return { icon: 'circle-info', tone: 'text-sky-900 bg-sky-50', text: t('notice.extension_scope'), link: true }
  return null
})

const emptyText = computed(() => {
  if (connection.value !== 'connected') return t('emptytext.not_connected')
  if (searched.value) return t('emptytext.search')
  if (tab.value === 'attention') return t(activeFilters.value ? 'emptytext.attention_filtered' : 'emptytext.attention')
  if (tab.value === 'handled') return t(activeFilters.value ? 'emptytext.handled_filtered' : 'emptytext.handled')
  if (tab.value === 'never_rang') return t(activeFilters.value ? 'emptytext.never_rang_filtered' : 'emptytext.never_rang')
  if (filter.value === 'excluded') return t('emptytext.excluded')
  if (filter.value !== 'all') return t('emptytext.filtered')
  return t(sync.value?.lastSuccessAt ? 'emptytext.range' : 'emptytext.first')
})

</script>

<style scoped>
/* The four lists. Phone: a two-by-two block of buttons (the selected one
   filled). From 640px: a row of tabs, the selected one underlined. */
.calls-tabs {
  display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0.25rem;
  padding: 0.25rem; margin-bottom: 0.75rem; border-radius: 0.75rem;
  background: var(--surface-subtle);
}
.calls-tab {
  position: relative; display: inline-flex; align-items: center; justify-content: center; gap: 0.5rem;
  min-height: 2.75rem; padding: 0 0.5rem; border-radius: 0.5rem;
  font-size: 13.5px; font-weight: 600; white-space: nowrap; color: var(--text-strong);
  transition: background-color 0.15s, color 0.15s;
}
.calls-tab[aria-selected='true'] { background: var(--primary); color: var(--text-on-primary); }
@media (min-width: 640px) {
  .calls-tabs { display: flex; align-items: stretch; gap: 1.5rem; padding: 0; margin-bottom: 0; border-radius: 0; background: none; }
  .calls-tab { justify-content: flex-start; min-height: 60px; padding: 0; border-radius: 0; color: var(--text-secondary); }
  .calls-tab:hover { color: var(--text-primary); }
  .calls-tab[aria-selected='true'] { background: none; color: var(--text-primary); }
  .calls-tab::after { content: ''; position: absolute; left: 0; right: 0; bottom: 0; height: 2px; border-radius: 9999px; background: transparent; }
  .calls-tab[aria-selected='true']::after { background: var(--primary); }
}
/* Caller · what happened · received · next step: the header and every row share it. */
.calls-cols { --call-cols: minmax(0, 1fr) minmax(0, 1.3fr) 92px 262px; }
.flabel { display: block; margin-bottom: 6px; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.08em; color: var(--text-secondary); }
.fselect { min-height: 40px; padding: 0 28px 0 10px; border-radius: 8px; background: var(--surface); color: var(--text-primary); box-shadow: inset 0 0 0 1px var(--border); font-size: 13px; }
.fselect:focus { outline: 2px solid var(--primary-ring); outline-offset: 1px; }
@media (min-width: 640px) { .fselect { min-height: 34px; } }

/* A new view fades in whole. */
.panel-in { animation: panel-in 240ms ease-out; }
@keyframes panel-in { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }

/* Within a view: a new call rises in with a brief highlight, a dealt-with
   call fades out, and the rest slide to their new places. */
.row-enter-active { transition: opacity 300ms ease, transform 380ms cubic-bezier(0.22, 1, 0.36, 1); animation: row-arrive 1600ms ease-out; }
.row-enter-from { opacity: 0; transform: translateY(6px); }
.row-leave-active { transition: opacity 220ms ease; position: absolute; left: 0; right: 0; z-index: 0; }
.row-leave-to { opacity: 0; }
.row-move { transition: transform 360ms cubic-bezier(0.22, 1, 0.36, 1); }
@keyframes row-arrive { from { background-color: var(--warning-soft); } to { background-color: var(--surface); } }

.drawer-enter-active, .drawer-leave-active { transition: opacity 200ms ease, transform 240ms cubic-bezier(0.22, 1, 0.36, 1); }
.drawer-enter-from, .drawer-leave-to { opacity: 0; transform: translateY(-4px); }

@media (prefers-reduced-motion: reduce) {
  .panel-in { animation: none; }
  .row-enter-active { transition: opacity 150ms ease; animation: none; }
  .row-enter-from { transform: none; }
  .row-move { transition: none; }
  .drawer-enter-active, .drawer-leave-active { transition: opacity 150ms ease; }
  .drawer-enter-from, .drawer-leave-to { transform: none; }
}
</style>
