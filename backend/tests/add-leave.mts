/**
 * Leave the Super Admin adds for a worker who called (npm run test:add-leave, services/leave.ts
 * addLeaveFor): approved at once, no tasks on those days, and nothing else changes.
 *
 * Needs a copy of the live database whose name ends in "_test", migrated; the API runs in this process.
 *   DATABASE_URL=.../<copy>_test PUSH_DISABLED=1 UPLOAD_DIR=<empty temp folder> npm run test:add-leave
 * Run between 04:00 and 19:00 plant time, not on the weekly off.
 */
import type { AddressInfo } from 'node:net'
import { and, eq, gte, inArray, isNotNull, lt } from 'drizzle-orm'
import { createApp } from '../src/app'
import { db, pool } from '../src/db/client'
import { activities, auditLogs, leaveRequests, qualityChecks, reportEmailLogs, schedules, settings, shifts, users } from '../src/db/schema'
import { hashPassword, signTokens } from '../src/lib/auth'
import { MINUTE, addDays, dateKey, minutesOfDay, parseDateKey } from '../src/lib/time'
import { prepareChecks } from '../src/services/checkGenerator'
import { workerDayPlans } from '../src/services/leave'
import { ownerReport } from '../src/services/ownerScoreReport'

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
const day = (n: number) => dateKey(addDays(now, n))
if (dateKey(at(-60)) !== today || dateKey(at(240)) !== today) {
  console.error('Run this between 04:00 and 19:00 plant time.')
  process.exit(2)
}
const stamp = Date.now() % 1_000_000
await db.delete(settings).where(eq(settings.key, 'wifiAlertRule'))
const [activity] = await db.select().from(activities).where(eq(activities.code, 'POUCH-REGISTRATION-IPQC'))
const [like] = await db.select().from(users).where(and(eq(users.workerQualityRole, 'IPQC'), eq(users.role, 'WORKER'), isNotNull(users.departmentId)))
const staff = await db.select().from(users).where(and(inArray(users.role, ['SUPER_ADMIN', 'ADMIN', 'HOD', 'MANAGER']), eq(users.isActive, true)))
const one = (role: string) => staff.find((u) => u.role === role)!
const SA = one('SUPER_ADMIN')
const passwordHash = await hashPassword('test-pass')
const [shift] = await db.insert(shifts).values({ name: 'AL test shift', code: `ADL-${stamp}`, startTime: hhmm(at(-60)), endTime: hhmm(at(240)), graceMinutes: 10 }).returning()
let n = 0
const worker = async (isActive = true) => {
  const [w] = await db.insert(users).values({ employeeId: `ADL${++n}${stamp}`, name: `Add Leave ${n}`, passwordHash, role: 'WORKER', workerQualityRole: 'IPQC', shiftId: shift.id, departmentId: like.departmentId, isActive }).returning()
  await db.insert(schedules).values({ activityId: activity.id, shiftId: shift.id, workerId: w.id, module: 'IPQC', intervalMinutes: 10, departmentId: like.departmentId, updatedAt: at(-1440) })
  return w
}
const tasks = async (id: string) => db.select().from(qualityChecks).where(and(eq(qualityChecks.workerId, id), gte(qualityChecks.scheduledAt, parseDateKey(today)), lt(qualityChecks.scheduledAt, addDays(parseDateKey(today), 1))))
const open = async (id: string) => (await tasks(id)).filter((t) => ['PENDING', 'DUE', 'IN_PROGRESS'].includes(t.status)).length

const server = createApp().listen(0)
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/leave`
const call = async (by: typeof SA, method: string, path: string, body?: unknown) => {
  const res = await fetch(base + path, { method, headers: { Authorization: `Bearer ${signTokens(by, by.role === 'WORKER' ? undefined : 'web').accessToken}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
  return { status: res.status, json: (await res.json().catch(() => null)) as any }
}
const add = (workerId: string, body: object = {}, by = SA) => call(by, 'POST', '/add', { workerId, startDate: today, days: 1, ...body })

try {
  const [a, b, closed] = [await worker(), await worker(), await worker(false)]
  await prepareChecks()
  check('before: both workers have an open task', (await open(a.id)) > 0 && (await open(b.id)) > 0, [await open(a.id), await open(b.id)])
  const old = async (status: 'MISSED' | 'COMPLETED', minutes: number) =>
    (await db.insert(qualityChecks).values({ code: `ADL-${stamp}-${++n}`, activityId: activity.id, module: 'IPQC', workerId: a.id, shiftId: shift.id, scheduledAt: at(minutes), windowEndsAt: at(minutes + 10), status, submittedAt: status === 'COMPLETED' ? at(minutes) : null }).returning())[0].id
  const [missed, done] = [await old('MISSED', -50), await old('COMPLETED', -35)]

  const list = await call(SA, 'GET', '/add/workers')
  check('the list has the active workers only', list.status === 200 && list.json.some((w: any) => w.id === a.id) && !list.json.some((w: any) => w.id === closed.id || w.id === SA.id))
  for (const by of [one('ADMIN'), one('HOD'), one('MANAGER'), b as typeof SA]) {
    const [x, y] = [await add(a.id, {}, by), await call(by, 'GET', '/add/workers')]
    check(`${by.role}: refused`, x.status === 403 && y.status === 403, [x.status, y.status])
  }
  check('nothing was added by them', (await db.select().from(leaveRequests).where(eq(leaveRequests.workerId, a.id))).length === 0)

  const mailsBefore = (await db.select().from(reportEmailLogs)).filter((m) => m.subject?.startsWith('New Leave Request')).length
  const r = await add(a.id, { days: 3 })
  check('added and approved at once, by the Super Admin', r.status === 201 && r.json.status === 'APPROVED' && r.json.decidedByName === SA.name, r)
  check('three calendar days from the first', r.json?.startDate === today && r.json?.endDate === day(2), [r.json?.startDate, r.json?.endDate])
  check('without a reason it says so', r.json?.reason === 'Told by phone', r.json?.reason)
  check('its missed task of today is excused, a finished one stays', (await tasks(a.id)).find((t) => t.id === missed)?.status === 'EXCUSED' && (await tasks(a.id)).find((t) => t.id === done)?.status === 'COMPLETED')
  await prepareChecks()
  await prepareChecks()
  check('no open task, and none is made again', (await open(a.id)) === 0, await open(a.id))
  check('the other worker goes on', (await open(b.id)) > 0)
  const plans = (await workerDayPlans([a.id], today, day(4))).get(a.id)
  const off = (k: string) => JSON.stringify((plans as any)?.get(k) ?? null)
  check('on leave today, tomorrow and the day after, back on the fourth day', off(today) === off(day(1)) && off(day(1)) === off(day(2)) && off(today) !== 'null' && off(day(3)) === 'null', [off(today), off(day(1)), off(day(2)), off(day(3))])
  const report = (await ownerReport(parseDateKey(today), addDays(parseDateKey(today), 1), like.departmentId!)).departments[0].workers.find((w) => w.name === a.name)
  check('the score report says Leave, with nothing missed', !!report?.leave && report.missed === 0, report)
  await new Promise((ok) => setTimeout(ok, 800))
  check('no manager is asked to approve it', (await db.select().from(reportEmailLogs)).filter((m) => m.subject?.startsWith('New Leave Request')).length === mailsBefore)
  const logs = await db.select().from(auditLogs).where(eq(auditLogs.entityId, r.json.id))
  check('the audit log has who added it', logs.length === 2 && logs.every((l) => l.userId === SA.id), logs.map((l) => l.action))

  const again = await add(a.id)
  check('a second leave on the same day is refused, naming the worker', again.status === 409 && again.json.error.startsWith(`${a.name} already has an approved leave`), again)
  check('no days, too many days, a wrong date or an old one: refused', (await Promise.all([{ days: 0 }, { days: 61 }, { days: 1.5 }, { startDate: '2027-02-31' }, { startDate: day(-30) }].map((x) => add(b.id, x)))).every((x) => x.status === 400))
  check('a closed account or someone who is no worker: refused', (await add(closed.id)).status === 404 && (await add(one('MANAGER').id)).status === 404)
  check('nothing was left behind by the refusals', (await db.select().from(leaveRequests).where(inArray(leaveRequests.workerId, [b.id, closed.id]))).length === 0)
  const ahead = await add(b.id, { startDate: day(3), days: 2, reason: 'Fever' })
  check('leave from a later day, with a reason', ahead.status === 201 && ahead.json.reason === 'Fever' && ahead.json.endDate === day(4), ahead)
  await prepareChecks()
  check('until then the worker has tasks', (await open(b.id)) > 0)

  const back = await call(SA, 'POST', `/requests/${r.json.id}/cancel`)
  await prepareChecks()
  check('cancelled when the worker comes back early: tasks again', back.status === 200 && (await open(a.id)) > 0, [back.status, await open(a.id)])
} finally {
  await db.update(users).set({ isActive: false }).where(eq(users.shiftId, shift.id))
  server.close()
  console.log(`\n${passed} passed, ${failed} failed`)
  await pool.end()
}
process.exit(failed ? 1 : 0)
