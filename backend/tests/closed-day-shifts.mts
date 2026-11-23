/**
 * Tasks around a closed day (npm run test:closed-day): a shift belongs to the date it starts on, so
 * a Wednesday night shift runs to its own end on Thursday, and after the weekly off nothing is due or
 * Missed until each worker's previous shift starts on Friday. Choosing another shift at sign-in moves
 * the Pending and Missed tasks left from the previous shift.
 * Builds its own small data set, so it needs only an empty, migrated database whose name ends in
 * "_test", and refuses any other database.
 *
 *   1. Create an empty pouchwale_quality_closedday_test and run npm run db:migrate on it.
 *   2. DATABASE_URL=.../pouchwale_quality_closedday_test PUSH_DISABLED=1 npm run test:closed-day
 *   3. Drop it.
 */
import { and, eq } from 'drizzle-orm'
import type { Request } from 'express'
import { db, pool } from '../src/db/client'
import { activities, activityParameters, departments, jobs, machineActivities, machines, parameters, plantClosures, qualityChecks, schedules, shifts, users } from '../src/db/schema'
import { hashPassword } from '../src/lib/auth'
import { addDays, atTime, dateKey, parseDateKey } from '../src/lib/time'
import { planChecks } from '../src/services/checkGenerator'
import { generateJobIntervalChecks } from '../src/services/jobMonitoring'
import { dayStates, purgeClosedDays } from '../src/services/plantCalendar'
import { moveRemainingChecks } from '../src/services/shiftTaskCarry'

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

// Two weekly offs ahead, with open days on both sides of the first.
const states = await dayStates(addDays(new Date(), 2), parseDateKey('2026-12-31'))
const weekly = states.filter((s) => s.source === 'WEEKLY').map((s) => s.date)
if (weekly.length < 2) {
  console.error('Needs two weekly offs before 2027 with no calendar entry.')
  process.exit(2)
}
const day = (key: string, offset: number) => dateKey(addDays(parseDateKey(key), offset))
const at = (key: string, hhmm: string) => atTime(parseDateKey(key), hhmm)
const THU = weekly[0]
const WED = day(THU, -1)
const FRI = day(THU, 1)
const SAT = day(THU, 2)
const WORKING_THU = weekly[1]
await db.insert(plantClosures).values({ date: WORKING_THU, type: 'WORKING' })

const [department] = await db.insert(departments).values({ name: 'Test department', code: 'T-DEPT' }).returning()
const [worker] = await db
  .insert(users)
  .values({ employeeId: 'T-WORKER', name: 'T-WORKER', passwordHash: await hashPassword('test-pass'), role: 'WORKER' })
  .returning()
const [activity] = await db.insert(activities).values({ name: 'Test check', code: 'T-CHECK' }).returning()

const addShift = async (code: string, startTime: string, endTime: string) =>
  (await db.insert(shifts).values({ name: `Shift ${code}`, code: `T-${code}`, startTime, endTime, graceMinutes: 10 }).returning())[0]
const addSchedule = async (shift: typeof shifts.$inferSelect, window?: { startTime: string; endTime: string }) =>
  (
    await db
      .insert(schedules)
      .values({ activityId: activity.id, shiftId: shift.id, workerId: worker.id, intervalMinutes: 60, startTime: window?.startTime ?? shift.startTime, endTime: window?.endTime ?? shift.endTime })
      .returning()
  )[0]
const slots = async (now: Date, scheduleId: string) =>
  (await planChecks(now, { ignoreOpen: true }))
    .filter((c) => c.scheduleId === scheduleId)
    .map((c) => c.scheduledAt as Date)
    .sort((a, b) => a.getTime() - b.getTime())

const plan = [
  ['A', '08:30', '20:30', FRI],
  ['B', '20:30', '08:30', FRI],
  ['C', '06:00', '14:00', FRI],
  ['D', '14:00', '22:00', FRI],
  ['E', '22:00', '06:00', FRI],
  ['F', '08:30', '16:30', FRI]
] as const
const made = new Map<string, { shift: typeof shifts.$inferSelect; schedule: typeof schedules.$inferSelect }>()
for (const [code, start, end] of plan) {
  const shift = await addShift(code, start, end)
  made.set(code, { shift, schedule: await addSchedule(shift) })
}
const A = made.get('A')!
const B = made.get('B')!
await db.update(users).set({ shiftId: A.shift.id }).where(eq(users.id, worker.id))

try {
  // Just after midnight on Friday: every shift's first task is at its own Friday start.
  for (const [code, start] of plan) {
    const list = await slots(at(FRI, '00:05'), made.get(code)!.schedule.id)
    check(`Shift ${code}: first task after the weekly off is Friday ${start}`, list[0]?.getTime() === at(FRI, start).getTime(), list[0])
  }

  const beforeShift = await slots(at(FRI, '08:00'), A.schedule.id)
  check('Shift A: nothing is Missed before Friday 08:30', beforeShift.every((d) => d >= at(FRI, '08:30')), beforeShift)
  const afterStart = await slots(at(FRI, '09:00'), A.schedule.id)
  check('Shift A: Friday counts from 08:30', afterStart[0]?.getTime() === at(FRI, '08:30').getTime(), afterStart[0])

  const nightAfterOff = await slots(at(FRI, '08:00'), B.schedule.id)
  check('Shift B: the Thursday-night shift adds nothing to Friday morning', nightAfterOff.every((d) => d >= at(FRI, '20:30')), nightAfterOff)

  const custom = await addSchedule(B.shift, { startTime: '02:00', endTime: '06:00' })
  const customSlots = await slots(at(FRI, '01:00'), custom.id)
  check('a custom after-midnight window of the Thursday-night shift is off too', customSlots[0]?.getTime() === at(SAT, '02:00').getTime(), customSlots[0])
  await db.delete(schedules).where(eq(schedules.id, custom.id))

  const wedNight = await slots(at(THU, '08:00'), B.schedule.id)
  check('the Wednesday-night shift counts before midnight', wedNight.some((d) => dateKey(d) === WED), wedNight)
  check('Shift B runs past midnight into the weekly off', wedNight.some((d) => dateKey(d) === THU && d >= at(THU, '07:30') && d < at(THU, '08:30')), wedNight)
  const afterB = await slots(at(THU, '08:31'), B.schedule.id)
  check('Shift B stops at Thursday 08:30', !afterB.some((d) => d >= at(THU, '08:30') && d < at(FRI, '20:30')), afterB)
  const E0 = made.get('E')!
  const wedE = await slots(at(THU, '05:30'), E0.schedule.id)
  check('Shift E runs past midnight into the weekly off', wedE.some((d) => dateKey(d) === THU && d < at(THU, '06:00')), wedE)
  const afterE = await slots(at(THU, '06:01'), E0.schedule.id)
  check('Shift E stops at Thursday 06:00', !afterE.some((d) => d >= at(THU, '06:00') && d < at(FRI, '22:00')), afterE)
  const dayOnOff = await slots(at(THU, '12:00'), A.schedule.id)
  check('a day shift still does not run on the weekly off', !dayOnOff.some((d) => dateKey(d) === THU), dayOnOff)

  // The closed-day cleanup keeps the night shift's tasks, and only those.
  const [nightCheck, dayCheck] = await db
    .insert(qualityChecks)
    .values([
      { code: 'QC-T-NIGHT', scheduleId: B.schedule.id, activityId: activity.id, shiftId: B.shift.id, workerId: worker.id, scheduledAt: at(THU, '02:00'), windowEndsAt: at(THU, '02:10'), status: 'PENDING', module: 'IPQC' },
      { code: 'QC-T-DAY', scheduleId: A.schedule.id, activityId: activity.id, shiftId: A.shift.id, workerId: worker.id, scheduledAt: at(THU, '09:00'), windowEndsAt: at(THU, '09:10'), status: 'PENDING', module: 'IPQC' }
    ] as (typeof qualityChecks.$inferInsert)[])
    .returning()
  await purgeClosedDays()
  const stillThere = async (id: string) => (await db.select({ id: qualityChecks.id }).from(qualityChecks).where(eq(qualityChecks.id, id))).length === 1
  check('the Thursday-morning task of the Wednesday night shift is kept', await stillThere(nightCheck.id))
  check('a day-shift task on the weekly off is removed', !(await stillThere(dayCheck.id)))
  await db.delete(qualityChecks).where(eq(qualityChecks.id, nightCheck.id))

  const adjusted = await slots(at(day(WORKING_THU, 1), '01:00'), B.schedule.id)
  check('after an Adjustment Working Thursday the night shift runs on past midnight', adjusted.some((d) => dateKey(d) === day(WORKING_THU, 1) && d < at(day(WORKING_THU, 1), '08:30')), adjusted)

  // A job left running over the weekly off.
  const [machine] = await db.insert(machines).values({ name: 'Test machine', code: 'T-MACHINE', departmentId: department.id }).returning()
  const [jobType] = await db.insert(activities).values({ name: 'Job check', code: 'T-JOB', monitoring: 'JOB', departmentId: department.id, graceMinutes: 20 }).returning()
  const [parameter] = await db.insert(parameters).values({ name: 'Test parameter', code: 'T-PARAM', type: 'NUMBER' }).returning()
  await db.insert(activityParameters).values({ activityId: jobType.id, parameterId: parameter.id, frequency: 'INTERVAL', intervalMinutes: 60 })
  await db.insert(machineActivities).values({ machineId: machine.id, activityId: jobType.id })
  const [job] = await db
    .insert(jobs)
    .values({ machineId: machine.id, jobNo: 'T-JOB-1', status: 'ACTIVE', departmentId: department.id, assignedWorkerId: worker.id, startedAt: at(WED, '09:00'), activatedAt: at(WED, '09:00') })
    .returning()
  const jobCheckCount = async () => (await db.select({ id: qualityChecks.id }).from(qualityChecks).where(and(eq(qualityChecks.jobId, job.id), eq(qualityChecks.kind, 'JOB_INTERVAL')))).length

  await generateJobIntervalChecks(at(THU, '12:00'))
  check('a day worker\'s running job gets no task on the weekly off', (await jobCheckCount()) === 0, await jobCheckCount())
  await generateJobIntervalChecks(at(FRI, '00:30'))
  check('a running job gets no task at Friday 00:30', (await jobCheckCount()) === 0, await jobCheckCount())
  await generateJobIntervalChecks(at(FRI, '08:29'))
  check('a running job gets no task before the worker shift at 08:30', (await jobCheckCount()) === 0, await jobCheckCount())
  await generateJobIntervalChecks(at(FRI, '08:31'))
  check('a running job resumes at the worker shift on Friday', (await jobCheckCount()) === 1, await jobCheckCount())

  // After the weekly off the previous shift continues; no worker is moved to Shift F.
  const passwordHash = await hashPassword('test-pass')
  const addWorker = async (employeeId: string, shiftId: string | null) =>
    (await db.insert(users).values({ employeeId, name: employeeId, passwordHash, role: 'WORKER', shiftId }).returning())[0]
  const D = made.get('D')!.shift
  const [ownActivity] = await db.insert(activities).values({ name: 'Own check', code: 'T-OWN' }).returning()
  const onD = await addWorker('T-ON-D', D.id)
  const [ownSchedule] = await db
    .insert(schedules)
    .values({ activityId: ownActivity.id, shiftId: D.id, workerId: onD.id, intervalMinutes: 60, startTime: D.startTime, endTime: D.endTime })
    .returning()
  const ownSlots = await slots(at(FRI, '00:10'), ownSchedule.id)
  check('after the weekly off the first task follows the previous shift (D, 14:00)', ownSlots[0]?.getTime() === at(FRI, '14:00').getTime(), ownSlots[0])

  // The worker chooses another shift at sign-in: what is left of the previous shift moves.
  const mover = await addWorker('T-MOVER', A.shift.id)
  const [moverSchedule] = await db
    .insert(schedules)
    .values({ activityId: ownActivity.id, shiftId: A.shift.id, workerId: mover.id, intervalMinutes: 60, startTime: A.shift.startTime, endTime: A.shift.endTime })
    .returning()
  const task = (code: string, when: Date, status: 'MISSED' | 'DUE' | 'COMPLETED' | 'IN_PROGRESS', extra: Partial<typeof qualityChecks.$inferInsert> = {}) =>
    ({ code, scheduleId: moverSchedule.id, activityId: ownActivity.id, shiftId: A.shift.id, workerId: mover.id, scheduledAt: when, windowEndsAt: new Date(when.getTime() + 600_000), status, module: 'IPQC', ...extra }) as typeof qualityChecks.$inferInsert
  await db.insert(qualityChecks).values([
    task('QC-T-OLD', at(WED, '09:30'), 'MISSED'),
    task('QC-T-MISSED', at(FRI, '08:30'), 'MISSED'),
    task('QC-T-DONE', at(FRI, '09:30'), 'COMPLETED', { submittedAt: at(FRI, '09:32') }),
    task('QC-T-STARTED', at(FRI, '10:00'), 'IN_PROGRESS'),
    task('QC-T-DUE', at(FRI, '10:30'), 'DUE')
  ])
  const byCode = async (code: string) => (await db.select().from(qualityChecks).where(eq(qualityChecks.code, code)))[0]
  const fakeReq = { ip: '127.0.0.1' } as Request
  const count = await db.transaction((tx) => moveRemainingChecks(tx, fakeReq, mover.id, A.shift.id, D.id, at(FRI, '10:35')))
  const [missedNow, dueNow] = [await byCode('QC-T-MISSED'), await byCode('QC-T-DUE')]
  check('the Missed and Due tasks of the previous shift move', count === 2, count)
  check('a moved task waits for the new shift start', missedNow.status === 'PENDING' && +missedNow.scheduledAt === +at(FRI, '14:00') && dueNow.status === 'PENDING' && +dueNow.scheduledAt === +at(FRI, '14:00'), missedNow)
  check('a moved task stays open for the whole new shift', +missedNow.windowEndsAt === +at(FRI, '22:00'), missedNow.windowEndsAt)
  check('a moved task belongs to the new shift', missedNow.shiftId === D.id && dueNow.shiftId === D.id)
  check('moved tasks send one alert, not one each', [missedNow, dueNow].filter((c) => !c.notifiedAt).length === 1)
  check('a Missed task from an earlier day stays as history', (await byCode('QC-T-OLD')).status === 'MISSED' && (await byCode('QC-T-OLD')).shiftId === A.shift.id)
  check('a submitted task is untouched', (await byCode('QC-T-DONE')).status === 'COMPLETED' && (await byCode('QC-T-DONE')).shiftId === A.shift.id)
  check('a started task is untouched', (await byCode('QC-T-STARTED')).status === 'IN_PROGRESS' && (await byCode('QC-T-STARTED')).shiftId === A.shift.id)

  // Choosing a day shift during the Thursday-morning part of a night shift: the tasks go to Friday.
  const nightMover = await addWorker('T-NIGHT-MOVER', B.shift.id)
  await db.insert(qualityChecks).values({ code: 'QC-T-THU', activityId: ownActivity.id, shiftId: B.shift.id, workerId: nightMover.id, scheduledAt: at(THU, '02:00'), windowEndsAt: at(THU, '02:10'), status: 'MISSED', module: 'IPQC' } as typeof qualityChecks.$inferInsert)
  await db.transaction((tx) => moveRemainingChecks(tx, fakeReq, nightMover.id, B.shift.id, A.shift.id, at(THU, '03:00')))
  const thuTask = await byCode('QC-T-THU')
  check('a task moved on the weekly off goes to the next working shift', thuTask.status === 'PENDING' && +thuTask.scheduledAt === +at(FRI, '08:30'), thuTask.scheduledAt)
  void SAT
} finally {
  await pool.end()
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
