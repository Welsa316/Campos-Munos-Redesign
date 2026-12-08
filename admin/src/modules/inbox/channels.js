// The channels a conversation can come through, as the inbox shows them:
// an icon and a colour family each, so a row says where it came from before
// it is read. The colours are the theme's own (style.css tokens), so every
// theme keeps its contrast; the icon and the channel's name carry the
// meaning, the colour only helps the eye. Tested in test/inboxRows.test.js.
export const CHANNEL_KEYS = ['web', 'whatsapp', 'sms']

export const CHANNEL = {
  web: { icon: 'globe', tone: 'web' },
  whatsapp: { icon: 'whatsapp', tone: 'whatsapp' },
  sms: { icon: 'comment-sms', tone: 'sms' },
}

/** The selection a row stands for: { channel, id }. */
export const rowTarget = (row) => ({ channel: row.channel, id: row.id })
export const sameTarget = (a, b) => Boolean(a && b && a.channel === b.channel && a.id === b.id)

/** ?lead=12, ?wa=3, ?sms=9 → { channel, id }, or null. One at a time: the first that is a whole positive number. */
export function targetFromQuery(query = {}) {
  for (const [param, channel] of [['lead', 'web'], ['wa', 'whatsapp'], ['sms', 'sms']]) {
    const raw = Array.isArray(query[param]) ? query[param][0] : query[param]
    if (typeof raw === 'string' && /^[1-9]\d{0,9}$/.test(raw)) return { channel, id: Number(raw) }
  }
  return null
}

/**
 * The page just read, with the older pages already loaded kept below it, and
 * no row twice. A row that moved (a new message put it on top) is shown once,
 * where the fresh page has it.
 */
export function mergePages(fresh, older) {
  const have = new Set(fresh.map((r) => r.key))
  return [...fresh, ...older.filter((r) => !have.has(r.key))]
}

/** How many are waiting in all, from { web, whatsapp, sms } counts. */
export const totalWaiting = (counts = {}) => CHANNEL_KEYS.reduce((n, c) => n + (Number(counts[c]) || 0), 0)
