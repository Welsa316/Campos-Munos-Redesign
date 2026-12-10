// Files and search in WhatsApp chats: the parts with no browser in them, so
// they are tested on their own (test/whatsappFiles.test.js). What may be
// attached, how sizes and names read, and how a search result is marked.
// The server decides everything that matters (server/whatsapp/media.js);
// the checks here only save a wasted upload.

export const ATTACH_ACCEPT = '.jpg,.jpeg,.png,.pdf,.doc,.docx,.xls,.xlsx'
const ATTACH_EXTENSIONS = ATTACH_ACCEPT.split(',').map((e) => e.slice(1))
const PHOTO_EXTENSIONS = ['jpg', 'jpeg', 'png']
export const MAX_FILE_BYTES = 16 * 1024 * 1024
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024
export const MAX_CAPTION_LENGTH = 1024

const extensionOf = (name) => (/\.([A-Za-z0-9]{1,8})$/.exec(String(name ?? ''))?.[1] ?? '').toLowerCase()

/** Why this file cannot be attached ('type', 'size', 'photo_size'), or null. */
export function attachProblem(file) {
  const ext = extensionOf(file?.name)
  if (!ATTACH_EXTENSIONS.includes(ext)) return 'type'
  if (file.size > MAX_FILE_BYTES) return 'size'
  if (PHOTO_EXTENSIONS.includes(ext) && file.size > MAX_PHOTO_BYTES) return 'photo_size'
  return null
}

/** 1.2 MB, 340 KB: one decimal only where it says something. */
export function formatBytes(bytes, locale = 'en-US') {
  // A size nobody knows is no size: not '0 B'.
  const n = bytes == null || bytes === '' ? NaN : Number(bytes)
  if (!Number.isFinite(n) || n < 0) return ''
  if (n < 1024) return `${n} B`
  const kb = n / 1024
  if (kb < 1000) return `${Math.round(kb).toLocaleString(locale)} KB`
  return `${(kb / 1024).toLocaleString(locale, { maximumFractionDigits: 1 })} MB`
}

const EXT_BY_TYPE = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/amr': 'amr',
  'video/mp4': 'mp4', 'video/3gpp': '3gp', 'application/pdf': 'pdf',
}

/** The name a saved copy gets: the sender's, or one made from what it is. */
export function fileNameFor(media, source = 'whatsapp') {
  if (media.filename) return media.filename
  const ext = EXT_BY_TYPE[media.mime]
  return `${source === 'sms' ? 'text' : 'whatsapp'}-${media.kind}-${media.id}${ext ? `.${ext}` : ''}`
}

// Search: the same folding the server uses, so what is marked in a result
// is what matched ("munoz" marks "Muñoz").
const ACCENTED = 'áàäâãéèëêíìïîóòöôõúùüûñç'
const PLAIN = 'aaaaaeeeeiiiiooooouuuunc'
export const foldText = (text) => String(text ?? '').toLowerCase().replace(/[áàäâãéèëêíìïîóòöôõúùüûñç]/g, (ch) => PLAIN[ACCENTED.indexOf(ch)])

/** text split into [{ text, hit }] around every place the search matches. */
export function markMatches(text, query) {
  const source = String(text ?? '')
  const needle = foldText(String(query ?? '').replace(/\s+/g, ' ').trim())
  const hay = foldText(source)
  // Folding a few rare letters changes their length; then nothing is marked.
  if (!needle || hay.length !== source.length) return [{ text: source, hit: false }]
  const parts = []
  let from = 0
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, from)) {
    if (at > from) parts.push({ text: source.slice(from, at), hit: false })
    parts.push({ text: source.slice(at, at + needle.length), hit: true })
    from = at + needle.length
  }
  if (from < source.length) parts.push({ text: source.slice(from), hit: false })
  return parts
}

// What a message with no words is, for the list: icon and i18n key.
export const KIND_ICON = { image: 'image', sticker: 'image', audio: 'microphone', video: 'video', document: 'file-lines' }
