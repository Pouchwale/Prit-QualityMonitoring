import { and, eq, gte, inArray, isNull, sql } from 'drizzle-orm'
import type { Request } from 'express'
import { db } from '../db/client'
import { auditLogs, departments, qualityChecks, settings, shifts, users } from '../db/schema'
import { audit } from '../lib/audit'
import { addDays, atTime, dateKey, startOfDay, weekdayOf } from '../lib/time'
import { invalidateCheckGeneration } from './checkGenerator'
import { ownWeeklyOffWorkers } from './dayOffs'
import { workerDayPlans } from './leave'
import { closureOn } from './plantCalendar'
import { syncWorkerSchedules } from './workerScheduleSync'

/**
 * Every Friday the workers of QC (Pouch) and QC (Lamination) change shift by themselves: Shift A
 * becomes Shift B and Shift B becomes Shift A (index.ts tick). Their Check Schedules move along, as
 * when the shift is changed in Workers & Users. Workers on any other shift are left alone.
 *
 * It happens at Friday 00:00, as the plant is closed on Thursday. When a worker's Thursday was a
 * working day, its night shift runs until Friday morning, so that worker changes when it ends.
 * A server that was off at that time catches up at its next start. When everyone is done the Friday
 * is closed (settings), so a shift set by hand or a worker added later in the week stays as it is.
 */
const DEPARTMENT_CODES = ['POUCH', 'LAMINATION']
const DAY_CODE = 'SHIFT-A'
const NIGHT_CODE = 'SHIFT-B'
/** The change of 1 January 2027 was made by hand. */
const FIRST_FRIDAY = '2027-01-08'
const FRIDAY = 5
const ACTION = 'AUTO_SHIFT_CHANGE'
const SETTINGS_KEY = 'fridayShiftChange'

/** The scheduler has no signed-in user: this name goes to the audit log. */
const SYSTEM = { user: { name: 'System', employeeId: 'Friday shift change', role: 'SYSTEM' } } as unknown as Request

export async function changeFridayShifts(now = new Date()) {
  const friday = addDays(startOfDay(now), -((weekdayOf(now) - FRIDAY + 7) % 7))
  const key = dateKey(friday)
  if (key < FIRST_FRIDAY) return 0
  const [last] = await db.select().from(settings).where(eq(settings.key, SETTINGS_KEY))
  if ((last?.value as { done?: string } | undefined)?.done === key) return 0

  const workers = await db
    .select({ id: users.id, name: users.name, employeeId: users.employeeId })
    .from(users)
    .innerJoin(departments, eq(departments.id, users.departmentId))
    .where(and(eq(users.role, 'WORKER'), eq(users.isActive, true), inArray(departments.code, DEPARTMENT_CODES)))
  const done = await db
    .select({ id: auditLogs.entityId })
    .from(auditLogs)
    .where(and(eq(auditLogs.action, ACTION), sql`${auditLogs.newValue}->>'friday' = ${key}`))
  const waiting = workers.filter((w) => !done.some((d) => d.id === w.id))

  const pair = await db.select().from(shifts).where(and(inArray(shifts.code, [DAY_CODE, NIGHT_CODE]), eq(shifts.isActive, true)))
  const day = pair.find((s) => s.code === DAY_CODE)
  const night = pair.find((s) => s.code === NIGHT_CODE)
  if (!day || !night) return 0

  const thursday = addDays(friday, -1)
  const [closure, ownWeekly, plans] = await Promise.all([
    closureOn(thursday),
    ownWeeklyOffWorkers(),
    workerDayPlans(waiting.map((w) => w.id), dateKey(thursday), dateKey(thursday))
  ])

  let changed = 0
  let open = 0
  for (const w of waiting) {
    const workedThursday = !closure || (closure.weeklyOff && ownWeekly.has(w.id)) || !!plans.get(w.id)?.get(dateKey(thursday))?.onDuty
    const due = workedThursday ? atTime(friday, night.endTime) : friday
    if (now < due) {
      open++
      continue
    }
    // Late by a day or more (the server was off): only from now on, nothing of the days before.
    const from = dateKey(now) === key ? due : now
    try {
      const moved = await db.transaction(async (tx) => {
        const [current] = await tx.select({ shiftId: users.shiftId }).from(users).where(eq(users.id, w.id)).for('update')
        const old = current?.shiftId === day.id ? day : current?.shiftId === night.id ? night : null
        if (!old) return false
        const next = old === day ? night : day
        // Tasks of the old shift already made for after the change, when nobody worked on them.
        const removed = await tx
          .delete(qualityChecks)
          .where(
            and(
              eq(qualityChecks.workerId, w.id),
              eq(qualityChecks.shiftId, old.id),
              eq(qualityChecks.kind, 'SCHEDULED'),
              isNull(qualityChecks.jobId),
              isNull(qualityChecks.submittedAt),
              inArray(qualityChecks.status, ['PENDING', 'DUE', 'MISSED']),
              gte(qualityChecks.scheduledAt, from)
            )
          )
          .returning({ code: qualityChecks.code })
        await tx.update(users).set({ shiftId: next.id }).where(eq(users.id, w.id))
        const { schedules } = await syncWorkerSchedules(tx, SYSTEM, w, next.id, { keepChecks: true, slotsFrom: from })
        await audit(
          SYSTEM,
          ACTION,
          'User',
          w.id,
          {
            oldValue: { shiftId: old.id, shift: old.name },
            newValue: { worker: `${w.name} (${w.employeeId})`, shiftId: next.id, shift: next.name, friday: key, schedulesMoved: schedules, removedCheckCodes: removed.map((r) => r.code) }
          },
          tx
        )
        return true
      })
      if (moved) changed++
    } catch (err) {
      // One worker's problem never holds the others; it is tried again until Friday is over.
      if (dateKey(now) === key) open++
      console.error(JSON.stringify({ event: 'friday_shift_change_failed', workerId: w.id, error: err instanceof Error ? err.message : String(err) }))
    }
  }
  if (!open) {
    const value = { done: key }
    await db.insert(settings).values({ key: SETTINGS_KEY, value }).onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: now } })
  }
  if (changed) invalidateCheckGeneration()
  return changed
}
