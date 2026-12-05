// /api/whatsapp — the shared WhatsApp inbox (server/whatsapp/inbox.js).
//
// Reading needs whatsapp.view (files included); replying, attaching a file
// and forwarding whatsapp.send; assigning, notes, closing, labels and saved
// names whatsapp.manage; deleting messages and chats, and hiding or
// showing numbers, whatsapp.delete. Which numbers stay out of the portal,
// and why, is in whatsapp/hiddenSql.js. Payment status beside a conversation is included
// only for accounts with billing.status. The webhook that receives messages
// is a separate router (routes/whatsapp.js) at /webhooks/whatsapp.
import { Router, raw } from 'express'
import { param } from 'express-validator'
import getPool from '../db/pool.js'
import requireAuth from '../middleware/auth.js'
import requireCapability, { can } from '../middleware/requireCapability.js'
import validate from '../middleware/validate.js'
import { createWhatsAppProvider, whatsappSendingEnabled, whatsappProviderMode } from '../billing/providers/whatsapp/index.js'
import {
  listConversations, getConversation, sendReply, forwardMessage, addNote, assign, setStatus, listAssignees, InboxError,
  deleteMessage, deleteConversation, listHiddenNumbers, hideNumber, unhideNumber,
} from '../whatsapp/inbox.js'
import { loadMedia, saveUpload, MediaError, MAX_MEDIA_BYTES } from '../whatsapp/media.js'
import { listLabels, createLabel, updateLabel, deleteLabel, setConversationLabels, setSavedName } from '../whatsapp/labels.js'

const idParam = param('id').isInt({ min: 1, max: 2147483647 }).withMessage('Invalid id')

export function createWhatsappInboxRouter({ db = null, env = process.env, whatsappProvider = null, now = () => new Date() } = {}) {
  const router = Router()
  const pool = () => db || getPool()
  const need = requireCapability

  // One sender per process. Created on first use so a misconfigured
  // provider only affects sending, never reading.
  let provider = whatsappProvider
  const getProvider = () => {
    if (provider) return provider
    try {
      provider = createWhatsAppProvider(env)
    } catch (err) {
      throw new InboxError(`WhatsApp is misconfigured: ${err.message}`, 503, 'whatsapp_config')
    }
    return provider
  }

  const wrap = (fn) => async (req, res) => {
    try {
      await fn(req, res)
    } catch (err) {
      if (err instanceof InboxError || err instanceof MediaError) return res.status(err.status).json({ error: err.message, code: err.code, ...err.details })
      req.log?.error({ err }, 'WhatsApp inbox route error')
      res.status(500).json({ error: 'Internal server error' })
    }
  }

  router.use(requireAuth)

  router.get('/status', need('whatsapp.view'), wrap(async (_req, res) => {
    let mode = null
    try { mode = whatsappProviderMode(env) } catch { /* reported as null */ }
    res.json({ mode, sendingEnabled: whatsappSendingEnabled(env) })
  }))

  router.get('/assignees', need('whatsapp.view'), wrap(async (_req, res) => {
    res.json(await listAssignees(pool()))
  }))

  const labelParam = (raw) => {
    const label = Number(raw)
    return Number.isInteger(label) && label > 0 && label <= 2147483647 ? label : null
  }

  // ?label keeps the chats that carry that label.
  router.get('/conversations', need('whatsapp.view'), wrap(async (req, res) => {
    res.json(await listConversations(pool(), {
      view: String(req.query.view || 'open'), accountId: req.account.id, now: now(), labelId: labelParam(req.query.label),
    }))
  }))

  // { q, label }: search every chat, open or closed. A POST although it only
  // reads: what someone searches for is a client's name or number, and a
  // request's address is written to logs where its body is not.
  router.post('/conversations/search', need('whatsapp.view'), wrap(async (req, res) => {
    res.json(await listConversations(pool(), {
      accountId: req.account.id, now: now(), labelId: labelParam(req.body?.label),
      q: typeof req.body?.q === 'string' ? req.body.q : '',
    }))
  }))

  router.get('/conversations/:id', need('whatsapp.view'), idParam, validate, wrap(async (req, res) => {
    res.json(await getConversation(pool(), Number(req.params.id), { canSeeBilling: can(req, 'billing.status'), env, now: now() }))
  }))

  router.post('/conversations/:id/messages', need('whatsapp.send'), idParam, validate, wrap(async (req, res) => {
    // mediaId: a file attached first with POST /uploads; body is its caption.
    const result = await sendReply(pool(), getProvider(), {
      conversationId: Number(req.params.id), body: req.body?.body, clientKey: req.body?.clientKey,
      mediaId: req.body?.mediaId == null ? null : Number(req.body.mediaId),
      account: req.account, env, now: now(), log: req.log,
    })
    res.status(result.duplicate ? 200 : 201).json(result)
  }))

  // A photo, voice note or document, as bytes. Only while the message it
  // came with is still in the portal.
  router.get('/media/:id', need('whatsapp.view'), idParam, validate, wrap(async (req, res) => {
    const file = await loadMedia(pool(), Number(req.params.id))
    res.setHeader('Content-Type', file.type)
    res.setHeader('Content-Disposition', `${file.inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.filename)}`)
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.end(file.bytes)
  }))

  // Attach a file to send: the body is the file itself, its name is in
  // X-File-Name (URI-encoded). It is sent with POST …/messages { mediaId }.
  const fileBody = raw({ type: () => true, limit: MAX_MEDIA_BYTES })
  const readFile = (req, res, next) => fileBody(req, res, (err) => {
    if (!err) return next()
    if (err.type === 'entity.too.large') return res.status(413).json({ error: `A file can be at most ${MAX_MEDIA_BYTES / 1024 / 1024} MB`, code: 'too_large' })
    res.status(400).json({ error: 'The file did not arrive whole. Try again.', code: 'bad_upload' })
  })
  router.post('/uploads', need('whatsapp.send'), readFile, wrap(async (req, res) => {
    let filename = ''
    try { filename = decodeURIComponent(String(req.get('x-file-name') ?? '')) } catch { /* a name that is not valid: sent without one */ }
    res.status(201).json(await saveUpload(pool(), { bytes: Buffer.isBuffer(req.body) ? req.body : null, filename, account: req.account }))
  }))

  // Take back a file attached and not sent (the wrong one was chosen).
  router.delete('/uploads/:id', need('whatsapp.send'), idParam, validate, wrap(async (req, res) => {
    await pool().query('DELETE FROM wa_media WHERE id = $1 AND uploaded_by = $2 AND event_id IS NULL AND outbound_id IS NULL', [Number(req.params.id), req.account.id])
    res.json({ ok: true })
  }))

  // { messageKey, toConversationId, clientKey }: send a message from this
  // chat on to another one.
  router.post('/conversations/:id/forward', need('whatsapp.send'), idParam, validate, wrap(async (req, res) => {
    const to = Number(req.body?.toConversationId)
    if (!(Number.isInteger(to) && to > 0 && to <= 2147483647)) throw new InboxError('Choose a chat to forward to')
    const result = await forwardMessage(pool(), getProvider(), {
      conversationId: Number(req.params.id), messageKey: req.body?.messageKey, toConversationId: to, clientKey: req.body?.clientKey,
      account: req.account, env, now: now(), log: req.log,
    })
    res.status(result.duplicate ? 200 : 201).json(result)
  }))

  // { name }: the name to show for this number; empty clears it.
  router.put('/conversations/:id/name', need('whatsapp.manage'), idParam, validate, wrap(async (req, res) => {
    res.json(await setSavedName(pool(), Number(req.params.id), req.body?.name, { account: req.account }))
  }))

  // { labelIds }: exactly the labels this chat carries.
  router.put('/conversations/:id/labels', need('whatsapp.manage'), idParam, validate, wrap(async (req, res) => {
    await setConversationLabels(pool(), Number(req.params.id), req.body?.labelIds, { account: req.account })
    res.json({ ok: true })
  }))

  router.get('/labels', need('whatsapp.view'), wrap(async (_req, res) => {
    res.json(await listLabels(pool()))
  }))

  router.post('/labels', need('whatsapp.manage'), wrap(async (req, res) => {
    res.status(201).json(await createLabel(pool(), { name: req.body?.name, color: req.body?.color }, { account: req.account }))
  }))

  router.put('/labels/:id', need('whatsapp.manage'), idParam, validate, wrap(async (req, res) => {
    res.json(await updateLabel(pool(), Number(req.params.id), { name: req.body?.name, color: req.body?.color }, { account: req.account }))
  }))

  // Deleting a label takes it off every chat.
  router.delete('/labels/:id', need('whatsapp.manage'), idParam, validate, wrap(async (req, res) => {
    await deleteLabel(pool(), Number(req.params.id), { account: req.account })
    res.json({ ok: true })
  }))

  router.post('/conversations/:id/notes', need('whatsapp.manage'), idParam, validate, wrap(async (req, res) => {
    res.status(201).json(await addNote(pool(), Number(req.params.id), req.body?.body, { account: req.account }))
  }))

  router.put('/conversations/:id/assignee', need('whatsapp.manage'), idParam, validate, wrap(async (req, res) => {
    const raw = req.body?.accountId
    const assigneeId = raw == null ? null : Number(raw)
    if (assigneeId != null && !(Number.isInteger(assigneeId) && assigneeId > 0)) throw new InboxError('Invalid account')
    await assign(pool(), Number(req.params.id), assigneeId, { account: req.account })
    res.json({ ok: true })
  }))

  router.put('/conversations/:id/status', need('whatsapp.manage'), idParam, validate, wrap(async (req, res) => {
    await setStatus(pool(), Number(req.params.id), req.body?.status, { account: req.account })
    res.json({ ok: true })
  }))

  router.delete('/conversations/:id/messages/:key', need('whatsapp.delete'), idParam, validate, wrap(async (req, res) => {
    await deleteMessage(pool(), Number(req.params.id), req.params.key, { account: req.account })
    res.json({ ok: true })
  }))

  // ?hide=true also keeps the number out of the portal from now on.
  router.delete('/conversations/:id', need('whatsapp.delete'), idParam, validate, wrap(async (req, res) => {
    await deleteConversation(pool(), Number(req.params.id), { account: req.account, hide: req.query.hide === 'true' })
    res.json({ ok: true })
  }))

  router.get('/hidden-numbers', need('whatsapp.delete'), wrap(async (_req, res) => {
    res.json(await listHiddenNumbers(pool()))
  }))

  // { phone, deleteChat }: hide a typed number. A number that already has a
  // chat is refused (409 has_chat, naming the chat) until deleteChat is true.
  router.post('/hidden-numbers', need('whatsapp.delete'), wrap(async (req, res) => {
    res.status(201).json(await hideNumber(pool(), req.body?.phone, { account: req.account, deleteChat: req.body?.deleteChat === true }))
  }))

  router.delete('/hidden-numbers/:phone', need('whatsapp.delete'), wrap(async (req, res) => {
    await unhideNumber(pool(), req.params.phone, { account: req.account })
    res.json({ ok: true })
  }))

  return router
}

export default createWhatsappInboxRouter
