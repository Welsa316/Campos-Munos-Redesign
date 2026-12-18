// The portal's navigation (src/components/portal/PortalDock.vue and the rules
// in sectionLinks.js): which sections an account is offered, which one it
// is shown to be on, what a screen reader hears, and that the dock's icons,
// swelling under the pointer, always fit the screen they are on.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { renderVue, textOf } from './support/renderVue.js'
import {
  linkName, visibleSections, sectionGroups, sectionOf, SECTIONS,
  fitDock, swell, restHeight, maxGrowth, DOCK,
} from '../src/components/portal/sectionLinks.js'
import { usePortalLang } from '../src/composables/usePortalLang.js'
import { resolveCapabilities } from '../../server/auth/capabilities.js'

const holders = (caps) => (...any) => any.some((c) => caps.has(c))

test('the Updates link is read as "Updates, new" while something is new', () => {
  const updates = SECTIONS.find((s) => s.key === 'updates')
  const calls = SECTIONS.find((s) => s.key === 'calls')
  assert.equal(linkName(updates, true), 'Updates, new')
  assert.equal(linkName(updates, false), 'Updates')
  assert.equal(linkName(calls, true), 'Calls', 'only Updates says new')
})

test('an account is offered only what it may open, the section it is on included', () => {
  const canAny = holders(new Set(['calls.view']))
  assert.deepEqual(visibleSections(canAny).map((s) => s.key), ['home', 'updates', 'calls'])
})

test("the administrator's own sections are drawn apart, and only for an administrator", () => {
  const admin = sectionGroups(holders(resolveCapabilities({ role: 'admin' })))
  assert.deepEqual(admin.map((g) => g.key), ['work', 'admin'])
  assert.deepEqual(admin[1].items.map((s) => s.key), ['results', 'integrations', 'team', 'activity', 'test-channel'])
  const reception = sectionGroups(holders(resolveCapabilities({ role: 'receptionist' })))
  assert.deepEqual(reception.map((g) => g.key), ['work'], 'no empty administrator group')
})

test('the section a page belongs to: billing tabs are Billing, Automation is Integrations, sign-in is none', () => {
  const at = (...metas) => sectionOf({ matched: metas.map((meta) => ({ meta })) })
  assert.equal(at({ requiresAuth: true, module: 'billing' }, { capability: 'billing.status' }), 'billing')
  assert.equal(at({ requiresAuth: true, module: 'automation' }), 'integrations')
  assert.equal(at({ requiresAuth: true, module: 'calls' }), 'calls')
  assert.equal(at({ title: 'Sign in' }), '', 'sign-in: no navigation')
  assert.equal(at({ requiresAuth: true, title: 'No access' }), '', 'no access: nowhere to go')
  assert.equal(sectionOf(undefined), '')
})

test('an icon swells most under the pointer and not at all from 150px away', () => {
  const fit = { base: 40, peak: 80 }
  assert.equal(swell(0, fit), 80)
  assert.equal(swell(75, fit), 60)
  assert.equal(swell(-75, fit), 60, 'above or below alike')
  assert.equal(swell(150, fit), 40)
  assert.equal(swell(400, fit), 40)
  assert.equal(swell(Infinity, fit), 40, 'pointer away: at rest')
})

// Where the icons would be with the pointer on icon `at`, the dock laid out
// the way the browser lays it out (each icon at its swollen size).
function tallest({ items, dividers, base, peak, gap }) {
  let worst = 0
  for (let at = 0; at < items; at++) {
    // Settle the sizes the way the springs do: each frame from the last positions.
    let sizes = Array(items).fill(base)
    for (let round = 0; round < 40; round++) {
      const centres = []
      let y = 0
      sizes.forEach((s) => { centres.push(y + s / 2); y += s + gap })
      sizes = centres.map((c) => swell(centres[at] - c, { base, peak }))
    }
    const height = 2 * DOCK.PAD + sizes.reduce((a, b) => a + b, 0) + (items - 1) * gap + dividers * (1 + gap)
    worst = Math.max(worst, height)
  }
  return worst
}

test("the dock at its tallest, wherever the pointer is, fits the room it chose its icons for", () => {
  for (const [items, dividers] of [[13, 2], [8, 1], [5, 1]]) {
    for (let available = 380; available <= 1000; available += 20) {
      const fit = fitDock({ items, dividers, available })
      if (restHeight({ items, dividers, base: fit.base }) > available) continue // scrolls instead: below
      assert.ok(tallest({ items, dividers, ...fit }) <= available + 0.5, `${items} icons in ${available}px: ${JSON.stringify(fit)}`)
    }
  }
})

test("full-size icons that grow by half where there is room; smaller ones on a laptop; never larger with less room", () => {
  // An administrator: ten sections and three account actions, two dividers.
  assert.deepEqual(fitDock({ items: 13, dividers: 2, available: 808 }), { base: 40, peak: 60, gap: 8 })
  const laptop = fitDock({ items: 13, dividers: 2, available: 676 })
  assert.ok(laptop.base < 40 && laptop.peak > laptop.base, JSON.stringify(laptop))
  // A receptionist's five sections fit at full size on the same laptop.
  assert.deepEqual(fitDock({ items: 8, dividers: 1, available: 676 }), { base: 40, peak: 60, gap: 8 })
  let previous = Infinity
  for (let available = 1000; available >= 300; available -= 10) {
    const { base, peak } = fitDock({ items: 13, dividers: 2, available })
    assert.ok(base <= previous, `${available}px`)
    assert.ok(peak <= base * 1.5, `${available}px: ${base} grows to ${peak}, more than half as big again`)
    previous = base
  }
})

test('with reduced motion nothing swells, and the icons are as large as fit at rest', () => {
  const still = fitDock({ items: 13, dividers: 2, available: 676, still: true })
  assert.equal(still.peak, still.base)
  assert.ok(still.base >= fitDock({ items: 13, dividers: 2, available: 676 }).base, 'no room kept for a swell that never comes')
  assert.ok(restHeight({ items: 13, dividers: 2, base: still.base }) <= 676)
})

test('a screen too short for anything else gets the smallest icons, still', () => {
  const fit = fitDock({ items: 13, dividers: 2, available: 300 })
  assert.deepEqual(fit, { base: DOCK.MIN, peak: DOCK.MIN, gap: Math.round(DOCK.MIN / 5) })
  assert.equal(maxGrowth({ items: 13, base: fit.base, peak: fit.peak }), 0)
})

// What a signed-in person is offered, rendered as the browser gets it.
// Imported once renderVue has set up the browser-only parts it reads.
const { useAuth } = await import('../src/composables/useAuth.js')
const { updateProfile, profile } = useAuth()
const signIn = (role) => updateProfile({ email: `${role}@localhost.test`, role, capabilities: [...resolveCapabilities({ role })] })
after(() => { profile.value = { ...profile.value, capabilities: [] } })

// Four since WhatsApp joined the one Inbox (it was five, with WhatsApp its own section).
test('the dock offers an Office Manager their four sections and marks the one they are on', async () => {
  signIn('office_manager')
  const html = await renderVue('components/portal/PortalDock.vue', { route: 'Calls' })
  const dock = html.slice(0, html.indexOf('dock-menu-button'))
  const links = [...dock.matchAll(/<a [^>]*aria-label="([^"]+)"/g)].map((m) => m[1].replace(', new', ''))
  assert.deepEqual(links, ['Home', 'Updates', 'Inbox', 'Calls'])
  assert.match(dock, /<a [^>]*aria-label="Calls"[^>]*aria-current="page"|<a [^>]*aria-current="page"[^>]*aria-label="Calls"/)
  assert.equal(dock.match(/aria-current="page"/g).length, 1, 'only the current section')
  for (const action of ['Change password', 'Desktop notifications', 'Sign Out']) assert.match(dock, new RegExp(`aria-label="${action}"`))
})

test('the dock reads Spanish when it is chosen, Menu included', async () => {
  signIn('admin')
  const { setLang } = usePortalLang()
  setLang('es')
  try {
    const html = await renderVue('components/portal/PortalDock.vue', { route: 'BillingOverview' })
    assert.match(html, /aria-label="Secciones del portal"/)
    assert.match(html, /aria-label="Secciones de administrador"/)
    assert.match(html, /aria-label="Facturación"[^>]*aria-current="page"|aria-current="page"[^>]*aria-label="Facturación"/)
    assert.match(html, /aria-label="Cerrar sesión"/)
    assert.match(html, /aria-label="Cambiar contraseña"/)
    assert.match(textOf(html), /Menú/)
  } finally {
    setLang('en')
  }
})

test('no navigation on a page outside the sections, or for no one signed in', async () => {
  signIn('admin')
  assert.doesNotMatch(await renderVue('components/portal/PortalDock.vue', { route: 'Login' }), /data-dock/)
  assert.doesNotMatch(await renderVue('components/portal/PortalDock.vue', { route: 'NoAccess' }), /data-dock/)
  assert.match(await renderVue('components/portal/PortalDock.vue', { route: 'Team' }), /data-dock/)
  const { isAuthenticated } = useAuth()
  isAuthenticated.value = false
  try {
    assert.doesNotMatch(await renderVue('components/portal/PortalDock.vue', { route: 'Team' }), /data-dock/)
  } finally {
    isAuthenticated.value = true
  }
})
