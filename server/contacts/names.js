// The name the firm saved for a phone number (db/contactNamesSchema.js).
//
// One name per number, whichever screen it was saved from: a WhatsApp chat,
// a text conversation or a call. It is shown before the name of a client on
// file, a lead's name and whatever the person's phone or carrier sends, so
// staff can correct any of those. Everyone at the firm sees it; the person
// never does. The name itself stays out of the activity log, like every
// other name.
import { audit } from '../billing/audit.js'

export const MAX_SAVED_NAME_LENGTH = 80

export class ContactNameError extends Error {
  constructor(message, status = 400, code = 'invalid_name') {
    super(message)
    this.status = status
    this.code = code
  }
}

/** The saved name for the number whose key is keyExpr, as an SQL expression. */
export const savedNameSql = (keyExpr) => `(SELECT cn.name FROM contact_names cn WHERE cn.phone_key = ${keyExpr})`

/** The name as it will be kept: one line, trimmed; '' clears it. */
export function cleanName(raw) {
  if (raw != null && typeof raw !== 'string') throw new ContactNameError('Invalid name')
  // eslint-disable-next-line no-control-regex
  const name = String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  if (name.length > MAX_SAVED_NAME_LENGTH) throw new ContactNameError(`A name can be at most ${MAX_SAVED_NAME_LENGTH} characters`)
  return name
}

/**
 * Save a name for the number (key: cm_phone_key of it), or clear it with an
 * empty one. from: where it was saved ('whatsapp', 'sms', 'calls'), for the
 * activity log. Returns { savedName }.
 */
export async function saveContactName(db, { key, name: rawName, account, from, entityType = null, entityId = null }) {
  const name = cleanName(rawName)
  if (!key) throw new ContactNameError('This contact has no number to save a name for', 400, 'no_number')
  await db.query(
    `INSERT INTO contact_names (phone_key, name, saved_by, updated_at) VALUES ($1, $2, $3, NOW())
     ON CONFLICT (phone_key) DO UPDATE SET name = EXCLUDED.name, saved_by = EXCLUDED.saved_by, updated_at = NOW()`,
    [key, name || null, account.id]
  )
  await audit(db, {
    actorId: account.id, action: `${from}.name_${name ? 'saved' : 'cleared'}`,
    entityType: entityType || 'contact', entityId: entityId ?? null,
  })
  return { savedName: name || null }
}

export default { saveContactName, savedNameSql, cleanName, MAX_SAVED_NAME_LENGTH }
