/**
 * What the "Quality Server" Windows service runs (node-windows, see install-service.mjs).
 *
 * It starts the backend supervisor (the same as `npm start` / server.bat --no-build), mails
 * ai@pouchwale.com when the server has started (PC boot, crash restart, manual restart), and when it
 * goes down. The supervisor already restarts its own four services; this covers the rest:
 *   - the supervisor itself stops: mail, then exit, and Windows starts the service again;
 *   - the server stops answering (health check fails 3 minutes in a row): mail, stop it, exit,
 *     and Windows starts it again.
 * Output goes to service\daemon\*.log (node-windows).
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tsx = path.join(backend, 'node_modules', 'tsx', 'dist', 'cli.mjs')
const HEALTH = ['http://127.0.0.1:4000/api/health', 'http://127.0.0.1:4011/health', 'http://127.0.0.1:4012/health', 'http://127.0.0.1:4013/api/health']
const now = () => new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })
const log = (m) => console.log(`${new Date().toISOString()} [service] ${m}`)

/** Sends one alert mail with the report emails' SMTP settings; never throws. */
function sendAlert(subject, body) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [tsx, 'scripts/send-alert.mts', subject, body], { cwd: backend, stdio: 'inherit', windowsHide: true })
    const timer = setTimeout(() => p.kill(), 60_000)
    p.on('exit', () => { clearTimeout(timer); resolve() })
    p.on('error', () => { clearTimeout(timer); resolve() })
  })
}

async function healthy() {
  for (const url of HEALTH) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) })
      if (!res.ok) return false
    } catch {
      return false
    }
  }
  return true
}

let stopping = false
let reportedDown = false

log('starting the backend supervisor')
const child = spawn(process.execPath, [tsx, 'src/supervisor.ts'], { cwd: backend, stdio: 'inherit', windowsHide: true, env: process.env })

async function down(reason) {
  if (reportedDown || stopping) return
  reportedDown = true
  log(`server down: ${reason}`)
  await sendAlert('Quality server is DOWN', `The server stopped at ${now()} (${reason}). Windows is starting it again now. You will get another mail when it is back.`)
  if (child.exitCode === null) child.kill()
  process.exit(1)
}

child.on('exit', (code, signal) => down(`supervisor exited: ${signal ?? `code ${code}`}`))

// Started mail once the server answers (up to 5 minutes), then a health check every minute.
let started = false
let failures = 0
const startedAt = Date.now()
setInterval(async () => {
  if (stopping || reportedDown) return
  const ok = await healthy()
  if (!started) {
    if (ok) {
      started = true
      log('server is up')
      await sendAlert('Quality server is running', `The server started and is running at ${now()} (PC start, restart or recovery).`)
    } else if (Date.now() - startedAt > 5 * 60_000) {
      await down('it did not start within 5 minutes')
    }
    return
  }
  failures = ok ? 0 : failures + 1
  if (failures >= 3) await down('it stopped answering for 3 minutes')
}, 60_000)

// The service is being stopped (Restart button, services.msc): stop the supervisor cleanly, no mail.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
  process.on(sig, () => {
    stopping = true
    log(`stopping (${sig})`)
    if (child.exitCode === null) child.kill(sig === 'SIGBREAK' ? 'SIGINT' : sig)
    setTimeout(() => process.exit(0), 15_000).unref()
    child.once('exit', () => process.exit(0))
  })
}
