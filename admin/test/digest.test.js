// The weekly digest's card (modules/automation/DigestCard.vue) in words:
// what an administrator reads for each state the server reports, in English
// and Spanish, on New Orleans' clock whatever the browser's time zone.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { digestCardText, digestWhen, digestWeek } from '../src/modules/automation/digestText.js'

const OFF = { on: false, switch: 'WEEKLY_DIGEST_ENABLED', recipient: 'juan@camulaw.com', canSend: { ok: true, reason: null }, nextDueAt: '2026-12-11T13:00:00.000Z', last: null }
const SENT = { week: '2026-11-27', status: 'sent', attempts: 1, recipient: 'juan@camulaw.com', error: null, sentAt: '2026-12-04T13:00:00.000Z', at: '2026-12-04T13:00:00.000Z' }

test('off: says so, how to switch it on, and promises no date', () => {
  assert.deepEqual(digestCardText(OFF), {
    chip: { tone: 'quiet', label: 'Off' },
    why: 'Off on the server. Set WEEKLY_DIGEST_ENABLED=true on the API service to switch it on.',
    to: 'juan@camulaw.com',
    next: 'None while it is off',
    last: 'None sent yet',
    lastTone: 'plain',
  })
})

test('on: when the next one is due and what happened to the last, in New Orleans time', () => {
  const text = digestCardText({ ...OFF, on: true, last: SENT })
  assert.deepEqual(text.chip, { tone: 'good', label: 'On' })
  assert.equal(text.why, null)
  assert.equal(text.next, 'Fri, Dec 11, 7:00 AM')
  assert.equal(text.last, 'Week of Nov 27 – Dec 3: sent Fri, Dec 4, 7:00 AM')
  assert.equal(digestCardText({ ...OFF, on: true, last: { ...SENT, status: 'sending', sentAt: null } }).last, 'Week of Nov 27 – Dec 3: being sent')
  const failed = digestCardText({ ...OFF, on: true, last: { ...SENT, status: 'failed', sentAt: null, error: 'validation_error: no' } })
  assert.equal(failed.last, 'Week of Nov 27 – Dec 3: not sent')
  assert.equal(failed.lastTone, 'warn')
  // A failure the portal will still retry is not reported as final.
  const retrying = digestCardText({ ...OFF, on: true, last: { ...SENT, status: 'failed', sentAt: null, willRetry: true } })
  assert.equal(retrying.last, 'Week of Nov 27 – Dec 3: not sent yet. It will be tried again within a few minutes.')
  assert.equal(retrying.lastTone, 'warn')
})

test('on, but this server could not send it: waiting, with the reason', () => {
  const why = (reason, on = true) => digestCardText({ ...OFF, on, canSend: { ok: false, reason } })
  assert.deepEqual(why('email_not_configured').chip, { tone: 'warn', label: 'Waiting' })
  assert.equal(why('email_not_configured').why, 'Email is not set up on the API service (RESEND_API_KEY), so nothing can be sent.')
  assert.match(why('not_on_allowlist').why, /REMINDER_EMAIL_ALLOWLIST/)
  assert.match(why('not_production').why, /not the live one/)
  assert.equal(digestCardText({ ...OFF, on: true, recipient: null, canSend: { ok: false, reason: 'no_recipient' } }).to, 'Nobody yet')
  // Off and unable: both, the switch first. Still shown as Off.
  const both = why('not_production', false)
  assert.deepEqual(both.chip, { tone: 'quiet', label: 'Off' })
  assert.match(both.why, /^Off on the server\..* not the live one/)
  // A reason the portal has no words for is not printed as a code.
  assert.equal(why('something_new').why, null)
})

test('times are the firm’s, and a week is its first day to its last', () => {
  assert.equal(digestWhen('2026-07-10T12:00:00Z'), 'Fri, Jul 10, 7:00 AM', 'summer time')
  assert.equal(digestWeek('2026-11-27'), 'Nov 27 – Dec 3')
  assert.equal(digestWeek('2026-12-25'), 'Dec 25 – Dec 31')
  assert.equal(digestWeek('2026-02-27'), 'Feb 27 – Mar 5')
})

test('in Spanish', () => {
  const text = digestCardText({ ...OFF, on: true, last: SENT }, 'es')
  assert.equal(text.chip.label, 'Activada')
  assert.match(text.next, /vie.*11.*dic.*7:00/i)
  assert.match(text.last, /^Semana del 27 nov – 3 dic: enviado el vie/i)
  const off = digestCardText(OFF, 'es')
  assert.equal(off.next, 'Ninguno mientras esté apagado')
  assert.match(off.why, /WEEKLY_DIGEST_ENABLED=true/)
  for (const k of ['why', 'next', 'last']) assert.notEqual(off[k], digestCardText(OFF)[k], `${k} has no Spanish`)
})
