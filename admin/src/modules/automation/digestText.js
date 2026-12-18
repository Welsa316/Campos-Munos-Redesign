// The weekly digest's state in words, for the administrator's card
// (DigestCard.vue). Pure, in New Orleans time, tested in
// admin/test/digest.test.js. `status` is GET /api/digest
// (server/digest/worker.js digestStatus): the digest goes to each recipient
// as their own email, so each has their own state.
import { FIRM_TIME_ZONE } from '../../utils/firmTime.js'
import { makeTranslate } from '../../i18n/translator.js'
import { AUTOMATION } from '../../i18n/automation.js'

const tr = makeTranslate(AUTOMATION)
const localeOf = (lang) => (lang === 'es' ? 'es-US' : 'en-US')
const CANNOT = ['not_production', 'not_on_allowlist', 'email_not_configured']

/** "Fri, Dec 4, 7:00 AM", on the firm's clock. */
export function digestWhen(value, lang = 'en') {
  return new Date(value).toLocaleString(localeOf(lang), { timeZone: FIRM_TIME_ZONE, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

/** "Nov 27 – Dec 3" from the week's first day ('2026-11-27'). */
export function digestWeek(key, lang = 'en') {
  const [y, m, d] = String(key).split('-').map(Number)
  const day = (offset) => new Date(Date.UTC(y, m - 1, d + offset)).toLocaleDateString(localeOf(lang), { timeZone: 'UTC', month: 'short', day: 'numeric' })
  return `${day(0)} – ${day(6)}`
}

// What happened to the latest one sent to one recipient.
function lastLine(last, lang) {
  const t = (key, vars) => tr(lang, key, vars)
  if (!last) return { text: t('dg.last_none'), tone: 'plain' }
  const week = digestWeek(last.week, lang)
  if (last.status === 'sent') return { text: t('dg.last_sent', { week, when: digestWhen(last.sentAt || last.at, lang) }), tone: 'plain' }
  if (last.status === 'sending') return { text: t('dg.last_sending', { week }), tone: 'plain' }
  return { text: t(last.willRetry ? 'dg.last_retrying' : 'dg.last_failed', { week }), tone: 'warn' }
}

/**
 * What the card says:
 *   chip   { tone: 'good' | 'warn' | 'quiet', label }
 *   why    why it is off, or why it could not be sent from this server (or null)
 *   to     who it goes to, each address
 *   next   when the next one is due
 *   last   what happened to the latest one: one line when it is the same for
 *          everyone ({ who: null, text, tone }), else one per recipient
 */
export function digestCardText(status, lang = 'en') {
  const t = (key, vars) => tr(lang, key, vars)
  const recipients = status.recipients || []
  const reasons = [...new Set(recipients.map((r) => (r.canSend?.ok === false ? r.canSend.reason : null)).filter((r) => CANNOT.includes(r)))]
  const cannot = recipients.length ? reasons.map((r) => t(`dg.cannot.${r}`)) : [t('dg.cannot.no_recipient')]
  const lines = recipients.map((r) => ({ who: r.address, ...lastLine(r.last, lang) }))
  const same = lines.every((l) => l.text === lines[0].text)
  return {
    chip: !status.on ? { tone: 'quiet', label: t('chip.off') } : cannot.length ? { tone: 'warn', label: t('chip.waiting') } : { tone: 'good', label: t('chip.on') },
    // Off is the first thing to say; a server that could not send is worth saying either way.
    why: [status.on ? null : t('why.switched_off', { env: status.switch }), ...cannot].filter(Boolean).join(' ') || null,
    to: recipients.length ? recipients.map((r) => r.address) : [t('dg.no_recipient')],
    next: status.on ? digestWhen(status.nextDueAt, lang) : t('dg.next_off'),
    last: !lines.length ? [{ who: null, ...lastLine(null, lang) }] : same ? [{ ...lines[0], who: null }] : lines,
  }
}
