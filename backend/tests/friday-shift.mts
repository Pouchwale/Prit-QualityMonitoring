/**
 * The Friday change between Shift A and Shift B of QC (Pouch) and QC (Lamination)
 * (npm run test:friday-shift, services/fridayShiftChange.ts). The clock is given to the code, so it
 * runs on any day. Needs a migrated copy of the live database whose name ends in "_test":
 *   DATABASE_URL=.../<copy>_test PUSH_DISABLED=1 npm run test:friday-shift
 */
import { and, eq, inArray } from 'drizzle-orm'
import { db, pool } from '../src/db/client'
import { activities, auditLogs, departments, plantClosures, qualityChecks, schedules, settings, shifts, users } from '../src/db/schema'
import { hashPassword } from '../src/lib/auth'
import { atTime, parseDateKey } from '../src/lib/time'
import { planChecks } from '../src/services/checkGenerator'
import { changeFridayShifts } from '../src/services/fridayShiftChange'
import { closureOn } from '../src/services/plantCalendar'
import { shiftChoices } from '../src/services/workerShifts'

if (!new URL(process.env.DATABASE_URL ?? 'postgres://localhost/none').pathname.endsWith('_test')) {
  console.error('Refusing to run: DATABASE_URL must name a test database (ending in _test).')
  process.exit(2)
}
let passed = 0
let failed = 0
function check(name: string, ok: boolean, detail: unknown = '') {
  if (ok) passed++
  else failed++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok ? `  [${JSON.stringify(detail)}]` : ''}`)
}
const at = (day: string, hhmm: string) => atTime(parseDateKey(day), hhmm)
const stamp = Date.now() % 1_000_000
const [A] = await db.select().from(shifts).where(eq(shifts.code, 'SHIFT-A'))
const [B] = await db.select().from(shifts).where(eq(shifts.code, 'SHIFT-B'))
const [F] = await db.select().from(shifts).where(eq(shifts.code, 'SHIFT-F'))
const dep = Object.fromEntries((await db.select().from(departments)).map((d) => [d.code, d.id])) as Record<string, string>
const acts = await db.insert(activities).values([1, 2].map((i) => ({ name: `Friday test ${i} ${stamp}`, code: `FRI-${i}-${stamp}` }))).returning()
const passwordHash = await hashPassword('test-pass')
let n = 0
const add = async (department: string, shift: typeof A, extra: Partial<typeof users.$inferInsert> = {}) => {
  const [w] = await db.insert(users).values({ employeeId: `FRI${++n}${stamp}`, name: `Friday ${n}`, passwordHash, role: 'WORKER', workerQualityRole: 'QC', departmentId: dep[department], shiftId: shift.id, ...extra }).returning()
  const [s] = await db.insert(schedules).values({ activityId: acts[0].id, module: 'IPQC', shiftId: shift.id, workerId: w.id, departmentId: dep[department], intervalMinutes: 60, startTime: shift.startTime, endTime: shift.endTime }).returning()
  return { id: w.id, schedule: s.id }
}
type W = Awaited<ReturnType<typeof add>>
const shiftOf = async (w: { id: string }) => (await db.select({ s: users.shiftId }).from(users).where(eq(users.id, w.id)))[0].s
const setShift = (w: W, s: typeof A) => Promise.all([db.update(users).set({ shiftId: s.id }).where(eq(users.id, w.id)), db.update(schedules).set({ shiftId: s.id, startTime: s.startTime, endTime: s.endTime }).where(eq(schedules.id, w.schedule))])
const tasks = (w: W) => db.select().from(qualityChecks).where(eq(qualityChecks.workerId, w.id))
const planned = async (w: W, now: Date) => (await planChecks(now, { ignoreOpen: true, scheduleIds: [w.schedule] })).map((c) => ({ at: +(c.scheduledAt as Date), shift: c.shiftId, status: c.status }))
const task = async (w: W, shift: typeof A, when: Date, status: 'MISSED' | 'PENDING' | 'COMPLETED') =>
  (await db.insert(qualityChecks).values({ code: `FRI-${stamp}-${++n}`, activityId: acts[0].id, module: 'IPQC', scheduleId: w.schedule, workerId: w.id, shiftId: shift.id, scheduledAt: when, windowEndsAt: new Date(+when + 600_000), status, submittedAt: status === 'COMPLETED' ? when : null }).returning())[0].id

await db.delete(settings).where(eq(settings.key, 'fridayShiftChange'))
await db.delete(auditLogs).where(eq(auditLogs.action, 'AUTO_SHIFT_CHANGE'))
const made: W[] = []
const keep = async (p: Promise<W>) => (made.push(await p), made[made.length - 1])
try {
  const real = await db.select({ id: users.id, name: users.name, shiftId: users.shiftId }).from(users).where(and(eq(users.role, 'WORKER'), eq(users.isActive, true), inArray(users.departmentId, [dep.POUCH, dep.LAMINATION])))
  const [pouchA, lamB] = [await keep(add('POUCH', A)), await keep(add('LAMINATION', B))]
  const [ipqc, other, closed, manager] = [await keep(add('IPQC-PRINT', A)), await keep(add('POUCH', F)), await keep(add('POUCH', A, { isActive: false })), await keep(add('POUCH', A, { role: 'MANAGER' }))]
  const wednesday = [await task(lamB, B, at('2027-01-06', '21:30'), 'MISSED'), await task(pouchA, A, at('2027-01-06', '09:30'), 'COMPLETED'), await task(pouchA, A, at('2027-01-06', '10:30'), 'MISSED')]
  const ahead = await task(pouchA, A, at('2027-01-08', '08:30'), 'PENDING')

  check('7 January 2027 is the weekly off', !!(await closureOn(parseDateKey('2027-01-07'))))
  check('nothing on Friday 1 January (done by hand) or before 8 January', (await changeFridayShifts(at('2027-01-01', '21:00'))) === 0 && (await changeFridayShifts(at('2027-01-07', '23:59'))) === 0 && (await shiftOf(pouchA)) === A.id)
  const count = await changeFridayShifts(at('2027-01-08', '00:00'))
  check('Friday 00:00: A becomes B, B becomes A', (await shiftOf(pouchA)) === B.id && (await shiftOf(lamB)) === A.id, count)
  const swapped = await Promise.all(real.map(async (r) => [r.name, r.shiftId, await shiftOf(r)]))
  check("the plant's own QC workers change too", real.length >= 4 && swapped.every(([, o, s]) => s === (o === A.id ? B.id : o === B.id ? A.id : o)), swapped)
  check('IPQC, another shift, a closed account and a manager stay', (await shiftOf(ipqc)) === A.id && (await shiftOf(other)) === F.id && (await shiftOf(closed)) === A.id && (await shiftOf(manager)) === A.id)
  const [moved] = await db.select().from(schedules).where(eq(schedules.id, pouchA.schedule))
  check('the schedule follows with the times of Shift B', moved.shiftId === B.id && moved.startTime === '20:30' && moved.endTime === '08:30' && moved.intervalMinutes === 60, moved)
  const left = await tasks(pouchA)
  check("the old shift's task made for Friday is gone", !left.some((t) => t.id === ahead))
  check("Wednesday's tasks stay as they were", left.length === 2 && left.every((t) => wednesday.includes(t.id)) && (await tasks(lamB))[0]?.status === 'MISSED')
  const dayFirst = await planned(lamB, at('2027-01-08', '08:31'))
  check('now on Shift A: the first task is Friday 08:30, nothing is Missed', dayFirst.length === 1 && dayFirst[0].at === +at('2027-01-08', '08:30') && dayFirst[0].shift === A.id && dayFirst[0].status !== 'MISSED', dayFirst)
  const nightDay = await planned(pouchA, at('2027-01-08', '12:00'))
  const nightFirst = await planned(pouchA, at('2027-01-08', '20:31'))
  check('now on Shift B: the first task is Friday 20:30', nightDay.every((t) => t.at >= +at('2027-01-08', '20:30')) && nightFirst.length === 1 && nightFirst[0].at === +at('2027-01-08', '20:30') && nightFirst[0].shift === B.id, [nightDay, nightFirst])
  check('the app shows the new shift chosen at sign-in', (await shiftChoices(lamB.id, at('2027-01-08', '08:20')))?.currentShiftId === A.id)
  const [log] = await db.select().from(auditLogs).where(and(eq(auditLogs.action, 'AUTO_SHIFT_CHANGE'), eq(auditLogs.entityId, pouchA.id)))
  check('the audit log says the system did it', log?.userName === 'System (Friday shift change)' && (log.newValue as any).shift === B.name, log)

  check('only once per Friday', (await changeFridayShifts(at('2027-01-08', '00:01'))) === 0 && (await shiftOf(pouchA)) === B.id)
  await setShift(pouchA, A)
  const late = await keep(add('POUCH', A))
  check('a shift set by hand, or a worker added, later in the week stays', (await changeFridayShifts(at('2027-01-09', '10:00'))) === 0 && (await shiftOf(pouchA)) === A.id && (await shiftOf(late)) === A.id)
  await changeFridayShifts(at('2027-01-15', '00:00'))
  check('the next Friday everyone changes again', (await shiftOf(pouchA)) === B.id && (await shiftOf(late)) === B.id && (await shiftOf(lamB)) === B.id)

  // A Thursday that was worked: the night shift runs until Friday 08:30.
  await db.delete(plantClosures).where(eq(plantClosures.date, '2027-01-21'))
  await db.insert(plantClosures).values({ date: '2027-01-21', type: 'WORKING', reason: 'test' })
  await setShift(lamB, A)
  const during = await task(pouchA, B, at('2027-01-22', '07:30'), 'PENDING')
  const after = await task(lamB, A, at('2027-01-22', '08:30'), 'PENDING')
  check('a worked Thursday: nobody changes during the night shift', !(await closureOn(parseDateKey('2027-01-21'))) && (await changeFridayShifts(at('2027-01-22', '00:00'))) === 0 && (await changeFridayShifts(at('2027-01-22', '08:29'))) === 0 && (await shiftOf(pouchA)) === B.id)
  await changeFridayShifts(new Date(+at('2027-01-22', '08:30') + 40_000))
  check('they change when it ends, 08:30', (await shiftOf(pouchA)) === A.id && (await shiftOf(lamB)) === B.id)
  check("the night's own task stays, the 08:30 one of the old shift goes", (await tasks(pouchA)).some((t) => t.id === during) && !(await tasks(lamB)).some((t) => t.id === after))
  const first = await planned(pouchA, at('2027-01-22', '08:31'))
  check('the 08:30 task of the new shift is made', first.some((t) => t.at === +at('2027-01-22', '08:30') && t.shift === A.id), first)

  // The server was off the whole Friday; and one worker cannot be moved.
  await db.insert(schedules).values([1, 2].map(() => ({ activityId: acts[1].id, module: 'IPQC' as const, shiftId: A.id, workerId: late.id, departmentId: dep.POUCH, intervalMinutes: 60, startTime: A.startTime, endTime: A.endTime })))
  const lateShift = await shiftOf(late)
  await setShift(pouchA, B)
  await changeFridayShifts(at('2027-01-30', '10:05'))
  check('server off on Friday: changed at the next start', (await shiftOf(pouchA)) === A.id && (await shiftOf(lamB)) === A.id)
  const catchUp = await planned(pouchA, at('2027-01-30', '10:06'))
  check('with nothing Missed for the time it was off', catchUp.every((t) => t.status !== 'MISSED' && t.at >= +at('2027-01-30', '09:30')), catchUp)
  check('a worker who cannot be moved stays whole and holds nobody', (await shiftOf(late)) === lateShift)
} finally {
  await db.delete(plantClosures).where(eq(plantClosures.date, '2027-01-21'))
  await db.update(users).set({ isActive: false }).where(inArray(users.id, made.map((w) => w.id)))
  console.log(`\n${passed} passed, ${failed} failed`)
  await pool.end()
}
process.exit(failed ? 1 : 0)
