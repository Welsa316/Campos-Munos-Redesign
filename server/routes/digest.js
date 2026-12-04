// /api/digest — the administrator's view of the weekly digest to Juan
// (server/digest/, docs/weekly-digest.md). Administrators only:
// integrations.view to read, integrations.manage to send a test.
//
//   GET  /          is it on, who it goes to, when the next is due, the last one
//   GET  /preview   the latest finished week's email as it would go out now
//   POST /test      the same email, marked [TEST], to the signed-in
//                   administrator's own address
//
// Switching it ON is not here on purpose: that is WEEKLY_DIGEST_ENABLED on
// the API service, so nothing starts going to Juan because of a click.
// Preview and test work while it is off.
import { Router } from 'express'
import rateLimit from 'express-rate-limit'
import getPool from '../db/pool.js'
import requireAuth from '../middleware/auth.js'
import requireCapability from '../middleware/requireCapability.js'
import { route } from '../middleware/route.js'
import { digestStatus, previewDigest, sendTestDigest, digestMailer, DigestError } from '../digest/worker.js'

/** `mailer`: a mailer for tests; without one, the real one when Resend is set up. */
export function createDigestRouter({ db = null, env = process.env, mailer } = {}) {
  const router = Router()
  const pool = () => db || getPool()
  const wrap = route('Weekly digest route error', { errors: [DigestError] })
  // Built on first use, so a service without Resend still starts.
  let real
  const send = () => (mailer !== undefined ? mailer : (real ??= digestMailer(env)))
  // A test is a real email built from a couple of dozen queries: a few a minute is plenty.
  const testLimiter = rateLimit({ windowMs: 60 * 1000, max: 5, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many tests. Try again in a minute.' } })

  router.use(requireAuth)

  router.get('/', requireCapability('integrations.view'), wrap(async (_req, res) => {
    res.json(await digestStatus(pool(), { env }))
  }))

  router.get('/preview', requireCapability('integrations.view'), wrap(async (_req, res) => {
    const { week, subject, html } = await previewDigest(pool(), { env })
    res.json({ week, subject, html })
  }))

  router.post('/test', requireCapability('integrations.manage'), testLimiter, wrap(async (req, res) => {
    const sent = await sendTestDigest(pool(), { env, mailer: send(), to: req.account.email })
    req.activityDetails = { week: sent.week }
    res.json({ ok: true, to: sent.to })
  }))

  return router
}

export default createDigestRouter
