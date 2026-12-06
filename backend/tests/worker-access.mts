/**
 * Tasks follow the worker's access (npm run test:worker-access, services/workerAccess.ts): access off
 * removes the waiting tasks and makes none, so nothing becomes Missed; access on makes them again from
 * that moment. Everything already recorded, paused schedules and other workers are left alone.
 * Runs the API in this process on an empty, migrated database whose name ends in "_test".
 *
 *   1. Create an empty pouchwale_quality_access_test and run npm run db:migrate on it.
 *   2. DATABASE_URL=.../pouchwale_quality_access_test PUSH_DISABLED=1 npm run test:worker-access
 *   3. Drop it.
 */
import type { AddressInfo } from 'node:net'
import { and, eq } from 'drizzle-orm'
import { createApp } from '../src/app'
import { db, pool } from '../src/db/client'
import { activities, activityParameters, auditLogs, jobs, machineActivities, machines, parameters, plantClosures, qualityChecks, schedules, shifts, users } from '../src/db/schema'
import { hashPassword } from '../src/lib/auth'
import { MINUTE, addDays, dateKey, minutesOfDay } from '../src/lib/time'
import { planChecks, prepareChecks } from '../src/services/checkGenerator'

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

const now = Date.now()
const hhmm = (at: number) => {
  const m = minutesOfDay(new Date(at))
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}
for (const offset of [-1, 0, 1]) {
  await db.insert(plantClosures).values({ date: dateKey(addDays(new Date(now), offset)), type: 'WORKING' }).onConflictDoNothing()
}
const [shift] = await db.insert(shifts).values({ name: 'Access shift', code: 'T-ACC', startTime: hhmm(now - 120 * MINUTE), endTime: hhmm(now + 360 * MINUTE), graceMinutes: 10 }).returning()
const [activity] = await db.insert(activities).values({ name: 'Access check', code: 'T-ACC' }).returning()
const passwordHash = await hashPassword('test-pass')
const mk = async (employeeId: string, role: 'WORKER' | 'ADMIN' | 'SUPER_ADMIN') =>
  (await db.insert(users).values({ employeeId, name: employeeId, passwordHash, role, shiftId: role === 'WORKER' ? shift.id : null }).returning())[0]
await mk('T-SUPER', 'SUPER_ADMIN')
await mk('T-ADMIN', 'ADMIN')
const a = await mk('T-A', 'WORKER')
const b = await mk('T-B', 'WORKER')
const quick = await mk('T-QUICK', 'WORKER')
const jobWorker = await mk('T-JOB', 'WORKER')

const mkSchedule = async (workerId: string | null, isActive = true, machineId: string | null = null, activityId = activity.id) =>
  (
    await db
      .insert(schedules)
      .values({ activityId, machineId, shiftId: shift.id, workerId, intervalMinutes: 30, startTime: shift.startTime, endTime: shift.endTime, isActive, updatedAt: new Date(now - 130 * MINUTE) })
      .returning()
  )[0]
let n = 0
type Status = 'COMPLETED' | 'EXCEPTION' | 'MISSED' | 'PENDING' | 'DUE'
const mkCheck = async (workerId: string, status: Status, minutesAgo: number, scheduleId: string | null = null, window = 10) => {
  const at = new Date(now - minutesAgo * MINUTE)
  const submitted = status === 'COMPLETED' || status === 'EXCEPTION'
  const [row] = await db
    .insert(qualityChecks)
    .values({
      code: `QC-ACC-${++n}`,
      scheduleId,
      activityId: activity.id,
      workerId,
      shiftId: shift.id,
      scheduledAt: at,
      windowEndsAt: new Date(at.getTime() + window * MINUTE),
      submittedAt: submitted ? at : null,
      submittedById: submitted ? workerId : null,
      status,
      module: 'IPQC'
    })
    .returning()
  return row
}
const statusOf = async (id: string) => (await db.select({ s: qualityChecks.status }).from(qualityChecks).where(eq(qualityChecks.id, id)))[0]?.s ?? null
const checksOf = (workerId: string) => db.select().from(qualityChecks).where(eq(qualityChecks.workerId, workerId))
const openOf = async (workerId: string) => (await checksOf(workerId)).filter((c) => ['PENDING', 'DUE'].includes(c.status))
const missedOf = async (workerId: string) => (await checksOf(workerId)).filter((c) => c.status === 'MISSED').length

const sA = await mkSchedule(a.id)
const sPaused = await mkSchedule(a.id, false)
const sB = await mkSchedule(b.id)
const sQuick = await mkSchedule(quick.id)
const done = await mkCheck(a.id, 'COMPLETED', 90, sA.id)
const exception = await mkCheck(a.id, 'EXCEPTION', 110)
const missed = await mkCheck(a.id, 'MISSED', 100)
const due = await mkCheck(a.id, 'DUE', 5, sA.id)
const manual = await mkCheck(a.id, 'PENDING', -60)
const overdue = await mkCheck(a.id, 'DUE', 30)
const bDue = await mkCheck(b.id, 'DUE', 5, sB.id)
await mkCheck(quick.id, 'COMPLETED', 10, sQuick.id)

const server = createApp().listen(0)
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
async function call(token: string, method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}
const login = (employeeId: string, app: 'admin' | 'mobile' = 'admin') => call('', 'POST', '/api/auth/login', { employeeId, password: 'test-pass', app })
const scheduleRow = async (token: string, id: string) => (await call(token, 'GET', '/api/schedules')).body.find((s: { id: string }) => s.id === id)

try {
  const sa = (await login('T-SUPER')).body.accessToken as string
  const admin = (await login('T-ADMIN')).body.accessToken as string

  // Only the Super Admin.
  check('an Admin cannot disable a worker', (await call(admin, 'DELETE', `/api/users/${a.id}`)).status === 403)
  check('refused: the tasks are still there', (await statusOf(due.id)) === 'DUE' && (await statusOf(manual.id)) === 'PENDING')

  // Disable (the button in the list).
  const version = (await call(sa, 'GET', '/api/schedules/version')).body.version
  const off = await call(sa, 'DELETE', `/api/users/${a.id}`)
  check('disable: says how many tasks were removed', off.status === 200 && off.body.removedTasks === 2, off)
  check('disable: due and upcoming tasks are removed', (await statusOf(due.id)) === null && (await statusOf(manual.id)) === null)
  check('disable: a task already over time is Missed, not hidden', (await statusOf(overdue.id)) === 'MISSED', await statusOf(overdue.id))
  check('disable: Completed, Exception and Missed tasks are kept', (await statusOf(done.id)) === 'COMPLETED' && (await statusOf(exception.id)) === 'EXCEPTION' && (await statusOf(missed.id)) === 'MISSED')
  check("disable: another worker's task is kept", (await statusOf(bDue.id)) === 'DUE')
  check('disable: cannot sign in', (await login('T-A', 'mobile')).status >= 400)
  const missedBefore = await missedOf(a.id)
  await prepareChecks()
  check('while off: no new tasks, nothing Missed', (await openOf(a.id)).length === 0 && (await missedOf(a.id)) === missedBefore)
  check('while off: nothing is planned later in the shift either', !(await planChecks(new Date(now + 180 * MINUTE))).some((c) => c.workerId === a.id))
  check('while off: the schedule stays active, shown as disabled', (await scheduleRow(sa, sA.id)).isActive === true && (await scheduleRow(sa, sA.id)).workerDisabled === true)
  check("another worker's schedule is not shown as disabled", (await scheduleRow(sa, sB.id)).workerDisabled === false)
  check('open Check Schedules pages reload', (await call(sa, 'GET', '/api/schedules/version')).body.version !== version)
  const logs = await db.select().from(auditLogs).where(and(eq(auditLogs.entityId, a.id), eq(auditLogs.action, 'REMOVE_DISABLED_USER_TASKS')))
  check('the removed tasks are in the audit log', logs.length === 1 && JSON.stringify(logs[0].oldValue).includes(due.code) && JSON.stringify(logs[0].oldValue).includes(manual.code), logs)
  await mkCheck(a.id, 'PENDING', -30, sA.id)
  await prepareChecks()
  check('a task that slips in while off is removed too', (await openOf(a.id)).length === 0)

  // Saving something else while off leaves it off.
  await call(sa, 'PUT', `/api/users/${a.id}`, { designation: 'Inspector' })
  check('editing another field keeps the access off', (await openOf(a.id)).length === 0 && !(await db.select().from(users).where(eq(users.id, a.id)))[0].isActive)

  // Enable (Edit, Active on).
  const on = await call(sa, 'PUT', `/api/users/${a.id}`, { isActive: true })
  const open = await openOf(a.id)
  check('enable: the task is there at once', on.status === 200 && open.length === 1 && open[0].scheduleId === sA.id, { status: on.status, open })
  check('enable: due from now, with its full 10 minutes', !!open[0] && Math.abs(+open[0].scheduledAt - Date.now()) < 2 * MINUTE && +open[0].windowEndsAt - +open[0].scheduledAt === 10 * MINUTE, open[0])
  check('enable: nothing Missed for the time it was off', (await missedOf(a.id)) === missedBefore, { before: missedBefore, after: await missedOf(a.id) })
  check('enable: the paused schedule stays paused', !(await scheduleRow(sa, sPaused.id)).isActive && !(await checksOf(a.id)).some((c) => c.scheduleId === sPaused.id))
  check('enable: the schedule is no longer shown as disabled', (await scheduleRow(sa, sA.id)).workerDisabled === false)
  check('enable: can sign in again', (await login('T-A', 'mobile')).status === 200)

  // Without access_since, the generator would have made Missed tasks for the time off.
  await db.delete(qualityChecks).where(eq(qualityChecks.id, open[0].id))
  await db.update(users).set({ accessSince: null }).where(eq(users.id, a.id))
  check('(control) without the access time there would be Missed tasks', (await planChecks(new Date())).some((c) => c.scheduleId === sA.id && c.status === 'MISSED'))

  // Off and on again within the interval: the 30 minutes are still counted from the last task.
  await call(sa, 'PUT', `/api/users/${quick.id}`, { isActive: false })
  check('disabled from Edit: no tasks', (await openOf(quick.id)).length === 0)
  await call(sa, 'PUT', `/api/users/${quick.id}`, { isActive: true })
  const q = await openOf(quick.id)
  check('off and on again: the next task keeps its time', q.length === 1 && Math.abs(+q[0].scheduledAt - (now + 20 * MINUTE)) <= MINUTE, q)

  // Mobile app access works the same way.
  const appOff = await call(sa, 'PUT', `/api/users/${quick.id}`, { appAccess: false })
  check('mobile app access off: tasks removed', appOff.body.removedTasks === 1 && (await openOf(quick.id)).length === 0, appOff.body)
  await call(sa, 'PUT', `/api/users/${quick.id}`, { isActive: false })
  await call(sa, 'PUT', `/api/users/${quick.id}`, { appAccess: true })
  check('both off, one back on: still no tasks', (await openOf(quick.id)).length === 0)
  await call(sa, 'PUT', `/api/users/${quick.id}`, { isActive: true })
  check('both back on: the task is back', (await openOf(quick.id)).length === 1)

  // A running job's checks, and the machine schedule that follows the job's worker.
  const [machine] = await db.insert(machines).values({ name: 'Access machine', code: 'T-ACM' }).returning()
  const [jobType] = await db.insert(activities).values({ name: 'Access job check', code: 'T-ACJ', monitoring: 'JOB' }).returning()
  const [parameter] = await db.insert(parameters).values({ name: 'Access reading', code: 'T-ACP', type: 'NUMBER' } as typeof parameters.$inferInsert).returning()
  await db.insert(activityParameters).values({ activityId: jobType.id, parameterId: parameter.id, frequency: 'INTERVAL', intervalMinutes: 30 } as typeof activityParameters.$inferInsert)
  await db.insert(machineActivities).values({ machineId: machine.id, activityId: jobType.id })
  const sMachine = await mkSchedule(null, true, machine.id)
  const started = new Date(now - 10 * MINUTE)
  const [job] = await db.insert(jobs).values({ machineId: machine.id, jobNo: 'T-1', status: 'ACTIVE', startedAt: started, activatedAt: started, assignedWorkerId: jobWorker.id }).returning()
  const [end] = await db
    .insert(qualityChecks)
    .values({ code: 'QC-ACC-END', activityId: jobType.id, machineId: machine.id, workerId: jobWorker.id, jobId: job.id, kind: 'JOB_END', scheduledAt: started, windowEndsAt: addDays(started, 7), status: 'DUE', module: 'IPQC' })
    .returning()
  await prepareChecks()
  const jobOpen = async () => (await openOf(jobWorker.id)).map((c) => (c.id === end.id ? 'END' : c.scheduleId === sMachine.id ? 'MACHINE' : c.kind)).sort()
  check('job worker: has interval, machine and job end checks', (await jobOpen()).join() === 'END,JOB_INTERVAL,MACHINE', await jobOpen())
  await call(sa, 'DELETE', `/api/users/${jobWorker.id}`)
  await prepareChecks()
  check('job worker disabled: only the job end check is left', (await jobOpen()).join() === 'END', await jobOpen())
  await call(sa, 'PUT', `/api/users/${jobWorker.id}`, { isActive: true })
  check('job worker enabled: the checks are back', (await jobOpen()).join() === 'END,JOB_INTERVAL,MACHINE', await jobOpen())

  check("another worker's task was never touched", (await db.select().from(qualityChecks).where(eq(qualityChecks.id, bDue.id))).length === 1)
} catch (err) {
  failed++
  console.error(err)
} finally {
  server.close()
  console.log(`\n${passed} passed, ${failed} failed`)
  // Audit rows keep their user: the throwaway database is dropped whole.
  await pool.end()
  process.exit(failed ? 1 : 0)
}
