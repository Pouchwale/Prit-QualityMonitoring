import { and, asc, eq, gt, inArray, ne, sql } from 'drizzle-orm'
import type { Request } from 'express'
import type { Transaction } from '../db/client'
import { activities, departments, qualityChecks, schedules, shifts, users } from '../db/schema'
import { audit } from '../lib/audit'

/**
 * A worker moved to another department (Workers & Users) gets that department's Check Schedules.
 *
 * The schedules are copied from a worker already in the new department: one on the same shift if
 * there is one, else the one with the most schedules. Each copy keeps the check type, machine (or
 * machine rotation), interval, mode and department, and takes the moved worker's own shift and its
 * times. A copy whose module (IPQC / QC) the worker does not do is left out; when none fits,
 * nothing changes.
 *
 * The worker's schedules of other departments are switched off, never deleted, so their history and
 * scores stay; their upcoming checks nobody was asked to do yet (PENDING, later than now) are removed,
 * as when a schedule is edited. Due, started, submitted, missed and exception checks stay.
 *
 * A department without a worker who has schedules there changes nothing: the worker keeps their
 * schedules and the caller says so, so the Admin sets them up in Check Schedules.
 *
 * Runs inside the transaction that saves the worker: the worker and the schedules change together.
 */
export interface DepartmentScheduleMove {
  /** The new department had no worker with schedules to copy: nothing changed. */
  noTemplate: boolean
  /** Whose schedules were copied. */
  copiedFrom: string | null
  copied: number
  /** Copies left out because the worker does not do that module (IPQC / QC). */
  skipped: number
  /** The worker's schedules of other departments that were switched off. */
  switchedOff: number
  removedUpcomingChecks: number
}

const none: DepartmentScheduleMove = { noTemplate: false, copiedFrom: null, copied: 0, skipped: 0, switchedOff: 0, removedUpcomingChecks: 0 }

export async function moveWorkerSchedulesToDepartment(
  tx: Transaction,
  req: Request,
  worker: { id: string; name: string; employeeId: string; role: string; shiftId: string | null; workerQualityRole: 'IPQC' | 'QC' | 'BOTH' },
  departmentId: string | null
): Promise<DepartmentScheduleMove> {
  if (!departmentId || worker.role !== 'WORKER') return none

  // A schedule's department: its own, else its check type's.
  const scheduleDept = sql<string | null>`coalesce(${schedules.departmentId}, ${activities.departmentId})`

  // Workers of the new department with active schedules there, same shift first, then the most schedules.
  const candidates = await tx
    .select({ id: users.id, name: users.name, employeeId: users.employeeId, n: sql<number>`count(*)::int` })
    .from(schedules)
    .innerJoin(users, eq(users.id, schedules.workerId))
    .innerJoin(activities, eq(activities.id, schedules.activityId))
    .where(
      and(
        eq(users.departmentId, departmentId),
        ne(users.id, worker.id),
        eq(users.role, 'WORKER'),
        eq(users.isActive, true),
        eq(users.isTestAccount, false),
        eq(schedules.isActive, true),
        eq(activities.isActive, true),
        sql`${scheduleDept} = ${departmentId}`
      )
    )
    .groupBy(users.id, users.name, users.employeeId, users.shiftId)
    .orderBy(
      sql`case when ${users.shiftId} is not distinct from ${worker.shiftId} then 0 else 1 end`,
      sql`count(*) desc`,
      asc(users.name)
    )
    .limit(1)
  const template = candidates[0]
  if (!template) return { ...none, noTemplate: true }

  const templateRows = await tx
    .select({ schedule: schedules })
    .from(schedules)
    .innerJoin(activities, eq(activities.id, schedules.activityId))
    .where(and(eq(schedules.workerId, template.id), eq(schedules.isActive, true), eq(activities.isActive, true), sql`${scheduleDept} = ${departmentId}`))
  const mine = await tx
    .select({ schedule: schedules, dept: scheduleDept })
    .from(schedules)
    .innerJoin(activities, eq(activities.id, schedules.activityId))
    .where(eq(schedules.workerId, worker.id))
    .for('update', { of: schedules })

  // Only the schedules of a module (IPQC / QC) the worker does. None fits: nothing changes.
  const fits = templateRows.filter(({ schedule: t }) => worker.workerQualityRole === 'BOTH' || worker.workerQualityRole === t.module)
  const skipped = templateRows.length - fits.length
  if (!fits.length) return { ...none, copiedFrom: template.name, skipped }

  const [shift] = worker.shiftId ? await tx.select().from(shifts).where(eq(shifts.id, worker.shiftId)) : []
  const now = new Date()
  const key = (s: { activityId: string; machineId: string | null }) => `${s.activityId}|${s.machineId ?? ''}`

  // Switch off the worker's schedules of other departments.
  const off = mine.filter((r) => r.schedule.isActive && r.dept !== departmentId).map((r) => r.schedule.id)
  if (off.length) await tx.update(schedules).set({ isActive: false, updatedAt: now }).where(inArray(schedules.id, off))
  const removed = off.length
    ? await tx
        .delete(qualityChecks)
        .where(and(inArray(qualityChecks.scheduleId, off), eq(qualityChecks.status, 'PENDING'), gt(qualityChecks.scheduledAt, now)))
        .returning({ id: qualityChecks.id })
    : []

  // Copy the template's schedules: an old schedule of the worker for the same check type and machine
  // is switched back on and updated instead of adding a second one.
  const byKey = new Map(mine.map((r) => [key(r.schedule), r.schedule]))
  let copied = 0
  const copiedRows: { activityId: string; machineId: string | null }[] = []
  for (const { schedule: t } of fits) {
    const values = {
      activityId: t.activityId,
      machineId: t.machineId,
      machineRotation: t.machineRotation,
      departmentId: t.departmentId ?? departmentId,
      module: t.module,
      intervalMinutes: t.intervalMinutes,
      mode: t.mode,
      shiftId: shift?.id ?? t.shiftId,
      startTime: shift?.startTime ?? t.startTime,
      endTime: shift?.endTime ?? t.endTime,
      isActive: true,
      // Slots of today that were already over are not created as Missed (check generator).
      updatedAt: now
    }
    const existing = byKey.get(key(t))
    if (existing) {
      await tx.update(schedules).set(values).where(eq(schedules.id, existing.id))
    } else {
      const [row] = await tx.insert(schedules).values({ ...values, workerId: worker.id }).returning({ id: schedules.id, activityId: schedules.activityId, machineId: schedules.machineId })
      byKey.set(key(row), { ...t, id: row.id })
    }
    copied++
    copiedRows.push({ activityId: t.activityId, machineId: t.machineId })
  }

  const [dept] = await tx.select({ name: departments.name }).from(departments).where(eq(departments.id, departmentId))
  await audit(
    req,
    'MOVE_WORKER_SCHEDULES',
    'User',
    worker.id,
    {
      oldValue: { worker: `${worker.name} (${worker.employeeId})`, switchedOffSchedules: off },
      newValue: {
        worker: `${worker.name} (${worker.employeeId})`,
        department: dept?.name,
        copiedFrom: `${template.name} (${template.employeeId})`,
        schedules: copiedRows,
        skipped,
        removedUpcomingChecks: removed.length
      }
    },
    tx
  )
  console.log(JSON.stringify({ event: 'worker_department_schedules', workerId: worker.id, department: dept?.name, copiedFrom: template.id, copied, skipped, switchedOff: off.length }))
  return { noTemplate: false, copiedFrom: template.name, copied, skipped, switchedOff: off.length, removedUpcomingChecks: removed.length }
}
