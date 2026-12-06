import http from 'node:http'
import type { PoolClient } from 'pg'
import { config } from '../../config'
import { pool } from '../../db/client'
import { logEvent } from '../../lib/requestLog'
import {
  MEDIA_JOBS_CHANNEL,
  cleanOldTempFiles,
  kickVideoOptimization,
  mediaQueueStats,
  releaseAbandonedVideos,
  stopVideoWork,
  videoOptimizationEnabled
} from '../../services/mediaOptimizer'
import { warmReportPhotos } from '../../services/crystalReportPdf'
import { onShutdown } from '../shared/lifecycle'

/**
 * Media service process (Phase 3, started by src/supervisor.ts): compresses videos from the queue in
 * the `media` table, away from the API, so a long ffmpeg run never slows a worker's request.
 *
 * Work arrives three ways: a PostgreSQL NOTIFY from the API right after a submission (instant), a
 * look every minute (retries that became due, a lost notice), and at start (work left by a restart).
 * Videos are claimed with FOR UPDATE SKIP LOCKED, so more than one media service could run side by
 * side. GET /health on 127.0.0.1 reports the queue (shown on the API's metrics).
 */

if (config.media.optimize && !videoOptimizationEnabled()) console.warn('Video compression is off: ffmpeg was not found (set FFMPEG_PATH).')

const kick = () => void kickVideoOptimization()

/** Listens for the API's notices; reconnects after a lost database connection. */
let listener: PoolClient | null = null
let closing = false
async function listen() {
  if (closing) return
  try {
    const client = await pool.connect()
    listener = client
    client.on('notification', (msg) => msg.channel === MEDIA_JOBS_CHANNEL && kick())
    client.on('error', (err) => {
      console.error('Media service lost its database notice channel; reconnecting', err.message)
      client.release(true)
      listener = null
      setTimeout(() => void listen(), 5_000)
    })
    await client.query(`LISTEN ${MEDIA_JOBS_CHANNEL}`)
  } catch (err) {
    console.error('Media service could not listen for new videos; trying again in 10 s', (err as Error).message)
    setTimeout(() => void listen(), 10_000)
  }
}

void listen()
// Videos a crashed media service left half done go back to the queue first.
void releaseAbandonedVideos()
  .then((n) => n && console.log(`Media service: took back ${n} video(s) left unfinished by the last run.`))
  .then(() => cleanOldTempFiles())
  .then(kick)
  .catch((err) => console.error('Media clean-up failed', err))
setInterval(kick, 60_000)

/**
 * Report-sized copies of new photos (services/reportPhotoCache.ts), made in the background so PDF
 * reports, the daily email first of all, find them ready. Every 10 minutes, after the videos.
 */
let warming = false
async function warm() {
  if (warming) return
  warming = true
  try {
    const made = await warmReportPhotos()
    if (made) logEvent('info', 'report_photos_prepared', { count: made })
  } catch (err) {
    console.error('Preparing report photos failed', err)
  } finally {
    warming = false
  }
}
setTimeout(() => void warm(), 60_000)
setInterval(() => void warm(), 10 * 60_000)
setInterval(() => void cleanOldTempFiles().catch((err) => console.error('Media clean-up failed', err)), 60 * 60_000)

const health = http.createServer(async (req, res) => {
  if (req.url !== '/health') {
    res.writeHead(404).end()
    return
  }
  const queue = await mediaQueueStats().catch(() => null)
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ service: 'media', ok: true, pid: process.pid, uptimeSeconds: Math.round(process.uptime()), ffmpeg: videoOptimizationEnabled(), queue }))
})
health.listen(config.services.mediaPort, '127.0.0.1', () => console.log(`Media service on http://127.0.0.1:${config.services.mediaPort} (video queue)`))
logEvent('info', 'media_service_started', { pid: process.pid })

onShutdown('media', async () => {
  closing = true
  health.close()
  // The video being compressed goes back to the queue for the next start.
  await stopVideoWork()
  listener?.release()
})
