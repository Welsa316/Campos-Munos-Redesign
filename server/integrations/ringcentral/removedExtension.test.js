// Someone is removed from RingCentral. The calls they answered still
// happened: they stay answered, and the missed calls those answers closed
// stay closed. And an extension dropped before removed ones were kept can be
// put back from the firm's own stored calls (scripts/restore-extension.js).
//
// This is what went wrong on 2026-12-07: a user was removed, the portal
// forgot the extension, 328 calls stopped counting as answered, and callers
// who had got through weeks earlier came back into Needs attention.
//
// Real Postgres, the real classifier; synthetic people and 555-01xx numbers.
// Own database: <TEST_DATABASE_URL's name>_rcremoved (created if missing;
// must contain "test"; schema dropped and rebuilt).
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { execFileSync } from 'child_process'
import pg from 'pg'

const __dirname = dirname(fileURLToPath(import.meta.url))
const BASE_URL = process.env.TEST_DATABASE_URL || ''
const baseName = (() => { try { return new URL(BASE_URL).pathname.slice(1) } catch { return '' } })()
const SKIP = !BASE_URL ? 'set TEST_DATABASE_URL to run' : (!/test/i.test(baseName) ? 'TEST_DATABASE_URL must name a *test* database' : false)
const DB_NAME = `${baseName}_rcremoved`
const URL_ = (() => { try { const u = new URL(BASE_URL); u.pathname = `/${DB_NAME}`; return u.toString() } catch { return '' } })()

let db, dir, log, team
const NOW = new Date()
const ago = (hours) => new Date(NOW.getTime() - hours * 3600 * 1000)

const YOLETTY = { id: '9101', number: '101', name: 'Yoletty', type: 'User', status: 'Enabled' }
const CIRO = { id: '9102', number: '102', name: 'Ciro', type: 'User', status: 'Enabled' }
const MENU = { id: '9001', number: '1', name: 'Main menu', type: 'IvrMenu', status: 'Enabled' }
const CALLER = '5045550142'

// A call as the import stores it; rc_raw is RingCentral's own record.
async function store(id, at, result, legs, { number = CALLER } = {}) {
  const raw = {
    id, sessionId: `s-${id}`, telephonySessionId: `ts-${id}`, startTime: at.toISOString(), type: 'Voice', direction: 'Inbound', result,
    from: { phoneNumber: `+1${number}` }, to: { phoneNumber: '+15049106508' }, legs,
  }
  await db.query(
    `INSERT INTO rc_calls (rc_record_id, telephony_session_id, session_id, direction, started_at, result_raw, outcome, counterpart_number, counterpart_key, scope, rc_raw)
     VALUES ($1, $2, $3, 'inbound', $4, $5, $6, $7, $8, 'account', $9)`,
    [id, raw.telephonySessionId, raw.sessionId, at, result, result === 'Accepted' ? 'answered' : 'missed', `+1${number}`, number, JSON.stringify(raw)]
  )
}
const reading = async (id) => (await db.query('SELECT classification FROM rc_calls WHERE rc_record_id = $1', [id])).rows[0].classification
const reread = () => log.classifyStored(db, { all: true })
// Callers waiting for a call back, as the top of the Calls page counts them.
const waiting = async () => (await log.callKpis(db, { now: NOW })).needsAttention

before(async () => {
  if (SKIP) return
  process.env.NODE_ENV = 'test'
  const admin = new pg.Client({ connectionString: BASE_URL })
  await admin.connect()
  if (!(await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [DB_NAME])).rowCount) await admin.query(`CREATE DATABASE "${DB_NAME}"`)
  await admin.end()
  const c = new pg.Client({ connectionString: URL_ })
  await c.connect()
  await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;')
  await c.end()
  process.env.DATABASE_URL = URL_
  execFileSync(process.execPath, [join(__dirname, '..', '..', 'db', 'migrate.js')], { env: { ...process.env, DATABASE_URL: URL_, LOG_LEVEL: 'silent' }, stdio: 'pipe' })
  db = new pg.Pool({ connectionString: URL_ })
  dir = await import('./extensionDirectory.js')
  log = await import('./callLog.js')
  team = await import('../../auth/team.js')

  await db.query(`INSERT INTO rc_call_sync_state (key, directory_refreshed_at) VALUES ('ringcentral', $1)`, [ago(48)])
  await dir.saveDirectory(db, [YOLETTY, CIRO, MENU], ago(48))
  // The caller is missed, then gets through to Ciro two minutes later. The
  // answered step is as RingCentral usually writes it: the id in the step's
  // own `extension`, only the number in `to`.
  await store('miss', ago(30), 'Missed', [{ legType: 'Accept', result: 'Missed', reason: 'No Answer', to: { name: 'Yoletty', extensionNumber: '101', extensionId: '9101' } }])
  await store('through', ago(29.9), 'Accepted', [{ legType: 'Accept', result: 'Accepted', reason: 'Accepted', to: { extensionNumber: '102' }, extension: { id: 9102 } }])
  // Another caller he answered, with his name and id on the step.
  await store('named', ago(20), 'Accepted', [{ legType: 'Accept', result: 'Accepted', reason: 'Accepted', to: { name: 'Ciro', extensionNumber: '102', extensionId: '9102' } }], { number: '5045550143' })
  await reread()
})

after(async () => {
  if (SKIP) return
  await db?.end()
  const { default: getPool } = await import('../../db/pool.js')
  await getPool().end().catch(() => {})
})

test('removing someone from RingCentral does not change the calls they answered, or reopen what those calls closed', { skip: SKIP }, async () => {
  assert.deepEqual([await reading('miss'), await reading('through'), await reading('named')], ['not_answered', 'answered', 'answered'])
  assert.equal(await waiting(), 0, 'the caller got through: nobody is waiting')

  // RingCentral no longer lists Ciro.
  const changed = await dir.saveDirectory(db, [YOLETTY, MENU], ago(24))
  assert.equal(changed, false, 'no call reads differently, so there is nothing to read again')
  // Even when something else later makes the portal read every call again.
  await reread()
  assert.deepEqual([await reading('through'), await reading('named')], ['answered', 'answered'])
  assert.equal(await waiting(), 0, 'the missed call is still closed by the call he answered')

  // He is kept for his old calls, marked removed, and not offered anywhere staff choose a person.
  const d = await dir.loadDirectory(db)
  assert.ok(d.byId.get('9102').removedAt)
  assert.deepEqual(d.people.map((p) => p.name), ['Yoletty'])
  assert.deepEqual((await log.listPeople(db)).map((p) => p.name), ['Yoletty'], 'the Calls page’s person filter')
  const account = (await db.query(`INSERT INTO admin_users (email, password_hash, role) VALUES ('new@example.test', 'x', 'front_desk') RETURNING *`)).rows[0]
  await assert.rejects(team.setExtension(db, account, '9102', { id: account.id }), team.TeamError, 'an account cannot be linked to someone who is gone')

  // An answer with nobody in it (a fault at RingCentral) removes nobody.
  await dir.saveDirectory(db, [], ago(23))
  assert.equal((await dir.loadDirectory(db)).people.length, 1)

  // A change that does alter how calls read still says so.
  assert.equal(await dir.saveDirectory(db, [YOLETTY, { ...MENU, type: 'Department' }], ago(22)), true)
  assert.equal(await dir.saveDirectory(db, [YOLETTY, MENU], ago(21)), true)

  // He comes back: current again, with nothing to re-read.
  assert.equal(await dir.saveDirectory(db, [YOLETTY, CIRO, MENU], ago(20)), false)
  const back = await dir.loadDirectory(db)
  assert.equal(back.byId.get('9102').removedAt, null)
  assert.deepEqual(back.people.map((p) => p.name).sort(), ['Ciro', 'Yoletty'])
})

test('an extension dropped before removed ones were kept is put back from the stored calls', { skip: SKIP }, async () => {
  const { restoreAndReread } = await import('../../scripts/restore-extension.js')
  // As it was on 2026-12-07: the row is gone, and the calls were read again without it.
  await db.query(`DELETE FROM rc_extensions WHERE id = '9102'`)
  await reread()
  assert.deepEqual([await reading('through'), await reading('named')], ['unknown', 'unknown'], 'nobody can confirm a person answered')
  assert.equal(await waiting(), 1, 'and the caller who got through is back in Needs attention')

  const client = await db.connect()
  try {
    // A trial run measures the change and keeps none of it.
    const trial = await restoreAndReread(client, { number: '102', type: 'User', now: NOW })
    assert.deepEqual({ applied: trial.applied, id: trial.extension.id, name: trial.extension.name }, { applied: false, id: '9102', name: 'Ciro' })
    assert.deepEqual([trial.before.needsAttention, trial.after.needsAttention], [1, 0])
    assert.deepEqual([trial.before.reads.unknown, trial.after.reads.answered], [2, 2])
    assert.equal((await db.query(`SELECT 1 FROM rc_extensions WHERE id = '9102'`)).rowCount, 0)
    assert.equal(await reading('through'), 'unknown')
    assert.equal(await waiting(), 1)

    // Applied: the calls read as they did, and the caller is no longer waiting.
    const done = await restoreAndReread(client, { number: '102', type: 'User', apply: true, now: NOW, actor: 'tester (command line)' })
    assert.equal(done.applied, true)
    assert.deepEqual([await reading('miss'), await reading('through'), await reading('named')], ['not_answered', 'answered', 'answered'])
    assert.equal(await waiting(), 0)
    const row = (await db.query(`SELECT extension_number, name, type, removed_at FROM rc_extensions WHERE id = '9102'`)).rows[0]
    assert.deepEqual({ number: row.extension_number, name: row.name, type: row.type, removed: row.removed_at !== null }, { number: '102', name: 'Ciro', type: 'User', removed: true })
    assert.deepEqual((await log.listPeople(db)).map((p) => p.name), ['Yoletty'], 'restored as someone who has left')
    const logged = (await db.query(`SELECT actor_email, source, entity_id FROM staff_activity WHERE action = 'calls.extension_restored'`)).rows
    assert.deepEqual(logged, [{ actor_email: 'tester (command line)', source: 'cli', entity_id: '9102' }], 'once: the trial run logged nothing')
    // The next daily read of RingCentral's list leaves him, and the calls, alone.
    assert.equal(await dir.saveDirectory(db, [YOLETTY, MENU], NOW), false)
    await reread()
    assert.equal(await reading('through'), 'answered')

    // Refused, with nothing written: already back; a number in use now; a
    // number no stored call knows; a number two unknown extensions have had.
    const { RestoreError } = dir
    await assert.rejects(restoreAndReread(client, { number: '102', type: 'User', apply: true }), RestoreError)
    await assert.rejects(restoreAndReread(client, { number: '101', type: 'User', apply: true }), /in RingCentral now/)
    await assert.rejects(restoreAndReread(client, { number: '777', type: 'User', apply: true }), /No stored call/)
    await assert.rejects(restoreAndReread(client, { number: '102', type: 'a person; DROP TABLE x', apply: true }), /extension type/)
    await store('two-a', ago(10), 'Accepted', [{ legType: 'Accept', result: 'Accepted', reason: 'Accepted', to: { extensionNumber: '103', extensionId: '9301' } }], { number: '5045550144' })
    await store('two-b', ago(9), 'Accepted', [{ legType: 'Accept', result: 'Accepted', reason: 'Accepted', to: { extensionNumber: '103', extensionId: '9302' } }], { number: '5045550145' })
    await assert.rejects(restoreAndReread(client, { number: '103', type: 'User', apply: true }), /2 different ids/)
    assert.equal((await db.query(`SELECT 1 FROM rc_extensions WHERE extension_number = '103'`)).rowCount, 0)
    assert.equal((await db.query(`SELECT 1 FROM staff_activity WHERE action = 'calls.extension_restored'`)).rowCount, 1)
  } finally {
    client.release()
  }
})
