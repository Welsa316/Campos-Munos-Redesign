// Files in WhatsApp chats (and pictures that came with texts), on the portal's side: fetching one with the
// session (so an <img> or <audio> can show it), saving a copy, and sending
// one to the portal to attach. What may be attached and how things read is
// in utils/whatsappFiles.js.
import { rawFetch, goToLogin } from '../../composables/useApi.js'


export * from '../../utils/whatsappFiles.js'

// Fetched files, kept for the session so reopening a chat does not fetch its
// photos again. Oldest out first; nothing is written to disk.
const MAX_KEPT = 150
const kept = new Map()
const inFlight = new Map()

// Where each kind of chat keeps its files. A text's picture and a WhatsApp
// photo can share an id, so the source is part of what is kept.
const MEDIA_PATH = { whatsapp: '/api/whatsapp/media', sms: '/api/sms/media' }

/** An object URL for a stored file. Throws when it cannot be had. */
export function mediaUrl(id, source = 'whatsapp') {
  const path = MEDIA_PATH[source]
  if (!path) return Promise.reject(new Error('unknown_source'))
  const key = `${source}:${id}`
  if (kept.has(key)) return Promise.resolve(kept.get(key))
  if (inFlight.has(key)) return inFlight.get(key)
  const load = (async () => {
    const res = await rawFetch(`${path}/${id}`)
    if (res.status === 401) { goToLogin(); throw new Error('session_ended') }
    if (!res.ok) throw new Error(`media_${res.status}`)
    const url = URL.createObjectURL(await res.blob())
    kept.set(key, url)
    if (kept.size > MAX_KEPT) {
      const oldest = kept.keys().next().value
      URL.revokeObjectURL(kept.get(oldest))
      kept.delete(oldest)
    }
    return url
  })()
  inFlight.set(key, load)
  load.finally(() => inFlight.delete(key)).catch(() => {})
  return load
}

/** Save a fetched file through the browser's own download. */
export function saveAs(url, name) {
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
}

/** POST the file itself; resolves the server's { id, kind, filename, size }. */
export async function uploadAttachment(file) {
  const res = await rawFetch('/api/whatsapp/uploads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) },
    body: file,
  })
  if (res.status === 401) { goToLogin(); throw Object.assign(new Error('session_ended'), { code: 'session_ended' }) }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw Object.assign(new Error(data.error || ''), { code: data.code || null })
  return data
}
