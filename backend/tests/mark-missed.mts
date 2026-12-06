/**
 * The Super Admin marks a submitted check as missed and undoes it (npm run test:mark-missed,
 * services/markMissed.ts): only the Super Admin may, a reason is needed, the score follows, what the
 * worker sent is kept, the worker's popup shows until it is closed, and the next task is not moved.
 * Runs the API in this process on an empty, migrated database whose name ends in "_test".
 *
 *   1. Create an empty pouchwale_quality_markmissed_test and run npm run db:migrate on it.
 *   2. DATABASE_URL=.../pouchwale_quality_markmissed_test PUSH_DISABLED=1 npm run test:mark-missed
 *   3. Drop it.
 */
import type { AddressInfo } from 'node:net'
import { and, eq, inArray } from 'drizzle-orm'
import { createApp } from '../src/app'
import { db, pool } from '../src/db/client'
import { activities, auditLogs, checkExceptions, plantClosures, qualityChecks, schedules, shifts, users } from '../src/db/schema'
import { hashPassword } from '../src/lib/auth'
import { MINUTE, addDays, dateKey, minutesOfDay, startOfDay } from '../src/lib/time'
import { planChecks } from '../src/services/checkGenerator'
import { missedTasksReport } from '../src/services/missedTasksReport'
import { performanceOf } from '../src/services/performance'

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
const [shift] = await db.insert(shifts).values({ name: 'Mark shift', code: 'T-MARK', startTime: hhmm(now - 120 * MINUTE), endTime: hhmm(now + 360 * MINUTE), graceMinutes: 10 }).returning()
// A long grace, as Pouch has: a real miss would move the next task to the end of its window.
const [activity] = await db.insert(activities).values({ name: 'Mark check', code: 'T-MARK', scheduleGraceMinutes: 60 }).returning()
const passwordHash = await hashPassword('test-pass')
const mk = async (employeeId: string, role: 'WORKER' | 'ADMIN' | 'SUPER_ADMIN' | 'MANAGER') =>
  (await db.insert(users).values({ employeeId, name: employeeId, passwordHash, role, shiftId: role === 'WORKER' ? shift.id : null }).returning())[0]
const superAdmin = await mk('T-SUPER', 'SUPER_ADMIN')
const admin = await mk('T-ADMIN', 'ADMIN')
const manager = await mk('T-MANAGER', 'MANAGER')
const worker = await mk('T-WORKER', 'WORKER')
const other = await mk('T-OTHER', 'WORKER')
const [schedule] = await db
  .insert(schedules)
  .values({ activityId: activity.id, shiftId: shift.id, workerId: worker.id, intervalMinutes: 15, startTime: shift.startTime, endTime: shift.endTime, updatedAt: new Date(now - 130 * MINUTE) })
  .returning()

let n = 0
const newCheck = async (status: 'COMPLETED' | 'EXCEPTION' | 'MISSED' | 'PENDING', minutesAgo: number, scheduleId: string | null = null) => {
  const at = new Date(now - minutesAgo * MINUTE)
  const submitted = status === 'COMPLETED' || status === 'EXCEPTION'
  const [row] = await db
    .insert(qualityChecks)
    .values({
      code: `QC-MARK-${++n}`,
      scheduleId,
      activityId: activity.id,
      workerId: worker.id,
      shiftId: shift.id,
      scheduledAt: at,
      windowEndsAt: new Date(at.getTime() + (status === 'MISSED' ? 1 : 60) * MINUTE),
      submittedAt: submitted ? at : null,
      submittedById: submitted ? worker.id : null,
      status,
      module: 'IPQC'
    })
    .returning()
  return row
}
const done = await newCheck('COMPLETED', 5, schedule.id)
const exception = await newCheck('EXCEPTION', 50)
await db.insert(checkExceptions).values({ checkId: exception.id, workerId: worker.id, reason: 'Machine stopped', status: 'RESOLVED' })
const realMiss = await newCheck('MISSED', 100)
const open = await newCheck('PENDING', -120)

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
async function login(employeeId: string) {
  const res = await call('', 'POST', '/api/auth/login', { employeeId, password: 'test-pass', app: employeeId === 'T-WORKER' || employeeId === 'T-OTHER' ? 'mobile' : 'admin' })
  if (!res.body?.accessToken) throw new Error(`Login of ${employeeId} failed: ${res.status} ${JSON.stringify(res.body)}`)
  return res.body.accessToken as string
}
const mark = (token: string, id: string, reason?: string) => call(token, 'POST', `/api/quality-checks/${id}/mark-missed`, { reason })
const undo = (token: string, id: string) => call(token, 'POST', `/api/quality-checks/${id}/undo-missed`, {})
const range = { from: startOfDay(addDays(new Date(now), -1)), to: addDays(startOfDay(new Date(now)), 2) }
const score = () => performanceOf(worker.id, range)
const nextTask = async () => {
  const planned = (await planChecks(new Date(now), {})).filter((c) => c.scheduleId === schedule.id)
  return planned[0] ? +(planned[0].scheduledAt as Date) : null
}

try {
  const sa = await login('T-SUPER')
  const wk = await login('T-WORKER')
  const ot = await login('T-OTHER')

  for (const id of ['T-ADMIN', 'T-MANAGER']) {
    const t = await login(id)
    const r = await mark(t, done.id, 'Wrong photo')
    check(`${id} cannot mark a check as missed`, r.status === 403, r)
    const u = await undo(t, done.id)
    check(`${id} cannot undo one`, u.status === 403, u)
  }
  const byWorker = await mark(wk, done.id, 'Wrong photo')
  check('a worker cannot mark one', byWorker.status === 403 || byWorker.status === 401, byWorker)

  check('a reason is required', (await mark(sa, done.id, '   ')).status === 400 && (await mark(sa, done.id)).status === 400)
  check('an open check cannot be marked', (await mark(sa, open.id, 'Wrong photo')).status === 409)
  check('a really missed check cannot be marked', (await mark(sa, realMiss.id, 'Wrong photo')).status === 409)
  check('a really missed check cannot be undone', (await undo(sa, realMiss.id)).status === 409)

  const before = await score()
  const nextBefore = await nextTask()
  const marked = await mark(sa, done.id, 'Wrong photo')
  check('the Super Admin marks a completed check as missed', marked.status === 200 && marked.body.status === 'MISSED' && marked.body.result === 'MISSED', marked)
  check('who, why and its earlier status are kept', marked.body.markedMissed?.reason === 'Wrong photo' && marked.body.markedMissed?.byName === 'T-SUPER' && marked.body.markedMissed?.fromStatus === 'COMPLETED', marked.body?.markedMissed)
  check('the submission time is kept', marked.body.submittedAt === done.submittedAt!.toISOString())
  const after = await score()
  check('the score: one less completed, one more missed, same total', after.completed === before.completed - 1 && after.missed === before.missed + 1 && after.assigned === before.assigned && after.score < before.score, { before, after })
  const report = await missedTasksReport(range.from, range.to)
  check('it is in the Missed Tasks report as missed', report.some((m) => m.entries.some((e) => e.code === done.code && e.kind === 'MISSED')))
  const nextAfter = await nextTask()
  check('the next task stays where it was', nextBefore !== null && nextAfter === nextBefore, { nextBefore, nextAfter })
  check('marking it twice is refused', (await mark(sa, done.id, 'Again')).status === 409)

  const ex = await mark(sa, exception.id, 'Wrong exception photo')
  check('an exception can be marked too', ex.status === 200 && ex.body.status === 'MISSED' && ex.body.exception?.reason === 'Machine stopped', ex.body)

  // The worker's app: popup, Today list and history.
  let notices = await call(wk, 'GET', '/api/worker/missed-notices')
  check('the worker gets both popups with their reasons', notices.status === 200 && notices.body.length === 2 && notices.body[0].reason === 'Wrong photo' && notices.body[0].activityName === 'Mark check', notices)
  check('another worker gets none', (await call(ot, 'GET', '/api/worker/missed-notices')).body.length === 0)
  const notice = notices.body[0]
  await call(ot, 'POST', `/api/worker/missed-notices/${notice.id}/seen`, { markedAt: notice.markedAt })
  check("another worker cannot close this worker's popup", (await call(wk, 'GET', '/api/worker/missed-notices')).body.length === 2)
  const seen = await call(wk, 'POST', `/api/worker/missed-notices/${notice.id}/seen`, { markedAt: notice.markedAt })
  notices = await call(wk, 'GET', '/api/worker/missed-notices')
  check('a closed popup does not come again', seen.status === 204 && notices.body.length === 1 && notices.body[0].id === exception.id, notices.body)
  const history = await call(wk, 'GET', '/api/worker/checks/history')
  const inHistory = history.body.items?.find((i: { id: string }) => i.id === done.id)
  check('it stays in the history, as Missed with the reason', inHistory?.status === 'MISSED' && inHistory?.missedReason === 'Wrong photo', history.body)
  check('a really missed check is still not in the history', !history.body.items?.some((i: { id: string }) => i.id === realMiss.id))
  const onlyExceptions = await call(wk, 'GET', '/api/worker/checks/history?kind=EXCEPTION')
  check('the history filter keeps it under what it was', onlyExceptions.body.items?.length === 1 && onlyExceptions.body.items[0].id === exception.id, onlyExceptions.body)
  const form = await call(wk, 'GET', `/api/worker/checks/${done.id}`)
  check('it cannot be submitted again, and says why', form.body.check?.canSubmit === false && String(form.body.check?.message).includes('Wrong photo'), form.body?.check)

  // Undo.
  const undone = await undo(sa, done.id)
  check('undo: completed again', undone.status === 200 && undone.body.status === 'COMPLETED' && undone.body.markedMissed === null, undone.body)
  const undoneEx = await undo(sa, exception.id)
  check('undo: an exception again', undoneEx.body.status === 'EXCEPTION')
  const restored = await score()
  check('undo: the score is back', JSON.stringify(restored) === JSON.stringify(before), { before, restored })
  check('undo: the popup not yet closed is gone', (await call(wk, 'GET', '/api/worker/missed-notices')).body.length === 0)
  check('undo twice is refused', (await undo(sa, done.id)).status === 409)
  await mark(sa, done.id, 'Second time')
  const again = await call(wk, 'GET', '/api/worker/missed-notices')
  check('marked again: the popup shows again', again.body.length === 1 && again.body[0].reason === 'Second time', again.body)
  await call(wk, 'POST', `/api/worker/missed-notices/${done.id}/seen`, { markedAt: notice.markedAt })
  check('closing the old popup does not hide the new one', (await call(wk, 'GET', '/api/worker/missed-notices')).body.length === 1)

  const logs = await db.select({ action: auditLogs.action }).from(auditLogs).where(and(eq(auditLogs.entityId, done.code), inArray(auditLogs.action, ['MARK_CHECK_MISSED', 'UNDO_CHECK_MISSED'])))
  check('each marking and undo is in the audit log', logs.length === 3, logs)
} catch (err) {
  failed++
  console.error(err)
} finally {
  server.close()
  console.log(`\n${passed} passed, ${failed} failed`)
  // Audit rows keep their user: the throwaway database is dropped whole.
  void [superAdmin, admin, manager, other]
  await pool.end()
  process.exit(failed ? 1 : 0)
}
