import { and, asc, eq, gte, inArray, isNotNull, lte } from 'drizzle-orm'
import { db } from '../db/client'
import { dayOffs, departments, leaveRequests, leaveTypes, qualityChecks, users } from '../db/schema'
import { addDays, dateKey, parseDateKey, weekdayOf } from '../lib/time'
import { badRequest, notFound } from '../lib/http'
import { WEEKDAY_NAMES } from './weeklyRules'

/**
 * Department and worker day offs (Plant Calendar → Day Offs), on top of the plant-wide calendar.
 *
 *  - A department's own weekly day off REPLACES the plant's weekly closure for that department's
 *    workers: on the plant's weekly off (Thursday) they work as on any open day, and on their own
 *    weekday they are off. Holidays, shutdowns and other calendar entries still close everyone.
 *  - A worker's weekly day off (every week on a weekday) or one-off date (one day).
 * The department is the worker's own (Workers & Users). A day off works exactly like a full day of
 * approved leave (services/leave.ts workerDayPlans): no tasks are made, none is Missed, no due alerts
 * or shift sign-in reminders, and the score is not affected. Submitted records are never touched.
 */

export type DayOffKind = (typeof dayOffs.kind.enumValues)[number]

export interface DayOffDto {
  id: string
  kind: DayOffKind
  departmentId: string | null
  departmentName: string | null
  workerId: string | null
  workerName: string | null
  workerEmployeeId: string | null
  weekday: number | null
  weekdayName: string | null
  date: string | null
  note: string | null
  createdAt: string
}

/** Every day off, or those of these departments (their own rules and their workers'). */
export async function listDayOffs(departmentIds: string[] | null): Promise<DayOffDto[]> {
  const rows = await db
    .select({ d: dayOffs, departmentName: departments.name, workerName: users.name, workerEmployeeId: users.employeeId, workerDepartmentId: users.departmentId })
    .from(dayOffs)
    .leftJoin(users, eq(users.id, dayOffs.workerId))
    .leftJoin(departments, eq(departments.id, dayOffs.departmentId))
    .orderBy(asc(dayOffs.kind), asc(dayOffs.weekday), asc(dayOffs.date))
  return rows
    .filter((r) => !departmentIds || departmentIds.includes(r.d.departmentId ?? r.workerDepartmentId ?? ''))
    .map((r) => ({
      id: r.d.id,
      kind: r.d.kind,
      departmentId: r.d.departmentId,
      departmentName: r.departmentName,
      workerId: r.d.workerId,
      workerName: r.workerName,
      workerEmployeeId: r.workerEmployeeId,
      weekday: r.d.weekday,
      weekdayName: r.d.weekday === null ? null : WEEKDAY_NAMES[r.d.weekday],
      date: r.d.date,
      note: r.d.note,
      createdAt: r.d.createdAt.toISOString()
    }))
}

export interface DayOffInput {
  kind: DayOffKind
  departmentId?: string | null
  workerId?: string | null
  weekday?: number | null
  date?: string | null
  note?: string | null
}

/**
 * Adds a day off. `allowedDepartments` null: any department (Admins); otherwise the account's own
 * departments only (a department Manager), for the department itself or one of its workers.
 */
export async function createDayOff(input: DayOffInput, userId: string, allowedDepartments: string[] | null) {
  const note = input.note?.trim() || null
  if (input.kind === 'DEPARTMENT_WEEKLY') {
    if (!input.departmentId) throw badRequest('Choose a department')
    if (input.weekday == null) throw badRequest('Choose the weekday')
    if (allowedDepartments && !allowedDepartments.includes(input.departmentId)) throw badRequest('You can set day offs for your own department only')
    const [dept] = await db.select({ id: departments.id }).from(departments).where(eq(departments.id, input.departmentId))
    if (!dept) throw notFound('Department')
    const same = await db
      .select({ id: dayOffs.id })
      .from(dayOffs)
      .where(and(eq(dayOffs.kind, 'DEPARTMENT_WEEKLY'), eq(dayOffs.departmentId, input.departmentId), eq(dayOffs.weekday, input.weekday)))
    if (same.length) throw badRequest(`This department is already off every ${WEEKDAY_NAMES[input.weekday]}`)
  } else {
    if (!input.workerId) throw badRequest('Choose a worker')
    const [worker] = await db.select({ id: users.id, role: users.role, departmentId: users.departmentId }).from(users).where(eq(users.id, input.workerId))
    if (!worker || worker.role !== 'WORKER') throw notFound('Worker')
    if (allowedDepartments && !allowedDepartments.includes(worker.departmentId ?? '')) throw badRequest('You can set day offs for the workers of your own department only')
    if (input.kind === 'WORKER_WEEKLY') {
      if (input.weekday == null) throw badRequest('Choose the weekday')
      const same = await db
        .select({ id: dayOffs.id })
        .from(dayOffs)
        .where(and(eq(dayOffs.kind, 'WORKER_WEEKLY'), eq(dayOffs.workerId, input.workerId), eq(dayOffs.weekday, input.weekday)))
      if (same.length) throw badRequest(`This worker is already off every ${WEEKDAY_NAMES[input.weekday]}`)
    } else {
      if (!input.date || !/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw badRequest('Choose the date')
      if (input.date < dateKey(new Date())) throw badRequest('Choose today or a later date')
      const same = await db
        .select({ id: dayOffs.id })
        .from(dayOffs)
        .where(and(eq(dayOffs.kind, 'WORKER_DATE'), eq(dayOffs.workerId, input.workerId), eq(dayOffs.date, input.date)))
      if (same.length) throw badRequest('This worker already has that day off')
    }
  }
  const [row] = await db
    .insert(dayOffs)
    .values({
      kind: input.kind,
      departmentId: input.kind === 'DEPARTMENT_WEEKLY' ? input.departmentId! : null,
      workerId: input.kind === 'DEPARTMENT_WEEKLY' ? null : input.workerId!,
      weekday: input.kind === 'WORKER_DATE' ? null : input.weekday!,
      date: input.kind === 'WORKER_DATE' ? input.date! : null,
      note,
      createdById: userId
    })
    .returning()
  return row
}

/** Removes a day off (same department rule as adding). Returns the removed row. */
export async function deleteDayOff(id: string, allowedDepartments: string[] | null) {
  const [row] = await db
    .select({ d: dayOffs, workerDepartmentId: users.departmentId })
    .from(dayOffs)
    .leftJoin(users, eq(users.id, dayOffs.workerId))
    .where(eq(dayOffs.id, id))
  if (!row) throw notFound('Day off')
  if (allowedDepartments && !allowedDepartments.includes(row.d.departmentId ?? row.workerDepartmentId ?? '')) {
    throw badRequest('You can change day offs for your own department only')
  }
  await db.delete(dayOffs).where(eq(dayOffs.id, id))
  return row.d
}

// ---------------------------------------------------------------------------- Used by the scheduler

/**
 * Each worker's day offs between two dates (inclusive), with why: Map<workerId, Map<YYYY-MM-DD, label>>.
 * `workerIds` null: every worker.
 */
export async function workerDayOffs(workerIds: string[] | null, fromKey: string, toKey: string) {
  const result = new Map<string, Map<string, string>>()
  if (workerIds && !workerIds.length) return result
  const rules = await db.select().from(dayOffs)
  if (!rules.length) return result
  const deptRules = rules.filter((r) => r.kind === 'DEPARTMENT_WEEKLY')
  const deptIds = [...new Set(deptRules.map((r) => r.departmentId!))]
  const deptWorkers = deptIds.length
    ? await db
        .select({ id: users.id, departmentId: users.departmentId })
        .from(users)
        .where(and(eq(users.role, 'WORKER'), inArray(users.departmentId, deptIds), workerIds ? inArray(users.id, workerIds) : undefined))
    : []
  const add = (workerId: string, key: string, label: string) => {
    if (workerIds && !workerIds.includes(workerId)) return
    let m = result.get(workerId)
    if (!m) result.set(workerId, (m = new Map()))
    if (!m.has(key)) m.set(key, label)
  }
  for (let d = parseDateKey(fromKey); dateKey(d) <= toKey; d = addDays(d, 1)) {
    const key = dateKey(d)
    const wd = weekdayOf(d)
    for (const r of deptRules) {
      if (r.weekday !== wd) continue
      for (const w of deptWorkers) if (w.departmentId === r.departmentId) add(w.id, key, `Department Weekly Off (${WEEKDAY_NAMES[wd]})`)
    }
    for (const r of rules) {
      if (r.kind === 'WORKER_WEEKLY' && r.weekday === wd) add(r.workerId!, key, `Weekly Off (${WEEKDAY_NAMES[wd]})`)
      if (r.kind === 'WORKER_DATE' && r.date === key) add(r.workerId!, key, 'Day Off')
    }
  }
  return result
}

/**
 * Approved On Duty days (worker app → Leave, services/leave.ts) touching a range, as
 * "workerId|YYYY-MM-DD": the worker works that date although it is their day off.
 */
export async function onDutyDays(fromKey: string, toKey: string): Promise<Set<string>> {
  const rows = await db
    .select({ workerId: leaveRequests.workerId, startDate: leaveRequests.startDate, endDate: leaveRequests.endDate })
    .from(leaveRequests)
    .innerJoin(leaveTypes, and(eq(leaveTypes.id, leaveRequests.leaveTypeId), eq(leaveTypes.kind, 'ON_DUTY')))
    .where(and(eq(leaveRequests.status, 'APPROVED'), lte(leaveRequests.startDate, toKey), gte(leaveRequests.endDate, fromKey)))
  const set = new Set<string>()
  for (const r of rows) {
    for (let d = parseDateKey(r.startDate < fromKey ? fromKey : r.startDate); dateKey(d) <= (r.endDate > toKey ? toKey : r.endDate); d = addDays(d, 1)) {
      set.add(`${r.workerId}|${dateKey(d)}`)
    }
  }
  return set
}

/** `onDutyOn` for one worker (for plantCalendar.machineOffFn). */
export const onDutyFor = (days: Set<string>, workerId: string | null | undefined) => (key: string) => !!workerId && days.has(`${workerId}|${key}`)

/**
 * Workers whose department has its own weekly day off: the plant's weekly closure does not apply
 * to them (they work on it). Holidays and other calendar entries still do.
 */
export async function ownWeeklyOffWorkers(): Promise<Set<string>> {
  const rows = await db
    .selectDistinct({ id: users.id })
    .from(users)
    .innerJoin(dayOffs, and(eq(dayOffs.kind, 'DEPARTMENT_WEEKLY'), eq(dayOffs.departmentId, users.departmentId)))
    .where(and(eq(users.role, 'WORKER'), isNotNull(users.departmentId)))
  return new Set(rows.map((r) => r.id))
}

/**
 * After a day off is added: the affected workers' tasks not yet started (pending or due) from today
 * on are removed, so the scheduler makes them again under the new rule (none on the day off; on the
 * plant's weekly off for a department with its own). Started and submitted tasks stay.
 */
export async function replanAfterDayOffChange(change: { departmentId: string | null; workerId: string | null }) {
  const workerIds = change.workerId
    ? [change.workerId]
    : change.departmentId
      ? (await db.select({ id: users.id }).from(users).where(and(eq(users.role, 'WORKER'), eq(users.departmentId, change.departmentId)))).map((r) => r.id)
      : []
  if (!workerIds.length) return 0
  const today = parseDateKey(dateKey(new Date()))
  // As leave approval does (services/leave.ts replanChecks): only tasks not started, from today on.
  const removed = await db
    .delete(qualityChecks)
    .where(and(inArray(qualityChecks.workerId, workerIds), inArray(qualityChecks.status, ['PENDING', 'DUE']), gte(qualityChecks.scheduledAt, today)))
    .returning({ id: qualityChecks.id })
  return removed.length
}
