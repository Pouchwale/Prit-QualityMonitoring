import { and, eq, gte, inArray, isNotNull, isNull } from 'drizzle-orm'
import type { Request } from 'express'
import { db, type Transaction } from '../db/client'
import { qualityChecks, schedules, shifts, users } from '../db/schema'
import { audit } from '../lib/audit'
import { HttpError } from '../lib/http'
import { addDays, atTime, formatLocalTime, startOfDay } from '../lib/time'
import { invalidateCheckGeneration } from './checkGenerator'
import { syncWorkerSchedules } from './workerScheduleSync'
import { shiftBlocksAt } from './workerShifts'

/**
 * The shift a worker picks at sign-in, once per day.
 *
 * Until the worker signs in, their checks are made from the shift saved on their account. When they
 * pick a shift:
 *  - it becomes their saved shift (also for the next days, until they pick again) and their Check
 *    Schedules move to it;
 *  - today's checks of the shift they leave are deleted when nobody worked on them (Pending, Due,
 *    Missed): those of the old shift's run that started today, from its start onwards. Submitted,
 *    started and exception checks, job checks and every earlier day's checks are never touched;
 *  - the new shift's checks start at its start time, also when the worker signs in late (slots
 *    already past their grace are Missed);
 *  - the pick is fixed until the later of the picked shift's end and the next midnight: sign-ins
 *    before then skip the picker and keep that shift. Picking the saved shift again counts too.
 */

/** Until when a pick made at `at` for this shift occurrence is fixed. */
export function choiceLockedUntil(blockEnd: Date, at: Date) {
  const midnight = startOfDay(addDays(at, 1))
  return blockEnd > midnight ? blockEnd : midnight
}

/** Whether the worker already picked a shift that is still fixed at `at`. */
export const choiceLocked = (lockedUntil: Date | null | undefined, at = new Date()) => !!lockedUntil && lockedUntil > at

/** "You already chose your shift (Shift B) today. You can choose again after 1:00 AM." */
export function lockedMessage(shiftName: string | null, lockedUntil: Date) {
  return `You already chose your shift${shiftName ? ` (${shiftName})` : ''}. You can choose a shift again after ${formatLocalTime(lockedUntil)}.`
}

/**
 * Deletes today's not-worked checks (Pending, Due, Missed) of the shifts the worker leaves: for each
 * old shift, from the start of its run that began today. Returns the deleted check codes.
 */
async function removeTodayOldShiftChecks(tx: Transaction, workerId: string, oldShiftIds: string[], at: Date) {
  if (!oldShiftIds.length) return []
  const oldShifts = await tx.select({ id: shifts.id, startTime: shifts.startTime }).from(shifts).where(inArray(shifts.id, oldShiftIds))
  const today = startOfDay(at)
  const removed: string[] = []
  for (const old of oldShifts) {
    const rows = await tx
      .delete(qualityChecks)
      .where(
        and(
          eq(qualityChecks.workerId, workerId),
          eq(qualityChecks.shiftId, old.id),
          eq(qualityChecks.kind, 'SCHEDULED'),
          isNull(qualityChecks.jobId),
          isNull(qualityChecks.submittedAt),
          inArray(qualityChecks.status, ['PENDING', 'DUE', 'MISSED']),
          gte(qualityChecks.scheduledAt, atTime(today, old.startTime))
        )
      )
      .returning({ code: qualityChecks.code })
    removed.push(...rows.map((r) => r.code))
  }
  return removed
}

/** Saves the shift the worker picked at sign-in (see above), all or nothing. */
export async function applyShiftChoice(req: Request, worker: typeof users.$inferSelect, shiftId: string, at = new Date()) {
  const [shift] = await db.select().from(shifts).where(and(eq(shifts.id, shiftId), eq(shifts.isActive, true)))
  if (!shift) throw new HttpError(409, 'That shift cannot be chosen now. Please choose another.', 'SHIFT_NOT_OPEN')
  const { current, next } = shiftBlocksAt([shift], at)
  const block = current ?? next
  if (!block) throw new HttpError(409, 'That shift cannot be chosen now. Please choose another.', 'SHIFT_NOT_OPEN')
  const lockedUntil = choiceLockedUntil(block.end, at)

  try {
    await db.transaction(async (tx) => {
      let removed: string[] = []
      let moved = 0
      if (worker.shiftId !== shiftId) {
        // The shifts the worker leaves: the saved one and those their schedules were on.
        const scheduleShifts = await tx
          .select({ shiftId: schedules.shiftId })
          .from(schedules)
          .where(and(eq(schedules.workerId, worker.id), isNotNull(schedules.shiftId)))
        const oldShiftIds = [...new Set([worker.shiftId, ...scheduleShifts.map((s) => s.shiftId)])].filter((id): id is string => !!id && id !== shiftId)
        removed = await removeTodayOldShiftChecks(tx, worker.id, oldShiftIds, at)
        await tx.update(users).set({ shiftId }).where(eq(users.id, worker.id))
        // Slots of the new shift count from its start (a late sign-in still gets them), but never from
        // before today: a night shift picked after midnight adds nothing to the previous day.
        const today = startOfDay(at)
        const slotsFrom = block.start >= at ? at : block.start > today ? block.start : today
        moved = (await syncWorkerSchedules(tx, req, worker, shiftId, { keepChecks: true, slotsFrom })).schedules
      }
      await tx.update(users).set({ shiftChoiceLockedUntil: lockedUntil }).where(eq(users.id, worker.id))
      await audit(
        req,
        'SELECT_SHIFT_AT_LOGIN',
        'User',
        worker.id,
        {
          oldValue: { shiftId: worker.shiftId },
          newValue: { shiftId, shift: shift.name, lockedUntil: lockedUntil.toISOString(), schedulesMoved: moved, removedChecks: removed.length, removedCheckCodes: removed }
        },
        tx
      )
    })
  } catch (err) {
    if (err instanceof HttpError && err.status === 409) {
      throw new HttpError(409, 'Your checks could not be moved to this shift. Choose your previous shift or ask your supervisor.', 'SHIFT_CHOICE_FAILED')
    }
    throw err
  }
  invalidateCheckGeneration()
}
