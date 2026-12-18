import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import type { RequestHandler } from 'express'
import { config } from '../config'

/**
 * Structured logs and live metrics.
 *
 * Logs: one JSON line per event in logs/app-YYYY-MM-DD.jsonl (plant date), kept config.logKeepDays
 * days. Every request gets a request id (X-Request-Id header, also in the log). Always logged:
 * uploads and submissions, errors (4xx/5xx), aborted requests and slow ones (config.slowRequestMs);
 * plus events from jobs (logEvent), e.g. video compression attempts with their media id.
 *
 * Metrics (metricsSnapshot, GET /api/system/metrics): requests in flight, active users, upload
 * counts / success rate / time and throughput, API response time percentiles, process and PC CPU
 * and memory, event-loop delay. The database pool and media queue are added by the route.
 */

// ---------------------------------------------------------------------------- log file

let stream: fs.WriteStream | null = null
let streamDay = ''

const dayKey = () => new Date().toISOString().slice(0, 10)

function out() {
  const day = dayKey()
  if (stream && day === streamDay) return stream
  stream?.end()
  fs.mkdirSync(config.logDir, { recursive: true })
  // One file per service and day (app- for the API, upload-, media-): processes never share a file.
  const prefix = config.services.name === 'api' ? 'app' : config.services.name
  stream = fs.createWriteStream(path.join(config.logDir, `${prefix}-${day}.jsonl`), { flags: 'a' })
  stream.on('error', () => undefined)
  streamDay = day
  void pruneLogs()
  return stream
}

/** Writes one structured log line (never throws). */
export function logEvent(level: 'info' | 'warn' | 'error', event: string, data: Record<string, unknown> = {}) {
  try {
    out().write(JSON.stringify({ t: new Date().toISOString(), level, event, ...data }) + '\n')
  } catch {
    // Logging must never break a request.
  }
}

/** Removes log files older than config.logKeepDays. */
async function pruneLogs() {
  const names = await fsp.readdir(config.logDir).catch(() => [] as string[])
  const cutoff = Date.now() - config.logKeepDays * 24 * 60 * 60_000
  for (const n of names) {
    const m = /^(?:app|upload|media|report)-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(n)
    if (m && Date.parse(m[1]) < cutoff) await fsp.rm(path.join(config.logDir, n), { force: true }).catch(() => undefined)
  }
}

// ---------------------------------------------------------------------------- metrics

const WINDOW_MS = 15 * 60_000
type Sample = { t: number; ms: number; ok: boolean; bytes: number }
const apiSamples: Sample[] = []
const uploadSamples: Sample[] = []
const activeUsers = new Map<string, number>()
let inFlight = 0
let uploadsInFlight = 0
let aborted = 0
const startedAt = Date.now()

const isUpload = (p: string) => p === '/api/worker/uploads' || p.startsWith('/api/worker/upload-sessions') || /\/api\/worker\/checks\/[^/]+\/(submit|exception)$/.test(p) || p === '/api/worker/breakdowns' || p.startsWith('/api/worker/leave/')

function trim(list: Sample[]) {
  const cutoff = Date.now() - WINDOW_MS
  while (list.length && list[0].t < cutoff) list.shift()
  if (list.length > 20_000) list.splice(0, list.length - 20_000)
}

/** Request ids, logging and counters for every request. Mount it before the routes. */
export const requestLogger: RequestHandler = (req, res, next) => {
  const id = (req.headers['x-request-id'] as string | undefined)?.slice(0, 64) || randomUUID().slice(0, 12)
  ;(req as { id?: string }).id = id
  res.setHeader('X-Request-Id', id)
  const start = performance.now()
  const pathOnly = req.path
  const upload = req.method === 'POST' && isUpload(pathOnly)
  inFlight++
  if (upload) uploadsInFlight++
  let done = false
  const finish = (abort: boolean) => {
    if (done) return
    done = true
    inFlight--
    if (upload) uploadsInFlight--
    const ms = Math.round(performance.now() - start)
    const status = abort ? 0 : res.statusCode
    const bytes = Number(req.headers['content-length']) || 0
    const user = (req as { user?: { id: string; role: string; employeeId?: string } }).user
    if (user) activeUsers.set(user.id, Date.now())
    if (pathOnly.startsWith('/api/')) {
      const sample = { t: Date.now(), ms, ok: !abort && status < 400, bytes }
      apiSamples.push(sample)
      trim(apiSamples)
      if (upload) {
        uploadSamples.push(sample)
        trim(uploadSamples)
      }
    }
    if (abort) aborted++
    if (upload || abort || status >= 400 || ms >= config.slowRequestMs) {
      logEvent(abort || status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info', 'request', {
        requestId: id,
        method: req.method,
        path: pathOnly,
        status,
        ms,
        bytes,
        ...(abort ? { aborted: true } : {}),
        // A slow request also records the load at that moment, to tell a slow query from a busy PC.
        ...(ms >= config.slowRequestMs
          ? { load: { inFlight, cpuProcessPct: cpuPct.process, cpuPcPct: cpuPct.system, loopP99Ms: Math.round(loop.percentile(99) / 1e6) } }
          : {}),
        ...(user ? { userId: user.id, role: user.role, employeeId: user.employeeId } : {}),
        ...((res.locals as { error?: string }).error ? { error: (res.locals as { error?: string }).error } : {})
      })
    }
  }
  res.on('finish', () => finish(false))
  res.on('close', () => finish(!res.writableFinished))
  next()
}

// Process and PC load, sampled every 5 seconds.
const loop = monitorEventLoopDelay({ resolution: 20 })
loop.enable()
let cpuPct = { process: 0, system: 0 }
let lastProc = process.cpuUsage()
let lastSys = os.cpus().map((c) => c.times)
let lastAt = Date.now()
setInterval(() => {
  const elapsedMs = Date.now() - lastAt
  const proc = process.cpuUsage(lastProc)
  const now = os.cpus().map((c) => c.times)
  let busy = 0
  let total = 0
  now.forEach((t, i) => {
    const p = lastSys[i]
    const b = t.user - p.user + (t.nice - p.nice) + (t.sys - p.sys) + (t.irq - p.irq)
    busy += b
    total += b + (t.idle - p.idle)
  })
  cpuPct = {
    process: Math.round(((proc.user + proc.system) / 1000 / elapsedMs / os.cpus().length) * 100),
    system: total ? Math.round((busy / total) * 100) : 0
  }
  lastProc = process.cpuUsage()
  lastSys = now
  lastAt = Date.now()
}, 5000).unref()

const pct = (xs: number[], p: number) => {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]
}

/** The live figures (last 15 minutes for rates and times). */
export function metricsSnapshot() {
  trim(apiSamples)
  trim(uploadSamples)
  const fiveMin = Date.now() - 5 * 60_000
  for (const [id, at] of activeUsers) if (at < fiveMin) activeUsers.delete(id)
  const okUploads = uploadSamples.filter((s) => s.ok)
  const uploadBytes = okUploads.reduce((n, s) => n + s.bytes, 0)
  const uploadMs = okUploads.reduce((n, s) => n + s.ms, 0)
  const snapshot = {
    at: new Date().toISOString(),
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    activeUsers5m: activeUsers.size,
    requests: {
      inFlight,
      last15m: apiSamples.length,
      errors15m: apiSamples.filter((s) => !s.ok).length,
      abortedSinceStart: aborted,
      p50Ms: pct(apiSamples.map((s) => s.ms), 50),
      p95Ms: pct(apiSamples.map((s) => s.ms), 95),
      p99Ms: pct(apiSamples.map((s) => s.ms), 99)
    },
    uploads: {
      inFlight: uploadsInFlight,
      last15m: uploadSamples.length,
      succeeded15m: okUploads.length,
      failed15m: uploadSamples.length - okUploads.length,
      successRatePct: uploadSamples.length ? Math.round((okUploads.length / uploadSamples.length) * 1000) / 10 : null,
      avgMs: okUploads.length ? Math.round(uploadMs / okUploads.length) : null,
      p95Ms: pct(okUploads.map((s) => s.ms), 95),
      throughputMBps: uploadMs ? Math.round((uploadBytes / 1048576 / (uploadMs / 1000)) * 10) / 10 : null
    },
    server: {
      processCpuPct: cpuPct.process,
      pcCpuPct: cpuPct.system,
      rssMb: Math.round(process.memoryUsage().rss / 1048576),
      pcFreeMemMb: Math.round(os.freemem() / 1048576),
      pcTotalMemMb: Math.round(os.totalmem() / 1048576),
      eventLoopP99Ms: Math.round(loop.percentile(99) / 1e6),
      eventLoopMaxMs: Math.round(loop.max / 1e6)
    }
  }
  loop.reset()
  return snapshot
}
