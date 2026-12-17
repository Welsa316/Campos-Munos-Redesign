// How the Results page (ResultsView.vue, ResultsOverview.vue) words and
// compares its figures. Plain functions, so the rules are tested on their own
// (test/results.test.js).

const nf = (locale, opts) => new Intl.NumberFormat(locale, opts)

/** 13.8 → "13.8" (es: "13,8"); whole hours without a decimal. */
export function hours(n, locale = 'en-US') {
  const v = Number(n) || 0
  return nf(locale, { maximumFractionDigits: v >= 100 || Number.isInteger(v) ? 0 : 1 }).format(v)
}

/** Whole numbers with the locale's grouping. */
export const count = (n, locale = 'en-US') => nf(locale, { maximumFractionDigits: 0 }).format(Number(n) || 0)

/** A share (0–1) as a whole percent; null as an em dash. */
export const percent = (r, locale = 'en-US') => (r == null ? '—' : nf(locale, { style: 'percent', maximumFractionDigits: 0 }).format(r))

/**
 * Cents as money, split so the cents can be set smaller: { main: '$1,234', minor: '.56' }.
 * Whole dollars leave minor empty.
 */
export function money(cents, locale = 'en-US') {
  const c = Math.round(Number(cents) || 0)
  const whole = c % 100 === 0
  const s = nf(locale, { style: 'currency', currency: 'USD', minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: whole ? 0 : 2 }).format(c / 100)
  if (whole) return { main: s, minor: '' }
  const m = /^(.*\d)([.,]\d{2})(\D*)$/.exec(s)
  return m ? { main: m[1] + m[3], minor: m[2] } : { main: s, minor: '' }
}
export const moneyText = (cents, locale) => { const m = money(cents, locale); return m.main + m.minor }
/** Axis labels: "$1.2k", "$300". */
export const moneyShort = (cents, locale = 'en-US') =>
  nf(locale, { style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 1 }).format((Number(cents) || 0) / 100)

/** Minutes as a short duration: "2 min", "3 h 28 min", "21 h", "2 d 4 h". */
export function duration(min) {
  if (min == null) return '—'
  const m = Math.max(0, Math.round(min))
  if (m < 60) return `${m} min`
  if (m < 24 * 60) { const h = Math.floor(m / 60), r = m % 60; return r && h < 10 ? `${h} h ${r} min` : `${Math.round(m / 60)} h` }
  const days = Math.floor(m / 1440), h = Math.round((m % 1440) / 60)
  return h ? `${days} d ${h} h` : `${days} d`
}

/**
 * How a figure moved against the period before, for a badge.
 *   kind     'count' | 'hours' | 'money' (cents) | 'rate' (0–1) | 'minutes'
 *   lowerIsBetter   a fall is good news (time to call back)
 * Returns { dir: 'up' | 'down' | 'same' | 'none', good: true | false | null, value, unit }:
 *   unit 'pct'  value is a whole percent of the earlier figure
 *   unit 'pts'  value is percentage points (rates)
 *   unit 'abs'  value is the difference itself, in the figure's own kind
 * A percent only when the earlier figure is big enough for one to mean
 * something; otherwise the plain difference, so a jump from 1 to 40 never
 * reads "up 3,900 %". 'none': nothing to compare with.
 */
const PCT_FLOOR = { count: 10, hours: 2, money: 10000, minutes: 30 }
export function delta(current, previous, { kind = 'count', lowerIsBetter = false } = {}) {
  if (current == null || previous == null) return { dir: 'none', good: null, value: null, unit: null }
  const diff = current - previous
  const tiny = kind === 'rate' ? 0.005 : kind === 'hours' ? 0.05 : kind === 'money' ? 50 : 0.5
  if (Math.abs(diff) < tiny) return { dir: 'same', good: null, value: 0, unit: null }
  const dir = diff > 0 ? 'up' : 'down'
  const good = lowerIsBetter ? diff < 0 : diff > 0
  if (kind === 'rate') return { dir, good, value: Math.round(Math.abs(diff) * 100), unit: 'pts' }
  const pct = previous >= PCT_FLOOR[kind] ? Math.round((Math.abs(diff) / previous) * 100) : null
  if (pct != null && pct <= 999) return { dir, good, value: pct, unit: 'pct' }
  return { dir, good, value: Math.abs(diff), unit: 'abs' }
}

const DAY_MS = 86400000
const utc = (day) => Date.parse(`${day}T00:00:00Z`)
export const daysIn = (fromDay, toDay) => Math.round((utc(toDay) - utc(fromDay)) / DAY_MS) + 1
const monthDays = (day) => new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)), 0)).getUTCDate()

/**
 * The goal the period is measured against. Juan's figure is per month:
 *   a month (whole or so far): the month's goal, and for a month still
 *     running, the pace it is on (hours so far ÷ share of the month gone);
 *   anything else: the monthly goal scaled to the period's days.
 * { kind: 'month' | 'period', target, days, pace (or null), progress 0–1 }
 */
export function goalFor({ fromDay, toDay, today, totalHours, goalHours }) {
  const days = daysIn(fromDay, toDay)
  const oneMonth = fromDay.endsWith('-01') && fromDay.slice(0, 7) === toDay.slice(0, 7)
  if (oneMonth) {
    const inMonth = monthDays(fromDay)
    const running = toDay === today && days < inMonth
    const pace = running && days >= 3 ? (totalHours * inMonth) / days : null
    return { kind: 'month', target: goalHours, days, pace, progress: Math.min(1, totalHours / goalHours) }
  }
  const target = Math.max(1, Math.round((goalHours * days) / 30.44))
  return { kind: 'period', target, days, pace: null, progress: Math.min(1, totalHours / target) }
}

/**
 * The one line worth saying about the period, picked from facts in the data
 * (never a guess at causes). In order: missed calls called back faster;
 * more of them called back; money that came in after reminders; reminders
 * that reached clients; otherwise what has been done so far.
 * { key, vars } for the page's dictionary; null when there is nothing yet.
 */
export function insight(cur, prev, locale = 'en-US') {
  const c = cur.calls, p = prev?.calls
  if (c.medianMinutesToCallBack != null && p?.medianMinutesToCallBack != null && c.calledBack >= 3
      && c.medianMinutesToCallBack < p.medianMinutesToCallBack * 0.8) {
    return { key: 'insight.callback_faster', vars: { now: duration(c.medianMinutesToCallBack), before: duration(p.medianMinutesToCallBack) } }
  }
  if (c.callBackRate != null && p?.callBackRate != null && c.missed - c.withheld >= 3 && c.callBackRate - p.callBackRate >= 0.1) {
    return { key: 'insight.callback_rate', vars: { now: percent(c.callBackRate, locale), before: percent(p.callBackRate, locale) } }
  }
  const paid = cur.reminders.paidAfter
  if (paid?.cents > 0) {
    return { key: 'insight.paid_after', vars: { amount: moneyText(paid.cents, locale), clients: paid.clients, days: paid.days, count: paid.clients } }
  }
  if (cur.reminders.sent > 0) {
    return { key: 'insight.reminders', vars: { clients: count(cur.reminders.clients, locale), delivered: percent(cur.reminders.deliveredRate, locale), count: cur.reminders.clients } }
  }
  if (c.missed > 0) {
    return { key: 'insight.calls', vars: { calls: count(c.missed, locale), back: count(c.calledBack, locale), count: c.missed } }
  }
  return null
}

/** The firm day as a short date: "Nov 3" / "3 nov". */
export function shortDay(day, locale = 'en-US', { month = 'short', withYear = false } = {}) {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(locale, { timeZone: 'UTC', month, day: 'numeric', ...(withYear ? { year: 'numeric' } : {}) })
}
export function monthName(day, locale = 'en-US', withYear = false) {
  const [y, m] = day.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString(locale, { timeZone: 'UTC', month: 'long', ...(withYear ? { year: 'numeric' } : {}) })
}
/** "Nov 1 – 17" / "Oct 20 – Nov 5, 2026" style range. */
export function rangeText(fromDay, toDay, locale = 'en-US') {
  if (fromDay === toDay) return shortDay(fromDay, locale, { withYear: true })
  const sameYear = fromDay.slice(0, 4) === toDay.slice(0, 4)
  return `${shortDay(fromDay, locale, { withYear: !sameYear })} – ${shortDay(toDay, locale, { withYear: true })}`
}

/** Up to `max` evenly spread indices of n points, always the first and the last. */
export function spreadTicks(n, max = 6) {
  if (n <= max) return [...Array(n).keys()]
  const out = new Set()
  for (let k = 0; k < max; k++) out.add(Math.round((k * (n - 1)) / (max - 1)))
  return [...out]
}

/** A round top for the y axis and its ticks: niceScale(37) → { max: 40, ticks: [0, 10, 20, 30, 40] }. */
export function niceScale(top, count = 4) {
  if (!(top > 0)) return { max: 1, ticks: [0, 1] }
  const raw = top / count
  const mag = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw)
  const max = Math.ceil(top / step) * step
  const ticks = []
  for (let v = 0; v <= max + step / 2; v += step) ticks.push(Math.round(v * 1e6) / 1e6)
  return { max, ticks }
}
