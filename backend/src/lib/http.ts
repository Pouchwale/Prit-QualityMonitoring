import type { ErrorRequestHandler } from 'express'
import { ZodError } from 'zod'

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    /** A stable reason the apps can act on, e.g. SHIFT_ENDED; sent as `code` next to `error`. */
    public code?: string
  ) {
    super(message)
  }
}

export const badRequest = (message: string) => new HttpError(400, message)
export const notFound = (what = 'Record') => new HttpError(404, `${what} not found`)
export const forbidden = (message: string) => new HttpError(403, message)
export const conflict = (message: string) => new HttpError(409, message)

function pgCode(err: unknown): string | undefined {
  const e = err as { code?: string; cause?: { code?: string } }
  return e?.code ?? e?.cause?.code
}

export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  // The request log (lib/requestLog.ts) records why it failed, with the request id.
  // A database error is wrapped ("Failed query: …"): the real reason (pool timeout, lock timeout,
  // connection lost) is its cause, put first so the log shows why, not only which query.
  const cause = (err as { cause?: { message?: string; code?: string } })?.cause
  const message = err instanceof Error ? err.message : String(err)
  res.locals.error = (cause?.message ? `${cause.code ? `[${cause.code}] ` : ''}${cause.message} | ${message}` : message).slice(0, 400)
  if (err instanceof HttpError) {
    res.status(err.status).json(err.code ? { error: err.message, code: err.code } : { error: err.message })
    return
  }
  if (err instanceof ZodError) {
    const first = err.issues[0]
    const field = first?.path.join('.')
    res.status(400).json({ error: field ? `${field}: ${first.message}` : first?.message ?? 'Invalid input' })
    return
  }
  if (err?.name === 'MulterError') {
    res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'File is too large' : err.message })
    return
  }
  const code = pgCode(err)
  if (code === '23505') {
    res.status(409).json({ error: 'A record with the same code or name already exists' })
    return
  }
  if (code === '23503' || code === '23001') {
    res.status(409).json({ error: 'This record is in use by other records' })
    return
  }
  // A database time limit (db/client.ts) or a deadlock that retrying did not clear: busy, not broken.
  if (code === '57014' || code === '55P03' || code === '40P01' || code === '40001') {
    res.status(503).json({ error: 'The server is busy. Please try again in a moment.', code: 'BUSY' })
    return
  }
  console.error(`[${(req as { id?: string }).id ?? '-'}]`, err)
  res.status(500).json({ error: 'Something went wrong on the server' })
}
