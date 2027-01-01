/**
 * Machine maintenance for IPQC workers (npm run test:machine-maintenance): the worker sends a photo, the
 * manager sets the time (3 hours at most), and no IPQC task is made until it is over or the worker says
 * the machine runs again.
 *
 * Needs a copy of the live database whose name ends in "_test", migrated; the API runs in this process.
 *   DATABASE_URL=.../<copy>_test PUSH_DISABLED=1 UPLOAD_DIR=<empty temp folder> npm run test:machine-maintenance
 * Run between 04:00 and 19:00 plant time, not on the weekly off.
 */
import type { AddressInfo } from 'node:net'
import { randomBytes } from 'node:crypto'
import { and, asc, eq, inArray, isNotNull } from 'drizzle-orm'
import sharp from 'sharp'
import { createApp } from '../src/app'
import { db, pool } from '../src/db/client'
import { activities, auditLogs, exceptionReasons, machineBreakdowns, qualityChecks, schedules, settings, shifts, users } from '../src/db/schema'
import { hashPassword, signTokens } from '../src/lib/auth'
import { MINUTE, dateKey, minutesOfDay } from '../src/lib/time'
import { endMaintenance } from '../src/services/breakdownWindow'
import { prepareChecks } from '../src/services/checkGenerator'
import { ipqcMachines } from '../src/services/machineLock'
import { notifyDueChecks } from '../src/services/notifications'

if (!new URL(process.env.DATABASE_URL ?? 'postgres://localhost/none').pathname.endsWith('_test') || !process.env.UPLOAD_DIR) {
  console.error('Refusing to run: DATABASE_URL must name a test database (ending in _test) and UPLOAD_DIR an empty temp folder.')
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
const [start, end] = [at(-60), at(240)]
if (dateKey(start) !== dateKey(now) || dateKey(end) !== dateKey(now)) {
  console.error('Run this between 04:00 and 19:00 plant time.')
  process.exit(2)
}
const stamp = Date.now() % 1_000_000
const types = await db.select().from(activities).where(inArray(activities.code, ['POUCH-PRINTING-IPQC', 'POUCH-REGISTRATION-IPQC']))
const printing = types.find((a) => a.code === 'POUCH-PRINTING-IPQC')!
const registration = types.find((a) => a.code === 'POUCH-REGISTRATION-IPQC')!
const [like] = await db.select().from(users).where(and(eq(users.workerQualityRole, 'IPQC'), eq(users.role, 'WORKER'), isNotNull(users.departmentId)))
const [manager] = await db.select().from(users).where(and(eq(users.role, 'MANAGER'), eq(users.employeeId, 'GP3-205')))
const [otherManager] = await db.select().from(users).where(and(eq(users.role, 'MANAGER'), eq(users.employeeId, 'GP3-1491')))
await db.delete(settings).where(eq(settings.key, 'wifiAlertRule'))
const [shift] = await db.insert(shifts).values({ name: 'MM test shift', code: `MM-${stamp}`, startTime: hhmm(start), endTime: hhmm(end), graceMinutes: 10 }).returning()
const passwordHash = await hashPassword('test-pass')
const worker = async (n: string) => {
  const [w] = await db.insert(users).values({ employeeId: `MM${n}${stamp}`, name: `Maintenance Test ${n}`, passwordHash, role: 'WORKER', workerQualityRole: 'IPQC', shiftId: shift.id, departmentId: like.departmentId }).returning()
  for (const [a, minutes] of [[printing, 30], [registration, 10]] as const)
    await db.insert(schedules).values({ activityId: a.id, shiftId: shift.id, workerId: w.id, module: 'IPQC', intervalMinutes: minutes, departmentId: like.departmentId, updatedAt: at(-1440) })
  return { ...w, token: signTokens(w).accessToken }
}
const M = signTokens(manager, 'web').accessToken
const M2 = signTokens(otherManager, 'web').accessToken
const [gallus, other] = [(await ipqcMachines()).find((m) => m.name === 'AKO 520')!, (await ipqcMachines()).find((m) => m.name === 'Gallus')!]

const server = createApp().listen(0)
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`
const call = async (token: string, method: string, path: string, body?: unknown) => {
  const form = body instanceof FormData
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body && !form ? { 'Content-Type': 'application/json' } : {}) },
    body: form ? body : body ? JSON.stringify(body) : undefined
  })
  return { status: res.status, json: (await res.json().catch(() => null)) as any }
}
const report = async (token: string, machineId: string, photo = true) => {
  const f = new FormData()
  f.append('machineId', machineId)
  f.append('reason', 'Roller cleaning')
  if (photo) {
    const jpg = await sharp(randomBytes(64 * 48 * 3), { raw: { width: 64, height: 48, channels: 3 } }).resize(320, 240).jpeg().toBuffer()
    f.append('photoCapturedAt', new Date().toISOString())
    f.append('photo', new Blob([new Uint8Array(jpg)], { type: 'image/jpeg' }), 'm.jpg')
  }
  return call(token, 'POST', '/worker/breakdowns', f)
}
const rows = (workerId: string) => db.select().from(qualityChecks).where(eq(qualityChecks.workerId, workerId)).orderBy(asc(qualityChecks.scheduledAt))
const open = async (workerId: string) => (await rows(workerId)).filter((r) => ['PENDING', 'DUE', 'IN_PROGRESS'].includes(r.status))
const stored = async (id: string) => (await db.select().from(machineBreakdowns).where(eq(machineBreakdowns.id, id)))[0]
/** Moves a report (and nothing else) into the past, as if it had been sent then. */
const shiftReport = (id: string, startedAt: Date, endsAt: Date) => db.update(machineBreakdowns).set({ startedAt, endsAt }).where(eq(machineBreakdowns.id, id))

try {
  // ---------------------------------------------------------------- sending it
  const a = await worker('A')
  await prepareChecks()
  check('the worker has a Registration and a Print check open', (await open(a.id)).length === 2, await open(a.id))
  const info = (await call(a.token, 'GET', '/worker/breakdowns')).json
  check('the app is told this worker reports maintenance, on shift', info.maintenance === true && !!info.shift, info)
  check('no photo: refused', (await report(a.token, gallus.id, false)).status === 400)
  const sent = await report(a.token, gallus.id)
  check('with a photo: sent, waiting', sent.status === 201 && sent.json.status === 'PENDING' && sent.json.kind === 'MAINTENANCE' && !!sent.json.photoUrl, sent)
  const wait = (new Date(sent.json.endsAt).getTime() - new Date(sent.json.startedAt).getTime()) / MINUTE
  check('waiting covers 3 hours at most', wait > 178 && wait <= 180, wait)
  check('a second report is refused while it waits', (await report(a.token, gallus.id)).status === 409)
  await db.update(qualityChecks).set({ notifiedAt: null }).where(eq(qualityChecks.workerId, a.id))
  await notifyDueChecks()
  check('alerts stop while it waits', (await open(a.id)).every((c) => !c.notifiedAt), await open(a.id))

  // ---------------------------------------------------------------- the manager
  const list = (await call(M, 'GET', '/breakdowns?status=PENDING')).json as any[]
  const mine = list.find((b) => b.id === sent.json.id)
  check('the department manager sees it with the photo and the tasks it covers', !!mine?.photoUrl && mine.affectedCount >= 1, mine)
  check('another department does not', !((await call(M2, 'GET', '/breakdowns?status=PENDING')).json as any[]).some((b) => b.id === sent.json.id))
  const decide = (body: unknown, id = sent.json.id, token = M) => call(token, 'POST', `/breakdowns/${id}/decision`, body)
  check('another department cannot decide it', (await decide({ approve: true, minutes: 60 }, sent.json.id, M2)).status >= 403)
  check('no time chosen: refused', (await decide({ approve: true })).status === 400)
  check('more than 3 hours: refused', (await decide({ approve: true, minutes: 181 })).status === 400)
  check('a rejection needs a reason', (await decide({ approve: false })).status === 400)
  check('still waiting after the refusals', (await stored(sent.json.id)).status === 'PENDING')

  // ---------------------------------------------------------------- approved: no tasks until the time is over
  const ok = await decide({ approve: true, minutes: 90 })
  const b = await stored(sent.json.id)
  check('approved for 90 minutes from the report, no comment needed', ok.status === 200 && b.approvedMinutes === 90 && b.endsAt.getTime() === Math.floor(b.startedAt.getTime() / MINUTE) * MINUTE + 90 * MINUTE, [ok, b])
  check('the open tasks are excused', (await rows(a.id)).filter((r) => r.breakdownId === b.id).every((r) => r.status === 'EXCUSED') && ok.json.excused >= 2, ok.json)
  for (let i = 0; i < 3; i++) await prepareChecks()
  const next = await open(a.id)
  check('the next tasks are due when the time is over, not before', next.length === 2 && next.every((c) => c.status === 'PENDING' && c.scheduledAt.getTime() === b.endsAt.getTime()), [b.endsAt, next])
  const today = (await call(a.token, 'GET', '/worker/checks/today')).json as any[]
  check('the Print check cannot be opened early either', today.filter((c) => ['PENDING', 'DUE'].includes(c.status)).every((c) => c.canSubmit === false), today)
  const manual = await call(a.token, 'POST', '/worker/checks/start', { machineId: gallus.id, activityId: printing.id })
  check('a check cannot be started by hand', manual.status >= 400, manual)
  check('it cannot be decided twice', (await decide({ approve: true, minutes: 30 })).status === 409)

  // ---------------------------------------------------------------- the time is over: tasks come back
  await shiftReport(b.id, at(-50), at(-5))
  await db.update(qualityChecks).set({ scheduledAt: at(-45), windowEndsAt: at(-35) }).where(eq(qualityChecks.breakdownId, b.id))
  await db.delete(qualityChecks).where(and(eq(qualityChecks.workerId, a.id), eq(qualityChecks.status, 'PENDING')))
  await prepareChecks()
  const back = await open(a.id)
  check('after the time the tasks are back, due from its end', back.some((c) => c.activityId === registration.id && c.status === 'DUE' && c.scheduledAt.getTime() === at(-5).getTime()), back)
  check('nothing in the period is Missed', !(await rows(a.id)).some((c) => c.status === 'MISSED' && c.scheduledAt >= at(-50) && c.scheduledAt < at(-5)), await rows(a.id))
  const again = await report(a.token, gallus.id)
  check('still standing: a new photo can be sent', again.status === 201, again)
  check('withdrawn: the tasks stay', (await call(a.token, 'POST', `/worker/breakdowns/${again.json.id}/cancel`)).status === 200 && (await open(a.id)).length >= 1)

  // ---------------------------------------------------------------- the machine runs again early
  const c = await worker('C')
  await prepareChecks()
  const early = (await report(c.token, gallus.id)).json
  await decide({ approve: true, minutes: 180 }, early.id)
  await shiftReport(early.id, at(-40), at(140))
  await prepareChecks()
  check('3 hours: no task now', (await open(c.id)).every((x) => x.status === 'PENDING'), await open(c.id))
  check('another worker cannot end it', (await call(a.token, 'POST', `/worker/breakdowns/${early.id}/finish`)).status === 409)
  const fin = await call(c.token, 'POST', `/worker/breakdowns/${early.id}/finish`)
  const after = await open(c.id)
  check('ended early: the tasks are due at once', fin.status === 200 && !!fin.json.finishedAt && after.length === 2 && after.every((x) => x.status === 'DUE' && Math.abs(x.scheduledAt.getTime() - Date.now()) < 2 * MINUTE), [fin, after])
  check('ended once only', (await call(c.token, 'POST', `/worker/breakdowns/${early.id}/finish`)).status === 409)
  await prepareChecks()
  check('and they stay', (await open(c.id)).length === 2)

  // ---------------------------------------------------------------- ended before the manager decided
  const d = await worker('D')
  await prepareChecks()
  const late = (await report(d.token, gallus.id)).json
  await shiftReport(late.id, at(-30), at(150))
  check('ended while waiting', (await call(d.token, 'POST', `/worker/breakdowns/${late.id}/finish`)).status === 200 && (await stored(late.id)).status === 'PENDING')
  const openBefore = (await open(d.id)).length
  await decide({ approve: true, minutes: 180 }, late.id)
  await prepareChecks()
  check('approved afterwards: only the time it really stood', (await stored(late.id)).endsAt <= new Date() && (await open(d.id)).some((x) => x.status === 'DUE'), [openBefore, await open(d.id)])

  // ---------------------------------------------------------------- moved to another machine, rejected
  const e = await worker('E')
  await prepareChecks()
  const moved = (await report(e.token, gallus.id)).json
  await decide({ approve: true, minutes: 120 }, moved.id)
  check('same machine: it goes on', (await endMaintenance(e.id, { exceptMachineId: gallus.id })).length === 0)
  check('another machine: it ends', (await endMaintenance(e.id, { exceptMachineId: other.id })).length === 1)
  await prepareChecks()
  check('and the tasks come', (await open(e.id)).some((x) => x.status === 'DUE'), await open(e.id))
  const f = await worker('F')
  await prepareChecks()
  const no = (await report(f.token, gallus.id)).json
  const rej = await decide({ approve: false, comment: 'Machine was running' }, no.id)
  await prepareChecks()
  check('rejected: the tasks stay as they were', rej.status === 200 && (await rows(f.id)).every((x) => x.status !== 'EXCUSED') && (await open(f.id)).length === 2, await rows(f.id))

  // ---------------------------------------------------------------- the score, the exception list, the record
  const perf = (await call(M, 'GET', `/performance/workers?from=${dateKey(now)}&to=${dateKey(now)}`)).json
  const row = (perf.workers ?? perf.rows ?? perf.items ?? []).find?.((x: any) => JSON.stringify(x).includes(e.id))
  check('the score page still answers', !!perf && !!row, Object.keys(perf ?? {}))
  const [reason] = await db.select().from(exceptionReasons).where(eq(exceptionReasons.label, 'Machine under maintenance'))
  const [cfg] = await db.select().from(settings).where(eq(settings.key, 'exceptionConfig'))
  const rules = cfg.value as Record<string, { hiddenReasonIds: string[] }>
  check('IPQC no longer picks "Machine under maintenance" as an exception', !!like.departmentId && rules[like.departmentId].hiddenReasonIds.includes(reason.id), rules)
  check('the other departments keep their own rules', Object.entries(rules).filter(([k, v]) => k !== like.departmentId && v.hiddenReasonIds.length === 4 && !v.hiddenReasonIds.includes(reason.id)).length === 2, rules)
  const log = await db.select().from(auditLogs).where(and(eq(auditLogs.entityId, early.id)))
  check('report, decision and end are in the audit log', ['REPORT_BREAKDOWN', 'APPROVE_BREAKDOWN', 'FINISH_MAINTENANCE'].every((x) => log.some((l) => l.action === x)), log.map((l) => l.action))
} finally {
  server.close()
  await db.update(users).set({ isActive: false }).where(eq(users.shiftId, shift.id))
  await db.update(shifts).set({ isActive: false }).where(eq(shifts.id, shift.id))
  console.log(`\n${passed} passed, ${failed} failed`)
  await pool.end()
}
process.exit(failed ? 1 : 0)
