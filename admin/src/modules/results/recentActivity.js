// The Home's "Recent activity" rows, from the first page of the activity log
// (GET /api/activity, newest first). Pure; tested in test/results.test.js.
//
// The log records everything, including the reading and housekeeping that
// changes nothing (signing in, opening a lead, previewing an import, a theme
// colour). Those are left out here so the card shows what was done; the
// Activity page still has every line.
const QUIET = [
  /^auth\./,
  /\.read$/,
  /^request$/,
  /^colors\./,
  /^billing\.import_(previewed|uploaded)$/,
]

export const isQuiet = (action) => QUIET.some((re) => re.test(String(action || '')))

/**
 * items: the log's rows ({ id, at, actor, action, label, outcome, source }).
 * tr(key): the Results dictionary, for "the portal".
 * Returns up to `limit` rows: { id, action, label, who, at, outcome, count }.
 * The same thing done by the same person several times in a row (saving a
 * setting twice) is one row with a count, dated by the latest.
 */
const outcomeOf = (e) => (e.outcome === 'ok' || e.outcome === 'denied' ? e.outcome : 'failed')

export function recentActivity(items, tr, limit = 5) {
  const out = []
  for (const e of Array.isArray(items) ? items : []) {
    if (!e || isQuiet(e.action)) continue
    const who = e.source === 'system' ? tr('activity.system') : e.actor?.name || e.actor?.email || null
    if (!who) continue
    const last = out[out.length - 1]
    if (last && last.action === e.action && last.label === (e.label || e.action) && last.who === who && last.outcome === outcomeOf(e)) {
      last.count += 1
      continue
    }
    out.push({
      id: String(e.id),
      action: String(e.action || ''),
      label: e.label || e.action,
      who,
      at: e.at,
      outcome: outcomeOf(e),
      count: 1,
    })
    if (out.length >= limit) break
  }
  return out
}
