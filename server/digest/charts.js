// The weekly digest's charts (docs/weekly-digest.md): one small bar chart per
// figure over the last four weeks, drawn as SVG and rendered to PNG so every
// mail client shows it (Gmail shows no SVG).
//
// Each chart is a tile TILE_WIDTH wide: two to a row on a computer, one per
// row on a phone at about the size it was drawn, so its labels stay legible.
// A full-width chart would shrink to about half on a phone, and its text with
// it. Every figure in a chart is also in the image's alt text.
//
// Rendering needs a native module (@resvg/resvg-js) and the two Inter files
// in ./fonts (SIL Open Font License, ./fonts/OFL.txt). If the module cannot
// be loaded, chartsAvailable() is false and the email shows the same figures
// as a table instead: a digest without pictures beats no digest.
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

export const TILE_WIDTH = 248
// Rendered at three times the drawn size, for sharp text on high-density screens.
export const TILE_SCALE = 3
const FONTS = ['Inter-Regular.ttf', 'Inter-SemiBold.ttf'].map((f) => fileURLToPath(new URL(`./fonts/${f}`, import.meta.url)))

// The portal's Classic theme (admin/src/data/themes.js).
export const COLORS = Object.freeze({
  surface: '#FFFFFF', ink: '#19283B', secondary: '#536477', muted: '#607082', line: '#E7ECF2',
  thisWeek: '#003F8D', before: '#8BA9CC',
})

let resvg
function loadResvg() {
  if (resvg === undefined) {
    try {
      resvg = createRequire(import.meta.url)('@resvg/resvg-js').Resvg
    } catch {
      resvg = null
    }
  }
  return resvg
}

/** Can charts be drawn on this server? */
export const chartsAvailable = () => Boolean(loadResvg())

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const text = (x, y, s, { size = 11, weight = 400, fill = COLORS.ink, anchor = 'start' } = {}) =>
  `<text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}">${esc(s)}</text>`

/**
 * One figure over four weeks, oldest on the left, this week dark.
 * `weeks`: [{ day: 'Nov 27', value: number | null }], oldest first. A week
 * whose figure the data cannot support (null) is a dash, never a zero bar.
 * Returns { svg, width, height }.
 */
export function weekChartSvg(label, weeks) {
  // Inset from the image's edge: on a white card it is invisible, and in a
  // dark-mode mail app the chart reads as its own rounded panel.
  const pad = 10, width = TILE_WIDTH, height = 160
  const inner = width - pad * 2
  const values = weeks.map((w) => w.value).filter((v) => v != null)
  const max = Math.max(1, ...values)
  const base = height - pad - 20, plotH = 78, slot = inner / weeks.length, barW = 34
  const bars = weeks.map((w, i) => {
    const cx = pad + slot * i + slot / 2
    const last = i === weeks.length - 1
    const day = text(cx, height - pad - 3, w.day, { size: 11, fill: last ? COLORS.ink : COLORS.muted, anchor: 'middle', weight: last ? 600 : 400 })
    if (w.value == null) return `${text(cx, base - 6, '–', { size: 13, fill: COLORS.muted, anchor: 'middle' })}${day}`
    const h = Math.max(3, (w.value / max) * plotH)
    return `<rect x="${cx - barW / 2}" y="${base - h}" width="${barW}" height="${h}" rx="5" fill="${last ? COLORS.thisWeek : COLORS.before}"/>`
      + `${text(cx, base - h - 6, w.value, { size: 11.5, fill: last ? COLORS.ink : COLORS.muted, anchor: 'middle', weight: last ? 600 : 400 })}${day}`
  }).join('')
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="Inter">`
    + `<rect width="${width}" height="${height}" rx="12" fill="${COLORS.surface}"/>`
    + `${text(pad, pad + 13, label, { size: 12.5, weight: 600, fill: COLORS.secondary })}`
    + `<line x1="${pad}" x2="${width - pad}" y1="${base + 0.5}" y2="${base + 0.5}" stroke="${COLORS.line}"/>${bars}</svg>`
  return { svg, width, height }
}

/** PNG bytes for an SVG from this module, or null when charts cannot be drawn here. */
export function renderPng(svg, width) {
  const Resvg = loadResvg()
  if (!Resvg) return null
  const r = new Resvg(svg, { fitTo: { mode: 'width', value: width * TILE_SCALE }, font: { fontFiles: FONTS, loadSystemFonts: false, defaultFontFamily: 'Inter' } })
  return r.render().asPng()
}

export default { weekChartSvg, renderPng, chartsAvailable, TILE_WIDTH }
