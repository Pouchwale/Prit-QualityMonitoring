import { and, asc, eq, gte, inArray, isNull, lt, lte, max, min, notInArray, or, type SQL } from 'drizzle-orm'
import { db } from '../db/client'
import { machineDayPlanMachines, machineDayPlans, plantClosures, qualityChecks, settings, shifts } from '../db/schema'
import { addDays, dateKey, parseDateKey, shiftDayOf, startOfDay, weekdayOf } from '../lib/time'
import { CALENDAR_V2_START, WEEKDAY_NAMES, ruleCloses, rulesBetween } from './weeklyRules'
import { onDutyDays, ownWeeklyOffWorkers } from './dayOffs'

export { WEEKDAY_NAMES }

/**
 * Plant Calendar: whether the plant is open on a date. The most specific setting wins:
 *   1. a calendar entry for that date: Adjustment Working Day (WORKING) opens the plant;
 *      Plant Closed, Holiday or Shutdown closes it;
 *   2. otherwise the weekly closure applies:
 *        - dates before 2027: the original weekly off setting (Thursday), kept exactly as it was;
 *        - from 2027-01-01: the dated weekly rules (services/weeklyRules.ts);
 *   3. every other day is open.
 * From 2027 the calendar entries come only from approved calendar years (calendarYears.ts).
 * So a Thursday marked as an Adjustment Working Day runs normally, and all other Thursdays are
 * closed. On an open day checks are generated, alerts are sent and Missed works as usual.
 *
 * On a closed date, judged by the local date of each check's scheduled time:
 *  - no scheduled checks are generated (checkGenerator.ensureChecksForDay),
 *  - checks that were already generated and not submitted are removed, so none is ever marked
 *    Missed and no due alert is sent (removeChecksOnClosedDays, run before every status refresh),
 *  - the due-alert sender skips the date as well, in case a check slips through.
 * Submitted checks (Completed / Exception) are real records and are never removed.
 * Removing a closure lets the day's checks be generated again from the schedules.
 *
 * A night shift that started on an open day runs into a Weekly Off until its own end time (Wednesday
 * Shift B to Thursday 08:30, Shift E to 06:00). A holiday or shutdown still stops it at midnight, and
 * a shift that starts on the Weekly Off is not worked at all.
 *
 * Machine day plans (services/machineDays.ts) refine this per machine: on a date with a plan,
 * exactly the listed machines run, whatever the plant calendar says, and the others do not.
 * Every "does this check's machine run that day?" decision therefore goes through machineOffFn.
 */

export type ClosureType = (typeof plantClosures.type.enumValues)[number]

export const CLOSURE_LABEL: Record<ClosureType, string> = {
  CLOSED: 'Plant Closed',
  HOLIDAY: 'Holiday',
  SHUTDOWN: 'Shutdown',
  WORKING: 'Adjustment Working Day'
}

/** Whether an entry type closes the plant. */
export const isClosedType = (type: ClosureType) => type !== 'WORKING'

/** Checks are generated up to a week ahead; the full purge looks a little further. */
const PURGE_AHEAD_DAYS = 9

// ---- Weekly off days ----

const WEEKLY_OFF_KEY = 'plant_weekly_off'
/** 0 = Sunday … 6 = Saturday. The plant is normally closed on Thursdays. */
export const DEFAULT_WEEKLY_OFF_DAYS = [4]

/** The weekdays the plant is normally closed. */
export async function weeklyOffDays(): Promise<number[]> {
  const [row] = await db.select().from(settings).where(eq(settings.key, WEEKLY_OFF_KEY))
  const days = (row?.value as { days?: unknown } | undefined)?.days
  if (!Array.isArray(days)) return DEFAULT_WEEKLY_OFF_DAYS
  return days.filter((d): d is number => Number.isInteger(d) && d >= 0 && d <= 6).sort()
}

export async function setWeeklyOffDays(days: number[]) {
  const value = { days: [...new Set(days)].sort() }
  await db
    .insert(settings)
    .values({ key: WEEKLY_OFF_KEY, value })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: new Date() } })
  return value.days
}

/** Stores the default weekly off (Thursday) the first time, so it shows and can be changed. */
export async function ensureWeeklyOffSetting() {
  const [row] = await db.select().from(settings).where(eq(settings.key, WEEKLY_OFF_KEY))
  if (!row) await setWeeklyOffDays(DEFAULT_WEEKLY_OFF_DAYS)
}

const weeklyOffLabel = (day: Date) => `Weekly Off (${WEEKDAY_NAMES[weekdayOf(day)]})`

// ---- Open or closed ----

export interface DayState {
  date: string
  closed: boolean
  /** ENTRY: a calendar entry decides; WEEKLY: the weekly closure; OPEN: a normal working day. */
  source: 'ENTRY' | 'WEEKLY' | 'OPEN'
  /** The weekly closure falls on this date (an entry may still override it). */
  weeklyClosed: boolean
  entry: { id: string; type: ClosureType; reason: string | null; calendarYearId: string | null } | null
  label: string | null
}

/** Whether the plant is open, and why, for every date between two dates (inclusive). */
export async function dayStates(from: Date, to: Date): Promise<DayState[]> {
  const fromKey = dateKey(from)
  const toKey = dateKey(to)
  const [entries, offDays, rules] = await Promise.all([
    db
      .select({ id: plantClosures.id, date: plantClosures.date, type: plantClosures.type, reason: plantClosures.reason, calendarYearId: plantClosures.calendarYearId })
      .from(plantClosures)
      .where(and(gte(plantClosures.date, fromKey), lte(plantClosures.date, toKey))),
    fromKey < CALENDAR_V2_START ? weeklyOffDays() : Promise.resolve([] as number[]),
    toKey >= CALENDAR_V2_START ? rulesBetween(fromKey, toKey) : Promise.resolve([])
  ])
  const byDate = new Map(entries.map((e) => [e.date, e]))
  const states: DayState[] = []
  for (let d = startOfDay(from); d <= to; d = addDays(d, 1)) {
    const key = dateKey(d)
    const entry = byDate.get(key)
    const weekly = key < CALENDAR_V2_START ? offDays.includes(weekdayOf(d)) : ruleCloses(rules, key)
    if (entry) {
      const { date: _date, ...rest } = entry
      states.push({ date: key, closed: isClosedType(entry.type), source: 'ENTRY', weeklyClosed: weekly, entry: rest, label: CLOSURE_LABEL[entry.type] })
      continue
    }
    states.push(
      weekly
        ? { date: key, closed: true, source: 'WEEKLY', weeklyClosed: true, entry: null, label: weeklyOffLabel(d) }
        : { date: key, closed: false, source: 'OPEN', weeklyClosed: false, entry: null, label: null }
    )
  }
  return states
}

/** Closed dates (YYYY-MM-DD) between two dates, inclusive, from the entries and the weekly closures. */
export async function closedDateKeys(from: Date, to: Date): Promise<Set<string>> {
  return new Set((await dayStates(from, to)).filter((s) => s.closed).map((s) => s.date))
}

/** Why the plant is closed on a date (an entry or the weekly closure), or null when it is open. */
export async function closureOn(day: Date) {
  const [state] = await dayStates(day, day)
  if (!state?.closed) return null
  if (state.entry) {
    return { id: state.entry.id, date: state.date, type: state.entry.type, reason: state.entry.reason, label: state.label!, weeklyOff: false }
  }
  return { id: null, date: state.date, type: 'CLOSED' as const, reason: null, label: state.label!, weeklyOff: true }
}

// ---- Today reopened during the day ----

const REOPENED_KEY = 'plant_reopened_today'

/**
 * When today was closed (Holiday, Plant Closed, Shutdown, Weekly Off) and a calendar change opened it
 * during the day (the holiday removed, an Adjustment Working Day added, a weekly rule ended), the
 * moment it reopened. The check generator assigns today's checks only from then on: the slots that
 * were over before it are not created, so nobody gets a Missed check (or a lower score) for hours
 * that were a holiday when they happened. Only today's date is kept, so future dates and past
 * records are never affected.
 */
export async function reopenedToday(now = new Date()): Promise<{ date: string; at: Date } | null> {
  const [row] = await db.select().from(settings).where(eq(settings.key, REOPENED_KEY))
  const value = row?.value as { date?: string; at?: string } | undefined
  if (!value?.date || !value.at || value.date !== dateKey(now)) return null
  return { date: value.date, at: new Date(value.at) }
}

/**
 * Runs a calendar change and, when it opens today after today was closed, records the moment it
 * did. Changes that do not touch today, or that leave it closed (or open), record nothing.
 */
export async function trackTodayReopening<T>(touchesToday: boolean, change: () => Promise<T>): Promise<T> {
  const today = new Date()
  const wasClosed = touchesToday ? (await closureOn(today)) !== null : false
  const result = await change()
  if (wasClosed && (await closureOn(new Date())) === null) {
    const value = { date: dateKey(today), at: new Date().toISOString() }
    await db
      .insert(settings)
      .values({ key: REOPENED_KEY, value })
      .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: new Date() } })
  }
  return result
}

// ---- Machine day plans ----

/** The machines that run on each planned date between two date keys (inclusive). Unplanned dates are absent. */
export async function plansBetween(fromKey: string, toKey: string): Promise<Map<string, Set<string>>> {
  const [plans, links] = await Promise.all([
    db
      .select({ date: machineDayPlans.date })
      .from(machineDayPlans)
      .where(and(gte(machineDayPlans.date, fromKey), lte(machineDayPlans.date, toKey))),
    db
      .select({ date: machineDayPlanMachines.date, machineId: machineDayPlanMachines.machineId })
      .from(machineDayPlanMachines)
      .where(and(gte(machineDayPlanMachines.date, fromKey), lte(machineDayPlanMachines.date, toKey)))
  ])
  const map = new Map<string, Set<string>>(plans.map((p) => [p.date, new Set<string>()]))
  for (const l of links) map.get(l.date)?.add(l.machineId)
  return map
}

/**
 * Whether a machine is off on a date: a machine day plan decides when the date has one (listed
 * machines run even on a closed day, unlisted ones are off), otherwise the plant calendar does.
 *
 * A check with no machine (a worker schedule) follows the plant: off on a closed date (Week Off,
 * holiday, shutdown) unless a machine day plan runs at least one machine that day. This matches
 * the clean-up of closed days (removeUnrunChecks), which keeps such checks on a planned date.
 *
 * `shiftDay`: the date the work's shift started on. On a Weekly Off with no machine plan, a night
 * shift from the day before follows that day instead, so it runs until its own end time.
 */
export function machineOffFn(closed: Set<string>, plans: Map<string, Set<string>>, weeklyOff = new Set<string>()) {
  const off = (machineId: string | null, key: string, worksWeeklyOff: boolean, onDutyOn?: (key: string) => boolean) => {
    const plan = plans.get(key)
    // A worker whose department has its own weekly day off works on the plant's weekly off
    // (services/dayOffs.ts); a holiday or shutdown still closes the day for them too.
    if (!plan && worksWeeklyOff && weeklyOff.has(key)) return false
    // Approved On Duty (services/leave.ts): the worker works this date, whatever closed it.
    if (!plan && onDutyOn?.(key)) return false
    if (!machineId) return plan ? plan.size === 0 : closed.has(key)
    return plan ? !plan.has(machineId) : closed.has(key)
  }
  /**
   * `worksWeeklyOff`: the work belongs to a worker whose department replaces the plant's weekly off.
   * `onDutyOn`: whether that worker is On Duty (approved) on a date.
   */
  return (machineId: string | null, key: string, shiftDay?: string, worksWeeklyOff = false, onDutyOn?: (key: string) => boolean) =>
    shiftDay && shiftDay !== key && weeklyOff.has(key) && !plans.has(key)
      ? off(machineId, shiftDay, worksWeeklyOff, onDutyOn)
      : off(machineId, key, worksWeeklyOff, onDutyOn)
}

/** Closed dates and machine day plans between two instants (and the day before), as one "is this machine off?" test. */
export async function machineOffBetween(from: Date, to: Date) {
  const dayBefore = addDays(from, -1)
  const [states, plans] = await Promise.all([dayStates(dayBefore, to), plansBetween(dateKey(dayBefore), dateKey(to))])
  const closed = new Set(states.filter((s) => s.closed).map((s) => s.date))
  const weeklyOff = new Set(states.filter((s) => s.source === 'WEEKLY').map((s) => s.date))
  return machineOffFn(closed, plans, weeklyOff)
}

// ---- Removing checks nobody should do ----

/** Checks on these dates that were never submitted: open ones and ones already marked Missed. */
function unsubmittedOn(keys: string[]) {
  const days = keys.map((key) => parseDateKey(key))
  return and(
    or(...days.map((day) => and(gte(qualityChecks.scheduledAt, day), lt(qualityChecks.scheduledAt, addDays(day, 1)))))!,
    isNull(qualityChecks.submittedAt),
    inArray(qualityChecks.status, ['PENDING', 'DUE', 'IN_PROGRESS', 'MISSED']),
    // A job's start and end checks belong to the job, whatever the date: the job waits for them.
    notInArray(qualityChecks.kind, ['JOB_START', 'JOB_END'])
  )!
}

/** Unsubmitted checks on these closed dates that belong to a night shift still running from an open day. */
async function nightShiftCheckIds(keys: string[]) {
  const off = await machineOffBetween(parseDateKey(keys[0]), parseDateKey(keys[keys.length - 1]))
  const rows = await db
    .select({ id: qualityChecks.id, machineId: qualityChecks.machineId, scheduledAt: qualityChecks.scheduledAt, startTime: shifts.startTime, endTime: shifts.endTime })
    .from(qualityChecks)
    .innerJoin(shifts, eq(qualityChecks.shiftId, shifts.id))
    .where(unsubmittedOn(keys))
  return rows
    .filter((r) => {
      const key = dateKey(r.scheduledAt)
      const shiftDay = shiftDayOf(r.scheduledAt, r)
      return shiftDay !== key && !off(r.machineId, key, shiftDay)
    })
    .map((r) => r.id)
}

/**
 * Removes the unsubmitted checks of machines that do not run on these dates. On a date with a
 * machine day plan the unlisted machines' checks go (on a closed date, or on an open date from
 * today on: past open dates keep their history) and the listed machines keep theirs. On a date
 * without a plan every unsubmitted check goes when the date is closed. Returns how many were removed.
 */
async function removeUnrunChecks(keys: string[], closed: Set<string>, plans?: Map<string, Set<string>>) {
  const unique = [...new Set(keys)].sort()
  if (unique.length === 0) return 0
  plans ??= await plansBetween(unique[0], unique[unique.length - 1])
  const today = dateKey(new Date())

  const plain: string[] = []
  const planned: { key: string; running: string[] }[] = []
  for (const key of unique) {
    const plan = plans.get(key)
    if (plan) {
      if (closed.has(key) || key >= today) planned.push({ key, running: [...plan] })
    } else if (closed.has(key)) {
      plain.push(key)
    }
  }

  let removed = 0
  const remove = async (where: SQL) => {
    const rows = await db.delete(qualityChecks).where(where).returning({ id: qualityChecks.id })
    removed += rows.length
  }
  // On a date closed only by the weekly off, workers whose department has its own weekly day off
  // keep their tasks: they work that day (services/dayOffs.ts).
  // Workers On Duty (approved) on a closed date keep their tasks of that date as well.
  const [weeklyOnly, ownWeekly, onDuty] = plain.length
    ? await Promise.all([
        dayStates(parseDateKey(plain[0]), parseDateKey(plain[plain.length - 1])).then((states) => new Set(states.filter((s) => s.source === 'WEEKLY').map((s) => s.date))),
        ownWeeklyOffWorkers(),
        onDutyDays(plain[0], plain[plain.length - 1])
      ])
    : [new Set<string>(), new Set<string>(), new Set<string>()]
  for (let i = 0; i < plain.length; i += 50) {
    const batch = plain.slice(i, i + 50)
    const keep = await nightShiftCheckIds(batch)
    // One statement per date, so each date's own rules apply.
    for (const key of batch) {
      const spared = [
        ...(weeklyOnly.has(key) ? ownWeekly : []),
        ...[...onDuty].filter((d) => d.endsWith(`|${key}`)).map((d) => d.split('|')[0])
      ]
      const notSpared = spared.length ? or(isNull(qualityChecks.workerId), notInArray(qualityChecks.workerId, [...new Set(spared)])) : undefined
      const where = and(unsubmittedOn([key]), keep.length ? notInArray(qualityChecks.id, keep) : undefined, notSpared)!
      await remove(where)
    }
  }
  for (const { key, running } of planned) {
    await remove(running.length ? and(unsubmittedOn([key]), notInArray(qualityChecks.machineId, running))! : unsubmittedOn([key]))
  }
  return removed
}

/**
 * Removes unsubmitted checks on whichever of these dates are closed now, and those of machines a
 * machine day plan turns off. Machines a plan runs on a closed date keep their checks.
 */
export async function removeChecksIfClosed(keys: string[]) {
  const unique = [...new Set(keys)].sort()
  if (unique.length === 0) return 0
  const closed = await closedDateKeys(parseDateKey(unique[0]), parseDateKey(unique[unique.length - 1]))
  return removeUnrunChecks(unique, closed)
}

/**
 * Removes the unsubmitted checks on closed dates. Returns how many were removed. Machines that a
 * machine day plan runs on one of these dates keep their checks.
 */
export async function removeChecksOnClosedDays(keys: string[]) {
  if (keys.length === 0) return 0
  return removeUnrunChecks(keys, new Set(keys))
}

/** Closed dates and planned dates in a range: every date on which some machine may not run. */
async function unrunKeys(from: Date, to: Date) {
  const [closed, plans] = await Promise.all([closedDateKeys(from, to), plansBetween(dateKey(from), dateKey(to))])
  return { keys: [...new Set([...closed, ...plans.keys()])], closed, plans }
}

/**
 * Run before statuses are refreshed: nothing on a closed day, or of a machine that a machine day
 * plan turns off, may become Due or Missed. Looks at the dates of the checks that are still open
 * (and would change status next), however old.
 */
export async function purgeClosedDays() {
  const [range] = await db
    .select({ from: min(qualityChecks.scheduledAt), to: max(qualityChecks.scheduledAt) })
    .from(qualityChecks)
    .where(and(isNull(qualityChecks.submittedAt), inArray(qualityChecks.status, ['PENDING', 'DUE', 'IN_PROGRESS'])))
  if (!range?.from || !range.to) return 0
  const { keys, closed, plans } = await unrunKeys(startOfDay(new Date(range.from)), new Date(range.to))
  return removeUnrunChecks(keys, closed, plans)
}

/**
 * Every closed date that still holds unsubmitted checks, back to the oldest one. Used at startup
 * and when the weekly off days change, which can close many past and future dates at once.
 * Machine day plans apply as in purgeClosedDays.
 */
export async function purgeAllClosedDays() {
  const [oldest] = await db
    .select({ at: min(qualityChecks.scheduledAt) })
    .from(qualityChecks)
    .where(and(isNull(qualityChecks.submittedAt), inArray(qualityChecks.status, ['PENDING', 'DUE', 'IN_PROGRESS', 'MISSED'])))
  if (!oldest?.at) return 0
  const today = startOfDay(new Date())
  const { keys, closed, plans } = await unrunKeys(startOfDay(new Date(oldest.at)), addDays(today, PURGE_AHEAD_DAYS))
  return removeUnrunChecks(keys, closed, plans)
}

/** Closures in a date range, oldest first. */
export async function listClosures(from: string, to: string) {
  return db
    .select({
      id: plantClosures.id,
      date: plantClosures.date,
      type: plantClosures.type,
      reason: plantClosures.reason,
      updatedAt: plantClosures.updatedAt
    })
    .from(plantClosures)
    .where(and(gte(plantClosures.date, from), lte(plantClosures.date, to)))
    .orderBy(asc(plantClosures.date))
}
