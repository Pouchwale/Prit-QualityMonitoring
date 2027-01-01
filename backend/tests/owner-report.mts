/**
 * Owner Report (npm run test:owner-report, services/ownerScoreReport.ts): every department's score, its
 * managers and its team, for the Super Admin only.
 *
 * Needs a copy of the live database whose name ends in "_test", migrated; the API runs in this process.
 *   DATABASE_URL=.../<copy>_test PUSH_DISABLED=1 npm run test:owner-report
 */
import type { AddressInfo } from 'node:net'
import { and, eq, gte, inArray, lt } from 'drizzle-orm'
import { createApp } from '../src/app'
import { db, pool } from '../src/db/client'
import { activities, auditLogs, departments, qualityChecks, users } from '../src/db/schema'
import { hashPassword, signTokens } from '../src/lib/auth'
import { addDays, atTime, dateKey, parseDateKey } from '../src/lib/time'
import { ownerReport, renderOwnerReportPdf } from '../src/services/ownerScoreReport'
import { scoreReport } from '../src/services/scoreSummaryReport'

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

const stamp = Date.now() % 1_000_000
const passwordHash = await hashPassword('test-pass')
const [dept] = await db.insert(departments).values({ name: `Owner Test ${stamp}`, code: `OT${stamp}` }).returning()
const [empty] = await db.insert(departments).values({ name: `Owner Empty ${stamp}`, code: `OE${stamp}` }).returning()
const person = async (n: string, more: Partial<typeof users.$inferInsert> = {}) =>
  (await db.insert(users).values({ employeeId: `OT${n}${stamp}`, name: `owner ${n}`, passwordHash, role: 'WORKER', workerQualityRole: 'QC', departmentId: dept.id, ...more }).returning())[0]
const [w1, w2, w3, gone, tester] = [await person('one'), await person('two'), await person('three'), await person('gone', { isActive: false }), await person('tester', { isTestAccount: true })]
const boss = await person('boss', { role: 'MANAGER' })
await person('chosen', { role: 'MANAGER', visibleWorkerIds: [w1.id] })
await person('left', { role: 'MANAGER', isActive: false })
const [activity] = await db.insert(activities).values({ name: 'Owner test check', code: `OT-${stamp}` }).returning()

const day = dateKey(addDays(new Date(), -4))
let n = 0
const give = async (workerId: string, status: 'COMPLETED' | 'EXCEPTION' | 'MISSED' | 'EXCUSED', count: number, on = day) => {
  for (let i = 0; i < count; i++) {
    const at = atTime(parseDateKey(on), `10:${String(n++ % 60).padStart(2, '0')}`)
    await db.insert(qualityChecks).values({ code: `OT-${stamp}-${n}`, activityId: activity.id, workerId, departmentId: dept.id, module: 'QC', status, scheduledAt: at, windowEndsAt: new Date(at.getTime() + 600_000), submittedAt: status === 'MISSED' || status === 'EXCUSED' ? null : at })
  }
}
await give(w1.id, 'COMPLETED', 2)
await give(w1.id, 'EXCEPTION', 1)
await give(w1.id, 'MISSED', 1)
await give(w1.id, 'EXCUSED', 3)
await give(w1.id, 'MISSED', 4, dateKey(addDays(new Date(), -6)))
await give(w2.id, 'COMPLETED', 2)
await give(gone.id, 'MISSED', 5)
await give(tester.id, 'MISSED', 5)

const [from, to] = [parseDateKey(day), addDays(parseDateKey(day), 1)]
const one = (await ownerReport(from, to, dept.id)).departments
check('1a one department only', one.length === 1 && one[0].name === dept.name, one.map((d) => d.name))
check('1b the department’s manager, without one limited to chosen workers or a closed account', JSON.stringify(one[0].managers) === JSON.stringify([boss.name]), one[0].managers)
check('1c its active workers, best score first, without closed and test accounts', one[0].workers.map((w) => w.name).join() === 'owner two,owner one,owner three', one[0].workers)
const row = one[0].workers[1]
check('1d counts of the day only; an excused task is not counted', row.assigned === 4 && row.completed === 2 && row.exceptions === 1 && row.missed === 1 && row.score === -25, row)
check('1e a worker without a task has no score', one[0].workers[2].score === null && one[0].workers[2].assigned === 0, one[0].workers[2])
check('1f the department’s score is the average of the workers with one', one[0].score === -12.5, one[0].score)
check('1g longer dates count the other day too', (await ownerReport(addDays(from, -2), to, dept.id)).departments[0].workers.at(-2)?.missed === 5)

const week = addDays(from, -6)
const all = (await ownerReport(week, to)).departments
const people = await db.select().from(users).where(and(eq(users.role, 'WORKER'), eq(users.isActive, true), eq(users.isTestAccount, false)))
check('2a every active worker is in exactly one department', all.flatMap((d) => d.workers).length === people.length, [all.flatMap((d) => d.workers).length, people.length])
check('2b a department without workers is left out', !all.some((d) => d.id === empty.id))
const score = new Map((await scoreReport(week, to)).workers.map((w) => [w.name, w]))
const differ = all.flatMap((d) => d.workers).filter((w) => w.assigned && (score.get(w.name)?.score !== w.score || score.get(w.name)?.missed !== w.missed))
check('2c each score is the one of the Worker Score Report', differ.length === 0, differ)
const raw = await db.select({ w: qualityChecks.workerId }).from(qualityChecks).where(and(eq(qualityChecks.status, 'MISSED'), eq(qualityChecks.workerId, w1.id), gte(qualityChecks.scheduledAt, week), lt(qualityChecks.scheduledAt, to)))
check('2d missed tasks match the database', all.find((d) => d.id === dept.id)?.workers.find((w) => w.name === w1.name)?.missed === raw.length && raw.length === 5, raw.length)

const server = createApp().listen(0)
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/reports/owner-score`
const get = (token: string, path = '') => fetch(base + path, { headers: token ? { Authorization: `Bearer ${token}` } : {} })
const pages = (pdf: Buffer) => (pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length
const images = (pdf: Buffer) => (pdf.toString('latin1').match(/\/Subtype \/Image\b/g) ?? []).length
const roles = await db.select().from(users).where(and(inArray(users.role, ['SUPER_ADMIN', 'ADMIN', 'HOD']), eq(users.isActive, true)))
const token = (role: string) => signTokens(roles.find((u) => u.role === role)!, 'web').accessToken
const SA = token('SUPER_ADMIN')

const list = (await (await get(SA)).json()) as { departments: { id: string; workers: number }[] }
check('3a the popup’s departments with their number of workers', list.departments.find((d) => d.id === dept.id)?.workers === 3 && list.departments.length === all.length, list)
for (const [who, t] of [['an Admin', token('ADMIN')], ['a HOD', token('HOD')], ['a Manager', signTokens(boss, 'web').accessToken], ['a Worker', signTokens(w1).accessToken]] as const) {
  const [a, b] = [await get(t), await get(t, `.pdf?from=${day}&to=${day}`)]
  check(`3b ${who} gets neither the list nor the report`, a.status === 403 && b.status === 403, [a.status, b.status])
}
check('3c nobody without signing in', (await get('', '.pdf')).status === 401)

const res = await get(SA, `.pdf?from=${dateKey(week)}&to=${day}`)
const pdf = Buffer.from(await res.arrayBuffer())
check('4a all departments: one page for all and one each', res.status === 200 && pdf.subarray(0, 5).toString() === '%PDF-' && pages(pdf) === all.length + 1, [res.status, pages(pdf), all.length])
check('4b its name has the dates', (res.headers.get('content-disposition') ?? '').includes(`Owner-Report-${dateKey(week).replace(/-/g, '')}-${day.replace(/-/g, '')}.pdf`), res.headers.get('content-disposition'))
const logos = (pdf.toString('latin1').match(/\/Width 480\b/g) ?? []).length
check('4c no photo in it: every picture is the logo', logos > 0 && images(pdf) === logos, [images(pdf), logos])
const single = Buffer.from(await (await get(SA, `.pdf?from=${day}&to=${day}&departmentId=${dept.id}`)).arrayBuffer())
check('4d one department: only its page', pages(single) === 1, pages(single))
const [log] = await db.select().from(auditLogs).where(eq(auditLogs.entityId, `Owner-Report-${day.replace(/-/g, '')}-Owner-Test-${stamp}`))
check('4e the download is in the audit log', !!log)
check('4f an empty department, a wrong one and dates the wrong way round are refused', (await Promise.all([`departmentId=${empty.id}`, 'departmentId=x', `from=${day}&to=2020-01-01`].map((q) => get(SA, `.pdf?${q}`)))).every((r) => r.status === 400))
const many = await ownerReport(from, to, dept.id)
many.departments[0].workers = Array.from({ length: 60 }, () => many.departments[0].workers[0])
check('4g a long team goes on to further pages', pages(await renderOwnerReportPdf(many)) >= 3)

// Left without active workers, this department is not in the next run's report.
await db.update(users).set({ isActive: false }).where(eq(users.departmentId, dept.id))
server.close()
console.log(`\n${passed} passed, ${failed} failed`)
await pool.end()
process.exit(failed ? 1 : 0)
