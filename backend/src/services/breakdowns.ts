import type { Request } from 'express'
import { and, asc, count, desc, eq, gt, gte, inArray, isNull, lt, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '../db/client'
import { activities, machineBreakdowns, machines, qualityChecks, users, type BreakdownStatus } from '../db/schema'
import { audit } from '../lib/audit'
import { signedMediaUrl } from '../lib/mediaLinks'
import { badRequest, conflict, forbidden, notFound } from '../lib/http'
import { loadActions } from '../lib/permissions'
import { MINUTE, addDays, dateKey, formatLocalTime, startOfDay } from '../lib/time'
import { endMaintenance, floorMinute, reportCoversCheck } from './breakdownWindow'
import { invalidateCheckGeneration, prepareChecks } from './checkGenerator'
import { assertWorkerInScope, departmentManagersOf, departmentScope, scopedWorkerIds, type DepartmentScope } from './departmentScope'
import { workerDayPlans } from './leave'
import { isIpqcWorker } from './machineLock'
import { sendToUser } from './notifications'
import { shiftBlocksAt, workerShiftList } from './workerShifts'

/**
 * Machine breakdowns (table machine_breakdowns).
 *
 *  1. A worker on shift reports that a machine broke down, with a reason. The period runs from that
 *     moment to the end of their shift. "Check due" alerts for that machine stop at once
 *     (breakdownWindow.ts), but the checks stay as they are: Due, then Missed as usual.
 *  2. A manager of the worker's department (scope as for leave), an Admin or the Super Admin
 *     approves or rejects it, with a reason. They cannot decide their own report.
 *  3. Approved: the worker's unsubmitted checks on that machine in the period (Pending, Due, In
 *     progress or already Missed) become EXCUSED, with breakdownId pointing here: never counted,
 *     never in a score. Checks the scheduler creates later in the period are excused as they appear
 *     (applyApprovedBreakdowns, every minute). Submitted checks (Completed, Exception) are kept.
 *  4. Rejected: nothing changes; missed checks count as usual and alerts resume.
 *
 * Only the reporting worker's checks on that one machine are affected.
 *
 * Machine maintenance (kind MAINTENANCE): what an IPQC worker reports instead. The manager sees the
 * photo and sets how long, 3 hours at most, counted from the report. Until then no IPQC task is made
 * for the worker (checkGenerator.ts) and the unfinished ones in it are excused. The worker ends it
 * early when the machine runs again; still standing after the time, they send a new photo. Nobody
 * decides within 3 hours: alerts come back.
 */

/** The longest maintenance a manager can approve at once. */
export const MAX_MAINTENANCE_MINUTES = 180

/** Unsubmitted check statuses an approved breakdown excuses. */
const EXCUSABLE = ['PENDING', 'DUE', 'IN_PROGRESS', 'MISSED'] as const

type Breakdown = typeof machineBreakdowns.$inferSelect

const workerUser = alias(users, 'breakdown_worker')

/** The worker's checks this report covers, as it is stored now (breakdownWindow.ts). */
const coveredBy = (id: string): SQL => sql`exists (select 1 from ${machineBreakdowns} where ${machineBreakdowns.id} = ${id} and ${reportCoversCheck})`

/** The shift the worker is on now (leave and shift changes applied), or null. */
export async function currentShiftBlock(workerId: string, now = new Date()) {
  const list = await workerShiftList(workerId)
  if (!list.length) return null
  const today = startOfDay(now)
  const plans = await workerDayPlans([workerId], dateKey(addDays(today, -1)), dateKey(addDays(today, 2)))
  return shiftBlocksAt(list, now, plans.get(workerId)).current
}

const makeCode = (at: Date) => `BD-${dateKey(at).replace(/-/g, '')}-${String(Math.floor(1000 + Math.random() * 9000))}`

// ---------------------------------------------------------------------------- reading

const listSelect = {
  b: machineBreakdowns,
  workerName: workerUser.name,
  workerEmployeeId: workerUser.employeeId,
  machineName: machines.name,
  machineCode: machines.code,
  /** Checks this breakdown excused (approved). */
  excusedCount: sql<number>`(select count(*)::int from ${qualityChecks} where ${qualityChecks.breakdownId} = ${machineBreakdowns.id})`,
  /** Unsubmitted checks in the period so far: what approving would excuse now (pending reports). */
  affectedCount: sql<number>`(select count(*)::int from ${qualityChecks}
    where ${reportCoversCheck}
      and ${qualityChecks.submittedAt} is null
      and ${qualityChecks.status} in ('PENDING', 'DUE', 'IN_PROGRESS', 'MISSED'))`
}

type ListRow = { b: Breakdown; workerName: string; workerEmployeeId: string; machineName: string; machineCode: string; excusedCount: number; affectedCount: number }

function toDto(r: ListRow) {
  return {
    id: r.b.id,
    code: r.b.code,
    kind: r.b.kind,
    workerId: r.b.workerId,
    workerName: r.workerName,
    workerEmployeeId: r.workerEmployeeId,
    machineId: r.b.machineId,
    machineName: r.machineName,
    machineCode: r.machineCode,
    reason: r.b.reason,
    /** Older reports only (the app no longer asks for one). */
    remark: r.b.remark,
    /** The worker's photo of the breakdown: a signed, short-lived link (null on older reports). */
    photoUrl: r.b.photoPath ? signedMediaUrl(r.b.photoPath) : null,
    startedAt: r.b.startedAt,
    endsAt: r.b.endsAt,
    /** Maintenance: the time the manager approved, and when it ended early. */
    approvedMinutes: r.b.approvedMinutes,
    finishedAt: r.b.finishedAt,
    shiftName: r.b.shiftName,
    status: r.b.status,
    decidedByName: r.b.decidedByName,
    decidedAt: r.b.decidedAt,
    decisionComment: r.b.decisionComment,
    createdAt: r.b.createdAt,
    excusedCount: r.excusedCount,
    affectedCount: r.affectedCount
  }
}
export type BreakdownDto = ReturnType<typeof toDto>

function baseQuery() {
  return db
    .select(listSelect)
    .from(machineBreakdowns)
    .innerJoin(workerUser, eq(workerUser.id, machineBreakdowns.workerId))
    .innerJoin(machines, eq(machines.id, machineBreakdowns.machineId))
}

const NO_ONE = ['00000000-0000-0000-0000-000000000000']

/** Breakdown reports, newest first. `workerIds` null: everyone (Admin); otherwise only those workers. */
export async function listBreakdowns(f: { status?: BreakdownStatus; from?: Date; to?: Date; workerIds: string[] | null; workerId?: string; limit?: number }) {
  const where: SQL[] = []
  if (f.status) where.push(eq(machineBreakdowns.status, f.status))
  if (f.from) where.push(gte(machineBreakdowns.startedAt, f.from))
  if (f.to) where.push(lt(machineBreakdowns.startedAt, f.to))
  if (f.workerId) where.push(eq(machineBreakdowns.workerId, f.workerId))
  if (f.workerIds) where.push(inArray(machineBreakdowns.workerId, f.workerIds.length ? f.workerIds : NO_ONE))
  const rows = await baseQuery()
    .where(where.length ? and(...where) : undefined)
    .orderBy(f.status === 'PENDING' ? asc(machineBreakdowns.startedAt) : desc(machineBreakdowns.startedAt))
    .limit(f.limit ?? 500)
  return rows.map(toDto)
}

export async function getBreakdown(id: string) {
  const [row] = await baseQuery().where(eq(machineBreakdowns.id, id))
  if (!row) throw notFound('Breakdown report')
  return toDto(row)
}

/** The worker's checks the report covers, whatever their status (for the decision). */
export async function breakdownChecks(id: string) {
  return db
    .select({
      id: qualityChecks.id,
      code: qualityChecks.code,
      activityName: activities.name,
      scheduledAt: qualityChecks.scheduledAt,
      windowEndsAt: qualityChecks.windowEndsAt,
      status: qualityChecks.status,
      submittedAt: qualityChecks.submittedAt
    })
    .from(qualityChecks)
    .innerJoin(activities, eq(activities.id, qualityChecks.activityId))
    .where(coveredBy(id))
    .orderBy(asc(qualityChecks.scheduledAt))
}

export async function pendingBreakdownCount(workerIds: string[] | null) {
  const [row] = await db
    .select({ n: count() })
    .from(machineBreakdowns)
    .where(
      and(
        eq(machineBreakdowns.status, 'PENDING'),
        workerIds ? inArray(machineBreakdowns.workerId, workerIds.length ? workerIds : NO_ONE) : undefined
      )
    )
  return row?.n ?? 0
}

// ---------------------------------------------------------------------------- worker

/**
 * A worker reports one of their machines, now: maintenance from an IPQC worker, a breakdown from a QC
 * worker. Refused outside their shift, and while an earlier report for the same machine still covers
 * now (waiting or approved).
 */
export async function reportBreakdown(
  req: Request,
  input: { machineId: string; reason: string; photo: { path: string; mimeType: string; sizeBytes: number; capturedAt: Date | null } },
  now = new Date()
) {
  const worker = req.user!
  const [block, ipqc] = await Promise.all([currentShiftBlock(worker.id, now), isIpqcWorker(worker.id)])
  const noun = ipqc ? 'maintenance' : 'breakdown'
  if (!block) throw badRequest(`You can report a machine ${noun} only during your shift.`)
  if (block.end <= now) throw badRequest('Your shift has already ended.')

  const [open] = await db
    .select({ code: machineBreakdowns.code, status: machineBreakdowns.status, endsAt: machineBreakdowns.endsAt })
    .from(machineBreakdowns)
    .where(
      and(
        eq(machineBreakdowns.workerId, worker.id),
        eq(machineBreakdowns.machineId, input.machineId),
        inArray(machineBreakdowns.status, ['PENDING', 'APPROVED']),
        gt(machineBreakdowns.endsAt, now)
      )
    )
    .limit(1)
  if (open) {
    throw conflict(
      open.status === 'PENDING'
        ? `You already reported a ${noun} of this machine (${open.code}). It is waiting for your manager.`
        : `The ${noun} of this machine (${open.code}) is already approved until ${formatLocalTime(open.endsAt)}.`
    )
  }

  let created: Breakdown | undefined
  for (let attempt = 0; attempt < 5 && !created; attempt++) {
    ;[created] = await db
      .insert(machineBreakdowns)
      .values({
        code: makeCode(now),
        kind: ipqc ? 'MAINTENANCE' : 'BREAKDOWN',
        workerId: worker.id,
        machineId: input.machineId,
        reason: input.reason,
        photoPath: input.photo.path,
        photoMimeType: input.photo.mimeType,
        photoSizeBytes: input.photo.sizeBytes,
        photoCapturedAt: input.photo.capturedAt,
        startedAt: now,
        endsAt: ipqc ? new Date(Math.min(block.end.getTime(), floorMinute(now).getTime() + MAX_MAINTENANCE_MINUTES * MINUTE)) : block.end,
        shiftName: block.shiftName
      })
      .onConflictDoNothing({ target: machineBreakdowns.code })
      .returning()
  }
  if (!created) throw conflict('Could not save the report. Please try again.')

  await audit(req, 'REPORT_BREAKDOWN', 'MachineBreakdown', created.id, {
    newValue: { code: created.code, kind: created.kind, machineId: created.machineId, reason: created.reason, photo: created.photoPath, from: created.startedAt, until: created.endsAt }
  })
  const dto = await getBreakdown(created.id)
  notifyApprovers(dto).catch((err) => console.error(JSON.stringify({ event: 'breakdown_notify_failed', id: dto.id, error: String(err) })))
  return dto
}

/** The worker says the machine runs again: their tasks start at once (waiting: the manager decides on the time so far). */
export async function finishMaintenance(req: Request, id: string, now = new Date()) {
  const row = await db.transaction(async (tx) => {
    const [ended] = await endMaintenance(req.user!.id, { id }, now, tx)
    if (!ended) throw conflict('This maintenance is already over.')
    await audit(req, 'FINISH_MAINTENANCE', 'MachineBreakdown', id, { newValue: { code: ended.code, status: ended.status, from: ended.startedAt, until: ended.endsAt } }, tx)
    return ended
  })
  await prepareChecks().catch((err) => console.error('Preparing the checks after a maintenance ended failed; the scheduler will retry.', err))
  return getBreakdown(row.id)
}

/** The worker withdraws their own report while it is still waiting for a decision. */
export async function cancelBreakdown(req: Request, id: string) {
  const [row] = await db
    .update(machineBreakdowns)
    .set({ status: 'CANCELLED' })
    .where(and(eq(machineBreakdowns.id, id), eq(machineBreakdowns.workerId, req.user!.id), eq(machineBreakdowns.status, 'PENDING')))
    .returning()
  if (!row) throw conflict('Only a report that is still waiting for your manager can be withdrawn.')
  await audit(req, 'CANCEL_BREAKDOWN', 'MachineBreakdown', row.id, { oldValue: { status: 'PENDING' }, newValue: { code: row.code, status: 'CANCELLED' } })
  return getBreakdown(row.id)
}

// ---------------------------------------------------------------------------- manager / admin

/**
 * Approves or rejects a report. The row is locked, so two managers deciding at once cannot both
 * succeed. Approved: the worker's unsubmitted checks on that machine in the period become EXCUSED
 * in the same transaction, and the audit entry lists them. `minutes`: maintenance only, how long it
 * may take, counted from the report.
 */
export async function decideBreakdown(req: Request, scope: DepartmentScope, id: string, approve: boolean, comment: string | null, minutes?: number) {
  const actor = req.user!
  const result = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(machineBreakdowns).where(eq(machineBreakdowns.id, id)).for('update')
    if (!row) throw notFound('Breakdown report')
    await assertWorkerInScope(scope, row.workerId)
    if (row.workerId === actor.id) throw forbidden('You cannot decide your own breakdown report.')
    if (row.status !== 'PENDING') {
      throw conflict(row.status === 'CANCELLED' ? 'The worker withdrew this report.' : `This report was already ${row.status === 'APPROVED' ? 'approved' : 'rejected'}.`)
    }
    const maintenance = row.kind === 'MAINTENANCE'
    // The reason is optional only where the decision speaks for itself: maintenance approved for a set time.
    if (!comment && !(approve && maintenance)) throw badRequest('Give the reason for your decision (at least 3 characters)')
    if (approve && maintenance && !minutes) {
      throw badRequest('Choose how long the maintenance may take. If you do not see this choice, close the app and open it again to update it.')
    }
    const status: BreakdownStatus = approve ? 'APPROVED' : 'REJECTED'
    // Never past the shift end, or past the moment the worker said the machine runs again (row.endsAt).
    const endsAt = approve && maintenance ? new Date(Math.min(row.endsAt.getTime(), floorMinute(row.startedAt).getTime() + minutes! * MINUTE)) : row.endsAt
    await tx
      .update(machineBreakdowns)
      .set({ status, endsAt, approvedMinutes: approve && maintenance ? minutes : null, decidedById: actor.id, decidedByName: actor.name, decidedAt: new Date(), decisionComment: comment })
      .where(eq(machineBreakdowns.id, id))
    const excused = approve
      ? await tx
          .update(qualityChecks)
          .set({ status: 'EXCUSED', breakdownId: id })
          .where(and(coveredBy(id), isNull(qualityChecks.submittedAt), inArray(qualityChecks.status, [...EXCUSABLE])))
          .returning({ code: qualityChecks.code })
      : []
    await audit(
      req,
      approve ? 'APPROVE_BREAKDOWN' : 'REJECT_BREAKDOWN',
      'MachineBreakdown',
      id,
      {
        oldValue: { status: 'PENDING' },
        newValue: { code: row.code, status, comment, ...(approve && maintenance ? { minutes } : {}), period: { from: row.startedAt, until: endsAt }, excusedChecks: excused.map((c) => c.code) }
      },
      tx
    )
    return { excused: excused.length }
  })
  // An excused check frees its schedule for the next one (after the period, when it is maintenance).
  if (result.excused) invalidateCheckGeneration()
  const dto = await getBreakdown(id)
  notifyWorker(dto).catch((err) => console.error(JSON.stringify({ event: 'breakdown_notify_failed', id, error: String(err) })))
  return { breakdown: dto, excused: result.excused }
}

// ---------------------------------------------------------------------------- notifications

/** Who may decide this worker's reports: Super Admin, Admins and HODs with the permission, and Managers of their department. */
async function approverIds(workerId: string) {
  const staff = await db
    .select({ id: users.id, role: users.role })
    .from(users)
    .where(and(inArray(users.role, ['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'HOD']), eq(users.isActive, true)))
  const result: string[] = []
  // Hierarchy: only the worker's own department manager(s), never another department's.
  const deptManagers = new Set((await departmentManagersOf(workerId)).map((m) => m.id))
  for (const u of staff) {
    if (u.id === workerId) continue
    if (u.role === 'MANAGER' && !deptManagers.has(u.id)) continue
    if (u.role === 'SUPER_ADMIN' || (await loadActions(u.id, u.role)).breakdowns.approve) result.push(u.id)
  }
  return result
}

async function notifyApprovers(b: BreakdownDto) {
  const ids = await approverIds(b.workerId)
  await Promise.all(
    ids.map((id) =>
      sendToUser(id, b.kind === 'MAINTENANCE' ? 'Machine in maintenance' : 'Machine breakdown reported', `${b.workerName} · ${b.machineName}: ${b.reason}. ${b.kind === 'MAINTENANCE' ? 'See the photo and set the time.' : 'Waiting for your approval.'}`, {
        type: 'BREAKDOWN_REPORTED',
        id: b.id
      }).catch(() => undefined)
    )
  )
}

async function notifyWorker(b: BreakdownDto) {
  const approved = b.status === 'APPROVED'
  const noun = b.kind === 'MAINTENANCE' ? 'Maintenance' : 'Breakdown'
  await sendToUser(
    b.workerId,
    `${noun} ${approved ? 'approved' : 'rejected'}`,
    approved
      ? b.kind === 'MAINTENANCE'
        ? `${b.machineName}: no tasks until ${formatLocalTime(b.endsAt)}.${b.decisionComment ? ` ${b.decisionComment}` : ''}`
        : `${b.machineName}: your checks until ${formatLocalTime(b.endsAt)} are excused.${b.decisionComment ? ` ${b.decisionComment}` : ''}`
      : `${b.machineName}: missed checks count as usual.${b.decisionComment ? ` ${b.decisionComment}` : ''}`,
    { type: 'BREAKDOWN_DECISION', id: b.id, status: b.status }
  )
}
