// The firm's RingCentral extensions (who is a person, which is a queue or an
// IVR menu), read from GET /restapi/v1.0/account/~/extension. The call
// classifier needs it: a leg only counts as an employee when this says the
// extension is a person (callEvidence.js PERSON_TYPES).
//
// Needs the Read Accounts app permission (user permission ReadExtensions);
// "Medium" rate group. Read-only. Refreshed at most once a day by the call
// import; when RingCentral refuses, the last good copy is kept and the error
// recorded, and calls that depend on it stay "not confirmed".
//
// An extension removed in RingCentral is kept, marked removed: history does
// not change when someone leaves the firm.
import { rcGet, RingCentralApiError } from './api.js'
import { PERSON_TYPES } from './callEvidence.js'

export const DIRECTORY_PATH = '/restapi/v1.0/account/~/extension'
export const DIRECTORY_MAX_AGE_MS = 24 * 60 * 60 * 1000
const PER_PAGE = 1000
const MAX_PAGES = 5

const s = (v, n = 120) => (v == null || v === '' ? null : String(v).slice(0, n))

/** Fetch every extension; returns [{ id, number, name, type, status }]. */
export async function fetchDirectory(config, token, deps = {}) {
  const out = []
  for (let page = 1; page <= MAX_PAGES; page++) {
    const body = await rcGet(config, token, DIRECTORY_PATH, { perPage: PER_PAGE, page }, deps)
    const records = Array.isArray(body?.records) ? body.records : []
    for (const r of records) {
      if (r?.id == null) continue
      out.push({ id: s(r.id, 40), number: s(r.extensionNumber, 20), name: s(r.name), type: s(r.type, 40), status: s(r.status, 20) })
    }
    if (!body?.navigation?.nextPage || !records.length) break
  }
  return out
}

// What a call's reading rests on: which extension is which, and what kind.
const READING_SQL = 'SELECT id, extension_number, name, type FROM rc_extensions ORDER BY id'
const signature = (rows) => JSON.stringify(rows.map((r) => [r.id, r.extension_number, r.name, r.type]))

/**
 * Store the directory as RingCentral gives it now. Returns true when what a
 * call's reading rests on changed (an extension's number, name or type, or a
 * new extension): the stored calls must then be read again.
 *
 * An extension RingCentral no longer lists is kept and marked removed, not
 * deleted. The calls it took happened: a person who answered the phone in
 * October still answered it after their account is closed in December. So a
 * removal changes no call's reading, and is not a reason to read them again.
 * An extension that comes back is current again.
 */
export async function saveDirectory(db, entries, now = new Date()) {
  const before = signature((await db.query(READING_SQL)).rows)
  for (const e of entries) {
    await db.query(
      `INSERT INTO rc_extensions (id, extension_number, name, type, status, seen_at) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO UPDATE SET extension_number = EXCLUDED.extension_number, name = EXCLUDED.name, type = EXCLUDED.type,
              status = EXCLUDED.status, seen_at = EXCLUDED.seen_at, removed_at = NULL`,
      [e.id, e.number, e.name, e.type, e.status, now]
    )
  }
  // An empty answer is not "everyone was removed": nothing is marked then.
  if (entries.length) await db.query('UPDATE rc_extensions SET removed_at = $1 WHERE seen_at < $1 AND removed_at IS NULL', [now])
  return before !== signature((await db.query(READING_SQL)).rows)
}

/**
 * The stored directory as the classifier reads it. byId holds every
 * extension the firm has had, removed ones too (removedAt set), because old
 * calls name them. people is who is at the firm now: the lists staff choose
 * from (the Calls filter, linking an account) never offer someone removed.
 */
export async function loadDirectory(db) {
  const [stateRes, extRes] = await Promise.all([
    db.query(`SELECT directory_refreshed_at FROM rc_call_sync_state WHERE key = 'ringcentral'`),
    db.query('SELECT id, extension_number AS number, name, type, status, removed_at AS "removedAt" FROM rc_extensions'),
  ])
  const state = stateRes.rows[0]
  const rows = extRes.rows
  return {
    available: Boolean(state?.directory_refreshed_at) && rows.length > 0,
    refreshedAt: state?.directory_refreshed_at ?? null,
    byId: new Map(rows.map((r) => [r.id, r])),
    people: rows.filter((r) => !r.removedAt && PERSON_TYPES.includes(r.type)),
  }
}

export class RestoreError extends Error {}

/**
 * Put back an extension that was removed in RingCentral before removed
 * extensions were kept (so the portal forgot what it was). RingCentral no
 * longer lists it, so its id is read from the firm's own stored calls: the
 * one id their steps give for that extension number that the directory does
 * not have. `type` is what it was (the person running this knows: 'User' for
 * someone who answered the phone). Stored as removed, at `removedAt`.
 *
 * Returns { id, number, name, type, steps }. Throws RestoreError when the
 * number is in use now, or the stored calls name no such extension or more
 * than one (then nothing is written). The caller reads the calls again
 * (callLog.js classifyStored with all: true).
 */
export async function restoreRemovedExtension(db, { number, type, name = null, removedAt = new Date() } = {}) {
  const num = String(number ?? '').trim()
  if (!/^\d{1,10}$/.test(num)) throw new RestoreError('Give the extension number, in digits')
  if (!ALL_TYPES.test(String(type ?? ''))) throw new RestoreError('Give the extension type as RingCentral names it, for example User or Department')
  const current = (await db.query('SELECT name FROM rc_extensions WHERE extension_number = $1 AND removed_at IS NULL', [num])).rows[0]
  if (current) throw new RestoreError(`Extension ${num} is in RingCentral now (${current.name}). Nothing to restore.`)
  // RingCentral puts the id in the step's `to`, or in the step's own
  // `extension` (the extension on whose behalf) with only the number in `to`.
  const found = (await db.query(
    `SELECT x.id, COUNT(*)::int AS steps,
            (SELECT l->'to'->>'name' FROM rc_calls c, jsonb_array_elements(COALESCE(c.rc_raw->'legs', '[]'::jsonb)) l
              WHERE l->'to'->>'extensionId' = x.id AND l->'to'->>'name' IS NOT NULL GROUP BY 1 ORDER BY COUNT(*) DESC LIMIT 1) AS name
       FROM (SELECT COALESCE(l->'to'->>'extensionId', l->'extension'->>'id') AS id
               FROM rc_calls c, jsonb_array_elements(COALESCE(c.rc_raw->'legs', '[]'::jsonb)) l
              WHERE l->'to'->>'extensionNumber' = $1) x
      WHERE x.id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM rc_extensions e WHERE e.id = x.id)
      GROUP BY x.id ORDER BY 2 DESC`,
    [num]
  )).rows
  if (!found.length) throw new RestoreError(`No stored call names an extension ${num} that the directory does not already have.`)
  if (found.length > 1) throw new RestoreError(`Stored calls give ${found.length} different ids for extension ${num} (${found.map((f) => `${f.id}: ${f.steps} steps`).join('; ')}). Not guessing which.`)
  const ext = { id: found[0].id, number: num, name: s(name) || s(found[0].name) || `Extension ${num}`, type: String(type), steps: found[0].steps }
  await db.query(
    `INSERT INTO rc_extensions (id, extension_number, name, type, status, seen_at, removed_at) VALUES ($1, $2, $3, $4, 'Removed', $5, $5)`,
    [ext.id, ext.number, ext.name, ext.type, removedAt]
  )
  return ext
}
// A RingCentral type name: letters only ('User', 'Department', 'IvrMenu').
const ALL_TYPES = /^[A-Za-z]{2,40}$/

/**
 * Refresh the stored directory when it is older than a day (or `force`).
 * Returns { status: 'fresh' | 'refreshed' | 'error', changed, code }.
 */
export async function refreshDirectory(db, config, { token, now = new Date(), force = false, deps = {} } = {}) {
  const state = (await db.query(`SELECT directory_refreshed_at FROM rc_call_sync_state WHERE key = 'ringcentral'`)).rows[0]
  const last = state?.directory_refreshed_at ? new Date(state.directory_refreshed_at).getTime() : 0
  if (!force && now.getTime() - last < DIRECTORY_MAX_AGE_MS) return { status: 'fresh', changed: false }
  try {
    const entries = await fetchDirectory(config, token, deps)
    const changed = await saveDirectory(db, entries, now)
    await db.query(
      `UPDATE rc_call_sync_state SET directory_refreshed_at = $1, directory_error_code = NULL, directory_error_at = NULL WHERE key = 'ringcentral'`,
      [now]
    )
    return { status: 'refreshed', changed }
  } catch (err) {
    if (!(err instanceof RingCentralApiError)) throw err
    const code = err.status === 403 ? 'missing_permission' : err.status === 429 ? 'rate_limited' : err.code || 'error'
    await db.query(`UPDATE rc_call_sync_state SET directory_error_code = $1, directory_error_at = $2 WHERE key = 'ringcentral'`, [code, now])
    return { status: 'error', changed: false, code }
  }
}
