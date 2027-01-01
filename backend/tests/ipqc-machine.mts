/**
 * The machine an IPQC worker picks at sign-in, and White Viscosity following it (npm run test:ipqc-machine).
 *
 * Needs a copy of the live database whose name ends in "_test", migrated; the API runs in this process.
 *   DATABASE_URL=.../<copy>_test PUSH_DISABLED=1 UPLOAD_DIR=<empty temp folder> npm run test:ipqc-machine
 * Run between 04:00 and 20:00 plant time.
 */
import type { AddressInfo } from 'node:net'
import { and, desc, eq, inArray, isNotNull } from 'drizzle-orm'
import sharp from 'sharp'
import { createApp } from '../src/app'
import { db, pool } from '../src/db/client'
import { activities, checkExceptions, leaveRequests, leaveTypes, machineActivities, machines, qualityChecks, qualityCheckValues, schedules, shifts, users } from '../src/db/schema'
import { hashPassword, signTokens } from '../src/lib/auth'
import { MINUTE, dateKey, minutesOfDay } from '../src/lib/time'
import { prepareChecks } from '../src/services/checkGenerator'
import { performanceOf } from '../src/services/performance'
import { viscosityState } from '../src/services/viscosityRule'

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

// ------------------------------------------------------------------ the rule on its own
{
  const t = (m: number) => new Date(Date.UTC(2026, 0, 1, 0, m))
  const off = new Set(['G'])
  const s = (steps: Parameters<typeof viscosityState>[0]) => viscosityState(steps, off, t(0))
  check('nothing known: needed', !s([]).off)
  check('machine without viscosity: off from the shift start', s([{ at: t(0), machineId: 'G', moved: true }]).off)
  const change = s([{ at: t(0), machineId: 'A', moved: true }, { at: t(60), machineId: 'A', itemCode: 'FGPO1' }, { at: t(120), machineId: 'G', moved: true }])
  check('moved to it: off only from the move', change.off && +change.offSince === +t(120), change)
  const label = s([{ at: t(0), machineId: 'A', moved: true }, { at: t(60), machineId: 'A', itemCode: 'FGPO1' }, { at: t(120), machineId: 'A', itemCode: 'FGLA1' }])
  check('label item: off since the last pouch item', label.off && +label.offSince === +t(60), label)
  const back = s([{ at: t(10), machineId: 'A', itemCode: 'FGSL1' }, { at: t(50), machineId: 'A', itemCode: 'FGPO1' }])
  check('pouch item again: needed from then', !back.off && +back.neededSince! === +t(50), back)
  check('FGLA with FGPO: needed', !s([{ at: t(10), itemCode: 'FGLA1, FGPO1' }]).off)
  check('another machine: the item is not known any more', !s([{ at: t(10), machineId: 'A', itemCode: 'FGLA1' }, { at: t(20), machineId: 'B', moved: true }]).off)
}

// ------------------------------------------------------------------ setup
const now = new Date()
const at = (minutes: number) => new Date(Math.floor(now.getTime() / MINUTE) * MINUTE + minutes * MINUTE)
const hhmm = (d: Date) => `${String(Math.floor(minutesOfDay(d) / 60)).padStart(2, '0')}:${String(minutesOfDay(d) % 60).padStart(2, '0')}`
const [start, end] = [at(-180), at(180)]
if (dateKey(start) !== dateKey(now) || dateKey(end) !== dateKey(now)) {
  console.error('Run this between 04:00 and 20:00 plant time.')
  process.exit(2)
}
const stamp = Date.now() % 1_000_000
const [sa] = await db.select().from(users).where(eq(users.role, 'SUPER_ADMIN'))
const [like] = await db.select().from(users).where(and(eq(users.workerQualityRole, 'IPQC'), eq(users.role, 'WORKER'), isNotNull(users.departmentId)))
const [shift] = await db.insert(shifts).values({ name: 'MC test shift', code: `MC-${stamp}`, startTime: hhmm(start), endTime: hhmm(end), graceMinutes: 10 }).returning()
const [oldShift] = await db.insert(shifts).values({ name: 'MC old shift', code: `MO-${stamp}`, startTime: hhmm(at(-170)), endTime: hhmm(at(170)), graceMinutes: 10 }).returning()
const passwordHash = await hashPassword('test-pass')
const ipqc = await db.select().from(activities).where(and(eq(activities.module, 'IPQC'), eq(activities.isActive, true)))
const printing = ipqc.find((a) => /^printing$/i.test(a.name))!
const visc = ipqc.find((a) => /viscosity/i.test(a.name))!
const all = await db.select({ id: machines.id, name: machines.name }).from(machines).innerJoin(machineActivities, and(eq(machineActivities.machineId, machines.id), eq(machineActivities.activityId, printing.id)))
const byName = (n: string) => all.find((m) => m.name === n)!
const [gallus, ako520] = [byName('Gallus'), byName('AKO 520')]
const worker = async (n: string, role: 'IPQC' | 'QC', shiftId: string) => {
  const [w] = await db.insert(users).values({ employeeId: `MC${n}${stamp}`, name: `Machine Test ${n}`, passwordHash, role: 'WORKER', workerQualityRole: role, shiftId, departmentId: like.departmentId }).returning()
  if (role === 'IPQC') {
    for (const [a, minutes] of [[printing, 30], [visc, 60]] as const) {
      await db.insert(schedules).values({ activityId: a.id, shiftId, workerId: w.id, module: 'IPQC', intervalMinutes: minutes, departmentId: like.departmentId, updatedAt: at(-1440) })
    }
  }
  return w
}
const w = await worker('A', 'IPQC', oldShift.id)
const older = await worker('B', 'IPQC', shift.id)
const label = await worker('L', 'IPQC', shift.id)
const qc = await worker('Q', 'QC', shift.id)

const server = createApp().listen(0)
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`
const post = async (path: string, body: unknown, token?: string, method = 'POST') => {
  const form = body instanceof FormData
  const res = await fetch(base + path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body && !form ? { 'Content-Type': 'application/json' } : {}) }, body: form ? (body as FormData) : body ? JSON.stringify(body) : undefined })
  return { status: res.status, json: (await res.json().catch(() => null)) as any }
}
const login = (u: typeof w, more: Record<string, unknown> = {}) => post('/auth/login', { employeeId: u.employeeId, password: 'test-pass', app: 'mobile', askShift: true, ...more })
const newApp = { askMachine: true }
const viscOf = async (u: typeof w) => db.select().from(qualityChecks).where(and(eq(qualityChecks.workerId, u.id), eq(qualityChecks.activityId, visc.id))).orderBy(desc(qualityChecks.scheduledAt))
const open = (rows: Awaited<ReturnType<typeof viscOf>>) => rows.filter((r) => r.status === 'PENDING' || r.status === 'DUE')
/** Every photo is a new one: the server refuses a photo it has seen. */
const photo = () => sharp(Buffer.from(Array.from({ length: 64 * 48 * 3 }, () => Math.random() * 256)), { raw: { width: 64, height: 48, channels: 3 } }).resize(320, 240).jpeg().toBuffer()
let n = 0
const due = async (u: typeof w, activityId: string) =>
  (await db.insert(qualityChecks).values({ code: `QC-MC-${stamp}-${++n}`, activityId, module: 'IPQC', workerId: u.id, shiftId: shift.id, departmentId: like.departmentId, scheduledAt: at(-1), windowEndsAt: at(9), status: 'DUE' }).returning())[0]
/** Fills in the form as the app shows it (photos where asked) and sends it. */
const submit = async (token: string, id: string, itemCode: string, machineId: string, answers: Record<string, string> = {}, skipViscosity = false) => {
  const form = (await post(`/worker/checks/${id}`, null, token, 'GET')).json
  const data = new FormData()
  data.append('itemCode', itemCode)
  data.append('jobNo', 'PO-1')
  data.append('machineId', machineId)
  const values: unknown[] = []
  const evidence: unknown[] = []
  for (const p of form.parameters) {
    if (skipViscosity && /viscosity/i.test(p.name)) continue
    const value = answers[p.name] ?? (p.type === 'PASS_FAIL' ? 'PASS' : p.type === 'NUMBER' ? '20' : null)
    if (value) values.push({ parameterId: p.id, value })
    if (p.requirePhoto) {
      data.append(`photo:${p.id}`, new Blob([new Uint8Array(await photo())], { type: 'image/jpeg' }), 'p.jpg')
      evidence.push({ field: `photo:${p.id}`, capturedAt: new Date().toISOString() })
    }
  }
  data.append('values', JSON.stringify(values))
  data.append('evidence', JSON.stringify(evidence))
  return { form, ...(await post(`/worker/checks/${id}/submit`, data, token)) }
}

try {
  // ---------------------------------------------------------------- sign-in
  await prepareChecks()
  check('before the sign-in both checks have tasks', (await viscOf(w)).length > 0)
  const a = await login(w, newApp)
  check('first the shift', a.json.needsShift === true, a.json)
  const b = await login(w, { ...newApp, shiftId: shift.id })
  check('then the machine', b.json.needsMachine === true && !b.json.accessToken, b.json)
  check('only the printing machines are offered', JSON.stringify(b.json.machines?.map((m: any) => m.name)) === JSON.stringify(all.map((m) => m.name).sort((x, y) => x.localeCompare(y))) && all.length === 5, b.json.machines)
  check('Gallus and AKO 320 say no viscosity', b.json.machines.filter((m: any) => m.noViscosity).map((m: any) => m.name).sort().join() === 'AKO 320,Gallus', b.json.machines)
  const shiftNow = async () => (await db.select({ s: users.shiftId }).from(users).where(eq(users.id, w.id)))[0].s
  check('nothing is saved before the machine is chosen', (await shiftNow()) === oldShift.id)
  const bad = await login(w, { ...newApp, shiftId: shift.id, machineId: '00000000-0000-4000-8000-000000000000' })
  check('another machine is refused', bad.status === 409 && bad.json.code === 'MACHINE_NOT_OPEN', bad)
  const c = await login(w, { ...newApp, shiftId: shift.id, machineId: ako520.id })
  check('signed in on AKO 520', !!c.json.accessToken, c.json)
  check('the shift is saved now', (await shiftNow()) === shift.id)
  const T = c.json.accessToken as string
  const v1 = await viscOf(w)
  check('AKO 520: viscosity tasks, the shift start ones Missed as before', open(v1).length === 1 && v1.some((x) => x.status === 'MISSED'), v1.map((x) => x.status))

  // ---------------------------------------------------------------- another pick before the first check
  const again = await login(w, { ...newApp, shiftId: shift.id })
  check('asked again until the first check, with the last machine', again.json.needsMachine === true && again.json.lastMachineId === ako520.id, again.json)
  const g = await login(w, { ...newApp, shiftId: shift.id, machineId: gallus.id })
  const G = g.json.accessToken as string
  const v2 = await viscOf(w)
  check('Gallus: no waiting viscosity task', open(v2).length === 0, v2.map((x) => x.status))
  await prepareChecks()
  check('and none is made', open(await viscOf(w)).length === 0)
  const list = (await post('/worker/checks/today', null, G, 'GET')).json as any[]
  check('Today page: Printing is there, open viscosity is not', list.some((x) => x.activityName === printing.name) && !list.some((x) => x.activityName === visc.name && x.status !== 'MISSED'), list.map((x) => [x.activityName, x.status]))

  const p1 = await due(w, printing.id)
  const s1 = await submit(G, p1.id, 'FGPO123', gallus.id)
  check('Gallus: no viscosity on the Printing form', !s1.form.parameters.some((p: any) => /viscosity/i.test(p.name)) && s1.form.parameters.length === 2, s1.form.parameters.map((p: any) => p.name))
  check('the form is on Gallus', s1.form.lockedMachine?.name === 'Gallus', s1.form.lockedMachine)
  check('Printing on Gallus is Completed', s1.status === 200 && s1.json.status === 'COMPLETED', s1.json)
  const rows1 = await db.select().from(qualityCheckValues).where(eq(qualityCheckValues.checkId, p1.id))
  check('viscosity is saved Not Applicable, with the machine reason', rows1.filter((r) => /viscosity/i.test(r.parameterName)).every((r) => r.notApplicable && r.naReason === 'Not used on this machine') && rows1.length === 4, rows1.map((r) => [r.parameterName, r.naReason]))
  const fixed = await login(w, { ...newApp, shiftId: shift.id })
  check('after the first check the machine is not asked again', !!fixed.json.accessToken && !fixed.json.needsMachine, fixed.json)

  // ---------------------------------------------------------------- Machine Change to AKO 520
  const [MC] = await db.select().from(leaveTypes).where(eq(leaveTypes.kind, 'MACHINE_CHANGE'))
  await db.insert(leaveRequests).values({ workerId: w.id, leaveTypeId: MC.id, startDate: dateKey(now), endDate: dateKey(now), days: 0, reason: 'test', status: 'APPROVED', affectsFrom: at(-1), affectsTo: end, decidedAt: new Date(), machineFromId: gallus.id, machineToId: ako520.id })
  const missedCount = (await viscOf(w)).filter((x) => x.status === 'MISSED').length
  await prepareChecks()
  const v3 = await viscOf(w)
  check('moved to AKO 520: a viscosity task from now', open(v3).length === 1 && +open(v3)[0].scheduledAt >= +at(-1), v3.map((x) => [x.status, x.scheduledAt]))
  check('nothing is Missed for the time on Gallus', v3.filter((x) => x.status === 'MISSED').length === missedCount)

  // ---------------------------------------------------------------- FGPO: as before
  const p2 = await due(w, printing.id)
  const noVisc = await submit(G, p2.id, 'FGPO123', ako520.id, {}, true)
  check('AKO 520 with FGPO: viscosity is needed', noVisc.status === 400 && /Viscosity/.test(noVisc.json.error ?? noVisc.json.message), noVisc.json)
  const s2 = await submit(G, p2.id, 'FGPO123', ako520.id)
  check('AKO 520 with FGPO and the reading: Completed', s2.status === 200 && s2.json.status === 'COMPLETED', s2.json)

  // ---------------------------------------------------------------- older app: as before
  const oldApp = await login(older, { shiftId: shift.id })
  check('an older app signs in without the machine', !!oldApp.json.accessToken, oldApp.json)
  const O = oldApp.json.accessToken as string
  check('and has viscosity tasks', open(await viscOf(older)).length === 1)
  const p3 = await due(older, printing.id)
  await submit(O, p3.id, 'FGPO5', gallus.id, {}, true)
  await prepareChecks()
  const oldV = await viscOf(older)
  check('its first check on Gallus takes the viscosity tasks away', open(oldV).length === 0 && !oldV.some((x) => x.status === 'MISSED'), oldV.map((x) => x.status))

  // ---------------------------------------------------------------- FGLA / FGSL
  const l = await login(label, { ...newApp, shiftId: shift.id, machineId: ako520.id })
  const L = l.json.accessToken as string
  const score = () => performanceOf(label.id, { from: new Date(+start - MINUTE), to: end } as never)
  const before = (await viscOf(label)).filter((x) => x.status === 'MISSED').length
  check('viscosity Missed since the shift start, before the item is known', before > 0)
  const p4 = await due(label, printing.id)
  const s4 = await submit(L, p4.id, 'FGLA77', ako520.id, {}, true)
  const viscForm = s4.form.parameters.find((p: any) => p.name === 'White Viscosity')
  check('the form carries White Viscosity with its FGLA / FGSL rule, no photo kept', viscForm?.skipItemCodes?.join() === 'FGLA,FGSL' && viscForm.skipKeepsPhoto === false, viscForm)
  check('Printing with FGLA, no viscosity photo: Completed', s4.status === 200 && s4.json.status === 'COMPLETED', s4.json)
  const v4 = await viscOf(label)
  check('its viscosity tasks go at once; none is Missed', open(v4).length === 0 && !v4.some((x) => x.status === 'MISSED') && v4.filter((x) => x.status === 'EXCUSED').length === before, v4.map((x) => x.status))
  const today = (await post('/worker/checks/today', null, L, 'GET')).json as any[]
  check('Today page shows no viscosity at all', !today.some((x) => x.activityName === visc.name), today.map((x) => [x.activityName, x.status]))

  const counts = async () => {
    const s = (await score()) as any
    return JSON.stringify([s.assigned, s.completed, s.missed, s.exceptions])
  }
  const was = await counts()
  const x1 = await due(label, visc.id)
  // The rule removes a waiting task at once, so it is submitted before the next look at the list.
  await db.update(qualityChecks).set({ status: 'IN_PROGRESS' }).where(eq(qualityChecks.id, x1.id))
  const e1 = await submit(L, x1.id, 'FGSL9', ako520.id, {}, true)
  check('viscosity check with FGSL and no photo: accepted, not counted', e1.status === 200 && e1.json.status === 'EXCUSED' && e1.json.notNeeded === true, e1.json)
  const x2 = await due(label, visc.id)
  await db.update(qualityChecks).set({ status: 'IN_PROGRESS' }).where(eq(qualityChecks.id, x2.id))
  const form = (await post(`/worker/checks/${x2.id}`, null, L, 'GET')).json
  const rule = form.exceptionReasonRules.find((r: any) => r.requiresJobDetails && !r.readingLabel && !r.requiresResult) ?? form.exceptionReasonRules.find((r: any) => !r.readingLabel && !r.requiresResult)
  const ex = new FormData()
  for (const [k, v] of Object.entries({ reason: rule.label, remark: 'test', itemCode: 'FGLA9', jobNo: 'PO-1', machineId: ako520.id })) ex.append(k, v)
  const e2 = await post(`/worker/checks/${x2.id}/exception`, ex, L)
  check('an exception on it with FGLA: no exception, not counted', e2.status === 200 && e2.json.status === 'EXCUSED' && (await db.select().from(checkExceptions).where(eq(checkExceptions.checkId, x2.id))).length === 0, e2.json)
  check('the score counts are unchanged', (await counts()) === was, [was, await counts()])
  const viscReason = form.exceptionReasonRules.find((r: any) => /viscosity/i.test(r.label))
  if (viscReason) {
    const p5 = await due(label, printing.id)
    const ex2 = new FormData()
    for (const [k, v] of Object.entries({ reason: viscReason.label, remark: 'test', itemCode: 'FGLA9', jobNo: 'PO-1', machineId: ako520.id, readingValue: '20', result: 'FAIL' })) ex2.append(k, v)
    const e3 = await post(`/worker/checks/${p5.id}/exception`, ex2, L)
    check('Printing: a White Viscosity exception on FGLA is refused', e3.status === 400 && /not needed/.test(JSON.stringify(e3.json)), e3.json)
  }
  await prepareChecks()
  check('still no viscosity task on FGLA', open(await viscOf(label)).length === 0)
  const p6 = await due(label, printing.id)
  const s6 = await submit(L, p6.id, 'FGPO8', ako520.id)
  const v6 = await viscOf(label)
  check('a pouch item again: a viscosity task from now, nothing Missed', s6.status === 200 && open(v6).length === 1 && +open(v6)[0].scheduledAt >= +at(-1) && !v6.some((x) => x.status === 'MISSED'), [s6.json?.message, v6.map((x) => x.status)])

  // ---------------------------------------------------------------- others
  const q = await login(qc, { ...newApp, shiftId: shift.id })
  check('a QC worker is not asked for a machine', !!q.json.accessToken, q.json)
  const SA = signTokens(sa, 'web').accessToken
  const cards = await post('/shifts/viscosity-machines', null, SA, 'GET')
  check('panel: five machines, two off', cards.json.length === 5 && cards.json.filter((m: any) => !m.viscosity).length === 2, cards.json)
  const put = await post('/shifts/viscosity-machines', { machineId: gallus.id, viscosity: true }, SA, 'PUT')
  check('panel: Gallus on again', put.status === 200 && put.json.find((m: any) => m.id === gallus.id).viscosity === true, put.json)
  await post('/shifts/viscosity-machines', { machineId: gallus.id, viscosity: false }, SA, 'PUT')
  check('panel: a worker cannot change it', (await post('/shifts/viscosity-machines', { machineId: gallus.id, viscosity: true }, L, 'PUT')).status >= 401)
} finally {
  const ids = [w.id, older.id, label.id, qc.id]
  const mineIds = (await db.select({ id: qualityChecks.id }).from(qualityChecks).where(inArray(qualityChecks.workerId, ids))).map((r) => r.id)
  if (mineIds.length) await db.delete(checkExceptions).where(inArray(checkExceptions.checkId, mineIds))
  await db.delete(schedules).where(inArray(schedules.workerId, ids)).catch(() => undefined)
  await db.update(users).set({ isActive: false }).where(inArray(users.id, ids))
  await db.update(shifts).set({ isActive: false }).where(inArray(shifts.id, [shift.id, oldShift.id]))
  server.close()
  console.log(`\n${passed} passed, ${failed} failed`)
  await pool.end()
  process.exit(failed ? 1 : 0)
}
