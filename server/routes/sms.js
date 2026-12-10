// /api/sms — text conversations in the staff inbox (server/sms/inbox.js).
//
// Reading (and a text's pictures) needs sms.view; sending sms.send; assigning, notes, closing and
// saved names sms.manage. The list staff work from is the one inbox
// (/api/inbox); these are a conversation's own routes.
import { Router } from 'express'
import { param } from 'express-validator'
import getPool from '../db/pool.js'
import requireAuth from '../middleware/auth.js'
import requireCapability from '../middleware/requireCapability.js'
import validate from '../middleware/validate.js'
import { loadRingCentralConfig } from '../integrations/ringcentral/config.js'
import { createRingCentralSms } from '../integrations/ringcentral/sms.js'
import {
  getSmsConversation, sendSmsReply, addNote, assign, setStatus, setSavedName, listAssignees, openForLead, syncStatus,
  smsInboxEnabled, smsSendingEnabled, SmsError,
} from '../sms/inbox.js'
import { loadSmsMedia, SmsMediaError } from '../sms/media.js'

const idParam = param('id').isInt({ min: 1, max: 2147483647 }).withMessage('Invalid id')

export function createSmsRouter({ db = null, env = process.env, sms = undefined, now = () => new Date(), deps = {} } = {}) {
  const router = Router()
  const pool = () => db || getPool()
  const need = requireCapability
  // The RingCentral provider: the one given (tests), or the firm's connection.
  const provider = () => {
    if (sms !== undefined) return sms
    const cfg = loadRingCentralConfig(env)
    return cfg.configured ? createRingCentralSms(pool(), cfg, { env, deps }) : null
  }
  const wrap = (fn) => async (req, res) => {
    try { await fn(req, res) } catch (err) {
      if (err instanceof SmsError || err instanceof SmsMediaError) return res.status(err.status).json({ error: err.message, code: err.code })
      req.log?.error({ err }, 'SMS inbox route error')
      res.status(500).json({ error: 'Internal server error' })
    }
  }

  router.use(requireAuth)

  router.get('/status', need('sms.view'), wrap(async (_req, res) => {
    res.json({ reading: smsInboxEnabled(env), sendingEnabled: smsSendingEnabled(env), ...(await syncStatus(pool(), now())) })
  }))

  router.get('/assignees', need('sms.view'), wrap(async (_req, res) => {
    res.json(await listAssignees(pool()))
  }))

  router.get('/conversations/:id', need('sms.view'), idParam, validate, wrap(async (req, res) => {
    res.json(await getSmsConversation(pool(), Number(req.params.id), { env, sms: provider(), now: now() }))
  }))

  // A picture or file that came with a text, as bytes. Only while the text
  // is in the portal and the number is not hidden. Anything that is not a
  // known picture, sound, video or PDF is served as a download.
  router.get('/media/:id', need('sms.view'), idParam, validate, wrap(async (req, res) => {
    const file = await loadSmsMedia(pool(), Number(req.params.id))
    res.setHeader('Content-Type', file.type)
    res.setHeader('Content-Disposition', `${file.inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.filename)}`)
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cache-Control', 'private, no-store')
    res.end(file.bytes)
  }))

  // { leadId }: the conversation for a website lead's number, made if the
  // lead agreed to be texted and there is none yet.
  router.post('/conversations', need('sms.send'), wrap(async (req, res) => {
    const leadId = Number(req.body?.leadId)
    if (!(Number.isInteger(leadId) && leadId > 0 && leadId <= 2147483647)) throw new SmsError('Choose a lead')
    res.json(await openForLead(pool(), leadId))
  }))

  router.post('/conversations/:id/messages', need('sms.send'), idParam, validate, wrap(async (req, res) => {
    const result = await sendSmsReply(pool(), provider(), {
      conversationId: Number(req.params.id), body: req.body?.body, clientKey: req.body?.clientKey,
      account: req.account, env, now: now(), log: req.log,
    })
    res.status(result.duplicate ? 200 : 201).json(result)
  }))

  router.post('/conversations/:id/notes', need('sms.manage'), idParam, validate, wrap(async (req, res) => {
    res.status(201).json(await addNote(pool(), Number(req.params.id), req.body?.body, { account: req.account }))
  }))

  router.put('/conversations/:id/assignee', need('sms.manage'), idParam, validate, wrap(async (req, res) => {
    const raw = req.body?.accountId
    const assigneeId = raw == null ? null : Number(raw)
    if (assigneeId != null && !(Number.isInteger(assigneeId) && assigneeId > 0)) throw new SmsError('Invalid account')
    await assign(pool(), Number(req.params.id), assigneeId, { account: req.account })
    res.json({ ok: true })
  }))

  router.put('/conversations/:id/status', need('sms.manage'), idParam, validate, wrap(async (req, res) => {
    await setStatus(pool(), Number(req.params.id), req.body?.status, { account: req.account })
    res.json({ ok: true })
  }))

  router.put('/conversations/:id/name', need('sms.manage'), idParam, validate, wrap(async (req, res) => {
    res.json(await setSavedName(pool(), Number(req.params.id), req.body?.name, { account: req.account }))
  }))

  return router
}

export default createSmsRouter
