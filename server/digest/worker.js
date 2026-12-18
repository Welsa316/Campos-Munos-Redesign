// Sending the weekly digest (docs/weekly-digest.md). index.js calls
// runWeeklyDigest every few minutes; nothing here needs the portal open.
//
// Off unless WEEKLY_DIGEST_ENABLED is exactly 'true'. It goes to each
// recipient as their own email, with the same content: built once per run.
// Sent once per week and recipient: that row in weekly_digests is claimed
// before the email goes out, so a second instance, a restart or a retry
// finds it taken, and the send carries one idempotency key per week and
// recipient on top of that. One recipient's failure never holds up another.
//
// Outside production nothing is sent unless the recipient is on
// REMINDER_EMAIL_ALLOWLIST (development: tech@camulaw.com only), so a copy of
// real data can never email the firm from a developer's machine. When the
// list is set it limits production too.
import { envOn } from '../automation/flags.js'
import { recordSystemEvent } from '../automation/events.js'
import { isProductionEnv } from '../utils/productionEnv.js'
import { emailAllowlist, looksLikeEmail, createResendMailer } from '../reminders/email.js'
import { dueDigest, nextDue, latestPeriod } from './period.js'
import { weekFigures } from './figures.js'
import { renderDigest, inlineImages } from './email.js'

export const DIGEST_SWITCH = 'WEEKLY_DIGEST_ENABLED'
// Juan, and the office inbox (Yoletty).
export const DEFAULT_RECIPIENTS = Object.freeze(['juan@camulaw.com', 'office@camulaw.com'])
// More than this in WEEKLY_DIGEST_TO is a mistake, not a mailing list.
export const MAX_RECIPIENTS = 5
export const MAX_ATTEMPTS = 5
// A failed send is tried again this long after it failed.
export const RETRY_AFTER_MS = 10 * 60 * 1000
// A week left 'sending' (the process died mid-send) is taken up again after this.
export const STUCK_AFTER_MS = 15 * 60 * 1000

export class DigestError extends Error {
  constructor(message, status = 400, code = 'digest_error') {
    super(message)
    this.name = 'DigestError'
    this.status = status
    this.code = code
  }
}

/**
 * Who the digest goes to: the addresses in WEEKLY_DIGEST_TO (separated by
 * commas), else Juan and the office. Anything in the variable that is not an
 * address is dropped, so a mistyped variable can leave nobody: [].
 */
export function digestRecipients(env = process.env) {
  const raw = String(env.WEEKLY_DIGEST_TO ?? '').trim().toLowerCase()
  if (!raw) return [...DEFAULT_RECIPIENTS]
  return [...new Set(raw.split(/[,;\s]+/).filter(looksLikeEmail))].slice(0, MAX_RECIPIENTS)
}

/** May this process email `address`? { ok, reason }. */
export function mayReceive(env = process.env, address) {
  const to = String(address || '').trim().toLowerCase()
  if (!to) return { ok: false, reason: 'no_recipient' }
  const allow = emailAllowlist(env)
  if (allow) return allow.has(to) ? { ok: true, reason: null } : { ok: false, reason: 'not_on_allowlist' }
  return isProductionEnv(env) ? { ok: true, reason: null } : { ok: false, reason: 'not_production' }
}

/** The real mailer, or null when Resend is not set up on this service. */
export function digestMailer(env = process.env) {
  return emailReady(env) ? createResendMailer({ apiKey: String(env.RESEND_API_KEY).trim(), env }) : null
}

/** Is Resend set up on this service? (The key is present and not the placeholder.) */
export function emailReady(env = process.env) {
  const key = String(env.RESEND_API_KEY || '').trim()
  return Boolean(key) && !/your_api_key/i.test(key)
}

// Resend refuses a repeated idempotency key whose email differs from the
// first one's. The figures can move between two attempts (a caller was
// called back meanwhile), so on a second or later attempt that refusal means
// an earlier attempt of ours reached Resend and went out: the week is sent,
// not failed. On a first attempt there is no earlier one of ours, so it is
// an ordinary refusal.
const ALREADY_ACCEPTED = /^invalid_idempotent_request/

/**
 * One run. Sends the digest that is due to everyone it has not gone to yet.
 * Returns { status } when nothing could be tried:
 *   off       the switch is not 'true'
 *   not_due   it is not Friday 7:00 AM to Saturday 7:00 AM
 *   skipped   nobody to send to, or no email set up (reason: no_recipient,
 *             email_not_configured)
 * otherwise { status, week, results }, one result per recipient:
 *   skipped   this server may not email them (reason: not_production,
 *             not_on_allowlist)
 *   already   theirs is sent, or being sent, or out of attempts
 *   sent | failed (with error, and final when it will not be tried again)
 * and `status` is the run in one word: sent if any went out, else failed,
 * else already, else skipped.
 * `now`: a fixed instant, for tests; times written to the table follow it.
 */
export async function runWeeklyDigest(db, { env = process.env, mailer = null, now = new Date(), log = null } = {}) {
  if (!envOn(env, DIGEST_SWITCH)) return { status: 'off' }
  const due = dueDigest(now)
  if (!due) return { status: 'not_due' }
  const recipients = digestRecipients(env)
  if (!recipients.length) return { status: 'skipped', reason: 'no_recipient' }
  if (!mailer) return { status: 'skipped', reason: 'email_not_configured' }

  const week = due.period.key
  // The same email for everyone, built when the first of them needs it. A
  // failure to build it is each recipient's failure for this run.
  let built = null
  const email = () => (built ??= weekFigures(db, { period: due.period, now }).then((figures) => renderDigest(figures, { env })))
  const results = []
  for (const recipient of recipients) results.push({ recipient, ...(await sendTo(db, recipient, { env, mailer, now, week, email, log })) })
  const status = ['sent', 'failed', 'already', 'skipped'].find((s) => results.some((r) => r.status === s))
  return { status, week, results }
}

// One recipient's digest for the week: claim it, send it, record what happened.
async function sendTo(db, recipient, { env, mailer, now, week, email, log }) {
  const allowed = mayReceive(env, recipient)
  if (!allowed.ok) return { status: 'skipped', reason: allowed.reason }
  const claimed = await db.query(
    `INSERT INTO weekly_digests (period_start, period_end, status, attempts, recipient, created_at, updated_at)
     VALUES ($1::date, $1::date + 6, 'sending', 1, $2, $3, $3)
     ON CONFLICT (period_start, recipient) DO UPDATE
        SET status = 'sending', attempts = weekly_digests.attempts + 1, updated_at = $3
      WHERE weekly_digests.attempts < $4
        AND ((weekly_digests.status = 'failed' AND weekly_digests.updated_at <= $5)
          OR (weekly_digests.status = 'sending' AND weekly_digests.updated_at <= $6))
     RETURNING attempts`,
    [week, recipient, now, MAX_ATTEMPTS, new Date(now.getTime() - RETRY_AFTER_MS), new Date(now.getTime() - STUCK_AFTER_MS)]
  )
  if (!claimed.rowCount) return { status: 'already', week }
  const attempts = claimed.rows[0].attempts

  let result
  try {
    result = await mailer.send({ to: recipient, ...(await email()), idempotencyKey: `weekly-digest:${week}:${recipient}` })
  } catch (err) {
    // The figures could not be read: worth another try.
    result = { ok: false, error: String(err?.code || err?.name || 'error').slice(0, 80), transient: true }
    log?.warn?.({ err: { name: err?.name, code: err?.code, message: err?.message } }, 'Weekly digest could not be built')
  }
  if (!result.ok && attempts > 1 && ALREADY_ACCEPTED.test(String(result.error || ''))) result = { ok: true, id: null }

  if (result.ok) {
    await db.query("UPDATE weekly_digests SET status = 'sent', provider_id = $2, error = NULL, sent_at = $3, updated_at = $3 WHERE period_start = $1::date AND recipient = $4", [week, result.id || null, now, recipient])
    await recordSystemEvent(db, { action: 'digest.sent', details: { week }, log })
    return { status: 'sent', week }
  }
  // A refusal will fail the same way again: no more attempts.
  const final = !result.transient || attempts >= MAX_ATTEMPTS
  await db.query(
    "UPDATE weekly_digests SET status = 'failed', error = $2, attempts = CASE WHEN $3::boolean THEN $4 ELSE attempts END, updated_at = $5 WHERE period_start = $1::date AND recipient = $6",
    [week, String(result.error || 'failed').slice(0, 300), !result.transient, MAX_ATTEMPTS, now, recipient]
  )
  if (final) await recordSystemEvent(db, { action: 'digest.failed', outcome: 'failed', details: { week, reason: String(result.error || 'failed').split(':')[0] }, log })
  return { status: 'failed', week, error: result.error, final }
}

/**
 * Where the digest stands, for the administrator's card. Never a figure, only
 * state: { on, switch, nextDueAt, recipients: [{ address, canSend, last }] }.
 * `last` is the latest one to that address (a development machine's own
 * sends to its test address are not Juan's).
 */
export async function digestStatus(db, { env = process.env, now = new Date() } = {}) {
  const addresses = digestRecipients(env)
  const due = dueDigest(now)
  const rows = addresses.length ? (await db.query(
    `SELECT DISTINCT ON (recipient) recipient, to_char(period_start, 'YYYY-MM-DD') AS week, status, attempts, error, sent_at, updated_at
       FROM weekly_digests WHERE recipient = ANY($1::text[]) ORDER BY recipient, period_start DESC`, [addresses]
  )).rows : []
  const mail = emailReady(env)
  const recipients = addresses.map((address) => {
    const allowed = mayReceive(env, address)
    const last = rows.find((r) => r.recipient === address)
    const outOfAttempts = last && last.attempts >= MAX_ATTEMPTS
    // A send cut off on its last attempt is never taken up again: it failed.
    const stuck = last?.status === 'sending' && outOfAttempts && now.getTime() - new Date(last.updated_at).getTime() > STUCK_AFTER_MS
    const status = stuck ? 'failed' : last?.status
    return {
      address,
      canSend: !allowed.ok ? allowed : mail ? { ok: true, reason: null } : { ok: false, reason: 'email_not_configured' },
      last: last ? {
        week: last.week, status, attempts: last.attempts, error: last.error, sentAt: last.sent_at, at: last.updated_at,
        // Not sent yet, and the worker will still try: attempts remain and the week is still due.
        willRetry: status === 'failed' && !outOfAttempts && due?.period.key === last.week,
      } : null,
    }
  })
  return { on: envOn(env, DIGEST_SWITCH), switch: DIGEST_SWITCH, nextDueAt: nextDue(now), recipients }
}

/** The latest finished week's email as it would go out now. Nothing is sent or stored. */
export async function previewDigest(db, { env = process.env, now = new Date() } = {}) {
  const period = latestPeriod(now)
  const figures = await weekFigures(db, { period, now })
  const { subject, html, text, attachments } = renderDigest(figures, { env })
  // A page cannot show cid: pictures, so the preview carries them written in.
  return { week: period.key, subject, html: inlineImages(html, attachments), text }
}

/** The same email, marked as a test, to `to`. It is not the week's digest: weekly_digests is untouched. */
export async function sendTestDigest(db, { env = process.env, mailer = null, to, now = new Date(), key = null } = {}) {
  const address = String(to || '').trim().toLowerCase()
  const allowed = mayReceive(env, address)
  if (!allowed.ok) throw new DigestError(TEST_REFUSED[allowed.reason] || 'A test cannot be sent from this server', 409, allowed.reason)
  if (!mailer) throw new DigestError('Email is not set up on the API service (RESEND_API_KEY)', 409, 'email_not_configured')
  const period = latestPeriod(now)
  const email = renderDigest(await weekFigures(db, { period, now }), { env, test: true })
  const result = await mailer.send({ to: address, ...email, idempotencyKey: `weekly-digest-test:${period.key}:${key || now.getTime()}` })
  if (!result.ok) throw new DigestError('The test could not be sent. Try again in a moment.', 502, 'send_failed')
  return { to: address, week: period.key }
}

const TEST_REFUSED = Object.freeze({
  no_recipient: 'Your account has no email address to send a test to',
  not_production: 'This server is not the live one, so it only emails the addresses on REMINDER_EMAIL_ALLOWLIST',
  not_on_allowlist: 'REMINDER_EMAIL_ALLOWLIST is set and your address is not on it',
})

export default { runWeeklyDigest, digestStatus, previewDigest, sendTestDigest, digestRecipients, mayReceive, digestMailer, DigestError }
