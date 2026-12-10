// Text messages in the staff inbox: one conversation per phone number, read
// from RingCentral's message store and answered from the portal.
//
// What staff see is a copy of what RingCentral holds, both directions, so a
// text someone sent from RingCentral's own app is in the thread too
// (syncSmsMessages, run every half minute from index.js while SMS_INBOX_ENABLED
// is 'true'; the first run reads the last 90 days).
//
// A text is sent from here only when ALL of these hold, checked on the
// server (smsBlocker):
//   - SMS_INBOX_SENDING_ENABLED is 'true';
//   - texts are being read: the last successful read was within half an
//     hour. A STOP the portal cannot see is one it cannot honour;
//   - the person may be texted: they have texted the firm, or they are a
//     website lead who ticked "you may text me" on the form (the firm's
//     rule, decided 2026-12-08);
//   - they have not asked to stop: not on the opt-out list the automations
//     use (automation/suppression.js), and their last STOP or START in the
//     thread was not a STOP;
//   - RingCentral can send from the firm's number right now.
// A number kept out of the portal (whatsapp/hiddenSql.js: a colleague's own
// phone, a personal chat someone hid) is kept out of here as well.
// Logs and audit rows carry ids and outcomes, never numbers or message text.
import { audit } from '../billing/audit.js'
import { classifyInbound, suppress, unsuppress, suppressionReason } from '../automation/suppression.js'
import { getState, noteSuccess, noteFailure } from '../automation/state.js'
import { deliveryErrorKind } from '../integrations/ringcentral/sms.js'
import { displayName, accountsWith } from '../auth/account.js'
import { hiddenSql } from '../whatsapp/hiddenSql.js'
import { foldText, waiting } from '../whatsapp/inbox.js'
import { saveContactName, savedNameSql, cleanName, MAX_SAVED_NAME_LENGTH as NAME_MAX } from '../contacts/names.js'
import { recordAttachments, mediaFor, unlistedState } from './media.js'

export const HISTORY_DAYS = 90
export const SYNC_EVERY_MS = 30 * 1000
/** How recently texts must have been read for one to be sent. */
export const READ_FRESH_MS = 30 * 60 * 1000
// A STOP or START older than this when the inbox first reads its history is
// not replayed onto the opt-out list: someone may have lifted it by hand
// since. The thread itself still stops a text to someone whose last word
// was STOP (smsBlocker).
const KEYWORD_REPLAY_MS = 24 * 60 * 60 * 1000
const OVERLAP_MS = 10 * 60 * 1000
const STATE_KEY = 'sms_inbox'
export const MAX_TEXT_LENGTH = 1000
export const MAX_NOTE_LENGTH = 2000
export const MAX_SAVED_NAME_LENGTH = NAME_MAX
export const MAX_SEARCH_LENGTH = 80
const CLIENT_KEY_RE = /^[A-Za-z0-9-]{8,64}$/
// A sent text that RingCentral's store reports before our own row has its
// id is matched to that row by conversation, words and time.
const MATCH_WINDOW_MS = 5 * 60 * 1000

export class SmsError extends Error {
  constructor(message, status = 400, code = 'sms_error') {
    super(message)
    this.status = status
    this.code = code
  }
}

export const smsInboxEnabled = (env = process.env) => String(env.SMS_INBOX_ENABLED ?? '').trim().toLowerCase() === 'true'
export const smsSendingEnabled = (env = process.env) => String(env.SMS_INBOX_SENDING_ENABLED ?? '').trim().toLowerCase() === 'true'

const NAME_SQL = (alias) => `COALESCE(NULLIF(TRIM(${alias}.display_name), ''), split_part(${alias}.email, '@', 1))`
// RingCentral's delivery states as the thread shows them.
const OUT_STATUS = { Queued: 'sent', Sent: 'sent', Delivered: 'delivered', DeliveryFailed: 'failed', SendingFailed: 'failed' }

// --- reading from RingCentral -------------------------------------------------------

/**
 * Copy texts from RingCentral's message store into the inbox. Returns
 * { read, new, updated, optOuts } or throws what RingCentral threw (the
 * failure is recorded first). Safe to run again over the same messages.
 */
export async function syncSmsMessages(db, sms, { now = new Date(), log = null } = {}) {
  const state = await getState(db, STATE_KEY)
  const lastOk = state?.details?.lastOkAt
  const first = !lastOk
  const from = first ? new Date(now.getTime() - HISTORY_DAYS * 24 * 3600 * 1000) : new Date(new Date(lastOk).getTime() - OVERLAP_MS)
  let messages
  try {
    messages = await sms.messages({ dateFrom: from })
  } catch (err) {
    await noteFailure(db, STATE_KEY, err?.code || err?.name || 'error', { lastRunAt: now.toISOString() })
    throw err
  }
  const out = { read: messages.length, new: 0, updated: 0, optOuts: 0 }
  const hidden = new Map()
  for (const m of messages) {
    if (!hidden.has(m.otherKey)) {
      hidden.set(m.otherKey, (await db.query(`SELECT ${hiddenSql('$1::text')} AS yes`, [m.otherNumber])).rows[0].yes)
    }
    if (hidden.get(m.otherKey)) continue
    const kind = m.direction === 'in' ? classifyInbound(m.text) : 'reply'
    const status = m.direction === 'in' ? 'received' : (OUT_STATUS[m.status] || 'sent')
    // Already here: only a sent text's delivery can have moved on.
    const known = (await db.query('SELECT id, status, has_attachment, attachments_read_at FROM sms_messages WHERE rc_message_id = $1', [m.id])).rows[0]
    if (known) {
      // Read before its pictures were kept: the listing names them now.
      if (known.has_attachment && !known.attachments_read_at && Array.isArray(m.attachments)) await recordAttachments(db, known.id, m.attachments)
      if (m.direction === 'out' && known.status !== status && known.status !== 'failed') {
        await db.query('UPDATE sms_messages SET status = $2, error_code = $3, updated_at = NOW() WHERE id = $1', [known.id, status, m.errorCode])
        out.updated++
        await noteDeliveryError(db, m)
      }
      continue
    }
    const conv = (await db.query(
      `INSERT INTO sms_conversations (phone_key, number) VALUES ($1, $2)
       ON CONFLICT (phone_key) DO UPDATE SET number = EXCLUDED.number RETURNING id`,
      [m.otherKey, m.otherNumber]
    )).rows[0]
    if (m.direction === 'out') {
      // Ours, sent a moment ago, whose id had not been written yet (or whose
      // outcome was never learnt): this is that text, and it did go out.
      const mine = (await db.query(
        `UPDATE sms_messages SET rc_message_id = $2, status = $3, error_code = $4, updated_at = NOW()
          WHERE id = (SELECT id FROM sms_messages WHERE conversation_id = $1 AND direction = 'out' AND rc_message_id IS NULL
                         AND body = $5 AND status IN ('pending', 'unknown') AND ABS(EXTRACT(EPOCH FROM (at - $6::timestamptz))) * 1000 < $7
                       ORDER BY at LIMIT 1)
          RETURNING id`,
        [conv.id, m.id, status, m.errorCode, m.text, m.at, MATCH_WINDOW_MS]
      )).rowCount
      if (mine) { out.updated++; continue }
    }
    // The opt-out is recorded BEFORE the text is stored: if anything fails in
    // between, the next run does it again instead of finding the text
    // already here and skipping a STOP nobody acted on.
    const recent = now.getTime() - m.at.getTime() < KEYWORD_REPLAY_MS
    if (kind === 'opt_out' && (!first || recent)) {
      if ((await suppress(db, { channel: 'sms', address: m.otherKey, reason: 'opt_out', source: 'sms_stop' })).created) out.optOuts++
    }
    const ins = await db.query(
      `INSERT INTO sms_messages (conversation_id, rc_message_id, direction, body, has_attachment, kind, status, error_code, at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (rc_message_id) DO NOTHING RETURNING id`,
      [conv.id, m.id, m.direction, m.text.slice(0, 5000), m.hasAttachment, kind, status, m.errorCode, m.at]
    )
    if (!ins.rowCount) continue
    out.new++
    if (m.hasAttachment && Array.isArray(m.attachments)) await recordAttachments(db, ins.rows[0].id, m.attachments)
    if (kind === 'opt_in' && (!first || recent)) await unsuppress(db, { channel: 'sms', address: m.otherKey, onlyReason: 'opt_out' })
    // They wrote again: a closed conversation is open again. (Not while the
    // history is first read: nothing is closed yet. After that a text that
    // is new here is one nobody had seen when the conversation was closed.)
    if (m.direction === 'in') {
      if (!first) await db.query(`UPDATE sms_conversations SET status = 'open', closed_at = NULL, closed_by = NULL, updated_at = NOW() WHERE id = $1 AND status = 'closed'`, [conv.id])
    } else await noteDeliveryError(db, m)
  }
  await noteSuccess(db, STATE_KEY, { read: out.read, new: out.new, lastRunAt: now.toISOString(), lastOkAt: now.toISOString(), truncated: Boolean(messages.truncated) })
  if (out.new || out.optOuts) log?.info?.({ read: out.read, new: out.new, optOuts: out.optOuts }, 'Text messages read into the inbox')
  return out
}

// RingCentral says the carrier refused because the person opted out, or the
// number cannot take texts: the same list the automations obey learns it.
async function noteDeliveryError(db, m) {
  const meaning = deliveryErrorKind(m.errorCode)
  if (meaning) await suppress(db, { channel: 'sms', address: m.otherKey, reason: meaning, source: 'sms_delivery' }).catch(() => {})
}

/** Are texts being read? When, and whether the last read reached the end. */
export async function syncStatus(db, now = new Date()) {
  const d = (await getState(db, STATE_KEY))?.details || {}
  return {
    lastOkAt: d.lastOkAt ?? null,
    fresh: Boolean(d.lastOkAt) && Math.abs(now.getTime() - new Date(d.lastOkAt).getTime()) <= READ_FRESH_MS,
    truncated: Boolean(d.truncated),
  }
}

// --- who they are --------------------------------------------------------------------

// Names the firm already has for a phone key: the saved name wins, then the
// client on file, then the newest website lead with that number.
async function namesFor(db, keys) {
  const out = new Map()
  if (!keys.length) return out
  // Asked together: one wait on the database for both.
  const [leads, clients] = await Promise.all([
    db.query(
      `SELECT DISTINCT ON (cm_phone_key(s.phone)) cm_phone_key(s.phone) AS key, s.id, TRIM(s.first_name || ' ' || s.last_name) AS name, s.sms_consent_at
         FROM submissions s WHERE cm_phone_key(s.phone) = ANY($1) ORDER BY cm_phone_key(s.phone), s.created_at DESC`, [keys]
    ),
    db.query(
      `SELECT DISTINCT ON (cm_phone_key(k.phone_e164)) cm_phone_key(k.phone_e164) AS key, bc.display_name AS name
         FROM billing_client_contacts k JOIN billing_clients bc ON bc.id = k.client_id
        WHERE k.phone_e164 IS NOT NULL AND cm_phone_key(k.phone_e164) = ANY($1) ORDER BY cm_phone_key(k.phone_e164), k.updated_at DESC`, [keys]
    ),
  ])
  for (const l of leads.rows) out.set(l.key, { lead: { id: Number(l.id), name: l.name || null } })
  for (const c of clients.rows) out.set(c.key, { ...(out.get(c.key) || {}), client: c.name })
  return out
}
const nameOf = (savedName, known) => savedName || known?.client || known?.lead?.name || null

/**
 * The name on file for each of these numbers (a client's, else the newest
 * lead's): Map of phone key to name. For a list read with named: false,
 * whose rows carry only the name saved on the conversation.
 */
export async function smsNamesOnFile(db, phoneKeys) {
  const known = await namesFor(db, [...new Set(phoneKeys.filter(Boolean))])
  return new Map([...known].map(([key, k]) => [key, nameOf(null, k)]).filter(([, name]) => name))
}

// --- the list --------------------------------------------------------------------------

const VIEWS = {
  open: "c.status = 'open'",
  unread: "c.status = 'open' AND l.direction = 'in' AND (c.read_through IS NULL OR l.at > c.read_through)",
  mine: "c.status = 'open' AND c.assigned_to = $ME",
  closed: "c.status = 'closed'",
}
const FOLD_SQL = (expr) => `translate(lower(${expr}), 'áàäâãéèëêíìïîóòöôõúùüûñçÁÀÄÂÃÉÈËÊÍÌÏÎÓÒÖÔÕÚÙÜÛÑÇ', 'aaaaaeeeeiiiiooooouuuuncaaaaaeeeeiiiiooooouuuunc')`

/**
 * Text conversations, newest activity first. view: open | unread (the
 * person wrote last) | mine | closed. q searches every conversation, open
 * or closed: names, the number, and what any text says. before is the
 * inbox's cursor ({ at, tie }, see server/inbox/list.js) and limit the page size.
 * named: false leaves out the names on file (a second wait on the database)
 * for a caller that asks for them itself, with smsNamesOnFile, alongside
 * whatever else its rows need.
 */
export async function listSmsConversations(db, { view = 'open', accountId = null, q = '', before = null, limit = 100, named = true } = {}) {
  const term = typeof q === 'string' ? q.replace(/\s+/g, ' ').trim().slice(0, MAX_SEARCH_LENGTH) : ''
  const folded = foldText(term)
  const params = []
  const param = (v) => `$${params.push(v)}`
  const filters = [`NOT ${hiddenSql('c.number')}`]
  let like = null
  if (term) {
    like = param(`%${folded.replace(/[\\%_]/g, '\\$&')}%`)
    const digits = term.replace(/\D/g, '')
    // People the firm knows by name whose number this is.
    const named = (await db.query(
      `SELECT cm_phone_key(s.phone) AS key FROM submissions s WHERE ${FOLD_SQL("s.first_name || ' ' || s.last_name")} LIKE $1
       UNION SELECT cm_phone_key(k.phone_e164) FROM billing_client_contacts k JOIN billing_clients bc ON bc.id = k.client_id
        WHERE k.phone_e164 IS NOT NULL AND ${FOLD_SQL("COALESCE(bc.display_name, '')")} LIKE $1`, [params[0]]
    )).rows.map((r) => r.key).filter(Boolean)
    filters.push(`(
      ${FOLD_SQL(`COALESCE(${savedNameSql('c.phone_key')}, '')`)} LIKE ${like}
      OR c.phone_key = ANY(${param(named)})
      ${digits.length >= 3 ? `OR c.phone_key LIKE ${param(`%${digits.replace(/^1(?=\d{10}$)/, '')}%`)}` : ''}
      OR EXISTS (SELECT 1 FROM sms_messages m WHERE m.conversation_id = c.id AND ${FOLD_SQL('m.body')} LIKE ${like})
    )`)
  } else {
    const rule = VIEWS[view] || VIEWS.open
    // The account is a parameter only for the view that names it.
    filters.push(rule.includes('$ME') ? rule.replace('$ME', param(accountId)) : rule)
  }
  // The inbox's cursor (server/inbox/list.js olderSql): to the millisecond, then by id.
  if (before) {
    const at = param(before.at)
    const same = before.tie === 'all' ? 'TRUE' : before.tie === 'none' ? 'FALSE' : `c.id < ${param(before.tie.below)}`
    filters.push(`(date_trunc('milliseconds', l.at) < ${at} OR (date_trunc('milliseconds', l.at) = ${at} AND ${same}))`)
  }
  const max = Math.min(Math.max(Number(limit) || 100, 1), 200)
  const { rows } = await db.query(
    `SELECT c.id, c.phone_key, c.number, c.status, c.read_through, ${savedNameSql('c.phone_key')} AS saved_name, c.assigned_to, ${NAME_SQL('u')} AS assigned_name,
            l.at AS last_at, l.direction AS last_direction, LEFT(l.body, 140) AS preview, l.has_attachment AS last_attachment,
            ${term ? `(SELECT m.body FROM sms_messages m WHERE m.conversation_id = c.id AND ${FOLD_SQL('m.body')} LIKE ${like} ORDER BY m.at DESC LIMIT 1)` : 'NULL'} AS match_body
       FROM sms_conversations c
       JOIN LATERAL (SELECT m.at, m.direction, m.body, m.has_attachment FROM sms_messages m
                      WHERE m.conversation_id = c.id AND m.status <> 'failed' ORDER BY m.at DESC, m.id DESC LIMIT 1) l ON TRUE
       LEFT JOIN admin_users u ON u.id = c.assigned_to
      WHERE ${filters.join(' AND ')}
      ORDER BY l.at DESC, c.id DESC LIMIT ${max}`,
    params
  )
  const known = named ? await namesFor(db, rows.map((r) => r.phone_key)) : new Map()
  return rows.map((r) => {
    const k = known.get(r.phone_key)
    return {
      id: Number(r.id), phone: r.number, name: nameOf(r.saved_name, k), status: r.status,
      assignee: r.assigned_to ? { id: r.assigned_to, name: r.assigned_name } : null,
      lastAt: r.last_at, lastDirection: r.last_direction,
      preview: r.preview || null, previewType: !r.preview && r.last_attachment ? 'image' : null,
      match: r.match_body ? snippetAround(r.match_body, folded) : null,
      needsReply: waiting(r.last_direction, r.status, r.last_at, r.read_through),
    }
  })
}

function snippetAround(body, folded) {
  const text = String(body ?? '').replace(/\s+/g, ' ')
  const at = foldText(text).indexOf(folded)
  if (at < 0) return text.slice(0, 140)
  const start = Math.max(0, at - 40)
  return `${start > 0 ? '…' : ''}${text.slice(start, at + folded.length + 80)}`
}

/** How many open text conversations are waiting for an answer. */
export async function smsWaiting(db) {
  return (await db.query(
    `SELECT COUNT(*)::int AS n FROM sms_conversations c
       JOIN LATERAL (SELECT m.direction, m.at FROM sms_messages m WHERE m.conversation_id = c.id AND m.status <> 'failed' ORDER BY m.at DESC, m.id DESC LIMIT 1) l ON TRUE
      WHERE c.status = 'open' AND l.direction = 'in' AND (c.read_through IS NULL OR l.at > c.read_through) AND NOT ${hiddenSql('c.number')}`
  )).rows[0].n
}

// --- one conversation -------------------------------------------------------------------

async function loadConversation(db, id) {
  const c = (await db.query(`SELECT c.*, ${savedNameSql('c.phone_key')} AS shared_name, ${hiddenSql('c.number')} AS hidden FROM sms_conversations c WHERE c.id = $1`, [id])).rows[0]
  if (!c || c.hidden) throw new SmsError('Conversation not found', 404, 'not_found')
  return c
}

/**
 * Why a text cannot be sent to this conversation right now, or null when it
 * can. `sms` is the RingCentral provider (createRingCentralSms), or null
 * when RingCentral is not configured.
 */
export async function smsBlocker(db, conv, { env = process.env, sms = null, now = new Date() } = {}) {
  if (!smsSendingEnabled(env)) {
    return { code: 'sending_disabled', message: 'Sending texts from the portal is switched off. An administrator turns it on (SMS_INBOX_SENDING_ENABLED). Until then, answer in RingCentral.' }
  }
  if (!(await syncStatus(db, now)).fresh) {
    return { code: 'not_reading', message: 'The portal has not been able to read texts from RingCentral for over half an hour, so it cannot see whether this person asked to stop. Answer in RingCentral, and tell an administrator.' }
  }
  const last = (await db.query(
    `SELECT kind FROM sms_messages WHERE conversation_id = $1 AND direction = 'in' AND kind IN ('opt_out', 'opt_in') ORDER BY at DESC, id DESC LIMIT 1`, [conv.id]
  )).rows[0]
  if (last?.kind === 'opt_out') return { code: 'opted_out', message: 'This person texted STOP. They must text START before the firm can text them again.' }
  const why = await suppressionReason(db, { channel: 'sms', address: conv.phone_key })
  if (why === 'invalid') return { code: 'cannot_receive', message: 'This number cannot receive texts (a landline, or the carrier refused it).' }
  if (why) return { code: 'opted_out', message: 'This number is on the firm’s do-not-text list.' }
  const wrote = (await db.query(`SELECT 1 FROM sms_messages WHERE conversation_id = $1 AND direction = 'in' LIMIT 1`, [conv.id])).rowCount > 0
  if (!wrote) {
    const agreed = (await db.query('SELECT 1 FROM submissions WHERE cm_phone_key(phone) = $1 AND sms_consent_at IS NOT NULL LIMIT 1', [conv.phone_key])).rowCount > 0
    if (!agreed) return { code: 'no_consent', message: 'This person has not texted the firm, and did not tick “you may text me” on the website form. Call or email them instead.' }
  }
  if (!sms) return { code: 'not_configured', message: 'RingCentral is not set up on the server, so texts cannot be sent.' }
  const until = await sms.backoffUntil(now)
  if (until) return { code: 'busy', message: 'RingCentral asked the portal to wait before sending more texts. Try again in a minute.' }
  const cap = await sms.capability()
  if (!cap.available) return { code: 'cannot_send', message: 'RingCentral cannot send texts from the firm’s number right now. An administrator can see why on the Automation page, under Text messages.' }
  return null
}

const RECEIPT = { pending: 'pending', sent: 'sent', delivered: 'delivered', failed: 'failed', unknown: 'unknown' }

export async function getSmsConversation(db, id, { env = process.env, sms = null, now = new Date() } = {}) {
  const c = await loadConversation(db, id)
  const [messages, notes, known, assignee] = await Promise.all([
    db.query(
      `SELECT m.id, m.direction, m.body, m.has_attachment, m.attachments_read_at, m.attachment_tries, m.rc_message_id,
              m.kind, m.status, m.error_code, m.at, m.sent_by, ${NAME_SQL('u')} AS by_name,
              EXISTS (SELECT 1 FROM automation_messages am WHERE am.channel = 'sms' AND am.provider_id = m.rc_message_id) AS automatic
         FROM sms_messages m LEFT JOIN admin_users u ON u.id = m.sent_by
        WHERE m.conversation_id = $1 ORDER BY m.at, m.id`, [id]
    ),
    db.query(
      `SELECT n.id, n.body, n.created_at AS at, ${NAME_SQL('u')} AS author FROM sms_conversation_notes n
         LEFT JOIN admin_users u ON u.id = n.author_id WHERE n.conversation_id = $1 ORDER BY n.created_at`, [id]
    ),
    namesFor(db, [c.phone_key]),
    c.assigned_to ? db.query(`SELECT id, ${NAME_SQL('u')} AS name FROM admin_users u WHERE id = $1`, [c.assigned_to]) : null,
  ])
  const k = known.get(c.phone_key)
  const media = await mediaFor(db, messages.rows.filter((m) => m.has_attachment).map((m) => m.id))
  const blocker = await smsBlocker(db, c, { env, sms, now })
  return {
    id: Number(c.id), phone: c.number, status: c.status,
    savedName: c.shared_name ?? null, client: k?.client ?? null, lead: k?.lead ?? null,
    assignee: assignee?.rows[0] || null,
    messages: messages.rows.map((m) => ({
      key: `sms-${m.id}`, direction: m.direction, at: m.at, body: m.body || null, attachment: m.has_attachment,
      // The pictures and files themselves (GET /api/sms/media/:id), and, while
      // there are none yet, whether they are on the way or not available.
      media: media.get(String(m.id)) || [],
      attachmentState: media.has(String(m.id)) ? null : unlistedState(m, now),
      // Who sent an outgoing text: a person here, an automation, or someone in RingCentral's own app.
      by: m.direction === 'out' ? (m.by_name || null) : null,
      origin: m.direction === 'in' ? 'client' : m.sent_by ? 'portal' : m.automatic ? 'automatic' : 'ringcentral',
      status: m.direction === 'out' ? RECEIPT[m.status] : null,
      error: m.status === 'failed' ? (m.error_code || 'failed') : null,
      optOut: m.kind === 'opt_out', optIn: m.kind === 'opt_in',
    })),
    notes: notes.rows.map((n) => ({ id: Number(n.id), body: n.body, at: n.at, author: n.author })),
    reply: blocker ? { allowed: false, ...blocker } : { allowed: true },
  }
}

/** Send a text typed by a person. Returns { message, duplicate }. */
export async function sendSmsReply(db, sms, { conversationId, body, clientKey, account, env = process.env, now = new Date(), log } = {}) {
  const text = typeof body === 'string' ? body.trim() : ''
  if (!text) throw new SmsError('Write a message first')
  if (text.length > MAX_TEXT_LENGTH) throw new SmsError(`A text can be at most ${MAX_TEXT_LENGTH} characters`)
  if (typeof clientKey !== 'string' || !CLIENT_KEY_RE.test(clientKey)) throw new SmsError('Missing or invalid clientKey')
  const c = await loadConversation(db, conversationId)
  const idempotencyKey = `staff-${account.id}-${clientKey}`
  // The same click arriving twice (double submit, a retried request) returns
  // the first attempt instead of sending again.
  const existing = (await db.query('SELECT * FROM sms_messages WHERE idempotency_key = $1', [idempotencyKey])).rows[0]
  if (existing) return { message: outJson(existing, account), duplicate: true }

  const blocker = await smsBlocker(db, c, { env, sms, now })
  if (blocker) throw new SmsError(blocker.message, 409, blocker.code)
  const { sender } = await sms.capability()

  // Written as pending first: a crash mid-send is never mistaken for "not sent".
  const inserted = (await db.query(
    `INSERT INTO sms_messages (conversation_id, direction, body, status, sent_by, idempotency_key, at)
     VALUES ($1, 'out', $2, 'pending', $3, $4, $5) ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`,
    [c.id, text, account.id, idempotencyKey, now]
  )).rows[0]
  if (!inserted) {
    const row = (await db.query('SELECT * FROM sms_messages WHERE idempotency_key = $1', [idempotencyKey])).rows[0]
    return { message: outJson(row, account), duplicate: true }
  }
  let res
  try {
    res = await sms.send({ from: sender, to: c.number, text }, { now })
  } catch (err) {
    log?.error?.({ err: err?.message, messageId: Number(inserted.id) }, 'Text send threw')
    res = { ok: false, outcome: 'unknown', code: 'exception' }
  }
  const status = res.ok ? (OUT_STATUS[res.status] || 'sent') : (res.outcome === 'failed' ? 'failed' : 'unknown')
  // The read from RingCentral may have matched this row to its message
  // already: keep the id it found.
  const row = (await db.query(
    `UPDATE sms_messages SET status = CASE WHEN rc_message_id IS NOT NULL AND $2 = 'unknown' THEN status ELSE $2 END,
            rc_message_id = COALESCE(rc_message_id, $3), error_code = $4, updated_at = NOW() WHERE id = $1 RETURNING *`,
    [inserted.id, status, res.id ?? null, res.ok ? null : String(res.code ?? '').slice(0, 60)]
  )).rows[0]
  if (!res.ok) {
    const meaning = deliveryErrorKind(res.code)
    if (meaning) await suppress(db, { channel: 'sms', address: c.phone_key, reason: meaning, source: 'sms_delivery', actorId: account.id }).catch(() => {})
  }
  if (status !== 'failed') {
    // Answering a conversation claims it when nobody had, and reopens it.
    await db.query(
      `UPDATE sms_conversations SET assigned_to = COALESCE(assigned_to, $2),
              assigned_by = CASE WHEN assigned_to IS NULL THEN $2 ELSE assigned_by END,
              assigned_at = CASE WHEN assigned_to IS NULL THEN NOW() ELSE assigned_at END,
              status = 'open', closed_at = NULL, closed_by = NULL, updated_at = NOW() WHERE id = $1`,
      [c.id, account.id]
    )
  }
  await audit(db, { actorId: account.id, action: 'sms.reply', entityType: 'sms_conversation', entityId: c.id, details: { messageId: Number(row.id), status } })
  log?.info?.({ conversationId: Number(c.id), messageId: Number(row.id), status }, 'Text sent from the portal')
  return { message: outJson(row, account), duplicate: false }
}

// A pending text older than this was cut off mid-send (a restart): it
// becomes 'unknown', which tells staff to check before sending again. The
// next read from RingCentral settles it if it did go out.
export const PENDING_MINUTES = 10
export async function sweepPendingTexts(db) {
  return (await db.query(
    `UPDATE sms_messages SET status = 'unknown', error_code = 'interrupted', updated_at = NOW()
      WHERE status = 'pending' AND created_at < NOW() - make_interval(mins => $1)`, [PENDING_MINUTES]
  )).rowCount
}

function outJson(row, account) {
  return {
    key: `sms-${row.id}`, direction: 'out', at: row.at, body: row.body, by: account.name, origin: 'portal',
    status: RECEIPT[row.status], error: row.status === 'failed' ? (row.error_code || 'failed') : null,
  }
}

/**
 * The conversation for a website lead's number, made if there is none yet,
 * so a person can start a text to someone who agreed to be texted. Whether
 * a text may go is still smsBlocker's to say.
 */
export async function openForLead(db, leadId) {
  const lead = (await db.query('SELECT phone, sms_consent_at FROM submissions WHERE id = $1', [leadId])).rows[0]
  if (!lead) throw new SmsError('Lead not found', 404, 'not_found')
  const digits = String(lead.phone ?? '').replace(/\D/g, '')
  const number = digits.length === 10 ? `+1${digits}` : digits.length === 11 && digits.startsWith('1') ? `+${digits}` : null
  if (!number) throw new SmsError('This lead has no United States mobile number on file.', 409, 'no_number')
  const key = number.slice(2)
  const has = (await db.query('SELECT id FROM sms_conversations WHERE phone_key = $1', [key])).rows[0]
  if (!has && !lead.sms_consent_at) {
    throw new SmsError('This person did not tick “you may text me” on the website form, and has not texted the firm. Call or email them instead.', 409, 'no_consent')
  }
  const c = has || (await db.query(
    `INSERT INTO sms_conversations (phone_key, number) VALUES ($1, $2) ON CONFLICT (phone_key) DO UPDATE SET number = EXCLUDED.number RETURNING id`, [key, number]
  )).rows[0]
  await loadConversation(db, c.id)
  return { id: Number(c.id) }
}

// --- what staff decide about a conversation ------------------------------------------------

export async function addNote(db, conversationId, body, { account }) {
  const text = typeof body === 'string' ? body.trim() : ''
  if (!text) throw new SmsError('Write a note first')
  if (text.length > MAX_NOTE_LENGTH) throw new SmsError(`A note can be at most ${MAX_NOTE_LENGTH} characters`)
  await loadConversation(db, conversationId)
  const row = (await db.query(
    'INSERT INTO sms_conversation_notes (conversation_id, author_id, body) VALUES ($1, $2, $3) RETURNING id, body, created_at', [conversationId, account.id, text]
  )).rows[0]
  await audit(db, { actorId: account.id, action: 'sms.note', entityType: 'sms_conversation', entityId: conversationId, details: { noteId: Number(row.id) } })
  return { id: Number(row.id), body: row.body, at: row.created_at, author: account.name }
}

/** Accounts a text conversation can be assigned to: enabled, and able to read texts. */
export async function listAssignees(db) {
  return (await accountsWith(db, 'sms.view', { rows: true })).map((r) => ({ id: r.id, name: displayName(r) }))
}

export async function assign(db, conversationId, assigneeId, { account }) {
  await loadConversation(db, conversationId)
  if (assigneeId != null && !(await listAssignees(db)).some((a) => a.id === assigneeId)) {
    throw new SmsError('That person cannot be assigned text conversations', 400, 'bad_assignee')
  }
  await db.query(
    `UPDATE sms_conversations SET assigned_to = $2, assigned_by = $3, assigned_at = CASE WHEN $2::int IS NULL THEN NULL ELSE NOW() END, updated_at = NOW() WHERE id = $1`,
    [conversationId, assigneeId, account.id]
  )
  await audit(db, { actorId: account.id, action: 'sms.assigned', entityType: 'sms_conversation', entityId: conversationId, details: { assigneeId } })
}

export async function setStatus(db, conversationId, status, { account }) {
  if (!['open', 'closed'].includes(status)) throw new SmsError('Status must be open or closed')
  await loadConversation(db, conversationId)
  await db.query(
    `UPDATE sms_conversations SET status = $2::varchar, closed_at = CASE WHEN $2::varchar = 'closed' THEN NOW() ELSE NULL END,
            closed_by = CASE WHEN $2::varchar = 'closed' THEN $3::int ELSE NULL END, updated_at = NOW() WHERE id = $1`,
    [conversationId, status, account.id]
  )
  await audit(db, { actorId: account.id, action: `sms.${status}`, entityType: 'sms_conversation', entityId: conversationId })
}

/** Save a name for the number, or clear it: the number's, so WhatsApp and Calls show it too (contacts/names.js). */
export async function setSavedName(db, conversationId, rawName, { account }) {
  try { cleanName(rawName) } catch (err) { throw new SmsError(err.message) }
  const c = await loadConversation(db, conversationId)
  return saveContactName(db, { key: c.phone_key, name: rawName, account, from: 'sms', entityType: 'sms_conversation', entityId: conversationId })
}

export default {
  syncSmsMessages, syncStatus, listSmsConversations, smsWaiting, getSmsConversation, sendSmsReply, smsBlocker, sweepPendingTexts,
  openForLead, addNote, listAssignees, assign, setStatus, setSavedName,
}
