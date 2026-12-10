// Switching the inbox between channels and views without a wait
// (src/modules/inbox/listCache.js): what is shown the instant a filter
// changes, before the server answers. The rule that matters: a preview is
// only ever the true top of the list asked for, never a guess.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createListCache, narrows, rowFits, filterKey } from '../src/modules/inbox/listCache.js'

const PAGE = 60
const F = (over = {}) => ({ channel: 'all', view: 'open', label: null, leadStatus: null, q: '', ...over })

// A firm's inbox: 400 conversations over three channels, newest first, with
// everything a filter can ask about varied independently of the others.
function inbox() {
  const rows = []
  for (let i = 0; i < 400; i++) {
    const channel = ['web', 'whatsapp', 'sms', 'whatsapp', 'web'][i % 5]
    const closed = i % 7 === 3
    rows.push({
      key: `${channel === 'whatsapp' ? 'wa' : channel}-${i}`, channel, id: i, at: 1_000_000 - i,
      closed, waiting: !closed && i % 3 === 0, mine: i % 5 === 2 || i % 9 === 0,
      labels: channel === 'whatsapp' && i % 4 === 1 ? [{ id: 9, name: 'Urgente' }] : [],
      lead: channel === 'web' ? { status: i % 2 ? 'new' : 'contacted' } : null,
      text: i % 11 === 0 ? 'asilo' : 'otro',
    })
  }
  return rows
}
// The server's own rules, written out here on their own (server/inbox/list.js):
// the page it would answer with for these filters.
function served(all, f) {
  const fits = (r) => {
    if (f.channel !== 'all' && r.channel !== f.channel) return false
    if (f.label != null && !(r.channel === 'whatsapp' && r.labels.some((l) => l.id === f.label))) return false
    if (f.q) return r.text.includes(f.q)
    if (f.leadStatus != null && !(r.channel === 'web' && r.lead.status === f.leadStatus)) return false
    if (f.view === 'closed') return r.closed
    if (f.view === 'unread') return !r.closed && r.waiting
    // Whose it is: something the server knows and a row here is not asked.
    if (f.view === 'mine') return !r.closed && r.mine
    return !r.closed
  }
  const list = all.filter(fits)
  return { rows: list.slice(0, PAGE), next: list.length > PAGE ? { before: 'x', key: list[PAGE - 1].key } : null, full: list }
}
const keys = (rows) => rows.map((r) => r.key)

test('switching to a channel shows its conversations at once, from the list already on screen', () => {
  const all = inbox()
  const cache = createListCache()
  const page = served(all, F())
  cache.put(F(), page)
  for (const channel of ['whatsapp', 'sms', 'web']) {
    const now = cache.instant(F({ channel }), { filter: F(), rows: page.rows, next: page.next, whole: false })
    const truth = served(all, F({ channel })).rows
    assert.ok(now.rows.length >= 10, `${channel}: something to look at (${now.rows.length})`)
    assert.ok(now.rows.every((r) => r.channel === channel), `${channel}: nobody else's rows`)
    assert.deepEqual(keys(now.rows), keys(truth).slice(0, now.rows.length), `${channel}: the true top of that list, in order`)
    // It does not claim to be the list: no count of the whole, no "older" to load.
    assert.deepEqual([now.exact, now.whole, now.next], [false, false, null])
  }
})

test('a list read before comes back exactly as it was, with where its older pages start', () => {
  const all = inbox()
  const cache = createListCache()
  const whatsapp = served(all, F({ channel: 'whatsapp' }))
  cache.put(F(), served(all, F()))
  cache.put(F({ channel: 'whatsapp' }), whatsapp)
  // On the Texts list now, going back to WhatsApp: the page itself, not a cut of the mixed list.
  const texts = served(all, F({ channel: 'sms' }))
  const back = cache.instant(F({ channel: 'whatsapp' }), { filter: F({ channel: 'sms' }), rows: texts.rows, next: texts.next, whole: false })
  assert.deepEqual(keys(back.rows), keys(whatsapp.rows))
  assert.equal(back.rows.length, PAGE)
  assert.deepEqual([back.exact, back.next], [true, whatsapp.next])
  // A newer reading replaces the older one.
  cache.put(F({ channel: 'whatsapp' }), { rows: whatsapp.rows.slice(1), next: null })
  const again = cache.instant(F({ channel: 'whatsapp' }), null)
  assert.deepEqual([again.rows.length, again.next, again.whole], [PAGE - 1, null, true])
})

test('a list kept since this morning is put right, at the top, by the list on screen now', () => {
  // This morning: the WhatsApp list was read and kept.
  const morning = inbox()
  const cache = createListCache()
  cache.put(F({ channel: 'whatsapp' }), served(morning, F({ channel: 'whatsapp' })))
  const wasTop = served(morning, F({ channel: 'whatsapp' })).rows.slice(0, 3).map((r) => r.key)
  // Since then: the chat that was on top was closed, an old chat got a new message, and a new person wrote.
  const closedKey = wasTop[0]
  const old = morning.filter((r) => r.channel === 'whatsapp' && !r.closed)[100]
  const noon = morning
    .map((r) => (r.key === closedKey ? { ...r, closed: true, waiting: false } : r.key === old.key ? { ...r, at: 2_000_001 } : r))
    .concat([{ key: 'wa-9001', channel: 'whatsapp', id: 9001, at: 2_000_002, closed: false, waiting: true, labels: [], lead: null, text: 'otro' }])
    .sort((a, b) => b.at - a.at)
  // She has been on "All" (re-read every few seconds) and goes back to WhatsApp.
  const all = served(noon, F())
  const now = cache.instant(F({ channel: 'whatsapp' }), { filter: F(), rows: all.rows, next: all.next, whole: false })
  const truth = served(noon, F({ channel: 'whatsapp' })).rows
  assert.deepEqual(keys(now.rows).slice(0, 2), ['wa-9001', old.key], 'the new chat and the one that moved are on top')
  assert.ok(!keys(now.rows).includes(closedKey), 'the closed chat is not shown as open')
  assert.equal(new Set(keys(now.rows)).size, now.rows.length, 'nobody twice')
  // Down to the last row on screen it is the truth; and the kept page fills in below.
  const onScreen = all.rows.filter((r) => r.channel === 'whatsapp').length
  assert.deepEqual(keys(now.rows).slice(0, onScreen), keys(truth).slice(0, onScreen))
  assert.ok(now.rows.length > onScreen + 20, `more than the screen alone could show (${now.rows.length} against ${onScreen})`)
  assert.ok(now.next, 'and its older pages can still be asked for')
  // Kept alone, with nothing on screen to correct it, it is the morning's page.
  assert.equal(cache.instant(F({ channel: 'whatsapp' }), null).rows[0].key, closedKey)
  // When the whole of a list is on screen, that is what is shown, not the kept page.
  const few = noon.filter((r) => r.at > 1_999_990 || (r.channel === 'sms' && r.id < 40))
  const small = served(few, F())
  cache.put(F({ channel: 'sms' }), served(morning, F({ channel: 'sms' })))
  const texts = cache.instant(F({ channel: 'sms' }), { filter: F(), rows: small.rows, next: small.next, whole: true })
  assert.deepEqual([keys(texts.rows), texts.whole, texts.next], [keys(served(few, F({ channel: 'sms' })).full), true, null])
})

test('whatever it shows early is the true top of the list asked for, for every pair of filters', () => {
  const all = inbox()
  const choices = []
  for (const channel of ['all', 'web', 'whatsapp', 'sms']) {
    for (const view of ['open', 'unread', 'mine', 'closed']) {
      choices.push(F({ channel, view }))
      if (channel === 'whatsapp') choices.push(F({ channel, view, label: 9 }))
      if (channel === 'web') choices.push(F({ channel, view, leadStatus: 'new' }))
    }
    choices.push(F({ channel, q: 'asilo' }), F({ channel, q: 'otro' }))
  }
  let previews = 0
  for (const from of choices) {
    const page = served(all, from)
    for (const to of choices) {
      if (filterKey(to) === filterKey(from)) continue
      const now = createListCache().instant(to, { filter: from, rows: page.rows, next: page.next, whole: !page.next })
      // Whose a conversation is cannot be read off a row: "mine" is only ever cut down from "mine".
      if (to.view === 'mine' && !to.q && from.view !== 'mine') { assert.equal(now, null, `mine is never guessed at: ${JSON.stringify(from)}`); continue }
      if (!now) continue
      previews++
      const truth = served(all, to)
      assert.deepEqual(keys(now.rows), keys(truth.full).slice(0, now.rows.length), `${JSON.stringify(from)} → ${JSON.stringify(to)}`)
      // Said to be the whole list only when it is.
      if (now.whole) assert.equal(now.rows.length, truth.full.length, `whole: ${JSON.stringify(from)} → ${JSON.stringify(to)}`)
    }
  }
  assert.ok(previews >= 40, `the pairs that can be previewed were (${previews})`)
})

test('it shows nothing rather than the wrong list when the one on screen cannot say', () => {
  const all = inbox()
  const open = served(all, F())
  const shown = (filter, page) => ({ filter, rows: page.rows, next: page.next, whole: !page.next })
  const cache = createListCache()
  // Closed conversations are not among the open ones.
  assert.equal(cache.instant(F({ view: 'closed' }), shown(F(), open)), null)
  // Website messages are not among the WhatsApp chats.
  assert.equal(cache.instant(F({ channel: 'web' }), shown(F({ channel: 'whatsapp' }), served(all, F({ channel: 'whatsapp' })))), null)
  // Every channel is more than one channel's list.
  assert.equal(cache.instant(F(), shown(F({ channel: 'sms' }), served(all, F({ channel: 'sms' })))), null)
  // A search is not the plain list, nor another search.
  assert.equal(cache.instant(F({ q: 'asilo' }), shown(F(), open)), null)
  assert.equal(cache.instant(F({ q: 'otro' }), shown(F({ q: 'asilo' }), served(all, F({ q: 'asilo' })))), null)
  assert.equal(cache.instant(F(), shown(F({ q: 'asilo' }), served(all, F({ q: 'asilo' })))), null)
  // Dropping a label widens the list.
  assert.equal(cache.instant(F({ channel: 'whatsapp' }), shown(F({ channel: 'whatsapp', label: 9 }), served(all, F({ channel: 'whatsapp', label: 9 })))), null)
  // And with nothing on screen at all.
  assert.equal(cache.instant(F({ channel: 'web' }), null), null)
})

test('a search is narrowed by channel but never kept', () => {
  const all = inbox()
  const cache = createListCache()
  const found = served(all, F({ q: 'asilo' }))
  cache.put(F({ q: 'asilo' }), found)
  assert.equal(cache.size(), 0)
  const now = cache.instant(F({ channel: 'web', q: 'asilo' }), { filter: F({ q: 'asilo' }), rows: found.rows, next: found.next, whole: !found.next })
  assert.ok(now.rows.length > 0 && now.rows.every((r) => r.channel === 'web'))
  // The search found open and closed alike, and the narrowing keeps both.
  assert.ok(now.rows.some((r) => r.closed) && now.rows.some((r) => !r.closed))
  assert.equal(now.whole, true, 'the whole search was on screen, so this is the whole of it for that channel')
})

test('while a search is being typed, what the letters so far found stays up; another word does not', () => {
  const all = inbox()
  const cache = createListCache()
  const found = served(all, F({ q: 'asil' }))
  const shown = { filter: F({ q: 'asil' }), rows: found.rows, next: found.next, whole: !found.next }
  // One more letter, or one fewer: the same rows, not yet called the answer.
  for (const q of ['asilo', 'asi', 'ASILO']) {
    const now = cache.instant(F({ q }), shown)
    assert.deepEqual(keys(now.rows), keys(found.rows), q)
    assert.deepEqual([now.exact, now.whole, now.next], [false, false, null], q)
  }
  // A different word, another channel's search, or another label: nothing of this one's.
  assert.equal(cache.instant(F({ q: 'otro' }), shown), null)
  assert.equal(cache.instant(F({ q: 'asilo', channel: 'web' }), { ...shown, filter: F({ q: 'asil', channel: 'whatsapp' }) }), null)
  assert.equal(cache.instant(F({ q: 'asilo', channel: 'whatsapp', label: 9 }), { ...shown, filter: F({ q: 'asil', channel: 'whatsapp' }) }), null)
  // A label chosen mid-search narrows what that same search found.
  const chats = served(all, F({ q: 'otro', channel: 'whatsapp' }))
  const labelled = cache.instant(F({ q: 'otro', channel: 'whatsapp', label: 9 }), { filter: F({ q: 'otro', channel: 'whatsapp' }), rows: chats.rows, next: chats.next, whole: false })
  assert.ok(labelled.rows.length > 0 && labelled.rows.every((r) => r.labels.some((l) => l.id === 9)))
  // The plain list is never passed off as what a search found.
  const open = served(all, F())
  assert.equal(cache.instant(F({ q: 'asilo' }), { filter: F(), rows: open.rows, next: open.next, whole: false }), null)
})

test('it keeps the lists most recently read and lets the oldest go', () => {
  const cache = createListCache({ max: 3 })
  const page = (n) => ({ rows: [{ key: `web-${n}`, channel: 'web', id: n, closed: false, waiting: false, labels: [], lead: { status: 'new' } }], next: null })
  cache.put(F({ channel: 'web' }), page(1))
  cache.put(F({ channel: 'sms' }), page(2))
  cache.put(F({ channel: 'whatsapp' }), page(3))
  // Read again: it is the newest now.
  cache.put(F({ channel: 'web' }), page(4))
  cache.put(F({ view: 'closed' }), page(5))
  assert.equal(cache.size(), 3)
  assert.equal(cache.instant(F({ channel: 'sms' }), null), null, 'the oldest was let go')
  assert.equal(cache.instant(F({ channel: 'web' }), null).rows[0].id, 4)
  cache.clear()
  assert.equal(cache.instant(F({ channel: 'web' }), null), null)
})

test('the rules on their own', () => {
  const chat = { channel: 'whatsapp', closed: false, waiting: true, labels: [{ id: 2 }], lead: null }
  assert.equal(rowFits(chat, F({ channel: 'whatsapp', view: 'unread', label: 2 })), true)
  assert.equal(rowFits(chat, F({ channel: 'whatsapp', label: 3 })), false)
  assert.equal(rowFits({ ...chat, closed: true }, F({ view: 'unread' })), false)
  assert.equal(rowFits({ ...chat, closed: true }, F({ view: 'closed' })), true)
  assert.equal(narrows(F(), F({ channel: 'sms', view: 'unread' })), true)
  assert.equal(narrows(F({ view: 'unread' }), F()), false)
  assert.equal(narrows(F(), F({ view: 'mine' })), false)
})
