<template>
  <div class="h-dvh flex flex-col bg-brand-surface overflow-hidden">
    <!-- The shared header, with the billing tabs as its second row. -->
    <PortalHeader :title="t('title')" show-email>
      <nav class="px-2 sm:px-4 flex gap-1 overflow-x-auto" :aria-label="t('tabs.label')">
        <router-link v-for="tab in tabs" :key="tab.name" :to="{ name: tab.name }"
          :aria-current="isActive(tab) ? 'page' : undefined"
          :class="isActive(tab) ? 'text-brand-navy border-brand-navy' : 'text-gray-500 border-transparent hover:text-gray-800'"
          class="flex-shrink-0 px-3 py-2.5 text-xs font-ui font-semibold border-b-2 transition-colors whitespace-nowrap">
          {{ t(tab.label) }}
        </router-link>
      </nav>
    </PortalHeader>

    <div class="flex-1 overflow-y-auto">
      <router-view />
    </div>
  </div>
</template>

<script setup>
import { computed, watchEffect } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useAuth } from '../../composables/useAuth.js'
import PortalHeader from '../../components/portal/PortalHeader.vue'
import { useT } from '../../i18n/translator.js'
import { BILLING } from '../../i18n/billing.js'

const { t } = useT(BILLING)

// label: the tab's word in i18n/billing.js.
const TABS = [
  { name: 'BillingOverview', label: 'tab.overview' },
  { name: 'BillingInvoices', label: 'tab.invoices' },
  { name: 'BillingImports', label: 'tab.imports', match: ['BillingImportDetail'] },
  { name: 'BillingReminders', label: 'tab.reminders' },
  { name: 'BillingContacts', label: 'tab.contacts' },
  { name: 'BillingSettings', label: 'tab.settings' },
]

const route = useRoute()
const router = useRouter()
const { canAny } = useAuth()
// Only the tabs this account may open; each route names its capability.
const tabs = computed(() => TABS.filter((tab) => {
  const cap = router.getRoutes().find((r) => r.name === tab.name)?.meta?.capability
  return !cap || canAny(...[].concat(cap))
}))

const isActive = (tab) => route.name === tab.name || (tab.match || []).includes(route.name)

watchEffect(() => {
  const tab = tabs.value.find(isActive)
  document.title = `${tab ? t(tab.label) + ' · ' : ''}${t('title')} | Campos Muños Law`
})
</script>
