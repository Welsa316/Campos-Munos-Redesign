// /api/inbox — the one list of website messages, WhatsApp chats and text
// conversations (server/inbox/list.js). Reading it needs at least one of
// crm.view, whatsapp.view, sms.view; a row is only ever from a channel the
// account may read. Opening or working a row goes to that channel's own
// routes (/api/submissions, /api/whatsapp, /api/sms).
import { Router } from 'express'
import getPool from '../db/pool.js'
import requireAuth from '../middleware/auth.js'
import { requireAnyCapability, can } from '../middleware/requireCapability.js'
import { listInbox, inboxWaiting, CHANNELS, CHANNEL_CAPABILITY, VIEWS } from '../inbox/list.js'
import { smsInboxEnabled } from '../sms/inbox.js'

export function createInboxRouter({ db = null, env = process.env, now = () => new Date() } = {}) {
  const router = Router()
  const pool = () => db || getPool()
  const wrap = (fn) => async (req, res) => {
    try { await fn(req, res) } catch (err) {
      req.log?.error({ err }, 'Inbox route error')
      res.status(500).json({ error: 'Internal server error' })
    }
  }
  // Texts are a channel only once the portal reads them (SMS_INBOX_ENABLED):
  // until then there is nothing to list, and an empty channel in the filter
  // would only raise the question of where the texts are.
  const allowed = (req) => CHANNELS.filter((c) => can(req, CHANNEL_CAPABILITY[c]) && (c !== 'sms' || smsInboxEnabled(env)))
  // What was asked for, narrowed to what the account may read.
  const wanted = (req, raw) => {
    const mine = allowed(req)
    return CHANNELS.includes(raw) ? mine.filter((c) => c === raw) : mine
  }

  router.use(requireAuth, requireAnyCapability(...Object.values(CHANNEL_CAPABILITY)))

  // Where the next, older page starts: the `next` a page answered with.
  const cursor = (from) => {
    const before = typeof from?.before === 'string' && from.before ? new Date(from.before) : null
    const beforeKey = typeof from?.key === 'string' && /^(web|wa|sms)-\d{1,18}$/.test(from.key) ? from.key : null
    return before && !Number.isNaN(before.getTime()) && beforeKey ? { before, beforeKey } : {}
  }

  // Filters only one channel has: a WhatsApp label, a website message's status or kind of consultation.
  const narrow = (from) => {
    const label = Number(from?.label)
    return {
      labelId: Number.isInteger(label) && label > 0 && label <= 2147483647 ? label : null,
      leadStatus: typeof from?.status === 'string' && /^[a-z_]{2,20}$/.test(from.status) ? from.status : null,
      consultationType: typeof from?.type === 'string' && from.type.length <= 80 && from.type ? from.type : null,
    }
  }

  // ?channel=web|whatsapp|sms (default: all the account may read)
  // &view=open|unread|mine|closed &before=<ISO time>&key=<row key>: the next, older page.
  router.get('/', wrap(async (req, res) => {
    res.json({
      channels: allowed(req),
      ...(await listInbox(pool(), {
        channels: wanted(req, req.query.channel), view: VIEWS.includes(req.query.view) ? req.query.view : 'open',
        accountId: req.account.id, ...cursor(req.query), ...narrow(req.query), now: now(),
      })),
    })
  }))

  // { q, channel }: search every conversation, open or closed. A POST
  // although it only reads: what someone searches for is a client's name or
  // number, and a request's address is written to logs where its body is not.
  router.post('/search', wrap(async (req, res) => {
    res.json({
      channels: allowed(req),
      ...(await listInbox(pool(), {
        channels: wanted(req, req.body?.channel), q: typeof req.body?.q === 'string' ? req.body.q : '',
        accountId: req.account.id, ...cursor(req.body), ...narrow(req.body), now: now(),
      })),
    })
  }))

  // How many are waiting per channel, for the filter and for Home.
  router.get('/waiting', wrap(async (req, res) => {
    res.json(await inboxWaiting(pool(), { channels: allowed(req), now: now() }))
  }))

  return router
}

export default createInboxRouter
