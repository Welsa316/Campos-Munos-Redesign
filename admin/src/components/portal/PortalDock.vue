<template>
  <!-- The portal's navigation, once for every section (App.vue), so it stays
       put while the page beside it changes.

       With a mouse and room for it (768px and up, a hovering pointer): a dock
       floating on the left. Every section the account may open, the current
       one marked, then the account's own actions. Icons swell as the pointer
       nears them (half as big again under it, falling off over 150px) and
       the dock widens with them, so none sticks out of it; a soft light
       follows the pointer across the dock and the icon under it. Each icon's
       name shows beside it on hover and on keyboard focus. It takes the
       page's colours (the theme's surface, like the portal's cards), not a
       navigation colour of its own.

       On a phone or a touch screen there is no hover to name an icon, so the
       same links are a labelled Menu at the bottom right, beside the language
       switch, opening upward. -->
  <template v-if="shown">
    <div ref="rail" class="dock-rail" data-dock>
      <div ref="panel" class="dock-panel" :class="{ 'dock-panel--scroll': cramped }" :style="panelStyle"
        @pointermove="onMove" @pointerleave="onLeave" @focusin="onFocusIn" @focusout="onFocusOut">
        <nav :aria-label="t('nav.label')" class="dock-stack">
          <template v-for="(g, gi) in groups" :key="g.key">
            <div v-if="gi" class="dock-divider" aria-hidden="true"></div>
            <ul class="dock-stack" :aria-label="g.key === 'admin' ? t('nav.admin_sections') : undefined">
              <li v-for="s in g.items" :key="s.key">
                <router-link :to="s.to" class="dock-item" data-dock-item
                  :aria-label="linkName(s, updatesNew, lang)" :aria-current="s.key === current ? 'page' : undefined">
                  <span v-if="s.key === current" class="dock-mark" aria-hidden="true"></span>
                  <FaIcon :name="s.icon" class="dock-icon" />
                  <span v-if="s.key === 'updates' && updatesNew" class="updates-dot dock-dot" data-updates-dot aria-hidden="true"></span>
                  <span class="dock-tip" aria-hidden="true">{{ sectionLabel(s, lang) }}</span>
                </router-link>
              </li>
            </ul>
          </template>
        </nav>
        <div class="dock-divider" aria-hidden="true"></div>
        <div role="group" :aria-label="t('nav.account')" class="dock-stack">
          <button v-for="a in actions" :key="a.key" type="button" class="dock-item" :class="{ 'dock-item--danger': a.danger }"
            data-dock-item :aria-label="a.label" @click="a.run">
            <FaIcon :name="a.icon" class="dock-icon" />
            <span class="dock-tip" aria-hidden="true">
              {{ a.label }}
              <span v-if="a.detail" class="dock-tip-detail">{{ a.detail }}</span>
            </span>
          </button>
        </div>
      </div>
    </div>

    <!-- Phones and touch screens. -->
    <button ref="menuButton" type="button" :aria-expanded="open" aria-controls="portal-menu" @click="open = !open"
      :class="open ? 'bg-brand-navy text-white ring-brand-navy' : 'bg-white text-gray-700 ring-gray-200 hover:bg-brand-surface'"
      class="dock-menu-button ring-1 shadow-sm rounded-2xl px-4 inline-flex items-center gap-2 font-ui text-[14px] font-bold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-navy">
      <FaIcon :name="open ? 'xmark' : 'bars'" class="text-sm" />
      {{ t('nav.menu') }}
    </button>
    <Transition name="dock-menu" :duration="{ enter: 460, leave: 180 }">
      <div v-if="open" class="dock-menu">
        <div class="dock-scrim" aria-hidden="true" @click="open = false"></div>
        <div id="portal-menu" ref="menuPanel" class="dock-sheet" :style="{ '--n': rowCount }">
          <nav :aria-label="t('nav.label')">
            <template v-for="(g, gi) in groups" :key="g.key">
              <p v-if="g.key === 'admin'" class="dock-sheet-heading" :style="{ '--i': rowIndex[g.items[0].key] }">{{ t('nav.admin') }}</p>
              <ul :class="gi ? 'dock-sheet-group' : ''">
                <li v-for="s in g.items" :key="s.key">
                  <router-link :to="s.to" class="dock-row" :style="{ '--i': rowIndex[s.key] }"
                    :aria-label="linkName(s, updatesNew, lang)" :aria-current="s.key === current ? 'page' : undefined">
                    <FaIcon :name="s.icon" class="dock-row-icon" />
                    <span>{{ sectionLabel(s, lang) }}</span>
                    <span v-if="s.key === 'updates' && updatesNew" class="updates-tag ml-auto px-1.5 rounded text-[10px] font-bold leading-[16px] uppercase tracking-wide" aria-hidden="true">{{ t('nav.new') }}</span>
                  </router-link>
                </li>
              </ul>
            </template>
          </nav>
          <div role="group" :aria-label="t('nav.account')" class="dock-sheet-group">
            <p v-if="adminEmail" class="dock-sheet-email" :style="{ '--i': rowIndex.account }">{{ adminEmail }}</p>
            <button v-for="a in actions" :key="a.key" type="button" class="dock-row" :class="{ 'dock-row--danger': a.danger }"
              :style="{ '--i': rowIndex[a.key] }" @click="open = false; a.run()">
              <FaIcon :name="a.icon" class="dock-row-icon" />
              <span>{{ a.label }}</span>
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </template>
  <ChangePasswordModal :visible="showChangePassword" @close="showChangePassword = false" />
  <NotificationsModal :visible="showNotifications" @close="showNotifications = false" />
</template>

<script setup>
import { ref, reactive, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useAuth, canAny } from '../../composables/useAuth.js'
import { signOutAndLeave } from '../../utils/signOut.js'
import { UPDATES, hasNew } from '../../data/updates.js'
import { sectionGroups, sectionOf, sectionLabel, linkName, fitDock, swell, restHeight, DOCK } from './sectionLinks.js'
import FaIcon from '../FaIcon.vue'
import ChangePasswordModal from '../messages/ChangePasswordModal.vue'
import NotificationsModal from './NotificationsModal.vue'
import { useT } from '../../i18n/translator.js'
import { PORTAL } from '../../i18n/portal.js'

const { t, lang } = useT(PORTAL)
const route = useRoute()
const router = useRouter()
const { isAuthenticated, adminEmail, logout } = useAuth()

const current = computed(() => sectionOf(route))
const shown = computed(() => isAuthenticated.value && Boolean(current.value))
const groups = computed(() => sectionGroups(canAny))
const updatesNew = computed(() => hasNew(UPDATES, canAny))

const showChangePassword = ref(false)
const showNotifications = ref(false)
const actions = computed(() => [
  { key: 'password', icon: 'key', label: t('header.change_password'), run: () => { showChangePassword.value = true } },
  { key: 'notifications', icon: 'bell', label: t('header.desktop_notifications'), run: () => { showNotifications.value = true } },
  { key: 'signout', icon: 'arrow-right-from-bracket', label: t('header.sign_out'), detail: adminEmail.value, danger: true, run: () => signOutAndLeave(logout, router) },
])

// Pages leave room for the dock while it shows (style.css, .has-dock).
const docked = (on) => { if (typeof document !== 'undefined') document.documentElement.classList.toggle('has-dock', on) }
watch(shown, docked, { immediate: true })

/* ---- The dock's size: icons as large as the screen's height allows ---- */
const rail = ref(null)
const panel = ref(null)
const fit = reactive({ base: DOCK.MAX, peak: DOCK.MAX * 2, gap: 8 })
const cramped = ref(false)
const itemCount = computed(() => groups.value.reduce((n, g) => n + g.items.length, 0) + actions.value.length)
// One divider between the groups of sections, one before the account.
const dividerCount = computed(() => groups.value.length)
let reduceMotion = null

function refit() {
  const el = rail.value
  if (!el) return
  const available = el.clientHeight - 24
  const next = fitDock({ items: itemCount.value, dividers: dividerCount.value, available, still: Boolean(reduceMotion?.matches) })
  Object.assign(fit, next)
  cramped.value = restHeight({ items: itemCount.value, dividers: dividerCount.value, base: next.base }) > available
  sizes.clear()
  for (const item of items()) item.style.removeProperty('--size')
  panel.value?.style.removeProperty('--dock-reach')
  kick()
}

const panelStyle = computed(() => ({
  '--dock-base': `${fit.base}px`,
  '--dock-gap': `${fit.gap}px`,
  '--dock-inset': `${(DOCK.WIDTH - fit.base) / 2}px`,
}))

/* ---- Magnification: each icon springs toward the size the pointer asks for ---- */
// The reference dock's spring: light, stiff, overdamped, so an icon settles
// without wobbling.
const SPRING = { mass: 0.1, stiffness: 150, damping: 12 }
const STEP = 1 / 240
const sizes = new Map()
let pointerY = Infinity
let focused = null
let raf = 0
let last = 0

const items = () => (panel.value ? [...panel.value.querySelectorAll('[data-dock-item]')] : [])
const centreOf = (el) => { const r = el.getBoundingClientRect(); return r.top + r.height / 2 }

function frame(now) {
  const dt = Math.min(0.05, last ? (now - last) / 1000 : 1 / 60)
  last = now
  const list = items()
  // Read every position first, then write every size: one layout a frame.
  const y = Number.isFinite(pointerY) ? pointerY : focused ? centreOf(focused) : Infinity
  const targets = list.map((el) => swell(y - centreOf(el), fit))
  let moving = false
  let reach = 0
  list.forEach((el, i) => {
    const s = sizes.get(el) || { x: fit.base, v: 0 }
    const target = targets[i]
    const steps = Math.max(1, Math.ceil(dt / STEP))
    const h = dt / steps
    for (let n = 0; n < steps; n++) {
      const a = (-SPRING.stiffness * (s.x - target) - SPRING.damping * s.v) / SPRING.mass
      s.v += a * h
      s.x += s.v * h
    }
    if (Math.abs(s.x - target) < 0.05 && Math.abs(s.v) < 0.5) { s.x = target; s.v = 0 } else moving = true
    sizes.set(el, s)
    el.style.setProperty('--size', `${s.x.toFixed(2)}px`)
    reach = Math.max(reach, s.x)
  })
  // The dock is as wide as its largest icon, so a swollen icon stays inside.
  panel.value?.style.setProperty('--dock-reach', `${Math.max(reach, fit.base).toFixed(2)}px`)
  if (moving) raf = requestAnimationFrame(frame)
  else { raf = 0; last = 0 }
}
function kick() { if (!raf && typeof requestAnimationFrame !== 'undefined') raf = requestAnimationFrame(frame) }

/* ---- The pointer: magnification and the spotlight ---- */
function onMove(e) {
  if (e.pointerType === 'touch') return
  pointerY = e.clientY
  const p = panel.value
  const r = p.getBoundingClientRect()
  p.style.setProperty('--sx', `${e.clientX - r.left}px`)
  p.style.setProperty('--sy', `${e.clientY - r.top}px`)
  p.style.setProperty('--spot', '1')
  const chip = e.target.closest?.('[data-dock-item]')
  if (chip) {
    const c = chip.getBoundingClientRect()
    chip.style.setProperty('--cx', `${e.clientX - c.left}px`)
    chip.style.setProperty('--cy', `${e.clientY - c.top}px`)
  }
  kick()
}
function onLeave() {
  pointerY = Infinity
  panel.value?.style.setProperty('--spot', '0')
  kick()
}
// Moving through the dock with the keyboard swells the focused icon too.
function onFocusIn(e) {
  const el = e.target.closest?.('[data-dock-item]')
  focused = el && el.matches(':focus-visible') ? el : null
  kick()
}
function onFocusOut(e) {
  if (!panel.value?.contains(e.relatedTarget)) { focused = null; kick() }
}

let observer = null
watch([itemCount, dividerCount, shown], () => nextTick(refit))
watch(rail, (el, old) => {
  if (old) observer?.unobserve(old)
  if (el) { observer?.observe(el); refit() }
})
onMounted(() => {
  reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)') || null
  reduceMotion?.addEventListener?.('change', refit)
  observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(refit) : null
  if (rail.value) observer?.observe(rail.value)
  refit()
})

/* ---- The phone Menu ---- */
const open = ref(false)
const menuButton = ref(null)
const menuPanel = ref(null)
// Each row's place, for the entrance: rows rise in from the bottom up,
// nearest the Menu button first.
const rowIndex = computed(() => {
  const index = {}
  let i = 0
  for (const g of groups.value) for (const s of g.items) index[s.key] = i++
  index.account = i
  for (const a of actions.value) index[a.key] = i++
  return index
})
const rowCount = computed(() => itemCount.value)

watch(() => route.fullPath, () => { open.value = false })
watch(shown, (v) => { if (!v) open.value = false })
watch(open, async (v) => {
  if (!v) return
  await nextTick()
  menuPanel.value?.querySelector('[aria-current="page"], a, button')?.focus()
})
function onKey(e) {
  if (e.key === 'Escape' && open.value) { open.value = false; menuButton.value?.focus() }
}
onMounted(() => document.addEventListener('keydown', onKey))

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKey)
  reduceMotion?.removeEventListener?.('change', refit)
  observer?.disconnect()
  if (raf) cancelAnimationFrame(raf)
  docked(false)
})
</script>

<style scoped>
/* Which of the two shows: the dock where there is a mouse and room, the Menu
   everywhere else. The same query gives pages their room (style.css). */
.dock-rail { display: none; }
@media (min-width: 768px) and (hover: hover) and (pointer: fine) {
  .dock-rail { display: flex; }
  .dock-menu-button, .dock-menu { display: none; }
}

/* Every colour below is one of the theme's page tokens (the same ones the
   portal's cards and lists use), so the navigation is never a colour apart
   from the page around it, in any theme. */

/* ---- The dock ---- */
.dock-rail {
  position: fixed;
  z-index: 40;
  left: 12px;
  top: 0;
  bottom: var(--lang-dock);
  width: 60px;
  align-items: center;
  pointer-events: none;
}
.dock-panel {
  pointer-events: auto;
  position: relative;
  /* As wide as the largest icon (--dock-reach, set as they swell), with the
     same margin either side: 60px at rest. */
  width: calc(var(--dock-reach, var(--dock-base)) + 2 * var(--dock-inset));
  max-height: calc(100% - 24px);
  display: flex;
  flex-direction: column;
  gap: var(--dock-gap);
  padding: 10px 0 10px calc(var(--dock-inset) - 1px);
  border-radius: 22px;
  background: var(--surface);
  border: 1px solid var(--border);
  box-shadow: 0 12px 32px -16px var(--shadow-color);
}
/* A screen too short even for the smallest icons: the dock scrolls. */
.dock-panel--scroll { overflow-y: auto; scrollbar-width: none; }
/* On a dark page a shadow shows nothing: a firmer edge instead. */
[data-scheme="dark"] .dock-panel { box-shadow: none; border-color: var(--border-strong); }

/* The spotlight: a soft wash of the theme's primary under the pointer. */
.dock-panel::before {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  background: radial-gradient(150px circle at var(--sx, 50%) var(--sy, 50%), color-mix(in srgb, var(--primary) 9%, transparent), transparent 70%);
  opacity: var(--spot, 0);
  transition: opacity 0.35s ease;
  pointer-events: none;
}

.dock-stack { display: flex; flex-direction: column; gap: var(--dock-gap); }
.dock-divider {
  width: calc(var(--dock-base) * 0.7);
  height: 1px;
  margin-left: calc(var(--dock-base) * 0.15);
  background: var(--border);
  flex-shrink: 0;
}

.dock-item {
  position: relative;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  width: var(--size, var(--dock-base));
  height: var(--size, var(--dock-base));
  border-radius: 9999px;
  background: var(--surface-subtle);
  color: var(--text-secondary);
  transition: background-color 0.15s ease, color 0.15s ease;
}
.dock-item:hover { background: var(--surface-hover); color: var(--text-primary); }
.dock-item[aria-current="page"] { background: var(--primary-soft); color: var(--text-link); }
.dock-item--danger:hover { background: var(--error-soft); color: var(--error); }
.dock-item:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--surface), 0 0 0 4px var(--focus-ring);
}
/* The light again, a little stronger, on the icon under the pointer. */
.dock-item::before {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  background: radial-gradient(circle at var(--cx, 50%) var(--cy, 50%), color-mix(in srgb, var(--primary) 14%, transparent), transparent 68%);
  opacity: 0;
  transition: opacity 0.2s ease;
  pointer-events: none;
}
.dock-item:hover::before { opacity: 1; }
.dock-icon {
  position: relative;
  font-size: calc(var(--size, var(--dock-base)) * 0.42);
  line-height: 1;
}
/* You are here: a short bar at the dock's edge, beside the current section. */
.dock-mark {
  position: absolute;
  left: calc(4px - var(--dock-inset));
  top: 50%;
  width: 3px;
  height: max(12px, 36%);
  transform: translateY(-50%);
  border-radius: 9999px;
  background: var(--primary-ring);
}
.dock-dot { position: absolute; top: 10%; right: 10%; width: 8px; height: 8px; border-radius: 9999px; }

/* The icon's name, just outside the dock; it rides outward as the icon swells. */
.dock-tip {
  position: absolute;
  left: calc(100% + var(--dock-inset) + 8px);
  top: 50%;
  display: flex;
  flex-direction: column;
  padding: 5px 9px;
  border-radius: 8px;
  background: var(--surface-elevated);
  border: 1px solid var(--border);
  color: var(--text-primary);
  font: 600 12px/1.35 var(--font-ui);
  text-align: left;
  white-space: nowrap;
  box-shadow: 0 10px 24px -12px var(--shadow-color);
  opacity: 0;
  transform: translate(-6px, -50%);
  transition: opacity 0.15s ease, transform 0.22s cubic-bezier(0.22, 1, 0.36, 1);
  pointer-events: none;
}
[data-scheme="dark"] .dock-tip { box-shadow: none; border-color: var(--border-strong); }
.dock-tip-detail { font-weight: 400; color: var(--text-secondary); }
.dock-item:hover .dock-tip, .dock-item:focus-visible .dock-tip { opacity: 1; transform: translate(0, -50%); }

/* ---- The phone Menu ---- */
.dock-menu-button {
  position: fixed;
  z-index: 50;
  right: 16px;
  bottom: calc(env(safe-area-inset-bottom) + 6px);
  height: 48px;
}
@media (min-width: 640px) {
  .dock-menu-button { right: 24px; bottom: calc(env(safe-area-inset-bottom) + 8px); height: 52px; }
}
.dock-scrim { position: fixed; inset: 0; z-index: 45; background: var(--scrim-soft); }
.dock-sheet {
  position: fixed;
  z-index: 50;
  right: 16px;
  bottom: calc(var(--lang-dock) + 8px);
  width: min(18rem, calc(100vw - 32px));
  max-height: calc(100dvh - var(--lang-dock) - 24px);
  overflow-y: auto;
  padding: 8px;
  border-radius: 20px;
  background: var(--surface);
  border: 1px solid var(--border);
  box-shadow: 0 24px 48px -20px var(--shadow-color);
}
@media (min-width: 640px) { .dock-sheet { right: 24px; } }
[data-scheme="dark"] .dock-sheet { box-shadow: none; border-color: var(--border-strong); }
.dock-sheet-group { margin-top: 6px; padding-top: 6px; border-top: 1px solid var(--border); }
.dock-sheet-heading, .dock-sheet-email {
  padding: 8px 12px 4px;
  font: 600 11px/1.3 var(--font-ui);
  color: var(--text-muted);
}
.dock-sheet-heading { margin-top: 6px; padding-top: 10px; border-top: 1px solid var(--border); text-transform: uppercase; letter-spacing: 0.06em; }
.dock-sheet-heading + .dock-sheet-group { margin-top: 0; padding-top: 0; border-top: 0; }
.dock-sheet-email { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 400; }
.dock-row {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 44px;
  padding: 0 12px;
  border-radius: 12px;
  color: var(--text-primary);
  font: 500 15px/1.2 var(--font-ui);
  text-align: left;
  transition: background-color 0.15s ease;
}
.dock-row:hover { background: var(--surface-hover); }
.dock-row[aria-current="page"] { background: var(--primary-soft); color: var(--text-link); }
.dock-row--danger { color: var(--error); }
.dock-row:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
.dock-row-icon { width: 20px; justify-content: center; font-size: 15px; color: var(--text-secondary); }
.dock-row--danger .dock-row-icon, .dock-row[aria-current="page"] .dock-row-icon { color: inherit; }

/* Opening: the panel settles up into place while the rows rise in from the
   bottom, nearest the button first (the reference's stagger). */
.dock-menu-enter-active .dock-scrim, .dock-menu-leave-active .dock-scrim { transition: opacity 0.2s ease; }
.dock-menu-enter-from .dock-scrim, .dock-menu-leave-to .dock-scrim { opacity: 0; }
.dock-menu-enter-active .dock-sheet { transition: opacity 0.18s ease-out, transform 0.32s cubic-bezier(0.22, 1, 0.36, 1); transform-origin: bottom right; }
.dock-menu-leave-active .dock-sheet { transition: opacity 0.16s ease-in, transform 0.16s ease-in; transform-origin: bottom right; }
.dock-menu-enter-from .dock-sheet, .dock-menu-leave-to .dock-sheet { opacity: 0; transform: translateY(8px) scale(0.98); }
.dock-menu-enter-active .dock-row, .dock-menu-enter-active .dock-sheet-heading, .dock-menu-enter-active .dock-sheet-email {
  transition: opacity 0.24s ease-out, transform 0.3s cubic-bezier(0.22, 1, 0.36, 1);
  transition-delay: calc((var(--n) - 1 - var(--i)) * 22ms);
}
.dock-menu-enter-from .dock-row, .dock-menu-enter-from .dock-sheet-heading, .dock-menu-enter-from .dock-sheet-email { opacity: 0; transform: translateY(10px); }
</style>
