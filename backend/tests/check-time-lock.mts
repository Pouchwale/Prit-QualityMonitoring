/**
 * The time lock on checks (npm run test:check-time-lock): after a submission the next check stays
 * locked for the whole interval, on every route, and opens with its notification at its time.
 * Builds its own small data set, so it needs only an empty, migrated database whose name ends in
 * "_test". It runs the API in this process, with no scheduler, and refuses any other database.
 *
 *   1. Create an empty pouchwale_quality_timelock_test and run npm run db:migrate on it.
 *   2. DATABASE_URL=.../pouchwale_quality_timelock_test PUSH_DISABLED=1 npm run test:check-time-lock
 *   3. Drop it.
 */
import type { AddressInfo } from 'node:net'
import { and, eq, inArray } from 'drizzle-orm'
import { createApp } from '../src/app'
import { db, pool } from '../src/db/client'
import {
  activities,
  activityParameters,
  departments,
  exceptionReasons,
  jobs,
  machineActivities,
  machines,
  parameters,
  plantClosures,
  qualityChecks,
  schedules,
  shifts,
  users
} from '../src/db/schema'
import { hashPassword } from '../src/lib/auth'
import { MINUTE, addDays, dateKey, formatLocalTime, minutesOfDay } from '../src/lib/time'
import { prepareChecks, refreshStatuses } from '../src/services/checkGenerator'
import { nextDueAfter } from '../src/services/checkLock'
import { generateJobIntervalChecks } from '../src/services/jobMonitoring'
import { notifyDueChecks } from '../src/services/notifications'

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

const HOUR = 60 * MINUTE
const now = Date.now()
const hhmm = (at: number) => {
  const m = minutesOfDay(new Date(at))
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}

// Today and tomorrow are working days, whatever day the test runs on.
for (const offset of [-1, 0, 1]) {
  await db.insert(plantClosures).values({ date: dateKey(addDays(new Date(now), offset)), type: 'WORKING' }).onConflictDoNothing()
}
const [shift] = await db
  .insert(shifts)
  .values({ name: 'Lock shift', code: 'T-LOCK', startTime: hhmm(now - 2 * HOUR), endTime: hhmm(now + 6 * HOUR), graceMinutes: 10 })
  .returning()
const [department] = await db.insert(departments).values({ name: 'Lock department', code: 'T-LOCK' }).returning()
await db.insert(exceptionReasons).values({ label: 'Test reason', photoEvidence: 'OFF', videoEvidence: 'OFF', requiresJobDetails: false })
const [worker] = await db
  .insert(users)
  .values({ employeeId: 'T-LOCK-WORKER', name: 'Lock Worker', passwordHash: await hashPassword('test-pass'), role: 'WORKER', shiftId: shift.id, departmentId: department.id })
  .returning()
const [machine] = await db.insert(machines).values({ name: 'Lock machine', code: 'T-LOCK-M', departmentId: department.id }).returning()
const addType = async (code: string, monitoring: 'SHIFT' | 'JOB' = 'SHIFT') => {
  const [row] = await db
    .insert(activities)
    .values({ name: `Type ${code}`, code: `T-${code}`, departmentId: department.id, monitoring, requirePhoto: false, requireVideo: false, requireJobNo: false, allowManual: true, graceMinutes: 10 })
    .returning()
  await db.insert(machineActivities).values({ machineId: machine.id, activityId: row.id })
  return row
}
const scheduled = await addType('SCHEDULED')
const free = await addType('FREE')
const [schedule] = await db
  .insert(schedules)
  .values({ activityId: scheduled.id, shiftId: shift.id, workerId: worker.id, intervalMinutes: 15, startTime: shift.startTime, endTime: shift.endTime })
  .returning()
const [firstCheck] = await db
  .insert(qualityChecks)
  .values({
    code: 'QC-LOCK-FIRST',
    scheduleId: schedule.id,
    activityId: scheduled.id,
    shiftId: shift.id,
    workerId: worker.id,
    departmentId: department.id,
    scheduledAt: new Date(now - MINUTE),
    windowEndsAt: new Date(now + 9 * MINUTE),
    status: 'DUE',
    notifiedAt: new Date(now - MINUTE),
    module: 'IPQC'
  } as typeof qualityChecks.$inferInsert)
  .returning()

const server = createApp().listen(0)
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`
const signIn = await (
  await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeId: worker.employeeId, password: 'test-pass', app: 'mobile' })
  })
).json()
const authorization = `Bearer ${signIn.accessToken}`
const call = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${base}/worker${path}`, {
    method,
    headers: { Authorization: authorization, ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}) },
    body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined
  })
  return { status: res.status, json: (await res.json().catch(() => null)) as any }
}
const form = (fields: Record<string, string> = {}) => {
  const data = new FormData()
  for (const [key, value] of Object.entries({ deviceInfo: 'time-lock test', machineId: machine.id, ...fields })) data.append(key, value)
  return data
}
const row = async (id: string) => (await db.select().from(qualityChecks).where(eq(qualityChecks.id, id)))[0]
const openOf = (scheduleId: string) =>
  db.select().from(qualityChecks).where(and(eq(qualityChecks.scheduleId, scheduleId), inArray(qualityChecks.status, ['PENDING', 'DUE', 'IN_PROGRESS'])))
/** The check's time has come: as if the interval had passed. */
const reachTime = (id: string) =>
  db.update(qualityChecks).set({ scheduledAt: new Date(Date.now() - 1000), windowEndsAt: new Date(Date.now() + 10 * MINUTE) }).where(eq(qualityChecks.id, id))

try {
  const at = new Date('2026-11-22T04:30:40.000Z') // 10:00:40 AM in the plant
  check('a video at 10:00:40 on a 15-minute schedule is next due at exactly 10:15', nextDueAfter(at, 15 * MINUTE).toISOString() === '2026-11-22T04:45:00.000Z', nextDueAfter(at, 15 * MINUTE))

  // ---- 1. Upload now: the next check is due one interval later
  const open = await call('GET', `/checks/${firstCheck.id}`)
  check('the check due now can be submitted', open.status === 200 && open.json?.check?.canSubmit === true, open.json?.check)
  const sent = await call('POST', `/checks/${firstCheck.id}/submit`, form())
  check('the upload is accepted', sent.status === 200 && sent.json?.status === 'COMPLETED', sent)
  const expected = nextDueAfter(new Date(sent.json.submittedAt), 15 * MINUTE)
  check('the next check is due 15 minutes after the upload', new Date(sent.json.nextDueAt).getTime() === expected.getTime(), [sent.json.nextDueAt, expected])
  const [next] = await openOf(schedule.id)
  check('the next check exists, waiting for its time', next?.status === 'PENDING' && next.scheduledAt.getTime() === expected.getTime() && !next.notifiedAt, next)

  // ---- 2. Before its time it is locked on every route
  const before = await call('GET', `/checks/${next.id}`)
  check('before its time it cannot be submitted', before.json?.check?.canSubmit === false, before.json?.check)
  check('the worker is told when it opens', before.json?.check?.message?.includes(`locked until ${formatLocalTime(expected)}`), before.json?.check?.message)
  const early = await call('POST', `/checks/${next.id}/submit`, form())
  check('an early upload is refused', early.status === 409 && /locked until/.test(early.json?.error ?? ''), early)
  const earlyException = await call('POST', `/checks/${next.id}/exception`, form({ reason: 'Test reason', remark: 'early' }))
  check('an early exception is refused', earlyException.status === 409 && /locked until/.test(earlyException.json?.error ?? ''), earlyException)
  const manual = await call('POST', `/machines/${machine.id}/checks`, { activityId: scheduled.id })
  check('starting it by hand from the machine is refused', manual.status === 409 && manual.json?.code === 'CHECK_LOCKED', manual)
  const unchanged = await row(next.id)
  check('the refused attempts change nothing', unchanged.status === 'PENDING' && unchanged.scheduledAt.getTime() === expected.getTime() && !unchanged.submittedAt, unchanged)
  check('no second check was opened', (await openOf(schedule.id)).length === 1)
  const today = await call('GET', '/checks/today')
  const listed = (today.json as any[])?.find((c) => c.id === next.id)
  check('the app list shows it as locked', listed?.canSubmit === false && listed?.status === 'PENDING', listed)

  await refreshStatuses()
  await notifyDueChecks()
  const quiet = await row(next.id)
  check('no notification before its time', quiet.status === 'PENDING' && !quiet.notifiedAt, quiet)

  // ---- 3. At its time it opens and the notification goes out, once
  await reachTime(next.id)
  const opened = await call('GET', `/checks/${next.id}`)
  check('at its time it can be submitted', opened.json?.check?.canSubmit === true && opened.json?.check?.status === 'DUE', opened.json?.check)
  await refreshStatuses()
  const alert = await notifyDueChecks()
  const notified = await row(next.id)
  check('at its time it is due and notified', notified.status === 'DUE' && !!notified.notifiedAt && alert.checks === 1, [notified.status, alert])
  const again = await notifyDueChecks()
  check('the notification is sent only once', again.checks === 0, again)
  const onTime = await call('POST', `/checks/${next.id}/submit`, form())
  check('the upload at its time is accepted', onTime.status === 200 && onTime.json?.status === 'COMPLETED', onTime)
  const [third] = await openOf(schedule.id)
  check('the following check is locked for the next interval', third?.status === 'PENDING' && third.scheduledAt.getTime() > Date.now() + 14 * MINUTE, third)

  // ---- 4. A machine schedule shows its lock on the machine screen
  const [machineSchedule] = await db
    .insert(schedules)
    .values({ machineId: machine.id, activityId: free.id, shiftId: shift.id, workerId: worker.id, intervalMinutes: 30, startTime: shift.startTime, endTime: shift.endTime })
    .returning()
  const opensAt = new Date(Date.now() + 20 * MINUTE)
  const [machineCheck] = await db
    .insert(qualityChecks)
    .values({
      code: 'QC-LOCK-MACHINE',
      scheduleId: machineSchedule.id,
      machineId: machine.id,
      activityId: free.id,
      shiftId: shift.id,
      workerId: worker.id,
      departmentId: department.id,
      scheduledAt: opensAt,
      windowEndsAt: new Date(opensAt.getTime() + 10 * MINUTE),
      status: 'PENDING',
      module: 'IPQC'
    } as typeof qualityChecks.$inferInsert)
    .returning()
  const screen = await call('GET', '/machines')
  const card = (screen.json as any[])?.find((m) => m.id === machine.id)?.checkTypes.find((t: any) => t.activityId === free.id)
  check('the machine screen shows it locked and cannot start it', card?.canStart === false && /locked until/.test(card?.startMessage ?? ''), card)
  const moved = await call('POST', `/machines/${machine.id}/checks`, { activityId: free.id })
  const stays = await row(machineCheck.id)
  check('a planned check is no longer brought forward', moved.status === 409 && stays.scheduledAt.getTime() === opensAt.getTime() && stays.status === 'PENDING', moved)
  await reachTime(machineCheck.id)
  await refreshStatuses()
  const reused = await call('POST', `/machines/${machine.id}/checks`, { activityId: free.id })
  check('once due, starting it opens that same check', reused.status === 200 && reused.json?.id === machineCheck.id, reused)
  await db.update(schedules).set({ isActive: false }).where(eq(schedules.id, machineSchedule.id))
  await db.delete(qualityChecks).where(eq(qualityChecks.id, machineCheck.id))

  // ---- 5. A check type with no schedule can still be started
  const unscheduled = await call('POST', `/machines/${machine.id}/checks`, { activityId: free.id })
  check('a check type with no schedule can still be started by hand', unscheduled.status === 201, unscheduled)
  await db.delete(qualityChecks).where(eq(qualityChecks.id, unscheduled.json.id))

  // ---- 6. A job's interval checks
  const jobType = await addType('JOB', 'JOB')
  const [parameter] = await db.insert(parameters).values({ name: 'Lock parameter', code: 'T-LOCK-P', type: 'NUMBER' }).returning()
  await db.insert(activityParameters).values({ activityId: jobType.id, parameterId: parameter.id, frequency: 'INTERVAL', intervalMinutes: 15 })
  const activatedAt = new Date()
  const [job] = await db
    .insert(jobs)
    .values({ machineId: machine.id, jobNo: 'T-LOCK-JOB', status: 'ACTIVE', departmentId: department.id, assignedWorkerId: worker.id, startedById: worker.id, startedAt: activatedAt, activatedAt })
    .returning()
  await generateJobIntervalChecks(new Date())
  const jobOpen = () =>
    db.select().from(qualityChecks).where(and(eq(qualityChecks.jobId, job.id), eq(qualityChecks.kind, 'JOB_INTERVAL'), inArray(qualityChecks.status, ['PENDING', 'DUE', 'IN_PROGRESS'])))
  const [planned] = await jobOpen()
  check('a job interval check waits for its time', planned?.status === 'PENDING' && planned.scheduledAt.getTime() === nextDueAfter(activatedAt, 15 * MINUTE).getTime(), planned)
  const jobEarly = await call('POST', `/machines/${machine.id}/checks`, { activityId: jobType.id })
  const jobKept = await jobOpen()
  check('a job interval check cannot be started early', jobEarly.status === 409 && jobEarly.json?.code === 'CHECK_LOCKED', jobEarly)
  check('the planned job check stays as it was', jobKept.length === 1 && jobKept[0].id === planned.id && jobKept[0].scheduledAt.getTime() === planned.scheduledAt.getTime(), jobKept)
  const jobSubmit = await call('POST', `/checks/${planned.id}/submit`, form({ values: JSON.stringify([{ parameterId: parameter.id, value: 5 }]) }))
  check('a job interval check cannot be submitted early', jobSubmit.status === 409, jobSubmit)
  await reachTime(planned.id)
  await refreshStatuses()
  const jobDue = await call('POST', `/machines/${machine.id}/checks`, { activityId: jobType.id })
  check('at its time the job check opens', jobDue.status === 200 && jobDue.json?.id === planned.id, jobDue)

  await db.delete(qualityChecks).where(eq(qualityChecks.id, planned.id))
  const noneYet = await call('POST', `/machines/${machine.id}/checks`, { activityId: jobType.id })
  check('with no planned check, the interval still locks it', noneYet.status === 409 && noneYet.json?.code === 'CHECK_LOCKED', noneYet)
  await db.update(jobs).set({ activatedAt: new Date(Date.now() - 20 * MINUTE) }).where(eq(jobs.id, job.id))
  const overdue = await call('POST', `/machines/${machine.id}/checks`, { activityId: jobType.id })
  check('once the interval has passed it can be started', overdue.status === 201 && overdue.json?.status === 'DUE', overdue)

  await prepareChecks([new Date()])
  check('the regular scheduler pass keeps the lock', (await row(third.id)).status === 'PENDING')
} finally {
  server.close()
  await pool.end()
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
