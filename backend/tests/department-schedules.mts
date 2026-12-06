/**
 * A worker moved to another department gets that department's Check Schedules
 * (PUT /api/users/:id, services/workerDepartmentSchedules.ts).
 * Runs the API in this process on an empty, migrated database whose name ends in "_test".
 *
 *   DATABASE_URL=.../pouchwale_quality_dept_test PUSH_DISABLED=1 npm run test:department-schedules
 */
import type { AddressInfo } from 'node:net'
import { eq } from 'drizzle-orm'
import { createApp } from '../src/app'
import { db, pool } from '../src/db/client'
import { activities, departments, machines, qualityChecks, schedules, shifts, users } from '../src/db/schema'
import { hashPassword, signTokens } from '../src/lib/auth'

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

const dept = async (name: string, code: string) => (await db.insert(departments).values({ name, code }).returning())[0]
const ipqc = await dept('T IPQC (Print)', 't-ipqc-print')
const pouch = await dept('T Pouch', 't-pouch')
const label = await dept('T Label', 't-label')
const shift = async (name: string, startTime: string, endTime: string) => (await db.insert(shifts).values({ name: `T ${name}`, code: `T-${name}`, startTime, endTime }).returning())[0]
const shiftA = await shift('Shift A', '08:30', '20:30')
const shiftC = await shift('Shift C', '06:00', '14:00')
const act = async (name: string, departmentId: string, module: 'IPQC' | 'QC') => (await db.insert(activities).values({ name: `T ${name}`, code: `T-${name}`, departmentId, module }).returning())[0]
const printing = await act('Printing', ipqc.id, 'IPQC')
const white = await act('white viscosity', ipqc.id, 'IPQC')
const pouchCheck = await act('Pouch', pouch.id, 'QC')
const m = async (code: string) => (await db.insert(machines).values({ name: code, code }).returning())[0]
const [m1, m2, m3] = [await m('T-PM-1'), await m('T-PM-2'), await m('T-PM-3')]

const passwordHash = await hashPassword('test-pass')
const mk = async (employeeId: string, extra: Partial<typeof users.$inferInsert> = {}) =>
  (await db.insert(users).values({ employeeId, name: employeeId, passwordHash, role: 'WORKER', ...extra }).returning())[0]
const superAdmin = await mk('T-SUPER', { role: 'SUPER_ADMIN' })
const w = await mk('T-MOVE', { departmentId: ipqc.id, shiftId: shiftC.id, workerQualityRole: 'IPQC' })
const ipqcMate = await mk('T-IPQC2', { departmentId: ipqc.id, shiftId: shiftC.id, workerQualityRole: 'IPQC' })
// Pouch: one worker on another shift with more schedules, one on the moved worker's new shift.
const pouchOther = await mk('T-POUCH-B', { departmentId: pouch.id, shiftId: shiftC.id, workerQualityRole: 'QC' })
const pouchSame = await mk('T-POUCH-A', { departmentId: pouch.id, shiftId: shiftA.id, workerQualityRole: 'QC' })
// A test account in Label with schedules: never a template.
const labelTest = await mk('T-LABEL-TEST', { departmentId: label.id, workerQualityRole: 'QC', isTestAccount: true })

const sched = (workerId: string, activity: typeof printing, s: typeof shiftA, extra: Partial<typeof schedules.$inferInsert> = {}) =>
  db.insert(schedules).values({ workerId, activityId: activity.id, departmentId: activity.departmentId, module: activity.module, intervalMinutes: 30, shiftId: s.id, startTime: s.startTime, endTime: s.endTime, ...extra }).returning().then((r) => r[0])
const wPrint = await sched(w.id, printing, shiftC)
const wWhite = await sched(w.id, white, shiftC, { intervalMinutes: 60 })
await sched(ipqcMate.id, printing, shiftC)
await sched(ipqcMate.id, white, shiftC, { intervalMinutes: 60 })
for (const mc of [m1, m2, m3]) await sched(pouchOther.id, pouchCheck, shiftC, { machineId: mc.id, intervalMinutes: 15 })
for (const mc of [m1, m2]) await sched(pouchSame.id, pouchCheck, shiftA, { machineId: mc.id, intervalMinutes: 15 })
await sched(labelTest.id, pouchCheck, shiftA, { departmentId: label.id })

// Checks of the old schedule: one waiting later today (removed), one done earlier (kept).
const HOUR = 3_600_000
const later = new Date(Date.now() + 2 * HOUR)
const [waiting] = await db.insert(qualityChecks).values({ code: 'QC-DS-1', activityId: printing.id, scheduleId: wPrint.id, workerId: w.id, module: 'IPQC', departmentId: ipqc.id, scheduledAt: later, windowEndsAt: new Date(later.getTime() + HOUR / 2), status: 'PENDING' }).returning()
const earlier = new Date(Date.now() - 3 * HOUR)
const [doneCheck] = await db.insert(qualityChecks).values({ code: 'QC-DS-2', activityId: printing.id, scheduleId: wPrint.id, workerId: w.id, submittedById: w.id, module: 'IPQC', departmentId: ipqc.id, scheduledAt: earlier, windowEndsAt: new Date(earlier.getTime() + HOUR / 2), submittedAt: earlier, status: 'COMPLETED' }).returning()

const server = createApp().listen(0)
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`
const SA = signTokens(superAdmin, 'web').accessToken
async function put(id: string, body: Record<string, unknown>) {
  const res = await fetch(`${base}/users/${id}`, { method: 'PUT', headers: { authorization: `Bearer ${SA}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: res.status, body: (await res.json()) as any }
}
const mine = async (workerId = w.id) => db.select().from(schedules).where(eq(schedules.workerId, workerId))
const active = async (workerId = w.id) => (await mine(workerId)).filter((s) => s.isActive)

try {
  // IPQC (Print) to QC (Pouch), and Shift A at the same time.
  const r1 = await put(w.id, { departmentId: pouch.id, workerQualityRole: 'QC', shiftId: shiftA.id })
  const ds = r1.body.departmentSchedules
  check('saved', r1.status === 200, r1.body)
  check('copied from the Pouch worker on the same shift', ds?.copiedFrom === 'T-POUCH-A' && ds.copied === 2 && ds.switchedOff === 2 && !ds.noTemplate, ds)
  const now1 = await active()
  check(
    'active schedules: the two Pouch machines, on the worker\'s shift times',
    now1.length === 2 &&
      now1.every((s) => s.activityId === pouchCheck.id && s.departmentId === pouch.id && s.module === 'QC' && s.intervalMinutes === 15 && s.shiftId === shiftA.id && s.startTime === '08:30' && s.endTime === '20:30') &&
      now1.map((s) => s.machineId).sort().join() === [m1.id, m2.id].sort().join(),
    now1
  )
  const old = (await mine()).filter((s) => s.id === wPrint.id || s.id === wWhite.id)
  check('old IPQC schedules switched off, not deleted', old.length === 2 && old.every((s) => !s.isActive), old)
  const [w8] = await db.select().from(qualityChecks).where(eq(qualityChecks.id, waiting.id))
  const [d8] = await db.select().from(qualityChecks).where(eq(qualityChecks.id, doneCheck.id))
  check('the waiting check of the old schedule removed, the done one kept', !w8 && d8?.status === 'COMPLETED', { waiting: w8 && { status: w8.status, at: w8.scheduledAt }, done: d8?.status })
  check('template workers untouched', (await active(pouchSame.id)).length === 2 && (await active(pouchOther.id)).length === 3)

  // Back to IPQC (Print): the old schedules come back on, no second copy.
  const r2 = await put(w.id, { departmentId: ipqc.id, workerQualityRole: 'IPQC' })
  check('back: copied from the IPQC worker', r2.body.departmentSchedules?.copiedFrom === 'T-IPQC2' && r2.body.departmentSchedules.copied === 2 && r2.body.departmentSchedules.switchedOff === 2, r2.body.departmentSchedules)
  const all2 = await mine()
  const on2 = all2.filter((s) => s.isActive)
  check('back: the same two IPQC schedules on again, on Shift A, no duplicates', all2.length === 4 && on2.length === 2 && on2.every((s) => s.id === wPrint.id || s.id === wWhite.id) && on2.every((s) => s.shiftId === shiftA.id), all2)

  // To Label: no real worker there (only a test account): nothing changes.
  const before3 = JSON.stringify((await active()).map((s) => s.id).sort())
  const r3 = await put(w.id, { departmentId: label.id, workerQualityRole: 'QC' })
  check('Label: no template, said so', r3.status === 200 && r3.body.departmentSchedules?.noTemplate === true, r3.body.departmentSchedules)
  check('Label: schedules unchanged', JSON.stringify((await active()).map((s) => s.id).sort()) === before3)

  // To Pouch but still IPQC: Pouch schedules are QC, none fits: nothing changes.
  const r4 = await put(w.id, { departmentId: pouch.id, workerQualityRole: 'IPQC' })
  check('module mismatch: none copied, nothing switched off', r4.body.departmentSchedules?.copied === 0 && r4.body.departmentSchedules.skipped === 2 && r4.body.departmentSchedules.switchedOff === 0, r4.body.departmentSchedules)
  check('module mismatch: schedules unchanged', JSON.stringify((await active()).map((s) => s.id).sort()) === before3)

  // Same department, other fields: nothing about schedules.
  const r5 = await put(w.id, { name: 'T-MOVE renamed' })
  check('no department change: no schedule move', r5.status === 200 && r5.body.departmentSchedules === null, r5.body.departmentSchedules)
} finally {
  server.close()
  await pool.end()
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
