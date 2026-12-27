import { and, desc, eq, exists, gte, inArray, lt, lte, or, sql, type SQL } from 'drizzle-orm'
import { db } from '../db/client'
import { activities, departments, jobs, machines, qualityChecks, shifts, users } from '../db/schema'
import { checkScopeWhere, departmentScope, scopedWorkerIds, workerScopeWhere, type DepartmentScope } from './departmentScope'
import { PLANT_TIMEZONE, addDays, dateKey, localParts, startOfDay, weekdayOf } from '../lib/time'
import { notTestAccount } from './testAccounts'
import { groupTasks, taskKey, taskState } from './rounds'

/**
 * Worker performance: how many checks a worker was given, how many they did, and the score that
 * follows. Nothing here changes how checks are created, assigned or submitted: it only reads them.
 *
 *   counted  = checks whose time is over: submitted, an exception, Missed, or past their window
 *   done     = completed + exceptions (an exception is a reasoned "could not do it", not a miss)
 *   score    = done / counted as a percentage, minus 100   (8 of 10 done = 80%, score -20)
 *
 * A Pouch or Lamination round over all its machines is one task: done when every machine is, missed
 * when any machine is (services/rounds.ts). Everything below counts tasks, not single checks.
 *
 * A check still open inside its window is not counted yet, so a worker is never marked down during
 * a shift for a check that is not due or still has time left.
 *
 * Everyone who may see performance sees every worker of every department. The department filter
 * is the department of the work, recorded on each check (quality_checks.department_id), not the
 * department on the worker's account: a worker who does Label and Pouch work is counted under
 * Label for their Label checks and under Pouch for their Pouch checks.
 */

/** What this user may see (services/departmentScope.ts): a Manager only the workers of their area. */
export type PerformanceScope = DepartmentScope

export async function performanceScope(user: { id: string; role: string }): Promise<PerformanceScope> {
  return departmentScope(user as { id: string; role: 'MANAGER' })
}

/** A scope as filters for workerPerformance: the checks and workers it may see (nothing: everything). */
export async function scopeFilters(scope: PerformanceScope | undefined): Promise<Pick<PerformanceFilters, 'where' | 'workerIds'>> {
  if (!scope?.restricted) return {}
  return { where: checkScopeWhere(scope), workerIds: await scopedWorkerIds(scope) }
}

export interface PerformanceFilters {
  from: Date
  /** Exclusive. */
  to: Date
  /** One id, or several (the multi-select filters). */
  workerId?: string | string[]
  machineId?: string | string[]
  shiftId?: string | string[]
  activityId?: string | string[]
  jobId?: string
  jobNo?: string
  /** Only checks of this department: the department of the work recorded on the check, not the worker's own. */
  departmentId?: string | string[]
  /** A Manager's scope: only these checks (services/departmentScope.ts). */
  where?: SQL
  /** A Manager's scope: only these workers (null: everyone). */
  workerIds?: string[] | null
}

export interface WorkerPerformance {
  workerId: string
  workerName: string
  employeeId: string
  /** Checks given to this worker in the period whose time is over (see the comment at the top). */
  assigned: number
  completed: number
  /** Missed checks: the only ones that lower the score. */
  missed: number
  /** Same as `missed`, kept for older app builds that read it. */
  missedChecks: number
  exceptions: number
  /** Checks still open inside their window: not counted yet. */
  open: number
  /** (completed + exceptions) / assigned as a percentage, minus 100. 0 when nothing was missed. */
  score: number
  /** (completed + exceptions) / assigned as a percentage. */
  completionRate: number
}

/** One id or any of several. */
const matches = (column: Parameters<typeof eq>[0], v: string | string[]) => (Array.isArray(v) ? inArray(column, v) : eq(column, v))

/** The page's filters without its dates, as the weekly and overall scores use them too. */
export type WorkFilters = Pick<PerformanceFilters, 'workerId' | 'machineId' | 'shiftId' | 'activityId' | 'departmentId' | 'jobNo'>

/** A filter on the work itself (not on who did it) is set: only workers with such checks are listed. */
const filtersWork = (f: WorkFilters) => !!(f.machineId?.length || f.shiftId?.length || f.activityId?.length || f.departmentId?.length || f.jobNo)

/** The checks of the chosen departments, machines, shifts, check types and PO No. */
function workConditions(f: WorkFilters): SQL[] {
  const where: SQL[] = []
  if (f.departmentId?.length) where.push(matches(qualityChecks.departmentId, f.departmentId))
  if (f.machineId?.length) where.push(matches(qualityChecks.machineId, f.machineId))
  if (f.shiftId?.length) where.push(matches(qualityChecks.shiftId, f.shiftId))
  if (f.activityId?.length) where.push(matches(qualityChecks.activityId, f.activityId))
  if (f.jobNo) {
    const wanted = f.jobNo.trim().toLowerCase()
    where.push(
      sql`(lower(trim(coalesce(${qualityChecks.jobNo}, ''))) = ${wanted} or exists (select 1 from ${jobs} where ${jobs.id} = ${qualityChecks.jobId} and lower(trim(${jobs.jobNo})) = ${wanted}))`
    )
  }
  return where
}

/**
 * The time a check counts at for its day: its own time, except a night shift's checks after
 * midnight (before the shift's end time), which count one day earlier. So a whole night shift
 * (20:30 to 08:30) belongs to the day it started, never split over two days.
 */
export const checkDayAt = sql`(${qualityChecks.scheduledAt} - coalesce((select interval '1 day' from ${shifts} where ${shifts.id} = ${qualityChecks.shiftId} and ${shifts.endTime} <= ${shifts.startTime} and to_char(${qualityChecks.scheduledAt} at time zone ${PLANT_TIMEZONE}, 'HH24:MI') < ${shifts.endTime}), interval '0 day'))`

/**
 * The checks of the days from `from` to `to` (exclusive), each night shift whole in the day it
 * started (checkDayAt). The plain time range first, so the scheduled_at index is still used.
 */
export function inCheckDays(from: Date, to: Date): SQL {
  return and(
    gte(qualityChecks.scheduledAt, from),
    lt(qualityChecks.scheduledAt, addDays(to, 1)),
    sql`${checkDayAt} >= ${from.toISOString()}::timestamptz`,
    sql`${checkDayAt} < ${to.toISOString()}::timestamptz`
  )!
}

function conditions(f: PerformanceFilters): SQL {
  const where: SQL[] = [
    inCheckDays(f.from, f.to),
    sql`${qualityChecks.workerId} is not null`,
    // Checks excused by an approved machine breakdown are not tasks: never assigned, missed or scored.
    sql`${qualityChecks.status} <> 'EXCUSED'`
  ]
  if (f.workerId?.length) where.push(matches(qualityChecks.workerId, f.workerId))
  // Test accounts are left out of every list and total; only a test account's own score (its app) shows it.
  else where.push(notTestAccount(qualityChecks.workerId))
  where.push(...workConditions(f))
  if (f.jobId) where.push(eq(qualityChecks.jobId, f.jobId))
  // A Manager's scope: their checks, of their workers.
  if (f.where) where.push(f.where)
  if (f.workerIds) where.push(inArray(qualityChecks.workerId, f.workerIds.length ? f.workerIds : ['00000000-0000-0000-0000-000000000000']))
  return and(...where)!
}

// Rounded down, so any missed check shows: 1,085 of 1,089 is 99 (score -1), never a rounded-up 100.
export const rate = (done: number, assigned: number) => (assigned ? Math.floor((done * 100) / assigned) : 100)

/**
 * Completion % minus 100: 8 of 10 done is -20, everything done is 0, nothing done is -100, and a
 * worker with no counted checks at all is 0 rather than -100.
 */
export const scoreOf = (done: number, assigned: number) => rate(done, assigned) - 100

/** One row per worker who had checks in the period, worst score first. */
export async function workerPerformance(filters: PerformanceFilters) {
  // One row per task: a check, or a whole round (services/rounds.ts). A task counts once its time is
  // over; one still open past its window is missed now (the scheduler marks it within a minute).
  const tasks = db
    .select({ workerId: qualityChecks.workerId, state: taskState.as('state') })
    .from(qualityChecks)
    .where(conditions(filters))
    .groupBy(qualityChecks.workerId, taskKey)
    .as('tasks')
  const rows = await db
    .select({
      workerId: tasks.workerId,
      workerName: users.name,
      employeeId: users.employeeId,
      assigned: sql<number>`count(*) filter (where ${tasks.state} <> 'OPEN')::int`,
      completed: sql<number>`count(*) filter (where ${tasks.state} = 'COMPLETED')::int`,
      exceptions: sql<number>`count(*) filter (where ${tasks.state} = 'EXCEPTION')::int`,
      missed: sql<number>`count(*) filter (where ${tasks.state} = 'MISSED')::int`,
      open: sql<number>`count(*) filter (where ${tasks.state} = 'OPEN')::int`
    })
    .from(tasks)
    .innerJoin(users, eq(users.id, tasks.workerId))
    .groupBy(tasks.workerId, users.name, users.employeeId)

  const workers: WorkerPerformance[] = rows
    .map((r) => ({
      workerId: r.workerId!,
      workerName: r.workerName,
      employeeId: r.employeeId,
      assigned: r.assigned,
      completed: r.completed,
      missed: r.missed,
      missedChecks: r.missed,
      exceptions: r.exceptions,
      open: r.open,
      score: scoreOf(r.completed + r.exceptions, r.assigned),
      completionRate: rate(r.completed + r.exceptions, r.assigned)
    }))
    .sort((a, b) => a.score - b.score || b.assigned - a.assigned || a.workerName.localeCompare(b.workerName))

  const total = (key: 'assigned' | 'completed' | 'missed' | 'exceptions' | 'open') => workers.reduce((n, w) => n + w[key], 0)
  const assigned = total('assigned')
  const done = total('completed') + total('exceptions')
  return {
    totals: {
      workers: workers.length,
      assigned,
      completed: total('completed'),
      missed: total('missed'),
      exceptions: total('exceptions'),
      open: total('open'),
      score: scoreOf(done, assigned),
      completionRate: rate(done, assigned)
    },
    workers
  }
}

/** One worker's own figures; an empty period is reported as zeros, not as "no data". */
export async function performanceOf(workerId: string, filters: Omit<PerformanceFilters, 'workerId'>): Promise<WorkerPerformance> {
  const result = await workerPerformance({ ...filters, workerId })
  const found = result.workers.find((w) => w.workerId === workerId)
  if (found) return found
  const [user] = await db.select({ name: users.name, employeeId: users.employeeId }).from(users).where(eq(users.id, workerId))
  return {
    workerId,
    workerName: user?.name ?? '',
    employeeId: user?.employeeId ?? '',
    assigned: 0,
    completed: 0,
    missed: 0,
    missedChecks: 0,
    exceptions: 0,
    open: 0,
    score: 0,
    completionRate: 100
  }
}

/**
 * Values for the filter dropdowns: the active machines and shifts, the check types (an inactive one
 * only when it has checks, as those still count in the scores), every department and every worker. `scope` is sent back for older app builds that still read it.
 */
export async function performanceFilterValues(scope: PerformanceScope) {
  const [machineRows, shiftRows, activityRows, departmentRows, workerRows] = await Promise.all([
    db.select({ id: machines.id, name: machines.name }).from(machines).where(eq(machines.isActive, true)).orderBy(machines.name),
    db.select({ id: shifts.id, name: shifts.name }).from(shifts).where(eq(shifts.isActive, true)).orderBy(shifts.name),
    db
      .select({ id: activities.id, name: activities.name, isActive: activities.isActive })
      .from(activities)
      .where(or(eq(activities.isActive, true), exists(db.select({ id: qualityChecks.id }).from(qualityChecks).where(eq(qualityChecks.activityId, activities.id)))))
      .orderBy(desc(activities.isActive), activities.name),
    db
      .select({ id: departments.id, name: departments.name })
      .from(departments)
      .where(scope.restricted ? inArray(departments.id, scope.departmentIds.length ? scope.departmentIds : ['00000000-0000-0000-0000-000000000000']) : undefined)
      .orderBy(departments.name),
    db
      .select({ id: users.id, name: users.name, employeeId: users.employeeId, departmentId: users.departmentId })
      .from(users)
      .where(and(eq(users.role, 'WORKER'), eq(users.isTestAccount, false), workerScopeWhere(scope)))
      .orderBy(users.name)
  ])
  return { machines: machineRows, shifts: shiftRows, activities: activityRows, departments: departmentRows, workers: workerRows, scope }
}

// ------------------------------------------------------------------------------- today by hour

export interface HourSlot {
  /** Plant-local hour, 0-23. */
  hour: number
  /** Completed + exceptions. */
  done: number
  missed: number
  /** Still open inside its window, or not due yet. */
  open: number
}

/**
 * Each worker's checks of one plant day, grouped by the hour they were due: the Dashboard's
 * "today's checks" strip. Same rules as the score (a check open past its window is missed; excused
 * ones are left out), with the page's filters. Only hours that had checks are listed.
 */
export async function hourlyChecks(day: Date, scope?: PerformanceScope, filters: WorkFilters = {}) {
  const from = startOfDay(day)
  const where = conditions({ from, to: addDays(from, 1), ...filters, ...(await scopeFilters(scope)) })
  const rows = await db
    .select({
      workerId: qualityChecks.workerId,
      at: sql<Date>`min(${qualityChecks.scheduledAt})`.mapWith(qualityChecks.scheduledAt),
      task: taskState
    })
    .from(qualityChecks)
    .where(where)
    .groupBy(qualityChecks.workerId, taskKey)
  const byWorker = new Map<string, Map<number, HourSlot>>()
  const lastMissed = new Map<string, Date>()
  for (const r of rows) {
    const id = r.workerId!
    const hour = localParts(r.at).hour
    const hours = byWorker.get(id) ?? new Map<number, HourSlot>()
    byWorker.set(id, hours)
    const slot = hours.get(hour) ?? { hour, done: 0, missed: 0, open: 0 }
    hours.set(hour, slot)
    const state = r.task === 'MISSED' ? 'missed' : r.task === 'OPEN' ? 'open' : 'done'
    slot[state]++
    if (state === 'missed' && (!lastMissed.has(id) || lastMissed.get(id)! < r.at)) lastMissed.set(id, r.at)
  }
  return {
    day: dateKey(from),
    workers: [...byWorker].map(([workerId, hours]) => ({
      workerId,
      hours: [...hours.values()].sort((a, b) => a.hour - b.hour),
      lastMissedAt: lastMissed.get(workerId) ?? null
    }))
  }
}

/**
 * The rounds of the period (services/rounds.ts), latest first: one line per worker and round, with
 * what became of each machine. The Score Dashboard's Rounds list; the same filters as the scores.
 */
export async function roundList(filters: PerformanceFilters) {
  const rows = await db
    .select({
      roundKey: qualityChecks.roundKey,
      workerId: qualityChecks.workerId,
      workerName: users.name,
      machineName: machines.name,
      status: qualityChecks.status,
      scheduledAt: qualityChecks.scheduledAt,
      windowEndsAt: qualityChecks.windowEndsAt
    })
    .from(qualityChecks)
    .innerJoin(users, eq(users.id, qualityChecks.workerId))
    .leftJoin(machines, eq(machines.id, qualityChecks.machineId))
    .where(and(conditions(filters), sql`${qualityChecks.roundKey} is not null`, lte(qualityChecks.scheduledAt, new Date())))
    .orderBy(desc(qualityChecks.scheduledAt), users.name)
  return groupTasks(rows).map(({ checks: [c], state, round }) => ({
    key: `${c.workerId}|${c.roundKey}`,
    name: round!.name,
    workerId: c.workerId!,
    workerName: c.workerName,
    at: c.scheduledAt,
    endsAt: c.windowEndsAt,
    state,
    machines: round!.machines
  }))
}

// ------------------------------------------------------------------------------- weekly report

export interface DayScore {
  /** Checks whose time is over (completed + exceptions + missed); pending ones are not counted yet. */
  assigned: number
  /** Completed + exceptions: an exception is a reasoned "could not do it", never a miss. */
  done: number
  completed: number
  exceptions: number
  missed: number
  pending: number
  /** Completion % minus 100 (0 = everything done); null on a day with nothing counted. */
  score: number | null
}

const dayScore = (w: WorkerPerformance | undefined): DayScore => {
  const assigned = w?.assigned ?? 0
  const done = (w?.completed ?? 0) + (w?.exceptions ?? 0)
  return {
    assigned,
    done,
    completed: w?.completed ?? 0,
    exceptions: w?.exceptions ?? 0,
    missed: w?.missed ?? 0,
    pending: w?.open ?? 0,
    score: assigned ? scoreOf(done, assigned) : null
  }
}

/**
 * Day-wise scores of every worker for one week, Sunday to Saturday (plant time), with the same
 * counts and score as the Performance page. The week score is worked out from the whole week's
 * checks (not an average of the days), so a busy day weighs more than a quiet one.
 */
/**
 * `onlyWorkerId`: one worker's own week (the worker app); without it every worker (Admins), or those
 * the Performance page's `filters` choose.
 */
export async function weeklyScores(anyDay: Date, onlyWorkerId?: string, scope?: PerformanceScope, filters: WorkFilters = {}) {
  const day = startOfDay(anyDay)
  const limit = { ...filters, workerId: onlyWorkerId ?? filters.workerId, ...(await scopeFilters(scope)) }
  const sunday = addDays(day, -weekdayOf(day))
  const days = Array.from({ length: 7 }, (_, i) => addDays(sunday, i))
  const [daily, week, people] = await Promise.all([
    Promise.all(days.map((d) => workerPerformance({ from: d, to: addDays(d, 1), ...limit }))),
    workerPerformance({ from: sunday, to: addDays(sunday, 7), ...limit }),
    db
      .select({ id: users.id, name: users.name, employeeId: users.employeeId, isActive: users.isActive, department: departments.name })
      .from(users)
      .leftJoin(departments, eq(departments.id, users.departmentId))
      .where(
        onlyWorkerId
          ? eq(users.id, onlyWorkerId)
          : and(
              eq(users.role, 'WORKER'),
              eq(users.isTestAccount, false),
              scope ? workerScopeWhere(scope) : undefined,
              filters.workerId?.length ? matches(users.id, filters.workerId) : undefined
            )
      )
  ])
  const byDay = daily.map((r) => new Map(r.workers.map((w) => [w.workerId, w])))
  const byWeek = new Map(week.workers.map((w) => [w.workerId, w]))
  const rows = people
    // Every active worker; a disabled one only when they had checks this week. With a filter on the
    // work, only those with such checks.
    .filter((p) => (p.isActive && !filtersWork(filters)) || byWeek.has(p.id))
    .map((p) => ({
      workerId: p.id,
      name: p.name,
      employeeId: p.employeeId,
      department: p.department,
      days: byDay.map((m) => dayScore(m.get(p.id))),
      week: dayScore(byWeek.get(p.id))
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
  return {
    weekStart: dateKey(sunday),
    days: days.map((d) => dateKey(d)),
    rows
  }
}

/**
 * Each worker's overall score: every check from their first one up to now, with the same counts and
 * score as the Performance page (one sum over all of it, not an average of days or weeks). `since` is
 * the plant date of the worker's first check (null when they have none yet).
 */
/**
 * `onlyWorkerId`: one worker's own score (the worker app); without it every worker (Admins), or those
 * the Performance page's `filters` choose (`since` is then their first check that matches).
 */
export async function overallScores(onlyWorkerId?: string, now = new Date(), scope?: PerformanceScope, filters: WorkFilters = {}) {
  const to = addDays(startOfDay(now), 1)
  const limit = { ...filters, workerId: onlyWorkerId ?? filters.workerId, ...(await scopeFilters(scope)) }
  const [all, firsts, people] = await Promise.all([
    workerPerformance({ from: new Date(0), to, ...limit }),
    db
      .select({ workerId: qualityChecks.workerId, first: sql<Date>`min(${qualityChecks.scheduledAt})` })
      .from(qualityChecks)
      .where(and(onlyWorkerId ? eq(qualityChecks.workerId, onlyWorkerId) : sql`${qualityChecks.workerId} is not null`, limit.where, ...workConditions(filters)))
      .groupBy(qualityChecks.workerId),
    db
      .select({ id: users.id, name: users.name, employeeId: users.employeeId, isActive: users.isActive, department: departments.name })
      .from(users)
      .leftJoin(departments, eq(departments.id, users.departmentId))
      .where(
        onlyWorkerId
          ? eq(users.id, onlyWorkerId)
          : and(
              eq(users.role, 'WORKER'),
              eq(users.isTestAccount, false),
              scope ? workerScopeWhere(scope) : undefined,
              filters.workerId?.length ? matches(users.id, filters.workerId) : undefined
            )
      )
  ])
  const byWorker = new Map(all.workers.map((w) => [w.workerId, w]))
  const since = new Map(firsts.map((f) => [f.workerId, f.first ? dateKey(new Date(f.first)) : null]))
  return people
    // Every active worker; a disabled one only when they have checks. With a filter on the work, only
    // those with such checks.
    .filter((p) => (p.isActive && !filtersWork(filters)) || byWorker.has(p.id))
    .map((p) => ({
      workerId: p.id,
      name: p.name,
      employeeId: p.employeeId,
      department: p.department,
      since: since.get(p.id) ?? null,
      overall: dayScore(byWorker.get(p.id))
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
}
