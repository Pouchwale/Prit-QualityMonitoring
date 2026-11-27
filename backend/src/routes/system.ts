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

systemRouter.get('/metrics', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json({
    ...metricsSnapshot(),
    database: { poolMax: config.db.poolMax, open: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount },
    videoQueue: await mediaQueueStats().catch(() => null)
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
