// Sending the weekly digest (docs/weekly-digest.md). index.js calls
// runWeeklyDigest every few minutes; nothing here needs the portal open.
//
// Off unless WEEKLY_DIGEST_ENABLED is exactly 'true'. Sent once per week:
// the week's row in weekly_digests is claimed before the email goes out, so
// a second instance, a restart or a retry finds it taken, and the send
// carries one idempotency key per week on top of that.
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
import { renderDigest } from './email.js'

export const DIGEST_SWITCH = 'WEEKLY_DIGEST_ENABLED'
export const DEFAULT_RECIPIENT = 'juan@camulaw.com'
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

/** Who the digest goes to: WEEKLY_DIGEST_TO, else Juan. null when the variable is set to something that is not an address. */
export function digestRecipient(env = process.env) {
  const raw = String(env.WEEKLY_DIGEST_TO ?? '').trim().toLowerCase()
  if (!raw) return DEFAULT_RECIPIENT
  return looksLikeEmail(raw) ? raw : null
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
// called back meanwhile), so that refusal means the first attempt reached
// Resend and went out: the week is sent, not failed.
const ALREADY_ACCEPTED = /^invalid_idempotent_request/

/**
 * One run. Sends the digest that is due, if there is one and nobody has
 * sent it. Returns { status, ... }:
 *   off       the switch is not 'true'
 *   not_due   it is not Friday 7:00 AM to Saturday 7:00 AM
 *   skipped   it cannot be sent from here (reason: no_recipient,
 *             not_production, not_on_allowlist, email_not_configured)
 *   already   this week's is sent, or being sent, or out of attempts
 *   sent | failed
 * `now`: a fixed instant, for tests; times written to the table follow it.
 */
export async function runWeeklyDigest(db, { env = process.env, mailer = null, now = new Date(), log = null } = {}) {
  if (!envOn(env, DIGEST_SWITCH)) return { status: 'off' }
  const due = dueDigest(now)
  if (!due) return { status: 'not_due' }
  const recipient = digestRecipient(env)
  const allowed = mayReceive(env, recipient)
  if (!allowed.ok) return { status: 'skipped', reason: allowed.reason }
  if (!mailer) return { status: 'skipped', reason: 'email_not_configured' }

  const week = due.period.key
  const claimed = await db.query(
    `INSERT INTO weekly_digests (period_start, period_end, status, attempts, recipient, created_at, updated_at)
     VALUES ($1::date, $1::date + 6, 'sending', 1, $2, $3, $3)
     ON CONFLICT (period_start) DO UPDATE
        SET status = 'sending', attempts = weekly_digests.attempts + 1, recipient = EXCLUDED.recipient, updated_at = $3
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
    const email = renderDigest(await weekFigures(db, { period: due.period, now }), { env })
    result = await mailer.send({ to: recipient, ...email, idempotencyKey: `weekly-digest:${week}` })
  } catch (err) {
    // The figures could not be read: worth another try.
    result = { ok: false, error: String(err?.code || err?.name || 'error').slice(0, 80), transient: true }
    log?.warn?.({ err: { name: err?.name, code: err?.code, message: err?.message } }, 'Weekly digest could not be built')
  }
  if (!result.ok && ALREADY_ACCEPTED.test(String(result.error || ''))) result = { ok: true, id: null }

  if (result.ok) {
    await db.query("UPDATE weekly_digests SET status = 'sent', provider_id = $2, error = NULL, sent_at = $3, updated_at = $3 WHERE period_start = $1::date", [week, result.id || null, now])
    await recordSystemEvent(db, { action: 'digest.sent', details: { week }, log })
    return { status: 'sent', week }
  }
  // A refusal will fail the same way again: no more attempts.
  const final = !result.transient || attempts >= MAX_ATTEMPTS
  await db.query(
    "UPDATE weekly_digests SET status = 'failed', error = $2, attempts = CASE WHEN $3::boolean THEN $4 ELSE attempts END, updated_at = $5 WHERE period_start = $1::date",
    [week, String(result.error || 'failed').slice(0, 300), !result.transient, MAX_ATTEMPTS, now]
  )
  if (final) await recordSystemEvent(db, { action: 'digest.failed', outcome: 'failed', details: { week, reason: String(result.error || 'failed').split(':')[0] }, log })
  return { status: 'failed', week, error: result.error, final }
}

/** Where the digest stands, for the administrator's card. Never a figure, only state. */
export async function digestStatus(db, { env = process.env, now = new Date() } = {}) {
  const recipient = digestRecipient(env)
  const last = (await db.query(
    "SELECT to_char(period_start, 'YYYY-MM-DD') AS week, status, attempts, recipient, error, sent_at, updated_at FROM weekly_digests ORDER BY period_start DESC LIMIT 1"
  )).rows[0]
  const allowed = mayReceive(env, recipient)
  return {
    on: envOn(env, DIGEST_SWITCH),
    switch: DIGEST_SWITCH,
    recipient,
    canSend: !allowed.ok ? allowed : emailReady(env) ? { ok: true, reason: null } : { ok: false, reason: 'email_not_configured' },
    nextDueAt: nextDue(now),
    last: last ? { week: last.week, status: last.status, attempts: last.attempts, recipient: last.recipient, error: last.error, sentAt: last.sent_at, at: last.updated_at } : null,
  }
}

/** The latest finished week's email as it would go out now. Nothing is sent or stored. */
export async function previewDigest(db, { env = process.env, now = new Date() } = {}) {
  const period = latestPeriod(now)
  const figures = await weekFigures(db, { period, now })
  return { week: period.key, ...renderDigest(figures, { env }) }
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

export default { runWeeklyDigest, digestStatus, previewDigest, sendTestDigest, digestRecipient, mayReceive, digestMailer, DigestError }
