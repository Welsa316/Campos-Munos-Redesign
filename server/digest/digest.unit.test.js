// The weekly digest without a database: which week it covers and when it is
// due (New Orleans time, across both clock changes), and what the email says
// for figures handed to it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dueDigest, nextDue, latestPeriod, previousPeriods, periodLabel } from './period.js'
import { renderDigest, inlineImages } from './email.js'
import { weekChartSvg, renderPng, COLORS } from './charts.js'
import { digestRecipients, mayReceive } from './worker.js'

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
  texts: { received: 41, people: 17, newByText: 5, previous: 3, average4: 4.25 },
  textsState: 'ok',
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
    assert.match(body, /New contacts by text 5/)
    assert.match(body, /last week 3 · 4-week average 4/)
    assert.match(body, /Texts received 41/)
    assert.match(body, /from 17 numbers/)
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
  // In the four weeks a missing figure is named in the chart's words, and a
  // dash in the table drawn where charts cannot be.
  assert.match(html, /alt="First-time callers: week of Nov 6 not available, week of Nov 13 not available, week of Nov 20 19, week of Nov 27 23"/)
  const { html: table } = renderDigest(FULL, { env: ENV, charts: false })
  assert.match(flat(table), /Nov 6 – Nov 12 13 – – –/)
  assert.doesNotMatch(table, /cid:/)
})

test('a chart draws a week its data cannot support as a dash, never as a bar of zero', () => {
  const { svg } = weekChartSvg('First-time callers', [{ day: 'Nov 6', value: null }, { day: 'Nov 13', value: 0 }, { day: 'Nov 20', value: 10 }, { day: 'Nov 27', value: 20 }])
  const bars = [...svg.matchAll(/<rect x="[^"]+" y="([^"]+)" width="34" height="([^"]+)"[^>]*fill="([^"]+)"/g)].map((m) => ({ height: Number(m[2]), fill: m[3] }))
  assert.equal(bars.length, 3, 'three weeks with a figure, three bars')
  assert.deepEqual(bars.map((b) => b.fill), [COLORS.before, COLORS.before, COLORS.thisWeek], 'this week is the dark one')
  assert.equal(bars[2].height, 2 * bars[1].height, 'bars are to scale')
  assert.match(svg, />–<\/text>/)
  assert.doesNotMatch(svg, /null|undefined|NaN/)
})

test('chart labels are drawn with the bundled font, not left blank', () => {
  // Without a font the renderer silently draws no text: the picture would
  // equal one with no labels at all.
  const weeks = [{ day: 'Nov 20', value: 3 }, { day: 'Nov 27', value: 5 }]
  const { svg, width } = weekChartSvg('Website leads', weeks)
  const bare = svg.replace(/<text[\s\S]*?<\/text>/g, '')
  assert.notDeepEqual(renderPng(svg, width), renderPng(bare, width))
})

test('the four charts travel as inline pictures, and the preview writes them in', () => {
  const { html, attachments } = renderDigest(FULL, { env: ENV })
  assert.equal(attachments.length, 4)
  for (const a of attachments) assert.equal(html.split(`src="cid:${a.inlineContentId}"`).length, 2, `${a.filename} shown once`)
  const shown = inlineImages(html, attachments)
  assert.doesNotMatch(shown, /cid:/)
  assert.ok(shown.includes(`data:image/png;base64,${attachments[0].content}`))
  // Every chart's figures are in its words too, for a reader whose mail hides pictures.
  assert.match(html, /alt="Website leads: week of Nov 6 13, week of Nov 13 9, week of Nov 20 11, week of Nov 27 14"/)
  assert.match(html, /alt="Not answered: week of Nov 6 not available, week of Nov 13 12, week of Nov 20 22, week of Nov 27 17"/)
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

test('texts: said only when the portal reads them, and held back by name when it cannot vouch for them', () => {
  const bodies = (figures) => { const { html, text } = renderDigest(figures, { env: ENV }); return [flat(html), text.replace(/\s+/g, ' ')] }
  const says = (over) => bodies({ ...FULL, ...over })
  // Texts have never been read into the inbox: not a word about them, footer included.
  for (const body of says({ texts: null, textsState: 'never' })) assert.doesNotMatch(body, /\btexts?\b/i)
  // Figures with no such fields at all read the same.
  const { texts: _t, textsState: _s, ...without } = FULL
  for (const body of bodies(without)) assert.doesNotMatch(body, /\btexts?\b/i)
  for (const body of says({})) assert.match(body, /Texts are the ones in the portal’s inbox/)
  // Read, but not this week: named, never a zero.
  for (const body of says({ texts: null, textsState: 'stale' })) {
    assert.match(body, /Text figures are left out this week/)
    assert.doesNotMatch(body, /Texts received \d|New contacts by text \d/)
  }
  // Texts counted, but too little history to say who is new.
  for (const body of says({ texts: { received: 41, people: 17, newByText: null, previous: null, average4: null } })) {
    assert.match(body, /Texts received 41/)
    assert.match(body, /New contacts by text are not shown yet/)
    assert.doesNotMatch(body, /New contacts by text \d/)
    assert.doesNotMatch(body, /undefined|NaN|null/)
  }
  // One number, no texts.
  assert.match(says({ texts: { ...FULL.texts, received: 1, people: 1 } })[1], /Texts received 1 \(from 1 number\)/)
  assert.doesNotMatch(says({ texts: { ...FULL.texts, received: 0, people: 0 } })[1], /from 0/)
})

test('the headline figures are cards in one row on a computer that stack on a phone', () => {
  const { html } = renderDigest(FULL, { env: ENV })
  const cards = [...html.matchAll(/<div class="dg-kpi"[\s\S]*?<p class="dg-kpi-label"[^>]*>([^<]+)<\/p>\s*<p[^>]*>([^<]+)<\/p>/g)].map((m) => [m[1], m[2]])
  assert.deepEqual(cards, [['Website leads', '14'], ['First-time callers', '23'], ['New contacts by text', '5']])
  // Three cards of 193px fit the 600px email; under 560px each takes the full width.
  assert.equal(html.match(/max-width: 193px/g).length, 3)
  // Fewer figures share the row rather than sit in the middle of it.
  const one = renderDigest({ ...FULL, callers: { firstTime: null, previous: null, average4: null }, texts: null, textsState: 'never' }, { env: ENV }).html
  assert.equal(one.match(/class="dg-kpi"[^>]*max-width: 580px/g).length, 1)
  assert.match(html, /@media \(max-width: 560px\) \{[^}]*\.dg-kpi, \.dg-half \{ max-width: none !important; \}/)
  // The change against last week, worked out from the figures.
  assert.match(flat(html), /Website leads 14 ▲ \+3 last week 11/)
  assert.match(flat(html), /New contacts by text 5 ▲ \+2/)
})

test('text an outsider typed into a campaign link is escaped', () => {
  const { html } = renderDigest({ ...FULL, leads: { ...FULL.leads, byCampaign: [{ label: '<img src=x onerror=alert(1)> · "x"', count: 1 }] } }, { env: ENV })
  assert.doesNotMatch(html, /<img src=x/)
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/)
})

// --- who may receive it ---------------------------------------------------------------

test('it goes to Juan unless told otherwise, and nowhere outside production without the allowlist', () => {
  assert.deepEqual(digestRecipients({}), ['juan@camulaw.com', 'office@camulaw.com'])
  assert.deepEqual(digestRecipients({ WEEKLY_DIGEST_TO: '  ' }), ['juan@camulaw.com', 'office@camulaw.com'])
  assert.deepEqual(digestRecipients({ WEEKLY_DIGEST_TO: ' Someone@Example.test ' }), ['someone@example.test'])
  assert.deepEqual(digestRecipients({ WEEKLY_DIGEST_TO: 'a@example.test, B@example.test;a@example.test c@example.test' }), ['a@example.test', 'b@example.test', 'c@example.test'], 'a list, each address once')
  assert.deepEqual(digestRecipients({ WEEKLY_DIGEST_TO: 'a@example.test, not an address' }), ['a@example.test'], 'what is not an address is dropped')
  assert.deepEqual(digestRecipients({ WEEKLY_DIGEST_TO: 'not an address' }), [], 'and a mistyped variable leaves nobody, never the defaults')
  assert.equal(digestRecipients({ WEEKLY_DIGEST_TO: Array.from({ length: 9 }, (_, i) => `p${i}@example.test`).join(',') }).length, 5)
  const prod = { NODE_ENV: 'production' }
  assert.deepEqual(mayReceive(prod, 'juan@camulaw.com'), { ok: true, reason: null })
  assert.deepEqual(mayReceive({}, 'juan@camulaw.com'), { ok: false, reason: 'not_production' })
  assert.deepEqual(mayReceive({ REMINDER_EMAIL_ALLOWLIST: 'tech@camulaw.com' }, 'tech@camulaw.com'), { ok: true, reason: null })
  assert.deepEqual(mayReceive({ ...prod, REMINDER_EMAIL_ALLOWLIST: 'tech@camulaw.com' }, 'juan@camulaw.com'), { ok: false, reason: 'not_on_allowlist' })
  assert.deepEqual(mayReceive(prod, null), { ok: false, reason: 'no_recipient' })
})

test('the mailer hands the chart pictures to Resend', async () => {
  const { createResendMailer } = await import('../reminders/email.js')
  const sent = []
  const client = { emails: { send: async (msg) => { sent.push(msg); return { data: { id: 'em_1' }, error: null } } } }
  const { html, text, subject, attachments } = renderDigest(FULL, { env: ENV })
  const result = await createResendMailer({ client, env: {} }).send({ to: 'juan@camulaw.com', subject, html, text, attachments, idempotencyKey: 'k' })
  assert.equal(result.ok, true)
  assert.deepEqual(sent[0].attachments.map((a) => a.inlineContentId), ['digest-leads', 'digest-first-time-callers', 'digest-answered', 'digest-not-answered'])
  // Mail with no pictures sends no attachments field at all.
  await createResendMailer({ client, env: {} }).send({ to: 'x@example.test', subject, html, text, idempotencyKey: 'k2' })
  assert.equal('attachments' in sent[1], false)
})
