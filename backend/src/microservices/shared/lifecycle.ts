import { pool } from '../../db/client'

/**
 * Clean stop for a service process. The supervisor (src/supervisor.ts) asks over its IPC channel
 * ("shutdown"), because on Windows a killed process gets no signal at all; Ctrl+C (SIGINT) and
 * SIGTERM do the same when a service runs on its own. The service's own clean-up runs first (at most
 * 10 seconds), then the database pool closes and the process exits.
 */
export function onShutdown(name: string, cleanUp: () => Promise<void> | void) {
  let stopping = false
  const stop = async (why: string) => {
    if (stopping) return
    stopping = true
    console.log(`${name} service stopping (${why})`)
    const limit = new Promise<void>((resolve) => setTimeout(resolve, 10_000).unref())
    await Promise.race([Promise.resolve().then(cleanUp).catch((err) => console.error(`${name} clean-up failed`, err)), limit])
    await Promise.race([pool.end().catch(() => undefined), limit])
    process.exit(0)
  }
  process.on('message', (msg) => {
    if (msg === 'shutdown') void stop('asked by the supervisor')
  })
  // The supervisor went away (its window was closed): stop too, never run on unwatched.
  process.on('disconnect', () => void stop('supervisor gone'))
  process.on('SIGINT', () => void stop('SIGINT'))
  process.on('SIGTERM', () => void stop('SIGTERM'))
}
