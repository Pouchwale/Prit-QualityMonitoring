import fs from 'node:fs'
import path from 'node:path'
import { Router } from 'express'
import { config } from '../config'
import { pool } from '../db/client'
import { HttpError } from '../lib/http'
import { metricsSnapshot } from '../lib/requestLog'
import { mediaQueueStats } from '../services/mediaOptimizer'

/**
 * Server health for administrators (Super Admin and Admins only):
 *   GET /api/system/metrics          live figures: users, requests, uploads, CPU/RAM, DB pool, video queue
 *   GET /api/system/recent-failures  the latest failed or aborted requests and media-job failures from today's log
 */
export const systemRouter = Router()

systemRouter.use((req, _res, next) =>
  req.user?.role === 'SUPER_ADMIN' || req.user?.role === 'ADMIN' ? next() : next(new HttpError(403, 'For the Super Admin and Admins only'))
)

/** A service's own health answer (src/supervisor.ts), or why it did not answer. */
async function serviceHealth(port: number, path = '/health') {
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(2000) })
    return { up: res.ok, ...((await res.json()) as Record<string, unknown>) }
  } catch (err) {
    return { up: false, error: (err as Error).message }
  }
}

systemRouter.get('/metrics', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  const [upload, media, report, videoQueue] = await Promise.all([
    config.services.split ? serviceHealth(config.services.uploadPort) : null,
    config.services.split ? serviceHealth(config.services.mediaPort) : null,
    config.services.split ? serviceHealth(config.services.reportPort, '/api/health') : null,
    mediaQueueStats().catch(() => null)
  ])
  res.json({
    ...metricsSnapshot(),
    database: { poolMax: config.db.poolMax, open: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount },
    videoQueue,
    // Services split: each process's health. Otherwise everything runs in the API.
    services: config.services.split ? { api: { up: true, pid: process.pid }, upload, media, report } : { mode: 'single process' }
  })
})

systemRouter.get('/recent-failures', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  const file = path.join(config.logDir, `app-${new Date().toISOString().slice(0, 10)}.jsonl`)
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').slice(-5000) : []
  const failures = lines
    .map((l) => {
      try {
        return JSON.parse(l) as Record<string, unknown>
      } catch {
        return null
      }
    })
    .filter((e): e is Record<string, unknown> => !!e && (e.level === 'error' || e.level === 'warn'))
    .slice(-100)
    .reverse()
  res.json({ file: path.basename(file), failures })
})
