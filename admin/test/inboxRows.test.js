// The one inbox, the parts with no browser in them (src/modules/inbox/):
// which conversation an address opens, how pages of the list are joined,
// how a thread's messages are gathered by day, and that every channel has
// an icon the portal has registered and a name in both languages.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CHANNEL, CHANNEL_KEYS, targetFromQuery, sameTarget, rowTarget, mergePages, totalWaiting } from '../src/modules/inbox/channels.js'
import { groupByDay } from '../src/modules/inbox/threadDays.js'
import { ICONS } from '../src/icons.js'
import { INBOX } from '../src/i18n/inbox.js'
import { CHANNELS as SERVER_CHANNELS, VIEWS as SERVER_VIEWS } from '../../server/inbox/list.js'

test('the portal knows exactly the channels and views the server lists', () => {
  assert.deepEqual([...CHANNEL_KEYS].sort(), [...SERVER_CHANNELS].sort())
  for (const lang of ['en', 'es']) {
    for (const c of SERVER_CHANNELS) {
      assert.ok(INBOX[lang][`channel.${c}`] && INBOX[lang][`channel.${c}.long`], `channel.${c} in ${lang}`)
    }
    for (const v of SERVER_VIEWS) assert.ok(INBOX[lang][`view.${v}`] && INBOX[lang][`empty.${v}`], `view.${v} in ${lang}`)
  }
})

test('every channel has a registered icon of its own', () => {
  const registered = new Set(ICONS.map((i) => i.iconName))
  const icons = CHANNEL_KEYS.map((c) => CHANNEL[c].icon)
  for (const icon of [...icons, 'layer-group']) assert.ok(registered.has(icon), `${icon} is in src/icons.js`)
  assert.equal(new Set(icons).size, icons.length, 'no two channels look the same')
})

test('an address opens one conversation: a website message, a WhatsApp chat or a text', () => {
  assert.deepEqual(targetFromQuery({ lead: '12' }), { channel: 'web', id: 12 })
  assert.deepEqual(targetFromQuery({ wa: '3' }), { channel: 'whatsapp', id: 3 })
  assert.deepEqual(targetFromQuery({ sms: '9' }), { channel: 'sms', id: 9 })
  // The form old notifications, emails and the desktop app already carry.
  assert.deepEqual(targetFromQuery({ lead: '12', tab: 'x' }), { channel: 'web', id: 12 })
  // Not a whole positive number: nothing is opened.
  for (const bad of [{}, { lead: '' }, { lead: '0' }, { lead: '-4' }, { lead: '1.5' }, { lead: '12abc' }, { wa: 'null' }, { sms: '99999999999999' }, { other: '5' }]) {
    assert.equal(targetFromQuery(bad), null, JSON.stringify(bad))
  }
  assert.deepEqual(targetFromQuery({ lead: ['7', '8'] }), { channel: 'web', id: 7 }, 'a repeated parameter: the first')
  assert.equal(targetFromQuery(undefined), null)
})

test('a row is the conversation it stands for, told apart by channel as well as id', () => {
  const lead = { key: 'web-5', channel: 'web', id: 5 }
  assert.deepEqual(rowTarget(lead), { channel: 'web', id: 5 })
  assert.equal(sameTarget({ channel: 'web', id: 5 }, lead), true)
  // WhatsApp chat 5 is not website message 5.
  assert.equal(sameTarget({ channel: 'whatsapp', id: 5 }, lead), false)
  assert.equal(sameTarget(null, lead), false)
})

test('a fresh page is joined to older pages already loaded, with no row twice', () => {
  const older = [{ key: 'wa-2', v: 'old' }, { key: 'web-1', v: 'old' }]
  // wa-2 got a new message: it is on the fresh page now, at the top.
  const fresh = [{ key: 'wa-2', v: 'new' }, { key: 'sms-9', v: 'new' }]
  assert.deepEqual(mergePages(fresh, older), [{ key: 'wa-2', v: 'new' }, { key: 'sms-9', v: 'new' }, { key: 'web-1', v: 'old' }])
  assert.deepEqual(mergePages([], older), older)
  assert.deepEqual(mergePages(fresh, []), fresh)
})

test('the count in the header is everyone waiting, on the channels the account reads', () => {
  assert.equal(totalWaiting({ web: 3, whatsapp: 2, sms: 1 }), 6)
  assert.equal(totalWaiting({ whatsapp: 2 }), 2, 'an account without website messages or texts')
  assert.equal(totalWaiting({}), 0)
  assert.equal(totalWaiting(undefined), 0)
  assert.equal(totalWaiting({ web: '4', other: 99 }), 4, 'only the three channels count')
})

test('a thread says each day once, above that day’s messages', () => {
  const at = (iso) => ({ at: iso })
  // Local times, so the days are the reader's own.
  const d = (day, h) => new Date(2026, 10, day, h, 0).toISOString()
  const groups = groupByDay([at(d(12, 9)), at(d(12, 23)), at(d(13, 0)), at(d(16, 15)), at(d(16, 16))], (date) => `day ${date.getDate()}`)
  assert.deepEqual(groups.map((g) => [g.label, g.messages.length]), [['day 12', 2], ['day 13', 1], ['day 16', 2]])
  assert.deepEqual(groupByDay([]), [])
  // A message whose time cannot be read is kept, with the day before it.
  const odd = groupByDay([at(d(12, 9)), { at: 'not a time', body: 'x' }, at(d(12, 10))], (date) => `day ${date.getDate()}`)
  assert.deepEqual(odd.map((g) => g.messages.length), [3])
  assert.equal(groupByDay([{ at: null }]).length, 1, 'never dropped')
})
