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
import { periodLabel } from './period.js'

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
    label: 'Website leads', value: num(leads.total), compare: compare(leads.previous, leads.average4),
    detail: leads.total
      ? [`Form ${leads.bySource.contact}`, `Chat ${leads.bySource.chat}`, `Spanish ${leads.byLanguage.es}`, `English ${leads.byLanguage.en}`, leads.byLanguage.unknown ? `Language not recorded ${leads.byLanguage.unknown}` : null].filter(Boolean).join(' · ')
      : null,
  }]
  if (callers.firstTime != null) {
    headline.push({ label: 'First-time callers', value: num(callers.firstTime), compare: compare(callers.previous, callers.average4), detail: 'Numbers that had never called or been called, and are not a client or a website lead' })
  }
  if (texts?.newByText != null) {
    headline.push({ label: 'New contacts by text', value: num(texts.newByText), compare: compare(texts.previous, texts.average4), detail: 'Numbers whose first contact with the firm was a text, and are not a client or a website lead' })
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
        more: { title: 'Outside office hours', items: [item('After hours', phones.afterHours), phones.afterHours ? item('Voicemail', phones.afterHoursVoicemail, 'of those') : null].filter(Boolean) },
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
  }
}

// --- HTML ------------------------------------------------------------------------------

const NAVY = '#003F8D'
const INK = '#1a1a1a'
const MUTED = '#5b6472'
const LINE = '#e5e7eb'
const FONT = "'Inter', Arial, Helvetica, sans-serif"
const e = escapeHtml

const sectionTitle = (title, margin = '28px 0 8px') => `<p style="margin: ${margin}; font-size: 11px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: ${NAVY};">${e(title)}</p>`
const noteHtml = (text) => `<p style="margin: 0; font-size: 14px; line-height: 1.6; color: ${MUTED};">${e(text)}</p>`

function rowsHtml(items) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse: collapse;">${items.map((i) => `
    <tr>
      <td style="padding: 8px 0; border-top: 1px solid ${LINE}; font-size: 14px; line-height: 1.4; color: ${INK};">${e(i.label)}</td>
      <td align="right" style="padding: 8px 0; border-top: 1px solid ${LINE}; font-size: 14px; line-height: 1.4; color: ${INK}; white-space: nowrap; font-variant-numeric: tabular-nums;"><strong style="font-weight: 600;">${e(i.value)}</strong>${i.hint ? ` <span style="color: ${MUTED}; font-size: 12px;">${e(i.hint)}</span>` : ''}</td>
    </tr>`).join('')}</table>`
}

// Two to a row, so a third figure does not squeeze the others on a phone.
const pairs = (xs) => xs.reduce((rows, x, i) => (i % 2 ? rows[rows.length - 1].push(x) : rows.push([x]), rows), [])

function headlineHtml(h, row) {
  return `
    <td valign="top" width="50%" style="padding: ${row ? '20px' : '0'} 12px 0 0;">
      <p style="margin: 0; font-size: 13px; color: ${MUTED};">${e(h.label)}</p>
      <p style="margin: 2px 0 0; font-size: 40px; line-height: 1.1; font-weight: 400; letter-spacing: -0.02em; color: ${INK}; font-variant-numeric: tabular-nums;">${e(h.value)}</p>
      ${h.compare ? `<p style="margin: 4px 0 0; font-size: 12px; line-height: 1.5; color: ${MUTED};">${e(h.compare)}</p>` : ''}
      ${h.detail ? `<p style="margin: 6px 0 0; font-size: 12px; line-height: 1.5; color: ${INK};">${e(h.detail)}</p>` : ''}
    </td>`
}

function historyHtml(history) {
  const cell = (v, i, head) => `<t${head ? 'h' : 'd'}${head ? ' scope="col"' : ''} align="${i ? 'right' : 'left'}" style="padding: 8px 0 8px ${i ? '10px' : '0'}; border-top: 1px solid ${LINE}; font-size: ${head ? '11px' : '13px'}; line-height: 1.35; font-weight: ${head ? 600 : 400}; color: ${head ? MUTED : INK}; ${i ? 'font-variant-numeric: tabular-nums;' : 'white-space: nowrap;'}">${e(v)}</t${head ? 'h' : 'd'}>`
  return `<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse: collapse;">
    <tr>${history.head.map((h, i) => cell(h, i, true)).join('')}</tr>
    ${history.rows.map((r) => `<tr>${r.map((v, i) => cell(v, i, false)).join('')}</tr>`).join('')}
  </table>`
}

function html(model, link, test) {
  const section = (s) => `${sectionTitle(s.title)}${s.note ? noteHtml(s.note) : rowsHtml(s.items)}${s.more ? `<p style="margin: 14px 0 4px; font-size: 12px; color: ${MUTED};">${e(s.more.title)}</p>${rowsHtml(s.more.items)}` : ''}`
  return `
    <div style="font-family: ${FONT}; max-width: 600px; margin: 0 auto; color: ${INK};">
      <div style="border-bottom: 3px solid ${NAVY}; padding-bottom: 16px; margin-bottom: 24px;">
        <h2 style="margin: 0; color: ${NAVY}; font-size: 20px;">${test ? 'Weekly digest (test)' : 'Weekly digest'}</h2>
        <p style="margin: 4px 0 0; font-size: 14px; color: ${MUTED};">${e(model.week)}</p>
      </div>
      ${sectionTitle('New people reaching the firm', '0 0 12px')}
      <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse: collapse;">${pairs(model.headline).map((pair, row) => `<tr>${pair.map((h) => headlineHtml(h, row)).join('')}${pair.length === 1 && row ? '<td width="50%"></td>' : ''}</tr>`).join('')}</table>
      ${model.notes.map((n) => `<div style="margin-top: 12px;">${noteHtml(n)}</div>`).join('')}
      ${model.sections.map(section).join('')}
      ${sectionTitle('Last four weeks')}
      ${historyHtml(model.history)}
      <p style="margin: 28px 0 0;">
        <a href="${e(link)}" style="display: inline-block; background: ${NAVY}; color: #ffffff; text-decoration: none; font-weight: 600; font-size: 15px; padding: 12px 22px; border-radius: 8px;">${e(DIGEST_EMAIL.button)}</a>
      </p>
      <hr style="border: none; border-top: 1px solid ${LINE}; margin: 24px 0 12px;" />
      <p style="font-size: 12px; line-height: 1.6; color: ${MUTED};">${e(model.footer)}</p>
    </div>
  `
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

/** Subject, HTML and text for one week's figures (digest/figures.js). `test`: marked as a test send. */
export function renderDigest(figures, { env = process.env, test = false } = {}) {
  const model = digestModel(figures)
  const link = portalBase(env)
  return {
    subject: `${test ? '[TEST] ' : ''}${DIGEST_EMAIL.subject}, ${model.week}`,
    html: html(model, link, test),
    text: text(model, link, test),
  }
}

export default { renderDigest, digestModel, DIGEST_EMAIL, TYPE_LABELS }
