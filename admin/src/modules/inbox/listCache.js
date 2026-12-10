// What the inbox can show the instant a filter changes, before the server
// has answered: the list as it was last read for those filters, or failing
// that the rows already on screen that belong in it. The server is always
// asked as well and its answer replaces this; nothing here decides what is
// in a list, it only saves the wait. Tested in test/inboxListCache.test.js.
//
// Filters: { channel: 'all' | 'web' | 'whatsapp' | 'sms', view, label, leadStatus, q }
// (q is the words searched for, '' when not searching).

const time = (at) => new Date(at).getTime()

/** The filters a list was read for, as one key. */
export const filterKey = (f) => [f.channel, f.q ? '' : f.view, f.label ?? '', f.leadStatus ?? '', f.q ?? ''].join('\u0001')

/**
 * Whether a row belongs in the list these filters ask for, by the same
 * rules the server lists with (server/inbox/list.js): a search looks in
 * every view; otherwise open is not closed, unread is open and waiting.
 * "Mine" cannot be told from a row here, so it is never narrowed to.
 */
export function rowFits(row, f) {
  if (f.channel !== 'all' && row.channel !== f.channel) return false
  if (f.label && !(row.channel === 'whatsapp' && (row.labels || []).some((l) => l.id === f.label))) return false
  if (f.q) return true
  if (f.leadStatus && !(row.channel === 'web' && row.lead?.status === f.leadStatus)) return false
  if (f.view === 'closed') return Boolean(row.closed)
  if (row.closed) return false
  if (f.view === 'unread') return Boolean(row.waiting)
  return true
}

/**
 * Whether every row of the list `to` asks for is also in the list `from`
 * was read for, in the same order. Then the rows of a page of `from` that
 * fit `to` are exactly the top of `to`: nothing between them can be missing,
 * because anything that belongs there would have been on that page too.
 */
export function narrows(from, to) {
  if ((from.q || '') !== (to.q || '')) return false
  if (from.channel !== 'all' && from.channel !== to.channel) return false
  if (from.label && from.label !== to.label) return false
  if (to.q) return true
  if (from.leadStatus && from.leadStatus !== to.leadStatus) return false
  return from.view === to.view || (from.view === 'open' && to.view === 'unread')
}

// The same search with letters added or taken away, everything else as it was.
function retypes(from, to) {
  const a = from.q.toLowerCase()
  const b = to.q.toLowerCase()
  return a !== b && (a.includes(b) || b.includes(a)) && from.channel === to.channel && (from.label ?? null) === (to.label ?? null)
}

/**
 * The lists read so far, newest kept. put() after each first page the
 * server answers with; instant() when the filters change.
 */
export function createListCache({ max = 24 } = {}) {
  const lists = new Map()
  return {
    put(filter, { rows, next }) {
      // A search is not kept: every keystroke is another one.
      if (filter.q) return
      const key = filterKey(filter)
      lists.delete(key)
      lists.set(key, { filter: { ...filter }, rows, next: next ?? null, whole: !next })
      while (lists.size > max) lists.delete(lists.keys().next().value)
    },
    /**
     * What to show at once for `to`. shown: the list on screen now,
     * { filter, rows, next, whole } (whole: it is the entire list, not a
     * page or a preview), or null. Returns { rows, next, whole, exact }
     * (exact: this is a page the server gave for these very filters), or
     * null when nothing on hand can say.
     */
    instant(to, shown = null) {
      const kept = lists.get(filterKey(to))
      // What the list on screen, read seconds ago, can say about this one.
      const live = shown?.filter && filterKey(shown.filter) !== filterKey(to) && narrows(shown.filter, to)
        ? { rows: shown.rows.filter((r) => rowFits(r, to)), whole: Boolean(shown.whole), edge: shown.rows.length ? time(shown.rows[shown.rows.length - 1].at) : null }
        : null
      if (kept) {
        if (!live) return { rows: kept.rows, next: kept.next, whole: kept.whole, exact: true }
        // All of it is on screen already: that is the list.
        if (live.whole) return { rows: live.rows, next: null, whole: true, exact: false }
        // The kept page may be hours old; the list on screen holds the true
        // top of this one, down to its own last row. So the top comes from
        // the screen and only what lies below that from the kept page: a
        // conversation that has moved, closed or arrived since is right.
        const have = new Set(live.rows.map((r) => r.key))
        const below = kept.rows.filter((r) => !have.has(r.key) && live.edge !== null && time(r.at) <= live.edge)
        return { rows: [...live.rows, ...below], next: kept.next, whole: kept.whole, exact: true }
      }
      // A search still being typed: what the letters so far found stays up
      // until these answer. One search holds the other (more letters, or
      // fewer), so every row is either still a match or about to be joined
      // by more; a different word altogether gets the spinner instead.
      if (to.q && shown?.filter?.q && retypes(shown.filter, to)) return { rows: shown.rows, next: null, whole: false, exact: false }
      let best = null
      for (const from of [shown, ...lists.values()]) {
        if (!from?.filter || !narrows(from.filter, to)) continue
        const rows = from.rows.filter((r) => rowFits(r, to))
        // The source with the most to show; one that is whole says all there is.
        if (!best || (from.whole && !best.whole) || (from.whole === best.whole && rows.length > best.rows.length)) {
          best = { rows, next: null, whole: Boolean(from.whole), exact: false }
        }
      }
      return best
    },
    has: (filter) => lists.has(filterKey(filter)),
    clear: () => lists.clear(),
    size: () => lists.size,
  }
}
