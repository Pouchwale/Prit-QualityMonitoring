/**
 * Time Off and Machine Change end to end (npm run test:time-off).
 *
 *   Time Off        part of today's shift; nothing changes until approved; approval excuses only the
 *                   unfinished tasks in it; the shift goes on afterwards, rounds at their own times.
 *   Machine Change  IPQC only: the machine of the first check is kept for the shift, another one is
 *                   refused until a manager approves the change.
 *
 * Needs a copy of the live database whose name ends in "_test" and a server on it (see
 * tests/late-entry-early-exit.mts). Run between 04:00 and 20:00 plant time.
 */
import { and, eq, inArray } from 'drizzle-orm'
import { db, pool } from '../src/db/client'
import { activities, leaveRequests, leaveTypes, machineActivities, machines, qualityChecks, schedules, shifts, users } from '../src/db/schema'
import { signTokens } from '../src/lib/auth'
import { addDays, dateKey, minutesOfDay } from '../src/lib/time'
import { planChecks } from '../src/services/checkGenerator'
import { lockedMachine } from '../src/services/machineLock'

if (!new URL(process.env.DATABASE_URL ?? 'postgres://localhost/none').pathname.endsWith('_test')) {
  console.error('Refusing to run: DATABASE_URL must name a test database (ending in _test).')
  process.exit(2)
}
const BASE = `${process.env.RBAC_API}/api`
let passed = 0
let failed = 0
function check(name: string, ok: boolean, detail: unknown = '') {
  if (ok) passed++
  else failed++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok ? `  [${JSON.stringify(detail)}]` : ''}`)
}
const tokenFor = async (id: string, app: 'web' | 'mobile') => signTokens((await db.select().from(users).where(eq(users.id, id)))[0], app).accessToken
async function call(token: string, method: string, path: string, body?: unknown) {
  const form = body instanceof FormData
  const res = await fetch(BASE + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body && !form ? { 'Content-Type': 'application/json' } : {}) },
    body: form ? (body as FormData) : body ? JSON.stringify(body) : undefined
  })
  return { status: res.status, json: (await res.json().catch(() => null)) as any }
}

const MIN = 60_000
const now = new Date()
const today = dateKey(now)
const at = (minutes: number) => new Date(Math.floor(now.getTime() / MIN) * MIN + minutes * MIN)
const hhmm = (d: Date) => `${String(Math.floor(minutesOfDay(d) / 60)).padStart(2, '0')}:${String(minutesOfDay(d) % 60).padStart(2, '0')}`
const [start, end] = [at(-180), at(180)]
if (dateKey(start) !== today || dateKey(end) !== today) {
  console.error('Run this between 04:00 and 20:00 plant time.')
  process.exit(2)
}

// ---------------------------------------------------------------------------- setup
const stamp = Date.now() % 1_000_000
const [sa] = await db.select().from(users).where(eq(users.role, 'SUPER_ADMIN'))
const ipqcWorker = (await db.select().from(users).where(and(eq(users.role, 'WORKER'), eq(users.workerQualityRole, 'IPQC'), eq(users.isActive, true))))[0]
const qcWorker = (await db.select().from(users).where(and(eq(users.role, 'WORKER'), eq(users.workerQualityRole, 'QC'), eq(users.isActive, true))))[0]
const managers = await db.select().from(users).where(and(eq(users.role, 'MANAGER'), eq(users.isActive, true)))
const manager = managers.find((m) => m.departmentId === ipqcWorker.departmentId && !m.visibleWorkerIds)!
const otherManager = managers.find((m) => m.departmentId !== ipqcWorker.departmentId)!
const [shift] = await db.insert(shifts).values({ name: 'TO test shift', code: `TO-${stamp}`, startTime: hhmm(start), endTime: hhmm(end), isActive: true }).returning()
const newWorker = async (n: string, like: typeof ipqcWorker) =>
  (await db.insert(users).values({ employeeId: `TO${n}${stamp}`, name: `Time Off Test ${n}`, passwordHash: 'x', role: 'WORKER', workerQualityRole: like.workerQualityRole, shiftId: shift.id, departmentId: like.departmentId }).returning())[0]
const w = await newWorker('A', ipqcWorker)
const other = await newWorker('B', ipqcWorker)
const qc = await newWorker('Q', qcWorker)
const [W, Q, SA, MG, MO] = await Promise.all([tokenFor(w.id, 'mobile'), tokenFor(qc.id, 'mobile'), tokenFor(sa.id, 'web'), tokenFor(manager.id, 'web'), tokenFor(otherManager.id, 'web')])
await call(SA, 'PUT', '/leave/worker-access', { enabled: true })
const types = await db.select().from(leaveTypes)
const TO = types.find((t) => t.kind === 'TIME_OFF')!
const MC = types.find((t) => t.kind === 'MACHINE_CHANGE')!
check('the migration added Time Off and Machine Change', TO?.name === 'Time Off' && MC?.name === 'Machine Change')

const [ipqc] = await db.select().from(activities).where(and(eq(activities.module, 'IPQC'), eq(activities.isActive, true), eq(activities.monitoring, 'SHIFT'), eq(activities.code, 'POUCH-REGISTRATION-IPQC')))
const linked = await db
  .select({ id: machines.id, name: machines.name })
  .from(machineActivities)
  .innerJoin(machines, eq(machines.id, machineActivities.machineId))
  .where(and(eq(machineActivities.activityId, ipqc.id), eq(machines.isActive, true), eq(machines.status, 'ACTIVE')))
const [m1, m2] = linked
let n = 0
const addCheck = async (workerId: string, minutes: number, status: 'PENDING' | 'DUE' | 'MISSED' | 'COMPLETED', machineId: string | null = null) =>
  (
    await db
      .insert(qualityChecks)
      .values({
        code: `QC-TOTEST-${stamp}-${++n}`,
        activityId: ipqc.id,
        module: 'IPQC',
        machineId,
        workerId,
        shiftId: shift.id,
        scheduledAt: at(minutes),
        windowEndsAt: at(minutes + 15),
        status,
        submittedAt: status === 'COMPLETED' ? at(minutes + 2) : null,
        submittedById: status === 'COMPLETED' ? workerId : null
      })
      .returning()
  )[0].id
const state = async (id: string) => (await db.select({ s: qualityChecks.status }).from(qualityChecks).where(eq(qualityChecks.id, id)))[0]?.s
const send = (token: string, body: Record<string, unknown>) =>
  call(token, 'POST', '/worker/leave/requests', { dayPart: 'FULL', startDate: today, endDate: today, reason: 'Job work outside', ...body })
const timeOff = (from: number, to: number) => send(W, { leaveTypeId: TO.id, requestedTime: hhmm(at(from)), requestedTimeTo: hhmm(at(to)) })
const decide = (token: string, id: string, approve: boolean) => call(token, 'POST', `/leave/requests/${id}/decision`, { approve, comment: 'test' })

try {
  // -------------------------------------------------------------------------- Time Off
  const before = await addCheck(w.id, -130, 'MISSED')
  const inside = await addCheck(w.id, -100, 'MISSED')
  const insideDone = await addCheck(w.id, -90, 'COMPLETED', m1.id)
  const after = await addCheck(w.id, -30, 'MISSED')
  const others = await addCheck(other.id, -100, 'MISSED')

  check('the return time is required', (await send(W, { leaveTypeId: TO.id, requestedTime: hhmm(at(-120)) })).status === 400)
  check('a return after the shift end is refused', (await timeOff(-120, 200)).status === 400)
  check('a return before leaving is refused', (await timeOff(-60, -120)).status === 400)
  check('a leaving time outside the shift is refused', (await timeOff(-200, -120)).status === 400)
  const r1 = await timeOff(-120, -60)
  check('Time Off is sent, pending', r1.status === 201 && r1.json.status === 'PENDING' && r1.json.kind === 'TIME_OFF', r1)
  check('it covers exactly the two times', +new Date(r1.json.affectsFrom) === +at(-120) && +new Date(r1.json.affectsTo) === +at(-60), r1.json)
  check('its label shows both times', /^\d+:\d\d [AP]M – \d+:\d\d [AP]M$/.test(r1.json.dayPartLabel), r1.json.dayPartLabel)
  check('nothing changes while pending', (await state(inside)) === 'MISSED')
  check('an overlapping one is refused', (await timeOff(-90, 0)).status === 409)
  const later = await timeOff(30, 90)
  check('another one later the same day is allowed', later.status === 201, later)
  check('a manager of another department cannot decide it', (await decide(MO, r1.json.id, true)).status >= 403)
  check('a worker cannot decide it', (await decide(W, r1.json.id, true)).status >= 401)
  const ok = await decide(MG, r1.json.id, true)
  check('the department manager approves', ok.status === 200 && ok.json.tasksRemoved === 1, ok)
  check('the missed task in it is excused', (await state(inside)) === 'EXCUSED')
  check('a completed task in it is kept', (await state(insideDone)) === 'COMPLETED')
  check('tasks before and after still count', (await state(before)) === 'MISSED' && (await state(after)) === 'MISSED')
  check('another worker is untouched', (await state(others)) === 'MISSED')
  const no = await decide(MG, later.json.id, false)
  check('rejecting changes nothing', no.status === 200 && no.json.status === 'REJECTED' && !no.json.tasksRemovedAt)

  // The scheduler: nothing while away; rounds go on at the shift's own times, not from the return.
  const add = async (activityId: string, intervalMinutes: number) =>
    (await db.insert(schedules).values({ activityId, shiftId: shift.id, workerId: other.id, module: 'QC', intervalMinutes, updatedAt: addDays(now, -1) }).returning())[0].id
  const [plain] = await db.insert(activities).values({ name: `TO plain ${stamp}`, code: `TOP${stamp}`, module: 'QC' }).returning()
  const [round] = await db.insert(activities).values({ name: `TO round ${stamp}`, code: `TOR${stamp}`, module: 'QC', roundGroup: 'TOTEST', roundsFrom: addDays(now, -2) }).returning()
  const [s1, s2] = [await add(plain.id, 30), await add(round.id, 30)]
  await db.insert(leaveRequests).values({ workerId: other.id, leaveTypeId: TO.id, startDate: today, endDate: today, days: 0, reason: 'test', status: 'APPROVED', affectsFrom: at(-50), affectsTo: at(40) })
  const planned = (await planChecks(now, { ignoreOpen: true })).filter((c) => [s1, s2].includes(c.scheduleId!))
  const minutes = (id: string) => planned.filter((c) => c.scheduleId === id).map((c) => Math.round((+(c.scheduledAt as Date) - +at(0)) / MIN))
  check('no task is made while away', planned.length > 0 && planned.every((c) => (c.scheduledAt as Date) < at(-50) || (c.scheduledAt as Date) >= at(40)), [minutes(s1), minutes(s2)])
  check('the first task after it is at the return time', minutes(s1).at(-1) === 40, minutes(s1))
  check('a round after it is at its normal time', minutes(s2).at(-1) === 60, minutes(s2))
  await db.delete(schedules).where(inArray(schedules.id, [s1, s2]))
  await db.delete(activities).where(inArray(activities.id, [plain.id, round.id]))

  // -------------------------------------------------------------------------- Machine Change
  const overview = (await call(W, 'GET', '/worker/leave')).json
  check('the app gets the machine and the others to ask for', overview.machineChange?.current?.id === m1.id && overview.machineChange.options.every((m: any) => m.id !== m1.id) && overview.machineChange.options.some((m: any) => m.id === m2.id), overview.machineChange)
  const qcView = (await call(Q, 'GET', '/worker/leave')).json
  check('a QC worker does not see Machine Change', qcView.machineChange === null && !qcView.types.some((t: any) => t.kind === 'MACHINE_CHANGE') && qcView.types.some((t: any) => t.kind === 'TIME_OFF'))
  check('a QC worker cannot send one', (await send(Q, { leaveTypeId: MC.id, machineToId: m2.id })).status === 403)
  check('a worker without a check yet has no fixed machine', (await lockedMachine(other.id)) === null)

  const due = await addCheck(w.id, -3, 'DUE')
  const form = (await call(W, 'GET', `/worker/checks/${due}`)).json
  check('the check form offers only that machine', form.lockedMachine?.id === m1.id && form.machines.length === 1 && form.machines[0].id === m1.id, form.lockedMachine)
  const submit = (machineId: string) => {
    const f = new FormData()
    f.set('machineId', machineId)
    f.set('values', '[]')
    f.set('jobNo', '1')
    return call(W, 'POST', `/worker/checks/${due}/submit`, f)
  }
  const wrong = await submit(m2.id)
  check('another machine is refused, in words', wrong.status === 400 && /Machine Change/.test(JSON.stringify(wrong.json)), wrong)
  const own = await submit(m1.id)
  check('their own machine passes that rule', !/Machine Change/.test(JSON.stringify(own.json)), own)
  check('the same machine cannot be asked for', (await send(W, { leaveTypeId: MC.id, machineToId: m1.id })).status === 400)
  const change = await send(W, { leaveTypeId: MC.id, machineToId: m2.id })
  check('Machine Change is sent with both machines', change.status === 201 && change.json.dayPartLabel === `${m1.name} → ${m2.name}`, change)
  check('a second one while waiting is refused', (await send(W, { leaveTypeId: MC.id, machineToId: m2.id })).status === 409)
  check('still on the old machine while pending', (await lockedMachine(w.id))?.id === m1.id)
  const approved = await decide(MG, change.json.id, true)
  check('the manager approves; no task is touched', approved.status === 200 && approved.json.tasksRemoved === null && (await state(due)) === 'DUE' && (await state(after)) === 'MISSED', approved)
  check('the worker is on the new machine', (await lockedMachine(w.id))?.id === m2.id)
  check('the old machine is refused now', /Machine Change/.test(JSON.stringify((await submit(m1.id)).json)))
  check('the next shift starts free', (await lockedMachine(w.id, addDays(at(0), 1))) === null)
  await db.update(leaveTypes).set({ isActive: false }).where(eq(leaveTypes.id, MC.id))
  check('switching the type off switches the rule off', (await lockedMachine(w.id)) === null)
  await db.update(leaveTypes).set({ isActive: true }).where(eq(leaveTypes.id, MC.id))

  // -------------------------------------------------------------------------- lists
  const list = (await call(MG, 'GET', `/leave/requests?workerId=${w.id}`)).json
  check('the manager sees all of them in Leave Approval', list.length === 3, list.length)
  const cal = (await call(SA, 'GET', `/leave/calendar?from=${today}&to=${today}`)).json
  check('they are not leave days on the calendar', !cal.leave.some((l: any) => l.workerId === w.id))
  check('staff can cancel an approved Time Off; its task counts again', (await call(SA, 'POST', `/leave/requests/${r1.json.id}/cancel`)).status === 200 && (await state(inside)) === 'MISSED')
} finally {
  const ids = [w.id, other.id, qc.id]
  await db.delete(qualityChecks).where(inArray(qualityChecks.workerId, ids))
  await db.delete(leaveRequests).where(inArray(leaveRequests.workerId, ids))
  await db.delete(users).where(inArray(users.id, ids))
  await db.delete(shifts).where(eq(shifts.id, shift.id))
}
console.log(`\n${passed} passed, ${failed} failed`)
await pool.end()
process.exit(failed ? 1 : 0)
