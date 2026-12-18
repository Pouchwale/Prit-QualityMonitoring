import { Router } from 'express'
import { z } from 'zod'
import { and, asc, eq, gt, inArray, lt, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { departments, networkSpans, qualityChecks, shifts, users } from '../db/schema'
import { requireModule } from '../lib/permissions'
import { badRequest } from '../lib/http'
import { addDays, dateKey, parseDateKey } from '../lib/time'
import { departmentScope, scopedWorkerIds } from '../services/departmentScope'

/**
 * Network Log: when each worker's phone could and could not reach this server.
 *
 * The phone records it (worker-mobile src/services/networkLog.ts): while the app is open it asks the
 * server every few seconds and keeps each unbroken stretch of answers (ONLINE) or failures
 * (OFFLINE), then sends the stretches here whenever the server is reachable again. The server alone
 * cannot see this: a phone without a connection never reaches it.
 */

// ---------------------------------------------------------------------------- the phone sends

const MAX_AGE_MS = 7 * 24 * 60 * 60_000
const spanSchema = z.object({
  id: z.uuid(),
  state: z.enum(['ONLINE', 'OFFLINE']),
  startedAt: z.coerce.date(),
  endedAt: z.coerce.date(),
  failures: z.number().int().min(0).max(1_000_000).default(0),
  lastError: z.string().max(200).nullish()
})
const sendSchema = z.object({ platform: z.string().max(40).optional(), spans: z.array(spanSchema).max(500) })

export const workerNetworkRouter = Router()

workerNetworkRouter.post('/', async (req, res) => {
  const body = sendSchema.parse(req.body)
  const now = Date.now()
  const rows = body.spans
    // A phone clock far off, or a stretch from long ago, is not stored.
    .filter((s) => s.endedAt >= s.startedAt && s.endedAt.getTime() <= now + 5 * 60_000 && s.startedAt.getTime() >= now - MAX_AGE_MS)
    .map((s) => ({
      id: s.id,
      userId: req.user!.id,
      state: s.state,
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      failures: s.state === 'OFFLINE' ? s.failures : 0,
      lastError: s.state === 'OFFLINE' ? (s.lastError ?? null) : null,
      platform: body.platform ?? null
    }))
  if (rows.length) {
    await db
      .insert(networkSpans)
      .values(rows)
      .onConflictDoUpdate({
        target: networkSpans.id,
        set: {
          endedAt: sql`greatest(${networkSpans.endedAt}, excluded.ended_at)`,
          failures: sql`greatest(${networkSpans.failures}, excluded.failures)`,
          lastError: sql`coalesce(excluded.last_error, ${networkSpans.lastError})`,
          receivedAt: sql`now()`
        },
        // A stretch only ever grows, and only for the worker who made it.
        setWhere: eq(networkSpans.userId, req.user!.id)
      })
  }
  res.json({ saved: rows.length })
})

// ---------------------------------------------------------------------------- the panel reads

/** One page "day": from 06:00 on the date to 09:00 the next morning, so a night shift is whole. */
const DAY_START_H = 6
const DAY_END_NEXT_H = 9

const idList = z
  .string()
  .optional()
  .transform((v) => (v ? [...new Set(v.split(',').map((x) => x.trim()).filter(Boolean))] : []))
  .pipe(z.array(z.uuid()).max(500))

export const networkLogRouter = Router()

networkLogRouter.get('/', requireModule('performance', 'view'), async (req, res) => {
  const q = z
    .object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), workerId: idList, departmentId: idList })
    .parse(req.query)
  const day = q.date ?? dateKey(new Date())
  let base: Date
  try {
    base = parseDateKey(day)
  } catch {
    throw badRequest('Choose a valid date')
  }
  const from = new Date(base.getTime() + DAY_START_H * 3_600_000)
  const to = new Date(addDays(base, 1).getTime() + DAY_END_NEXT_H * 3_600_000)

  const scoped = await scopedWorkerIds(await departmentScope(req.user!))
  const people = await db
    .select({ id: users.id, name: users.name, employeeId: users.employeeId, department: departments.name, departmentId: users.departmentId, shift: shifts.name })
    .from(users)
    .leftJoin(departments, eq(departments.id, users.departmentId))
    .leftJoin(shifts, eq(shifts.id, users.shiftId))
    .where(
      and(
        eq(users.role, 'WORKER'),
        eq(users.isActive, true),
        eq(users.isTestAccount, false),
        scoped ? inArray(users.id, scoped.length ? scoped : ['00000000-0000-0000-0000-000000000000']) : undefined,
        q.workerId.length ? inArray(users.id, q.workerId) : undefined,
        q.departmentId.length ? inArray(users.departmentId, q.departmentId) : undefined
      )
    )
    .orderBy(asc(users.name))
  const ids = people.map((p) => p.id)
  if (!ids.length) return res.json({ date: day, from, to, workers: [] })

  const [spans, missed] = await Promise.all([
    db
      .select()
      .from(networkSpans)
      .where(and(inArray(networkSpans.userId, ids), lt(networkSpans.startedAt, to), gt(networkSpans.endedAt, from)))
      .orderBy(asc(networkSpans.startedAt)),
    db
      .select({ workerId: qualityChecks.workerId, code: qualityChecks.code, scheduledAt: qualityChecks.scheduledAt, windowEndsAt: qualityChecks.windowEndsAt })
      .from(qualityChecks)
      .where(and(inArray(qualityChecks.workerId, ids), eq(qualityChecks.status, 'MISSED'), lt(qualityChecks.scheduledAt, to), gt(qualityChecks.windowEndsAt, from)))
      .orderBy(asc(qualityChecks.scheduledAt))
  ])

  const clip = (d: Date, lo: Date, hi: Date) => new Date(Math.min(Math.max(d.getTime(), lo.getTime()), hi.getTime()))
  const workers = people.map((p) => {
    const mine = spans
      .filter((s) => s.userId === p.id)
      .map((s) => ({ state: s.state, startedAt: clip(s.startedAt, from, to), endedAt: clip(s.endedAt, from, to), failures: s.failures, lastError: s.lastError, platform: s.platform }))
    const offline = mine.filter((s) => s.state === 'OFFLINE')
    const secs = (list: typeof mine) => Math.round(list.reduce((n, s) => n + (s.endedAt.getTime() - s.startedAt.getTime()), 0) / 1000)
    return {
      id: p.id,
      name: p.name,
      employeeId: p.employeeId,
      department: p.department,
      shift: p.shift,
      spans: mine,
      missed: missed.filter((m) => m.workerId === p.id).map(({ workerId: _w, ...m }) => m),
      onlineSeconds: secs(mine.filter((s) => s.state === 'ONLINE')),
      offlineSeconds: secs(offline),
      offlineCount: offline.length
    }
  })
  // Workers who lost the connection first, then those with any record, then the rest.
  workers.sort((a, b) => b.offlineSeconds - a.offlineSeconds || b.spans.length - a.spans.length || a.name.localeCompare(b.name))
  res.json({ date: day, from, to, workers })
})
