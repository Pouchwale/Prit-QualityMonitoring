import path from 'node:path'
import { fork, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { config } from './config'

/**
 * Supervisor (`npm start`, run by server.bat): starts the backend as three services, each its own
 * process, and restarts any that stops unexpectedly.
 *
 *   api     src/index.ts                     every screen and check, the schedulers; public ports 4000 / 5000 / 4443
 *   upload  src/microservices/upload/main.ts  resumable chunked uploads; 127.0.0.1:UPLOAD_SERVICE_PORT (reached through the API)
 *   media   src/microservices/media/main.ts   video compression queue; 127.0.0.1:MEDIA_SERVICE_PORT (health only)
 *
 * They share the PostgreSQL database (each owns its own tables or queue: upload_sessions, the media
 * processing columns) and talk over HTTP on this PC and PostgreSQL NOTIFY. A crash in one (ffmpeg
 * taking the media service down, say) leaves the others serving. SERVICES=api,media picks a subset.
 * Ctrl+C or closing the window stops all three cleanly.
 */

const here = path.dirname(fileURLToPath(import.meta.url))
const SERVICES: Record<string, string> = {
  api: path.join(here, 'index.ts'),
  upload: path.join(here, 'microservices', 'upload', 'main.ts'),
  media: path.join(here, 'microservices', 'media', 'main.ts'),
  report: path.join(here, 'microservices', 'report', 'main.ts')
}
const wanted = (process.env.SERVICES ?? 'api,upload,media,report')
  .split(',')
  .map((s) => s.trim())
  .filter((s) => s in SERVICES)

// The database first, once, so no service queries a table that does not exist yet.
try {
  const client = new pg.Client({ connectionString: config.databaseUrl })
  await client.connect()
  await migrate(drizzle(client), { migrationsFolder: path.resolve(process.cwd(), 'drizzle') })
  await client.end()
} catch (err) {
  console.error('Database migration failed; the backend cannot start safely.', err)
  process.exit(1)
}

interface Running {
  child: ChildProcess | null
  startedAt: number
  restarts: number
}
const running = new Map<string, Running>()
let stopping = false

/** Waits before a restart: longer each time it fails quickly, so a broken service does not spin. */
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000]

/** Writes a child's output line by line with its name in front. */
function pipeWithName(name: string, stream: NodeJS.ReadableStream | null, write: (s: string) => void) {
  if (!stream) return
  let rest = ''
  stream.setEncoding('utf8')
  stream.on('data', (chunk: string) => {
    const lines = (rest + chunk).split(/\r?\n/)
    rest = lines.pop() ?? ''
    for (const line of lines) write(`[${name}] ${line}\n`)
  })
  stream.on('end', () => rest && write(`[${name}] ${rest}\n`))
}

function start(name: string) {
  const state = running.get(name) ?? { child: null, startedAt: 0, restarts: 0 }
  running.set(name, state)
  const child = fork(SERVICES[name], [], {
    env: { ...process.env, QM_SERVICES: '1', QM_SERVICE_NAME: name },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  })
  state.child = child
  state.startedAt = Date.now()
  pipeWithName(name, child.stdout, (s) => process.stdout.write(s))
  pipeWithName(name, child.stderr, (s) => process.stderr.write(s))
  child.on('exit', (code, signal) => {
    state.child = null
    if (stopping) return
    // Ran for a while: a fresh failure, start the wait again from the shortest.
    if (Date.now() - state.startedAt > 60_000) state.restarts = 0
    const wait = BACKOFF_MS[Math.min(state.restarts, BACKOFF_MS.length - 1)]
    state.restarts++
    console.error(`[supervisor] ${name} service stopped (${signal ?? `exit code ${code}`}); starting it again in ${wait / 1000} s`)
    setTimeout(() => !stopping && start(name), wait)
  })
}

async function stopAll(why: string) {
  if (stopping) return
  stopping = true
  console.log(`[supervisor] stopping all services (${why})`)
  const exits = [...running.entries()].map(([name, s]) => {
    const child = s.child
    if (!child || child.exitCode !== null) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const killer = setTimeout(() => {
        console.warn(`[supervisor] ${name} did not stop in time; ending it`)
        child.kill()
      }, 15_000)
      child.once('exit', () => {
        clearTimeout(killer)
        resolve()
      })
      if (child.connected) child.send('shutdown')
      else child.kill()
    })
  })
  await Promise.all(exits)
  process.exit(0)
}

process.on('SIGINT', () => void stopAll('Ctrl+C'))
process.on('SIGTERM', () => void stopAll('SIGTERM'))
// Windows: the console window is being closed.
process.on('SIGHUP', () => void stopAll('window closed'))

console.log(`[supervisor] starting services: ${wanted.join(', ')}`)
for (const name of wanted) start(name)
