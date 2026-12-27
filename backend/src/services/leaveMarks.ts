import { and, eq, gte, inArray, lte, notInArray } from 'drizzle-orm'
import { db } from '../db/client'
import { leaveRequests, leaveTypes } from '../db/schema'
import { addDays, dateKey, parseDateKey } from '../lib/time'

/** A worker's approved leave inside a report period, as the reports show it. */
export interface LeaveMark {
  /** Leave days inside the period (a half day counts 0.5). */
  days: number
  /** "Leave", "Half-day leave" or "Leave, 3 days". */
  label: string
}

/**
 * Approved leave of each worker between two plant dates (inclusive, YYYY-MM-DD), for the score
 * reports and the daily email: a worker on leave is marked "Leave" instead of looking idle. Late Entry
 * and Early Exit (Time Off and Machine Change too) are not days off and are left out. Kept apart from services/leave.ts so the report
 * services can use it without importing the whole leave module.
 */
export async function approvedLeaveIn(fromKey: string, toKey: string, workerIds?: string[] | null): Promise<Map<string, LeaveMark>> {
  const marks = new Map<string, LeaveMark>()
  if (workerIds && !workerIds.length) return marks
  const rows = await db
    .select({ workerId: leaveRequests.workerId, start: leaveRequests.startDate, end: leaveRequests.endDate, dayPart: leaveRequests.dayPart })
    .from(leaveRequests)
    .innerJoin(leaveTypes, eq(leaveTypes.id, leaveRequests.leaveTypeId))
    .where(
      and(
        eq(leaveRequests.status, 'APPROVED'),
        lte(leaveRequests.startDate, toKey),
        gte(leaveRequests.endDate, fromKey),
        notInArray(leaveTypes.kind, ['LATE_ENTRY', 'EARLY_EXIT', 'TIME_OFF', 'MACHINE_CHANGE']),
        workerIds ? inArray(leaveRequests.workerId, workerIds) : undefined
      )
    )
  const days = new Map<string, number>()
  for (const r of rows) {
    const first = r.start > fromKey ? r.start : fromKey
    const last = r.end < toKey ? r.end : toKey
    const each = r.dayPart === 'FULL' ? 1 : 0.5
    for (let d = parseDateKey(first); dateKey(d) <= last; d = addDays(d, 1)) days.set(r.workerId, (days.get(r.workerId) ?? 0) + each)
  }
  for (const [workerId, n] of days) {
    marks.set(workerId, { days: n, label: n === 0.5 ? 'Half-day leave' : n === 1 ? 'Leave' : `Leave, ${n} days` })
  }
  return marks
}
