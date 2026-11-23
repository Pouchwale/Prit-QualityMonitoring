/**
 * Department-wise exception reasons (npm run test:exception-config). Builds its own small data set,
 * so it needs only an empty, migrated database whose name ends in "_test". It runs the API in this
 * process, with no scheduler, and refuses any other database.
 *
 *   1. Create an empty pouchwale_quality_exception_test and run npm run db:migrate on it.
 *   2. DATABASE_URL=.../pouchwale_quality_exception_test PUSH_DISABLED=1 npm run test:exception-config
 *   3. Drop it.
 */
import type { AddressInfo } from 'node:net'
import { eq } from 'drizzle-orm'
import { createApp } from '../src/app'
import { db, pool } from '../src/db/client'
import { activities, auditLogs, departments, exceptionReasons, qualityChecks, shifts, users } from '../src/db/schema'
import { hashPassword, signTokens } from '../src/lib/auth'
import { exceptionReasonsForWorker } from '../src/services/exceptionConfig'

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
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `  [${JSON.stringify(detail)}]` : ''}`)
}

const [pouch] = await db.insert(departments).values({ name: 'Pouch test', code: 'T-POUCH' }).returning()
const [print] = await db.insert(departments).values({ name: 'Print test', code: 'T-PRINT' }).returning()
// Migrations add the default reasons; this test uses only its own.
await db.update(exceptionReasons).set({ isActive: false })
const reasons = await db
  .insert(exceptionReasons)
  .values(['Machine stopped', 'Job Break', 'White Viscosity', 'Registration', 'Proofing', 'Other'].map((label, sortOrder) => ({ label, sortOrder, photoEvidence: 'OFF' as const, requiresJobDetails: false })))
  .returning()
const idOf = (label: string) => reasons.find((r) => r.label === label)!.id
const allIds = reasons.map((r) => r.id)
const removed = ['Job Break', 'White Viscosity', 'Registration', 'Proofing']
const qcIds = allIds.filter((id) => !removed.map(idOf).includes(id))

const passwordHash = await hashPassword('test-pass')
const addUser = async (employeeId: string, role: 'WORKER' | 'ADMIN' | 'SUPER_ADMIN', departmentId: string | null) => {
  const [row] = await db.insert(users).values({ employeeId, name: employeeId, passwordHash, role, departmentId }).returning()
  return row
}
const qcWorker = await addUser('T-QC', 'WORKER', pouch.id)
const printWorker = await addUser('T-PRINT', 'WORKER', print.id)
const noDepartment = await addUser('T-NONE', 'WORKER', null)
const admin = await addUser('T-ADMIN', 'ADMIN', null)
const superAdmin = await addUser('T-SUPER', 'SUPER_ADMIN', null)

const [shift] = await db.insert(shifts).values({ name: 'Test', code: 'T-S', startTime: '00:00', endTime: '23:59' }).returning()
const [activity] = await db.insert(activities).values({ name: 'QC test', code: 'T-QC-CHECK', module: 'QC', departmentId: pouch.id, requirePhoto: false }).returning()
const [openCheck] = await db
  .insert(qualityChecks)
  .values({
    code: 'QC-TEST-EXCEPTION',
    activityId: activity.id,
    shiftId: shift.id,
    workerId: qcWorker.id,
    departmentId: pouch.id,
    scheduledAt: new Date(Date.now() - 60_000),
    windowEndsAt: new Date(Date.now() + 3_600_000),
    status: 'DUE',
    module: 'QC'
  } as typeof qualityChecks.$inferInsert)
  .returning()

const server = createApp().listen(0)
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`
const call = async (user: typeof users.$inferSelect, method: string, path: string, body?: unknown, app: 'web' | 'mobile' = 'web') => {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${signTokens(user, app).accessToken}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined
  })
  return { status: res.status, json: (await res.json().catch(() => null)) as any }
}
const labels = async (worker: typeof users.$inferSelect) => (await exceptionReasonsForWorker(worker.id)).map((r) => r.label)
const put = (user: typeof users.$inferSelect, rows: unknown[]) => call(user, 'PUT', '/exception-config', { departments: rows })

try {
  check('with no rule, every department gets every exception', (await labels(qcWorker)).length === 6)

  check('an Admin cannot read the configuration', (await call(admin, 'GET', '/exception-config')).status === 403)
  check('a worker cannot read the configuration', (await call(qcWorker, 'GET', '/exception-config', undefined, 'mobile')).status === 403)
  check('an Admin cannot change it', (await put(admin, [{ departmentId: pouch.id, visibleReasonIds: qcIds, limit: null }])).status === 403)

  const saved = await put(superAdmin, [{ departmentId: pouch.id, visibleReasonIds: qcIds, limit: null }])
  check('the Super Admin can save a department', saved.status === 200, saved)
  const qc = await labels(qcWorker)
  check('the four exceptions are gone for that department', removed.every((l) => !qc.includes(l)) && qc.length === 2, qc)
  check('another department keeps every exception', (await labels(printWorker)).length === 6)
  check('a worker with no department keeps every exception', (await labels(noDepartment)).length === 6)

  const form = await call(qcWorker, 'GET', `/worker/checks/${openCheck.id}`, undefined, 'mobile')
  check('the check form offers only the allowed exceptions', form.status === 200 && form.json.exceptionReasons.length === 2 && form.json.exceptionReasonRules.length === 2, form.json?.exceptionReasons)

  const blocked = await call(qcWorker, 'POST', `/worker/checks/${openCheck.id}/exception`, { reason: 'Proofing', jobNo: 'PO-1' }, 'mobile')
  check('the server refuses a removed exception', blocked.status === 400, blocked)
  const [still] = await db.select({ status: qualityChecks.status }).from(qualityChecks).where(eq(qualityChecks.id, openCheck.id))
  check('a refused exception leaves the check open', still.status === 'DUE', still)

  check('a department must keep at least one exception', (await put(superAdmin, [{ departmentId: print.id, visibleReasonIds: [], limit: null }])).status === 400)
  check('the maximum cannot exceed the selection', (await put(superAdmin, [{ departmentId: print.id, visibleReasonIds: qcIds, limit: 3 }])).status === 400)

  const limited = await put(superAdmin, [{ departmentId: print.id, visibleReasonIds: allIds, limit: 3 }])
  check('a maximum can be saved', limited.status === 200, limited)
  const printList = await labels(printWorker)
  check('the maximum shows the first exceptions in order', printList.join() === 'Machine stopped,Job Break,White Viscosity', printList)
  check('saving one department leaves the other as it was', (await labels(qcWorker)).length === 2)

  const [added] = await db.insert(exceptionReasons).values({ label: 'New reason', sortOrder: 9 }).returning()
  check('a new exception reaches a department with no maximum', (await labels(qcWorker)).includes('New reason'))
  await db.update(exceptionReasons).set({ isActive: false }).where(eq(exceptionReasons.id, added.id))

  await db.update(exceptionReasons).set({ isActive: false }).where(eq(exceptionReasons.id, idOf('Machine stopped')))
  await db.update(exceptionReasons).set({ isActive: false }).where(eq(exceptionReasons.id, idOf('Other')))
  check('if every allowed exception is deactivated, workers still have some', (await labels(qcWorker)).length === 4, await labels(qcWorker))

  const logged = await db.select().from(auditLogs).where(eq(auditLogs.action, 'UPDATE_EXCEPTION_CONFIG'))
  check('changes are in the audit log', logged.length === 2, logged.length)
} finally {
  server.close()
  await pool.end()
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
