import type { Request } from 'express'
import { and, asc, eq, isNotNull, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../db/client'
import { activities, machines, qualityChecks } from '../db/schema'
import { audit } from '../lib/audit'
import { conflict, notFound } from '../lib/http'
import { formatDateTime } from './reportData'
import { sendToUser } from './notifications'

/**
 * The Super Admin marks a submitted check (Completed or Exception) as missed, e.g. a wrong photo sent
 * only for the score (routes/monitoring.ts). Its status becomes MISSED, so every score and report
 * counts it as missed. Everything the worker sent stays (readings, photos, submission time), which
 * also keeps it out of leave, breakdown and calendar changes: those only touch unsubmitted checks.
 * Schedules go on as they were. The worker gets a notification, and a popup in the app until they
 * close it. The undo puts the old status back and tells the worker.
 */

export const markMissedInput = z.object({ reason: z.string().trim().min(3, 'Write the reason (at least 3 letters)').max(300) })

type Check = typeof qualityChecks.$inferSelect

async function notifyWorker(check: Check, title: string, text: string, type: string) {
  if (!check.workerId) return
  try {
    const [activity] = await db.select({ name: activities.name }).from(activities).where(eq(activities.id, check.activityId))
    const [machine] = check.machineId ? await db.select({ name: machines.name }).from(machines).where(eq(machines.id, check.machineId)) : []
    const what = [activity?.name, machine?.name, formatDateTime(check.scheduledAt)].filter(Boolean).join(' · ')
    // No checkId in the data: tapping it opens the app (and its popup), not the closed check's form.
    await sendToUser(check.workerId, title, `${what}. ${text}`, { type, id: check.id })
  } catch (err) {
    // The check is already saved; the popup still tells the worker.
    console.error(`Could not notify the worker of ${check.code}: ${(err as Error).message}`)
  }
}

export async function markMissed(req: Request, id: string, reason: string) {
  const before = await db.transaction(async (tx) => {
    const [check] = await tx.select().from(qualityChecks).where(eq(qualityChecks.id, id)).for('update')
    if (!check) throw notFound('Quality check')
    if (check.status !== 'COMPLETED' && check.status !== 'EXCEPTION') throw conflict('Only a completed check or an exception can be marked as missed.')
    await tx
      .update(qualityChecks)
      .set({ status: 'MISSED', missedFromStatus: check.status, missedReason: reason, missedByName: req.user!.name, missedMarkedAt: new Date(), missedSeenAt: null })
      .where(eq(qualityChecks.id, id))
    await audit(
      req,
      'MARK_CHECK_MISSED',
      'QualityCheck',
      check.code,
      { oldValue: { checkId: id, status: check.status }, newValue: { checkId: id, status: 'MISSED', reason } },
      tx
    )
    return check
  })
  void notifyWorker(before, 'Task marked as missed', `Reason: ${reason}`, 'CHECK_MARKED_MISSED')
}

export async function undoMissed(req: Request, id: string) {
  const before = await db.transaction(async (tx) => {
    const [check] = await tx.select().from(qualityChecks).where(eq(qualityChecks.id, id)).for('update')
    if (!check) throw notFound('Quality check')
    if (check.status !== 'MISSED' || !check.missedFromStatus) throw conflict('This check was not marked as missed by the Super Admin.')
    await tx
      .update(qualityChecks)
      .set({ status: check.missedFromStatus, missedFromStatus: null, missedReason: null, missedByName: null, missedMarkedAt: null, missedSeenAt: null })
      .where(eq(qualityChecks.id, id))
    await audit(
      req,
      'UNDO_CHECK_MISSED',
      'QualityCheck',
      check.code,
      { oldValue: { checkId: id, status: 'MISSED', reason: check.missedReason }, newValue: { checkId: id, status: check.missedFromStatus } },
      tx
    )
    return check
  })
  void notifyWorker(
    before,
    'Missed task restored',
    `It counts as ${before.missedFromStatus === 'EXCEPTION' ? 'an exception' : 'completed'} again.`,
    'CHECK_MISSED_UNDONE'
  )
}

/** This worker's marked checks whose popup they have not closed yet, oldest first. */
export function unseenMissed(workerId: string) {
  return db
    .select({
      id: qualityChecks.id,
      code: qualityChecks.code,
      activityName: activities.name,
      machineName: machines.name,
      scheduledAt: qualityChecks.scheduledAt,
      reason: qualityChecks.missedReason,
      markedAt: qualityChecks.missedMarkedAt
    })
    .from(qualityChecks)
    .innerJoin(activities, eq(activities.id, qualityChecks.activityId))
    .leftJoin(machines, eq(machines.id, qualityChecks.machineId))
    .where(
      and(
        eq(qualityChecks.workerId, workerId),
        eq(qualityChecks.status, 'MISSED'),
        isNotNull(qualityChecks.missedMarkedAt),
        isNull(qualityChecks.missedSeenAt)
      )
    )
    .orderBy(asc(qualityChecks.missedMarkedAt))
    .limit(20)
}

/** The worker closed the popup. `markedAt` is the marking it showed: one made again later still shows. */
export async function missedSeen(workerId: string, id: string, markedAt: Date) {
  await db
    .update(qualityChecks)
    .set({ missedSeenAt: new Date() })
    .where(
      and(
        eq(qualityChecks.id, id),
        eq(qualityChecks.workerId, workerId),
        eq(qualityChecks.missedMarkedAt, markedAt),
        isNull(qualityChecks.missedSeenAt)
      )
    )
}
