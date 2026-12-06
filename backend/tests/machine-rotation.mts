/**
 * Machine rotation (npm run test:machine-rotation, schedules.machine_rotation): each task of a
 * rotating schedule gets the next machine of the list, a machine switched off is skipped, and two
 * workers never hold the same machine at once. Needs an empty, migrated database whose name ends in
 * "_test", and refuses any other database.
 *
 *   1. Create an empty pouchwale_quality_rotation_test and run npm run db:migrate on it.
 *   2. DATABASE_URL=.../pouchwale_quality_rotation_test PUSH_DISABLED=1 npm run test:machine-rotation
 *   3. Drop it.
 */
import { and, eq, inArray } from 'drizzle-orm'
import { db, pool } from '../src/db/client'
import { activities, machines, qualityChecks, schedules, shifts, users } from '../src/db/schema'
import { hashPassword } from '../src/lib/auth'
import { addDays, atTime, parseDateKey } from '../src/lib/time'
import { planChecks } from '../src/services/checkGenerator'
import { dayStates } from '../src/services/plantCalendar'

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

// An open working day (no weekly off, holiday or shutdown).
const states = await dayStates(addDays(new Date(), 2), parseDateKey('2026-12-31'))
const open = states.find((s) => !s.closed)?.date
if (!open) {
  console.error('Needs an open day before 2027.')
  process.exit(2)
}
const at = (hhmm: string) => atTime(parseDateKey(open), hhmm)

const [activity] = await db.insert(activities).values({ name: 'Rotation check', code: 'T-ROT' }).returning()
const [shift] = await db.insert(shifts).values({ name: 'Shift R', code: 'T-R', startTime: '08:30', endTime: '20:30', graceMinutes: 10 }).returning()
const ms = await db
  .insert(machines)
  .values(['M1', 'M2', 'M3', 'M4'].map((n) => ({ name: n, code: `T-${n}` })))
  .returning()
const name = new Map(ms.map((m) => [m.id, m.name]))
const [M1, M2, M3, M4] = ms.map((m) => m.id)

const workers = []
for (const n of [1, 2]) {
  const [worker] = await db
    .insert(users)
    .values({ employeeId: `T-R${n}`, name: `T-R${n}`, passwordHash: await hashPassword('test-pass'), role: 'WORKER', shiftId: shift.id })
    .returning()
  const [schedule] = await db
    .insert(schedules)
    .values({
      activityId: activity.id,
      shiftId: shift.id,
      workerId: worker.id,
      intervalMinutes: 15,
      startTime: shift.startTime,
      endTime: shift.endTime,
      machineRotation: [M1, M2, M3, M4],
      updatedAt: at('08:00')
    })
    .returning()
  workers.push({ worker, schedule })
}
const ids = workers.map((w) => w.schedule.id)

/** Creates the next tasks as the scheduler does. */
async function generate(now: Date) {
  const rows = (await planChecks(now)).filter((c) => ids.includes(c.scheduleId!))
  if (rows.length) await db.insert(qualityChecks).values(rows).onConflictDoNothing()
}
const openTasks = () =>
  db.select().from(qualityChecks).where(and(inArray(qualityChecks.scheduleId, ids), inArray(qualityChecks.status, ['PENDING', 'DUE'])))
const openOf = async (i: number) => (await openTasks()).find((t) => t.scheduleId === ids[i])!

try {
  await generate(at('08:31'))
  let [a, b] = [await openOf(0), await openOf(1)]
  check('both workers get a machine', !!a?.machineId && !!b?.machineId, [a?.machineId, b?.machineId])
  check('the first tasks are spread out: M1 and M3', [a.machineId, b.machineId].sort().join() === [M1, M3].sort().join(), [name.get(a.machineId!), name.get(b.machineId!)])

  // A run of the day: each worker in turn does its task (completed or exception), the next comes.
  const seen: string[][] = [[name.get(a.machineId!)!], [name.get(b.machineId!)!]]
  let clash = false
  let repeat = false
  let t = at('08:31')
  for (let round = 0; round < 10; round++) {
    for (const i of [0, 1]) {
      const task = await openOf(i)
      t = new Date(Math.max(t.getTime(), task.scheduledAt.getTime()) + 60_000)
      await db
        .update(qualityChecks)
        .set(round % 3 === 2 ? { status: 'EXCEPTION', submittedAt: t } : { status: 'COMPLETED', submittedAt: t })
        .where(eq(qualityChecks.id, task.id))
      await generate(new Date(t.getTime() + 1000))
      const next = await openOf(i)
      if (!next) continue
      if (next.machineId === task.machineId) repeat = true
      const other = await openOf(1 - i)
      if (other && other.machineId === next.machineId) clash = true
      seen[i].push(name.get(next.machineId!)!)
    }
    // Jump on to the next due time so the tasks keep coming.
    const due = (await openTasks()).map((x) => x.scheduledAt.getTime())
    t = new Date(Math.max(t.getTime(), Math.min(...due)))
  }
  console.log('  worker 1:', seen[0].join(' '))
  console.log('  worker 2:', seen[1].join(' '))
  check('two workers never hold the same machine at once', !clash)
  check('a worker never gets the same machine twice in a row', !repeat)
  const inOrder = (s: string[]) => s.every((m, k) => k === 0 || +m.slice(1) === (+s[k - 1].slice(1) % 4) + 1)
  check('each worker goes down the list in order, every machine in turn', seen.every(inOrder), seen)

  // A machine switched off in Machines is left out.
  await db.update(machines).set({ isActive: false }).where(eq(machines.id, M3))
  const before = [seen[0].length, seen[1].length]
  for (let k = 0; k < 6; k++) {
    for (const i of [0, 1]) {
      const task = await openOf(i)
      t = new Date(Math.max(t.getTime(), task.scheduledAt.getTime()) + 60_000)
      await db.update(qualityChecks).set({ status: 'COMPLETED', submittedAt: t }).where(eq(qualityChecks.id, task.id))
      await generate(new Date(t.getTime() + 1000))
      const next = await openOf(i)
      if (next) seen[i].push(name.get(next.machineId!)!)
    }
  }
  const after = [...seen[0].slice(before[0]), ...seen[1].slice(before[1])]
  check('a switched-off machine is not handed out', after.length > 4 && !after.includes('M3'), after)

  // A schedule without a rotation still leaves the machine to the worker.
  await db.update(schedules).set({ machineRotation: null }).where(eq(schedules.id, ids[0]))
  const plain = await openOf(0)
  await db.update(qualityChecks).set({ status: 'COMPLETED', submittedAt: new Date(plain.scheduledAt.getTime() + 60_000) }).where(eq(qualityChecks.id, plain.id))
  await generate(new Date(plain.scheduledAt.getTime() + 61_000))
  check('without a rotation the task has no machine', (await openOf(0))?.machineId === null)
  void M4
} finally {
  await db.delete(qualityChecks)
  await db.delete(schedules)
  await db.delete(users).where(eq(users.role, 'WORKER'))
  await db.delete(machines).where(inArray(machines.code, ['T-M1', 'T-M2', 'T-M3', 'T-M4']))
  await db.delete(activities).where(eq(activities.id, activity.id))
  await db.delete(shifts).where(eq(shifts.code, 'T-R'))
  console.log(`\n${passed} passed, ${failed} failed`)
  await pool.end()
  process.exit(failed ? 1 : 0)
}
