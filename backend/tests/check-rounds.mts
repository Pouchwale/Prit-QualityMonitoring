/**
 * Rounds (npm run test:check-rounds, services/rounds.ts): Pouch and Lamination checks over all their
 * machines are one task. Needs an empty, migrated database whose name ends in "_test", and refuses
 * any other database.
 *
 *   1. Create an empty pouchwale_quality_rounds_test and run npm run db:migrate on it.
 *   2. DATABASE_URL=.../pouchwale_quality_rounds_test PUSH_DISABLED=1 npm run test:check-rounds
 *   3. Drop it.
 */
import { and, eq, inArray, lt } from 'drizzle-orm'
import { db, pool } from '../src/db/client'
import { activities, machines, plantClosures, pushTokens, qualityChecks, schedules, shifts, users } from '../src/db/schema'
import { hashPassword } from '../src/lib/auth'
import { addDays, atTime, dateKey, parseDateKey } from '../src/lib/time'
import { allStreaks } from '../src/services/awards'
import { planChecks } from '../src/services/checkGenerator'
import { missedTasksReport } from '../src/services/missedTasksReport'
import { hourlyChecks, performanceOf, roundList, workerPerformance } from '../src/services/performance'
import { notifyDueChecks } from '../src/services/notifications'
import { dayStates } from '../src/services/plantCalendar'
import { scoreReport } from '../src/services/scoreSummaryReport'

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

// The newest open day before today: its checks are in the past, so the scores count them.
const states = await dayStates(addDays(new Date(), -14), addDays(new Date(), -1))
const day = states.filter((s) => !s.closed).at(-1)?.date
if (!day) {
  console.error('Needs an open day in the last two weeks.')
  process.exit(2)
}
const at = (hhmm: string) => atTime(parseDateKey(day), hhmm)
const hm = (d: Date) => `${String(Math.floor((d.getTime() - at('00:00').getTime()) / 3_600_000)).padStart(2, '0')}:${String(((d.getTime() - at('00:00').getTime()) / 60_000) % 60).padStart(2, '0')}`

const [shift] = await db.insert(shifts).values({ name: 'Shift T', code: 'T-RD', startTime: '08:30', endTime: '20:30', graceMinutes: 30 }).returning()
const early = at('00:00')
const makeActivity = async (name: string, roundGroup: string | null) =>
  (await db.insert(activities).values({ name, code: `T-${name}`, roundGroup, roundsFrom: roundGroup ? early : null }).returning())[0]
const pouch = await makeActivity('T Pouch', 'Pouch')
const gsm = await makeActivity('T GSM', 'Lamination')
const treat = await makeActivity('T Treatment', 'Lamination')
const visc = await makeActivity('T Viscosity', 'Lamination')
const plain = await makeActivity('T Printing', null)
const ms = await db
  .insert(machines)
  .values([...['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7'], 'L1', 'L2', 'L3', 'X1'].map((n) => ({ name: n, code: `T-${n}` })))
  .returning()
const id = (n: string) => ms.find((m) => m.name === n)!.id
const makeWorker = async (n: string) =>
  (await db.insert(users).values({ employeeId: `T-${n}`, name: `T ${n}`, passwordHash: await hashPassword('test-pass'), role: 'WORKER', shiftId: shift.id }).returning())[0]
const [pw, lw, xw] = [await makeWorker('Pouch'), await makeWorker('Lam'), await makeWorker('Print')]
const makeSchedule = async (activityId: string, workerId: string, machine: string, intervalMinutes: number) =>
  (
    await db
      .insert(schedules)
      .values({ activityId, workerId, machineId: id(machine), shiftId: shift.id, intervalMinutes, startTime: '08:30', endTime: '20:30', updatedAt: at('07:00') })
      .returning()
  )[0]
const pouchSchedules = await Promise.all(['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7'].map((m) => makeSchedule(pouch.id, pw.id, m, 30)))
const lamSchedules = [
  ...(await Promise.all(['L1', 'L2', 'L3'].map((m) => makeSchedule(gsm.id, lw.id, m, 120)))),
  ...(await Promise.all(['L1', 'L2', 'L3'].map((m) => makeSchedule(treat.id, lw.id, m, 60)))),
  ...(await Promise.all(['L1', 'L2'].map((m) => makeSchedule(visc.id, lw.id, m, 60))))
]
const plainSchedule = await makeSchedule(plain.id, xw.id, 'X1', 60)
const mine = [...pouchSchedules, ...lamSchedules, plainSchedule].map((s) => s.id)

const OPEN = ['PENDING', 'DUE'] as const
const openOf = (ids: string[]) => db.select().from(qualityChecks).where(and(inArray(qualityChecks.scheduleId, ids), inArray(qualityChecks.status, [...OPEN])))
/** One scheduler minute: open checks past their window are missed, the next ones are created. */
async function tick(now: Date) {
  for (const c of await openOf(mine)) if (c.windowEndsAt < now) await db.update(qualityChecks).set({ status: 'MISSED' }).where(eq(qualityChecks.id, c.id))
  const rows = (await planChecks(now)).filter((c) => mine.includes(c.scheduleId!))
  if (rows.length) await db.insert(qualityChecks).values(rows).onConflictDoNothing()
}
// The last tick already planned the next day's first round: only this day's checks.
const allOf = (workerId: string) => db.select().from(qualityChecks).where(and(eq(qualityChecks.workerId, workerId), lt(qualityChecks.scheduledAt, at('20:30'))))
const rounds = (list: { roundKey: string | null }[]) => {
  const m = new Map<string, number>()
  for (const c of list) m.set(c.roundKey ?? 'none', (m.get(c.roundKey ?? 'none') ?? 0) + 1)
  return m
}

try {
  // The whole shift, minute 1 of every 5: machine i is submitted i * 3 minutes into the round.
  // Round 2 (09:00): machine P7 is never done. Round 3: all exceptions. Lamination 10:30: L3 GSM missed.
  for (let t = at('08:31').getTime(); t <= at('20:29').getTime(); t += 5 * 60_000) {
    const now = new Date(t)
    await tick(now)
    const open = (await openOf(mine)).filter((c) => c.scheduledAt <= now)
    for (const c of open) {
      const i = mine.indexOf(c.scheduleId!)
      const slot = hm(c.scheduledAt)
      if (c.workerId === pw.id && slot === '09:00' && i === 6) continue
      if (c.workerId === lw.id && slot === '10:30' && c.activityId === gsm.id && c.machineId === id('L3')) continue
      if (now.getTime() < c.scheduledAt.getTime() + (i % 7) * 3 * 60_000) continue
      const exception = (c.workerId === pw.id && slot === '09:30') || (c.workerId === pw.id && slot === '10:00' && i === 0)
      await db.update(qualityChecks).set({ status: exception ? 'EXCEPTION' : 'COMPLETED', submittedAt: now }).where(eq(qualityChecks.id, c.id))
    }
    if (open.length) await tick(new Date(now.getTime() + 1000))
  }
  await tick(at('20:40'))

  const p = await allOf(pw.id)
  const pr = rounds(p)
  check('Pouch: 24 rounds in a 12-hour shift', pr.size === 24, pr.size)
  check('Pouch: every round has all 7 machines', [...pr.values()].every((n) => n === 7), [...pr.entries()])
  check('Pouch: rounds stay on 08:30, 09:00, ... however late the machines were done', p.every((c) => /:(00|30)$/.test(hm(c.scheduledAt))))
  check('Pouch: no check without a round', !pr.has('none'))
  const l = await allOf(lw.id)
  const lr = rounds(l)
  check('Lamination: 12 rounds in a 12-hour shift', lr.size === 12, lr.size)
  check('Lamination: 8 checks with GSM, 5 without, alternating', [...lr.entries()].sort().every(([, n], i) => n === (i % 2 ? 5 : 8)), [...lr.entries()].sort())
  const x = await allOf(xw.id)
  check('Printing: not grouped, no round key', x.length > 0 && x.every((c) => c.roundKey === null))

  const range = { from: parseDateKey(day), to: addDays(parseDateKey(day), 1) }
  const perf = await workerPerformance(range)
  const pp = perf.workers.find((w) => w.workerId === pw.id)!
  check('Score: 24 tasks, 1 missed (one machine of seven), 23 done', pp.assigned === 24 && pp.missed === 1 && pp.completed + pp.exceptions === 23, pp)
  check('Score: a round with every machine an exception is 1 exception; one with some is completed', pp.exceptions === 1 && pp.completed === 22, pp)
  check('Score: -5 for 23 of 24', pp.score === -5, pp.score)
  const lp = perf.workers.find((w) => w.workerId === lw.id)!
  check('Lamination score: 12 tasks, 1 missed (only GSM of L3)', lp.assigned === 12 && lp.missed === 1 && lp.completed === 11, lp)
  const xp = perf.workers.find((w) => w.workerId === xw.id)!
  check('Printing score: one task per check, as before', xp.assigned === x.length, [xp, x.length])

  const report = await scoreReport(range.from, range.to, { workerIds: [pw.id], details: true })
  const rw = report.workers.find((w) => w.workerId === pw.id)!
  check('Score report: the same counts', rw.assigned === 24 && rw.missed === 1 && rw.score === -5, [rw.assigned, rw.missed, rw.score])
  const miss = rw.missedTasks?.[0]!
  check('Score report: the missed round names the machine', miss.task === 'Pouch round' && miss.machine === 'P7', miss)
  const member = (await missedTasksReport(range.from, range.to)).find((m) => m.employeeId === 'T-Pouch')!
  check('Missed tasks email: one missed round, never late', member.missed === 1 && member.late === 0 && member.entries.length === 1 && member.entries[0].machine === 'P7', member)
  const hours = (await hourlyChecks(range.from)).workers.find((w) => w.workerId === pw.id)!
  check('Hour strip: 24 tasks', hours.hours.reduce((n, h) => n + h.done + h.missed + h.open, 0) === 24 && hours.hours.reduce((n, h) => n + h.missed, 0) === 1, hours.hours)
  const list = (await roundList(range)).filter((r) => r.workerId === pw.id)
  const bad = list.filter((r) => r.state === 'MISSED')
  check('Rounds list: 24 lines, one missed: P7', list.length === 24 && bad.length === 1 && bad[0].machines.filter((m) => m.state === 'MISSED').map((m) => m.name).join() === 'P7', bad)
  const lam = (await roundList(range)).filter((r) => r.workerId === lw.id && r.state === 'MISSED')
  check('Rounds list: Lamination shows 3 machines, L3 missed', lam.length === 1 && lam[0].machines.length === 3 && lam[0].machines.find((m) => m.state === 'MISSED')?.name === 'L3', lam)
  const only = await performanceOf(pw.id, { ...range, machineId: [id('P1')] })
  check('Machine filter: P1 alone was never missed', only.assigned === 24 && only.missed === 0, only)

  // Excused checks are left out; the round is judged on the others.
  const [seventh] = p.filter((c) => c.status === 'MISSED')
  await db.update(qualityChecks).set({ status: 'EXCUSED' }).where(eq(qualityChecks.id, seventh.id))
  const excused = await performanceOf(pw.id, range)
  check('Excused machine: the round counts as done', excused.missed === 0 && excused.assigned === 24, excused)
  await db.update(qualityChecks).set({ status: 'MISSED' }).where(eq(qualityChecks.id, seventh.id))

  // History: checks from before rounds have no key and count one by one.
  await db.update(qualityChecks).set({ roundKey: null }).where(eq(qualityChecks.workerId, pw.id))
  const old = await performanceOf(pw.id, range)
  check('Old checks (no round) count one by one', old.assigned === 168 && old.missed === 1, old)
  await allStreaks(null)
  check('Streaks and awards run', true)

  // Rounds start with the first shift after they are switched on, never in the middle of one.
  await db.delete(qualityChecks).where(inArray(qualityChecks.scheduleId, mine))
  await db.update(activities).set({ roundsFrom: at('10:00') }).where(eq(activities.id, pouch.id))
  await tick(at('12:01'))
  const mid = await openOf(pouchSchedules.map((s) => s.id))
  check('Switched on mid-shift: this shift keeps single checks', mid.length === 7 && mid.every((c) => c.roundKey === null), mid.length)

  // One alert per round. Nothing leaves this computer: every request is answered here.
  delete process.env.PUSH_DISABLED
  const sent: { to: string; title: string; body: string; data: Record<string, unknown> }[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    const list = JSON.parse(String(init?.body ?? '[]'))
    if (Array.isArray(list) && list[0]?.to) sent.push(...list)
    return new Response(JSON.stringify({ data: (Array.isArray(list) ? list : []).map(() => ({ status: 'ok', id: 'x' })) }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  try {
    await db.delete(qualityChecks).where(inArray(qualityChecks.scheduleId, mine))
    // No alerts on a closed day: today is a working day, whatever weekday the test runs on.
    await db.insert(plantClosures).values({ date: dateKey(new Date()), type: 'WORKING' }).onConflictDoUpdate({ target: plantClosures.date, set: { type: 'WORKING' } })
    await db.insert(pushTokens).values([
      { userId: pw.id, token: 'ExponentPushToken[test-pouch]' },
      { userId: lw.id, token: 'ExponentPushToken[test-lam]' }
    ])
    // Whatever time the test runs at, the round is due now; its machine is running (shift checks only).
    const dueAt = new Date(Date.now() - 60_000)
    const make = (workerId: string, activityId: string, machine: string, key: string | null) => ({
      code: `T-AL-${Math.random().toString(36).slice(2, 10)}`,
      workerId,
      activityId,
      machineId: id(machine),
      scheduledAt: dueAt,
      windowEndsAt: new Date(dueAt.getTime() + 30 * 60_000),
      status: 'DUE' as const,
      module: 'QC' as const,
      roundKey: key
    })
    const pk = `Pouch|${dueAt.toISOString()}`
    const lk = `Lamination|${dueAt.toISOString()}`
    // Six machines at first: the seventh's last check is only just missed.
    await db.insert(qualityChecks).values([
      ...['P1', 'P2', 'P3', 'P4', 'P5', 'P6'].map((m) => make(pw.id, pouch.id, m, pk)),
      ...['L1', 'L2', 'L3'].flatMap((m) => [make(lw.id, gsm.id, m, lk), make(lw.id, treat.id, m, lk)])
    ])
    await notifyDueChecks()
    const pouchSent = sent.filter((m) => m.to.includes('test-pouch'))
    const lamSent = sent.filter((m) => m.to.includes('test-lam'))
    check('Alerts: one for the Pouch round, one for the Lamination round', pouchSent.length === 1 && lamSent.length === 1, sent.map((m) => m.title))
    check('Alert text: Pouch round, 6 machines', pouchSent[0]?.title === 'Pouch round is due' && /^6 machines\. Finish by /.test(pouchSent[0]?.body), pouchSent[0])
    check('Alert text: Lamination counts machines, not checks', /^3 machines\. /.test(lamSent[0]?.body ?? ''), lamSent[0])
    check('Alert carries a check for the app to open', typeof pouchSent[0]?.data?.checkId === 'string', pouchSent[0]?.data)
    await db.insert(qualityChecks).values(make(pw.id, pouch.id, 'P7', pk))
    await notifyDueChecks()
    check('A machine that joins the round later makes no second alert', sent.length === 2, sent.length)
    await db.insert(qualityChecks).values(make(pw.id, plain.id, 'X1', null))
    await notifyDueChecks()
    check('A check outside rounds is alerted as before', sent.length === 3 && sent[2].title === 'Quality check due', sent[2])
  } finally {
    globalThis.fetch = realFetch
    process.env.PUSH_DISABLED = '1'
  }
  console.log(`day ${day} (${dateKey(new Date())})`)
} finally {
  await pool.end()
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
