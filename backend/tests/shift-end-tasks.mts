/**
 * No task in the last 5 minutes of a shift (npm run test:shift-end-tasks): on a shift ending 20:30 a
 * task due at 20:25 is still created, one due at 20:26 or later is not. Needs an empty, migrated
 * database whose name ends in "_test", and refuses any other database.
 *
 *   1. Create an empty pouchwale_quality_shiftend_test and run npm run db:migrate on it.
 *   2. DATABASE_URL=.../pouchwale_quality_shiftend_test PUSH_DISABLED=1 npm run test:shift-end-tasks
 *   3. Drop it.
 */
import { eq } from 'drizzle-orm'
import { db, pool } from '../src/db/client'
import { activities, qualityChecks, schedules, shifts, users } from '../src/db/schema'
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

const states = await dayStates(addDays(new Date(), 2), parseDateKey('2026-12-31'))
const open = states.find((s) => !s.closed)?.date
if (!open) {
  console.error('Needs an open day before 2027.')
  process.exit(2)
}
const at = (hhmm: string) => atTime(parseDateKey(open), hhmm)

const [activity] = await db.insert(activities).values({ name: 'End check', code: 'T-END' }).returning()
const [shift] = await db.insert(shifts).values({ name: 'Shift E2E', code: 'T-END', startTime: '08:30', endTime: '20:30', graceMinutes: 10 }).returning()

let n = 0
/** A worker on a 15-minute schedule whose last task was done at `doneAt`: the next one is planned at `planAt`. */
async function nextAfter(doneAt: string, planAt: string) {
  n++
  const [worker] = await db
    .insert(users)
    .values({ employeeId: `T-E${n}`, name: `T-E${n}`, passwordHash: await hashPassword('test-pass'), role: 'WORKER', shiftId: shift.id })
    .returning()
  const [schedule] = await db
    .insert(schedules)
    .values({ activityId: activity.id, shiftId: shift.id, workerId: worker.id, intervalMinutes: 15, startTime: '08:30', endTime: '20:30', updatedAt: at('08:00') })
    .returning()
  await db.insert(qualityChecks).values({
    code: `QC-END-${n}`,
    scheduleId: schedule.id,
    activityId: activity.id,
    workerId: worker.id,
    shiftId: shift.id,
    scheduledAt: at(doneAt),
    windowEndsAt: new Date(at(doneAt).getTime() + 10 * 60_000),
    submittedAt: at(doneAt),
    status: 'COMPLETED',
    module: 'IPQC'
  } as typeof qualityChecks.$inferInsert)
  const rows = (await planChecks(at(planAt))).filter((c) => c.scheduleId === schedule.id)
  return rows.find((c) => +(c.scheduledAt as Date) < +addDays(parseDateKey(open), 1))?.scheduledAt as Date | undefined
}
const hm = (d?: Date) => (d ? d.toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }) : null)

try {
  check('done 20:05: the 20:20 task is created', hm(await nextAfter('20:05', '20:06')) === '20:20')
  check('done 20:10: the 20:25 task is created (5 minutes left)', hm(await nextAfter('20:10', '20:11')) === '20:25')
  const late = await nextAfter('20:11', '20:12')
  check('done 20:11: no 20:26 task', !late, hm(late))
  const last = await nextAfter('20:14', '20:15')
  check('done 20:14: no 20:29 task', !last, hm(last))
  check('mid-shift tasks are unchanged (done 12:00: next 12:15)', hm(await nextAfter('12:00', '12:01')) === '12:15')

  // A check type with its own grace (Lamination GSM: 15 minutes) instead of the shift's 10.
  const windowOf = async () => {
    const [w] = await db.select().from(users).where(eq(users.employeeId, `T-E${n}`))
    const rows = (await planChecks(at('12:01'))).filter((c) => c.workerId === w.id)
    const c = rows.find((r) => hm(r.scheduledAt as Date) === '12:15')!
    return Math.round(((c.windowEndsAt as Date).getTime() - (c.scheduledAt as Date).getTime()) / 60_000)
  }
  await nextAfter('12:00', '12:01')
  check('a check type without its own grace keeps the shift grace (10 min)', (await windowOf()) === 10)
  await db.update(activities).set({ scheduleGraceMinutes: 15 }).where(eq(activities.id, activity.id))
  check('a check type with its own grace gets it (15 min)', (await windowOf()) === 15)
  await db.update(activities).set({ scheduleGraceMinutes: null }).where(eq(activities.id, activity.id))
} finally {
  await db.delete(qualityChecks)
  await db.delete(schedules)
  await db.delete(users).where(eq(users.role, 'WORKER'))
  await db.delete(activities).where(eq(activities.id, activity.id))
  await db.delete(shifts).where(eq(shifts.id, shift.id))
  console.log(`\n${passed} passed, ${failed} failed`)
  await pool.end()
  process.exit(failed ? 1 : 0)
}
