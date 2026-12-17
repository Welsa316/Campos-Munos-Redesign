// The rules behind the portal's navigation (PortalDock.vue: the dock on the
// left on a desktop, the Menu panel on a phone), apart from the component so
// they are tested: which sections an account sees, which one it is on, what
// a screen reader hears for each, in English or Spanish, and how large the
// dock may draw its icons on a given screen. Tested in
// admin/test/sectionLinks.test.js.
import { makeTranslate } from '../../i18n/translator.js'
import { PORTAL } from '../../i18n/portal.js'

const translate = makeTranslate(PORTAL)

export const SECTIONS = [
  { key: 'home', label: 'Home', icon: 'house', to: { name: 'Home' }, any: [] },
  // What changed, for everyone (each sees the entries for what they can open).
  { key: 'updates', label: 'Updates', icon: 'bullhorn', to: { name: 'Updates' }, any: [] },
  // One inbox for every channel: website messages, WhatsApp chats and texts.
  { key: 'messages', label: 'Inbox', icon: 'inbox', to: { name: 'Inbox' }, any: ['crm.view', 'whatsapp.view', 'sms.view'] },
  // The router moves an account without billing.view to the first billing
  // tab it may open.
  { key: 'billing', label: 'Billing', icon: 'file-invoice-dollar', to: { name: 'BillingOverview' }, any: ['billing.view', 'billing.status', 'whatsapp.contacts'] },
  { key: 'calls', label: 'Calls', icon: 'phone-volume', to: { name: 'Calls' }, any: ['calls.view'] },
  // Administrators only: connecting RingCentral, accounts, the activity log,
  // test forms.
  { key: 'results', label: 'Results', icon: 'chart-line', to: { name: 'Results' }, any: ['results.view'], admin: true },
  { key: 'integrations', label: 'Integrations', icon: 'plug', to: { name: 'Integrations' }, any: ['integrations.manage'], admin: true },
  { key: 'team', label: 'Team', icon: 'users', to: { name: 'Team' }, any: ['team.manage'], admin: true },
  { key: 'activity', label: 'Activity', icon: 'clock-rotate-left', to: { name: 'Activity' }, any: ['activity.view'], admin: true },
  { key: 'test-channel', label: 'Test channel', icon: 'flask', to: { name: 'TestChannel' }, any: ['forms.test'], admin: true },
]

/** The sections this account may open, in order. An empty `any` means everyone. */
export const visibleSections = (canAny) =>
  SECTIONS.filter((s) => !s.any.length || canAny(...s.any))

/**
 * The same sections in the groups the navigation draws apart: everyone's,
 * then the administrator's own. A group the account has nothing in is left out.
 */
export const sectionGroups = (canAny) => {
  const visible = visibleSections(canAny)
  return [
    { key: 'work', items: visible.filter((s) => !s.admin) },
    { key: 'admin', items: visible.filter((s) => s.admin) },
  ].filter((g) => g.items.length)
}

// Screens that belong to a section without having a place of their own:
// Automation is reached from Integrations.
const PART_OF = { automation: 'integrations' }

/**
 * The section a route belongs to (its module, from the route table), or ''
 * on a screen outside the portal's sections (sign-in, no access, not found),
 * where no navigation shows.
 */
export const sectionOf = (route) => {
  const matched = route?.matched || []
  if (!matched.some((r) => r.meta?.requiresAuth)) return ''
  const module = matched.find((r) => r.meta?.module)?.meta.module || ''
  return PART_OF[module] || module
}

/** A section's name in lang (English by default: the label above). */
export const sectionLabel = (s, lang = 'en') => (lang === 'en' ? s.label : translate(lang, `section.${s.key}`))

/**
 * What a screen reader hears for a link. The accessible name comes from
 * aria-label, which replaces the link's text, so "new" has to be in it.
 */
export const linkName = (s, updatesNew, lang = 'en') => {
  const label = sectionLabel(s, lang)
  return s.key === 'updates' && updatesNew ? translate(lang, 'nav.link_new', { label }) : label
}

// The dock's geometry. Icons rest at `base` and swell to `peak` under the
// pointer, falling off over RANGE pixels either side (the macOS dock's
// feel, kept gentle: half as big again at the pointer). An administrator's
// dock holds thirteen icons, which at full size would not fit a laptop's
// height, so the dock shrinks the icons, then the swell, until the dock at
// its tallest fits.
export const DOCK = Object.freeze({ RANGE: 150, PAD: 10, MAX: 40, MIN: 26, WIDTH: 60 })

const gapFor = (base) => Math.round(base / 5)

/** The dock's height at rest: icons, the gaps between them, and dividers. */
export const restHeight = ({ items, dividers, base, gap = gapFor(base) }) =>
  2 * DOCK.PAD + items * base + Math.max(0, items - 1) * gap + dividers * (1 + gap)

/** The most the icons can add at once: the pointer on one, its neighbours swelling less. */
export const maxGrowth = ({ items, base, peak, gap = gapFor(base) }) => {
  let sum = 0
  for (let k = -(items - 1); k <= items - 1; k++) sum += Math.max(0, 1 - Math.abs(k) * (base + gap) / DOCK.RANGE)
  return (peak - base) * Math.min(sum, items)
}

/**
 * The icon sizes for a dock of `items` icons and `dividers` dividers in
 * `available` pixels of height: { base, peak, gap }. Prefers full-size
 * icons that swell by half; then smaller icons; then a smaller swell; at the very
 * least the smallest icons, still, which the dock then scrolls. With
 * `still` (the person asked for reduced motion) icons never swell, so they
 * keep the largest size that fits at rest.
 */
export const fitDock = ({ items, dividers = 0, available, still = false }) => {
  if (still) {
    for (let base = DOCK.MAX; base > DOCK.MIN; base -= 2) {
      if (restHeight({ items, dividers, base }) <= available) return { base, peak: base, gap: gapFor(base) }
    }
    return { base: DOCK.MIN, peak: DOCK.MIN, gap: gapFor(DOCK.MIN) }
  }
  const fits = (base, ratio) => {
    const peak = Math.round(base * ratio)
    return restHeight({ items, dividers, base }) + maxGrowth({ items, base, peak }) <= available ? { base, peak, gap: gapFor(base) } : null
  }
  // Each smaller swell carries on from the icon size the last one stopped
  // at, so with less room the icons at rest never grow back.
  const STAGES = [{ ratio: 1.5, from: DOCK.MAX, to: DOCK.MIN + 6 }, { ratio: 1.35, from: DOCK.MIN + 6, to: DOCK.MIN }, { ratio: 1.2, from: DOCK.MIN, to: DOCK.MIN }]
  for (const { ratio, from, to } of STAGES) {
    for (let base = from; base >= to; base -= 2) {
      const fit = fits(base, ratio)
      if (fit) return fit
    }
  }
  return { base: DOCK.MIN, peak: DOCK.MIN, gap: gapFor(DOCK.MIN) }
}

/** The size an icon swells to with the pointer `distance` pixels from its centre. */
export const swell = (distance, { base, peak }) => {
  const d = Math.abs(distance)
  if (!Number.isFinite(d) || d >= DOCK.RANGE) return base
  return base + (peak - base) * (1 - d / DOCK.RANGE)
}
