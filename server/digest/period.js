// Which week the digest covers, and when it is due (docs/weekly-digest.md).
//
// Everything is in the firm's clock (New Orleans, America/Chicago). A week is
// seven whole days, Friday 00:00 to the next Friday 00:00, so the digest sent
// on a Friday morning never holds half a day. Across a clock change a week is
// 167 or 169 hours long and still midnight to midnight; 7:00 stays 7:00 on
// the wall clock.
import { firmWall, firmInstant, FIRM_TIME_ZONE } from '../reminders/dueTime.js'

const DAY = 24 * 60 * 60 * 1000

export const DIGEST = Object.freeze({
  // Friday, 7:00 AM.
  weekday: 5, hour: 7, minute: 0,
  // A server that was down at 7:00 still sends for this long afterwards;
  // later than that the week is skipped rather than sent late.
  graceMs: DAY,
})

// A calendar day of the firm's, held as a UTC date so day arithmetic never
// meets a clock change.
const dayOf = (t) => { const w = firmWall(t); return new Date(Date.UTC(w.year, w.month - 1, w.day)) }
const iso = (day) => day.toISOString().slice(0, 10)
const at = (day, h = 0, mi = 0) => firmInstant(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), h, mi)
const dueOn = (friday) => at(friday, DIGEST.hour, DIGEST.minute)

/** The Friday on or before the firm's day containing t. */
function fridayOnOrBefore(t) {
  let day = dayOf(t)
  while (day.getUTCDay() !== DIGEST.weekday) day = new Date(day.getTime() - DAY)
  return day
}

/** The week that ends at 00:00 on `friday`: { key, start, end }. key is its first day, 'YYYY-MM-DD'. */
function weekEnding(friday) {
  const first = new Date(friday.getTime() - 7 * DAY)
  return { key: iso(first), start: at(first), end: at(friday) }
}

/**
 * The digest that should go out now, or null. Due from Friday 7:00 AM for
 * DIGEST.graceMs. Returns { dueAt, period }.
 */
export function dueDigest(now = new Date()) {
  const t = new Date(now).getTime()
  let friday = fridayOnOrBefore(t)
  if (t < dueOn(friday).getTime()) friday = new Date(friday.getTime() - 7 * DAY)
  const dueAt = dueOn(friday)
  if (t - dueAt.getTime() >= DIGEST.graceMs) return null
  return { dueAt, period: weekEnding(friday) }
}

/** When the next digest is due, strictly after `now`. */
export function nextDue(now = new Date()) {
  const t = new Date(now).getTime()
  const friday = fridayOnOrBefore(t)
  const due = dueOn(friday)
  return t < due.getTime() ? due : dueOn(new Date(friday.getTime() + 7 * DAY))
}

/** The latest finished week (what the preview shows, and what Friday's email covers). */
export function latestPeriod(now = new Date()) {
  return weekEnding(fridayOnOrBefore(new Date(now).getTime()))
}

/** The `n` weeks before `period`, latest first. */
export function previousPeriods(period, n) {
  const [y, m, d] = period.key.split('-').map(Number)
  const first = new Date(Date.UTC(y, m - 1, d))
  return Array.from({ length: n }, (_, i) => weekEnding(new Date(first.getTime() - i * 7 * DAY)))
}

const SHORT = new Intl.DateTimeFormat('en-US', { timeZone: FIRM_TIME_ZONE, month: 'short', day: 'numeric' })

/** "Nov 27 – Dec 3": the week's first and last day. */
export function periodLabel(period) {
  return `${SHORT.format(period.start)} – ${SHORT.format(new Date(period.end.getTime() - 1))}`
}

/** "Nov 27": the week's first day, for a chart's axis. */
export const dayLabel = (period) => SHORT.format(period.start)

export default { DIGEST, dueDigest, nextDue, latestPeriod, previousPeriods, periodLabel, dayLabel }
