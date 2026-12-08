// The Office Manager role in the portal: the header links, the screens the
// router lets the account open, and the Updates it is shown, all driven by
// the capabilities the server gives the role (server/auth/capabilities.js).
// The API refuses the rest on its own (server/officeManager.test.js).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { routes } from '../src/router/routes.js'
import { visibleSections } from '../src/components/portal/sectionLinks.js'
import { UPDATES, visibleUpdates } from '../src/data/updates.js'
import { resolveCapabilities } from '../../server/auth/capabilities.js'

const holders = (caps) => (...any) => any.some((c) => caps.has(c))
const office = holders(resolveCapabilities({ role: 'office_manager' }))
const reception = holders(resolveCapabilities({ role: 'receptionist' }))

// Every named screen and whether the router lets the account stay on it
// (the guard in src/router/index.js: each matched level's capability).
function openable(canAny) {
  const allowed = (meta) => !meta?.capability || canAny(...[].concat(meta.capability))
  const out = []
  for (const r of routes) {
    if (!r.meta?.requiresAuth) continue
    for (const leaf of r.children?.length ? r.children : [r]) {
      if (leaf.name && allowed(r.meta) && allowed(leaf.meta)) out.push(leaf.name)
    }
  }
  return out.sort()
}

// WhatsApp is no longer a section of its own: its chats are in the one inbox
// (the 'messages' section), with website messages and texts.
test('an Office Manager gets the Inbox and Calls in the header, and nothing else', () => {
  assert.deepEqual(visibleSections('home', office).map((s) => s.key), ['updates', 'messages', 'calls'])
})

test('the inbox is one place for three channels: an account with any one of them has it', () => {
  const paralegal = holders(resolveCapabilities({ role: 'billing_paralegal' }))
  // No website messages, but WhatsApp and texts: the Inbox is theirs too.
  assert.equal(paralegal('crm.view'), false)
  assert.ok(visibleSections('home', paralegal).some((s) => s.key === 'messages'))
  assert.ok(openable(paralegal).includes('Inbox'))
  for (const one of ['crm.view', 'whatsapp.view', 'sms.view']) {
    const only = holders(new Set([one]))
    assert.ok(visibleSections('home', only).some((s) => s.key === 'messages') && openable(only).includes('Inbox'), one)
  }
  const none = holders(new Set(['billing.status']))
  assert.ok(!visibleSections('home', none).some((s) => s.key === 'messages') && !openable(none).includes('Inbox'))
})

test('the old WhatsApp address still works: it opens the chat in the inbox', () => {
  const old = routes.find((r) => r.name === 'WhatsApp')
  assert.deepEqual(old.redirect({ params: { id: '42' } }), { name: 'Inbox', query: { wa: '42' } })
  assert.deepEqual(old.redirect({ params: {} }), { name: 'Inbox', query: {} })
})

test('an Office Manager can open the inbox and call screens, and no billing or administrator screen', () => {
  const names = openable(office)
  for (const n of ['Inbox', 'Calls', 'Home', 'Updates']) assert.ok(names.includes(n), `${n} opens`)
  for (const n of names) assert.ok(!n.startsWith('Billing'), `${n}: no billing`)
  for (const n of ['Team', 'Activity', 'Integrations', 'Automation', 'TestChannel']) assert.ok(!names.includes(n), `${n} stays closed`)
})

test('the receptionist portal is unchanged by the new role', () => {
  assert.deepEqual(visibleSections('home', reception).map((s) => s.key), ['updates', 'messages', 'calls'])
  assert.deepEqual(openable(reception), openable(office), 'the same screens; what differs is inside them')
})

test('the Office Manager update is shown to the administrator alone', () => {
  const entry = UPDATES.find((u) => u.id === 'office-manager-role')
  assert.ok(entry)
  assert.equal(visibleUpdates([entry], holders(resolveCapabilities({ role: 'admin' }))).length, 1)
  for (const role of ['office_manager', 'receptionist', 'front_desk', 'billing_paralegal', 'staff']) {
    assert.equal(visibleUpdates([entry], holders(resolveCapabilities({ role }))).length, 0, role)
  }
})
