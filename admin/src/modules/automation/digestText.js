// The weekly digest's state in words, for the administrator's card
// (DigestCard.vue). Pure, in New Orleans time, tested in
// admin/test/digest.test.js. `status` is GET /api/digest
// (server/digest/worker.js digestStatus).
import { FIRM_TIME_ZONE } from '../../utils/firmTime.js'
import { makeTranslate } from '../../i18n/translator.js'
import { AUTOMATION } from '../../i18n/automation.js'

const tr = makeTranslate(AUTOMATION)
const localeOf = (lang) => (lang === 'es' ? 'es-US' : 'en-US')
const CANNOT = ['not_production', 'not_on_allowlist', 'no_recipient', 'email_not_configured']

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

/**
 * What the card says:
 *   chip     { tone: 'good' | 'warn' | 'quiet', label }
 *   why      why it is off, or why it could not be sent from this server (or null)
 *   to       who it goes to
 *   next     when the next one is due
 *   last     what happened to the latest one
 *   lastTone 'warn' when the latest one was not sent
 */
export function digestCardText(status, lang = 'en') {
  const t = (key, vars) => tr(lang, key, vars)
  const cannot = status.canSend?.ok === false && CANNOT.includes(status.canSend.reason) ? t(`dg.cannot.${status.canSend.reason}`) : null
  const last = status.last
  const week = last ? digestWeek(last.week, lang) : null
  return {
    chip: !status.on ? { tone: 'quiet', label: t('chip.off') } : cannot ? { tone: 'warn', label: t('chip.waiting') } : { tone: 'good', label: t('chip.on') },
    // Off is the first thing to say; a server that could not send is worth saying either way.
    why: [status.on ? null : t('why.switched_off', { env: status.switch }), cannot].filter(Boolean).join(' ') || null,
    to: status.recipient || t('dg.no_recipient'),
    next: status.on ? digestWhen(status.nextDueAt, lang) : t('dg.next_off'),
    last: !last ? t('dg.last_none')
      : last.status === 'sent' ? t('dg.last_sent', { week, when: digestWhen(last.sentAt || last.at, lang) })
        : last.status === 'sending' ? t('dg.last_sending', { week })
          : t(last.willRetry ? 'dg.last_retrying' : 'dg.last_failed', { week }),
    lastTone: last?.status === 'failed' ? 'warn' : 'plain',
  }
}
