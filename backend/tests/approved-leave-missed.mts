/**
 * Nothing approved counts as Missed (npm run test:approved-leave-missed): leave, half a day, Early Exit
 * and Time Off approved late excuse the tasks already Missed in them, a task still open when the worker
 * leaves is excused when its time is over, and everything outside the approved time stays Missed.
 *
 * Needs a copy of the live database whose name ends in "_test", migrated; the API runs in this process.
 *   DATABASE_URL=.../<copy>_test PUSH_DISABLED=1 UPLOAD_DIR=<empty temp folder> npm run test:approved-leave-missed
 * Run between 06:00 and 21:00 plant time.
 */
import type { AddressInfo } from 'node:net'
import { and, desc, eq, inArray, isNotNull } from 'drizzle-orm'
import { createApp } from '../src/app'
import { db, pool } from '../src/db/client'
import { activities, auditLogs, leaveRequests, leaveTypes, machineBreakdowns, machines, qualityChecks, settings, shifts, users } from '../src/db/schema'
import { hashPassword, signTokens } from '../src/lib/auth'
import { MINUTE, addDays, atTime, dateKey, minutesOfDay, startOfDay } from '../src/lib/time'
import { refreshStatuses } from '../src/services/checkGenerator'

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

const now = new Date()
const at = (minutes: number) => new Date(Math.floor(now.getTime() / MINUTE) * MINUTE + minutes * MINUTE)
const hhmm = (d: Date) => `${String(Math.floor(minutesOfDay(d) / 60)).padStart(2, '0')}:${String(minutesOfDay(d) % 60).padStart(2, '0')}`
const today = dateKey(now)
const yesterday = dateKey(addDays(now, -1))
// Half of the shift is over at -60.
const [start, middle, end] = [at(-240), at(-60), at(120)]
if (dateKey(start) !== today || dateKey(end) !== today) {
  console.error('Run this between 06:00 and 21:00 plant time.')
  process.exit(2)
}
const stamp = Date.now() % 1_000_000
await db.delete(settings).where(eq(settings.key, 'wifiAlertRule'))
const [activity] = await db.select().from(activities).where(eq(activities.code, 'POUCH-REGISTRATION-IPQC'))
const [like] = await db.select().from(users).where(and(eq(users.workerQualityRole, 'IPQC'), eq(users.role, 'WORKER'), isNotNull(users.departmentId)))
const [manager] = await db.select().from(users).where(and(eq(users.role, 'MANAGER'), eq(users.employeeId, 'GP3-205')))
const [admin] = await db.select().from(users).where(eq(users.role, 'SUPER_ADMIN'))
const [machine] = await db.select().from(machines).limit(1)
const types = Object.fromEntries((await db.select().from(leaveTypes).where(inArray(leaveTypes.code, ['CUSTOM', 'LE', 'EE', 'TO', 'OD']))).map((t) => [t.code, t.id]))
const passwordHash = await hashPassword('test-pass')
const newShift = async (n: string, from: string, to: string) => (await db.insert(shifts).values({ name: `ALM ${n}`, code: `ALM-${n}-${stamp}`, startTime: from, endTime: to, graceMinutes: 10 }).returning())[0]
const day = await newShift('day', hhmm(start), hhmm(end))
const night = await newShift('night', '22:00', '06:00')
let n = 0
const worker = async (shiftId = day.id) =>
  (await db.insert(users).values({ employeeId: `AL${++n}${stamp}`, name: `Approved Test ${n}`, passwordHash, role: 'WORKER', workerQualityRole: 'IPQC', shiftId, departmentId: like.departmentId }).returning())[0].id
/** A task of the worker; over and never done unless a status is given. */
const task = async (workerId: string, scheduledAt: Date, o: { status?: 'MISSED' | 'DUE' | 'COMPLETED'; window?: number; shiftId?: string; machineId?: string } = {}) =>
  (
    await db
      .insert(qualityChecks)
      .values({
        code: `QC-ALM-${stamp}-${++n}`, activityId: activity.id, module: 'IPQC', workerId, shiftId: o.shiftId ?? day.id, machineId: o.machineId ?? null, scheduledAt,
        windowEndsAt: new Date(scheduledAt.getTime() + (o.window ?? 10) * MINUTE), status: o.status ?? 'MISSED',
        submittedAt: o.status === 'COMPLETED' ? scheduledAt : null, submittedById: o.status === 'COMPLETED' ? workerId : null
      })
      .returning()
  )[0].id
const of = async (id: string) => (await db.select().from(qualityChecks).where(eq(qualityChecks.id, id)))[0]
const is = async (id: string) => (await of(id))?.status
const request = async (workerId: string, code: string, o: Partial<typeof leaveRequests.$inferInsert> = {}) =>
  (await db.insert(leaveRequests).values({ workerId, leaveTypeId: types[code], dayPart: 'FULL', startDate: today, endDate: today, days: 0, reason: 'Test', ...o }).returning())[0].id

const server = createApp().listen(0)
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`
const post = async (path: string, body: unknown = {}, by = manager) => {
  const res = await fetch(base + path, { method: 'POST', headers: { Authorization: `Bearer ${signTokens(by, 'web').accessToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  return { status: res.status, json: (await res.json().catch(() => null)) as any }
}
const approve = async (id: string) => {
  const r = await post(`/leave/requests/${id}/decision`, { approve: true, comment: 'Yes' })
  if (r.status !== 200) check('the approval works', false, r)
  return r.json
}

try {
  // ---------------------------------------------------------------- a whole day, approved after the shift began
  const a = await worker()
  const b = await worker()
  const [early, done, before, others] = [await task(a, at(-200)), await task(a, at(-150), { status: 'COMPLETED' }), await task(a, addDays(at(-200), -1)), await task(b, at(-200))]
  const full = await request(a, 'CUSTOM', { days: 1 })
  check('waiting: still Missed', (await is(early)) === 'MISSED')
  await approve(full)
  check('whole-day leave: the Missed task is excused, with the leave as the reason', (await is(early)) === 'EXCUSED' && (await of(early)).leaveRequestId === full, await of(early))
  check('whole-day leave: a completed task stays', (await is(done)) === 'COMPLETED')
  check('whole-day leave: yesterday stays Missed', (await is(before)) === 'MISSED')
  check('whole-day leave: another worker stays Missed', (await is(others)) === 'MISSED')
  const [log] = await db.select().from(auditLogs).where(and(eq(auditLogs.entityId, full), eq(auditLogs.action, 'APPROVE_LEAVE'))).orderBy(desc(auditLogs.createdAt))
  check('the audit log lists the excused task', (log?.newValue as any)?.excusedTasks?.length === 1, log?.newValue)
  const undone = await post(`/leave/requests/${full}/cancel`, {}, admin)
  check('staff can cancel it', undone.status === 200, undone)
  check('leave cancelled: the task counts as Missed again', (await is(early)) === 'MISSED' && !(await of(early)).leaveRequestId, await of(early))

  // ---------------------------------------------------------------- half a day
  const c = await worker()
  const [first, across, second] = [await task(c, at(-200)), await task(c, new Date(middle.getTime() - 5 * MINUTE)), await task(c, at(-40))]
  await approve(await request(c, 'CUSTOM', { dayPart: 'SECOND_HALF', days: 0.5 }))
  check('second half on leave: its Missed task is excused', (await is(second)) === 'EXCUSED')
  check('second half on leave: the task open at the middle is excused', (await is(across)) === 'EXCUSED')
  check('second half on leave: the first half stays Missed', (await is(first)) === 'MISSED')
  const d = await worker()
  const [first2, second2] = [await task(d, at(-200)), await task(d, at(-40))]
  await approve(await request(d, 'CUSTOM', { dayPart: 'FIRST_HALF', days: 0.5 }))
  check('first half on leave: only the first half is excused', (await is(first2)) === 'EXCUSED' && (await is(second2)) === 'MISSED', [await is(first2), await is(second2)])

  // ---------------------------------------------------------------- a night shift belongs to the day it started
  const e = await worker(night.id)
  const today0 = startOfDay(now)
  const [thatNight, nightBefore] = [await task(e, atTime(today0, '02:00'), { shiftId: night.id }), await task(e, atTime(addDays(today0, -1), '02:00'), { shiftId: night.id })]
  await approve(await request(e, 'CUSTOM', { startDate: yesterday, endDate: yesterday, days: 1 }))
  check('night shift: 2 AM of the leave night is excused', (await is(thatNight)) === 'EXCUSED')
  check('night shift: 2 AM of the night before stays Missed', (await is(nightBefore)) === 'MISSED')

  // ---------------------------------------------------------------- Early Exit and Time Off: the task open when they leave
  for (const code of ['EE', 'TO']) {
    const name = code === 'EE' ? 'Early Exit' : 'Time Off'
    const w = await worker()
    const [over, open, away, back] = [await task(w, at(-80)), await task(w, at(-65)), await task(w, at(-50)), await task(w, at(-25))]
    const r = await approve(await request(w, code, { affectsFrom: at(-60), affectsTo: code === 'EE' ? end : at(-30), requestedTime: hhmm(at(-60)) }))
    check(`${name}: the task open when they left is excused`, (await is(open)) === 'EXCUSED', await of(open))
    check(`${name}: a task over before they left stays Missed`, (await is(over)) === 'MISSED')
    check(`${name}: a task while away is excused`, (await is(away)) === 'EXCUSED')
    check(`${name}: after it`, (await is(back)) === (code === 'EE' ? 'EXCUSED' : 'MISSED'))
    check(`${name}: the request counts them`, r.tasksRemoved === (code === 'EE' ? 3 : 2), r.tasksRemoved)

    // Approved before they left; the open task's time runs out while they are away.
    const w2 = await worker()
    await db.update(leaveRequests).set({ status: 'APPROVED' }).where(eq(leaveRequests.id, await request(w2, code, { affectsFrom: at(-5), affectsTo: end, requestedTime: hhmm(at(-5)) })))
    const [running, ended, present] = [await task(w2, at(-8), { status: 'DUE', window: 30 }), await task(w2, at(-12), { status: 'DUE' }), await task(b, at(-12 - n), { status: 'DUE' })]
    await refreshStatuses()
    check(`${name} approved before: the open task's time ran out, excused and not Missed`, (await is(ended)) === 'EXCUSED', await of(ended))
    check(`${name} approved before: a task whose time still runs can be done`, (await is(running)) === 'DUE')
    check(`${name}: a worker who is there still gets Missed`, (await is(present)) === 'MISSED')
  }

  // ---------------------------------------------------------------- a QC machine breakdown
  const q = await worker()
  const [openThen, overThen] = [await task(q, at(-65), { machineId: machine.id }), await task(q, at(-80), { machineId: machine.id })]
  const [bd] = await db.insert(machineBreakdowns).values({ code: `BD-ALM-${stamp}`, workerId: q, machineId: machine.id, reason: 'Motor', startedAt: at(-60), endsAt: end, shiftName: day.name }).returning()
  const decided = await post(`/breakdowns/${bd.id}/decision`, { approve: true, comment: 'Motor stopped' })
  check('breakdown: the task open when the machine stopped is excused', decided.status === 200 && (await is(openThen)) === 'EXCUSED', [decided, await is(openThen)])
  check('breakdown: a task over before it stays Missed', (await is(overThen)) === 'MISSED')
} catch (err) {
  failed++
  console.error(err)
} finally {
  console.log(`\n${passed} passed, ${failed} failed`)
  server.close()
  await pool.end()
  process.exit(failed ? 1 : 0)
}
