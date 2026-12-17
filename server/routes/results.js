// /api/results — what the portal did on its own, the staff time that saved,
// and the same for the period before (server/results/figures.js,
// docs/results.md). Administrators only (results.view).
//
//   GET /?from=YYYY-MM-DD&to=YYYY-MM-DD   firm calendar days, both included;
//                                          default: this month so far
//   PUT /settings { minutes?: { <task>: n }, goalHours?: n }
import { Router } from 'express'
import getPool from '../db/pool.js'
import requireAuth from '../middleware/auth.js'
import requireCapability from '../middleware/requireCapability.js'
import {
  TASK_KEYS, MAX_MINUTES, MAX_GOAL_HOURS, loadSettings, saveSettings, periodsFor, periodFigures, firstDay, lastImportAt, dayOf, daysBetween,
} from '../results/figures.js'

const DAY = /^\d{4}-\d{2}-\d{2}$/
const validDay = (s) => DAY.test(s) && !Number.isNaN(new Date(`${s}T00:00:00Z`).getTime()) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s)
// Ten years of days: more than the firm has, small enough to stay quick.
const MAX_DAYS = 3660
// An answer is reused for this long, so opening Home again, or moving between
// Home and Results, costs nothing. Saving the minutes or the goal clears it.
export const CACHE_MS = 60 * 1000
const CACHE_MAX = 20

export function createResultsRouter({ db = null, now = () => new Date(), cacheMs = CACHE_MS } = {}) {
  const router = Router()
  const pool = () => db || getPool()
  const cache = new Map() // 'from|to' -> { at, body }

  router.use(requireAuth, requireCapability('results.view'))

  router.get('/', async (req, res) => {
    const at = now()
    try {
      const today = await dayOf(pool(), at)
      const fromDay = validDay(String(req.query.from || '')) ? req.query.from : `${today.slice(0, 8)}01`
      let toDay = validDay(String(req.query.to || '')) ? req.query.to : today
      if (toDay > today) toDay = today
      if (fromDay > toDay) return res.status(400).json({ error: 'The start date is after the end date', code: 'bad_range' })
      if (daysBetween(fromDay, toDay) > MAX_DAYS) return res.status(400).json({ error: 'Choose a shorter period', code: 'bad_range' })
      const key = `${fromDay}|${toDay}`
      const hit = cache.get(key)
      if (hit && at.getTime() - hit.at < cacheMs) return res.json(hit.body)
      const [settings, periods, since, lastImport] = await Promise.all([
        loadSettings(pool()), periodsFor(pool(), { fromDay, toDay, now: at }), firstDay(pool()), lastImportAt(pool()),
      ])
      const [current, previous] = await Promise.all([
        periodFigures(pool(), periods.current, settings),
        periodFigures(pool(), periods.previous, settings),
      ])
      const body = { today, since, lastImportAt: lastImport, settings, current, previous }
      if (cacheMs > 0) {
        if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value)
        cache.set(key, { at: at.getTime(), body })
      }
      res.json(body)
    } catch (err) {
      req.log?.error({ err }, 'results failed')
      res.status(500).json({ error: 'Could not work out the results' })
    }
  })

  router.put('/settings', async (req, res) => {
    const { minutes, goalHours } = req.body || {}
    if (minutes === undefined && goalHours === undefined) {
      return res.status(400).json({ error: 'Send minutes for a task, the goal, or both', code: 'bad_settings' })
    }
    if (minutes !== undefined) {
      if (!minutes || typeof minutes !== 'object' || Array.isArray(minutes) || !Object.keys(minutes).length) {
        return res.status(400).json({ error: 'Send the minutes for at least one task', code: 'bad_minutes' })
      }
      for (const [task, value] of Object.entries(minutes)) {
        if (!TASK_KEYS.includes(task)) return res.status(400).json({ error: `Unknown task: ${String(task).slice(0, 40)}`, code: 'bad_task' })
        if (!Number.isInteger(value) || value < 0 || value > MAX_MINUTES) {
          return res.status(400).json({ error: `Minutes must be a whole number from 0 to ${MAX_MINUTES}`, code: 'bad_minutes' })
        }
      }
    }
    if (goalHours !== undefined && (!Number.isInteger(goalHours) || goalHours < 1 || goalHours > MAX_GOAL_HOURS)) {
      return res.status(400).json({ error: `The goal must be a whole number of hours from 1 to ${MAX_GOAL_HOURS}`, code: 'bad_goal' })
    }
    try {
      const settings = await saveSettings(pool(), { minutes, goalHours }, req.admin?.id ?? null)
      cache.clear()
      res.json({ settings })
    } catch (err) {
      req.log?.error({ err }, 'results settings failed')
      res.status(500).json({ error: 'Could not save the settings' })
    }
  })

  return router
}

export default createResultsRouter
