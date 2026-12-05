// Labels on WhatsApp chats, and the name staff save for a number.
//
// Both are the firm's own notes about a chat: nothing here is sent to
// WhatsApp or seen by the client. The labels on the phone app are a
// separate list that Meta does not share, so these start empty.
import { audit } from '../billing/audit.js'
import { hiddenSql } from './hiddenSql.js'
import { ENTRY_COLORS } from '../colors/palette.js'
import { InboxError } from './inbox.js'

/** A label takes one of the portal's entry colours (colors/palette.js), which every theme already draws. */
export const LABEL_COLORS = ENTRY_COLORS
export const MAX_LABEL_LENGTH = 30
export const MAX_LABELS = 40
export const MAX_SAVED_NAME_LENGTH = 80

const oneLine = (raw) => (typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '')

function labelFields({ name, color }) {
  const text = oneLine(name)
  if (!text) throw new InboxError('Give the label a name')
  if (text.length > MAX_LABEL_LENGTH) throw new InboxError(`A label can be at most ${MAX_LABEL_LENGTH} characters`)
  if (!LABEL_COLORS.includes(color)) throw new InboxError('Choose one of the label colours')
  return { name: text, color }
}

const labelJson = (r) => ({ id: r.id, name: r.name, color: r.color, chats: r.chats == null ? undefined : Number(r.chats) })

/** Every label, with how many chats in the portal carry it. */
export async function listLabels(db) {
  const { rows } = await db.query(
    `SELECT l.id, l.name, l.color,
            (SELECT COUNT(*) FROM wa_conversation_labels cl JOIN wa_conversations c ON c.id = cl.conversation_id
              WHERE cl.label_id = l.id AND NOT ${hiddenSql('c.wa_id')}) AS chats
       FROM wa_labels l ORDER BY lower(l.name)`
  )
  return rows.map(labelJson)
}

const isDuplicate = (err) => err?.code === '23505'

export async function createLabel(db, fields, { account }) {
  const { name, color } = labelFields(fields)
  if (Number((await db.query('SELECT COUNT(*) AS n FROM wa_labels')).rows[0].n) >= MAX_LABELS) {
    throw new InboxError(`There can be at most ${MAX_LABELS} labels. Delete one that is not used.`, 409, 'too_many_labels')
  }
  try {
    const row = (await db.query('INSERT INTO wa_labels (name, color, created_by) VALUES ($1, $2, $3) RETURNING id, name, color', [name, color, account.id])).rows[0]
    await audit(db, { actorId: account.id, action: 'whatsapp.label_created', entityType: 'whatsapp_label', entityId: row.id })
    return labelJson(row)
  } catch (err) {
    if (isDuplicate(err)) throw new InboxError('There is already a label with that name', 409, 'label_exists')
    throw err
  }
}

export async function updateLabel(db, id, fields, { account }) {
  const { name, color } = labelFields(fields)
  try {
    const row = (await db.query('UPDATE wa_labels SET name = $2, color = $3 WHERE id = $1 RETURNING id, name, color', [id, name, color])).rows[0]
    if (!row) throw new InboxError('Label not found', 404, 'not_found')
    await audit(db, { actorId: account.id, action: 'whatsapp.label_changed', entityType: 'whatsapp_label', entityId: id })
    return labelJson(row)
  } catch (err) {
    if (isDuplicate(err)) throw new InboxError('There is already a label with that name', 409, 'label_exists')
    throw err
  }
}

/** Delete a label: it comes off every chat that carried it. */
export async function deleteLabel(db, id, { account }) {
  const { rowCount } = await db.query('DELETE FROM wa_labels WHERE id = $1', [id])
  if (!rowCount) throw new InboxError('Label not found', 404, 'not_found')
  await audit(db, { actorId: account.id, action: 'whatsapp.label_deleted', entityType: 'whatsapp_label', entityId: id })
}

async function visibleConversation(db, id) {
  const c = (await db.query(`SELECT c.id, ${hiddenSql('c.wa_id')} AS hidden FROM wa_conversations c WHERE c.id = $1`, [id])).rows[0]
  if (!c || c.hidden) throw new InboxError('Conversation not found', 404, 'not_found')
  return c
}

/** Set exactly these labels on a chat. */
export async function setConversationLabels(db, conversationId, labelIds, { account }) {
  if (!Array.isArray(labelIds) || labelIds.length > MAX_LABELS || !labelIds.every((n) => Number.isInteger(n) && n > 0)) {
    throw new InboxError('Invalid labels')
  }
  await visibleConversation(db, conversationId)
  const ids = [...new Set(labelIds)]
  const known = (await db.query('SELECT id FROM wa_labels WHERE id = ANY($1)', [ids])).rows.map((r) => r.id)
  if (known.length !== ids.length) throw new InboxError('One of those labels no longer exists. Refresh and try again.', 409, 'label_gone')
  // One statement: remove what is no longer wanted, add what is new.
  await db.query(
    `WITH gone AS (
       DELETE FROM wa_conversation_labels WHERE conversation_id = $1 AND NOT (label_id = ANY($2))
     )
     INSERT INTO wa_conversation_labels (conversation_id, label_id, added_by)
     SELECT $1, x, $3 FROM unnest($2::int[]) AS x
     ON CONFLICT (conversation_id, label_id) DO NOTHING`,
    [conversationId, ids, account.id]
  )
  await audit(db, { actorId: account.id, action: 'whatsapp.labels_set', entityType: 'conversation', entityId: conversationId, details: { labelIds: ids } })
}

/** Save a name for the number, or clear it with an empty one. */
export async function setSavedName(db, conversationId, rawName, { account }) {
  if (rawName != null && typeof rawName !== 'string') throw new InboxError('Invalid name')
  const name = oneLine(rawName)
  if (name.length > MAX_SAVED_NAME_LENGTH) throw new InboxError(`A name can be at most ${MAX_SAVED_NAME_LENGTH} characters`)
  await visibleConversation(db, conversationId)
  await db.query(
    `UPDATE wa_conversations SET saved_name = $2, saved_name_by = $3, saved_name_at = NOW(), updated_at = NOW() WHERE id = $1`,
    [conversationId, name || null, account.id]
  )
  // The name itself stays out of the log, like every other name.
  await audit(db, { actorId: account.id, action: name ? 'whatsapp.name_saved' : 'whatsapp.name_cleared', entityType: 'conversation', entityId: conversationId })
  return { savedName: name || null }
}

export default { listLabels, createLabel, updateLabel, deleteLabel, setConversationLabels, setSavedName, LABEL_COLORS }
