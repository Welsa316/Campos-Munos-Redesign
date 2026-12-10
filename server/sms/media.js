// Pictures and files that came with a text (MMS).
//
// RingCentral keeps a text's attachments in its message store. The inbox
// copies each one into sms_media so the thread can show it without anyone
// opening RingCentral (copySmsMedia, run after each read of the texts from
// index.js).
//
// A text read with its list of attachments has its rows made then
// (sms/inbox.js syncSmsMessages). A text read before this existed only says
// that it had one: its list is asked for here, one text at a time.
//
// A file is served only while its text is in the portal and the number is
// not hidden. Logs carry ids, sizes and types, never names or contents.
import { hiddenSql } from '../whatsapp/hiddenSql.js'
import { MAX_MEDIA_BYTES, servedType, downloadName } from '../whatsapp/media.js'

const MAX_ATTEMPTS = 5
// RingCentral keeps message content for a limited time; a text older than
// this whose list was never read is not asked about.
const STORE_KEEPS_DAYS = 90

export class SmsMediaError extends Error {
  constructor(message, status = 400, code = 'media_error') {
    super(message)
    this.status = status
    this.code = code
  }
}

/** Rows for a text's attachments ([{ id, kind, mime, filename }]), and the list marked read. */
export async function recordAttachments(db, messageId, attachments) {
  for (const a of attachments) {
    await db.query(
      `INSERT INTO sms_media (message_id, rc_attachment_id, kind, mime_type, filename)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (message_id, rc_attachment_id) DO NOTHING`,
      [messageId, a.id, a.kind, a.mime, a.filename]
    )
  }
  await db.query('UPDATE sms_messages SET attachments_read_at = NOW() WHERE id = $1', [messageId])
}

/**
 * Copy what is waiting. sms is the RingCentral texts provider:
 *   sms.attachments(rcMessageId) → { ok, attachments } | { ok: false, gone, rateLimited }
 *   sms.download(rcMessageId, attachmentId, { maxBytes })
 *     → { ok: true, bytes, mimeType } | { ok: false, gone, tooLarge, byteSize, rateLimited, error }
 * Never asks while RingCentral has said to wait. Returns { listed, copied, failed }.
 */
export async function copySmsMedia(db, sms, { limit = 10, log, now = new Date() } = {}) {
  const out = { listed: 0, copied: 0, failed: 0 }
  if (typeof sms?.attachments !== 'function' || typeof sms?.download !== 'function') return out
  const waitUntil = typeof sms.backoffUntil === 'function' ? await sms.backoffUntil(now) : null
  if (waitUntil && new Date(waitUntil) > now) return out

  // 1. Texts that had something attached but whose list is not here yet.
  //    Claimed with a try counted first, and a longer wait after each miss.
  const unlisted = (await db.query(
    // (A hidden number is left out inside the pick, so its texts never take a turn.)
    `UPDATE sms_messages SET attachment_tries = attachment_tries + 1, attachment_tried_at = NOW()
      WHERE id IN (
              SELECT s.id FROM sms_messages s JOIN sms_conversations c ON c.id = s.conversation_id
               WHERE s.has_attachment AND s.attachments_read_at IS NULL AND s.rc_message_id IS NOT NULL
                 AND s.attachment_tries < $1 AND s.at > NOW() - make_interval(days => $2)
                 AND (s.attachment_tries = 0 OR s.attachment_tried_at < NOW() - make_interval(mins => 10 * s.attachment_tries * s.attachment_tries))
                 AND NOT ${hiddenSql('c.number')}
               ORDER BY s.id LIMIT $3 FOR UPDATE OF s SKIP LOCKED)
      RETURNING id, rc_message_id`,
    [MAX_ATTEMPTS, STORE_KEEPS_DAYS, limit]
  )).rows
  for (const row of unlisted) {
    let res
    try { res = await sms.attachments(row.rc_message_id) } catch { res = { ok: false } }
    if (res.ok) {
      await recordAttachments(db, row.id, res.attachments)
      out.listed++
      continue
    }
    // Gone: nothing will ever be listed. Out of tries, so the thread says it is not available.
    if (res.gone) await db.query('UPDATE sms_messages SET attachment_tries = $2 WHERE id = $1', [row.id, MAX_ATTEMPTS])
    // A rate limit is not the text's fault: the try is given back.
    if (res.rateLimited) await db.query('UPDATE sms_messages SET attachment_tries = GREATEST(attachment_tries - 1, 0) WHERE id = $1', [row.id])
    if (res.rateLimited) return out
  }

  // 2. Files not copied yet.
  const claimed = (await db.query(
    `UPDATE sms_media m SET attempts = m.attempts + 1, updated_at = NOW()
       FROM sms_messages s
      WHERE m.id IN (
              SELECT p.id FROM sms_media p
                JOIN sms_messages ps ON ps.id = p.message_id
                JOIN sms_conversations c ON c.id = ps.conversation_id
               WHERE p.status = 'pending' AND p.attempts < $1
                 AND (p.attempts = 0 OR p.updated_at < NOW() - make_interval(mins => 10 * p.attempts * p.attempts))
                 AND NOT ${hiddenSql('c.number')}
               ORDER BY p.id LIMIT $2 FOR UPDATE OF p SKIP LOCKED)
        AND s.id = m.message_id
      RETURNING m.id, m.attempts, m.rc_attachment_id, s.rc_message_id`,
    [MAX_ATTEMPTS, limit]
  )).rows
  for (const row of claimed) {
    let res
    try {
      res = await sms.download(row.rc_message_id, row.rc_attachment_id, { maxBytes: MAX_MEDIA_BYTES })
    } catch {
      res = { ok: false, error: { code: 'exception' } }
    }
    if (res.ok) {
      await db.query(
        `UPDATE sms_media SET bytes = $2, byte_size = $3, mime_type = COALESCE(mime_type, $4), status = 'stored', last_error = NULL, updated_at = NOW()
          WHERE id = $1 AND status = 'pending'`,
        [row.id, res.bytes, res.bytes.length, res.mimeType ? String(res.mimeType).slice(0, 120) : null]
      )
      out.copied++
      log?.info?.({ smsMediaId: Number(row.id), bytes: res.bytes.length }, 'Text attachment copied')
      continue
    }
    out.failed++
    // A rate limit is not the file's fault: the try is given back.
    if (res.rateLimited) {
      await db.query('UPDATE sms_media SET attempts = GREATEST(attempts - 1, 0) WHERE id = $1', [row.id])
      return out
    }
    const giveUp = res.gone || row.attempts >= MAX_ATTEMPTS
    const status = res.tooLarge ? 'too_large' : (giveUp ? 'failed' : 'pending')
    await db.query(
      `UPDATE sms_media SET status = $2, byte_size = COALESCE($3, byte_size), last_error = $4, updated_at = NOW() WHERE id = $1 AND status = 'pending'`,
      [row.id, status, Number.isInteger(res.byteSize) ? res.byteSize : null, String(res.error?.code ?? 'error').slice(0, 60)]
    )
    log?.warn?.({ smsMediaId: Number(row.id), status, code: res.error?.code ?? null, attempt: row.attempts }, 'Text attachment not copied')
  }
  return out
}

/**
 * What the thread says about a text that had something attached but no
 * rows yet: 'pending' while its list can still be asked for, else 'gone'.
 * null when there is nothing to say.
 */
export function unlistedState(m, now = new Date()) {
  if (!m.has_attachment || m.attachments_read_at) return null
  const tooOld = now.getTime() - new Date(m.at).getTime() > STORE_KEEPS_DAYS * 24 * 3600 * 1000
  return !m.rc_message_id || tooOld || m.attachment_tries >= MAX_ATTEMPTS ? 'gone' : 'pending'
}

/**
 * The files of the given texts, for the thread: Map(messageId → [{ id, kind,
 * status, mime, filename, size }]). Bytes are fetched separately.
 */
export async function mediaFor(db, messageIds) {
  const out = new Map()
  if (!messageIds.length) return out
  const rows = (await db.query(
    `SELECT id, message_id, kind, status, mime_type, filename, byte_size FROM sms_media
      WHERE message_id = ANY($1::bigint[]) ORDER BY id`,
    [messageIds]
  )).rows
  for (const r of rows) {
    const list = out.get(String(r.message_id)) || []
    list.push({
      id: Number(r.id), kind: r.kind, status: r.status,
      mime: r.status === 'stored' ? servedType(r.mime_type) : null,
      filename: r.filename, size: r.byte_size,
    })
    out.set(String(r.message_id), list)
  }
  return out
}

/** A stored file, while its text is in the portal and the number is not hidden. */
export async function loadSmsMedia(db, id) {
  const row = (await db.query(
    `SELECT m.id, m.kind, m.mime_type, m.filename, m.bytes
       FROM sms_media m
       JOIN sms_messages s ON s.id = m.message_id
       JOIN sms_conversations c ON c.id = s.conversation_id
      WHERE m.id = $1 AND m.status = 'stored' AND NOT ${hiddenSql('c.number')}`,
    [id]
  )).rows[0]
  if (!row) throw new SmsMediaError('That file is not in the portal', 404, 'not_found')
  const type = servedType(row.mime_type)
  return { bytes: row.bytes, type, filename: downloadName(row, 'text'), inline: type !== 'application/octet-stream' }
}

export default { copySmsMedia, recordAttachments, mediaFor, loadSmsMedia }
