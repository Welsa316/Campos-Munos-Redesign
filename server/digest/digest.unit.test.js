// The weekly digest without a database: which week it covers and when it is
// due (New Orleans time, across both clock changes), and what the email says
// for figures handed to it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dueDigest, nextDue, latestPeriod, previousPeriods, periodLabel } from './period.js'
import { renderDigest } from './email.js'
import { digestRecipient, mayReceive } from './worker.js'

const iso = (d) => d.toISOString()

test('the week is Friday to Friday at midnight in New Orleans, due Friday at 7:00', () => {
  // Friday Dec 4, 2026, 7:00 AM CST is 13:00 UTC.
  const due = dueDigest(new Date('2026-12-04T13:00:00Z'))
  assert.equal(iso(due.dueAt), '2026-12-04T13:00:00.000Z')
  assert.equal(due.period.key, '2026-11-27')
  assert.equal(iso(due.period.start), '2026-11-27T06:00:00.000Z')
  assert.equal(iso(due.period.end), '2026-12-04T06:00:00.000Z')
  assert.equal(periodLabel(due.period), 'Nov 27 – Dec 3')
})

test('not due a minute before 7:00, and no longer due a day later', () => {
  // 6:59 on the Friday: last week's is long past its day, this week's is not due yet.
  assert.equal(dueDigest(new Date('2026-12-04T12:59:00Z')), null)
  assert.equal(dueDigest(new Date('2026-12-05T12:59:00Z')).period.key, '2026-11-27', 'a server back up on Saturday morning still sends')
  assert.equal(dueDigest(new Date('2026-12-05T13:00:00Z')), null, '24 hours on, the week is skipped')
  assert.equal(dueDigest(new Date('2026-12-09T18:00:00Z')), null, 'midweek')
})

test('7:00 stays 7:00 on the wall clock across both clock changes', () => {
  // Summer: 7:00 AM CDT is 12:00 UTC.
  assert.equal(iso(dueDigest(new Date('2026-07-10T12:00:00Z')).dueAt), '2026-07-10T12:00:00.000Z')
  assert.equal(dueDigest(new Date('2026-07-10T11:59:00Z')), null)
  // The week holding the Nov 1 change is 169 hours long and still midnight to midnight.
  const fall = dueDigest(new Date('2026-11-06T13:00:00Z')).period
  assert.equal(iso(fall.start), '2026-10-30T05:00:00.000Z')
  assert.equal(iso(fall.end), '2026-11-06T06:00:00.000Z')
  // And the Mar 8 one is 167.
  const spring = dueDigest(new Date('2026-03-13T12:00:00Z')).period
  assert.equal(iso(spring.start), '2026-03-06T06:00:00.000Z')
  assert.equal(iso(spring.end), '2026-03-13T05:00:00.000Z')
})

test('the next one, the latest finished week, and the weeks before it', () => {
  assert.equal(iso(nextDue(new Date('2026-12-03T20:00:00Z'))), '2026-12-04T13:00:00.000Z')
  assert.equal(iso(nextDue(new Date('2026-12-04T13:00:00Z'))), '2026-12-11T13:00:00.000Z', 'at 7:00 exactly, the next is a week on')
  // Thursday: the latest finished week ended last Friday.
  assert.equal(latestPeriod(new Date('2026-12-03T20:00:00Z')).key, '2026-11-20')
  // Friday, any time: the week that ended at midnight.
  assert.equal(latestPeriod(new Date('2026-12-04T06:30:00Z')).key, '2026-11-27')
  const before = previousPeriods(latestPeriod(new Date('2026-12-04T15:00:00Z')), 3)
  assert.deepEqual(before.map((p) => p.key), ['2026-11-20', '2026-11-13', '2026-11-06'])
  assert.equal(iso(before[2].start), '2026-11-06T06:00:00.000Z')
  assert.equal(iso(before[2].end), iso(before[1].start), 'weeks meet with no gap')
})

// --- the email -----------------------------------------------------------------------

const PERIOD = dueDigest(new Date('2026-12-04T13:00:00Z')).period
const week = (key, o = {}) => ({ period: previousPeriods(PERIOD, 4).find((p) => p.key === key) || PERIOD, leads: 0, firstTimeCallers: 0, answered: 0, notAnswered: 0, ...o })
const FULL = {
  period: PERIOD,
  leads: {
    total: 14, previous: 11, average4: 12.25,
    bySource: { contact: 9, chat: 5 }, byLanguage: { es: 11, en: 3, unknown: 0 },
    byType: [{ key: 'asilo', count: 4 }, { key: 'greenCard', count: 3 }, { key: 'other', count: 7 }],
    byCampaign: [{ label: 'youtube · daca-nov', count: 5 }, { label: null, count: 9 }],
    byStatus: { new: 2, contacted: 8, no_response: 1, scheduled: 3, retained: 0 },
  },
  callers: { firstTime: 23, previous: 19, average4: 21 },
  phones: { answered: 118, notAnswered: 17, notCalledBack: 4, afterHours: 21, afterHoursVoicemail: 6 },
  phonesStale: false,
  waiting: { leads: 2, callers: 4 },
  history: [week('2026-11-27', { leads: 14, firstTimeCallers: 23, answered: 118, notAnswered: 17 }), week('2026-11-20', { leads: 11, firstTimeCallers: 19, answered: 120, notAnswered: 22 }), week('2026-11-13', { leads: 9, firstTimeCallers: null, answered: 101, notAnswered: 12 }), week('2026-11-06', { leads: 13, firstTimeCallers: null, answered: null, notAnswered: null })],
}
const ENV = { PORTAL_URL: 'https://portal.example.test' }
const flat = (html) => html.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ')

test('the email says the week, each figure under the portal’s own label, and links to the portal', () => {
  const { subject, html, text } = renderDigest(FULL, { env: ENV })
  assert.equal(subject, 'Campos Muños — Weekly digest, Nov 27 – Dec 3')
  for (const body of [flat(html), text.replace(/\s+/g, ' ')]) {
    assert.match(body, /Website leads 14/)
    assert.match(body, /last week 11/)
    assert.match(body, /4-week average 12/)
    assert.match(body, /First-time callers 23/)
    assert.match(body, /Form 9/)
    assert.match(body, /Chat 5/)
    assert.match(body, /Spanish 11/)
    assert.match(body, /Asylum 4/)
    assert.match(body, /Green Card 3/)
    assert.match(body, /youtube · daca-nov 5/)
    assert.match(body, /No campaign link 9/)
    assert.match(body, /Answered 118/)
    assert.match(body, /Not answered 17/)
    assert.match(body, /Not called back 4/)
    assert.match(body, /After hours 21/)
    assert.match(body, /Voicemail 6/)
    assert.match(body, /Contacted 8/)
    assert.match(body, /Scheduled 3/)
    assert.match(body, /Needs attention 4/)
    assert.doesNotMatch(body, /undefined|NaN|null|\[object/)
    assert.doesNotMatch(body, /not confirmed|no outcome/i, 'calls with no recorded outcome are not mentioned at all')
  }
  assert.match(html, /href="https:\/\/portal\.example\.test"/)
  assert.match(text, /https:\/\/portal\.example\.test/)
  assert.match(renderDigest(FULL, { env: ENV, test: true }).subject, /^\[TEST\] /)
})

test('consultation types with the same count are in the order of their names', () => {
  const { text } = renderDigest({ ...FULL, leads: { ...FULL.leads, byType: [{ key: 'asilo', count: 2 }, { key: 'other', count: 1 }, { key: 'peticionesFamiliares', count: 1 }, { key: 'ciudadania', count: 1 }] } }, { env: ENV })
  assert.match(text, /Asylum 2\n\s+Citizenship 1\n\s+Family Petitions 1\n\s+Not sure \/ Other 1/)
})

test('a week with nothing in it says so instead of leaving blanks', () => {
  const empty = {
    ...FULL,
    leads: { total: 0, previous: 0, average4: 0, bySource: { contact: 0, chat: 0 }, byLanguage: { es: 0, en: 0, unknown: 0 }, byType: [], byCampaign: [], byStatus: { new: 0, contacted: 0, no_response: 0, scheduled: 0, retained: 0 } },
    callers: { firstTime: 0, previous: 0, average4: 0 },
    phones: { answered: 0, notAnswered: 0, notCalledBack: 0, afterHours: 0, afterHoursVoicemail: 0 },
    waiting: { leads: 0, callers: 0 },
  }
  const { html, text } = renderDigest(empty, { env: ENV })
  for (const body of [flat(html), text]) {
    assert.match(body, /Website leads 0/)
    assert.match(body, /No website leads this week/)
    assert.match(body, /Nobody is waiting/)
    assert.doesNotMatch(body, /undefined|NaN|null/)
  }
})

test('a figure the data cannot support is left out and named, never shown as zero', () => {
  const { html, text } = renderDigest({ ...FULL, callers: { firstTime: null, previous: null, average4: null }, phones: null, phonesStale: true, waiting: { leads: 2, callers: null } }, { env: ENV })
  for (const body of [flat(html), text.replace(/\s+/g, ' ')]) {
    assert.doesNotMatch(body, /First-time callers \d/)
    assert.match(body, /First-time callers are not shown yet/)
    assert.doesNotMatch(body, /Answered \d/)
    assert.match(body, /call log has not updated/)
    assert.doesNotMatch(body, /Needs attention \d/)
    assert.doesNotMatch(body, /undefined|NaN|null/)
  }
  // In the four-week table a missing figure is a dash.
  assert.match(flat(html), /Nov 6 – Nov 12 13 – – –/)
})

test('only the busiest campaigns are named, and a long tag is cut', () => {
  const many = Array.from({ length: 9 }, (_, i) => ({ label: `source${i} · campaign-${i}`, count: 9 - i }))
  const long = 'x'.repeat(200)
  const { text, html } = renderDigest({ ...FULL, leads: { ...FULL.leads, byCampaign: [{ label: long, count: 20 }, ...many, { label: null, count: 4 }] } }, { env: ENV })
  // The long one and the five busiest of the rest; the other four (4 + 3 + 2 + 1) on one line.
  assert.match(text, /source4 · campaign-4 5\n\s+Other campaigns 10\n\s+No campaign link 4/)
  assert.doesNotMatch(text, /source5/)
  assert.match(text, new RegExp(`\\s${'x'.repeat(59)}… 20\\n`))
  assert.ok(!html.includes('x'.repeat(60)), 'no tag longer than 60 characters reaches the email')
})

test('text an outsider typed into a campaign link is escaped', () => {
  const { html } = renderDigest({ ...FULL, leads: { ...FULL.leads, byCampaign: [{ label: '<img src=x onerror=alert(1)> · "x"', count: 1 }] } }, { env: ENV })
  assert.doesNotMatch(html, /<img/)
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/)
})

// --- who may receive it ---------------------------------------------------------------

test('it goes to Juan unless told otherwise, and nowhere outside production without the allowlist', () => {
  assert.equal(digestRecipient({}), 'juan@camulaw.com')
  assert.equal(digestRecipient({ WEEKLY_DIGEST_TO: ' Someone@Example.test ' }), 'someone@example.test')
  assert.equal(digestRecipient({ WEEKLY_DIGEST_TO: 'not an address' }), null)
  const prod = { NODE_ENV: 'production' }
  assert.deepEqual(mayReceive(prod, 'juan@camulaw.com'), { ok: true, reason: null })
  assert.deepEqual(mayReceive({}, 'juan@camulaw.com'), { ok: false, reason: 'not_production' })
  assert.deepEqual(mayReceive({ REMINDER_EMAIL_ALLOWLIST: 'tech@camulaw.com' }, 'tech@camulaw.com'), { ok: true, reason: null })
  assert.deepEqual(mayReceive({ ...prod, REMINDER_EMAIL_ALLOWLIST: 'tech@camulaw.com' }, 'juan@camulaw.com'), { ok: false, reason: 'not_on_allowlist' })
  assert.deepEqual(mayReceive(prod, null), { ok: false, reason: 'no_recipient' })
})
