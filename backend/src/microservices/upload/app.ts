import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import express, { Router, type Request } from 'express'
import { z } from 'zod'
import { and, count, eq, lt, or } from 'drizzle-orm'
import { config } from '../../config'
import { db } from '../../db/client'
import { uploadSessions } from '../../db/schema'
import { authenticate, requireRole } from '../../lib/auth'
import { HttpError, badRequest, errorHandler, notFound } from '../../lib/http'
import { logEvent, requestLogger } from '../../lib/requestLog'
import { idParam } from '../../lib/validate'
import { MAX_STAGED_PER_USER, STAGED_PREFIX, TMP_DIR, stagedName } from '../../services/uploads'

/**
 * Upload service: resumable, chunked uploads of photos and videos (Phase 4).
 *
 *   POST   /api/worker/upload-sessions                 { kind, size, mimeType } -> { uploadId, chunkSize, offset }
 *   GET    /api/worker/upload-sessions/:id             -> { uploadId, size, offset, complete }
 *   PUT    /api/worker/upload-sessions/:id?offset=N    raw bytes of the next chunk -> { offset, complete }
 *   DELETE /api/worker/upload-sessions/:id             gives the upload up
 *
 * The phone sends one chunk at a time. After a dropped connection it asks (GET) how many bytes
 * arrived and goes on from there, so a weak Wi-Fi never makes it start a video again from zero. The
 * bytes go to uploads/.tmp/part-<id>; the number of bytes in that file is the offset (a chunk cut
 * off half-way keeps the part that arrived, which is still the right prefix of the file). When the
 * last byte arrives the file becomes a staged upload with the same id (services/uploads.ts), which
 * the check submission names exactly like a file sent ahead the old way: every check on the file
 * (type, size, capture time, never used before) still happens there.
 *
 * Runs as its own process (src/supervisor.ts) on 127.0.0.1; the API forwards the phone's requests to
 * it (lib/serviceProxy.ts). It authenticates every request itself.
 */

const partPath = (id: string) => path.join(TMP_DIR, `part-${id}`)

/**
 * One write at a time per session (the same chunk sent twice by a retry must not interleave). A chunk
 * that arrives while the previous one is still being closed (its connection just dropped) waits for
 * it, up to a few seconds, instead of being refused.
 */
const writing = new Map<string, Promise<void>>()
/** The request writing to each session now. */
const writer = new Map<string, Request>()
const LOCK_WAIT_MS = 5_000

async function lockSession(id: string, req: Request): Promise<(() => void) | null> {
  // The phone sends one chunk at a time: a chunk still "arriving" when the next one comes is from a
  // connection that died without closing (Wi-Fi gone). End it; the bytes it brought are kept.
  writer.get(id)?.destroy()
  const until = Date.now() + LOCK_WAIT_MS
  while (writing.has(id)) {
    const left = until - Date.now()
    if (left <= 0) return null
    await Promise.race([writing.get(id), new Promise((resolve) => setTimeout(resolve, left))])
  }
  let release!: () => void
  writing.set(id, new Promise<void>((resolve) => (release = resolve)))
  writer.set(id, req)
  return () => {
    writing.delete(id)
    if (writer.get(id) === req) writer.delete(id)
    release()
  }
}

const createInput = z.object({
  kind: z.enum(['photo', 'video']),
  size: z.coerce.number().int().min(1),
  mimeType: z.string().trim().max(100).optional()
})

async function ownSession(req: Request) {
  const id = idParam(req)
  const [row] = await db.select().from(uploadSessions).where(eq(uploadSessions.id, id))
  // Another worker's session is "not found", not "forbidden": its id says nothing to them.
  if (!row || row.userId !== req.user!.id) throw notFound('Upload')
  return row
}

async function bytesOnDisk(id: string) {
  const stat = await fsp.stat(partPath(id)).catch(() => null)
  return stat?.size ?? 0
}

const state = (row: typeof uploadSessions.$inferSelect, offset: number) => ({
  uploadId: row.id,
  size: row.totalBytes,
  offset,
  complete: row.status === 'COMPLETE',
  chunkSize: config.services.chunkBytes
})

/** Every byte arrived: the part file becomes the staged upload the submission names. */
async function complete(row: typeof uploadSessions.$inferSelect, userId: string) {
  const kind = row.kind
  await fsp.rename(partPath(row.id), path.join(TMP_DIR, stagedName(userId, row.id, kind)))
  await db.update(uploadSessions).set({ status: 'COMPLETE', completedAt: new Date(), updatedAt: new Date() }).where(eq(uploadSessions.id, row.id))
  logEvent('info', 'upload_complete', { uploadId: row.id, kind, mb: +(row.totalBytes / 1048576).toFixed(2) })
}

export function createUploadRouter() {
  const router = Router()

  router.post('/', express.json({ limit: '16kb' }), async (req, res) => {
    const input = createInput.parse(req.body)
    const kind = input.kind === 'video' ? 'VIDEO' : 'PHOTO'
    const limit = kind === 'VIDEO' ? config.maxVideoBytes : config.maxPhotoBytes
    if (input.size > limit) throw badRequest(kind === 'VIDEO' ? 'Video is too large' : 'Photo is too large')
    // A worker cannot fill the server's disk: files waiting for a submission plus unfinished uploads.
    const staged = (await fsp.readdir(TMP_DIR).catch(() => [] as string[])).filter((n) => n.startsWith(`${STAGED_PREFIX}${req.user!.id}-`)).length
    const [open] = await db.select({ n: count() }).from(uploadSessions).where(and(eq(uploadSessions.userId, req.user!.id), eq(uploadSessions.status, 'OPEN')))
    if (staged + (open?.n ?? 0) >= MAX_STAGED_PER_USER) throw new HttpError(429, 'Too many photos and videos waiting. Please submit your check first.')
    await fsp.mkdir(TMP_DIR, { recursive: true })
    const [row] = await db.insert(uploadSessions).values({ userId: req.user!.id, kind, totalBytes: input.size, mimeType: input.mimeType ?? null }).returning()
    await fsp.writeFile(partPath(row.id), '')
    res.status(201).json(state(row, 0))
  })

  router.get('/:id', async (req, res) => {
    const row = await ownSession(req)
    res.setHeader('Cache-Control', 'no-store')
    res.json(state(row, row.status === 'COMPLETE' ? row.totalBytes : await bytesOnDisk(row.id)))
  })

  router.put('/:id', async (req, res) => {
    const row = await ownSession(req)
    if (row.status === 'COMPLETE') return res.json(state(row, row.totalBytes))
    const offset = Number(req.query.offset)
    if (!Number.isInteger(offset) || offset < 0) throw badRequest('Invalid offset')
    const unlock = await lockSession(row.id, req)
    if (!unlock) throw new HttpError(409, 'This upload is already receiving a chunk.', 'UPLOAD_BUSY')
    try {
      const have = await bytesOnDisk(row.id)
      // Out of step (a chunk was answered but the phone never heard): tell it where to go on from.
      if (offset !== have) {
        req.resume()
        return res.status(409).json({ error: 'The upload is at another position.', code: 'UPLOAD_OFFSET', ...state(row, have) })
      }
      const room = Math.min(config.services.chunkBytes, row.totalBytes - have)
      let received = 0
      let tooMuch = false
      await new Promise<void>((resolve, reject) => {
        const file = fs.createWriteStream(partPath(row.id), { flags: 'a' })
        req.on('data', (chunk: Buffer) => {
          if (tooMuch) return
          if (received + chunk.length > room) {
            tooMuch = true
            // Keep only what fits; the rest of the request is read and dropped.
            const fits = chunk.subarray(0, room - received)
            received += fits.length
            if (fits.length) file.write(fits)
            return
          }
          received += chunk.length
          if (!file.write(chunk)) {
            req.pause()
            file.once('drain', () => req.resume())
          }
        })
        // A dropped connection keeps the bytes that arrived: the phone resumes from there.
        let ended = false
        const end = () => {
          if (ended) return
          ended = true
          file.end(() => resolve())
        }
        req.on('end', end)
        req.on('close', end)
        req.on('error', end)
        file.on('error', reject)
      })
      if (tooMuch) throw badRequest(`A chunk can be at most ${room} bytes here.`)
      const now = await bytesOnDisk(row.id)
      await db.update(uploadSessions).set({ updatedAt: new Date() }).where(eq(uploadSessions.id, row.id))
      if (now >= row.totalBytes) {
        if (now > row.totalBytes) throw badRequest('More bytes than announced')
        await complete(row, req.user!.id)
        return res.json({ ...state({ ...row, status: 'COMPLETE' }, now) })
      }
      res.json(state(row, now))
    } finally {
      unlock()
    }
  })

  router.delete('/:id', async (req, res) => {
    const row = await ownSession(req)
    if (row.status === 'OPEN') await fsp.rm(partPath(row.id), { force: true })
    await db.delete(uploadSessions).where(eq(uploadSessions.id, row.id))
    res.status(204).end()
  })

  return router
}

export function createUploadServiceApp() {
  const app = express()
  app.disable('x-powered-by')
  app.use(requestLogger)
  app.get('/health', (_req, res) => res.json({ service: 'upload', ok: true, pid: process.pid, uptimeSeconds: Math.round(process.uptime()) }))
  app.use('/api/worker/upload-sessions', authenticate, requireRole('WORKER'), createUploadRouter())
  app.use((_req, _res, next) => next(new HttpError(404, 'Not found')))
  app.use(errorHandler)
  return app
}

/**
 * Removes unfinished uploads nobody sent to for config.services.sessionKeepMs, and finished
 * sessions older than a day (their staged files are cleaned by cleanStagedFiles).
 */
export async function cleanUploadSessions() {
  const idle = new Date(Date.now() - config.services.sessionKeepMs)
  const dayAgo = new Date(Date.now() - 24 * 60 * 60_000)
  const stale = await db
    .delete(uploadSessions)
    .where(
      or(
        and(eq(uploadSessions.status, 'OPEN'), lt(uploadSessions.updatedAt, idle)),
        and(eq(uploadSessions.status, 'COMPLETE'), lt(uploadSessions.updatedAt, dayAgo))
      )
    )
    .returning({ id: uploadSessions.id, status: uploadSessions.status })
  await Promise.all(stale.filter((s) => s.status === 'OPEN').map((s) => fsp.rm(partPath(s.id), { force: true })))
  return stale.length
}
