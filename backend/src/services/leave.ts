import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Request } from 'express'
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, ne, or, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db, type Transaction } from '../db/client'
import { activities, departments, leaveRequests, leaveTypes, machines, qualityChecks, settings, shiftChangeRequests, shifts, users, type LeaveKind, type RequestStatus } from '../db/schema'
import { config } from '../config'
import { audit } from '../lib/audit'
import { HttpError, badRequest, conflict, forbidden, notFound } from '../lib/http'
import { addDays, atTime, dateKey, formatDateKey, parseDateKey, startOfDay } from '../lib/time'
import { loadActions, loadRoleMatrix } from '../lib/permissions'
import { dayStates } from './plantCalendar'
import { endMaintenance } from './breakdownWindow'
import { invalidateCheckGeneration } from './checkGenerator'
import { sendToUser } from './notifications'
import { sendLoggedEmail, smtpOf } from './reportDelivery'
import { departmentManagersOf, departmentScope, scopedWorkerIds, workerScopeWhere, type DepartmentScope } from './departmentScope'
import { ownWeeklyOffWorkers, workerDayOffs } from './dayOffs'
import { currentShiftBlock, ipqcMachines, isIpqcWorker, lockedMachine } from './machineLock'

/**
 * Leave Management: workers apply for leave and for shift changes in the worker app; staff with the
 * Leave approve permission (Roles & Permissions) approve or reject them on Leave Approval.
 *
 *  - Days are counted on the plant calendar: weekly offs and holidays are left out unless the Leave
 *    Settings count them; a half day is 0.5 of one day.
 *  - Balances are worked out from the requests, per leave year: allocated (the type's yearly quota
 *    plus what was carried forward), used (approved), pending and remaining. A type without a
 *    quota has no limit and nothing is deducted.
 *  - Approved leave: no checks are created for the worker on those days (half a day: that half of the
 *    shift), so the score is not affected; the worker gets no sign-in reminders. Approved shift
 *    change: on those dates the worker's checks, sign-in and reminders follow the requested shift.
 *    Both through workerDayPlans, read by the check generator and services/workerShifts.ts.
 *  - Late Entry and Early Exit (leave types of that kind) are for today only, the server's date,
 *    with the arrival or leaving time. Sending one changes nothing. Approved (once, with the row
 *    locked): the worker's unfinished tasks of that shift before the arrival time (Late Entry) or
 *    from the leaving time on (Early Exit) become EXCUSED, linked to the request, and no new task
 *    is made in that stretch; completed tasks, other days and other workers are never touched, and
 *    the next day runs as normal. Rejected: nothing changes. Tasks are excused, not deleted, so
 *    the records stay for the audit trail (the worker's task list no longer shows them).
 *  - Time Off works the same for a stretch in the middle of the shift (from - to, several a day when
 *    they do not overlap): the tasks in it are excused and the shift goes on afterwards.
 *  - Machine Change (IPQC workers only): the rest of this shift on another machine
 *    (services/machineLock.ts). It never touches a task.
 *  - Every submission, decision, cancellation and settings change is in the audit log. Emails go
 *    through the report email delivery (status, retries; services/reportDelivery.ts) to the
 *    configured recipients only; the worker also gets a push notification.
 */

// ---------------------------------------------------------------------------- Settings

export interface LeaveSettings {
  /** First month of the leave year (1 = January … 4 = April). */
  leaveYearStartMonth: number
  /** Whether weekly offs and holidays inside a leave count as leave days. */
  countWeeklyOffs: boolean
  countHolidays: boolean
  /** How many days back a leave may start (sick leave reported afterwards); 0: from today only. */
  maxPastDays: number
  /** Longest shift change, in days. */
  maxShiftChangeDays: number
  /** A worker may cancel an approved leave or shift change that has not started yet. */
  workerCanCancelApproved: boolean
  /** Who gets emails. The addresses are set by the Super Admin only. */
  notify: {
    /** New requests to the staff who may approve them (those with an email on their account). */
    approvers: boolean
    /** Decisions to the worker, when the worker's account has an email. */
    worker: boolean
    /** Extra addresses for new requests (e.g. HR). */
    approverEmails: string[]
    /** The Super Admin's address, and whether it gets a copy of every leave email. */
    superAdminEmail: string
    copySuperAdmin: boolean
    /** Copied on every leave email. */
    ccEmails: string[]
  }
}

export const LEAVE_DEFAULTS: LeaveSettings = {
  leaveYearStartMonth: 1,
  countWeeklyOffs: false,
  countHolidays: false,
  maxPastDays: 7,
  maxShiftChangeDays: 31,
  workerCanCancelApproved: true,
  notify: { approvers: true, worker: true, approverEmails: [], superAdminEmail: '', copySuperAdmin: true, ccEmails: [] }
}

const SETTINGS_KEY = 'leaveSettings'

export async function getLeaveSettings(): Promise<LeaveSettings> {
  const [row] = await db.select().from(settings).where(eq(settings.key, SETTINGS_KEY))
  // `reminders` was a setting once (removed); an old stored value is left out.
  const { reminders: _old, ...stored } = (row?.value ?? {}) as Partial<LeaveSettings> & { reminders?: unknown }
  return {
    ...LEAVE_DEFAULTS,
    ...stored,
    notify: { ...LEAVE_DEFAULTS.notify, ...(stored.notify ?? {}) }
  }
}

export async function saveLeaveSettings(next: LeaveSettings) {
  await db
    .insert(settings)
    .values({ key: SETTINGS_KEY, value: next })
    .onConflictDoUpdate({ target: settings.key, set: { value: next, updatedAt: new Date() } })
  return next
}

// ---------------------------------------------------------------------------- Dates and days

export type DayPart = 'FULL' | 'FIRST_HALF' | 'SECOND_HALF'
export const DAY_PART_LABEL: Record<DayPart, string> = { FULL: 'Full Day', FIRST_HALF: 'Half Day (First Half)', SECOND_HALF: 'Half Day (Second Half)' }

const todayKey = (now = new Date()) => dateKey(now)

export type { LeaveKind }
export type TimeKind = 'LATE_ENTRY' | 'EARLY_EXIT' | 'TIME_OFF'
/** Late Entry / Early Exit / Time Off: a time on today, not days off; approval excuses tasks. */
export const isTimeKind = (kind: string | null | undefined): kind is TimeKind => kind === 'LATE_ENTRY' || kind === 'EARLY_EXIT' || kind === 'TIME_OFF'
/** Requests about today's shift only (the above and Machine Change): never leave days. */
const isTodayKind = (kind: string | null | undefined) => isTimeKind(kind) || kind === 'MACHINE_CHANGE'
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/
/** "15:00" -> "3:00 PM". */
export const clock12 = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number)
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`
}
const isDateKey = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && dateKey(parseDateKey(v)) === v

/** The leave year a date falls in: its first and last day and a label ("2026" or "Apr 2026 – Mar 2027"). */
export function leaveYearOf(key: string, startMonth: number) {
  const [y, m] = key.split('-').map(Number)
  const startYear = m >= startMonth ? y : y - 1
  const start = `${startYear}-${String(startMonth).padStart(2, '0')}-01`
  const end = dateKey(addDays(parseDateKey(`${startMonth === 1 ? startYear + 1 : startYear + 1}-${String(startMonth).padStart(2, '0')}-01`), -1))
  const label = startMonth === 1 ? String(startYear) : `${formatMonth(start)} – ${formatMonth(end)}`
  return { start, end, label }
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const formatMonth = (key: string) => `${MONTHS[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}`

/**
 * The leave days of a request: every date in the range, less weekly offs and holidays (unless the
 * settings count them); a half day is 0.5. Throws when nothing would be counted.
 */
export async function countLeaveDays(startDate: string, endDate: string, dayPart: DayPart, s: LeaveSettings) {
  const states = await dayStates(parseDateKey(startDate), parseDateKey(endDate))
  const counted = states.filter((d) => !d.closed || (d.source === 'WEEKLY' ? s.countWeeklyOffs : s.countHolidays))
  if (!counted.length) {
    throw badRequest(startDate === endDate ? `${formatDateKey(startDate)} is a ${states[0]?.label ?? 'closed day'}: no leave is needed.` : 'These dates are all weekly offs or holidays: no leave is needed.')
  }
  return { days: dayPart === 'FULL' ? counted.length : 0.5, skipped: states.length - counted.length }
}

// ---------------------------------------------------------------------------- Balances

export interface BalanceRow {
  leaveTypeId: string
  name: string
  code: string
  isPaid: boolean
  /** Null: no limit. */
  quota: number | null
  carriedForward: number
  allocated: number | null
  used: number
  pending: number
  remaining: number | null
}

const round = (n: number) => Math.round(n * 100) / 100

/**
 * Each leave type's balance for the workers, in the leave year of `atKey`. Carry-forward: what was
 * left of the year before (at most the type's carry-forward limit), year after year from the
 * worker's first approved leave of that type.
 */
export async function balancesFor(workerIds: string[], atKey = todayKey(), s?: LeaveSettings) {
  const st = s ?? (await getLeaveSettings())
  const year = leaveYearOf(atKey, st.leaveYearStartMonth)
  const [types, rows] = await Promise.all([
    // Late Entry / Early Exit are not days off: no balance.
    db.select().from(leaveTypes).where(eq(leaveTypes.kind, 'LEAVE')).orderBy(asc(leaveTypes.sortOrder), asc(leaveTypes.name)),
    workerIds.length
      ? db
          .select({ workerId: leaveRequests.workerId, leaveTypeId: leaveRequests.leaveTypeId, startDate: leaveRequests.startDate, days: leaveRequests.days, status: leaveRequests.status })
          .from(leaveRequests)
          .where(and(inArray(leaveRequests.workerId, workerIds), inArray(leaveRequests.status, ['APPROVED', 'PENDING']), lte(leaveRequests.startDate, year.end)))
      : Promise.resolve([])
  ])
  const result = new Map<string, BalanceRow[]>()
  for (const workerId of workerIds) {
    const mine = rows.filter((r) => r.workerId === workerId)
    result.set(
      workerId,
      types
        .filter((t) => t.isActive || mine.some((r) => r.leaveTypeId === t.id && r.startDate >= year.start))
        .map((t) => {
          const ofType = mine.filter((r) => r.leaveTypeId === t.id)
          const inYear = ofType.filter((r) => r.startDate >= year.start)
          const used = round(inYear.filter((r) => r.status === 'APPROVED').reduce((n, r) => n + r.days, 0))
          const pending = round(inYear.filter((r) => r.status === 'PENDING').reduce((n, r) => n + r.days, 0))
          // Carry-forward, year by year from the first approved leave of this type before this year.
          let carried = 0
          if (t.annualQuota !== null && t.carryForwardMax > 0) {
            const earlier = ofType.filter((r) => r.status === 'APPROVED' && r.startDate < year.start).map((r) => r.startDate).sort()
            if (earlier.length) {
              let y = leaveYearOf(earlier[0], st.leaveYearStartMonth)
              while (y.start < year.start) {
                const usedThen = ofType.filter((r) => r.status === 'APPROVED' && r.startDate >= y.start && r.startDate <= y.end).reduce((n, r) => n + r.days, 0)
                carried = Math.min(t.carryForwardMax, Math.max(0, t.annualQuota + carried - usedThen))
                y = leaveYearOf(dateKey(addDays(parseDateKey(y.end), 1)), st.leaveYearStartMonth)
              }
            }
          }
          const allocated = t.annualQuota === null ? null : round(t.annualQuota + carried)
          return {
            leaveTypeId: t.id,
            name: t.name,
            code: t.code,
            isPaid: t.isPaid,
            quota: t.annualQuota,
            carriedForward: round(carried),
            allocated,
            used,
            pending,
            remaining: allocated === null ? null : round(allocated - used - pending)
          }
        })
    )
  }
  return { year, balances: result }
}

// ---------------------------------------------------------------------------- Day plans (checks, shifts)

/**
 * Kinds that cover whole (or half) days: leave, and On Duty (working on a day the worker is normally
 * off; no balance used). The two never overlap on one date.
 */
const DAY_KINDS: LeaveKind[] = ['LEAVE', 'ON_DUTY']
/** Kinds that keep the worker away from their tasks (On Duty and Machine Change do not). */
const AWAY_KINDS: LeaveKind[] = ['LEAVE', 'LATE_ENTRY', 'EARLY_EXIT', 'TIME_OFF']

export interface DayPlan {
  /** Approved leave on the date: the whole day, or one half of the shift. */
  leave?: DayPart
  /** Approved shift change: the shift worked on the date instead of the worker's own. */
  shift?: { id: string; name: string; startTime: string; endTime: string }
  /**
   * A department or worker day off (Plant Calendar → Day Offs, services/dayOffs.ts), e.g.
   * "Weekly Off (Monday)". It also sets leave to FULL: the day works like a whole day of leave.
   */
  dayOff?: string
  /**
   * Approved On Duty: the worker works this date although it is their day off (the plant's weekly
   * off, a holiday, or their own day off). Tasks are assigned as on a working day.
   */
  onDuty?: true
}

/**
 * Approved leave and shift changes per worker and date (YYYY-MM-DD) between two dates. Read by the
 * check generator and the shift sign-in (services/workerShifts.ts). `workerIds` null: everyone.
 */
export async function workerDayPlans(workerIds: string[] | null, fromKey: string, toKey: string) {
  const plans = new Map<string, Map<string, DayPlan>>()
  if (workerIds && !workerIds.length) return plans
  const [leaves, changes, offs] = await Promise.all([
    db
      .select({ workerId: leaveRequests.workerId, startDate: leaveRequests.startDate, endDate: leaveRequests.endDate, dayPart: leaveRequests.dayPart, kind: leaveTypes.kind })
      .from(leaveRequests)
      // Late Entry / Early Exit are not leave days: approvedTimeCuts() below.
      .innerJoin(leaveTypes, and(eq(leaveTypes.id, leaveRequests.leaveTypeId), inArray(leaveTypes.kind, DAY_KINDS)))
      .where(
        and(
          eq(leaveRequests.status, 'APPROVED'),
          lte(leaveRequests.startDate, toKey),
          gte(leaveRequests.endDate, fromKey),
          workerIds ? inArray(leaveRequests.workerId, workerIds) : undefined
        )
      ),
    db
      .select({ workerId: shiftChangeRequests.workerId, startDate: shiftChangeRequests.startDate, endDate: shiftChangeRequests.endDate, shift: { id: shifts.id, name: shifts.name, startTime: shifts.startTime, endTime: shifts.endTime } })
      .from(shiftChangeRequests)
      .innerJoin(shifts, eq(shifts.id, shiftChangeRequests.requestedShiftId))
      .where(
        and(
          eq(shiftChangeRequests.status, 'APPROVED'),
          lte(shiftChangeRequests.startDate, toKey),
          gte(shiftChangeRequests.endDate, fromKey),
          workerIds ? inArray(shiftChangeRequests.workerId, workerIds) : undefined
        )
      ),
    workerDayOffs(workerIds, fromKey, toKey)
  ])
  const planOf = (workerId: string, key: string) => {
    let m = plans.get(workerId)
    if (!m) plans.set(workerId, (m = new Map()))
    let p = m.get(key)
    if (!p) m.set(key, (p = {}))
    return p
  }
  const eachDay = (from: string, to: string, fn: (key: string) => void) => {
    const a = from < fromKey ? fromKey : from
    const b = to > toKey ? toKey : to
    for (let d = parseDateKey(a); dateKey(d) <= b; d = addDays(d, 1)) fn(dateKey(d))
  }
  for (const c of changes) eachDay(c.startDate, c.endDate, (key) => (planOf(c.workerId, key).shift = c.shift))
  for (const l of leaves) {
    eachDay(l.startDate, l.endDate, (key) => {
      const p = planOf(l.workerId, key)
      // On Duty: a working day for this worker (see DayPlan.onDuty), not time off.
      if (l.kind === 'ON_DUTY') {
        p.onDuty = true
        return
      }
      // Both halves of one day are the whole day.
      p.leave = p.leave && p.leave !== l.dayPart ? 'FULL' : (l.dayPart as DayPart)
    })
  }
  // Department and worker day offs: the whole day, like full leave (no tasks, reminders or Missed).
  for (const [workerId, days] of offs) {
    for (const [key, label] of days) {
      const p = planOf(workerId, key)
      // An approved On Duty on the date: the worker works it after all.
      if (p.onDuty) continue
      p.leave = 'FULL'
      p.dayOff = label
    }
  }
  return plans
}

/**
 * A work window (a shift occurrence starting on `day`) under the day's plan: the shift change's
 * times instead, less the half on leave; null when the whole day is on leave.
 */
export function applyDayPlan(window: { start: Date; end: Date }, plan: DayPlan | undefined, useShift = true) {
  if (!plan) return window
  let { start, end } = window
  if (useShift && plan.shift) {
    const day = startOfDay(start)
    start = atTime(day, plan.shift.startTime)
    end = atTime(day, plan.shift.endTime)
    if (end <= start) end = addDays(end, 1)
  }
  if (plan.leave === 'FULL') return null
  const middle = new Date(start.getTime() + (end.getTime() - start.getTime()) / 2)
  if (plan.leave === 'FIRST_HALF') start = middle
  if (plan.leave === 'SECOND_HALF') end = middle
  return { start, end }
}

/**
 * Approved Late Entry / Early Exit / Time Off per worker: the stretches of their shift with no tasks
 * (shift start to arrival; leaving time to shift end; away from - to), overlapping [from, to). `workerIds` null: everyone.
 */
export async function approvedTimeCuts(workerIds: string[] | null, from: Date, to: Date) {
  const cuts = new Map<string, { from: Date; to: Date }[]>()
  if (workerIds && !workerIds.length) return cuts
  const rows = await db
    .select({ workerId: leaveRequests.workerId, from: leaveRequests.affectsFrom, to: leaveRequests.affectsTo })
    .from(leaveRequests)
    .innerJoin(leaveTypes, eq(leaveTypes.id, leaveRequests.leaveTypeId))
    .where(
      and(
        eq(leaveRequests.status, 'APPROVED'),
        inArray(leaveTypes.kind, ['LATE_ENTRY', 'EARLY_EXIT', 'TIME_OFF']),
        lt(leaveRequests.affectsFrom, to),
        gt(leaveRequests.affectsTo, from),
        workerIds ? inArray(leaveRequests.workerId, workerIds) : undefined
      )
    )
  for (const r of rows) {
    if (!r.from || !r.to) continue
    cuts.set(r.workerId, [...(cuts.get(r.workerId) ?? []), { from: r.from, to: r.to }])
  }
  return cuts
}

type AwayRequest = Pick<typeof leaveRequests.$inferSelect, 'id' | 'workerId' | 'startDate' | 'endDate' | 'dayPart' | 'affectsFrom' | 'affectsTo'> & { kind: LeaveKind }

/** The stretch this request keeps the worker away for, in the shift a check at `at` belongs to; null when none. */
function awayStretch(r: AwayRequest, at: Date, shift: { startTime: string; endTime: string } | null) {
  if (isTimeKind(r.kind)) return r.affectsFrom && r.affectsTo ? { from: r.affectsFrom, to: r.affectsTo } : null
  let day = startOfDay(at)
  let start = day
  let end = addDays(day, 1)
  if (shift) {
    // A night shift's early hours belong to the day it started.
    if (shift.endTime <= shift.startTime && at < atTime(day, shift.endTime)) day = addDays(day, -1)
    start = atTime(day, shift.startTime)
    end = atTime(day, shift.endTime)
    if (end <= start) end = addDays(end, 1)
  }
  if (dateKey(day) < r.startDate || dateKey(day) > r.endDate) return null
  const middle = new Date(start.getTime() + (end.getTime() - start.getTime()) / 2)
  return { from: r.dayPart === 'SECOND_HALF' ? middle : start, to: r.dayPart === 'FIRST_HALF' ? middle : end }
}

/**
 * Nothing approved counts as Missed: tasks never done whose time is over are excused when the worker was
 * away for any part of that time (leave, half a day, Late Entry, Early Exit, Time Off).
 *  - `request`: one just approved, also for the tasks already Missed.
 *  - without it: the scheduler, just before open tasks become Missed (checkGenerator.updateStatuses): a
 *    task still open when the worker left.
 * Returns the codes of the excused tasks.
 */
export async function excuseWhileAway(request?: AwayRequest, now = new Date(), tx: Transaction | typeof db = db) {
  const checks = await tx
    .select({ id: qualityChecks.id, code: qualityChecks.code, workerId: qualityChecks.workerId, scheduledAt: qualityChecks.scheduledAt, windowEndsAt: qualityChecks.windowEndsAt, startTime: shifts.startTime, endTime: shifts.endTime })
    .from(qualityChecks)
    .leftJoin(shifts, eq(shifts.id, qualityChecks.shiftId))
    .where(
      and(
        isNull(qualityChecks.submittedAt),
        lt(qualityChecks.windowEndsAt, now),
        inArray(qualityChecks.status, request ? ['PENDING', 'DUE', 'MISSED'] : ['PENDING', 'DUE']),
        request
          ? and(
              eq(qualityChecks.workerId, request.workerId),
              gte(qualityChecks.scheduledAt, addDays(parseDateKey(request.startDate), -1)),
              lt(qualityChecks.scheduledAt, addDays(parseDateKey(request.endDate), 2))
            )
          : isNotNull(qualityChecks.workerId)
      )
    )
  if (!checks.length) return []
  const times = checks.map((c) => c.scheduledAt.getTime())
  const requests: AwayRequest[] = request
    ? [request]
    : await tx
        .select({ id: leaveRequests.id, workerId: leaveRequests.workerId, startDate: leaveRequests.startDate, endDate: leaveRequests.endDate, dayPart: leaveRequests.dayPart, affectsFrom: leaveRequests.affectsFrom, affectsTo: leaveRequests.affectsTo, kind: leaveTypes.kind })
        .from(leaveRequests)
        .innerJoin(leaveTypes, eq(leaveTypes.id, leaveRequests.leaveTypeId))
        .where(
          and(
            eq(leaveRequests.status, 'APPROVED'),
            inArray(leaveTypes.kind, AWAY_KINDS),
            inArray(leaveRequests.workerId, [...new Set(checks.map((c) => c.workerId!))]),
            lte(leaveRequests.startDate, dateKey(addDays(new Date(Math.max(...times)), 1))),
            gte(leaveRequests.endDate, dateKey(addDays(new Date(Math.min(...times)), -1)))
          )
        )
  const excused: string[] = []
  for (const r of requests) {
    const mine = checks.filter((c) => {
      if (c.workerId !== r.workerId) return false
      const away = awayStretch(r, c.scheduledAt, c.startTime && c.endTime ? { startTime: c.startTime, endTime: c.endTime } : null)
      return !!away && c.scheduledAt < away.to && c.windowEndsAt > away.from
    })
    if (!mine.length) continue
    const rows = await tx
      .update(qualityChecks)
      .set({ status: 'EXCUSED', leaveRequestId: r.id })
      .where(and(inArray(qualityChecks.id, mine.map((c) => c.id)), isNull(qualityChecks.submittedAt), inArray(qualityChecks.status, ['PENDING', 'DUE', 'MISSED'])))
      .returning({ code: qualityChecks.code })
    excused.push(...rows.map((c) => c.code))
  }
  return excused
}

/** Work windows less the cut stretches (a window may be shortened, split or dropped). */
export function cutWindows<T extends { start: Date; end: Date }>(windows: T[], cuts: { from: Date; to: Date }[] | undefined): T[] {
  if (!cuts?.length) return windows
  let out = windows
  for (const c of cuts) {
    out = out.flatMap((w) => {
      if (c.to <= w.start || c.from >= w.end) return [w]
      const parts: T[] = []
      if (c.from > w.start) parts.push({ ...w, end: c.from })
      if (c.to < w.end) parts.push({ ...w, start: c.to })
      return parts
    })
  }
  return out
}

/**
 * Late Entry / Early Exit on `today`: the moment the entered time means and the stretch of the
 * worker's shift it covers. Late Entry: shift start to the arrival; Early Exit: the leaving time to
 * the shift end. A night shift that started today and runs past midnight takes an early-morning
 * time as tomorrow's (leaving at 02:00 from a 22:00-06:00 shift). A worker without a shift: the
 * calendar day.
 */
export async function timeRequestSpan(workerId: string, kind: 'LATE_ENTRY' | 'EARLY_EXIT', today: string, hhmm: string, now = new Date()) {
  const { workerShiftList, shiftBlocksAt } = await import('./workerShifts')
  const list = await workerShiftList(workerId)
  const day = parseDateKey(today)
  let at = atTime(day, hhmm)
  let block: { start: Date; end: Date } | null = null
  if (list.length) {
    const plans = (await workerDayPlans([workerId], dateKey(addDays(day, -1)), dateKey(addDays(day, 3)))).get(workerId)
    block = shiftBlocksAt(list, at, plans).current
    const nextAt = addDays(at, 1)
    const later = shiftBlocksAt(list, nextAt, plans).current
    if (later && dateKey(later.start) === today && (!block || block.end <= now)) {
      at = nextAt
      block = later
    }
    if (!block) throw badRequest(`${clock12(hhmm)} is outside your shift today. Enter a time during your shift.`)
  }
  const span =
    kind === 'LATE_ENTRY'
      ? { from: block?.start ?? startOfDay(at), to: at }
      : { from: at, to: block?.end ?? startOfDay(addDays(at, 1)) }
  if (span.to <= span.from) throw badRequest(`${clock12(hhmm)} is when your shift starts: no Late Entry is needed.`)
  return { at, ...span }
}

/** Time Off: from the leaving time to the return, both inside the same shift (past midnight on a night shift). */
async function timeOffSpan(workerId: string, today: string, leaving: string, back: string) {
  const { from, to: shiftEnd } = await timeRequestSpan(workerId, 'EARLY_EXIT', today, leaving)
  let to = atTime(startOfDay(from), back)
  if (to <= from) to = atTime(addDays(startOfDay(from), 1), back)
  if (to > shiftEnd) throw badRequest(`Enter a return time after ${clock12(leaving)} and before your shift ends. Not coming back today? Use Early Exit.`)
  return { from, to }
}

/**
 * After a leave or shift change is approved: the worker's checks not yet started in those dates
 * (pending or due) are removed, so the generator makes them again under the new plan (none on
 * leave, the requested shift's on a shift change). Started and submitted checks stay.
 */
async function replanChecks(workerId: string, startDate: string, endDate: string) {
  const from = parseDateKey(startDate)
  // An overnight shift starting on the last date runs into the next morning.
  const to = addDays(parseDateKey(endDate), 2)
  const removed = await db
    .delete(qualityChecks)
    .where(and(eq(qualityChecks.workerId, workerId), inArray(qualityChecks.status, ['PENDING', 'DUE']), gte(qualityChecks.scheduledAt, from), lt(qualityChecks.scheduledAt, to)))
    .returning({ id: qualityChecks.id })
  invalidateCheckGeneration()
  return removed.length
}

// ---------------------------------------------------------------------------- Attachments

const ATTACHMENT_TYPES: Record<string, string> = { '.pdf': 'application/pdf', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' }
export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024
export const ATTACHMENT_ERROR = 'Attach a PDF or a photo (JPG, PNG or WEBP), at most 10 MB.'

export const acceptsAttachment = (name: string) => path.extname(name).toLowerCase() in ATTACHMENT_TYPES

/** Moves an uploaded file into uploads/leave/YYYY-MM/ (never served without a permission check). */
export async function storeAttachment(file: Express.Multer.File | undefined) {
  if (!file) return null
  const ext = path.extname(file.originalname).toLowerCase()
  if (!(ext in ATTACHMENT_TYPES)) throw badRequest(ATTACHMENT_ERROR)
  const relative = path.posix.join('leave', todayKey().slice(0, 7), `${randomUUID()}${ext}`)
  const full = path.resolve(config.uploadDir, relative)
  await fs.mkdir(path.dirname(full), { recursive: true })
  await fs.rename(file.path, full).catch(async () => {
    await fs.copyFile(file.path, full)
    await fs.rm(file.path, { force: true })
  })
  return { attachmentPath: relative, attachmentName: file.originalname.slice(0, 200), attachmentType: ATTACHMENT_TYPES[ext] }
}

export const attachmentFile = (relative: string) => path.resolve(config.uploadDir, relative)

// ---------------------------------------------------------------------------- Requests: reading

const workers = alias(users, 'leave_worker')
const deciders = alias(users, 'leave_decider')
const approversOf = alias(users, 'leave_approver')
const currentShifts = alias(shifts, 'current_shift')
const machinesFrom = alias(machines, 'machine_from')
const machinesTo = alias(machines, 'machine_to')

export interface RequestFilters {
  status?: RequestStatus
  from?: string
  to?: string
  workerId?: string
  /** One or several. */
  departmentId?: string | string[]
  leaveTypeId?: string | string[]
  decidedById?: string
  q?: string
  ids?: string[]
  limit?: number
  /** A Manager's workers only (services/departmentScope.ts); null or missing: everyone. */
  workerIds?: string[] | null
}

const leaveColumns = {
  request: leaveRequests,
  workerName: workers.name,
  workerEmployeeId: workers.employeeId,
  workerDesignation: workers.designation,
  workerEmail: workers.email,
  departmentName: departments.name,
  leaveTypeName: leaveTypes.name,
  leaveTypeCode: leaveTypes.code,
  leaveTypeKind: leaveTypes.kind,
  isPaid: leaveTypes.isPaid,
  decidedByName: deciders.name,
  approverName: approversOf.name,
  machineFromName: machinesFrom.name,
  machineToName: machinesTo.name
}

type LeaveRow = Awaited<ReturnType<typeof listLeaveRows>>[number]

function listLeaveRows(where: SQL | undefined, limit = 500) {
  return db
    .select(leaveColumns)
    .from(leaveRequests)
    .innerJoin(workers, eq(workers.id, leaveRequests.workerId))
    .innerJoin(leaveTypes, eq(leaveTypes.id, leaveRequests.leaveTypeId))
    .leftJoin(departments, eq(departments.id, workers.departmentId))
    .leftJoin(deciders, eq(deciders.id, leaveRequests.decidedById))
    .leftJoin(approversOf, eq(approversOf.id, leaveRequests.approverId))
    .leftJoin(machinesFrom, eq(machinesFrom.id, leaveRequests.machineFromId))
    .leftJoin(machinesTo, eq(machinesTo.id, leaveRequests.machineToId))
    .where(where)
    .orderBy(desc(leaveRequests.createdAt))
    .limit(limit)
}

/** "Arrival at 10:30 AM", "1:00 PM - 3:30 PM", "Lombardi to AKO 520", or the day part. */
function partLabel(r: LeaveRow) {
  const { requestedTime: at, requestedTimeTo: back, dayPart } = r.request
  if (r.leaveTypeKind === 'MACHINE_CHANGE') return `${r.machineFromName ?? 'Removed machine'} → ${r.machineToName ?? 'Removed machine'}`
  if (r.leaveTypeKind === 'TIME_OFF' && at && back) return `${clock12(at)} – ${clock12(back)}`
  if (isTimeKind(r.leaveTypeKind) && at) return `${r.leaveTypeKind === 'LATE_ENTRY' ? 'Arrival' : 'Leaving'} at ${clock12(at)}`
  return DAY_PART_LABEL[dayPart as DayPart]
}

const leaveDto = (r: LeaveRow) => {
  const { attachmentPath, ...rest } = r.request
  return {
    ...rest,
    hasAttachment: !!attachmentPath,
    kind: r.leaveTypeKind,
    // Requests about today's shift: the time or the machines instead of a day part.
    dayPartLabel: partLabel(r),
    workerName: r.workerName,
    workerEmployeeId: r.workerEmployeeId,
    workerDesignation: r.workerDesignation,
    departmentName: r.departmentName,
    // A custom leave shows the employee's own name for it: "Custom Leave – Marriage leave".
    leaveTypeName: r.request.customType ? `${r.leaveTypeName} – ${r.request.customType}` : r.leaveTypeName,
    leaveTypeCode: r.leaveTypeCode,
    machineFromName: r.machineFromName,
    machineToName: r.machineToName,
    isPaid: r.isPaid,
    decidedByName: r.decidedByName,
    approverName: r.approverName,
    /** Filled in by listLeaveRequests: the participants' names. */
    participants: [] as { id: string; name: string }[]
  }
}
export type LeaveDto = ReturnType<typeof leaveDto>

function filterWhere(table: typeof leaveRequests | typeof shiftChangeRequests, f: RequestFilters) {
  const where: (SQL | undefined)[] = []
  if (f.status) where.push(eq(table.status, f.status))
  // Requests touching the period.
  if (f.from) where.push(gte(table.endDate, f.from))
  if (f.to) where.push(lte(table.startDate, f.to))
  if (f.workerId) where.push(eq(table.workerId, f.workerId))
  if (f.departmentId?.length) where.push(Array.isArray(f.departmentId) ? inArray(workers.departmentId, f.departmentId) : eq(workers.departmentId, f.departmentId))
  if (f.decidedById) where.push(eq(table.decidedById, f.decidedById))
  if (f.ids?.length) where.push(inArray(table.id, f.ids))
  if (f.workerIds) where.push(inArray(table.workerId, f.workerIds.length ? f.workerIds : ['00000000-0000-0000-0000-000000000000']))
  if (f.q) {
    const term = `%${f.q}%`
    where.push(or(sql`${workers.name} ilike ${term}`, sql`${workers.employeeId} ilike ${term}`, sql`${table.reason} ilike ${term}`))
  }
  return where
}

export async function listLeaveRequests(f: RequestFilters) {
  const where = filterWhere(leaveRequests, f)
  if (f.leaveTypeId?.length) where.push(Array.isArray(f.leaveTypeId) ? inArray(leaveRequests.leaveTypeId, f.leaveTypeId) : eq(leaveRequests.leaveTypeId, f.leaveTypeId))
  const list = (await listLeaveRows(and(...where), f.limit ?? 500)).map(leaveDto)
  // Participants' names, in one query for the whole list.
  const ids = [...new Set(list.flatMap((l) => l.participantIds ?? []))]
  if (ids.length) {
    const names = new Map((await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids))).map((u) => [u.id, u.name]))
    for (const l of list) l.participants = (l.participantIds ?? []).map((id) => ({ id, name: names.get(id) ?? 'Removed user' }))
  }
  return list
}

const shiftColumns = {
  request: shiftChangeRequests,
  workerName: workers.name,
  workerEmployeeId: workers.employeeId,
  workerDesignation: workers.designation,
  workerEmail: workers.email,
  departmentName: departments.name,
  currentShiftName: currentShifts.name,
  currentShiftStart: currentShifts.startTime,
  currentShiftEnd: currentShifts.endTime,
  requestedShiftName: shifts.name,
  requestedShiftStart: shifts.startTime,
  requestedShiftEnd: shifts.endTime,
  decidedByName: deciders.name
}
type ShiftRow = Awaited<ReturnType<typeof listShiftRows>>[number]

function listShiftRows(where: SQL | undefined, limit = 500) {
  return db
    .select(shiftColumns)
    .from(shiftChangeRequests)
    .innerJoin(workers, eq(workers.id, shiftChangeRequests.workerId))
    .innerJoin(shifts, eq(shifts.id, shiftChangeRequests.requestedShiftId))
    .leftJoin(currentShifts, eq(currentShifts.id, shiftChangeRequests.currentShiftId))
    .leftJoin(departments, eq(departments.id, workers.departmentId))
    .leftJoin(deciders, eq(deciders.id, shiftChangeRequests.decidedById))
    .where(where)
    .orderBy(desc(shiftChangeRequests.createdAt))
    .limit(limit)
}

const shiftDto = (r: ShiftRow) => {
  const { attachmentPath, ...rest } = r.request
  return {
    ...rest,
    hasAttachment: !!attachmentPath,
    workerName: r.workerName,
    workerEmployeeId: r.workerEmployeeId,
    workerDesignation: r.workerDesignation,
    departmentName: r.departmentName,
    currentShiftName: r.currentShiftName,
    currentShiftTime: r.currentShiftStart ? `${r.currentShiftStart}–${r.currentShiftEnd}` : null,
    requestedShiftName: r.requestedShiftName,
    requestedShiftTime: `${r.requestedShiftStart}–${r.requestedShiftEnd}`,
    decidedByName: r.decidedByName
  }
}
export type ShiftChangeDto = ReturnType<typeof shiftDto>

export async function listShiftChanges(f: RequestFilters) {
  return (await listShiftRows(and(...filterWhere(shiftChangeRequests, f)), f.limit ?? 500)).map(shiftDto)
}

/** Requests waiting for a decision (the Leave Approval badge). */
export async function pendingCounts(workerIds?: string[] | null) {
  const mine = (col: typeof leaveRequests.workerId | typeof shiftChangeRequests.workerId) => (workerIds ? inArray(col, workerIds.length ? workerIds : ['00000000-0000-0000-0000-000000000000']) : undefined)
  const [[l], [s]] = await Promise.all([
    db.select({ n: sql<number>`count(*)::int` }).from(leaveRequests).where(and(eq(leaveRequests.status, 'PENDING'), mine(leaveRequests.workerId))),
    db.select({ n: sql<number>`count(*)::int` }).from(shiftChangeRequests).where(and(eq(shiftChangeRequests.status, 'PENDING'), mine(shiftChangeRequests.workerId)))
  ])
  return { leave: l.n, shiftChanges: s.n, total: l.n + s.n }
}

// ---------------------------------------------------------------------------- Requests: applying

interface Actor {
  id: string
  name: string
  employeeId: string
}

/** One request at a time per worker, so two taps (or two devices) cannot both pass the overlap check. */
const lockWorker = (tx: Transaction, workerId: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'leave:' + workerId}))`)

export interface LeaveInput {
  leaveTypeId: string
  /** A custom leave type's own name, entered by the employee. */
  customType?: string | null
  dayPart: DayPart
  startDate: string
  endDate: string
  reason: string
  /** Late Entry / Early Exit: the arrival or leaving time (HH:MM). */
  requestedTime?: string | null
  /** Time Off: when the worker is back (HH:MM); requestedTime is when they leave. */
  requestedTimeTo?: string | null
  /** Machine Change: the machine asked for. */
  machineToId?: string | null
  /** The approver chosen; missing: the worker's department manager. */
  approverId?: string | null
  /** People kept informed about the request. */
  participantIds?: string[]
}

// ---------------------------------------------------------------------------- Approver and participants

/**
 * Who may approve this worker's requests, for the app's Approver field: active Managers, Admins and
 * Super Admins (HODs only read). The default is the worker's department manager: a Manager of the
 * worker's own department (the first by name when there are several), otherwise none.
 */
export async function leaveApprovers(workerId: string) {
  const [me] = await db.select({ departmentId: users.departmentId }).from(users).where(eq(users.id, workerId))
  const staff = await db
    .select({ id: users.id, name: users.name, employeeId: users.employeeId, role: users.role, departmentId: users.departmentId, departmentName: departments.name })
    .from(users)
    .leftJoin(departments, eq(departments.id, users.departmentId))
    // A Manager limited to chosen workers approves only theirs.
    .where(and(or(isNull(users.visibleWorkerIds), sql`${workerId}::uuid = any(${users.visibleWorkerIds})`), inArray(users.role, ['MANAGER', 'ADMIN', 'SUPER_ADMIN']), eq(users.isActive, true)))
  // Hierarchy: the worker's own department manager(s), and Admins as the fallback. Managers of other
  // departments are never offered.
  const ownOrAdmin = (u: (typeof staff)[number]) => u.role !== 'MANAGER' || (!!me?.departmentId && u.departmentId === me.departmentId)
  const managerOfMine = (u: (typeof staff)[number]) => u.role === 'MANAGER' && !!me?.departmentId && u.departmentId === me.departmentId
  const approvers = staff
    .filter(ownOrAdmin)
    .map((u) => ({ ...u, isDepartmentManager: managerOfMine(u) }))
    // The worker's department manager first, then other Managers, then Admins.
    .sort((a, b) => Number(b.isDepartmentManager) - Number(a.isDepartmentManager) || (a.role === 'MANAGER' ? 0 : 1) - (b.role === 'MANAGER' ? 0 : 1) || a.name.localeCompare(b.name))
  return { approvers, defaultApproverId: approvers.find((a) => a.isDepartmentManager)?.id ?? null }
}

/** People a worker may add as participants: active staff and the workers of their own department. */
export async function participantOptions(workerId: string) {
  const [me] = await db.select({ departmentId: users.departmentId }).from(users).where(eq(users.id, workerId))
  const rows = await db
    .select({ id: users.id, name: users.name, employeeId: users.employeeId, role: users.role, departmentId: users.departmentId, departmentName: departments.name })
    .from(users)
    .leftJoin(departments, eq(departments.id, users.departmentId))
    .where(and(eq(users.isActive, true), ne(users.id, workerId)))
  return rows
    .filter((u) => u.role !== 'WORKER' || (!!me?.departmentId && u.departmentId === me.departmentId))
    .sort((a, b) => (a.role === 'WORKER' ? 1 : 0) - (b.role === 'WORKER' ? 1 : 0) || a.name.localeCompare(b.name))
}

/** The approver and participants of a new request, checked against what the worker may choose. */
async function chosenPeople(workerId: string, input: LeaveInput) {
  const [{ approvers, defaultApproverId }, options] = await Promise.all([leaveApprovers(workerId), participantOptions(workerId)])
  // The department manager is always the approver; only a department without one lets the worker choose.
  const approverId = defaultApproverId ?? input.approverId
  if (approverId && !approvers.some((a) => a.id === approverId)) throw badRequest('Choose an approver from the list')
  const allowed = new Set(options.map((o) => o.id))
  const participantIds = [...new Set(input.participantIds ?? [])]
  if (participantIds.some((id) => !allowed.has(id))) throw badRequest('Choose participants from the list')
  return { approverId: approverId ?? null, participantIds }
}

/**
 * Late Entry / Early Exit: today only (the server's date: another date is refused, whatever the
 * app sends), with a time during the worker's shift; one of each kind a day; not on a day of full
 * leave. Nothing is changed until it is approved.
 */
async function checkTimeRequest(workerId: string, type: typeof leaveTypes.$inferSelect & { kind: TimeKind }, input: LeaveInput, s: LeaveSettings, tx: Transaction | typeof db, excludeId?: string) {
  const today = todayKey()
  if (input.startDate !== today || input.endDate !== today) throw badRequest(`${type.name} can only be requested for today (${formatDateKey(today)}).`)
  if (!input.requestedTime || !HHMM.test(input.requestedTime)) {
    throw badRequest(`${type.name}: enter the time you ${type.kind === 'LATE_ENTRY' ? 'arrive' : 'leave'}`)
  }
  if (type.kind === 'TIME_OFF' && (!input.requestedTimeTo || !HHMM.test(input.requestedTimeTo))) throw badRequest(`${type.name}: enter the time you are back`)
  const span =
    type.kind === 'TIME_OFF'
      ? await timeOffSpan(workerId, today, input.requestedTime, input.requestedTimeTo!)
      : await timeRequestSpan(workerId, type.kind, today, input.requestedTime)
  const others = await tx
    .select({ status: leaveRequests.status, dayPart: leaveRequests.dayPart, kind: leaveTypes.kind, from: leaveRequests.affectsFrom, to: leaveRequests.affectsTo })
    .from(leaveRequests)
    .innerJoin(leaveTypes, eq(leaveTypes.id, leaveRequests.leaveTypeId))
    .where(
      and(
        eq(leaveRequests.workerId, workerId),
        inArray(leaveRequests.status, ['PENDING', 'APPROVED']),
        lte(leaveRequests.startDate, today),
        gte(leaveRequests.endDate, today),
        excludeId ? ne(leaveRequests.id, excludeId) : undefined
      )
    )
  // Several Time Off requests a day are fine, as long as they do not overlap.
  const same = others.find((o) => o.kind === type.kind && (type.kind !== 'TIME_OFF' || (o.from! < span.to && o.to! > span.from)))
  if (same) throw conflict(`You already have ${same.status === 'PENDING' ? 'a pending' : 'an approved'} ${type.name} request for ${type.kind === 'TIME_OFF' ? 'this time' : 'today'}.`)
  if (others.some((o) => o.kind === 'LEAVE' && o.dayPart === 'FULL')) throw conflict(`You have leave for the whole of today: no ${type.name} is needed.`)
  return { type: type as typeof leaveTypes.$inferSelect, days: 0, skipped: 0, settings: s, span: { from: span.from, to: span.to } as { from: Date; to: Date } | null }
}

/**
 * Machine Change: an IPQC worker already on a machine this shift asks for another, for the rest of the
 * shift. One waiting request at a time.
 */
async function checkMachineChange(workerId: string, type: typeof leaveTypes.$inferSelect, input: LeaveInput, s: LeaveSettings, tx: Transaction | typeof db) {
  if (!(await isIpqcWorker(workerId, tx))) throw forbidden(`${type.name} is for IPQC workers only`)
  const now = new Date()
  const today = todayKey(now)
  if (input.startDate !== today || input.endDate !== today) throw badRequest(`${type.name} can only be requested for today (${formatDateKey(today)}).`)
  const [block, current, choices] = [await currentShiftBlock(workerId, now), await lockedMachine(workerId, now, tx), await ipqcMachines(tx)]
  if (!block) throw badRequest('You can change your machine only during your shift.')
  if (!current) throw badRequest('You are not on a machine yet: choose it on your first check of this shift.')
  if (!input.machineToId || !choices.some((m) => m.id === input.machineToId)) throw badRequest('Choose the machine you want to move to')
  if (input.machineToId === current.id) throw badRequest(`You are already on ${current.name}.`)
  const [waiting] = await tx
    .select({ id: leaveRequests.id })
    .from(leaveRequests)
    .where(and(eq(leaveRequests.workerId, workerId), eq(leaveRequests.leaveTypeId, type.id), eq(leaveRequests.status, 'PENDING'), gt(leaveRequests.affectsTo, now)))
    .limit(1)
  if (waiting) throw conflict(`You already have a pending ${type.name} request.`)
  return { type, days: 0, skipped: 0, settings: s, span: { from: now, to: block.end } as { from: Date; to: Date } | null, machineFromId: current.id }
}

/**
 * The dates in a range on which this worker already works: the plant is open for them (a weekly off
 * does not count for a department with its own weekly day off) and they have no day off of their own.
 */
async function workingDatesOf(workerId: string, fromKey: string, toKey: string) {
  const [states, offs, own] = await Promise.all([dayStates(parseDateKey(fromKey), parseDateKey(toKey)), workerDayOffs([workerId], fromKey, toKey), ownWeeklyOffWorkers()])
  const myOffs = offs.get(workerId)
  return states
    .filter((st) => {
      const plantOff = st.closed && !(st.source === 'WEEKLY' && own.has(workerId))
      return !plantOff && !myOffs?.has(st.date)
    })
    .map((st) => st.date)
}

/** Checks a leave request against the rules; returns the days it counts. Used to apply and to preview. */
export async function checkLeave(workerId: string, input: LeaveInput, _hasAttachment: boolean, tx: Transaction | typeof db = db, excludeId?: string) {
  const s = await getLeaveSettings()
  const [type] = await tx.select().from(leaveTypes).where(eq(leaveTypes.id, input.leaveTypeId))
  if (!type || !type.isActive) throw badRequest('Choose a leave type')
  if (!isDateKey(input.startDate) || !isDateKey(input.endDate)) throw badRequest('Choose valid dates')
  if (type.kind === 'MACHINE_CHANGE') return checkMachineChange(workerId, type, input, s, tx)
  if (isTimeKind(type.kind)) return checkTimeRequest(workerId, { ...type, kind: type.kind }, input, s, tx, excludeId)
  if (input.endDate < input.startDate) throw badRequest('The end date must be on or after the start date')
  if (input.dayPart !== 'FULL') {
    if (!type.allowHalfDay) throw badRequest(`${type.name} cannot be taken as a half day`)
    if (input.startDate !== input.endDate) throw badRequest('A half day is one date: choose the same start and end date')
  }
  const today = todayKey()
  const earliest = dateKey(addDays(parseDateKey(today), -s.maxPastDays))
  if (input.startDate < earliest) {
    throw badRequest(s.maxPastDays ? `Leave can start at most ${s.maxPastDays} day${s.maxPastDays === 1 ? '' : 's'} back (from ${formatDateKey(earliest)})` : 'Leave cannot start in the past')
  }
  if (type.advanceNoticeDays > 0) {
    const first = dateKey(addDays(parseDateKey(today), type.advanceNoticeDays))
    if (input.startDate < first) throw badRequest(`${type.name} must be requested ${type.advanceNoticeDays} day${type.advanceNoticeDays === 1 ? '' : 's'} ahead: the earliest start is ${formatDateKey(first)}`)
  }
  const spanDays = (parseDateKey(input.endDate).getTime() - parseDateKey(input.startDate).getTime()) / 86_400_000 + 1
  if (spanDays > 366) throw badRequest('A leave request can cover at most one year')

  // Overlap with the worker's pending or approved leave (two different halves of one day are fine).
  const overlapping = await tx
    .select({ id: leaveRequests.id, startDate: leaveRequests.startDate, endDate: leaveRequests.endDate, dayPart: leaveRequests.dayPart, status: leaveRequests.status })
    .from(leaveRequests)
    // A Late Entry / Early Exit on a date does not stop leave on it.
    .innerJoin(leaveTypes, and(eq(leaveTypes.id, leaveRequests.leaveTypeId), inArray(leaveTypes.kind, DAY_KINDS)))
    .where(
      and(
        eq(leaveRequests.workerId, workerId),
        inArray(leaveRequests.status, ['PENDING', 'APPROVED']),
        lte(leaveRequests.startDate, input.endDate),
        gte(leaveRequests.endDate, input.startDate),
        excludeId ? ne(leaveRequests.id, excludeId) : undefined
      )
    )
  const clash = overlapping.find((o) => !(input.dayPart !== 'FULL' && o.dayPart !== 'FULL' && o.dayPart !== input.dayPart))
  if (clash) {
    throw conflict(
      `You already have ${clash.status === 'PENDING' ? 'a pending' : 'an approved'} leave for ${formatDateKey(clash.startDate)}${clash.endDate !== clash.startDate ? ` – ${formatDateKey(clash.endDate)}` : ''}. Cancel it first, or choose other dates.`
    )
  }

  // On Duty: coming to work on days the worker is normally off. Every date must be one of those, and
  // every one counts (no leave balance is used).
  if (type.kind === 'ON_DUTY') {
    const working = await workingDatesOf(workerId, input.startDate, input.endDate)
    if (working.length) {
      throw badRequest(
        `On Duty is for your days off (weekly off, holiday or your own day off). You already work on ${working.slice(0, 3).map(formatDateKey).join(', ')}${working.length > 3 ? ` and ${working.length - 3} more` : ''}.`
      )
    }
    const count = (parseDateKey(input.endDate).getTime() - parseDateKey(input.startDate).getTime()) / 86_400_000 + 1
    return { type, days: input.dayPart === 'FULL' ? count : 0.5, skipped: 0, settings: s, span: null as { from: Date; to: Date } | null }
  }

  const { days, skipped } = await countLeaveDays(input.startDate, input.endDate, input.dayPart, s)
  if (type.maxConsecutiveDays !== null && days > type.maxConsecutiveDays) {
    throw badRequest(`${type.name} can be at most ${type.maxConsecutiveDays} day${type.maxConsecutiveDays === 1 ? '' : 's'} at a time (this is ${days})`)
  }
  if (type.annualQuota !== null) {
    const { balances } = await balancesFor([workerId], input.startDate, s)
    const row = balances.get(workerId)?.find((b) => b.leaveTypeId === type.id)
    const left = row?.remaining ?? 0
    if (days > left) {
      throw badRequest(
        left <= 0
          ? `No ${type.name} balance left for this leave year${row && row.pending ? ` (${row.pending} day${row.pending === 1 ? '' : 's'} already pending)` : ''}.`
          : `Not enough ${type.name} balance: ${left} day${left === 1 ? '' : 's'} left, this request is ${days}.`
      )
    }
  }
  return { type, days, skipped, settings: s, span: null as { from: Date; to: Date } | null }
}

export async function applyForLeave(req: Request, worker: Actor, input: LeaveInput, file?: Express.Multer.File, tellApprover = true) {
  const stored = await storeAttachment(file)
  try {
    const people = await chosenPeople(worker.id, input)
    const row = await db.transaction(async (tx) => {
      await lockWorker(tx, worker.id)
      const checked = await checkLeave(worker.id, input, !!stored, tx)
      const { days, type, span } = checked
      const timed = isTodayKind(type.kind)
      const machineFromId = 'machineFromId' in checked ? (checked.machineFromId as string) : null
      const customType = type.isCustom && !timed ? (input.customType ?? '').trim() : ''
      if (type.isCustom && !timed && customType.length < 2) throw badRequest(`${type.name}: enter the name of your leave (e.g. Marriage leave)`)
      const [row] = await tx
        .insert(leaveRequests)
        .values({
          workerId: worker.id,
          leaveTypeId: input.leaveTypeId,
          customType: customType || null,
          dayPart: timed ? 'FULL' : input.dayPart,
          startDate: input.startDate,
          endDate: input.endDate,
          days,
          reason: input.reason,
          requestedTime: isTimeKind(type.kind) ? input.requestedTime : null,
          requestedTimeTo: type.kind === 'TIME_OFF' ? input.requestedTimeTo : null,
          machineFromId,
          machineToId: machineFromId ? input.machineToId : null,
          affectsFrom: span?.from ?? null,
          affectsTo: span?.to ?? null,
          approverId: people.approverId,
          participantIds: people.participantIds,
          ...(stored ?? {})
        })
        .returning()
      const { requestedTime, ...rest } = input
      await audit(
        req,
        'SUBMIT_LEAVE',
        'LeaveRequest',
        row.id,
        {
          newValue: {
            worker: `${worker.name} (${worker.employeeId})`,
            ...rest,
            ...(timed ? { type: type.name, date: input.startDate, time: requestedTime, covers: { from: span?.from, to: span?.to } } : { days }),
            attachment: stored?.attachmentName ?? null
          }
        },
        tx
      )
      return row
    })
    const [dto] = await listLeaveRequests({ ids: [row.id] })
    if (tellApprover) void notifySubmitted('leave', dto)
    return dto
  } catch (err) {
    if (stored) await fs.rm(attachmentFile(stored.attachmentPath), { force: true }).catch(() => {})
    throw err
  }
}

export interface ShiftChangeInput {
  requestedShiftId: string
  startDate: string
  endDate: string
  reason: string
}

export async function checkShiftChange(workerId: string, input: ShiftChangeInput, tx: Transaction | typeof db = db) {
  const s = await getLeaveSettings()
  const [worker] = await tx.select({ shiftId: users.shiftId }).from(users).where(eq(users.id, workerId))
  const [shift] = await tx.select().from(shifts).where(eq(shifts.id, input.requestedShiftId))
  if (!shift || !shift.isActive) throw badRequest('Choose the shift you want to work')
  if (worker?.shiftId === shift.id) throw badRequest(`You already work ${shift.name}`)
  if (!isDateKey(input.startDate) || !isDateKey(input.endDate)) throw badRequest('Choose valid dates')
  if (input.endDate < input.startDate) throw badRequest('The end date must be on or after the start date')
  if (input.startDate < todayKey()) throw badRequest('A shift change cannot start in the past')
  const span = (parseDateKey(input.endDate).getTime() - parseDateKey(input.startDate).getTime()) / 86_400_000 + 1
  if (span > s.maxShiftChangeDays) throw badRequest(`A shift change can cover at most ${s.maxShiftChangeDays} days`)
  const [clash] = await tx
    .select({ startDate: shiftChangeRequests.startDate, endDate: shiftChangeRequests.endDate, status: shiftChangeRequests.status })
    .from(shiftChangeRequests)
    .where(
      and(
        eq(shiftChangeRequests.workerId, workerId),
        inArray(shiftChangeRequests.status, ['PENDING', 'APPROVED']),
        lte(shiftChangeRequests.startDate, input.endDate),
        gte(shiftChangeRequests.endDate, input.startDate)
      )
    )
    .limit(1)
  if (clash) {
    throw conflict(
      `You already have ${clash.status === 'PENDING' ? 'a pending' : 'an approved'} shift change for ${formatDateKey(clash.startDate)}${clash.endDate !== clash.startDate ? ` – ${formatDateKey(clash.endDate)}` : ''}.`
    )
  }
  return { currentShiftId: worker?.shiftId ?? null, shift }
}

export async function requestShiftChange(req: Request, worker: Actor, input: ShiftChangeInput, file?: Express.Multer.File) {
  const stored = await storeAttachment(file)
  try {
    const row = await db.transaction(async (tx) => {
      await lockWorker(tx, worker.id)
      const { currentShiftId, shift } = await checkShiftChange(worker.id, input, tx)
      const [row] = await tx
        .insert(shiftChangeRequests)
        .values({ workerId: worker.id, currentShiftId, requestedShiftId: shift.id, startDate: input.startDate, endDate: input.endDate, reason: input.reason, ...(stored ?? {}) })
        .returning()
      await audit(req, 'SUBMIT_SHIFT_CHANGE', 'ShiftChangeRequest', row.id, { newValue: { worker: `${worker.name} (${worker.employeeId})`, ...input, shift: shift.name } }, tx)
      return row
    })
    const [dto] = await listShiftChanges({ ids: [row.id] })
    void notifySubmitted('shift', dto)
    return dto
  } catch (err) {
    if (stored) await fs.rm(attachmentFile(stored.attachmentPath), { force: true }).catch(() => {})
    throw err
  }
}

// ---------------------------------------------------------------------------- Requests: deciding, cancelling

export type RequestKind = 'leave' | 'shift'

/**
 * Approves or rejects a pending request (Leave approve permission, checked by the route). Claimed
 * with the row locked, so a request is decided once: a second decision gets 409 and sends nothing.
 */
export async function decideRequest(req: Request, kind: RequestKind, id: string, approve: boolean, comment: string | null) {
  const actor = req.user!
  const table = kind === 'leave' ? leaveRequests : shiftChangeRequests
  const result = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(table).where(eq(table.id, id)).for('update')
    if (!row) throw notFound(kind === 'leave' ? 'Leave request' : 'Shift change request')
    if (row.status !== 'PENDING') throw conflict(`This request is already ${row.status.toLowerCase()}`)
    // Nobody decides their own request.
    if (row.workerId === actor.id) throw forbidden('You cannot decide your own request')
    const leaveRow = kind === 'leave' ? (row as typeof leaveRequests.$inferSelect) : null
    const [leaveType] = leaveRow ? await tx.select().from(leaveTypes).where(eq(leaveTypes.id, leaveRow.leaveTypeId)) : []
    const timed = isTimeKind(leaveType?.kind)
    const todayOnly = isTodayKind(leaveType?.kind)
    if (approve && leaveType?.kind === 'MACHINE_CHANGE' && leaveRow!.affectsTo! <= new Date()) throw conflict('That shift is over, so this change has no effect any more. Reject it.')
    if (approve && leaveRow && !todayOnly) {
      // The balance is checked again: other leave may have been approved since it was sent.
      const r = leaveRow
      const type = leaveType
      if (type?.annualQuota !== null && type) {
        const { balances } = await balancesFor([r.workerId], r.startDate)
        const b = balances.get(r.workerId)?.find((x) => x.leaveTypeId === type.id)
        // This request is counted in pending; what is left without it must cover it.
        const left = (b?.remaining ?? 0) + r.days
        if (r.days > left) throw conflict(`Not enough ${type.name} balance to approve: ${round(left)} day${left === 1 ? '' : 's'} left, this request is ${r.days}`)
      }
    }
    const now = new Date()
    await tx
      .update(table)
      .set({ status: approve ? 'APPROVED' : 'REJECTED', decidedById: actor.id, decidedAt: now, decisionComment: comment, updatedAt: now })
      .where(eq(table.id, id))
    // Late Entry / Early Exit approved: that shift's unfinished tasks before the arrival (after the
    // leaving time) are excused, here and only here: the request was PENDING under the row lock,
    // so this runs once. Completed tasks, other days and other workers are not touched.
    let removed: string[] | null = null
    if (approve && timed && leaveRow) {
      removed =
        leaveRow.affectsFrom && leaveRow.affectsTo
          ? (
              await tx
                .update(qualityChecks)
                .set({ status: 'EXCUSED', leaveRequestId: id })
                .where(
                  and(
                    eq(qualityChecks.workerId, leaveRow.workerId),
                    isNull(qualityChecks.submittedAt),
                    inArray(qualityChecks.status, ['PENDING', 'DUE', 'MISSED']),
                    gte(qualityChecks.scheduledAt, leaveRow.affectsFrom),
                    lt(qualityChecks.scheduledAt, leaveRow.affectsTo)
                  )
                )
                .returning({ code: qualityChecks.code })
            ).map((c) => c.code)
          : []
    }
    // The ones already over: Missed before this was approved, or still open when the worker left.
    if (approve && leaveRow && leaveType && AWAY_KINDS.includes(leaveType.kind)) removed = [...(removed ?? []), ...(await excuseWhileAway({ ...leaveRow, kind: leaveType.kind }, now, tx))]
    if (approve && timed && removed) {
      await tx.update(leaveRequests).set({ tasksRemovedAt: now, tasksRemoved: removed.length }).where(eq(leaveRequests.id, id))
    }
    // On another machine now: the old one's maintenance no longer keeps the worker's tasks away.
    if (approve && leaveType?.kind === 'MACHINE_CHANGE' && leaveRow?.machineToId) await endMaintenance(leaveRow.workerId, { exceptMachineId: leaveRow.machineToId }, now, tx)
    await audit(
      req,
      `${approve ? 'APPROVE' : 'REJECT'}_${kind === 'leave' ? 'LEAVE' : 'SHIFT_CHANGE'}`,
      kind === 'leave' ? 'LeaveRequest' : 'ShiftChangeRequest',
      id,
      {
        oldValue: { status: 'PENDING' },
        newValue: {
          status: approve ? 'APPROVED' : 'REJECTED',
          comment,
          decidedBy: `${actor.name} (${actor.employeeId})`,
          at: now.toISOString(),
          ...(timed && leaveType ? { type: leaveType.name, date: leaveRow?.startDate, time: leaveRow?.requestedTime } : {}),
          ...(removed ? { excusedTasks: removed } : {})
        }
      },
      tx
    )
    return { ...row, todayOnly }
  })
  // Requests about today's shift: only that shift's tasks (above); the scheduler skips the stretch from now on.
  if (approve && result.todayOnly) invalidateCheckGeneration()
  else if (approve) await replanChecks(result.workerId, result.startDate, result.endDate)
  const dto = kind === 'leave' ? (await listLeaveRequests({ ids: [id] }))[0] : (await listShiftChanges({ ids: [id] }))[0]
  void notifyDecided(kind, dto)
  return dto
}

/**
 * Leave the Super Admin enters for a worker who called and is not at the plant: approved at once, so the
 * worker has no tasks on those days and the ones already missed in them are excused. `days` are calendar
 * days from the first one. Nobody is asked to approve it; the worker is told.
 */
export async function addLeaveFor(req: Request, workerId: string, input: { startDate: string; days: number; reason: string }) {
  const [worker] = await db
    .select({ id: users.id, name: users.name, employeeId: users.employeeId })
    .from(users)
    .where(and(eq(users.id, workerId), eq(users.role, 'WORKER'), eq(users.isActive, true)))
  if (!worker) throw notFound('Worker')
  const types = await db.select().from(leaveTypes).where(and(eq(leaveTypes.kind, 'LEAVE'), eq(leaveTypes.isActive, true)))
  const type = types.find((t) => t.isCustom) ?? types[0]
  if (!type) throw badRequest('No leave type is active. Turn one on in Leave Settings first.')
  const endDate = dateKey(addDays(parseDateKey(input.startDate), input.days - 1))
  try {
    const leave = await applyForLeave(req, worker, { leaveTypeId: type.id, customType: 'Urgent Leave', dayPart: 'FULL', startDate: input.startDate, endDate, reason: input.reason }, undefined, false)
    return await decideRequest(req, 'leave', leave.id, true, null)
  } catch (err) {
    // The leave rules speak to the worker.
    if (err instanceof HttpError) throw new HttpError(err.status, err.message.replace('You already have', `${worker.name} already has`))
    throw err
  }
}

/**
 * Cancels a request. The worker: their own pending one, or an approved one not started yet (when the
 * settings allow it). Staff with Leave edit: any pending or approved one. Cancelling approved leave
 * gives the days back and the worker's checks on those days are made again.
 */
export async function cancelRequest(req: Request, kind: RequestKind, id: string, asWorker: boolean) {
  const actor = req.user!
  const table = kind === 'leave' ? leaveRequests : shiftChangeRequests
  const s = await getLeaveSettings()
  const row = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(table).where(eq(table.id, id)).for('update')
    if (!row || (asWorker && row.workerId !== actor.id)) throw notFound(kind === 'leave' ? 'Leave request' : 'Shift change request')
    if (row.status !== 'PENDING' && row.status !== 'APPROVED') throw conflict(`This request is already ${row.status.toLowerCase()}`)
    if (asWorker && row.status === 'APPROVED') {
      if (!s.workerCanCancelApproved) throw forbidden('An approved request can only be cancelled by your supervisor')
      if (row.startDate <= todayKey()) throw badRequest('It has already started: ask your supervisor to cancel it')
    }
    const now = new Date()
    await tx.update(table).set({ status: 'CANCELLED', cancelledById: actor.id, cancelledAt: now, updatedAt: now }).where(eq(table.id, id))
    // An approved request cancelled by staff: the tasks it excused count again
    // (Missed once their time is over, open otherwise).
    let restored = 0
    let timed = false
    let todayOnly = false
    if (kind === 'leave') {
      const [type] = await tx.select({ kind: leaveTypes.kind }).from(leaveTypes).where(eq(leaveTypes.id, (row as typeof leaveRequests.$inferSelect).leaveTypeId))
      timed = isTimeKind(type?.kind)
      todayOnly = isTodayKind(type?.kind)
      if (row.status === 'APPROVED') {
        restored = (
          await tx
            .update(qualityChecks)
            .set({ status: sql`case when ${qualityChecks.windowEndsAt} < now() then 'MISSED'::check_status else 'PENDING'::check_status end`, leaveRequestId: null })
            .where(
              and(
                eq(qualityChecks.leaveRequestId, id),
                eq(qualityChecks.status, 'EXCUSED'),
                // A reminder-only check is never Missed and has its next one already: it stays excused.
                sql`not exists (select 1 from ${activities} where ${activities.id} = ${qualityChecks.activityId} and ${activities.reminderOnly})`
              )
            )
            .returning({ id: qualityChecks.id })
        ).length
      }
    }
    await audit(req, `CANCEL_${kind === 'leave' ? 'LEAVE' : 'SHIFT_CHANGE'}`, kind === 'leave' ? 'LeaveRequest' : 'ShiftChangeRequest', id, {
      oldValue: { status: row.status },
      newValue: { status: 'CANCELLED', by: `${actor.name} (${actor.employeeId})`, ...((timed || restored) && row.status === 'APPROVED' ? { tasksRestored: restored } : {}) }
    }, tx)
    return { ...row, todayOnly }
  })
  // The days of an approved request are normal work days again.
  if (row.status === 'APPROVED' && row.todayOnly) invalidateCheckGeneration()
  else if (row.status === 'APPROVED') await replanChecks(row.workerId, row.startDate, row.endDate)
  return kind === 'leave' ? (await listLeaveRequests({ ids: [id] }))[0] : (await listShiftChanges({ ids: [id] }))[0]
}

// ---------------------------------------------------------------------------- Calendar and reports

/** Leave and shift changes between two dates, with the plant's closed days, for the calendar. */
export async function leaveCalendar(fromKey: string, toKey: string, includePending: boolean, workerIds?: string[] | null) {
  const statuses: RequestStatus[] = includePending ? ['APPROVED', 'PENDING'] : ['APPROVED']
  const [leave, changes, days] = await Promise.all([
    listLeaveRequests({ from: fromKey, to: toKey, limit: 2000, workerIds }),
    listShiftChanges({ from: fromKey, to: toKey, limit: 2000, workerIds }),
    dayStates(parseDateKey(fromKey), parseDateKey(toKey))
  ])
  return {
    // Late Entry / Early Exit are not days off: not on the leave calendar.
    leave: leave.filter((l) => statuses.includes(l.status) && !isTodayKind(l.kind)),
    shiftChanges: changes.filter((c) => statuses.includes(c.status)),
    closedDays: days.filter((d) => d.closed).map((d) => ({ date: d.date, label: d.label }))
  }
}

/** Every active worker's balance in the leave year of `atKey`, with taken days per type in the period. */
export async function leaveReport(atKey: string, scope?: DepartmentScope) {
  const s = await getLeaveSettings()
  const people = await db
    .select({ id: users.id, name: users.name, employeeId: users.employeeId, isActive: users.isActive, designation: users.designation, department: departments.name })
    .from(users)
    .leftJoin(departments, eq(departments.id, users.departmentId))
    // Test accounts are never in a report.
    .where(and(eq(users.role, 'WORKER'), eq(users.isTestAccount, false), scope ? workerScopeWhere(scope) : undefined))
    .orderBy(asc(users.name))
  const { year, balances } = await balancesFor(
    people.map((p) => p.id),
    atKey,
    s
  )
  return {
    year,
    rows: people
      .filter((p) => p.isActive || (balances.get(p.id) ?? []).some((b) => b.used || b.pending))
      .map((p) => ({ workerId: p.id, name: p.name, employeeId: p.employeeId, designation: p.designation, department: p.department, balances: balances.get(p.id) ?? [] }))
  }
}

// ---------------------------------------------------------------------------- Emails and push

const esc = (v: unknown) =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const unique = (list: (string | null | undefined)[]) => [...new Map(list.filter((e): e is string => !!e && EMAIL_RE.test(e.trim())).map((e) => [e.trim().toLowerCase(), e.trim()])).values()]

/**
 * The staff who may approve this worker's requests and have an email on their account (Super
 * Admins included). A Manager only for the workers of their own department.
 */
async function approverEmails(workerId?: string) {
  const deptManagers = new Set(workerId ? (await departmentManagersOf(workerId)).map((m) => m.id) : [])
  const staff = await db
    .select({ id: users.id, role: users.role, email: users.email })
    .from(users)
    .where(and(inArray(users.role, ['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'HOD']), eq(users.isActive, true)))
  const result: string[] = []
  for (const u of staff) {
    if (!u.email) continue
    // Hierarchy: only the worker's own department manager, never another department's.
    if (u.role === 'MANAGER' && workerId && !deptManagers.has(u.id)) continue
    if (u.role === 'SUPER_ADMIN' || (await loadActions(u.id, u.role)).leave.approve) result.push(u.email)
  }
  return result
}

function table(rows: [string, string][]) {
  return `<table cellpadding="6" style="border-collapse:collapse;font-size:14px">${rows
    .map(([k, v]) => `<tr><td style="color:#64748b;vertical-align:top;white-space:nowrap">${esc(k)}</td><td style="color:#0f172a"><b>${esc(v)}</b></td></tr>`)
    .join('')}</table>`
}
function emailHtml(intro: string, rows: [string, string][], outro: string) {
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#1e293b;line-height:1.5">${intro}${table(rows)}${outro}</div>`
}
const text = (intro: string, rows: [string, string][], outro: string) =>
  `${intro.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ')}\n\n${rows.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n${outro.replace(/<br\s*\/?>/g, '\n').replace(/<[^>]+>/g, '')}`

const range = (a: string, b: string) => (a === b ? formatDateKey(a) : `${formatDateKey(a)} – ${formatDateKey(b)}`)

async function sendLeaveEmail(recipients: string[], subject: string, intro: string, rows: [string, string][], outro: string) {
  if (!recipients.length) return
  const { getReportSharingSettings } = await import('./automatedReports')
  const smtp = smtpOf(await getReportSharingSettings())
  await sendLoggedEmail({
    log: { trigger: 'LEAVE', recipients, subject, checkIds: [], checksCount: 0 },
    mail: { subject, html: emailHtml(intro, rows, outro), text: text(intro, rows, outro) },
    smtp
  }).catch((err) => console.error(JSON.stringify({ event: 'leave_email_failed', subject, error: err instanceof Error ? err.message : String(err) })))
}

const leaveRows = (d: LeaveDto): [string, string][] =>
  isTodayKind(d.kind)
    ? [
        ['Employee Name', d.workerName],
        ['Employee ID', d.workerEmployeeId],
        ['Department', d.departmentName ?? '—'],
        ['Request Type', d.leaveTypeName],
        ['Date', formatDateKey(d.startDate)],
        d.kind === 'MACHINE_CHANGE'
          ? ['Machine', d.dayPartLabel]
          : d.kind === 'TIME_OFF'
            ? ['Time Away', d.dayPartLabel]
            : [d.kind === 'LATE_ENTRY' ? 'Arrival Time' : 'Leaving Time', d.requestedTime ? clock12(d.requestedTime) : '—'],
        ...(d.tasksRemovedAt ? [['Tasks Excused', String(d.tasksRemoved ?? 0)] as [string, string]] : [])
      ]
    : [
  ['Employee Name', d.workerName],
  ['Employee ID', d.workerEmployeeId],
  ['Department', d.departmentName ?? '—'],
  ['Leave Type', d.leaveTypeName],
  ['Leave Duration', d.dayPart === 'FULL' ? 'Full Day' : d.dayPart === 'FIRST_HALF' ? 'Half Day (First Half)' : 'Half Day (Second Half)'],
  ['From Date', formatDateKey(d.startDate)],
  ['To Date', formatDateKey(d.endDate)],
  ['Total Leave Days', String(d.days)]
      ]
const shiftRows = (d: ShiftChangeDto): [string, string][] => [
  ['Employee Name', d.workerName],
  ['Employee ID', d.workerEmployeeId],
  ['Department', d.departmentName ?? '—'],
  ['Current Shift', d.currentShiftName ? `${d.currentShiftName} (${d.currentShiftTime})` : '—'],
  ['Requested Shift', `${d.requestedShiftName} (${d.requestedShiftTime})`],
  ['Dates', range(d.startDate, d.endDate)]
]

/** The approver's and participants' email addresses (those that have one on their account). */
async function peopleOf(l: LeaveDto) {
  const ids = [...new Set([l.approverId, ...(l.participantIds ?? [])].filter((x): x is string => !!x))]
  const rows = ids.length ? await db.select({ id: users.id, email: users.email }).from(users).where(inArray(users.id, ids)) : []
  const emailOf = new Map(rows.map((r) => [r.id, r.email]))
  return {
    approverEmail: l.approverId ? (emailOf.get(l.approverId) ?? null) : null,
    participantEmails: (l.participantIds ?? []).map((id) => emailOf.get(id) ?? null)
  }
}

/** The Approver and Participants lines of a leave email. */
const peopleRows = (l: LeaveDto): [string, string][] => [
  ['Approver', l.approverName ?? '—'],
  ...(l.participants.length ? [['Participants', l.participants.map((p) => p.name).join(', ')] as [string, string]] : [])
]

/** A new request: to the approvers (and the configured extra addresses), a copy to the Super Admin. */
async function notifySubmitted(kind: RequestKind, d: LeaveDto | ShiftChangeDto) {
  const s = await getLeaveSettings()
  const to = unique([...(s.notify.approvers ? await approverEmails(d.workerId) : []), ...s.notify.approverEmails, s.notify.copySuperAdmin ? s.notify.superAdminEmail : null, ...s.notify.ccEmails])
  if (kind === 'leave') {
    const l = d as LeaveDto
    // The chosen approver and the participants are always told, whatever the email settings.
    const people = await peopleOf(l)
    await sendLeaveEmail(
      unique([...to, people.approverEmail, ...people.participantEmails]),
      `New Leave Request – ${l.workerName}`,
      `<p>A new leave request is waiting for approval${l.approverName ? ` by <b>${esc(l.approverName)}</b>` : ''}.</p>`,
      [...leaveRows(l), ...peopleRows(l), ['Reason', l.reason], ['Applied On', formatDateKey(dateKey(new Date(l.createdAt)))]],
      `<p>Open <b>Leave Management → Leave Approval</b> in the admin panel to approve or reject it.</p><p>Regards,<br>HR / Leave Management System</p>`
    )
    const what = `${l.workerName}: ${l.leaveTypeName}, ${isTodayKind(l.kind) ? l.dayPartLabel : range(l.startDate, l.endDate)}`
    const push = (userId: string, title: string) =>
      sendToUser(userId, title, what, { type: 'LEAVE_REQUEST', kind, id: l.id }).catch((err) =>
        console.error(JSON.stringify({ event: 'leave_push_failed', id: l.id, error: err instanceof Error ? err.message : String(err) }))
      )
    // The worker waits for these two on the floor: every manager of the department is told, not just one.
    const urgent = l.kind === 'TIME_OFF' || l.kind === 'MACHINE_CHANGE'
    const approvers = urgent ? [...new Set([l.approverId, ...(await departmentManagersOf(l.workerId)).map((m) => m.id)])] : [l.approverId]
    for (const id of approvers) if (id) await push(id, `${urgent ? l.leaveTypeName : 'Leave'} request for your approval`)
    for (const id of l.participantIds ?? []) if (id !== l.approverId) await push(id, 'You were added to a leave request')
  } else {
    const c = d as ShiftChangeDto
    await sendLeaveEmail(
      to,
      `New Shift Change Request – ${c.workerName}`,
      `<p>A new shift change request is waiting for approval.</p>`,
      [...shiftRows(c), ['Reason', c.reason], ['Applied On', formatDateKey(dateKey(new Date(c.createdAt)))]],
      `<p>Open <b>Leave Management → Shift Change Approval</b> in the admin panel to approve or reject it.</p><p>Regards,<br>HR / Leave Management System</p>`
    )
    // The worker's department manager gets it on their phone too.
    for (const m of await departmentManagersOf(c.workerId)) {
      await sendToUser(m.id, 'Shift change for your approval', `${c.workerName}: ${c.requestedShiftName}, ${range(c.startDate, c.endDate)}`, { type: 'LEAVE_REQUEST', kind, id: c.id }).catch(() => undefined)
    }
  }
}

/**
 * Whether workers have Leave in the app: the Worker role's "Leave in the app" permission, the one
 * switch the Super Admin turns on or off for every worker (Leave Settings, Roles & Permissions).
 * Workers have no permissions of their own, so this decides it for all of them.
 */
export async function workerLeaveEnabled(tx?: Transaction) {
  return (await loadRoleMatrix('WORKER', tx)).app_leave.create
}

/**
 * A decision: to the worker (email on their account) and the copies; a push to the worker's phone.
 * While leave is switched off for workers, nothing goes to the worker; the copies still do.
 */
async function notifyDecided(kind: RequestKind, d: LeaveDto | ShiftChangeDto) {
  const s = await getLeaveSettings()
  const toWorker = await workerLeaveEnabled()
  const approved = d.status === 'APPROVED'
  const word = approved ? 'Approved' : 'Rejected'
  const what = kind === 'leave' ? 'Leave Request' : 'Shift Change Request'
  const [worker] = await db.select({ email: users.email }).from(users).where(eq(users.id, d.workerId))
  // The participants of a leave request are told the decision too.
  const people = kind === 'leave' ? await peopleOf(d as LeaveDto) : null
  const to = unique([s.notify.worker && toWorker ? worker?.email : null, s.notify.copySuperAdmin ? s.notify.superAdminEmail : null, ...s.notify.ccEmails, ...(people?.participantEmails ?? [])])
  if (kind === 'leave') {
    const l = d as LeaveDto
    for (const id of l.participantIds ?? []) {
      await sendToUser(id, `Leave ${word.toLowerCase()}`, `${l.workerName}: ${l.leaveTypeName}, ${isTodayKind(l.kind) ? l.dayPartLabel : range(l.startDate, l.endDate)}`, {
        type: 'LEAVE_REQUEST',
        kind,
        id: l.id
      }).catch(() => undefined)
    }
  }
  const rows: [string, string][] = [
    ...(kind === 'leave' ? [...leaveRows(d as LeaveDto), ...peopleRows(d as LeaveDto)] : shiftRows(d as ShiftChangeDto)),
    [approved ? 'Approved By' : 'Rejected By', d.decidedByName ?? '—'],
    ['Remarks', d.decisionComment || '—']
  ]
  await sendLeaveEmail(
    to,
    `${what} ${word} – ${d.workerName}`,
    `<p>Dear ${esc(d.workerName)},</p><p>Your ${what.toLowerCase()} has been reviewed and <b>${word.toLowerCase()}</b>.</p>`,
    rows,
    `<p>Please contact your manager if you need any further clarification.</p><p>Regards,<br>HR / Leave Management System</p>`
  )
  if (!toWorker) return
  const dates = range(d.startDate, d.endDate)
  await sendToUser(
    d.workerId,
    `${kind !== 'leave' ? 'Shift change' : isTodayKind((d as LeaveDto).kind) ? (d as LeaveDto).leaveTypeName : 'Leave'} ${word.toLowerCase()}`,
    kind === 'leave'
      ? isTodayKind((d as LeaveDto).kind)
        ? `${(d as LeaveDto).leaveTypeName}, ${(d as LeaveDto).dayPartLabel}${approved && isTimeKind((d as LeaveDto).kind) ? ` · ${(d as LeaveDto).tasksRemoved ?? 0} task${(d as LeaveDto).tasksRemoved === 1 ? '' : 's'} excused` : ''}${d.decisionComment ? ` · ${d.decisionComment}` : ''}`
        : `${(d as LeaveDto).leaveTypeName}, ${dates}${d.decisionComment ? ` · ${d.decisionComment}` : ''}`
      : `${(d as ShiftChangeDto).requestedShiftName}, ${dates}${d.decisionComment ? ` · ${d.decisionComment}` : ''}`,
    { type: 'LEAVE_DECISION', kind, id: d.id, status: d.status }
  ).catch((err) => console.error(JSON.stringify({ event: 'leave_push_failed', id: d.id, error: err instanceof Error ? err.message : String(err) })))
}

/**
 * Makes sure an On Duty request type exists (coming to work on a day off, e.g. the weekly off, for a work
 * requirement; once approved the worker gets that day's tasks): no quota, paid,
 * half days allowed. Runs at start-up; an existing one (or one an Admin renamed) is left as it is.
 */
export async function ensureOnDutyType() {
  const [existing] = await db.select({ id: leaveTypes.id }).from(leaveTypes).where(eq(leaveTypes.kind, 'ON_DUTY'))
  if (existing) return false
  const rows = await db
    .insert(leaveTypes)
    .values({ name: 'On Duty', code: 'OD', annualQuota: null, isPaid: true, allowHalfDay: true, kind: 'ON_DUTY', sortOrder: 3 })
    .onConflictDoNothing()
    .returning({ id: leaveTypes.id })
  return rows.length > 0
}

/** The worker's own leave page in the app: types, balances, requests and the shifts to choose from. */
export async function workerLeaveOverview(workerId: string) {
  const s = await getLeaveSettings()
  const [types, { year, balances }, leave, changes, shiftList, [me], approverList, participantList] = await Promise.all([
    db.select().from(leaveTypes).where(eq(leaveTypes.isActive, true)).orderBy(asc(leaveTypes.sortOrder), asc(leaveTypes.name)),
    balancesFor([workerId], todayKey(), s),
    listLeaveRequests({ workerId, limit: 200 }),
    listShiftChanges({ workerId, limit: 200 }),
    db.select({ id: shifts.id, name: shifts.name, startTime: shifts.startTime, endTime: shifts.endTime, departmentIds: shifts.departmentIds }).from(shifts).where(eq(shifts.isActive, true)).orderBy(asc(shifts.startTime)),
    db.select({ shiftId: users.shiftId, departmentId: users.departmentId }).from(users).where(eq(users.id, workerId)),
    leaveApprovers(workerId),
    participantOptions(workerId)
  ])
  const person = (u: { id: string; name: string; employeeId: string; role: string; departmentName: string | null }) => ({
    id: u.id,
    name: u.name,
    employeeId: u.employeeId,
    role: u.role,
    departmentName: u.departmentName
  })
  // Machine Change: IPQC workers only, with the machine they are on (null: not on one yet) and the others.
  const ipqc = await isIpqcWorker(workerId)
  const [current, machineList] = ipqc ? await Promise.all([lockedMachine(workerId), ipqcMachines()]) : [null, []]
  return {
    machineChange: ipqc ? { current, options: machineList.filter((m) => m.id !== current?.id) } : null,
    /** Who may approve (the department manager first) and the default: the worker's department manager. */
    approvers: approverList.approvers.map((a) => ({ ...person(a), isDepartmentManager: a.isDepartmentManager })),
    defaultApproverId: approverList.defaultApproverId,
    /** Who may be added as a participant: staff and the worker's department colleagues. */
    participantOptions: participantList.map(person),
    year,
    types: types.filter((t) => ipqc || t.kind !== 'MACHINE_CHANGE').map((t) => ({
      id: t.id,
      name: t.name,
      code: t.code,
      isPaid: t.isPaid,
      allowHalfDay: t.allowHalfDay,
      requiresAttachment: t.requiresAttachment,
      isCustom: t.isCustom,
      kind: t.kind,
      advanceNoticeDays: t.advanceNoticeDays,
      maxConsecutiveDays: t.maxConsecutiveDays,
      quota: t.annualQuota
    })),
    balances: balances.get(workerId) ?? [],
    leave,
    shiftChanges: changes,
    // Only the shifts of the worker's department (a shift without departments is everyone's), and their own.
    shifts: shiftList
      .filter((x) => !x.departmentIds.length || x.id === me?.shiftId || (!!me?.departmentId && x.departmentIds.includes(me.departmentId)))
      .map(({ departmentIds: _d, ...x }) => x),
    currentShiftId: me?.shiftId ?? null,
    rules: { maxPastDays: s.maxPastDays, maxShiftChangeDays: s.maxShiftChangeDays, workerCanCancelApproved: s.workerCanCancelApproved },
    /** The server's date: Late Entry / Early Exit are for this day only. */
    today: todayKey()
  }
}

