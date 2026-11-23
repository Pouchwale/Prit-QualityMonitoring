/**
 * Choosing a shift at worker sign-in, and checks continuing without a sign-in (npm run test:shift-choice).
 * Builds its own small data set, so it needs only an empty, migrated database whose name ends in
 * "_test". It runs the API in this process, with no scheduler, and refuses any other database.
 *
 *   1. Create an empty pouchwale_quality_shiftchoice_test and run npm run db:migrate on it.
 *   2. DATABASE_URL=.../pouchwale_quality_shiftchoice_test PUSH_DISABLED=1 npm run test:shift-choice
 *   3. Drop it.
 */
import type { AddressInfo } from 'node:net'
import { and, eq } from 'drizzle-orm'
import { createApp } from '../src/app'
import { db, pool } from '../src/db/client'
import { activities, auditLogs, qualityChecks, schedules, shiftChangeRequests, shifts, users } from '../src/db/schema'
import { hashPassword } from '../src/lib/auth'
import { dateKey, minutesOfDay } from '../src/lib/time'
import { planChecks } from '../src/services/checkGenerator'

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

const HOUR = 3_600_000
const now = Date.now()
const hhmm = (at: number) => {
  const m = minutesOfDay(new Date(at))
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}
const addShift = async (code: string, from: number, to: number) => {
  const [row] = await db
    .insert(shifts)
    .values({ name: `Shift ${code}`, code: `T-${code}`, startTime: hhmm(now + from * HOUR), endTime: hhmm(now + to * HOUR) })
    .returning()
  return row
}

const own = await addShift('OWN', -1, 3)
const other = await addShift('OTHER', -2, 2)
const soon = await addShift('SOON', 0.5, 6)
const closed = await addShift('CLOSED', 5, 7)
const [inactive] = await db
  .insert(shifts)
  .values({ name: 'Shift INACTIVE', code: 'T-INACTIVE', startTime: hhmm(now - HOUR), endTime: hhmm(now + HOUR), isActive: false })
  .returning()

const passwordHash = await hashPassword('test-pass')
const addUser = async (employeeId: string, role: 'WORKER' | 'MANAGER', shiftId: string | null) => {
  const [row] = await db.insert(users).values({ employeeId, name: employeeId, passwordHash, role, shiftId }).returning()
  return row
}
const worker = await addUser('T-WORKER', 'WORKER', own.id)
const planned = await addUser('T-PLANNED', 'WORKER', own.id)
const future = await addUser('T-FUTURE', 'WORKER', own.id)
const offShift = await addUser('T-OFFSHIFT', 'WORKER', closed.id)
const manager = await addUser('T-MANAGER', 'MANAGER', null)

const [activity] = await db.insert(activities).values({ name: 'Test check', code: 'T-CHECK' }).returning()
const [schedule] = await db
  .insert(schedules)
  .values({ activityId: activity.id, shiftId: own.id, workerId: worker.id, intervalMinutes: 60, startTime: own.startTime, endTime: own.endTime })
  .returning()
const [upcoming] = await db
  .insert(qualityChecks)
  .values({
    code: 'QC-TEST-UPCOMING',
    scheduleId: schedule.id,
    activityId: activity.id,
    shiftId: own.id,
    workerId: worker.id,
    scheduledAt: new Date(now + HOUR),
    windowEndsAt: new Date(now + 2 * HOUR),
    status: 'PENDING',
    module: 'IPQC'
  } as typeof qualityChecks.$inferInsert)
  .returning()

const server = createApp().listen(0)
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/auth/login`
const login = async (employeeId: string, extra: Record<string, unknown> = {}, password = 'test-pass') => {
  const res = await fetch(base, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeId, password, app: 'mobile', ...extra })
  })
  return { status: res.status, json: (await res.json().catch(() => null)) as any }
}
const shiftOf = async (id: string) => (await db.select({ shiftId: users.shiftId }).from(users).where(eq(users.id, id)))[0].shiftId
const choiceAudits = async (id: string) =>
  (await db.select().from(auditLogs).where(and(eq(auditLogs.action, 'SELECT_SHIFT_AT_LOGIN'), eq(auditLogs.entityId, id)))).length

try {
  const wrong = await login(worker.employeeId, { askShift: true }, 'wrong')
  check('wrong password gets no shift list', wrong.status === 401 && !wrong.json?.shifts, wrong)

  const prompt = await login(worker.employeeId, { askShift: true })
  const offered = (prompt.json?.shifts ?? []).map((s: { id: string }) => s.id)
  check('right password asks for a shift', prompt.status === 200 && prompt.json?.needsShift === true, prompt)
  check('the picker step gives no sign-in tokens', !prompt.json?.accessToken && !prompt.json?.refreshToken)
  const openIds = (prompt.json?.shifts ?? []).filter((s: { isOpen: boolean }) => s.isOpen).map((s: { id: string }) => s.id)
  check('every active shift is selectable, including one hours away', [own.id, other.id, soon.id, closed.id].every((id) => openIds.includes(id)) && openIds.length === offered.length, openIds)
  check('an inactive shift is not offered', !offered.includes(inactive.id), offered)
  const offeredNames = (prompt.json?.shifts ?? []).map((s: { name: string }) => s.name)
  check('shifts are listed by name', offeredNames.join() === [...offeredNames].sort().join(), offeredNames)
  check('the last shift is marked', prompt.json?.currentShiftId === own.id, prompt.json?.currentShiftId)

  const oldApp = await login(worker.employeeId)
  check('an older app signs in on the worker shift', oldApp.status === 200 && !!oldApp.json?.accessToken, oldApp.status)
  check('an older app changes nothing', (await shiftOf(worker.id)) === own.id)

  const same = await login(worker.employeeId, { shiftId: own.id })
  check('choosing the same shift signs in', same.status === 200 && !!same.json?.accessToken, same.status)
  check('choosing the same shift records no change', (await choiceAudits(worker.id)) === 0)

  const refused = await login(worker.employeeId, { shiftId: inactive.id })
  check('an inactive shift is refused', refused.status === 409 && refused.json?.code === 'SHIFT_NOT_OPEN', refused)
  check('a refused choice changes nothing', (await shiftOf(worker.id)) === own.id)

  const later = await login(future.employeeId, { shiftId: closed.id })
  check('a shift hours away can be chosen', later.status === 200 && !!later.json?.accessToken, later)
  check('that shift is saved on the account', (await shiftOf(future.id)) === closed.id)
  const laterEnds = new Date(later.json?.user?.sessionEndsAt ?? 0).getTime()
  check('the session lasts until that shift ends', Math.abs(laterEnds - (now + 7 * HOUR)) <= 2 * 60_000, later.json?.user?.sessionEndsAt)

  const offPrompt = await login(offShift.employeeId, { askShift: true })
  check('a worker between shifts still gets the picker', offPrompt.status === 200 && offPrompt.json?.needsShift === true, offPrompt.status)
  const offOldApp = await login(offShift.employeeId)
  check('an older app between shifts still waits for the shift', offOldApp.status === 403 && offOldApp.json?.code === 'SHIFT_NOT_STARTED', offOldApp.status)

  const chosen = await login(worker.employeeId, { shiftId: soon.id })
  check('choosing another shift signs in', chosen.status === 200 && !!chosen.json?.accessToken, chosen)
  check('the profile shows the chosen shift', chosen.json?.user?.shiftName === soon.name, chosen.json?.user?.shiftName)
  const endsAt = new Date(chosen.json?.user?.sessionEndsAt ?? 0).getTime()
  check('the session ends with the chosen shift', Math.abs(endsAt - (now + 6 * HOUR)) <= 2 * 60_000, chosen.json?.user?.sessionEndsAt)
  check('the chosen shift is saved on the account', (await shiftOf(worker.id)) === soon.id)
  const [moved] = await db.select().from(schedules).where(eq(schedules.id, schedule.id))
  check('the schedule moved to the chosen shift', moved.shiftId === soon.id && moved.startTime === soon.startTime && moved.endTime === soon.endTime, moved)
  const left = await db.select().from(qualityChecks).where(eq(qualityChecks.id, upcoming.id))
  check('upcoming checks of the old shift are removed', left.length === 0)
  check('the change is in the audit log', (await choiceAudits(worker.id)) === 1)

  // The worker does not sign in again: nothing else happens, and checks still come from the last shift.
  const inAnHour = new Date(now + HOUR)
  const plannedChecks = (await planChecks(inAnHour, { ignoreOpen: true })).filter((c) => c.scheduleId === schedule.id)
  check('without a sign-in, a check is still created for the worker', plannedChecks.length > 0 && plannedChecks[0].workerId === worker.id, plannedChecks.length)
  check('that check follows the last chosen shift', plannedChecks[0]?.shiftId === soon.id, plannedChecks[0]?.shiftId)

  const today = dateKey(new Date(now))
  await db.insert(shiftChangeRequests).values({
    workerId: planned.id,
    currentShiftId: own.id,
    requestedShiftId: other.id,
    startDate: today,
    endDate: today,
    reason: 'test',
    status: 'APPROVED'
  })
  const approved = await login(planned.employeeId, { askShift: true })
  check('an approved shift change skips the picker', approved.status === 200 && !approved.json?.needsShift && !!approved.json?.accessToken, approved)
  const forced = await login(planned.employeeId, { shiftId: soon.id })
  check('an approved shift change cannot be overwritten', forced.status === 200 && (await shiftOf(planned.id)) === own.id, forced.status)

  const staff = await login(manager.employeeId, { askShift: true })
  check('staff are not asked for a shift', staff.status === 200 && !staff.json?.needsShift && !!staff.json?.accessToken, staff.status)
} finally {
  server.close()
  await pool.end()
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
