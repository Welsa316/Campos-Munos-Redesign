#!/usr/bin/env node
// Put back a RingCentral extension that was removed before the portal kept
// removed extensions, and read every stored call again with it.
//
// Why it exists: the portal counts a call as answered only when the
// extension that took it is a person in RingCentral's extension list. Until
// December 2026 an extension removed there was dropped here too, so every
// call that person had answered became "no outcome recorded", and missed
// calls those answers had closed came back into Needs attention. Removed
// extensions are now kept (integrations/ringcentral/extensionDirectory.js);
// this repairs one that was dropped before that.
//
//   node scripts/restore-extension.js --number 102 --type User
//   node scripts/restore-extension.js --number 102 --type User --name "Ciro Perez" --apply yes
//
// Without --apply yes nothing is kept: the change is made inside a
// transaction, measured, and rolled back, so the first run shows what would
// happen. The extension's id is read from the stored calls; RingCentral no
// longer has it. A database that is not on this computer also needs
// --production yes. The change is written to the activity log.
import dotenv from 'dotenv'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'

const __dirname = dirname(fileURLToPath(import.meta.url))
dotenv.config({ path: join(__dirname, '..', '.env') })

const { parseArgs } = await import('./staff.js')
const { restoreRemovedExtension, RestoreError } = await import('../integrations/ringcentral/extensionDirectory.js')
const { classifyStored, callKpis } = await import('../integrations/ringcentral/callLog.js')
const { recordActivity } = await import('../activity/recorder.js')

const LOCAL = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])
const hostOf = (url) => { try { return new URL(url).hostname } catch { return '' } }

// How the last 90 days of incoming calls read, and what is waiting.
async function measure(db, now) {
  const reads = Object.fromEntries((await db.query(
    `SELECT COALESCE(classification, 'not read') AS reading, COUNT(*)::int AS n FROM rc_calls
      WHERE direction = 'inbound' AND is_primary AND NOT is_internal AND started_at > $1::timestamptz - INTERVAL '90 days' GROUP BY 1`, [now]
  )).rows.map((r) => [r.reading, r.n]))
  const k = await callKpis(db, { now })
  return { reads, needsAttention: k.needsAttention, review: k.review }
}

/**
 * Restore the extension and read every call again, on one connection in one
 * transaction. apply false: rolled back after measuring. Returns
 * { extension, calls, before, after, applied }.
 */
export async function restoreAndReread(client, { number, type, name = null, apply = false, now = new Date(), actor = 'command line' } = {}) {
  await client.query('BEGIN')
  try {
    const before = await measure(client, now)
    const extension = await restoreRemovedExtension(client, { number, type, name, removedAt: now })
    const { calls } = await classifyStored(client, { all: true })
    const after = await measure(client, now)
    if (apply) {
      await recordActivity(client, {
        actorEmail: actor, action: 'calls.extension_restored', label: 'Restored a removed RingCentral extension, so the calls it took keep their reading',
        entityType: 'extension', entityId: extension.id, source: 'cli',
        details: { number: extension.number, type: extension.type, callsRead: calls, needsAttention: [before.needsAttention, after.needsAttention], review: [before.review, after.review] },
      })
    }
    await client.query(apply ? 'COMMIT' : 'ROLLBACK')
    return { extension, calls, before, after, applied: apply }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  }
}

async function main() {
  const { opts } = parseArgs(['restore', ...process.argv.slice(2)])
  const host = hostOf(process.env.DATABASE_URL)
  const local = LOCAL.has(host)
  console.log(`Database: ${local ? 'this computer' : 'NOT this computer (production, unless you know otherwise)'}`)
  if (!local && opts.production !== 'yes') throw new RestoreError('That database is not on this computer. Add --production yes to go on.')
  const apply = opts.apply === 'yes'
  const { default: getPool } = await import('../db/pool.js')
  const client = await getPool().connect()
  try {
    const osUser = process.env.USER || process.env.USERNAME
    const r = await restoreAndReread(client, { number: opts.number, type: opts.type, name: opts.name ?? null, apply, actor: osUser ? `${osUser} (command line)` : 'command line' })
    const line = (label, m) => console.log(`  ${label}: ${Object.entries(m.reads).sort().map(([k, v]) => `${k} ${v}`).join(', ')} | needs attention ${m.needsAttention}, to check ${m.review}`)
    console.log(`Extension ${r.extension.number} (${r.extension.name}), id ${r.extension.id}, as ${r.extension.type}; named in ${r.extension.steps} stored call steps.`)
    console.log(`${r.calls} calls read again. Incoming calls, last 90 days:`)
    line('before', r.before)
    line('after ', r.after)
    console.log(r.applied ? 'Applied.' : 'Nothing was kept (a trial run). Add --apply yes to keep it.')
  } finally {
    client.release()
    await getPool().end().catch(() => {})
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(err instanceof RestoreError ? err.message : err)
    process.exitCode = 1
  })
}
