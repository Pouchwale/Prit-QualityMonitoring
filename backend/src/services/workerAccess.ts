import { and, eq, inArray, isNull, or } from 'drizzle-orm'
import { db, type Transaction } from '../db/client'
import { qualityChecks, users } from '../db/schema'

/**
 * Tasks follow the worker's access (Workers & Users): an account that is disabled, or whose mobile
 * app access is off, has no tasks.
 *
 * Access off: no new tasks are made (check generator, job interval checks), and the tasks still
 * waiting (Pending or Due, nothing submitted) are removed as on approved leave, so they never become
 * Missed. Completed, Exception, Missed and Excused tasks are kept, and so are the worker's Check
 * Schedules. A job's start and end checks stay: the job waits for them until it is handed over.
 *
 * Access on again: the same schedules make tasks from that moment (users.access_since); no task,
 * and so nothing Missed, is made for the time the access was off. Schedules paused by hand stay paused.
 */
export const hasAccess = (u: { isActive: boolean; appAccess: boolean }) => u.isActive && u.appAccess

/** SQL: the account cannot sign in to the worker app. */
export const accessOff = or(eq(users.isActive, false), eq(users.appAccess, false))!

/** Removes the waiting tasks of workers whose access is off (one worker, or all). Safe to repeat. */
export async function removeBlockedChecks(tx: Transaction | typeof db = db, workerId?: string) {
  const removed = await tx
    .delete(qualityChecks)
    .where(
      and(
        inArray(qualityChecks.workerId, tx.select({ id: users.id }).from(users).where(and(accessOff, workerId ? eq(users.id, workerId) : undefined))),
        inArray(qualityChecks.status, ['PENDING', 'DUE']),
        inArray(qualityChecks.kind, ['SCHEDULED', 'JOB_INTERVAL']),
        isNull(qualityChecks.submittedAt)
      )
    )
    .returning({ code: qualityChecks.code })
  return removed.map((r) => r.code)
}
