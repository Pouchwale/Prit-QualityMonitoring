import http from 'node:http'
import { createApp } from '../../app'
import { config } from '../../config'
import { logEvent } from '../../lib/requestLog'
import { onShutdown } from '../shared/lifecycle'
import { runReportJobs } from './jobs'

/**
 * Report service process (started by src/supervisor.ts). It runs the same application code as the
 * API, on 127.0.0.1 only, and receives from the API just the requests that build a PDF or an Excel
 * file (./routes.ts): the same sign-in, permission and department checks apply because it is the same
 * code. It also sends the scheduled report emails. Building a big report keeps this process busy for
 * a while; the API, and every worker using it, is not affected.
 */
// Health: the application's own /api/health on this port (the API's metrics read it).
const server = http.createServer(createApp())
// A month's report with photos can take minutes on a busy PC.
server.requestTimeout = 30 * 60_000
server.listen(config.services.reportPort, '127.0.0.1', () => console.log(`Report service on http://127.0.0.1:${config.services.reportPort}`))
logEvent('info', 'report_service_started', { pid: process.pid })

/** Whether a restore is running in the API (its maintenance pauses everything that writes or reads data). */
async function apiInMaintenance() {
  try {
    const res = await fetch(`http://127.0.0.1:${config.port}/api/health`, { signal: AbortSignal.timeout(5000) })
    return ((await res.json()) as { maintenance?: boolean }).maintenance === true
  } catch {
    // API not answering (restarting): wait for the next minute rather than email from a half state.
    return true
  }
}

let ticking = false
async function tick() {
  if (ticking) return
  ticking = true
  try {
    if (!(await apiInMaintenance())) await runReportJobs()
  } catch (err) {
    console.error('Report jobs failed', err)
  } finally {
    ticking = false
  }
}
// The first run after the API is up (it runs the start-up data checks).
setTimeout(() => void tick(), 30_000)
setInterval(() => void tick(), 60_000)

onShutdown(
  'report',
  () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeIdleConnections()
    })
)
