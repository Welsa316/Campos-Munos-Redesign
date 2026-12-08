<template>
  <!-- The top of every section: logo, the section's title and, where it asks,
       the signed-in email. The navigation and the account's actions are the
       dock on the left (PortalDock.vue, once for the whole portal). The bar
       is the page's own background, set off by a hairline, so it is never a
       colour apart from the page. A section with a second row (Billing's
       tabs) puts it in the default slot. -->
  <header :class="$slots.default ? '' : 'h-16'" class="flex-shrink-0 bg-brand-surface border-b border-gray-200 z-10">
    <div :class="$slots.default ? 'h-16' : 'h-full'" class="flex items-center px-4 sm:px-6 gap-3">
      <div class="flex items-center gap-3 sm:gap-4 min-w-0">
        <img :src="LOGO_SRC" alt="Campos Muños Law" class="logo-on-page hidden min-[420px]:block h-7 sm:h-9 flex-shrink-0" />
        <div class="w-px h-8 bg-gray-200 hidden sm:block" aria-hidden="true"></div>
        <h1 class="font-heading text-lg text-brand-navy tracking-tight truncate">{{ title }}</h1>
      </div>
      <span v-if="showEmail" class="ml-auto text-xs text-gray-500 font-ui hidden lg:inline truncate">{{ adminEmail }}</span>
    </div>
    <slot />
  </header>
</template>

<script setup>
import { LOGO_SRC } from '../../data/brand.js'
import { useAuth } from '../../composables/useAuth.js'

defineProps({
  title: { type: String, required: true },
  // The signed-in email at the right, from lg.
  showEmail: { type: Boolean, default: false },
})

const { adminEmail } = useAuth()
</script>
