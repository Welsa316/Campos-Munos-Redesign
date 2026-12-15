// Photos, voice notes and documents in the WhatsApp inbox.
//
// What a client sends: the webhook stores the message with Meta's id for the
// file, not the file. Meta keeps it for a limited time, so it is copied into
// wa_media soon after it arrives (copyPendingMedia, run after each stored
// message and every few minutes from index.js, which also catches up
// messages received before this existed and files a first try missed).
//
// What staff send: the file is uploaded to the portal first (saveUpload), then
// sent with the reply (whatsapp/inbox.js). An upload nobody sends is removed
// after an hour (purgeUnsentUploads).
//
// A file is served only with the message it belongs to: deleting the
// message or the chat deletes the file. Logs carry ids, sizes and types,
// never names or contents.
import { hiddenSql } from './hiddenSql.js'
import { createWhatsAppProvider, whatsappProviderMode } from '../billing/providers/whatsapp/index.js'

/** The largest file the portal keeps or sends. */
export const MAX_MEDIA_BYTES = 16 * 1024 * 1024
/** WhatsApp's own limit for a photo. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024
export const MAX_FILENAME_LENGTH = 200
const MAX_ATTEMPTS = 5
// Meta documents 30 days for a file's id; asking for an older one is refused.
const META_KEEPS_DAYS = 30
export const UNSENT_UPLOAD_MINUTES = 60

const MEDIA_KINDS = ['image', 'audio', 'video', 'document', 'sticker']

export class MediaError extends Error {
  constructor(message, status = 400, code = 'media_error') {
    super(message)
    this.status = status
    this.code = code
  }
}

// --- What may be sent --------------------------------------------------------
//
// The type is decided from the file's first bytes, never from the name or
// the type the browser claims: a renamed program is refused.
const SENDABLE = [
  { mime: 'image/jpeg', kind: 'image', ext: 'jpg', is: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/png', kind: 'image', ext: 'png', is: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: 'application/pdf', kind: 'document', ext: 'pdf', is: (b) => b.subarray(0, 5).toString('latin1') === '%PDF-' },
]
// Word and Excel files share a container (a zip, or the older compound
// file), so the name's ending says which one it is.
const ZIP = (b) => b[0] === 0x50 && b[1] === 0x4b && (b[2] === 0x03 || b[2] === 0x05)
const OLE = (b) => b.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))
const OFFICE = {
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', is: ZIP },
  xlsx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', is: ZIP },
  doc: { mime: 'application/msword', is: OLE },
  xls: { mime: 'application/vnd.ms-excel', is: OLE },
}
export const SENDABLE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'pdf', 'docx', 'xlsx', 'doc', 'xls']

const extensionOf = (name) => (/\.([A-Za-z0-9]{1,8})$/.exec(String(name ?? ''))?.[1] ?? '').toLowerCase()

/** { mime, kind } for a file staff may send, or null. */
export function sendableType(bytes, filename) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 8) return null
  const known = SENDABLE.find((t) => t.is(bytes))
  if (known) return { mime: known.mime, kind: known.kind, ext: known.ext }
  const ext = extensionOf(filename)
  const office = OFFICE[ext]
  return office && office.is(bytes) ? { mime: office.mime, kind: 'document', ext } : null
}

/**
 * A file name safe to store, show and hand to Meta: no path, no control
 * characters, a sane length. '' when nothing usable is left.
 */
export function cleanFilename(raw) {
  const base = String(raw ?? '').split(/[\\/]/).pop() ?? ''
  // eslint-disable-next-line no-control-regex
  return base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_FILENAME_LENGTH)
}

// --- What may be shown inline --------------------------------------------------
//
// Everything else is served as a download with a neutral type, so a file a
// stranger sent can never run as a page on the portal's own address.
const INLINE_TYPES = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/amr', 'audio/wav', 'audio/webm',
  'video/mp4', 'video/3gpp',
  'application/pdf',
])
const baseType = (mime) => String(mime ?? '').split(';')[0].trim().toLowerCase()
export const servedType = (mime) => (INLINE_TYPES.has(baseType(mime)) ? baseType(mime) : 'application/octet-stream')

const EXT_BY_TYPE = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/amr': 'amr',
  'video/mp4': 'mp4', 'video/3gpp': '3gp', 'application/pdf': 'pdf',
}

/** The name a download gets when the sender gave none (a photo, a voice note). */
export function downloadName(row, source = 'whatsapp') {
  const given = cleanFilename(row.filename)
  if (given) return given
  const ext = EXT_BY_TYPE[baseType(row.mime_type)]
  return `${source}-${row.kind}-${row.id}${ext ? `.${ext}` : ''}`
}

// --- What a client sent ----------------------------------------------------------

const MEDIA_ID_SQL = `COALESCE(e.payload->'image'->>'id', e.payload->'audio'->>'id', e.payload->'video'->>'id',
  e.payload->'document'->>'id', e.payload->'sticker'->>'id')`

/**
 * Copy files clients sent that the portal does not hold yet. Each message is
 * claimed in the database before Meta is asked (so two processes never fetch
 * the same file twice at once), tried up to five times, and given up on when
 * Meta says it no longer has it.
 *
 * provider.downloadMedia(mediaId, { maxBytes, from }) resolves, from being
 * the firm number the file was sent to (Meta checks it matches)
 *   { ok: true, bytes, mimeType } | { ok: false, gone, tooLarge, byteSize, error }.
 */
export async function copyPendingMedia(db, provider, { limit = 10, log } = {}) {
  if (typeof provider?.downloadMedia !== 'function') return { copied: 0, failed: 0 }
  // Rows for messages that have none yet. A hidden number's messages are
  // stored without their payload, so they carry no file id and never match.
  await db.query(
    `INSERT INTO wa_media (event_id, kind, mime_type, filename, voice)
     SELECT e.id, e.message_type,
            LEFT(e.payload->e.message_type->>'mime_type', 120),
            NULLIF(LEFT(e.payload->'document'->>'filename', ${MAX_FILENAME_LENGTH}), ''),
            COALESCE(e.payload->'audio'->>'voice' = 'true', FALSE)
       FROM whatsapp_events e
      WHERE e.kind = 'message' AND e.deleted_at IS NULL
        AND e.message_type = ANY($1) AND ${MEDIA_ID_SQL} IS NOT NULL
        AND e.received_at > NOW() - make_interval(days => $2)
        AND NOT ${hiddenSql('e.from_wa_id')}
     ON CONFLICT (event_id) DO NOTHING`,
    [MEDIA_KINDS, META_KEEPS_DAYS]
  )
  // Claim: one try is counted before the download starts. A try that failed
  // or was cut off (a restart) waits longer each time: 10, 40, 90 and 160
  // minutes, so an outage at Meta of a few hours does not lose the file.
  const claimed = (await db.query(
    `UPDATE wa_media m SET attempts = m.attempts + 1, updated_at = NOW()
       FROM whatsapp_events e
      WHERE m.id IN (
              SELECT id FROM wa_media
               WHERE status = 'pending' AND event_id IS NOT NULL AND attempts < $1
                 AND (attempts = 0 OR updated_at < NOW() - make_interval(mins => 10 * attempts * attempts))
               ORDER BY id LIMIT $2 FOR UPDATE SKIP LOCKED)
        AND e.id = m.event_id
      RETURNING m.id, m.attempts, m.filename, ${MEDIA_ID_SQL} AS media_id, e.phone_number_id`,
    [MAX_ATTEMPTS, limit]
  )).rows

  let copied = 0
  let failed = 0
  for (const row of claimed) {
    let res
    try {
      res = row.media_id
        ? await provider.downloadMedia(row.media_id, { maxBytes: MAX_MEDIA_BYTES, from: row.phone_number_id })
        : { ok: false, gone: true, error: { code: 'no_media_id', message: 'The message no longer names a file' } }
    } catch (err) {
      res = { ok: false, error: { code: 'exception', message: err.message } }
    }
    if (res.ok) {
      // WHERE status = 'pending': a message deleted while its file was on
      // the way has no row left, and nothing is written.
      await db.query(
        `UPDATE wa_media SET bytes = $2, byte_size = $3, mime_type = COALESCE($4, mime_type), status = 'stored', last_error = NULL, updated_at = NOW()
          WHERE id = $1 AND status = 'pending'`,
        [row.id, res.bytes, res.bytes.length, res.mimeType ? String(res.mimeType).slice(0, 120) : null]
      )
      copied += 1
      log?.info?.({ mediaRowId: Number(row.id), bytes: res.bytes.length }, 'WhatsApp file copied')
      continue
    }
    failed += 1
    const giveUp = res.gone || row.attempts >= MAX_ATTEMPTS
    const status = res.tooLarge ? 'too_large' : (giveUp ? 'failed' : 'pending')
    await db.query(
      `UPDATE wa_media SET status = $2, byte_size = COALESCE($3, byte_size), last_error = $4, updated_at = NOW() WHERE id = $1 AND status = 'pending'`,
      [row.id, status, Number.isInteger(res.byteSize) ? res.byteSize : null, String(res.error?.code ?? 'error').slice(0, 60)]
    )
    log?.warn?.({ mediaRowId: Number(row.id), status, code: res.error?.code ?? null, attempt: row.attempts }, 'WhatsApp file not copied')
  }
  return { copied, failed }
}

// One run at a time in this process. A message that arrives during a run
// asks for another pass when it ends, so its file does not wait for the
// next timer.
let copying = null
let copyAgain = false
let cachedProvider = null

/** Start copying whatever is waiting. Resolves when the run ends; never throws. */
export function copyMediaSoon(db, { env = process.env, log, provider = null } = {}) {
  if (copying) { copyAgain = true; return copying }
  copying = (async () => {
    try {
      let sender = provider
      if (!sender) {
        // Only the real account has files to fetch; the simulator has none.
        if (whatsappProviderMode(env) !== 'meta') return
        cachedProvider ||= createWhatsAppProvider(env, { log })
        sender = cachedProvider
      }
      do {
        copyAgain = false
        // Until a pass finds nothing left (bounded: a first run after a
        // deploy catches up a month of files a batch at a time).
        for (let pass = 0; pass < 20; pass++) {
          const r = await copyPendingMedia(db, sender, { log })
          if (r.copied + r.failed === 0) break
        }
      } while (copyAgain)
    } catch (err) {
      log?.warn?.({ err: err.message }, 'WhatsApp file copy did not run')
    } finally {
      copying = null
    }
  })()
  return copying
}

// --- Serving ---------------------------------------------------------------------

/**
 * A stored file, with what the response needs. Only while the message it
 * belongs to is still in the portal: not deleted, and not from a number
 * that has since been hidden.
 */
export async function loadMedia(db, id) {
  const row = (await db.query(
    `SELECT m.id, m.kind, m.mime_type, m.filename, m.byte_size, m.bytes
       FROM wa_media m
       LEFT JOIN whatsapp_events e ON e.id = m.event_id
       LEFT JOIN wa_outbound_messages o ON o.id = m.outbound_id
       LEFT JOIN wa_conversations c ON c.id = o.conversation_id
      WHERE m.id = $1 AND m.status = 'stored'
        AND ((m.event_id IS NOT NULL AND e.deleted_at IS NULL AND NOT ${hiddenSql('e.from_wa_id')})
          OR (m.outbound_id IS NOT NULL AND o.deleted_at IS NULL AND NOT ${hiddenSql('c.wa_id')}))`,
    [id]
  )).rows[0]
  if (!row) throw new MediaError('That file is not in the portal', 404, 'not_found')
  return { bytes: row.bytes, type: servedType(row.mime_type), filename: downloadName(row), inline: servedType(row.mime_type) !== 'application/octet-stream' }
}

/** What the thread shows for a file: never the bytes. */
export function mediaJson(row) {
  if (!row || row.media_id == null) return null
  return {
    id: Number(row.media_id), kind: row.media_kind, status: row.media_status,
    mime: baseType(row.media_mime) || null, filename: row.media_filename || null,
    size: row.media_size == null ? null : Number(row.media_size), voice: row.media_voice === true,
  }
}

// --- What staff attach -------------------------------------------------------------

/** Keep a file someone attached, until they send it. */
export async function saveUpload(db, { bytes, filename, account }) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw new MediaError('Choose a file first', 400, 'no_file')
  if (bytes.length > MAX_MEDIA_BYTES) throw new MediaError(`A file can be at most ${MAX_MEDIA_BYTES / 1024 / 1024} MB`, 413, 'too_large')
  const name = cleanFilename(filename)
  const type = sendableType(bytes, name)
  if (!type) {
    throw new MediaError('That kind of file cannot be sent from the portal. Photos (JPG, PNG), PDF, Word and Excel files can.', 415, 'bad_type')
  }
  if (type.kind === 'image' && bytes.length > MAX_IMAGE_BYTES) {
    throw new MediaError(`WhatsApp accepts photos up to ${MAX_IMAGE_BYTES / 1024 / 1024} MB. Send this one as a PDF, or make it smaller.`, 413, 'too_large')
  }
  const row = (await db.query(
    `INSERT INTO wa_media (uploaded_by, kind, mime_type, filename, byte_size, bytes, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'stored') RETURNING id`,
    [account.id, type.kind, type.mime, name || `file.${type.ext}`, bytes.length, bytes]
  )).rows[0]
  return { id: Number(row.id), kind: type.kind, mime: type.mime, filename: name || `file.${type.ext}`, size: bytes.length }
}

/** Files attached and never sent. */
export async function purgeUnsentUploads(db) {
  return (await db.query(
    `DELETE FROM wa_media WHERE event_id IS NULL AND outbound_id IS NULL AND created_at < NOW() - make_interval(mins => $1)`,
    [UNSENT_UPLOAD_MINUTES]
  )).rowCount
}

export default { copyPendingMedia, copyMediaSoon, loadMedia, saveUpload, purgeUnsentUploads, mediaJson, sendableType, cleanFilename, servedType, downloadName }
