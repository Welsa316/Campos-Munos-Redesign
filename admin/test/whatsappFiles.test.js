// Files and search in the WhatsApp inbox, the parts with no browser in them
// (src/utils/whatsappFiles.js): what may be attached, how a size reads, the
// name a saved copy gets, and which words of a search result are marked.
// The limits and the letter-folding are the server's, pinned here so the two
// cannot drift apart.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ATTACH_ACCEPT, MAX_FILE_BYTES, MAX_PHOTO_BYTES, MAX_CAPTION_LENGTH,
  attachProblem, formatBytes, fileNameFor, foldText, markMatches, KIND_ICON,
} from '../src/utils/whatsappFiles.js'
import { ICONS } from '../src/icons.js'
import { WHATSAPP } from '../src/i18n/whatsapp.js'
import { SENDABLE_EXTENSIONS, MAX_MEDIA_BYTES, MAX_IMAGE_BYTES } from '../../server/whatsapp/media.js'
import { MAX_CAPTION_LENGTH as SERVER_CAPTION } from '../../server/billing/providers/whatsapp/meta.js'
import { foldText as serverFold } from '../../server/whatsapp/inbox.js'

const file = (name, size = 1000) => ({ name, size })

test('the portal offers exactly the kinds and sizes the server accepts', () => {
  assert.deepEqual(ATTACH_ACCEPT.split(',').map((e) => e.slice(1)).sort(), [...SENDABLE_EXTENSIONS].sort())
  assert.equal(MAX_FILE_BYTES, MAX_MEDIA_BYTES)
  assert.equal(MAX_PHOTO_BYTES, MAX_IMAGE_BYTES)
  assert.equal(MAX_CAPTION_LENGTH, SERVER_CAPTION)
})

test('a file is refused before it is uploaded when it could never be sent', () => {
  assert.equal(attachProblem(file('Carta.PDF')), null, 'the ending is read whatever its case')
  assert.equal(attachProblem(file('foto.jpeg', MAX_PHOTO_BYTES)), null, 'exactly at the limit is allowed')
  assert.equal(attachProblem(file('foto.jpeg', MAX_PHOTO_BYTES + 1)), 'photo_size')
  assert.equal(attachProblem(file('escaneo.pdf', MAX_PHOTO_BYTES + 1)), null, 'the photo limit is for photos only')
  assert.equal(attachProblem(file('escaneo.pdf', MAX_FILE_BYTES + 1)), 'size')
  for (const name of ['setup.exe', 'video.mp4', 'nota.heic', 'sin-terminacion', 'archivo.pdf.exe', '']) {
    assert.equal(attachProblem(file(name)), 'type', name)
  }
})

test('sizes read the way people say them', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(900), '900 B')
  assert.equal(formatBytes(1024), '1 KB')
  assert.equal(formatBytes(482133), '471 KB')
  assert.equal(formatBytes(5 * 1024 * 1024), '5 MB')
  assert.equal(formatBytes(48_300_000), '46.1 MB')
  assert.equal(formatBytes(48_300_000, 'es-US'), '46.1 MB')
  // Nothing is better than "NaN MB" under a file.
  for (const bad of [null, undefined, 'abc', -5, NaN]) assert.equal(formatBytes(bad), '', String(bad))
})

test('a saved copy keeps the sender’s name, or gets one that says what it is', () => {
  assert.equal(fileNameFor({ id: 7, kind: 'document', mime: 'application/pdf', filename: 'Acta.pdf' }), 'Acta.pdf')
  assert.equal(fileNameFor({ id: 7, kind: 'image', mime: 'image/jpeg', filename: null }), 'whatsapp-image-7.jpg')
  assert.equal(fileNameFor({ id: 9, kind: 'audio', mime: 'audio/ogg', filename: null }), 'whatsapp-audio-9.ogg')
  assert.equal(fileNameFor({ id: 3, kind: 'document', mime: 'application/x-unknown', filename: '' }), 'whatsapp-document-3')
  // A picture that came with a text is named for where it came from.
  assert.equal(fileNameFor({ id: 7, kind: 'image', mime: 'image/jpeg', filename: null }, 'sms'), 'text-image-7.jpg')
  assert.equal(fileNameFor({ id: 7, kind: 'document', mime: 'application/pdf', filename: 'Carta.pdf' }, 'sms'), 'Carta.pdf')
})

test('search folds letters exactly as the server does', () => {
  for (const s of ['María José NÚÑEZ', 'Peña', 'ÁÉÍÓÚ áéíóú Ü ü ç', 'plain text 123', '']) {
    assert.equal(foldText(s), serverFold(s), s)
  }
  assert.equal(foldText('Muñoz Ibáñez'), 'munoz ibanez')
})

const marked = (text, q) => markMatches(text, q).filter((p) => p.hit).map((p) => p.text)
const whole = (text, q) => markMatches(text, q).map((p) => p.text).join('')

test('what a search matched is marked, in the client’s own spelling', () => {
  assert.deepEqual(marked('Buenos días, quiero saber de mi caso', 'buenos dias'), ['Buenos días'])
  assert.deepEqual(marked('pago, otro pago y un PAGO más', 'pago'), ['pago', 'pago', 'PAGO'])
  assert.deepEqual(marked('Sra. Núñez', 'NUNEZ'), ['Núñez'])
  // Extra spaces in what was typed do not stop the mark.
  assert.deepEqual(marked('hice el pago ayer', '  hice   el pago '), ['hice el pago'])
  // Nothing is added, lost or reordered around the marks.
  for (const [text, q] of [['Buenos días, quiero saber', 'dias'], ['…ya hice el pago. Gracias.', 'pago'], ['sin coincidencia', 'zzz'], ['', 'a'], ['texto', '']]) {
    assert.equal(whole(text, q), text)
  }
  assert.deepEqual(marked('sin coincidencia', 'zzz'), [])
  assert.deepEqual(marked('texto', ''), [], 'an empty search marks nothing (not everything)')
  // Characters that mean something in a pattern are just characters.
  assert.deepEqual(marked('cuesta $100 (cien)', '$100 (cien)'), ['$100 (cien)'])
  assert.deepEqual(marked('a.b', '.'), ['.'])
})

test('a letter whose folded form is longer marks nothing rather than the wrong letters', () => {
  // U+0130 lowercases to two characters, which would shift every mark after it.
  const text = 'İstanbul pago'
  assert.deepEqual(markMatches(text, 'pago'), [{ text, hit: false }])
})

test('every kind of file has a registered icon and a name in both languages', () => {
  const registered = new Set(ICONS.map((i) => i.iconName))
  for (const [kind, icon] of Object.entries(KIND_ICON)) {
    assert.ok(registered.has(icon), `${icon} (for ${kind}) is in src/icons.js`)
    for (const lang of ['en', 'es']) assert.ok(WHATSAPP[lang][`kind.${kind}`], `kind.${kind} in ${lang}`)
  }
  for (const lang of ['en', 'es']) assert.ok(WHATSAPP[lang]['kind.voice'], `kind.voice in ${lang}`)
})
