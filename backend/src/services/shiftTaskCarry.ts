import { and, asc, eq, gte, inArray, isNull, lt, lte } from 'drizzle-orm'
import type { Request } from 'express'
import type { Transaction } from '../db/client'
import { qualityChecks, shifts } from '../db/schema'
import { audit } from '../lib/audit'
import { MINUTE, addDays, atTime, dateKey, startOfDay } from '../lib/time'
import { workerDayPlans } from './leave'
import { machineOffBetween } from './plantCalendar'
import { ownWeeklyOffWorkers } from './dayOffs'

/** Only the shift just worked: Missed checks older than this are history and stay as they are. */
const CARRY_AFTER_SHIFT_MS = 12 * 60 * MINUTE
/** A shift about to end is too short to take over tasks: they go to its next occurrence. */
const MIN_TARGET_MS = 30 * MINUTE

type ShiftTimes = { startTime: string; endTime: string }

const occurrenceOn = (day: Date, shift: ShiftTimes) => {
  const start = atTime(day, shift.startTime)
  let end = atTime(day, shift.endTime)
  if (end <= start) end = addDays(end, 1)
  return { start, end }
}

/**
 * A worker chose another shift at sign-in: the Pending and Missed checks left from the shift they
 * were on move to the new one, open for its whole length. Each stays the same check, off the rolling
 * schedule (which allows one open check), so the new shift's regular checks still start on time.
 * Submitted and started checks, job checks and older history are never touched. Runs inside the
 * transaction that saves the shift. Returns how many checks moved.
 */
export async function moveRemainingChecks(tx: Transaction, req: Request, workerId: string, fromShiftId: string | null, toShiftId: string, at = new Date()) {
  if (!fromShiftId || fromShiftId === toShiftId) return 0
  const rows = await tx.select().from(shifts).where(inArray(shifts.id, [fromShiftId, toShiftId]))
  const from = rows.find((s) => s.id === fromShiftId)
  const to = rows.find((s) => s.id === toShiftId)
  if (!from || !to) return 0

  // The previous shift's latest occurrence: running now, or ended a short while ago.
  const today = startOfDay(at)
  const last = [occurrenceOn(today, from), occurrenceOn(addDays(today, -1), from)].find((o) => o.start <= at)
  if (!last || at.getTime() - last.end.getTime() > CARRY_AFTER_SHIFT_MS) return 0

  const tasks = await tx
    .select({ id: qualityChecks.id, code: qualityChecks.code, machineId: qualityChecks.machineId })
    .from(qualityChecks)
    .where(
      and(
        eq(qualityChecks.workerId, workerId),
        eq(qualityChecks.shiftId, from.id),
        eq(qualityChecks.kind, 'SCHEDULED'),
        isNull(qualityChecks.jobId),
        isNull(qualityChecks.submittedAt),
        inArray(qualityChecks.status, ['PENDING', 'DUE', 'MISSED']),
        gte(qualityChecks.scheduledAt, last.start),
        lt(qualityChecks.scheduledAt, last.end),
        lte(qualityChecks.scheduledAt, at)
      )
    )
    .orderBy(asc(qualityChecks.scheduledAt))
    .for('update')
  if (!tasks.length) return 0

  const lastDay = addDays(today, 8)
  const [machineOff, plans, ownWeekly] = await Promise.all([machineOffBetween(today, lastDay), workerDayPlans([workerId], dateKey(addDays(today, -1)), dateKey(lastDay)), ownWeeklyOffWorkers()])
  const dayPlans = plans.get(workerId)
  // A department with its own weekly day off works on the plant's weekly off (services/dayOffs.ts).
  const worksWeeklyOff = ownWeekly.has(workerId)
  /** The new shift's first occurrence this machine runs on, with enough time left. */
  const targetFor = (machineId: string | null) => {
    for (let i = -1; i <= 8; i++) {
      const day = addDays(today, i)
      const key = dateKey(day)
      const o = occurrenceOn(day, to)
      if (o.end.getTime() - at.getTime() < MIN_TARGET_MS || machineOff(machineId, key, undefined, worksWeeklyOff, (k) => !!dayPlans?.get(k)?.onDuty) || dayPlans?.get(key)?.leave || dayPlans?.get(key)?.shift) continue
      return { scheduledAt: o.start > at ? o.start : at, windowEndsAt: o.end }
    }
    return null
  }

  const moved: string[] = []
  for (const task of tasks) {
    const target = targetFor(task.machineId)
    if (!target) continue
    await tx
      .update(qualityChecks)
      .set({
        ...target,
        scheduleId: null,
        shiftId: to.id,
        status: target.scheduledAt <= at ? 'DUE' : 'PENDING',
        // One alert for the batch, not one per moved check.
        notifiedAt: moved.length ? at : null
      })
      .where(eq(qualityChecks.id, task.id))
    moved.push(task.code)
  }
  if (moved.length) {
    await audit(req, 'MOVE_TASKS_ON_SHIFT_CHANGE', 'User', workerId, { oldValue: { shift: from.name, checks: moved }, newValue: { shift: to.name, moved: moved.length } }, tx)
  }
  return moved.length
}
