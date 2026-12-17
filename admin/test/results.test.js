import { readFileSync } from 'node:fs'
// The Results page's rules for wording and comparing figures
// (src/modules/results/format.js): when a change reads as a percent and when
// as the plain difference, which way is good news, the goal a period is
// measured against, and the one line it picks to say.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { delta, goalFor, insight, money, duration, niceScale, spreadTicks, hours } from '../src/modules/results/format.js'

test('a change reads as a percent only on a big enough base; otherwise the plain difference', () => {
  assert.deepEqual(delta(126, 100), { dir: 'up', good: true, value: 26, unit: 'pct' })
  // From 1 to 40 is not "up 3,900 %": it is 39 more.
  assert.deepEqual(delta(40, 1), { dir: 'up', good: true, value: 39, unit: 'abs' })
  assert.deepEqual(delta(33, 0), { dir: 'up', good: true, value: 33, unit: 'abs' })
  // Money in cents: under $100 before, the difference in dollars and cents.
  assert.deepEqual(delta(19000, 5000, { kind: 'money' }), { dir: 'up', good: true, value: 14000, unit: 'abs' })
  assert.deepEqual(delta(30000, 20000, { kind: 'money' }), { dir: 'up', good: true, value: 50, unit: 'pct' })
  // Rates move in points, not percent of a percent.
  assert.deepEqual(delta(0.9, 0.75, { kind: 'rate' }), { dir: 'up', good: true, value: 15, unit: 'pts' })
  // A percent over 999 falls back to the difference.
  assert.deepEqual(delta(5000, 10), { dir: 'up', good: true, value: 4990, unit: 'abs' })
})

test('lower is better flips the colour, not the direction; nothing to compare says so', () => {
  assert.deepEqual(delta(2, 678, { kind: 'minutes', lowerIsBetter: true }), { dir: 'down', good: true, value: 100, unit: 'pct' })
  assert.deepEqual(delta(8, 6), { dir: 'up', good: true, value: 2, unit: 'abs' })
  assert.deepEqual(delta(6, 8), { dir: 'down', good: false, value: 2, unit: 'abs' })
  assert.equal(delta(5, 5).dir, 'same')
  assert.equal(delta(13.82, 13.8, { kind: 'hours' }).dir, 'same')
  assert.equal(delta(null, 3).dir, 'none')
  assert.equal(delta(3, null).dir, 'none')
})

test('the goal: a month against the monthly goal, with its pace while it runs; other periods scaled', () => {
  const dec = goalFor({ fromDay: '2026-12-01', toDay: '2026-12-17', today: '2026-12-17', totalHours: 13.8, goalHours: 20 })
  assert.equal(dec.kind, 'month')
  assert.equal(dec.target, 20)
  assert.equal(Math.round(dec.pace * 10) / 10, 25.2, '13.8 h in 17 of 31 days')
  assert.equal(Math.round(dec.progress * 100), 69)
  const nov = goalFor({ fromDay: '2026-11-01', toDay: '2026-11-30', today: '2026-12-17', totalHours: 25, goalHours: 20 })
  assert.equal(nov.pace, null, 'a finished month has no pace')
  assert.equal(nov.progress, 1)
  const q = goalFor({ fromDay: '2026-09-19', toDay: '2026-12-17', today: '2026-12-17', totalHours: 30, goalHours: 20 })
  assert.equal(q.kind, 'period')
  assert.equal(q.target, 59, '20 h a month over 90 days')
  assert.equal(goalFor({ fromDay: '2026-12-01', toDay: '2026-12-02', today: '2026-12-02', totalHours: 1, goalHours: 20 }).pace, null, 'too early for a pace')
})

const period = (over = {}) => ({
  calls: { missed: 6, withheld: 0, calledBack: 6, medianMinutesToCallBack: 2, callBackRate: 1, ...over.calls },
  reminders: { sent: 33, clients: 32, deliveredRate: 31 / 33, paidAfter: { days: 30, clients: 0, cents: 0 }, ...over.reminders },
})

test('the insight is a fact from the data, in order: faster call-backs, more call-backs, money after reminders, reminders, calls', () => {
  const before = period({ calls: { medianMinutesToCallBack: 678, callBackRate: 1 } })
  assert.deepEqual(insight(period(), before), { key: 'insight.callback_faster', vars: { now: '2 min', before: '11 h' } })
  // Faster, but on two calls: too few to say.
  assert.equal(insight(period({ calls: { calledBack: 2, missed: 2 } }), before).key, 'insight.reminders')
  assert.equal(insight(period({ calls: { callBackRate: 0.9, medianMinutesToCallBack: 700 } }), period({ calls: { callBackRate: 0.6, medianMinutesToCallBack: 600 } })).key, 'insight.callback_rate')
  assert.equal(insight(period({ reminders: { paidAfter: { days: 30, clients: 2, cents: 19000 } } }), period()).key, 'insight.paid_after')
  assert.equal(insight(period({ reminders: { sent: 0 } }), period()).key, 'insight.calls')
  assert.equal(insight(period({ reminders: { sent: 0 }, calls: { missed: 0, calledBack: 0, medianMinutesToCallBack: null, callBackRate: null } }), period()), null)
})

test('money splits its cents off; durations, hours and axes read plainly', () => {
  assert.deepEqual(money(123456), { main: '$1,234', minor: '.56' })
  assert.deepEqual(money(19000), { main: '$190', minor: '' })
  assert.deepEqual(money(123456, 'es-US'), { main: '$1,234', minor: '.56' })
  assert.equal(duration(2), '2 min')
  assert.equal(duration(208), '3 h 28 min')
  assert.equal(duration(1269), '21 h')
  assert.equal(duration(3000), '2 d 2 h')
  assert.equal(duration(null), '—')
  assert.equal(hours(13.8), '13.8')
  assert.equal(hours(20), '20')
  assert.deepEqual(niceScale(37), { max: 40, ticks: [0, 10, 20, 30, 40] })
  assert.deepEqual(spreadTicks(30, 6), [0, 6, 12, 17, 23, 29])
  assert.deepEqual(spreadTicks(4, 6), [0, 1, 2, 3])
})

// Home: the administrator sees the Results overview in place of today's call
// and message figures and the follow-up list; everyone else keeps those.
test('Home leads with Results for the administrator only; staff keep their figures and follow-ups', async () => {
  const { renderVue } = await import('./support/renderVue.js')
  const { useAuth } = await import('../src/composables/useAuth.js')
  const { resolveCapabilities } = await import('../../server/auth/capabilities.js')
  const { updateProfile } = useAuth()
  const as = async (role) => {
    updateProfile({ email: `${role}@localhost.test`, role, capabilities: [...resolveCapabilities({ role })] })
    return renderVue('views/DashboardView.vue')
  }
  const admin = await as('admin')
  assert.match(admin, /id="home-results"/)
  assert.match(admin, /Open Results/)
  assert.doesNotMatch(admin, /glass-rose/, 'no missed-calls card')
  assert.doesNotMatch(admin, />\s*Go to\s*</, 'no section cards on the administrator\'s Home')
  assert.doesNotMatch(admin, /Who called, who answered/, 'no Call log card')
  const desk = await as('front_desk')
  assert.doesNotMatch(desk, /id="home-results"/)
  assert.match(desk, /glass-rose/, 'the missed-calls card stays')
  assert.doesNotMatch(desk, /Open Results/)
  assert.match(desk, />\s*Go to\s*</, 'staff keep their section cards')
})

// Opening Home shows the figures from the last visit at once (no waiting on
// the server), for that account only, and sign-out leaves none behind.
test('Home shows the last figures straight away, per account; sign-out forgets them', async () => {
  const mem = new Map()
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k),
    key: (i) => [...mem.keys()][i] ?? null, get length() { return mem.size },
  }
  try {
    const sample = JSON.parse(readFileSync(new URL('./fixtures/results.sample.json', import.meta.url), 'utf8'))
    const { saveLast, readLast, forgetAll } = await import('../src/modules/results/lastSeen.js')
    const { renderVue } = await import('./support/renderVue.js')
    const { useAuth } = await import('../src/composables/useAuth.js')
    const { resolveCapabilities } = await import('../../server/auth/capabilities.js')
    const { updateProfile } = useAuth()
    const caps = [...resolveCapabilities({ role: 'admin' })]

    updateProfile({ email: 'boss@localhost.test', role: 'admin', capabilities: caps })
    const cold = await renderVue('views/DashboardView.vue')
    assert.match(cold, /Working out the results/, 'nothing saved yet: it waits')

    saveLast('boss@localhost.test', sample)
    const warm = await renderVue('views/DashboardView.vue')
    assert.doesNotMatch(warm, /Working out the results/)
    assert.match(warm, /Missed calls returned/, 'the saved figures are on screen before any answer')

    updateProfile({ email: 'other@localhost.test', role: 'admin', capabilities: caps })
    assert.match(await renderVue('views/DashboardView.vue'), /Working out the results/, 'another account does not see them')

    forgetAll()
    assert.equal(readLast('boss@localhost.test'), null)
  } finally {
    delete globalThis.localStorage
  }
})
