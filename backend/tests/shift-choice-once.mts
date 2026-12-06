/**
 * The shift picked at sign-in (npm run test:shift-choice, services/shiftChoice.ts): today's not-worked
 * tasks of the shift left behind are deleted, earlier days are never touched, the new shift's tasks
 * start at its start time, and the pick holds until the later of its end and the next midnight.
 * Builds its own small data set, so it needs only an empty, migrated database whose name ends in
 * "_test", and refuses any other database.
 *
 *   1. Create an empty pouchwale_quality_shiftchoice_test and run npm run db:migrate on it.
 *   2. DATABASE_URL=.../pouchwale_quality_shiftchoice_test PUSH_DISABLED=1 npm run test:shift-choice
 *   3. Drop it.
 */
import { and, eq } from 'drizzle-orm'
import type { Request } from 'express'
import { db, pool } from '../src/db/client'
import { activities, qualityChecks, schedules, shifts, users } from '../src/db/schema'
import { hashPassword } from '../src/lib/auth'
import { addDays, atTime, dateKey, parseDateKey } from '../src/lib/time'
import { planChecks } from '../src/services/checkGenerator'
import { dayStates } from '../src/services/plantCalendar'
import { applyShiftChoice, choiceLocked } from '../src/services/shiftChoice'

const dbName = new URL(process.env.DATABASE_URL ?? 'postgres://localhost/none').pathname.slice(1)
if (!dbName.endsWith('_test')) {
  console.error('Refusing to run: DATABASE_URL must name a test database (ending in _test).')
  process.exit(2)
}

let passed = 0
let failed = 0
function check(name: string, ok: boolean, detail: unknown = '') {
  if (ok) passed++
  else failed++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail !== '' ? `  [${JSON.stringify(detail)}]` : ''}`)
}

// Three open days in a row after a weekly off: MON, TUE, WED stand for any such days.
const states = await dayStates(addDays(new Date(), 2), parseDateKey('2026-12-31'))
const weekly = states.filter((s) => s.source === 'WEEKLY').map((s) => s.date)
if (!weekly.length) {
  console.error('Needs a weekly off before 2027.')
  process.exit(2)
}
const day = (key: string, offset: number) => dateKey(addDays(parseDateKey(key), offset))
const at = (key: string, hhmm: string) => atTime(parseDateKey(key), hhmm)
const MON = day(weekly[0], 1)
const TUE = day(weekly[0], 2)
const WED = day(weekly[0], 3)
const fakeReq = { ip: '127.0.0.1' } as Request

const [activity] = await db.insert(activities).values({ name: 'Test check', code: 'T-CHECK' }).returning()
const [A] = await db.insert(shifts).values({ name: 'Shift A', code: 'T-A', startTime: '08:30', endTime: '20:30', graceMinutes: 10 }).returning()
const [N] = await db.insert(shifts).values({ name: 'Shift N', code: 'T-N', startTime: '16:00', endTime: '01:00', graceMinutes: 10 }).returning()

let n = 0
/** A worker saved on Shift A with an hourly schedule on it. */
async function newWorker() {
  n++
  const [worker] = await db
    .insert(users)
    .values({ employeeId: `T-W${n}`, name: `T-W${n}`, passwordHash: await hashPassword('test-pass'), role: 'WORKER', shiftId: A.id })
    .returning()
  const [schedule] = await db
    .insert(schedules)
    .values({ activityId: activity.id, shiftId: A.id, workerId: worker.id, intervalMinutes: 60, startTime: A.startTime, endTime: A.endTime })
    .returning()
  return { worker, schedule }
}
/** Saves the tasks the generator makes for this schedule up to `now`, as the scheduler would. */
async function generate(now: Date, scheduleId: string) {
  const rows = (await planChecks(now, { ignoreOpen: true })).filter((c) => c.scheduleId === scheduleId)
  if (rows.length) await db.insert(qualityChecks).values(rows).onConflictDoNothing()
  return rows.length
}
const tasksOf = (workerId: string) => db.select().from(qualityChecks).where(eq(qualityChecks.workerId, workerId))
const fresh = async (id: string) => (await db.select().from(users).where(eq(users.id, id)))[0]

try {
  // ---- On time: Monday on Shift A, Tuesday picks Shift N at 16:05.
  const one = await newWorker()
  await generate(at(MON, '20:25'), one.schedule.id)
  const monday = (await tasksOf(one.worker.id)).filter((t) => dateKey(t.scheduledAt) === MON)
  check('Monday has Missed tasks on Shift A', monday.length > 5 && monday.every((t) => t.status === 'MISSED'), monday.length)
  await generate(at(TUE, '16:05'), one.schedule.id)
  const tueDone = (await tasksOf(one.worker.id)).find((t) => +t.scheduledAt === +at(TUE, '09:30'))!
  await db.update(qualityChecks).set({ status: 'COMPLETED', submittedAt: at(TUE, '09:35') }).where(eq(qualityChecks.id, tueDone.id))
  const tueBefore = (await tasksOf(one.worker.id)).filter((t) => dateKey(t.scheduledAt) === TUE)

  await applyShiftChoice(fakeReq, one.worker, N.id, at(TUE, '16:05'))
  const after = await tasksOf(one.worker.id)
  const mondayAfter = after.filter((t) => dateKey(t.scheduledAt) === MON)
  check('Monday tasks, Missed included, are untouched', mondayAfter.length === monday.length && mondayAfter.every((t) => t.status === 'MISSED'), mondayAfter.length)
  const tueAfter = after.filter((t) => dateKey(t.scheduledAt) === TUE)
  check("Tuesday's not-worked Shift A tasks are deleted", tueBefore.length > 3 && tueAfter.length === 1, { before: tueBefore.length, after: tueAfter.length })
  check("Tuesday's completed Shift A task is kept", tueAfter[0]?.id === tueDone.id && tueAfter[0].status === 'COMPLETED')
  const w1 = await fresh(one.worker.id)
  check('the account shift is now Shift N', w1.shiftId === N.id)
  check('the pick holds until Shift N ends (Wednesday 01:00)', +w1.shiftChoiceLockedUntil! === +at(WED, '01:00'), w1.shiftChoiceLockedUntil)
  const [s1] = await db.select().from(schedules).where(eq(schedules.id, one.schedule.id))
  check('the schedule moved to Shift N', s1.shiftId === N.id && s1.startTime === '16:00' && s1.endTime === '01:00')
  const next = (await planChecks(at(TUE, '16:05'))).filter((c) => c.scheduleId === one.schedule.id)
  check('the first Shift N task is Tuesday 16:00, Due', +(next[0]?.scheduledAt as Date) === +at(TUE, '16:00') && next[0]?.status === 'DUE', next[0])
  check('locked at 23:00 and at 00:30, free after 01:00', choiceLocked(w1.shiftChoiceLockedUntil, at(TUE, '23:00')) && choiceLocked(w1.shiftChoiceLockedUntil, at(WED, '00:30')) && !choiceLocked(w1.shiftChoiceLockedUntil, at(WED, '01:01')))

  // ---- Late sign-in: Shift N picked at 17:05 still counts from 16:00.
  const two = await newWorker()
  await generate(at(TUE, '17:05'), two.schedule.id)
  await applyShiftChoice(fakeReq, two.worker, N.id, at(TUE, '17:05'))
  const late = (await planChecks(at(TUE, '17:05'))).filter((c) => c.scheduleId === two.schedule.id)
  const byTime = (hhmm: string) => late.find((c) => +(c.scheduledAt as Date) === +at(TUE, hhmm))
  check('late sign-in: the 16:00 task is created as Missed', byTime('16:00')?.status === 'MISSED', late.map((c) => [c.scheduledAt, c.status]))
  check('late sign-in: the 17:00 task is Due', byTime('17:00')?.status === 'DUE')
  check('late sign-in: nothing from before 16:00', late.every((c) => (c.scheduledAt as Date) >= at(TUE, '16:00')))

  // ---- Same shift picked: nothing deleted, but the pick counts (until midnight for a day shift).
  const three = await newWorker()
  await generate(at(TUE, '09:00'), three.schedule.id)
  const sameBefore = (await tasksOf(three.worker.id)).length
  await applyShiftChoice(fakeReq, three.worker, A.id, at(TUE, '09:00'))
  check('picking the saved shift deletes nothing', (await tasksOf(three.worker.id)).length === sameBefore)
  const w3 = await fresh(three.worker.id)
  check('a day-shift pick holds until midnight', +w3.shiftChoiceLockedUntil! === +at(WED, '00:00'), w3.shiftChoiceLockedUntil)
  check('at 21:00 the same date it is still locked', choiceLocked(w3.shiftChoiceLockedUntil, at(TUE, '21:00')))

  // ---- Night shift picked after midnight: the previous day gets nothing new and loses nothing.
  const four = await newWorker()
  await generate(at(TUE, '20:25'), four.schedule.id)
  const tuesdayFour = (await tasksOf(four.worker.id)).filter((t) => dateKey(t.scheduledAt) === TUE)
  await applyShiftChoice(fakeReq, four.worker, N.id, at(WED, '00:30'))
  const tuesdayFourAfter = (await tasksOf(four.worker.id)).filter((t) => dateKey(t.scheduledAt) === TUE)
  check("after midnight: Tuesday's tasks are untouched", tuesdayFourAfter.length === tuesdayFour.length)
  const night = (await planChecks(at(WED, '00:30'), { ignoreOpen: true })).filter((c) => c.scheduleId === four.schedule.id)
  check('after midnight: no new tasks dated Tuesday', night.every((c) => dateKey(c.scheduledAt as Date) !== TUE), night.map((c) => c.scheduledAt))
} finally {
  await db.delete(qualityChecks)
  await db.delete(schedules)
  await db.delete(users).where(and(eq(users.role, 'WORKER')))
  await db.delete(activities).where(eq(activities.id, activity.id))
  await db.delete(shifts).where(eq(shifts.code, 'T-A'))
  await db.delete(shifts).where(eq(shifts.code, 'T-N'))
  console.log(`\n${passed} passed, ${failed} failed`)
  await pool.end()
  process.exit(failed ? 1 : 0)
}
