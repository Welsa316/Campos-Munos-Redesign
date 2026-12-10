// The one inbox: website messages, WhatsApp chats and text conversations in
// a single list, newest activity first, each row saying which channel it
// came through. A row is one conversation on one channel: the same person on
// two channels is two rows (several clients can share a phone number, so
// nothing is merged by guesswork), and each row names the other channels
// that number also has a conversation on.
//
// Each channel keeps its own rules and its own detail (routes/submissions.js,
// whatsapp/inbox.js, sms/inbox.js); this only lists. An account sees the
// channels it may read: crm.view, whatsapp.view, sms.view.
import { listConversations as listWhatsApp, foldText, MAX_SEARCH_LENGTH } from '../whatsapp/inbox.js'
import { listSmsConversations, smsNamesOnFile, smsWaiting } from '../sms/inbox.js'
import { hiddenSql } from '../whatsapp/hiddenSql.js'
import { phoneKey } from '../utils/phone.js'

export const CHANNELS = Object.freeze(['web', 'whatsapp', 'sms'])
export const CHANNEL_CAPABILITY = Object.freeze({ web: 'crm.view', whatsapp: 'whatsapp.view', sms: 'sms.view' })
// open: not archived or closed. unread: nobody has read it (a website
// message) or the person wrote last (a chat). mine: assigned to me.
// closed: archived website messages and closed chats.
export const VIEWS = Object.freeze(['open', 'unread', 'mine', 'closed'])
export const PAGE = 60
// The order of channels among rows that share an instant, and each row key's channel.
const ORDER = CHANNELS
const KEY_CHANNEL = { web: 'web', wa: 'whatsapp', sms: 'sms' }

const NAME_SQL = (alias) => `COALESCE(NULLIF(TRIM(${alias}.display_name), ''), split_part(${alias}.email, '@', 1))`
const FOLD_SQL = (expr) => `translate(lower(${expr}), 'áàäâãéèëêíìïîóòöôõúùüûñçÁÀÄÂÃÉÈËÊÍÌÏÎÓÒÖÔÕÚÙÜÛÑÇ', 'aaaaaeeeeiiiiooooouuuuncaaaaaeeeeiiiiooooouuuunc')`

const LEAD_VIEWS = {
  open: 's.is_archived = FALSE',
  unread: 's.is_archived = FALSE AND s.is_read = FALSE',
  mine: 's.is_archived = FALSE AND s.owner_id = $ME',
  closed: 's.is_archived = TRUE',
}

/**
 * "Older than the cursor", as SQL. The inbox is ordered by time (to the
 * millisecond), then channel, then id downward; a cursor is the last row
 * shown. cursor: { at, tie } where tie says which rows of this channel at
 * that same instant are still to come: 'all', 'none', or { below: id }.
 */
export function olderSql(timeExpr, idExpr, cursor, param) {
  const at = param(cursor.at)
  const same = cursor.tie === 'all' ? 'TRUE' : cursor.tie === 'none' ? 'FALSE' : `${idExpr} < ${param(cursor.tie.below)}`
  return `(${timeExpr} < ${at} OR (${timeExpr} = ${at} AND ${same}))`
}
const isOlder = (time, id, cursor) => {
  const t = new Date(time).getTime()
  const c = cursor.at.getTime()
  return t < c || (t === c && (cursor.tie === 'all' || (cursor.tie !== 'none' && id < cursor.tie.below)))
}

async function listLeads(db, { view, accountId, q, before, limit, leadStatus = null, consultationType = null }) {
  const term = typeof q === 'string' ? q.replace(/\s+/g, ' ').trim().slice(0, MAX_SEARCH_LENGTH) : ''
  const params = []
  const param = (v) => `$${params.push(v)}`
  const filters = []
  if (term) {
    const like = param(`%${foldText(term).replace(/[\\%_]/g, '\\$&')}%`)
    const digits = term.replace(/\D/g, '')
    filters.push(`(${FOLD_SQL("s.first_name || ' ' || s.last_name")} LIKE ${like} OR ${FOLD_SQL("COALESCE(s.email, '')")} LIKE ${like}
      OR ${FOLD_SQL("COALESCE(s.message, '')")} LIKE ${like}
      ${digits.length >= 3 ? `OR regexp_replace(COALESCE(s.phone, ''), '[^0-9]', '', 'g') LIKE ${param(`%${digits}%`)}` : ''})`)
  } else {
    const rule = LEAD_VIEWS[view] || LEAD_VIEWS.open
    // The account is a parameter only for the view that names it.
    filters.push(rule.includes('$ME') ? rule.replace('$ME', param(accountId)) : rule)
  }
  if (leadStatus) filters.push(`s.status = ${param(leadStatus)}`)
  if (consultationType) filters.push(`s.consultation_type = ${param(consultationType)}`)
  if (before) filters.push(olderSql("date_trunc('milliseconds', s.created_at)", 's.id', before, param))
  const { rows } = await db.query(
    `SELECT s.id, s.first_name, s.last_name, s.email, s.phone, LEFT(s.message, 200) AS message, s.is_read, s.is_archived, s.source,
            s.consultation_type, s.location, s.status, s.created_at, s.owner_id, ${NAME_SQL('u')} AS owner_name,
            (SELECT COUNT(*) FROM lead_notes n WHERE n.submission_id = s.id)::int AS note_count,
            (SELECT ec.color FROM entry_colors ec WHERE ec.kind = 'lead' AND ec.key = s.id::text) AS color
       FROM submissions s LEFT JOIN admin_users u ON u.id = s.owner_id
      WHERE ${filters.join(' AND ')} ORDER BY s.created_at DESC, s.id DESC LIMIT ${limit}`,
    params
  )
  return rows.map((r) => ({
    key: `web-${r.id}`, channel: 'web', id: Number(r.id),
    name: `${r.first_name || ''} ${r.last_name || ''}`.trim() || r.email || null,
    phone: r.phone || null, phoneKey: phoneKey(r.phone) || null, email: r.email || null,
    preview: r.message || null, previewType: null, match: null,
    at: r.created_at, lastDirection: 'in',
    // Nobody has opened it yet.
    waiting: !r.is_read && !r.is_archived,
    closed: r.is_archived,
    assignee: r.owner_id ? { id: r.owner_id, name: r.owner_name } : null,
    labels: [],
    // What only a website message has: its place in the pipeline, what it is about, and how it arrived.
    lead: { status: r.status, consultationType: r.consultation_type, location: r.location, source: r.source, noteCount: r.note_count, color: r.color, isRead: r.is_read },
  }))
}

const chatRow = (channel) => (c) => ({
  key: `${channel === 'whatsapp' ? 'wa' : 'sms'}-${c.id}`, channel, id: c.id,
  name: c.name || null, phone: c.phone, phoneKey: phoneKey(c.phone) || null, email: null,
  preview: c.preview, previewType: c.previewType ?? null, match: c.match ?? null,
  at: c.lastAt, lastDirection: c.lastDirection,
  // The person wrote last: someone owes them an answer.
  waiting: Boolean(c.needsReply),
  closed: c.status === 'closed',
  assignee: c.assignee, labels: c.labels || [],
  lead: null,
})

// WhatsApp's own views have no "unread": it is the open chats where the client spoke last.
async function listWhatsAppRows(db, { view, accountId, q, before, limit, now, labelId = null }) {
  const rows = await listWhatsApp(db, { view: view === 'unread' ? 'open' : view, accountId, q, labelId, now })
  return rows
    .filter((c) => c.lastAt && (view !== 'unread' || q || c.needsReply) && (!before || isOlder(c.lastAt, c.id, before)))
    .slice(0, limit).map(chatRow('whatsapp'))
}

/**
 * One page of the inbox. channels: which the account may read (and asked
 * for). Returns { rows, next }: next is { before, key } to pass back for the
 * following, older page, or null when this is the end. The cursor is the
 * last row's time and key, so rows that share a millisecond are neither
 * skipped nor repeated.
 */
export async function listInbox(db, { channels: allowed = CHANNELS, view = 'open', accountId = null, q = '', before = null, beforeKey = null, limit = PAGE, now = new Date(), labelId = null, leadStatus = null, consultationType = null } = {}) {
  // A filter only one channel has narrows the list to that channel: a label
  // is a WhatsApp chat's, a status or a kind of consultation a website message's.
  const channels = allowed.filter((c) => (!labelId || c === 'whatsapp') && (!(leadStatus || consultationType) || c === 'web'))
  const v = VIEWS.includes(view) ? view : 'open'
  const max = Math.min(Math.max(Number(limit) || PAGE, 1), 100)
  // The cursor as each channel must read it: at the cursor's own instant, a
  // channel listed after the cursor's has all its rows still to come, one
  // listed before it has none, and the cursor's own has those with a lower id.
  const m = before instanceof Date && !Number.isNaN(before.getTime()) ? /^(web|wa|sms)-(\d{1,18})$/.exec(String(beforeKey ?? '')) : null
  const cursorFor = (channel) => {
    if (!m) return null
    const mine = ORDER.indexOf(channel)
    const theirs = ORDER.indexOf(KEY_CHANNEL[m[1]])
    return { at: before, tie: mine > theirs ? 'all' : mine < theirs ? 'none' : { below: Number(m[2]) } }
  }
  // One more than asked from each: whether anything older exists.
  const opts = (channel) => ({ view: v, accountId, q, before: cursorFor(channel), limit: max + 1, now, labelId, leadStatus, consultationType })
  // The database is asked in two rounds, each sent all at once, because
  // every wait on it is felt in the page: first the channels' lists, then
  // what the rows of this page need (the texts' names on file, and the
  // other channels each number is on).
  const lists = await Promise.all([
    channels.includes('web') ? listLeads(db, opts('web')) : [],
    channels.includes('whatsapp') ? listWhatsAppRows(db, opts('whatsapp')) : [],
    channels.includes('sms') ? listSmsConversations(db, { ...opts('sms'), named: false }).then((rows) => rows.map(chatRow('sms'))) : [],
  ])
  const at = (r) => new Date(r.at).getTime()
  const all = lists.flat().sort((a, b) => at(b) - at(a) || ORDER.indexOf(a.channel) - ORDER.indexOf(b.channel) || b.id - a.id)
  const rows = all.slice(0, max)
  await Promise.all([addOtherChannels(db, rows, allowed), nameTexts(db, rows)])
  const last = rows[rows.length - 1]
  return { rows, next: all.length > max && last ? { before: new Date(last.at).toISOString(), key: last.key } : null }
}

// A text conversation with no name saved on it takes the name on file for
// its number: a client's, else the lead's.
async function nameTexts(db, rows) {
  const texts = rows.filter((r) => r.channel === 'sms' && !r.name)
  if (!texts.length) return
  const names = await smsNamesOnFile(db, texts.map((r) => r.phoneKey))
  for (const r of texts) r.name = names.get(r.phoneKey) ?? null
}

// The other channels the same number has a conversation on, among those the
// account may read: [{ channel, id }].
async function addOtherChannels(db, rows, channels) {
  const keys = [...new Set(rows.map((r) => r.phoneKey).filter(Boolean))]
  for (const r of rows) r.also = []
  if (!keys.length) return
  // Asked together: one wait on the database, not one per channel.
  const found = (await Promise.all([
    channels.includes('whatsapp') && db.query(
      `SELECT 'whatsapp' AS channel, c.id, cm_phone_key(c.wa_id) AS key FROM wa_conversations c WHERE cm_phone_key(c.wa_id) = ANY($1) AND NOT ${hiddenSql('c.wa_id')}`, [keys]
    ),
    channels.includes('sms') && db.query(
      `SELECT 'sms' AS channel, c.id, c.phone_key AS key FROM sms_conversations c WHERE c.phone_key = ANY($1) AND NOT ${hiddenSql('c.number')}
          AND EXISTS (SELECT 1 FROM sms_messages m WHERE m.conversation_id = c.id)`, [keys]
    ),
    // The newest website message from that number.
    channels.includes('web') && db.query(
      `SELECT DISTINCT ON (cm_phone_key(s.phone)) 'web' AS channel, s.id, cm_phone_key(s.phone) AS key FROM submissions s
        WHERE cm_phone_key(s.phone) = ANY($1) ORDER BY cm_phone_key(s.phone), s.created_at DESC`, [keys]
    ),
  ])).flatMap((r) => (r ? r.rows : []))
  for (const r of rows) {
    if (!r.phoneKey) continue
    r.also = found.filter((f) => f.key === r.phoneKey && f.channel !== r.channel).map((f) => ({ channel: f.channel, id: Number(f.id) }))
  }
}

/** How many conversations are waiting on each channel the account may read: { web, whatsapp, sms }. */
export async function inboxWaiting(db, { channels = CHANNELS, now = new Date() } = {}) {
  const out = {}
  await Promise.all([
    channels.includes('web') && db.query('SELECT COUNT(*)::int AS n FROM submissions WHERE is_read = FALSE AND is_archived = FALSE').then((r) => { out.web = r.rows[0].n }),
    channels.includes('whatsapp') && listWhatsApp(db, { view: 'open', now }).then((rows) => { out.whatsapp = rows.filter((c) => c.needsReply).length }),
    channels.includes('sms') && smsWaiting(db).then((n) => { out.sms = n }),
  ].filter(Boolean))
  return out
}

export default { listInbox, inboxWaiting, CHANNELS, CHANNEL_CAPABILITY, VIEWS }
