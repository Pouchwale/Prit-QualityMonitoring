import { logEvent } from '../lib/requestLog'
import { and, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm'
import { randomBytes } from 'node:crypto'
import { db, withDbRetry } from '../db/client'
import { activities, jobs, machines, qualityChecks, scheduleTimers, schedules, shifts, users } from '../db/schema'
import { MINUTE, addDays, atTime, dateKey, startOfDay } from '../lib/time'
import { machineOffBetween, purgeClosedDays, reopenedToday } from './plantCalendar'
import { generateJobIntervalChecks } from './jobMonitoring'
import { checkTypeInDepartment } from './checkTypeScope'
import { keepChecksOutOfBreaks, loadBreaks, outsideBreak } from './workerBreaks'
import { applyDayPlan, approvedTimeCuts, cutWindows, excuseWhileAway, workerDayPlans } from './leave'
import { ownWeeklyOffWorkers } from './dayOffs'
import { applyApprovedBreakdowns, maintenanceCuts } from './breakdownWindow'
import { nextDueAfter } from './checkLock'
import { nextRoundAt, roundKeyOf, roundSlot } from './rounds'
import { hasAccess, removeBlockedChecks } from './workerAccess'
import { clearUnneededViscosity, loadViscosityStates, viscosityCheckTypes } from './viscosityRule'

/**
 * The rolling scheduler: every schedule (machine + check type + shift) has **one open check at a
 * time**, its "next check", and the timer restarts at every submission.
 *
 * Checks exist only while a **job is running on the machine**, and they belong to the worker who
 * started it (jobs.assigned_worker_id). A machine with no running job is not being monitored:
 * nothing is created for it, nothing is alerted and nothing can be missed. Workers are not tied
 * to machines; they pick a machine and start a job on it.
 *
 *   next due = the time the shift window opens when nothing has happened in it yet,
 *              otherwise the last submission + the interval,
 *              and after a missed check at least the end of that check's window.
 *
 * A JOB schedule only creates checks while a job runs on the machine, and never before the job
 * started. Windows already over when the generator runs (the server was off, or a check was
 * missed while nobody was looking) are recorded as Missed, exactly as the old grid did.
 *
 * The unique index `quality_checks_one_open_per_schedule` (and the older
 * `(schedule_id, scheduled_at)` one) makes every insert idempotent, so parallel ticks, several
 * server processes and a submission racing the scheduler can never create two open checks.
 */

/** A task is never due in the last minutes of a shift window (20:30 end: the last at 20:25). */
export const LAST_TASK_BEFORE_END_MINUTES = 5

const REGENERATE_AFTER_MS = 60_000
let lastGenerated = 0
let running: Promise<void> | null = null
/** A forced run queued behind the one in progress (see generateNextChecks). */
let rerun: Promise<void> | null = null

export function invalidateCheckGeneration() {
  lastGenerated = 0
}

export function makeCheckCode(scheduledAt: Date) {
  return `QC-${dateKey(scheduledAt).replace(/-/g, '')}-${randomBytes(4).toString('hex').toUpperCase()}`
}

/** How long a manual check stays open when the shift's grace period is shorter. */
export const MIN_MANUAL_WINDOW_MINUTES = 30

export interface Occurrence {
  /** When this schedule's window opens and closes on this shift occurrence. */
  start: Date
  end: Date
  /** The date this shift started on (YYYY-MM-DD). A night shift belongs to it, even after midnight. */
  shiftDay: string
  /** An approved shift change: the shift the worker works in this occurrence instead (services/leave.ts). */
  shiftId?: string
  /** The shift's own start, when a Late Entry or Time Off cut this window: round times count from it. */
  roundsStart?: Date
}

type ScheduleRow = typeof schedules.$inferSelect
type ShiftRow = typeof shifts.$inferSelect

/**
 * The schedule's windows (one per shift occurrence) that are still running or start within
 * `days` days, oldest first. Occurrences that ended before `from - 1 day` are left out.
 */
export function occurrences(schedule: ScheduleRow, shift: ShiftRow | null, from: Date, days = 8): Occurrence[] {
  const list: Occurrence[] = []
  const horizon = new Date(from.getTime() + days * 24 * 60 * MINUTE)
  const firstDay = addDays(startOfDay(from), -1)
  const defaultStart = shift?.startTime ?? '00:00'
  const defaultEnd = shift?.endTime ?? '23:59'
  for (let i = 0; i <= days + 1; i++) {
    const day = addDays(firstDay, i)
    const shiftStart = atTime(day, defaultStart)
    let start = atTime(day, schedule.startTime ?? defaultStart)
    // A custom window earlier than the shift start belongs to the part of an overnight shift after midnight.
    if (start < shiftStart) start = addDays(start, 1)
    let end = atTime(start, schedule.endTime ?? defaultEnd)
    if (end <= start) end = addDays(end, 1) // overnight
    if (end <= firstDay || start > horizon) continue
    list.push({ start, end, shiftDay: dateKey(day) })
  }
  return list.sort((a, b) => a.start.getTime() - b.start.getTime())
}

/** The occurrence of this schedule that is running at `at`, if any. */
export function occurrenceAt(schedule: ScheduleRow, shift: ShiftRow | null, at: Date): Occurrence | null {
  return occurrences(schedule, shift, at, 1).find((o) => o.start <= at && at < o.end) ?? null
}

/** The active schedule of this machine + check type whose window is open now, with its shift. */
export async function currentSchedule(machineId: string, activityId: string, at: Date) {
  const rows = await db
    .select({ schedule: schedules, shift: shifts })
    .from(schedules)
    .leftJoin(shifts, eq(schedules.shiftId, shifts.id))
    .where(
      and(
        eq(schedules.machineId, machineId),
        eq(schedules.activityId, activityId),
        eq(schedules.isActive, true),
        or(isNull(schedules.shiftId), eq(shifts.isActive, true))
      )
    )
  for (const row of rows) {
    const occurrence = occurrenceAt(row.schedule, row.shift, at)
    if (occurrence) return { ...row, occurrence }
  }
  return null
}

interface AnchorEvent {
  /** When something happened (a submission, or the scheduled time of a missed/exception check). */
  at: Date
  /** The earliest the next check may be due because of it. */
  next: Date
}

/**
 * Creates the next check of every schedule that has no open check. Safe to call from several
 * places at once: concurrent calls share one run and every insert is idempotent.
 */
export async function generateNextChecks(force = false): Promise<void> {
  if (running) {
    if (!force) return running
    // A forced run follows a change (e.g. a submission). A run that is already going planned before
    // that change and may miss it, so run once more after it ends. Forced callers share that rerun.
    rerun ??= running
      .catch(() => undefined)
      .then(() => {
        rerun = null
        return generateNextChecks(true)
      })
    return rerun
  }
  if (!force && Date.now() - lastGenerated < REGENERATE_AFTER_MS) return
  running = generate().finally(() => {
    running = null
  })
  return running
}

async function generate() {
  const now = new Date()
  const inserts = await planChecks(now, { markGenerated: true })
  for (let i = 0; i < inserts.length; i += 500) {
    await db.insert(qualityChecks).values(inserts.slice(i, i + 500)).onConflictDoNothing()
  }
  // Then each active job: every parameter on its own frequency (services/jobMonitoring.ts).
  await generateJobIntervalChecks(now)
}

/**
 * What the scheduler would create for every schedule if it ran at `now` and none of them had an
 * open check yet. Nothing is written. It answers "would this date get checks?" for any date,
 * which the scheduler itself cannot be asked directly: it only ever keeps one open check per
 * schedule, so a day is never filled with a grid of slots in advance.
 */
export async function planNextChecks(now = new Date()) {
  return planChecks(now, { ignoreOpen: true })
}

export async function planChecks(now: Date, options: { ignoreOpen?: boolean; markGenerated?: boolean; scheduleIds?: string[] } = {}) {
  const rows = await db
    .select({
      schedule: schedules,
      shift: shifts,
      activityDepartmentId: activities.departmentId,
      activityModule: activities.module,
      activityGraceMinutes: activities.graceMinutes,
      activityScheduleGraceMinutes: activities.scheduleGraceMinutes,
      roundGroup: activities.roundGroup,
      roundsFrom: activities.roundsFrom,
      reminderOnly: activities.reminderOnly
    })
    .from(schedules)
    .innerJoin(activities, eq(schedules.activityId, activities.id))
    .leftJoin(shifts, eq(schedules.shiftId, shifts.id))
    .leftJoin(machines, eq(schedules.machineId, machines.id))
    .leftJoin(users, eq(schedules.workerId, users.id))
    .where(
      and(
        options.scheduleIds ? inArray(schedules.id, options.scheduleIds) : undefined,
        eq(schedules.isActive, true),
        eq(activities.isActive, true),
        or(isNull(schedules.shiftId), eq(shifts.isActive, true)),
        or(isNull(schedules.machineId), and(eq(machines.isActive, true), eq(machines.status, 'ACTIVE'))),
        or(isNull(schedules.workerId), and(eq(users.isActive, true), eq(users.appAccess, true))),
        or(isNotNull(schedules.workerId), eq(activities.monitoring, 'SHIFT'))
      )
    )
  if (options.markGenerated) lastGenerated = Date.now()
  if (rows.length === 0) return []

  const scheduleIds = rows.map((r) => r.schedule.id)
  const since = addDays(startOfDay(now), -2)
  const [openRows, timers, history, runningJobs, runningMachines, accounts] = await Promise.all([
    db
      .select({ scheduleId: qualityChecks.scheduleId, machineId: qualityChecks.machineId })
      .from(qualityChecks)
      .where(and(inArray(qualityChecks.scheduleId, scheduleIds), inArray(qualityChecks.status, ['PENDING', 'DUE', 'IN_PROGRESS']))),
    db.select().from(scheduleTimers).where(inArray(scheduleTimers.scheduleId, scheduleIds)),
    db
      .select({
        scheduleId: qualityChecks.scheduleId,
        // Marked as missed by the Super Admin after it was submitted: timed as it was submitted.
        status: sql<typeof qualityChecks.$inferSelect.status>`coalesce(${qualityChecks.missedFromStatus}, ${qualityChecks.status})`,
        scheduledAt: qualityChecks.scheduledAt,
        windowEndsAt: qualityChecks.windowEndsAt,
        submittedAt: qualityChecks.submittedAt,
        machineId: qualityChecks.machineId
      })
      .from(qualityChecks)
      .where(
        and(
          inArray(qualityChecks.scheduleId, scheduleIds),
          // EXCUSED (approved machine breakdown) moves the schedule on exactly like MISSED.
          inArray(qualityChecks.status, ['COMPLETED', 'MISSED', 'EXCEPTION', 'EXCUSED']),
          gte(qualityChecks.scheduledAt, since)
        )
      ),
    // A machine is only monitored while a job runs on it; the job's worker owns the checks.
    db.select().from(jobs).where(eq(jobs.status, 'ACTIVE')),
    // Machine rotation: only machines switched on in Machines are handed out.
    rows.some((r) => r.schedule.machineRotation?.length)
      ? db.select({ id: machines.id }).from(machines).where(and(eq(machines.isActive, true), eq(machines.status, 'ACTIVE')))
      : Promise.resolve([]),
    db.select({ id: users.id, isActive: users.isActive, appAccess: users.appAccess, accessSince: users.accessSince }).from(users)
  ])
  const accountById = new Map(accounts.map((a) => [a.id, a]))

  const open = options.ignoreOpen ? new Set<string | null>() : new Set(openRows.map((r) => r.scheduleId))
  // Machine rotation: machines that a rotating schedule's open task already has (two workers never
  // get the same machine at once), growing as this run hands machines out.
  const rotating = new Set(rows.filter((r) => r.schedule.machineRotation?.length).map((r) => r.schedule.id))
  const heldMachines = new Set(openRows.filter((r) => r.machineId && r.scheduleId && rotating.has(r.scheduleId)).map((r) => r.machineId!))
  const machineOn = new Set(runningMachines.map((m) => m.id))
  // Workers sharing one rotation list start spread out along it (2 workers on 7 machines: the 1st
  // and the 4th), so each moves one machine on per task without running into the other.
  const rotationKey = (list: string[]) => [...list].sort().join(',')
  const rotationGroups = new Map<string, string[]>()
  for (const r of rows) {
    if (!r.schedule.machineRotation?.length || r.schedule.machineId) continue
    const key = rotationKey(r.schedule.machineRotation)
    rotationGroups.set(key, [...(rotationGroups.get(key) ?? []), r.schedule.id].sort())
  }
  const timerBySchedule = new Map(timers.map((t) => [t.scheduleId, t]))
  const jobByMachine = new Map(runningJobs.map((j) => [j.machineId, j]))
  const historyBySchedule = new Map<string, typeof history>()
  for (const row of history) {
    if (!row.scheduleId) continue
    historyBySchedule.set(row.scheduleId, [...(historyBySchedule.get(row.scheduleId) ?? []), row])
  }

  // Plant Calendar: no checks on closed dates (an overnight shift can run into the next day).
  // A machine day plan decides per machine on its date: listed machines run even on a closed day.
  const machineOff = await machineOffBetween(addDays(startOfDay(now), -1), addDays(startOfDay(now), 10))
  // Worker breaks: no check of a worker is due, or ends, during their break (services/workerBreaks.ts).
  const breaks = await loadBreaks()
  // Today reopened during the day (holiday removed, Adjustment Working Day added): its checks start then.
  const reopened = await reopenedToday(now)
  // Approved leave and shift changes (services/leave.ts): no checks while a worker is on leave
  // (half a day: that half of the shift); on a shift change, the checks follow the requested shift.
  const plans = await workerDayPlans(null, dateKey(addDays(startOfDay(now), -2)), dateKey(addDays(startOfDay(now), 10)))
  // Approved Late Entry / Early Exit / Time Off: no checks before the arrival / after the leaving time /
  // while away, that shift only.
  const timeCuts = await approvedTimeCuts(null, addDays(startOfDay(now), -2), addDays(startOfDay(now), 10))
  // Approved machine maintenance (services/breakdowns.ts): no IPQC checks until its time is over.
  const maintenance = await maintenanceCuts(addDays(startOfDay(now), -2), addDays(startOfDay(now), 10))
  // Workers whose department has its own weekly day off work on the plant's weekly off (services/dayOffs.ts).
  const ownWeekly = await ownWeeklyOffWorkers()
  // White Viscosity: no task while the worker's machine or item does not need it (services/viscosityRule.ts).
  const viscosityTypes = await viscosityCheckTypes()
  const viscosityOf = await loadViscosityStates(rows.flatMap((r) => (r.schedule.workerId && viscosityTypes.has(r.schedule.activityId) ? [r.schedule.workerId] : [])), now)

  const inserts: (typeof qualityChecks.$inferInsert)[] = []
  for (const { schedule, shift, activityDepartmentId, activityModule, activityGraceMinutes, activityScheduleGraceMinutes, roundGroup, roundsFrom, reminderOnly } of rows) {
    if (open.has(schedule.id)) continue

    const isWorkerSchedule = !!schedule.workerId
    let targetWorkerId: string | null = null
    let targetDepartmentId: string | null = schedule.departmentId ?? activityDepartmentId ?? null
    let targetJobId: string | null = null

    if (isWorkerSchedule) {
      targetWorkerId = schedule.workerId
    } else {
      // Legacy machine schedule: requires running job on machine
      if (!schedule.machineId) continue
      const job = jobByMachine.get(schedule.machineId) ?? null
      if (!job?.assignedWorkerId) continue
      if (!checkTypeInDepartment(activityDepartmentId, job.departmentId)) continue
      targetWorkerId = job.assignedWorkerId
      targetDepartmentId = job.departmentId ?? activityDepartmentId ?? null
      targetJobId = job.id
    }

    // A worker whose access is off gets no tasks, also as the worker of a job (services/workerAccess.ts).
    const account = targetWorkerId ? accountById.get(targetWorkerId) : undefined
    if (account && !hasAccess(account)) continue
    const accessSince = account?.accessSince ? Math.floor(account.accessSince.getTime() / MINUTE) * MINUTE : 0

    const interval = Math.max(schedule.intervalMinutes, 5) * MINUTE
    // A check type with its own grace (e.g. Lamination GSM, 15 minutes) uses it instead of the shift's.
    const grace = (activityScheduleGraceMinutes ?? shift?.graceMinutes ?? activityGraceMinutes ?? 15) * MINUTE
    const timer = timerBySchedule.get(schedule.id)
    const past = historyBySchedule.get(schedule.id) ?? []

    let created = false
    const workerPlans = targetWorkerId ? plans.get(targetWorkerId) : undefined
    const planned: Occurrence[] = workerPlans
      ? occurrences(schedule, shift, now)
          .flatMap((o) => {
            const plan = workerPlans.get(dateKey(o.start))
            // A shift change moves the worker's own schedules only, not a machine's job checks.
            const w = applyDayPlan(o, plan, isWorkerSchedule)
            return w ? [{ ...w, shiftDay: o.shiftDay, shiftId: isWorkerSchedule && plan?.shift ? plan.shift.id : undefined }] : []
          })
          .sort((a, b) => a.start.getTime() - b.start.getTime())
      : occurrences(schedule, shift, now)
    const windows = cutWindows(
      planned.map((o) => ({ ...o, roundsStart: o.start })),
      targetWorkerId
        ? [...(timeCuts.get(targetWorkerId) ?? []), ...((schedule.module ?? activityModule) === 'IPQC' ? (maintenance.get(targetWorkerId) ?? []) : [])]
        : undefined
    )
    for (const occurrence of windows) {
      if (occurrence.end <= now) continue
      // A shift that starts on a closed date (Week Off, holiday, shutdown) is not worked at all, so
      // a Thursday-night shift adds nothing to Friday's early hours.
      const worksWeeklyOff = !!targetWorkerId && ownWeekly.has(targetWorkerId)
      // Approved On Duty: the worker works this date although it is their day off (services/leave.ts).
      const onDutyOn = (k: string) => !!workerPlans?.get(k)?.onDuty
      if (machineOff(schedule.machineId ?? null, occurrence.shiftDay, undefined, worksWeeklyOff, onDutyOn)) continue

      let from = occurrence.start
      if (!isWorkerSchedule && schedule.machineId) {
        const job = jobByMachine.get(schedule.machineId)
        const jobFrom = job?.activatedAt ?? job?.startedAt ?? occurrence.start
        from = new Date(Math.max(occurrence.start.getTime(), jobFrom.getTime()))
      }
      if (from >= occurrence.end) continue

      // Rounds (services/rounds.ts): fixed times from the shift start, the same for every machine of
      // the group, however late a machine was checked, so the whole group is due together.
      const gridStart = occurrence.roundsStart
      const inRounds = !!roundGroup && isWorkerSchedule && !!roundsFrom && gridStart >= roundsFrom
      const events: AnchorEvent[] = []
      if (!inRounds && timer?.lastSubmittedAt && timer.lastSubmittedAt >= occurrence.start && timer.lastSubmittedAt < occurrence.end) {
        events.push({ at: timer.lastSubmittedAt, next: nextDueAfter(timer.lastSubmittedAt, interval) })
      }
      for (const check of past) {
        if (check.scheduledAt < occurrence.start || check.scheduledAt >= occurrence.end) continue
        if (inRounds) {
          events.push({ at: check.scheduledAt, next: nextRoundAt(gridStart, interval, check) })
        } else if (check.status === 'MISSED' || check.status === 'EXCUSED') {
          const next = new Date(Math.max(check.scheduledAt.getTime() + interval, check.windowEndsAt.getTime()))
          events.push({ at: check.windowEndsAt, next })
        } else {
          // Completed: counted from the submission. Exception: it does not restart the timer.
          const at = check.status === 'COMPLETED' ? (check.submittedAt ?? check.scheduledAt) : check.scheduledAt
          events.push({ at, next: nextDueAfter(at, interval) })
        }
      }

      // Machine rotation: the shift starts at the top of the list and each task takes the machine after
      // the previous task's, skipping any a rotating worker's open task has.
      const rotation = schedule.machineId ? [] : (schedule.machineRotation ?? []).filter((m) => machineOn.has(m))
      let lastMachine: string | null = null
      let lastAt = 0
      for (const check of past) {
        if (check.scheduledAt < occurrence.start || check.scheduledAt >= occurrence.end || !check.machineId) continue
        if (+check.scheduledAt > lastAt) {
          lastAt = +check.scheduledAt
          lastMachine = check.machineId
        }
      }
      const nextMachine = (held: boolean) => {
        if (!rotation.length) return schedule.machineId ?? null
        const group = rotationGroups.get(rotationKey(schedule.machineRotation!)) ?? [schedule.id]
        const start = lastMachine
          ? rotation.indexOf(lastMachine) + 1
          : Math.floor((group.indexOf(schedule.id) * rotation.length) / group.length)
        const order = rotation.map((_, k) => rotation[(start + k) % rotation.length])
        const machine = order.find((m) => !heldMachines.has(m)) ?? order[0]
        lastMachine = machine
        if (held) heldMachines.add(machine)
        return machine
      }

      let nextDue = from
      for (const event of events) {
        if (event.at < from) continue
        if (event.next > nextDue) nextDue = event.next
      }
      // Slots that were already over when the schedule was set up are not created (as before).
      if (nextDue.getTime() + grace <= schedule.updatedAt.getTime()) {
        const steps = Math.ceil((schedule.updatedAt.getTime() - grace - nextDue.getTime() + 1) / interval)
        nextDue = new Date(nextDue.getTime() + steps * interval)
      }

      // Access turned back on during the shift: the first task is not due before that, and nothing
      // is created (so nothing is Missed) for the time it was off.
      if (nextDue.getTime() < accessSince) nextDue = new Date(accessSince)

      // White Viscosity not needed now: no task, also not the next shift's, until it is needed again.
      if (isWorkerSchedule && viscosityTypes.has(schedule.activityId)) {
        const viscosity = viscosityOf(targetWorkerId!, occurrence.roundsStart, occurrence.end)
        if (viscosity.off) break
        if (viscosity.neededSince) nextDue = new Date(Math.max(nextDue.getTime(), Math.floor(viscosity.neededSince.getTime() / MINUTE) * MINUTE))
      }

      // Back onto the round times after a late start (approved leave, access turned on), so this machine
      // joins the others' round and never makes one of its own.
      if (inRounds) nextDue = roundSlot(gridStart, interval, nextDue.getTime())

      // No task in the last minutes of the shift: it could not be done before the worker leaves.
      const lastDue = occurrence.end.getTime() - LAST_TASK_BEFORE_END_MINUTES * MINUTE
      while (nextDue.getTime() <= lastDue) {
        // A night shift runs into a Weekly Off until its own end; a holiday or shutdown stops it at
        // midnight (plantCalendar.machineOffFn, for machine and worker schedules alike).
        if (machineOff(schedule.machineId ?? null, dateKey(nextDue), occurrence.shiftDay, worksWeeklyOff, onDutyOn)) break
        // A slot of today that was already over when today reopened is not created (never Missed).
        if (reopened && dateKey(nextDue) === reopened.date && nextDue.getTime() + grace <= reopened.at.getTime()) {
          const steps = Math.ceil((reopened.at.getTime() - grace - nextDue.getTime() + 1) / interval)
          nextDue = new Date(nextDue.getTime() + steps * interval)
          continue
        }
        const slot = outsideBreak(targetWorkerId ? breaks.get(targetWorkerId) : undefined, nextDue, new Date(nextDue.getTime() + grace))
        const windowEndsAt = slot.windowEndsAt
        nextDue = slot.scheduledAt
        // Moved past a break into the shift's last minutes: no task.
        if (nextDue.getTime() > lastDue) break
        const missed = windowEndsAt < now
        // A reminder that is over is not a Missed check: on to the next one.
        if (!(missed && reminderOnly)) inserts.push({
          code: makeCheckCode(nextDue),
          scheduleId: schedule.id,
          machineId: nextMachine(!missed),
          activityId: schedule.activityId,
          module: schedule.module ?? activityModule ?? 'IPQC',
          workerId: targetWorkerId,
          departmentId: targetDepartmentId,
          shiftId: occurrence.shiftId ?? schedule.shiftId ?? null,
          jobId: targetJobId,
          roundKey: inRounds ? roundKeyOf(roundGroup, nextDue) : null,
          scheduledAt: nextDue,
          windowEndsAt,
          status: missed ? 'MISSED' : nextDue <= now ? 'DUE' : 'PENDING'
        })
        if (!missed) {
          created = true
          break
        }
        // The window is already over: record it as Missed and carry on to the following one.
        nextDue = inRounds
          ? nextRoundAt(gridStart, interval, { scheduledAt: nextDue, windowEndsAt })
          : new Date(Math.max(nextDue.getTime() + interval, windowEndsAt.getTime()))
      }
      if (created) break
    }
  }

  return inserts
}

/**
 * Kept for the callers that ask for a day's checks. The rolling generator always works out the
 * next check for every schedule, so the day itself only matters for the "is anything due?" pass.
 */
export async function ensureChecksForDay(_day: Date) {
  await generateNextChecks()
}

/**
 * Reminder-only check types (activities.reminderOnly) are never Missed: when a reminder's time is over,
 * the same open check moves on to its next reminder, so a form the worker is filling in stays valid.
 * The next time is the scheduler's own (breaks, leave, closed days, shift end). Returns how many moved.
 */
async function moveReminders(now: Date): Promise<number> {
  const over = await db
    .select({ id: qualityChecks.id, scheduleId: qualityChecks.scheduleId })
    .from(qualityChecks)
    .innerJoin(activities, eq(activities.id, qualityChecks.activityId))
    .where(and(eq(activities.reminderOnly, true), inArray(qualityChecks.status, ['PENDING', 'DUE']), eq(qualityChecks.kind, 'SCHEDULED'), lt(qualityChecks.windowEndsAt, now)))
  if (!over.length) return 0
  const ids = over.flatMap((c) => (c.scheduleId ? [c.scheduleId] : []))
  const next = new Map(ids.length ? (await planChecks(now, { ignoreOpen: true, scheduleIds: ids })).map((c) => [c.scheduleId, c]) : [])
  for (const c of over) {
    const stillOver = and(eq(qualityChecks.id, c.id), inArray(qualityChecks.status, ['PENDING', 'DUE']), lt(qualityChecks.windowEndsAt, now))
    const plan = c.scheduleId ? next.get(c.scheduleId) : undefined
    // No next reminder (schedule off, access off, long leave): the check goes; nothing is Missed.
    if (plan) await db.update(qualityChecks).set({ ...plan, submissionType: null, notifiedAt: null }).where(stillOver)
    else await db.delete(qualityChecks).where(stillOver)
  }
  return over.length
}

/** Moves open checks to DUE or MISSED based on the current time. Returns how many were over (missed or excused). */
async function updateStatuses(): Promise<number> {
  const now = new Date()
  // A worker's break first: their checks due or ending in it move to its end, so none is missed in it.
  await keepChecksOutOfBreaks(now)
  await moveReminders(now)
  // Still open when the worker left on an approved leave, Early Exit or Time Off: excused, not Missed.
  const excused = await excuseWhileAway(undefined, now)
  const missed = await db
    .update(qualityChecks)
    .set({ status: 'MISSED' })
    .where(and(inArray(qualityChecks.status, ['PENDING', 'DUE']), lt(qualityChecks.windowEndsAt, now)))
    .returning({ id: qualityChecks.id })
  await db
    .update(qualityChecks)
    .set({ status: 'DUE' })
    .where(
      and(eq(qualityChecks.status, 'PENDING'), lte(qualityChecks.scheduledAt, now), gte(qualityChecks.windowEndsAt, now))
    )
  return missed.length + excused.length
}

/** Whether a check has reached its scheduled time and is still waiting to open. */
export async function hasChecksComingDue(now = new Date()) {
  const [row] = await db
    .select({ id: qualityChecks.id })
    .from(qualityChecks)
    .where(and(eq(qualityChecks.status, 'PENDING'), lte(qualityChecks.scheduledAt, now)))
    .limit(1)
  return !!row
}

let refreshing: Promise<void> | null = null
let refreshAgain: Promise<void> | null = null

/**
 * Moves open checks to DUE or MISSED based on the current time. Single-flight: every caller (each
 * submission, the 5-second watch, list pages) shares one run, so many workers submitting at once do
 * not each run these plant-wide updates against the same rows (lock waits, deadlocks). A caller
 * that arrives while a run is going waits for one more run that starts after it, so the statuses it
 * reads are as fresh as if it had run them itself; all such callers share that one follow-up run.
 */
export function refreshStatuses(): Promise<void> {
  if (!refreshing) {
    refreshing = withDbRetry(runRefresh).finally(() => {
      refreshing = null
    })
    return refreshing
  }
  refreshAgain ??= refreshing
    .catch(() => undefined)
    .then(() => {
      refreshAgain = null
      return refreshStatuses()
    })
  return refreshAgain
}

async function runRefresh() {
  // Checks on plant-closed dates are removed first, so they never become Due or Missed.
  await purgeClosedDays()
  // Waiting checks of workers whose access is off too.
  const blocked = await removeBlockedChecks()
  if (blocked.length) {
    console.log(JSON.stringify({ event: 'blocked_worker_checks_removed', checks: blocked }))
    invalidateCheckGeneration()
  }
  // Checks in an approved machine breakdown period are excused before they could become Due or Missed.
  if (await applyApprovedBreakdowns()) invalidateCheckGeneration()
  // White Viscosity tasks a worker's machine or item does not need, before they could become Due or Missed.
  if (await clearUnneededViscosity()) invalidateCheckGeneration()
  // A check that has just been missed frees its schedule for the next one.
  if (await updateStatuses()) invalidateCheckGeneration()
}

/** Refreshes statuses, creates the next check of every schedule, and opens the ones that are due. */
export async function prepareChecks(_days: Date[] = []) {
  const started = Date.now()
  await refreshStatuses()
  await generateNextChecks(true)
  // A check just created inside an approved breakdown period is excused at once (never Due).
  await applyApprovedBreakdowns()
  await updateStatuses()
  lastPrepared = Date.now()
  const ms = lastPrepared - started
  if (ms >= 2000) logEvent('warn', 'slow_prepare_checks', { ms })
}

/** How often a page that only reads checks brings them up to date itself (the scheduler does every minute). */
const READ_PREPARE_MS = 15_000
/**
 * Up to this old, a page reads at once and the refresh runs behind it. The scheduler prepares every
 * minute and the 5-second watch opens due checks, so this only waits right after a start or when
 * the scheduler is stuck.
 */
const READ_STALE_MS = 90_000
/** When prepareChecks last finished (the scheduler's run or a page's). */
let lastPrepared = 0
let readPreparing: Promise<void> | null = null

/**
 * prepareChecks for pages that only read (machine screen, dashboard, lists). Every worker's phone
 * refreshes these, so they share one run at a time and run it at most every READ_PREPARE_MS. A
 * page no longer waits for that run while the checks are fresh (READ_STALE_MS): waiting made every
 * phone's request as slow as the plant-wide update. A submission still checks its own check's
 * status at once (refreshStatuses).
 */
export function prepareChecksForRead(): Promise<void> {
  const age = Date.now() - lastPrepared
  if (age < READ_PREPARE_MS) return Promise.resolve()
  if (!readPreparing) {
    readPreparing = prepareChecks().finally(() => {
      readPreparing = null
    })
  }
  if (age < READ_STALE_MS) {
    readPreparing.catch((err) => console.error('Refreshing checks for a page failed', err))
    return Promise.resolve()
  }
  return readPreparing
}

type Scope = { scheduleId: string } | { machineId: string } | { activityId: string } | { shiftId: string }

/**
 * After a configuration change, drop upcoming checks that nobody has started so they
 * are regenerated from the new configuration. Submitted and past checks are kept.
 */
export async function removeUpcomingChecks(scope: Scope) {
  const column =
    'scheduleId' in scope
      ? eq(qualityChecks.scheduleId, scope.scheduleId)
      : 'machineId' in scope
        ? eq(qualityChecks.machineId, scope.machineId)
        : 'activityId' in scope
          ? eq(qualityChecks.activityId, scope.activityId)
          : eq(qualityChecks.shiftId, scope.shiftId)

  await db
    .delete(qualityChecks)
    .where(and(column, eq(qualityChecks.status, 'PENDING'), gt(qualityChecks.scheduledAt, new Date())))
  invalidateCheckGeneration()
}

/**
 * When a job ends, the checks it created that nobody has been told about disappear, so nothing
 * is marked Missed for a machine that is not running. Checks already due stay until their window
 * closes.
 */
export async function removePendingJobChecks(machineId: string) {
  const jobSchedules = await db
    .select({ id: schedules.id })
    .from(schedules)
    .where(and(eq(schedules.machineId, machineId), eq(schedules.mode, 'JOB')))
  if (jobSchedules.length === 0) return 0
  const removed = await db
    .delete(qualityChecks)
    .where(
      and(
        inArray(qualityChecks.scheduleId, jobSchedules.map((s) => s.id)),
        eq(qualityChecks.status, 'PENDING'),
        isNull(qualityChecks.notifiedAt)
      )
    )
    .returning({ id: qualityChecks.id })
  invalidateCheckGeneration()
  return removed.length
}
