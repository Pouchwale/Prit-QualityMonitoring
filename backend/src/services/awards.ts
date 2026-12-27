import { and, eq, inArray, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { departments, qualityChecks, users } from '../db/schema'
import { PLANT_TIMEZONE, dateKey } from '../lib/time'
import { checkDayAt, scoreOf } from './performance'
import { taskKey, taskState } from './rounds'
import { notTestAccount } from './testAccounts'

/**
 * Streak and awards for the worker app (Score tab → My Awards). Everything is worked out from the
 * checks already saved, with the same counts as the scores (services/performance.ts): nothing is
 * stored, so a check marked missed later changes the streak too.
 *
 *   A day counts when the worker had checks whose time is over on it (a night shift is one day, the
 *   day it started). Kept: at most STREAK_MAX_MISSED missed. Broken: more. A day without checks
 *   (leave, weekly off, holiday) is a pause: it neither adds to nor breaks the streak.
 *   Today is still running: it is added at the end of the day, but more than the limit breaks it now.
 */
export const STREAK_MAX_MISSED = 5

/** The streak lengths that give an award. */
const STREAK_STEPS = [3, 7, 15, 30, 60, 100]
/** Completed checks for the pouch awards. */
const CHECK_STEPS = [
  { key: 'checks-500', target: 500, label: 'Quality king', icon: 'pouch-king', tier: 'gold', color: '#FFB5D1' },
  { key: 'checks-1000', target: 1000, label: 'Checks hero', icon: 'pouch-hero', tier: 'gold', color: '#F3E33F' },
  { key: 'checks-2000', target: 2000, label: 'Diamond Quality', icon: 'pouch-diamond', tier: 'legend', color: '#149EDA' }
] as const
/** A check done this soon after its slot opens is on time (On-time king). */
const ON_TIME_MINUTES = 10
/** Comeback: a streak this long, built again after a broken day. */
const COMEBACK_DAYS = 7
/**
 * Streak and awards start fresh here: only checks whose slot is at or after this time count (the
 * streak, every award, the mission and the week race). Older checks still count for the scores.
 */
export const AWARDS_FROM = new Date('2026-12-15T20:00:00+05:30')
const STREAK_COLORS = ['#FFB59A', '#FF561D', '#DB3E0B', '#111111', '#FE4587', '#149EDA']

export type AwardShape = 'flame' | 'star' | 'hex' | 'medal' | 'pouch'
/** Level of a Khas award: how big it is (Trophy Room colours). */
export type AwardTier = 'silver' | 'gold' | 'legend'
export type AwardGroup = 'streak' | 'perfect' | 'month' | 'special'

export interface Award {
  key: string
  group: AwardGroup
  shape: AwardShape
  /** Name under the badge. */
  label: string
  /** Big text on the badge, and the small line under it (e.g. "7" / "DIVAS"). */
  text: string
  small?: string
  /** Fill colour of the badge (PouchWale palette); the app greys out one not earned yet. */
  color: string
  /** How to earn it, for the detail sheet. */
  description: string
  /** Times earned (0: not yet). */
  count: number
  /** Plant date it was last earned. */
  lastEarned: string | null
  /** Toward the next time, when that can be counted (e.g. 12 of 15 days). */
  progress: { done: number; target: number } | null
  /** Workers who have earned it (of `ofWorkers`), for the detail sheet. */
  holders: number
  /** Khas awards: their level and picture (a PNG in the app: trophy, pouch or podium). Older apps use `shape`. */
  tier?: AwardTier
  icon?: string
}

export type DayState = 'kept' | 'broken' | 'pause' | 'today' | 'future'

interface DayRow {
  workerId: string
  day: string
  assigned: number
  done: number
  completed: number
  missed: number
  open: number
  /** Completed within ON_TIME_MINUTES of the slot opening. */
  onTime: number
  /** Checks whose slot is at or after AWARDS_FROM (the streak counts only these). */
  fresh: boolean
}

/** One row per worker and day, both sides of AWARDS_FROM added up (what the awards count). */
function wholeDays(rows: DayRow[]): DayRow[] {
  const byKey = new Map<string, DayRow>()
  for (const r of rows) {
    const k = `${r.workerId}|${r.day}`
    const t = byKey.get(k)
    if (!t) byKey.set(k, { ...r, fresh: false })
    else for (const f of ['assigned', 'done', 'completed', 'missed', 'open', 'onTime'] as const) t[f] += r[f]
  }
  return [...byKey.values()]
}

// --------------------------------------------------------------------- plain calendar dates (YYYY-MM-DD)

const toUtc = (d: string) => new Date(`${d}T00:00:00Z`)
const fromUtc = (d: Date) => d.toISOString().slice(0, 10)
const plusDays = (d: string, n: number) => fromUtc(new Date(toUtc(d).getTime() + n * 86_400_000))
/** The Sunday of the week a date is in. */
const sundayOf = (d: string) => plusDays(d, -toUtc(d).getUTCDay())
const monthOf = (d: string) => d.slice(0, 7)

/** Every worker's tasks per day (a round is one, services/rounds.ts), the same counts as the scores (EXCUSED left out, test accounts too). */
async function dailyRows(): Promise<DayRow[]> {
  const onTime = sql`(${qualityChecks.status} <> 'COMPLETED' or ${qualityChecks.submittedAt} <= ${qualityChecks.scheduledAt} + make_interval(mins => ${ON_TIME_MINUTES}))`
  const tasks = db
    .select({
      workerId: qualityChecks.workerId,
      day: sql<string>`min(to_char(${checkDayAt} at time zone ${PLANT_TIMEZONE}, 'YYYY-MM-DD'))`.as('day'),
      state: taskState.as('state'),
      onTime: sql<boolean>`bool_and(${onTime})`.as('on_time')
    })
    .from(qualityChecks)
    .where(sql`${qualityChecks.workerId} is not null and ${qualityChecks.status} <> 'EXCUSED' and ${qualityChecks.scheduledAt} >= ${AWARDS_FROM} and ${notTestAccount(qualityChecks.workerId)}`)
    .groupBy(qualityChecks.workerId, taskKey)
    .as('tasks')
  const rows = await db
    .select({
      workerId: tasks.workerId,
      day: tasks.day,
      assigned: sql<number>`count(*) filter (where ${tasks.state} <> 'OPEN')::int`,
      completed: sql<number>`count(*) filter (where ${tasks.state} = 'COMPLETED')::int`,
      exceptions: sql<number>`count(*) filter (where ${tasks.state} = 'EXCEPTION')::int`,
      missed: sql<number>`count(*) filter (where ${tasks.state} = 'MISSED')::int`,
      open: sql<number>`count(*) filter (where ${tasks.state} = 'OPEN')::int`,
      onTime: sql<number>`count(*) filter (where ${tasks.state} = 'COMPLETED' and ${tasks.onTime})::int`,
      // Only checks from AWARDS_FROM on are read above.
      fresh: sql<boolean>`true`
    })
    .from(tasks)
    .groupBy(tasks.workerId, tasks.day)
  return rows.map((r) => ({ workerId: r.workerId!, day: r.day, assigned: r.assigned, done: r.completed + r.exceptions, completed: r.completed, missed: r.missed, open: r.open, onTime: r.onTime, fresh: !!r.fresh }))
}

/** Workers ranked by score (best first), then by more checks, as the Ranking does. Null: nobody worked. */
function bestOf(totals: Map<string, { assigned: number; done: number }>): string | null {
  let best: { id: string; score: number; assigned: number } | null = null
  for (const [id, t] of totals) {
    if (!t.assigned) continue
    const score = scoreOf(t.done, t.assigned)
    if (!best || score > best.score || (score === best.score && t.assigned > best.assigned)) best = { id, score, assigned: t.assigned }
  }
  return best?.id ?? null
}

interface Earned {
  count: number
  last: string | null
}
const earn = (e: Earned, day: string) => {
  e.count++
  e.last = day
}

/** Streak runs over closed days: the streak steps and comebacks earned, and the run at the end. */
function streakRun(closed: DayRow[]) {
  const steps = new Map(STREAK_STEPS.map((n) => [n, { count: 0, last: null } as Earned]))
  const comeback: Earned = { count: 0, last: null }
  let current = 0
  let best = 0
  let hadBreak = false
  for (const d of closed) {
    if (d.missed > STREAK_MAX_MISSED) {
      current = 0
      hadBreak = true
      continue
    }
    current++
    best = Math.max(best, current)
    const step = steps.get(current)
    if (step) earn(step, d.day)
    if (hadBreak && current === COMEBACK_DAYS) earn(comeback, d.day)
  }
  return { steps, comeback, current, best, hadBreak }
}

/**
 * One worker's streak and what they have earned. `days`: their rows on both sides of AWARDS_FROM.
 * The streak (current, best, today) counts only the fresh side; the streak steps and comebacks
 * earned before it are kept and added to the ones earned after.
 */
function workOut(days: DayRow[], today: string) {
  const isClosed = (d: DayRow) => d.day < today && d.assigned > 0
  const byDay = (a: DayRow, b: DayRow) => a.day.localeCompare(b.day)
  const closed = wholeDays(days).filter(isClosed).sort(byDay)
  const before = streakRun(days.filter((d) => !d.fresh && isClosed(d)).sort(byDay))
  const after = streakRun(days.filter((d) => d.fresh && isClosed(d)).sort(byDay))
  const add = (x: Earned, y: Earned): Earned => ({ count: x.count + y.count, last: y.last ?? x.last })
  const steps = new Map(STREAK_STEPS.map((n) => [n, add(before.steps.get(n)!, after.steps.get(n)!)]))
  const comeback = add(before.comeback, after.comeback)
  const perfectDay: Earned = { count: 0, last: null }
  const timeKing: Earned = { count: 0, last: null }
  for (const d of closed) {
    if (d.missed === 0) earn(perfectDay, d.day)
    // Every check of the day done, each within ON_TIME_MINUTES of its slot.
    if (d.missed === 0 && d.completed > 0 && d.done === d.assigned && d.onTime === d.completed) earn(timeKing, d.day)
  }
  const todayRow = wholeDays(days.filter((d) => d.day === today))[0]
  const streakToday = days.find((d) => d.day === today && d.fresh)
  const brokenToday = !!streakToday && streakToday.missed > STREAK_MAX_MISSED
  return {
    closed, steps, perfectDay, comeback, timeKing, todayRow, streakToday, brokenToday,
    current: brokenToday ? 0 : after.current,
    best: after.best,
    /** The fresh streak broke at least once (a comeback can be shown). */
    hadBreak: after.hadBreak || brokenToday
  }
}

function ranked(totals: Map<string, { assigned: number; done: number }>) {
  return [...totals.entries()]
    .filter(([, t]) => t.assigned > 0)
    .map(([id, t]) => ({ id, score: scoreOf(t.done, t.assigned), assigned: t.assigned, done: t.done }))
    .sort((a, b) => b.score - a.score || b.assigned - a.assigned)
}

/**
 * The signed-in worker's streak and awards. `holders` counts every worker, so the detail sheet can
 * say how rare an award is. The week race names the top 3 of this week, as the Ranking does.
 * `loaded`: the rows already read (admin list); then no week race is worked out.
 */
export async function workerAwards(workerId: string, now = new Date(), loaded?: DayRow[]) {
  const today = dateKey(now)
  const thisSunday = sundayOf(today)
  const thisMonth = monthOf(today)
  const rows = loaded ?? (await dailyRows())

  const byWorker = new Map<string, DayRow[]>()
  for (const r of rows) {
    const list = byWorker.get(r.workerId) ?? []
    list.push(r)
    byWorker.set(r.workerId, list)
  }

  // Week #1 and Month #1: the best of all workers in each finished week / month.
  const weekTotals = new Map<string, Map<string, { assigned: number; done: number }>>()
  const monthTotals = new Map<string, Map<string, { assigned: number; done: number }>>()
  const add = (map: Map<string, Map<string, { assigned: number; done: number }>>, period: string, r: DayRow) => {
    const people = map.get(period) ?? new Map()
    const t = people.get(r.workerId) ?? { assigned: 0, done: 0 }
    t.assigned += r.assigned
    t.done += r.done
    people.set(r.workerId, t)
    map.set(period, people)
  }
  const whole = wholeDays(rows)
  for (const r of whole) {
    if (sundayOf(r.day) < thisSunday) add(weekTotals, sundayOf(r.day), r)
    if (monthOf(r.day) < thisMonth) add(monthTotals, monthOf(r.day), r)
  }
  const weekWinners = [...weekTotals.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([week, people]) => ({ week, id: bestOf(people) }))
  const monthWinners = [...monthTotals.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([month, people]) => ({ month, id: bestOf(people), top3: ranked(people).slice(0, 3).map((r) => r.id) }))

  /** Everything one worker has earned, as counts (used for this worker in full and for `holders`). */
  const earnedBy = (id: string) => {
    const days = byWorker.get(id) ?? []
    const w = workOut(days, today)
    // Perfect week / month: a finished week or month with checks and nothing missed.
    const weeks = new Map<string, { assigned: number; missed: number }>()
    const months = new Map<string, { assigned: number; missed: number }>()
    for (const d of w.closed) {
      const wk = weeks.get(sundayOf(d.day)) ?? { assigned: 0, missed: 0 }
      wk.assigned += d.assigned
      wk.missed += d.missed
      weeks.set(sundayOf(d.day), wk)
      const m = months.get(monthOf(d.day)) ?? { assigned: 0, missed: 0 }
      m.assigned += d.assigned
      m.missed += d.missed
      months.set(monthOf(d.day), m)
    }
    const perfectWeek: Earned = { count: 0, last: null }
    const fourWeeks: Earned = { count: 0, last: null }
    let run = 0
    for (const [week, t] of [...weeks.entries()].filter(([wk]) => wk < thisSunday).sort(([a], [b]) => a.localeCompare(b))) {
      if (t.assigned && !t.missed) {
        earn(perfectWeek, plusDays(week, 6))
        run++
        if (run % 4 === 0) earn(fourWeeks, plusDays(week, 6))
      } else run = 0
    }
    const perfectMonth: Earned = { count: 0, last: null }
    for (const [month, t] of months) {
      if (month >= thisMonth) continue
      if (t.assigned && !t.missed) earn(perfectMonth, `${month}-28`)
    }
    const weekOne: Earned = { count: 0, last: null }
    for (const ww of weekWinners) if (ww.id === id) earn(weekOne, plusDays(ww.week, 6))
    const monthOne: Earned = { count: 0, last: null }
    const topThree: Earned = { count: 0, last: null }
    for (const mw of monthWinners) {
      if (mw.id === id) earn(monthOne, `${mw.month}-28`)
      if (mw.top3.includes(id)) earn(topThree, `${mw.month}-28`)
    }
    const completed = days.reduce((n, d) => n + d.completed, 0)
    return { w, weeks, months, perfectWeek, fourWeeks, perfectMonth, weekOne, monthOne, topThree, completed, run }
  }

  const mine = earnedBy(workerId)
  const everyone = [...byWorker.keys()].map((id) => earnedBy(id))
  const holders = (has: (e: ReturnType<typeof earnedBy>) => boolean) => everyone.filter(has).length

  const awards: Award[] = []

  // 🔥 Streak
  STREAK_STEPS.forEach((n, i) => {
    const e = mine.w.steps.get(n)!
    awards.push({
      key: `streak-${n}`,
      group: 'streak',
      shape: 'flame',
      label: `${n} days`,
      text: String(n),
      small: 'DAYS',
      color: STREAK_COLORS[i],
      description: `Keep your streak for ${n} days: ${STREAK_MAX_MISSED} or fewer missed each day.`,
      count: e.count,
      lastEarned: e.last,
      progress: { done: Math.min(mine.w.current, n), target: n },
      holders: holders((x) => (x.w.steps.get(n)?.count ?? 0) > 0)
    })
  })

  // ⭐ Perfect
  awards.push(
    {
      key: 'perfect-day', group: 'perfect', shape: 'star', label: 'Perfect day', text: '1', color: '#FE4587',
      description: 'Not a single check missed all day.', count: mine.w.perfectDay.count, lastEarned: mine.w.perfectDay.last, progress: null,
      holders: holders((x) => x.w.perfectDay.count > 0)
    },
    {
      key: 'perfect-week', group: 'perfect', shape: 'star', label: 'Perfect week', text: '0', small: 'MISSED', color: '#F3E33F',
      description: 'Not a single check missed all week (Sunday to Saturday).', count: mine.perfectWeek.count, lastEarned: mine.perfectWeek.last, progress: null,
      holders: holders((x) => x.perfectWeek.count > 0)
    },
    {
      key: 'perfect-4-weeks', group: 'perfect', shape: 'star', label: '4 weeks in a row', text: '4', small: 'WEEK', color: '#149EDA',
      description: '4 perfect weeks in a row (0 missed).', count: mine.fourWeeks.count, lastEarned: mine.fourWeeks.last,
      progress: { done: mine.run % 4, target: 4 }, holders: holders((x) => x.fourWeeks.count > 0)
    },
    {
      key: 'perfect-month', group: 'perfect', shape: 'star', label: 'Perfect month', text: 'M', color: '#111111',
      description: 'Not a single check missed all month.', count: mine.perfectMonth.count, lastEarned: mine.perfectMonth.last, progress: null,
      holders: holders((x) => x.perfectMonth.count > 0)
    }
  )

  // 👑 Khas: trophies and pouches, each with its level.
  const khas = (a: Omit<Award, 'group'>): Award => ({ group: 'special', ...a })
  awards.push(
    khas({
      key: 'week-1', shape: 'medal', icon: 'trophy-week', tier: 'legend', label: 'Week #1', text: '#1', color: '#F3E33F',
      description: 'Best score of all workers for the week (on a tie, the one with more checks).',
      count: mine.weekOne.count, lastEarned: mine.weekOne.last, progress: null, holders: holders((x) => x.weekOne.count > 0)
    }),
    khas({
      key: 'month-1', shape: 'medal', icon: 'trophy-month', tier: 'legend', label: 'Month #1', text: 'M', color: '#cfd8e3',
      description: 'Best score of all workers for the month.',
      count: mine.monthOne.count, lastEarned: mine.monthOne.last, progress: null, holders: holders((x) => x.monthOne.count > 0)
    }),
    khas({
      key: 'team-top-3', shape: 'medal', icon: 'podium', tier: 'gold', label: 'Team top 3', text: '3', small: 'TOP', color: '#F3E33F',
      description: 'Top 3 score of all workers when the month ends.',
      count: mine.topThree.count, lastEarned: mine.topThree.last, progress: null, holders: holders((x) => x.topThree.count > 0)
    }),
    khas({
      key: 'time-king', shape: 'pouch', icon: 'pouch-time', tier: 'gold', label: 'On-time king', text: '⏰', small: 'TIME', color: '#FF561D',
      description: `Every check of the day done within ${ON_TIME_MINUTES} minutes of its slot opening, and 0 missed.`,
      count: mine.w.timeKing.count, lastEarned: mine.w.timeKing.last, progress: null, holders: holders((x) => x.w.timeKing.count > 0)
    }),
    khas({
      key: 'comeback', shape: 'pouch', icon: 'pouch-comeback', tier: 'silver', label: 'Comeback', text: '7', small: 'DAYS', color: '#cfd8e3',
      description: `Build a ${COMEBACK_DAYS}-day streak again after it breaks.`,
      count: mine.w.comeback.count, lastEarned: mine.w.comeback.last,
      progress: mine.w.comeback.count === 0 && mine.w.hadBreak ? { done: Math.min(mine.w.current, COMEBACK_DAYS), target: COMEBACK_DAYS } : null,
      holders: holders((x) => x.w.comeback.count > 0)
    }),
    ...CHECK_STEPS.map((s) =>
      khas({
        key: s.key, shape: 'pouch', icon: s.icon, tier: s.tier, label: s.label, text: String(s.target), small: 'CHECKS', color: s.color,
        description: `Complete ${s.target} checks in total.`,
        count: mine.completed >= s.target ? 1 : 0,
        lastEarned: mine.completed >= s.target ? today : null,
        progress: { done: Math.min(mine.completed, s.target), target: s.target },
        holders: holders((x) => x.completed >= s.target)
      })
    )
  )

  // This week, Sunday to Saturday: each day kept, broken, a pause, today or still to come.
  // The streak's days: fresh checks only, so days before AWARDS_FROM show as a pause.
  const myDays = new Map((byWorker.get(workerId) ?? []).filter((d) => d.fresh).map((d) => [d.day, d]))
  const week = Array.from({ length: 7 }, (_, i) => {
    const day = plusDays(thisSunday, i)
    const d = myDays.get(day)
    let state: DayState
    if (day > today) state = 'future'
    else if (day === today) state = d && d.missed > STREAK_MAX_MISSED ? 'broken' : 'today'
    else if (!d || !d.assigned) state = 'pause'
    else state = d.missed > STREAK_MAX_MISSED ? 'broken' : 'kept'
    return { date: day, state }
  })

  const t = mine.w.todayRow
  const s = mine.w.streakToday
  // Today's mission: three goals, each done, still open or lost for today.
  const total = (t?.assigned ?? 0) + (t?.open ?? 0)
  const doneToday = t?.done ?? 0
  const missedToday = t?.missed ?? 0
  const late = (t?.completed ?? 0) - (t?.onTime ?? 0)
  const state = (lost: boolean, won: boolean) => (lost ? 'lost' : won ? 'done' : 'open') as 'lost' | 'done' | 'open'
  const mission = total
    ? [
        { key: 'zero-missed', label: '0 missed today', reward: 'Perfect day', state: state(missedToday > 0, doneToday === total), done: missedToday, target: 0 },
        { key: 'on-time', label: 'All checks on time', reward: 'On-time king', state: state(late > 0 || missedToday > 0, doneToday === total), done: t?.onTime ?? 0, target: total },
        { key: 'all-done', label: `Complete all ${total} checks`, reward: 'Streak +1', state: state(missedToday > STREAK_MAX_MISSED, doneToday === total), done: doneToday, target: total }
      ]
    : []

  // This week's race: everyone's score from Sunday to now, the top 3 and this worker.
  let race: { rank: number; of: number; top: { name: string; percent: number; me: boolean }[]; me: { rank: number; percent: number } | null } | null = null
  if (!loaded) {
    const weekNow = new Map<string, { assigned: number; done: number }>()
    for (const r of whole) {
      if (r.day < thisSunday || r.day > today || !r.assigned) continue
      const w = weekNow.get(r.workerId) ?? { assigned: 0, done: 0 }
      w.assigned += r.assigned
      w.done += r.done
      weekNow.set(r.workerId, w)
    }
    const order = ranked(weekNow)
    const names = order.length
      ? new Map((await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, order.slice(0, 3).map((o) => o.id)))).map((u) => [u.id, u.name]))
      : new Map<string, string>()
    const percent = (o: { done: number; assigned: number }) => Math.floor((o.done * 100) / o.assigned)
    const at = order.findIndex((o) => o.id === workerId)
    race = {
      rank: at + 1,
      of: order.length,
      top: order.slice(0, 3).map((o) => ({ name: names.get(o.id) ?? '', percent: percent(o), me: o.id === workerId })),
      me: at >= 0 ? { rank: at + 1, percent: percent(order[at]) } : null
    }
  }

  return {
    rule: { maxMissed: STREAK_MAX_MISSED },
    streak: {
      current: mine.w.current,
      best: mine.w.best,
      today: { date: today, assigned: s?.assigned ?? 0, missed: s?.missed ?? 0, open: s?.open ?? 0, broken: mine.w.brokenToday },
      week
    },
    ofWorkers: byWorker.size,
    awards,
    mission,
    race
  }
}

/**
 * Every worker's streak for the admin Score Dashboard: the streak, best, today's missed against the
 * limit, awards held and the ones earned this week. `workerIds`: a Manager's workers (null: everyone).
 */
export async function allStreaks(workerIds: string[] | null, now = new Date()) {
  const rows = await dailyRows()
  const today = dateKey(now)
  const thisSunday = sundayOf(today)
  const people = await db
    .select({ id: users.id, name: users.name, employeeId: users.employeeId, department: departments.name })
    .from(users)
    .leftJoin(departments, eq(departments.id, users.departmentId))
    .where(and(eq(users.role, 'WORKER'), eq(users.isActive, true), eq(users.isTestAccount, false), workerIds ? inArray(users.id, workerIds.length ? workerIds : ['00000000-0000-0000-0000-000000000000']) : undefined))
  const list = []
  for (const p of people) {
    const a = await workerAwards(p.id, now, rows)
    const held = a.awards.filter((x) => x.count > 0)
    list.push({
      workerId: p.id,
      name: p.name,
      employeeId: p.employeeId,
      department: p.department,
      current: a.streak.current,
      best: a.streak.best,
      today: a.streak.today,
      week: a.streak.week,
      awards: held.length,
      thisWeek: held.filter((x) => x.lastEarned && x.lastEarned >= thisSunday).map(({ key, shape, label, text, small, color, icon, tier }) => ({ key, shape, label, text, small, color, icon, tier }))
    })
  }
  list.sort((x, y) => y.current - x.current || y.best - x.best || x.name.localeCompare(y.name))
  return { asOf: today, rule: { maxMissed: STREAK_MAX_MISSED }, workers: list }
}
