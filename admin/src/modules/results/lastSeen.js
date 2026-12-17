// The last Results figures this browser received, per account, so Home can
// show them the moment it opens and refresh them quietly behind. Cleared on
// sign-out (composables/useAuth.js).
const PREFIX = 'cm-results-last:'
const store = () => { try { return globalThis.localStorage ?? null } catch { return null } }

/** The saved answer for this account and range, or null. */
export function readLast(account, range = 'home') {
  const s = store()
  if (!s || !account) return null
  try {
    const saved = JSON.parse(s.getItem(`${PREFIX}${account}:${range}`) || 'null')
    return saved && saved.data && saved.data.current && saved.data.previous ? saved : null
  } catch { return null }
}

export function saveLast(account, data, range = 'home') {
  const s = store()
  if (!s || !account || !data) return
  try { s.setItem(`${PREFIX}${account}:${range}`, JSON.stringify({ at: Date.now(), data })) } catch { /* full or private */ }
}

/** Every account's saved figures, gone (sign-out). */
export function forgetAll() {
  const s = store()
  if (!s) return
  try {
    for (let i = s.length - 1; i >= 0; i--) {
      const k = s.key(i)
      if (k && k.startsWith(PREFIX)) s.removeItem(k)
    }
  } catch { /* ignore */ }
}
