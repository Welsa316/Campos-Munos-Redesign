// The weekly digest's card (modules/automation/DigestCard.vue) in words:
// what an administrator reads for each state the server reports, in English
// and Spanish, on New Orleans' clock whatever the browser's time zone.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { digestCardText, digestWhen, digestWeek } from '../src/modules/automation/digestText.js'

const CAN = { ok: true, reason: null }
const SENT = { week: '2026-11-27', status: 'sent', attempts: 1, error: null, sentAt: '2026-12-04T13:00:00.000Z', at: '2026-12-04T13:00:00.000Z' }
const to = (address, last = null, canSend = CAN) => ({ address, canSend, last })
const OFF = { on: false, switch: 'WEEKLY_DIGEST_ENABLED', nextDueAt: '2026-12-11T13:00:00.000Z', recipients: [to('juan@camulaw.com'), to('office@camulaw.com')] }
const ON = { ...OFF, on: true }

test('off: says so, how to switch it on, and promises no date', () => {
  assert.deepEqual(digestCardText(OFF), {
    chip: { tone: 'quiet', label: 'Off' },
    why: 'Off on the server. Set WEEKLY_DIGEST_ENABLED=true on the API service to switch it on.',
    to: ['juan@camulaw.com', 'office@camulaw.com'],
    next: 'None while it is off',
    last: [{ who: null, text: 'None sent yet', tone: 'plain' }],
  })
})

test('on: when the next one is due and what happened to the last, in New Orleans time', () => {
  const text = digestCardText({ ...ON, recipients: [to('juan@camulaw.com', SENT), to('office@camulaw.com', SENT)] })
  assert.deepEqual(text.chip, { tone: 'good', label: 'On' })
  assert.equal(text.why, null)
  assert.equal(text.next, 'Fri, Dec 11, 7:00 AM')
  // The same for both of them: said once.
  assert.deepEqual(text.last, [{ who: null, text: 'Week of Nov 27 – Dec 3: sent Fri, Dec 4, 7:00 AM', tone: 'plain' }])
  const one = (last) => digestCardText({ ...ON, recipients: [to('juan@camulaw.com', last)] }).last
  assert.deepEqual(one({ ...SENT, status: 'sending', sentAt: null }), [{ who: null, text: 'Week of Nov 27 – Dec 3: being sent', tone: 'plain' }])
  assert.deepEqual(one({ ...SENT, status: 'failed', sentAt: null, error: 'validation_error: no' }), [{ who: null, text: 'Week of Nov 27 – Dec 3: not sent', tone: 'warn' }])
  // A failure the portal will still retry is not reported as final.
  assert.deepEqual(one({ ...SENT, status: 'failed', sentAt: null, willRetry: true }), [{ who: null, text: 'Week of Nov 27 – Dec 3: not sent yet. It will be tried again within a few minutes.', tone: 'warn' }])
})

test('when it went differently for each of them, each is named', () => {
  const text = digestCardText({ ...ON, recipients: [to('juan@camulaw.com', SENT), to('office@camulaw.com', { ...SENT, status: 'failed', sentAt: null })] })
  assert.deepEqual(text.last, [
    { who: 'juan@camulaw.com', text: 'Week of Nov 27 – Dec 3: sent Fri, Dec 4, 7:00 AM', tone: 'plain' },
    { who: 'office@camulaw.com', text: 'Week of Nov 27 – Dec 3: not sent', tone: 'warn' },
  ])
  // Someone added this week has had none yet.
  assert.deepEqual(digestCardText({ ...ON, recipients: [to('juan@camulaw.com', SENT), to('office@camulaw.com')] }).last.map((l) => [l.who, l.text]), [
    ['juan@camulaw.com', 'Week of Nov 27 – Dec 3: sent Fri, Dec 4, 7:00 AM'], ['office@camulaw.com', 'None sent yet'],
  ])
})

test('on, but this server could not send it: waiting, with the reason', () => {
  const why = (reason, on = true) => digestCardText({ ...OFF, on, recipients: [to('juan@camulaw.com', null, { ok: false, reason }), to('office@camulaw.com', null, { ok: false, reason })] })
  assert.deepEqual(why('email_not_configured').chip, { tone: 'warn', label: 'Waiting' })
  assert.equal(why('email_not_configured').why, 'Email is not set up on the API service (RESEND_API_KEY), so nothing can be sent.', 'said once, not once per recipient')
  assert.match(why('not_production').why, /not the live one/)
  // One of them is not on the allowlist: still worth saying.
  const mixed = digestCardText({ ...ON, recipients: [to('juan@camulaw.com', null, { ok: false, reason: 'not_on_allowlist' }), to('office@camulaw.com')] })
  assert.deepEqual(mixed.chip, { tone: 'warn', label: 'Waiting' })
  assert.match(mixed.why, /REMINDER_EMAIL_ALLOWLIST/)
  // Nobody to send to: the variable holds no address.
  const nobody = digestCardText({ ...ON, recipients: [] })
  assert.deepEqual(nobody.to, ['Nobody yet'])
  assert.deepEqual(nobody.chip, { tone: 'warn', label: 'Waiting' })
  assert.match(nobody.why, /WEEKLY_DIGEST_TO is not an email address/)
  assert.deepEqual(nobody.last, [{ who: null, text: 'None sent yet', tone: 'plain' }])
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
  const text = digestCardText({ ...ON, recipients: [to('juan@camulaw.com', SENT)] }, 'es')
  assert.equal(text.chip.label, 'Activada')
  assert.match(text.next, /vie.*11.*dic.*7:00/i)
  assert.match(text.last[0].text, /^Semana del 27 nov – 3 dic: enviado el vie/i)
  const off = digestCardText(OFF, 'es')
  assert.equal(off.next, 'Ninguno mientras esté apagado')
  assert.match(off.why, /WEEKLY_DIGEST_ENABLED=true/)
  assert.notEqual(off.why, digestCardText(OFF).why)
  assert.notEqual(off.next, digestCardText(OFF).next)
  assert.notEqual(off.last[0].text, digestCardText(OFF).last[0].text)
})
