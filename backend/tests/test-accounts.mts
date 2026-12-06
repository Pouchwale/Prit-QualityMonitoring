/**
 * Test accounts never appear in a report (npm run test:test-accounts, users.is_test_account): score
 * summary, performance, weekly / overall scores, the report email scores, the missed tasks report and
 * report sampling leave them out, while a test account still sees its own score. Needs an empty,
 * migrated database whose name ends in "_test", and refuses any other database.
 *
 *   1. Create an empty pouchwale_quality_testacct_test and run npm run db:migrate on it.
 *   2. DATABASE_URL=.../pouchwale_quality_testacct_test PUSH_DISABLED=1 npm run test:test-accounts
 *   3. Drop it.
 */
import { db, pool } from '../src/db/client'
import { activities, qualityChecks, shifts, users } from '../src/db/schema'
import { hashPassword } from '../src/lib/auth'
import { addDays, startOfDay } from '../src/lib/time'
import { sampleEligibleChecks } from '../src/services/automatedReports'
import { missedTasksReport } from '../src/services/missedTasksReport'
import { overallScores, weeklyScores, workerPerformance } from '../src/services/performance'
import { scoreSummary } from '../src/services/reportEmailer'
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

const today = startOfDay(new Date())
const from = addDays(today, -1)
const to = addDays(today, 1)
const [activity] = await db.insert(activities).values({ name: 'Acct check', code: 'T-ACCT' }).returning()
const [shift] = await db.insert(shifts).values({ name: 'Acct shift', code: 'T-ACCT', startTime: '00:00', endTime: '23:59', graceMinutes: 10 }).returning()
const mk = async (employeeId: string, isTestAccount: boolean) =>
  (await db.insert(users).values({ employeeId, name: employeeId, passwordHash: await hashPassword('test-pass'), role: 'WORKER', shiftId: shift.id, isTestAccount }).returning())[0]
const real = await mk('T-REAL', false)
const test = await mk('T-TEST', true)
let n = 0
for (const w of [real, test]) {
  for (const status of ['COMPLETED', 'MISSED', 'EXCEPTION'] as const) {
    const at = new Date(today.getTime() - (++n) * 3600_000 + 86_400_000 / 2)
    await db.insert(qualityChecks).values({
      code: `QC-ACCT-${n}`,
      activityId: activity.id,
      workerId: w.id,
      shiftId: shift.id,
      scheduledAt: at,
      windowEndsAt: new Date(at.getTime() + 600_000),
      submittedAt: status === 'MISSED' ? null : at,
      status,
      module: 'IPQC'
    } as typeof qualityChecks.$inferInsert)
  }
}
const ids = (rows: { workerId?: string | null; id?: string }[]) => rows.map((r) => r.workerId ?? r.id)

try {
  const score = await scoreReport(from, to)
  check('Score Summary: only the real worker', JSON.stringify(score.workers.map((w) => w.employeeId)) === '["T-REAL"]', score.workers.map((w) => w.employeeId))
  check('Score Summary totals count the real worker only', score.totals.assigned === 3, score.totals)

  const perf = await workerPerformance({ from, to })
  check('Performance: only the real worker', JSON.stringify(ids(perf.workers)) === JSON.stringify([real.id]), ids(perf.workers))
  const own = await workerPerformance({ from, to, workerId: test.id })
  check("a test account still sees its own score (its app)", own.workers.length === 1 && own.workers[0].workerId === test.id)

  const week = await weeklyScores(today)
  check('Weekly scores: the test account is not listed', week.rows.every((r) => r.workerId !== test.id) && week.rows.some((r) => r.workerId === real.id))
  const ownWeek = await weeklyScores(today, test.id)
  check("its own week still shows (its app)", ownWeek.rows.length === 1 && ownWeek.rows[0].workerId === test.id)
  const overall = await overallScores()
  check('Overall scores: the test account is not listed', overall.every((r) => r.workerId !== test.id) && overall.some((r) => r.workerId === real.id))

  const mail = (await scoreSummary(from, to)) ?? []
  check('Report email scores: the test account is not listed', JSON.stringify(mail).includes('T-REAL') && !JSON.stringify(mail).includes('T-TEST'), mail)

  const missed = await missedTasksReport(from, to)
  check('Missed Tasks Report: the test account is not listed', JSON.stringify(missed).includes('T-REAL') && !JSON.stringify(missed).includes('T-TEST'))

  const sample = await sampleEligibleChecks({ periodFrom: from, periodTo: to, percentage: 100 })
  check('Report sampling: only the real worker\'s 2 submitted checks', sample.eligibleTotal === 2 && sample.checks.every((c) => (c as { workerEmployeeId?: string }).workerEmployeeId !== 'T-TEST'), sample.eligibleTotal)
} finally {
  await db.delete(qualityChecks)
  await db.delete(users)
  await db.delete(activities)
  await db.delete(shifts)
  console.log(`\n${passed} passed, ${failed} failed`)
  await pool.end()
  process.exit(failed ? 1 : 0)
}
