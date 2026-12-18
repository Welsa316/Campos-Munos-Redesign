// The weekly digest as an email (docs/weekly-digest.md): the same content
// once as HTML and once as plain text, both built from one model so they
// cannot drift apart.
//
// Counts only. The only text here that an outsider can have typed is a
// campaign tag (utm_source and the like); it is escaped in the HTML.
//
// A figure the data cannot support arrives as null and is left out with a
// sentence saying so, or shown as a dash in the four-week table. It is never
// printed as zero.
import { escapeHtml } from '../utils/sanitize.js'
import { portalBase } from '../reminders/email.js'
import { periodLabel, dayLabel } from './period.js'
import { weekChartSvg, renderPng, chartsAvailable } from './charts.js'

// The public site's English names for each consultation type (the portal
// shows the same ones: admin/src/data/consultationTypes.js).
export const TYPE_LABELS = Object.freeze({
  greenCard: 'Green Card', ciudadania: 'Citizenship', asilo: 'Asylum', vawa: 'VAWA', visaU: 'U Visa', visaT: 'T Visa', daca: 'DACA',
  tps: 'Temporary Protected Status', tramiteConsular: 'Consular Processing', visasPrometido: 'Fiancé Visas',
  visasJovenes: 'Special Immigrant Juvenile Visas', peticionesFamiliares: 'Family Petitions', ead: 'Employment Authorization (EAD)',
  defensaDeportacion: 'Deportation Defense', other: 'Not sure / Other',
})
// As Messages names them.
const STATUS_LABELS = Object.freeze({ new: 'New', contacted: 'Contacted', no_response: 'No response', scheduled: 'Scheduled', retained: 'Retained' })

export const DIGEST_EMAIL = Object.freeze({
  subject: 'Campos Muños — Weekly digest',
  button: 'Open the portal',
  footer: 'Counts only, from the Campos Muños portal, sent every Friday at 7:00 AM. Website leads leave out spam. Phone figures are counted the way the Calls page counts them.',
  // Added to the footer only when the digest has text figures in it.
  footerTexts: 'Texts are the ones in the portal’s inbox, without STOP and START replies.',
  noFirstTime: 'First-time callers are not shown yet: the call log does not go back far enough to tell a new number from a returning one.',
  noPhones: 'Phone figures are left out this week: the call log has not updated in the last day, or does not cover the whole week.',
  noNewByText: 'New contacts by text are not shown yet: the texts and calls on record do not go back far enough to tell a new number from a returning one.',
  noTexts: 'Text figures are left out this week: the portal has not read the firm’s texts in the last day, or what it holds does not cover the whole week.',
})

const num = (v) => (v == null ? '–' : String(v))
const compare = (previous, average) => [previous == null ? null : `last week ${previous}`, average == null ? null : `4-week average ${Math.round(average)}`].filter(Boolean).join(' · ')
const item = (label, value, hint = null) => ({ label, value: num(value), hint })
// Most first; equal counts in the order a reader would look them up.
const byCountThenLabel = (items) => [...items].sort((a, b) => Number(b.value) - Number(a.value) || a.label.localeCompare(b.label))

// A campaign tag is whatever the person who built the link typed, and anyone
// can type an address. So only the busiest few are named, each cut to a
// length a real tag fits in, and the rest are one line.
export const CAMPAIGNS_SHOWN = 6
export const CAMPAIGN_LABEL_MAX = 60
function campaignItems(byCampaign) {
  const named = byCampaign.filter((c) => c.label)
  const none = byCampaign.filter((c) => !c.label).reduce((n, c) => n + c.count, 0)
  const rest = named.slice(CAMPAIGNS_SHOWN).reduce((n, c) => n + c.count, 0)
  const cut = (label) => (label.length > CAMPAIGN_LABEL_MAX ? `${label.slice(0, CAMPAIGN_LABEL_MAX - 1).trimEnd()}…` : label)
  return [
    ...named.slice(0, CAMPAIGNS_SHOWN).map((c) => item(cut(c.label), c.count)),
    rest ? item('Other campaigns', rest) : null,
    none ? item('No campaign link', none) : null,
  ].filter(Boolean)
}

/** What the email says, independent of how it is laid out. */
export function digestModel(f) {
  const { leads, callers, phones, waiting } = f
  // Texts are in the digest only once the portal reads them into its inbox.
  const texts = f.texts || null
  const textsState = f.textsState || 'never'
  const headline = [{
    label: 'Website leads', value: num(leads.total), current: leads.total, previous: leads.previous ?? null, compare: compare(leads.previous, leads.average4),
    detail: leads.total
      ? [`Form ${leads.bySource.contact}`, `Chat ${leads.bySource.chat}`, `Spanish ${leads.byLanguage.es}`, `English ${leads.byLanguage.en}`, leads.byLanguage.unknown ? `Language not recorded ${leads.byLanguage.unknown}` : null].filter(Boolean).join(' · ')
      : null,
  }]
  if (callers.firstTime != null) {
    headline.push({ label: 'First-time callers', value: num(callers.firstTime), current: callers.firstTime, previous: callers.previous ?? null, compare: compare(callers.previous, callers.average4), detail: 'Numbers that had never called or been called, and are not a client or a website lead' })
  }
  if (texts?.newByText != null) {
    headline.push({ label: 'New contacts by text', value: num(texts.newByText), current: texts.newByText, previous: texts.previous ?? null, compare: compare(texts.previous, texts.average4), detail: 'Numbers whose first contact with the firm was a text, and are not a client or a website lead' })
  }

  const sections = []
  sections.push(leads.total
    ? { title: 'What they asked about', items: byCountThenLabel(leads.byType.map((t) => item(TYPE_LABELS[t.key] || t.key, t.count))) }
    : { title: 'What they asked about', note: 'No website leads this week.' })
  if (leads.total) sections.push({ title: 'Where they came from', items: campaignItems(leads.byCampaign) })

  sections.push(phones
    ? {
        title: 'Phones, office hours',
        items: [item('Answered', phones.answered), item('Not answered', phones.notAnswered), phones.notAnswered ? item('Not called back', phones.notCalledBack, `of the ${phones.notAnswered} not answered`) : null].filter(Boolean),
        more: { title: 'Outside office hours', items: [item('After hours', phones.afterHours), phones.afterHours ? item('Voicemail', phones.afterHoursVoicemail, 'of the after-hours calls') : null].filter(Boolean) },
      }
    : { title: 'Phones, office hours', note: DIGEST_EMAIL.noPhones })

  if (texts) sections.push({ title: 'Text messages', items: [item('Texts received', texts.received, texts.received ? `from ${texts.people} ${texts.people === 1 ? 'number' : 'numbers'}` : null)] })
  else if (textsState === 'stale') sections.push({ title: 'Text messages', note: DIGEST_EMAIL.noTexts })

  const now = Object.keys(STATUS_LABELS).filter((s) => leads.byStatus[s]).map((s) => item(STATUS_LABELS[s], leads.byStatus[s]))
  if (now.length) sections.push({ title: 'This week’s website leads now', items: now })

  const waitingItems = [
    waiting.leads ? item('Website leads still New', waiting.leads, 'after two office days') : null,
    waiting.callers ? item('Needs attention', waiting.callers, 'callers waiting for a call back') : null,
  ].filter(Boolean)
  sections.push(waitingItems.length
    ? { title: 'Waiting now', items: waitingItems }
    : { title: 'Waiting now', note: waiting.callers == null ? 'No website lead is waiting.' : 'Nobody is waiting.' })

  return {
    week: periodLabel(f.period),
    footer: texts ? `${DIGEST_EMAIL.footer} ${DIGEST_EMAIL.footerTexts}` : DIGEST_EMAIL.footer,
    headline,
    notes: [callers.firstTime == null ? DIGEST_EMAIL.noFirstTime : null, texts && texts.newByText == null ? DIGEST_EMAIL.noNewByText : null].filter(Boolean),
    sections,
    history: {
      head: ['Week', 'Website leads', 'First-time callers', 'Answered', 'Not answered'],
      rows: f.history.map((w) => [periodLabel(w.period), num(w.leads), num(w.firstTimeCallers), num(w.answered), num(w.notAnswered)]),
    },
    // The same four weeks as numbers, oldest first, for the charts.
    weeks: [...f.history].reverse().map((w) => ({ day: dayLabel(w.period), leads: w.leads, firstTimeCallers: w.firstTimeCallers, answered: w.answered, notAnswered: w.notAnswered })),
  }
}

// --- HTML ------------------------------------------------------------------------------
//
// Cards on a tinted ground, after the portal's Results page. Every figure is
// text in the email; only the four-week charts are pictures (inline
// attachments, cid:), and each carries its figures in its alt text. Gmail,
// the firm's mail, shows no SVG and honours a <style> block only in <head>,
// so layout is tables and inline styles, and the one media query stacks the
// cards on a phone.

const C = Object.freeze({
  ground: '#E1E8F1', surface: '#FFFFFF', subtle: '#EFF3F8', primary: '#003F8D', link: '#004B9E',
  ink: '#19283B', secondary: '#536477', muted: '#607082', soft: '#E3EDF9', quiet: '#8BA9CC', alert: '#CE1D1D',
  onPrimary: '#FFFFFF', onPrimarySoft: '#E1ECFA', onPrimaryMuted: '#C4D5EC',
})
const FONT = "'Inter', -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif"
const e = escapeHtml

// The four charts: [file name, title, field].
const WEEK_CHARTS = Object.freeze([
  ['leads', 'Website leads', 'leads'],
  ['first-time-callers', 'First-time callers', 'firstTimeCallers'],
  ['answered', 'Answered', 'answered'],
  ['not-answered', 'Not answered', 'notAnswered'],
])
const cid = (name) => `digest-${name}`

const p = (content, style) => `<p style="margin: 0; ${style}">${content}</p>`
const mutedP = (content, size = 13) => p(content, `font-size: ${size}px; line-height: 1.5; color: ${C.muted};`)
// One full-width row of the layout.
const row = (inner, pad = '0 16px 14px') => `<tr><td style="padding: ${pad};">${inner}</td></tr>`

function card(title, intro, inner, pad = 22) {
  return `<div style="background: ${C.surface}; border-radius: 22px; padding: ${pad}px;">
      ${p(e(title), `font-size: 17px; line-height: 1.35; font-weight: 600; letter-spacing: -0.3px; color: ${C.link};`)}
      ${intro ? `<p style="margin: 3px 0 0; font-size: 12px; line-height: 1.5; color: ${C.muted};">${e(intro)}</p>` : ''}
      <div style="margin-top: 16px;">${inner}</div>
    </div>`
}

// Two cards side by side on a computer, one above the other on a phone.
function pair(cards) {
  if (cards.length === 1) return row(cards[0])
  return `<tr><td style="padding: 0 10px 2px; font-size: 0; text-align: center;">${cards.map((c) => `<div class="dg-half" style="display: inline-block; vertical-align: top; width: 100%; max-width: 290px; margin: 0 0 12px; text-align: left; font-size: 14px;"><div style="margin: 0 6px;">${c}</div></div>`).join('')}</td></tr>`
}

// Label and count on one line, the bar under it, scaled to the largest (no
// track, so a bar never reads as a share of the whole).
function barList(items) {
  const max = Math.max(1, ...items.map((i) => Number(i.value) || 0))
  return items.map((i, k) => {
    const quiet = i.label === 'No campaign link' || i.label === 'Other campaigns'
    const width = Math.max(3, Math.round(((Number(i.value) || 0) / max) * 100))
    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top: ${k ? 12 : 0}px;"><tr>
        <td style="font-size: 13px; line-height: 1.4; color: ${C.ink};">${e(i.label)}</td>
        <td align="right" style="font-size: 13px; line-height: 1.4; font-weight: 600; color: ${C.ink}; white-space: nowrap; padding-left: 8px;">${e(i.value)}</td>
      </tr></table>
      <table role="presentation" width="${width}%" cellpadding="0" cellspacing="0" style="margin-top: 5px;"><tr><td style="height: 9px; background: ${quiet ? C.quiet : C.primary}; border-radius: 5px; font-size: 0; line-height: 0;">&nbsp;</td></tr></table>`
  }).join('')
}

// Small figures in tinted tiles, all the same height.
function tiles(items) {
  const width = Math.floor(96 / items.length)
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${items.map((i, k) => `${k ? '<td width="10" style="width: 10px; min-width: 10px; font-size: 0;">&nbsp;</td>' : ''}
      <td valign="top" width="${width}%" style="background: ${C.subtle}; border-radius: 14px; padding: 12px 14px;">
        ${p(e(i.label), `font-size: 12px; line-height: 1.4; color: ${C.secondary};`)}
        <p style="margin: 4px 0 0; font-size: 24px; line-height: 1.15; font-weight: 600; letter-spacing: -0.5px; color: ${i.alert ? C.alert : C.ink};">${e(i.value)}</p>
        ${i.hint ? `<p style="margin: 2px 0 0; font-size: 11px; line-height: 1.4; color: ${C.muted};">${e(i.hint)}</p>` : ''}
      </td>`).join('')}</tr></table>`
}

const swatch = (color) => `<span style="display: inline-block; width: 10px; height: 10px; border-radius: 3px; background: ${color};"></span>`

function phonesCard(s) {
  if (s.note) return card(s.title, null, mutedP(e(s.note), 14))
  const [answered, notAnswered, notCalledBack] = s.items
  const a = Number(answered.value) || 0
  const na = Number(notAnswered.value) || 0
  const naWidth = na ? Math.max(2, Math.round((na / Math.max(1, a + na)) * 100)) : 0
  const bar = a + na
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
        ${a ? `<td width="${100 - naWidth}%" style="height: 20px; background: ${C.primary}; border-radius: ${na ? '7px 0 0 7px' : '7px'}; font-size: 0; line-height: 0;">&nbsp;</td>` : ''}
        ${a && na ? '<td width="3" style="width: 3px; font-size: 0;">&nbsp;</td>' : ''}
        ${na ? `<td width="${a ? naWidth : 100}%" style="height: 20px; background: ${C.alert}; border-radius: ${a ? '0 7px 7px 0' : '7px'}; font-size: 0; line-height: 0;">&nbsp;</td>` : ''}
      </tr></table>`
    : ''
  const legend = `<p style="margin: ${bar ? 10 : 0}px 0 0; font-size: 13px; line-height: 1.6; color: ${C.secondary};">${swatch(C.primary)}&nbsp;${e(answered.label)} <strong style="color: ${C.ink};">${e(answered.value)}</strong>&nbsp;&nbsp;&nbsp; ${swatch(C.alert)}&nbsp;${e(notAnswered.label)} <strong style="color: ${C.ink};">${e(notAnswered.value)}</strong></p>`
  const small = [
    notCalledBack ? { ...notCalledBack, alert: Number(notCalledBack.value) > 0 } : null,
    ...(s.more?.items || []),
  ].filter(Boolean)
  return card(s.title, 'Incoming calls from outside numbers', `${bar}${legend}${small.length ? `<div style="margin-top: 16px;">${tiles(small)}</div>` : ''}`)
}

function delta(h) {
  if (h.current == null || h.previous == null) return ''
  const d = h.current - h.previous
  const words = d > 0 ? `▲ +${d}` : d < 0 ? `▼ ${d}` : 'Same as last week'
  return `<p style="margin: 10px 0 0; line-height: 1;"><span style="display: inline-block; padding: 3px 8px; border-radius: 999px; background: ${C.soft}; color: ${C.link}; font-size: 11px; line-height: 1.2; font-weight: 600; white-space: nowrap;">${words}</span></p>`
}

// The row is 580px: the cards share it, three at 193px, two at 290px, one across it.
function headlineCard(h, count) {
  return `<div class="dg-kpi" style="display: inline-block; vertical-align: top; width: 100%; max-width: ${Math.floor(580 / count)}px; margin: 0 0 12px; text-align: left;">
      <div style="margin: 0 6px; background: ${C.surface}; border-radius: 18px; padding: 18px 16px;">
        <div style="width: 26px; height: 3px; border-radius: 2px; background: ${C.primary}; margin: 0 0 12px; font-size: 0; line-height: 0;">&nbsp;</div>
        <p class="dg-kpi-label" style="margin: 0; font-size: 12.5px; line-height: 1.4; color: ${C.secondary}; min-height: 35px;">${e(h.label)}</p>
        <p style="margin: 6px 0 0; font-size: 36px; line-height: 1.1; font-weight: 600; letter-spacing: -1px; color: ${C.ink};">${e(h.value)}</p>
        ${delta(h)}
        ${h.compare ? `<p style="margin: 7px 0 0; font-size: 11px; line-height: 1.5; color: ${C.muted};">${e(h.compare)}</p>` : ''}
      </div></div>`
}

// The four weeks as pictures, or as a table where charts cannot be drawn.
function weeksCard(model, charts) {
  const intro = 'Each week by its first day, this one in dark blue. A dash where the data could not support a figure.'
  if (!charts) {
    const cell = (v, i, head) => `<t${head ? 'h scope="col"' : 'd'} align="${i ? 'right' : 'left'}" style="padding: 7px 0 7px ${i ? '8px' : '0'}; border-top: 1px solid ${C.subtle}; font-size: ${head ? 11 : 13}px; line-height: 1.35; font-weight: ${head ? 600 : 400}; color: ${head ? C.muted : C.ink}; ${i ? '' : 'white-space: nowrap;'}">${e(v)}</t${head ? 'h' : 'd'}>`
    return card('Last four weeks', null, `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse: collapse;">
        <tr>${model.history.head.map((h, i) => cell(h, i, true)).join('')}</tr>
        ${model.history.rows.map((r) => `<tr>${r.map((v, i) => cell(v, i, false)).join('')}</tr>`).join('')}</table>`)
  }
  const pics = WEEK_CHARTS.map(([name, title, field]) => {
    const alt = `${title}: ${model.weeks.map((w) => `week of ${w.day} ${w[field] ?? 'not available'}`).join(', ')}`
    return `<div class="dg-tile" style="display: inline-block; vertical-align: top; width: 100%; max-width: ${charts.width}px; margin: 0 14px 16px;"><img src="cid:${cid(name)}" width="${charts.width}" alt="${e(alt)}" style="display: block; width: 100%; max-width: ${charts.width}px; height: auto; border: 0; margin: 0 auto;"></div>`
  }).join('')
  return card('Last four weeks', intro, `<div style="font-size: 0; text-align: center; margin: 0 -14px -16px;">${pics}</div>`)
}

function html(model, link, test, charts) {
  const section = (title) => model.sections.find((s) => s.title === title)
  const simple = (s) => card(s.title, null, s.note ? mutedP(e(s.note), 14) : tiles(s.items.map((i) => ({ ...i, alert: s.title === 'Waiting now' && Number(i.value) > 0 }))))
  const asked = section('What they asked about')
  const came = section('Where they came from')
  const phones = section('Phones, office hours')
  const texts = section('Text messages')
  const now = section('This week’s website leads now')
  const waiting = section('Waiting now')

  const body = []
  if (asked) body.push(pair([card(asked.title, asked.note ? null : 'Website leads by consultation type', asked.note ? mutedP(e(asked.note), 14) : barList(asked.items), asked.note ? 22 : 16), came && card(came.title, 'Campaign links on website leads', barList(came.items), 16)].filter(Boolean)))
  if (phones) body.push(row(phonesCard(phones)))
  body.push(pair([texts && simple(texts), waiting && simple(waiting)].filter(Boolean)))
  if (now) body.push(row(card(now.title, 'Where they stand today', `<p style="margin: 0; line-height: 2.3;">${now.items.map((i) => `<span style="display: inline-block; margin: 0 6px 0 0; padding: 5px 12px; border-radius: 999px; background: ${C.subtle}; font-size: 13px; line-height: 1.4; color: ${C.ink}; white-space: nowrap;">${e(i.label)} <strong style="font-weight: 600;">${e(i.value)}</strong></span>`).join('')}</p>`)))
  body.push(row(weeksCard(model, charts)))

  const details = model.headline.filter((h) => h.detail).map((h) => `<p style="margin: 0 0 4px; font-size: 12px; line-height: 1.5; color: ${C.muted};"><strong style="font-weight: 600; color: ${C.secondary};">${e(h.label)}:</strong> ${e(h.detail)}</p>`).join('')
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light">
<title>${e(DIGEST_EMAIL.subject)}</title>
<style>
  @media (max-width: 560px) {
    .dg-kpi, .dg-half { max-width: none !important; }
    .dg-kpi-label { min-height: 0 !important; }
    .dg-tile { max-width: 280px !important; }
  }
</style></head>
<body style="margin: 0; padding: 0; background: ${C.ground};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background: ${C.ground};"><tr><td align="center" style="padding: 24px 0;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width: 600px; font-family: ${FONT}; color: ${C.ink}; text-align: left;">
  ${row(`<div style="background: ${C.primary}; border-radius: 22px; padding: 24px;">
    ${p(`Campos Muños · ${test ? 'Weekly digest (test)' : 'Weekly digest'}`, `font-size: 11px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: ${C.onPrimaryMuted};`)}
    <p style="margin: 8px 0 0; font-size: 28px; line-height: 1.2; font-weight: 600; letter-spacing: -0.6px; color: ${C.onPrimary};">${e(model.week)}</p>
    <p style="margin: 6px 0 0; font-size: 13px; line-height: 1.5; color: ${C.onPrimarySoft};">New people reaching the firm, beside the week before</p>
  </div>`)}
  <tr><td style="padding: 0 10px 2px; text-align: center; font-size: 0;">${model.headline.map((h) => headlineCard(h, model.headline.length)).join('')}</td></tr>
  ${row(details + model.notes.map((n) => `<div style="margin-top: 6px;">${mutedP(e(n))}</div>`).join(''), '0 22px 14px')}
  ${body.join('\n  ')}
  <tr><td align="center" style="padding: 8px 16px 0;">
    <a href="${e(link)}" style="display: inline-block; background: ${C.primary}; color: ${C.onPrimary}; text-decoration: none; font-weight: 600; font-size: 15px; padding: 13px 26px; border-radius: 999px;">${e(DIGEST_EMAIL.button)}</a>
  </td></tr>
  <tr><td style="padding: 22px 28px 8px;">${p(e(model.footer), `font-size: 11.5px; line-height: 1.6; color: ${C.muted}; text-align: center;`)}</td></tr>
</table></td></tr></table>
</body></html>`
}

/** The four-week charts as inline attachments, or null when charts cannot be drawn here. */
function weekCharts(model) {
  if (!chartsAvailable()) return null
  let width = 0
  const attachments = WEEK_CHARTS.map(([name, title, field]) => {
    const chart = weekChartSvg(title, model.weeks.map((w) => ({ day: w.day, value: w[field] ?? null })))
    width = chart.width
    // Base64: the Resend SDK sends content as it is given, and a Buffer would arrive as JSON.
    return { filename: `${name}.png`, content: renderPng(chart.svg, chart.width).toString('base64'), contentType: 'image/png', inlineContentId: cid(name) }
  })
  return { width, attachments }
}

// --- plain text --------------------------------------------------------------------------

function text(model, link, test) {
  const line = (i) => `  ${i.label} ${i.value}${i.hint ? ` (${i.hint})` : ''}`
  const out = [test ? 'Weekly digest (test)' : 'Weekly digest', model.week, '', 'NEW PEOPLE REACHING THE FIRM']
  for (const h of model.headline) {
    out.push(`  ${h.label} ${h.value}${h.compare ? ` (${h.compare})` : ''}`)
    if (h.detail) out.push(`    ${h.detail}`)
  }
  for (const n of model.notes) out.push(`  ${n}`)
  for (const s of model.sections) {
    out.push('', s.title.toUpperCase())
    if (s.note) out.push(`  ${s.note}`)
    else out.push(...s.items.map(line))
    if (s.more) out.push(`  ${s.more.title}:`, ...s.more.items.map((i) => `  ${line(i)}`))
  }
  out.push('', 'LAST FOUR WEEKS', `  ${model.history.head.join(' | ')}`, ...model.history.rows.map((r) => `  ${r.join(' | ')}`))
  out.push('', `${DIGEST_EMAIL.button}: ${link}`, '', model.footer, '')
  return out.join('\n')
}

/**
 * Subject, HTML, text and chart pictures for one week's figures (digest/figures.js).
 * `test`: marked as a test send. `charts: false`: the four weeks as a table, as
 * on a server where charts cannot be drawn.
 */
export function renderDigest(figures, { env = process.env, test = false, charts: drawCharts = true } = {}) {
  const model = digestModel(figures)
  const link = portalBase(env)
  const charts = drawCharts ? weekCharts(model) : null
  return {
    subject: `${test ? '[TEST] ' : ''}${DIGEST_EMAIL.subject}, ${model.week}`,
    html: html(model, link, test, charts),
    text: text(model, link, test),
    // The chart pictures the HTML shows by cid:. Empty when charts cannot be drawn here.
    attachments: charts ? charts.attachments : [],
  }
}

/** The email's HTML with its pictures written in, for showing it on a page (cid: only works in a mail client). */
export function inlineImages(html, attachments = []) {
  return attachments.reduce((out, a) => out.split(`cid:${a.inlineContentId}`).join(`data:${a.contentType};base64,${a.content}`), html)
}

export default { renderDigest, inlineImages, digestModel, DIGEST_EMAIL, TYPE_LABELS }
