import { drizzle } from 'drizzle-orm/node-postgres'
import pg from 'pg'
import { config } from '../config'
import * as schema from './schema'

/**
 * The connection pool. Sized and time-limited by environment (config.db), so many workers at once
 * queue briefly for a connection instead of overloading PostgreSQL, and a stuck query or lock can
 * never hold a connection forever:
 *   statement_timeout                    longest single query
 *   lock_timeout                         longest wait for a row/table lock (fail fast, then retry)
 *   idle_in_transaction_session_timeout  a transaction left open by mistake is ended
 */
export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: config.db.poolMax,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: config.db.connectTimeoutMs,
  statement_timeout: config.db.statementTimeoutMs,
  lock_timeout: config.db.lockTimeoutMs,
  idle_in_transaction_session_timeout: config.db.idleInTransactionMs
})

// A dropped connection (e.g. PostgreSQL restarted) must not crash the server.
pool.on('error', (err) => console.error(JSON.stringify({ level: 'error', event: 'db_pool_error', error: err.message })))

export const db = drizzle(pool, { schema })

export type Database = typeof db
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]

/** PostgreSQL errors worth retrying: deadlock, serialization failure, lock wait timeout. */
const RETRYABLE = new Set(['40P01', '40001', '55P03'])

/**
 * Runs `fn` again (up to `attempts` times, with a short random backoff) when PostgreSQL reports a
 * deadlock, a serialization failure or a lock timeout. `fn` must be safe to repeat: a transaction
 * that failed this way was rolled back as a whole.
 */
export async function withDbRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn()
    } catch (err) {
      const code = (err as { code?: string; cause?: { code?: string } }).code ?? (err as { cause?: { code?: string } }).cause?.code
      if (!code || !RETRYABLE.has(code) || i >= attempts) throw err
      console.warn(JSON.stringify({ level: 'warn', event: 'db_retry', code, attempt: i }))
      await new Promise((r) => setTimeout(r, 50 * 2 ** i + Math.random() * 100))
    }
  }
}
