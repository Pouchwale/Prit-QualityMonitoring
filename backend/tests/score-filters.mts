/**
 * The Worker Performance filters on the overall and the weekly scores and the weekly Excel file
 * (npm run test:score-filters, services/performance.ts): each filter, several together, nothing
 * changed without one, and a Manager kept to their own department.
 * Runs the API in this process on an empty, migrated database whose name ends in "_test".
 *
 *   1. Create an empty pouchwale_quality_scorefilters_test and run npm run db:migrate on it.
 *   2. DATABASE_URL=.../pouchwale_quality_scorefilters_test PUSH_DISABLED=1 npm run test:score-filters
 *   3. Drop it.
 */
import type { AddressInfo } from 'node:net'
import ExcelJS from 'exceljs'
import { createApp } from '../src/app'
import { db, pool } from '../src/db/client'
import { activities, departments, machines, qualityChecks, rolePermissions, shifts, users } from '../src/db/schema'
import { hashPassword, signTokens } from '../src/lib/auth'
import { addDays, atTime, dateKey, parseDateKey } from '../src/lib/time'
import { overallScores, weeklyScores } from '../src/services/performance'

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

const dept = async (name: string) => (await db.insert(departments).values({ name, code: `T-${name}` }).returning())[0]
const [pouch, label] = [await dept('Filter Pouch'), await dept('Filter Label')]
const machine = async (name: string) => (await db.insert(machines).values({ name, code: `T-${name}` }).returning())[0]
const [m1, m2] = [await machine('FM1'), await machine('FM2')]
const shift = async (name: string) => (await db.insert(shifts).values({ name, code: `T-${name}`, startTime: '08:00', endTime: '20:00' }).returning())[0]
const [s1, s2] = [await shift('FS1'), await shift('FS2')]
const [activity] = await db.insert(activities).values({ name: 'Filter check', code: 'T-FILTER' }).returning()
const [other] = await db.insert(activities).values({ name: 'Filter other', code: 'T-OTHER' }).returning()
const [oldType] = await db.insert(activities).values({ name: 'Filter old', code: 'T-OLD', isActive: false }).returning()
const [unused] = await db.insert(activities).values({ name: 'Filter unused', code: 'T-UNUSED', isActive: false }).returning()
const passwordHash = await hashPassword('test-pass')
const mk = async (employeeId: string, extra: Partial<typeof users.$inferInsert> = {}) =>
  (await db.insert(users).values({ employeeId, name: employeeId, passwordHash, role: 'WORKER', workerQualityRole: 'QC', ...extra }).returning())[0]
const superAdmin = await mk('T-SUPER', { role: 'SUPER_ADMIN' })
const manager = await mk('T-MANAGER', { role: 'MANAGER', departmentId: pouch.id })
// A new database has no permissions: without this a Manager would be refused for that, not for their scope.
await db
  .insert(rolePermissions)
  .values({ role: 'MANAGER', module: 'performance', canView: true })
  .onConflictDoUpdate({ target: [rolePermissions.role, rolePermissions.module], set: { canView: true } })
const a = await mk('T-A', { departmentId: pouch.id })
const b = await mk('T-B', { departmentId: label.id })
const idle = await mk('T-IDLE', { departmentId: pouch.id })
const test = await mk('T-TEST', { departmentId: pouch.id, isTestAccount: true })

// Two weeks in the past, so no check is still open. Monday of each.
const today = new Date()
const sunday = addDays(parseDateKey(dateKey(today)), -parseDateKey(dateKey(today)).getDay() - 14)
const thisWeek = dateKey(addDays(sunday, 8))
const earlier = dateKey(addDays(sunday, 1))
let n = 0
const add = (worker: typeof a, day: string, status: 'COMPLETED' | 'MISSED', extra: Partial<typeof qualityChecks.$inferInsert> = {}) => {
  const at = atTime(parseDateKey(day), `10:${String(n % 60).padStart(2, '0')}`)
  return db.insert(qualityChecks).values({
    code: `QC-SF-${++n}`, activityId: activity.id, workerId: worker.id, module: 'QC', departmentId: pouch.id, machineId: m1.id, shiftId: s1.id,
    scheduledAt: at, windowEndsAt: new Date(at.getTime() + 60_000), submittedAt: status === 'COMPLETED' ? at : null, status, ...extra
  })
}
await add(a, earlier, 'COMPLETED', { jobNo: 'PO-1' })
await add(a, thisWeek, 'MISSED')
// A works for Label too, on the other machine and shift, with the other check type.
await add(a, thisWeek, 'COMPLETED', { departmentId: label.id, machineId: m2.id, shiftId: s2.id, activityId: other.id })
await add(b, thisWeek, 'COMPLETED', { departmentId: label.id, machineId: m2.id, jobNo: 'PO-2' })
await add(b, thisWeek, 'MISSED', { departmentId: label.id, machineId: m1.id, activityId: oldType.id })
await add(test, thisWeek, 'COMPLETED')

const server = createApp().listen(0)
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/performance`
const SA = signTokens(superAdmin, 'web').accessToken
const MGR = signTokens(manager, 'web').accessToken
const send = (path: string, q: Record<string, string>, token = SA) => fetch(`${base}${path}?${new URLSearchParams(q)}`, { headers: { authorization: `Bearer ${token}` } })
type Score = { done: number; assigned: number; score: number | null }
type Row = { name: string; since?: string | null; overall: Score; week: Score; days: Score[] }
const rowsOf = async (path: string, q: Record<string, string>, token = SA): Promise<Row[]> => (await (await send(path, q, token)).json()).rows
/** "T-A 1/2, T-B 1/2": who is listed, with done of assigned. */
const overall = async (q: Record<string, string>, token = SA) => (await rowsOf('/overall', q, token)).map((r) => `${r.name} ${r.overall.done}/${r.overall.assigned}`).join(', ')
const weekly = async (q: Record<string, string>, token = SA) => (await rowsOf('/weekly', { week: thisWeek, ...q }, token)).map((r) => `${r.name} ${r.week.done}/${r.week.assigned}`).join(', ')
const is = (name: string, got: string, want: string) => check(name, got === want, { got, want })

try {
  const blank = { workerId: '', machineId: '', shiftId: '', activityId: '', departmentId: '', jobNo: '' }
  is('overall, no filter: every active worker, no test account', await overall({}), 'T-A 2/3, T-B 1/2, T-IDLE 0/0')
  is('overall, empty filters: the same', await overall(blank), await overall({}))
  is('weekly, no filter', await weekly({}), 'T-A 1/2, T-B 1/2, T-IDLE 0/0')
  is('weekly, empty filters: the same', await weekly(blank), await weekly({}))

  is('overall, worker', await overall({ workerId: b.id }), 'T-B 1/2')
  is('weekly, worker', await weekly({ workerId: b.id }), 'T-B 1/2')
  is('overall, two workers', await overall({ workerId: `${a.id},${idle.id}` }), 'T-A 2/3, T-IDLE 0/0')
  is('weekly, two workers', await weekly({ workerId: `${a.id},${idle.id}` }), 'T-A 1/2, T-IDLE 0/0')
  is('a test account chosen by id is still not listed', `${await overall({ workerId: test.id })}|${await weekly({ workerId: test.id })}`, '|')

  is('overall, department: of the work, not of the account', await overall({ departmentId: label.id }), 'T-A 1/1, T-B 1/2')
  is('weekly, department', await weekly({ departmentId: label.id }), 'T-A 1/1, T-B 1/2')
  is('overall, the other department', await overall({ departmentId: pouch.id }), 'T-A 1/2')
  is('both departments', await overall({ departmentId: `${pouch.id},${label.id}` }), 'T-A 2/3, T-B 1/2')
  is('overall, machine', await overall({ machineId: m2.id }), 'T-A 1/1, T-B 1/1')
  is('weekly, machine', await weekly({ machineId: m1.id }), 'T-A 0/1, T-B 0/1')
  is('overall, shift', await overall({ shiftId: s2.id }), 'T-A 1/1')
  is('weekly, shift', await weekly({ shiftId: s2.id }), 'T-A 1/1')
  is('overall, check type', await overall({ activityId: activity.id }), 'T-A 1/2, T-B 1/1')
  is('weekly, check type', await weekly({ activityId: activity.id }), 'T-A 0/1, T-B 1/1')
  is('overall, two check types', await overall({ activityId: `${other.id},${oldType.id}` }), 'T-A 1/1, T-B 0/1')
  is('weekly, check type + worker together', await weekly({ activityId: oldType.id, workerId: b.id }), 'T-B 0/1')
  is('a check type nobody did', `${await overall({ activityId: unused.id })}|${await weekly({ activityId: unused.id })}`, '|')
  const ofTypes = async (activityId: string) => (await (await send('/workers', { from: earlier, to: dateKey(addDays(sunday, 13)), activityId })).json()).totals
  const [one, two] = [await ofTypes(activity.id), await ofTypes(`${activity.id},${other.id}`)]
  check('top of the page: one and two check types', one.assigned === 3 && one.completed === 2 && two.assigned === 4 && two.completed === 3, { one, two })
  check('a wrong check type id is refused', (await send('/overall', { activityId: 'x' })).status === 400)
  const listed: string[] = (await (await send('/filter-values', {})).json()).activities.map((x: { name: string; isActive: boolean }) => `${x.name}${x.isActive ? '' : ' (inactive)'}`)
  check(
    'the list: active types first, an inactive one only when it has checks',
    ['Filter check', 'Filter other'].every((x) => listed.includes(x)) && listed.at(-1) === 'Filter old (inactive)' && !listed.some((x) => x.startsWith('Filter unused')),
    listed
  )
  is('overall, PO No. (any case)', await overall({ jobNo: 'po-2' }), 'T-B 1/1')
  is('weekly, PO No. of another week: nobody', await weekly({ jobNo: 'PO-1' }), '')
  is('weekly, PO No. in its own week', await weekly({ week: earlier, jobNo: 'PO-1' }), 'T-A 1/1')
  is('overall, worker + department together', await overall({ workerId: a.id, departmentId: label.id }), 'T-A 1/1')
  is('weekly, a combination nobody has', await weekly({ workerId: b.id, departmentId: pouch.id }), '')
  is('the dates do not change the overall score', await overall({ from: thisWeek, to: thisWeek }), await overall({}))

  const day = (await rowsOf('/weekly', { week: thisWeek, departmentId: label.id })).find((r) => r.name === 'T-A')!
  check('weekly: the days follow the filter too', day.days[1].done === 1 && day.days[1].assigned === 1 && day.days.filter((d) => d.assigned).length === 1, day.days)
  const since = (await rowsOf('/overall', { departmentId: label.id })).find((r) => r.name === 'T-A')!.since
  is('overall: "since" is the first matching check', String(since), thisWeek)
  is('overall: "since" without a filter is the first check', String((await rowsOf('/overall', {})).find((r) => r.name === 'T-A')!.since), earlier)

  // The same numbers as the top of the page for the same week.
  const top = await (await send('/workers', { from: dateKey(addDays(sunday, 7)), to: dateKey(addDays(sunday, 13)), departmentId: label.id })).json()
  const same = top.workers.map((w: { workerName: string; completed: number; exceptions: number; assigned: number }) => `${w.workerName} ${w.completed + w.exceptions}/${w.assigned}`).sort().join(', ')
  is('weekly matches the top of the page', await weekly({ departmentId: label.id }), same)

  // The Excel file.
  const excel = async (q: Record<string, string>) => {
    const book = new ExcelJS.Workbook()
    await book.xlsx.load((await (await send('/weekly.xlsx', { week: thisWeek, ...q })).arrayBuffer()) as never)
    const sheet = book.worksheets[0]
    const names: string[] = []
    for (let r = 5; r <= sheet.rowCount; r++) names.push(String(sheet.getCell(r, 1).value))
    return { note: String(sheet.getCell(3, 1).value ?? ''), header: String(sheet.getCell(4, 1).value), names: names.join() }
  }
  const all = await excel({})
  check('Excel, no filter: everyone, no note', all.header === 'Worker' && all.names === 'T-A,T-B,T-IDLE' && all.note === '', all)
  const some = await excel({ workerId: b.id, departmentId: label.id })
  check('Excel, filtered: only those, and it says so', some.header === 'Worker' && some.names === 'T-B' && some.note.startsWith('Filtered by department, worker:'), some)

  const byType = await excel({ activityId: activity.id })
  check('Excel, by check type: only those, and it says so', byType.names === 'T-A,T-B' && byType.note.startsWith('Filtered by check type:'), byType)

  // A Manager stays within their own department.
  is('a Manager, every check type: their own checks only', await overall({ activityId: `${activity.id},${other.id},${oldType.id}` }, MGR), 'T-A 1/2')
  const mine = await overall({}, MGR)
  check('a Manager sees their own workers only', mine.includes('T-A') && !mine.includes('T-B'), mine)
  for (const path of ['/overall', '/weekly']) {
    check(`${path}: a Manager cannot filter by another department`, (await send(path, { departmentId: label.id }, MGR)).status === 403)
    check(`${path}: a Manager cannot filter by another department's worker`, (await send(path, { workerId: b.id }, MGR)).status === 403)
    check(`${path}: a wrong id is refused`, (await send(path, { workerId: 'x' })).status === 400)
  }

  // The worker app: one worker, no filters.
  const [own] = await overallScores(b.id)
  const ownWeek = await weeklyScores(parseDateKey(thisWeek), b.id)
  check('the worker app still gets its own scores', own.overall.assigned === 2 && ownWeek.rows.length === 1 && ownWeek.rows[0].week.assigned === 2)
} catch (err) {
  failed++
  console.error(err)
} finally {
  server.close()
  console.log(`\n${passed} passed, ${failed} failed`)
  await pool.end()
  process.exit(failed ? 1 : 0)
}
