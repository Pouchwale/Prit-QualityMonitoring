import { Router, type Request } from 'express'
import { z } from 'zod'
import ExcelJS from 'exceljs'
import { requireModule } from '../lib/permissions'
import { requireRole } from '../lib/auth'
import { badRequest } from '../lib/http'
import { addDays, dateKey, formatDateKey, parseDateKey, startOfDay } from '../lib/time'
import { hourlyChecks, overallScores,performanceScope, performanceFilterValues, performanceOf, roundList, scopeFilters, weeklyScores, workerPerformance, type DayScore, type WorkFilters } from '../services/performance'
import { allStreaks } from '../services/awards'
import { assertWorkerInScope, scopedDepartmentId } from '../services/departmentScope'

export const performanceRouter = Router()

/**
 * Worker performance for Admins and Managers. Workers never reach this router (the admin API
 * refuses them); they read their own figures from GET /api/worker/performance.
 *
 * Viewing needs the "performance" module. How the score is worked out: services/performance.ts.
 *
 * Departments: everyone sees every worker of every department. `departmentId` filters by the
 * department of the work recorded on each check, not by the worker's own department. `scope` is
 * still sent (always unrestricted) for older app builds that read it.
 */

const view = requireModule('performance', 'view')

/** One id or several, comma-separated (the multi-select filters); undefined for all. */
const idList = z
  .string()
  .optional()
  .transform((v) => (v ? [...new Set(v.split(',').map((x) => x.trim()).filter(Boolean))] : []))
  .pipe(z.array(z.uuid()).max(500))
  .transform((list) => (list.length ? list : undefined))

const filterQuery = z.object({
  date: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  workerId: idList,
  machineId: idList,
  shiftId: idList,
  activityId: idList,
  jobId: z.uuid().optional(),
  jobNo: z.string().trim().max(60).optional(),
  departmentId: idList
})

/** The page's filters for the weekly and overall scores (their dates are their own), within the caller's scope. */
async function workFilters(req: Request) {
  const { workerId, machineId, shiftId, activityId, jobNo, departmentId } = filterQuery.parse(req.query)
  const scope = await performanceScope(req.user!)
  for (const id of workerId ?? []) await assertWorkerInScope(scope, id)
  const filters: WorkFilters = { workerId, machineId, shiftId, activityId, jobNo, departmentId: scopedDepartmentId(scope, departmentId) }
  return { scope, filters }
}

/** `date` alone is one day; `from`/`to` are inclusive dates; nothing given means today. */
export function performanceRange(q: Pick<z.infer<typeof filterQuery>, 'date' | 'from' | 'to'>) {
  try {
    const from = q.from ? parseDateKey(q.from) : q.date ? parseDateKey(q.date) : startOfDay(new Date())
    const toInclusive = q.to ? parseDateKey(q.to) : q.date ? parseDateKey(q.date) : from
    if (toInclusive < from) throw badRequest('"to" date must be on or after "from" date')
    return { from, to: addDays(toInclusive, 1) }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Invalid date')) throw badRequest(err.message)
    throw err
  }
}

performanceRouter.get('/workers', view, async (req, res) => {
  const q = filterQuery.parse(req.query)
  const { from, to } = performanceRange(q)
  const scope = await performanceScope(req.user!)
  const departmentId = scopedDepartmentId(scope, q.departmentId)
  for (const id of q.workerId ?? []) await assertWorkerInScope(scope, id)
  res.json({
    from,
    to,
    scope,
    ...(await workerPerformance({
      ...(await scopeFilters(scope)),
      from,
      to,
      workerId: q.workerId,
      machineId: q.machineId,
      shiftId: q.shiftId,
      activityId: q.activityId,
      jobId: q.jobId,
      jobNo: q.jobNo,
      departmentId
    }))
  })
})

/** One worker's figures, with the same filters as the list, so they match the worker's row there. */
performanceRouter.get('/workers/:id', view, async (req, res) => {
  const id = z.uuid().parse(req.params.id)
  const q = filterQuery.parse(req.query)
  const { from, to } = performanceRange(q)
  const scope = await performanceScope(req.user!)
  await assertWorkerInScope(scope, id)
  res.json(
    await performanceOf(id, {
      ...(await scopeFilters(scope)),
      from,
      to,
      machineId: q.machineId,
      shiftId: q.shiftId,
      activityId: q.activityId,
      jobId: q.jobId,
      jobNo: q.jobNo,
      departmentId: scopedDepartmentId(scope, q.departmentId)
    })
  )
})

performanceRouter.get('/filter-values', view, async (req, res) => {
  res.json(await performanceFilterValues(await performanceScope(req.user!)))
})

/**
 * Day-wise weekly scores (Sunday to Saturday) of every worker: Worker Performance view (the permission
 * matrix). `?week=YYYY-MM-DD` is any day of the week; nothing means this week. The page's other
 * filters (not its dates) apply to it, its Excel file and the overall scores.
 */
const weekQuery = z.object({ week: z.string().optional() })
function weekOf(q: z.infer<typeof weekQuery>) {
  try {
    return q.week ? parseDateKey(q.week) : startOfDay(new Date())
  } catch {
    throw badRequest('Invalid week date')
  }
}

performanceRouter.get('/weekly', view, async (req, res) => {
  const { scope, filters } = await workFilters(req)
  res.json(await weeklyScores(weekOf(weekQuery.parse(req.query)), undefined, scope, filters))
})

/** Today's checks of every worker by hour (Dashboard strip), with the page's filters. */
performanceRouter.get('/today-hours', view, async (req, res) => {
  const { scope, filters } = await workFilters(req)
  res.json(await hourlyChecks(new Date(), scope, filters))
})

/** The Pouch and Lamination rounds of one period, latest first, with the page's filters. */
performanceRouter.get('/rounds', view, async (req, res) => {
  const { from, to } = performanceRange(filterQuery.parse(req.query))
  if (to.getTime() - from.getTime() > 32 * 86_400_000) throw badRequest('Choose at most 31 days')
  const { scope, filters } = await workFilters(req)
  res.json({ rounds: await roundList({ from, to, ...filters, ...(await scopeFilters(scope)) }) })
})

/** Every worker's streak and awards (services/awards.ts), for the Score Dashboard. A Manager sees their workers. */
// Streak & Awards: Admins and the Super Admin only (not Managers or HODs).
performanceRouter.get('/streaks', view, requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res) => {
  const scope = await performanceScope(req.user!)
  res.json(await allStreaks((await scopeFilters(scope)).workerIds ?? null))
})

/** Every worker's overall score, from their first check up to now: Worker Performance view. */
performanceRouter.get('/overall', view, async (req, res) => {
  const { scope, filters } = await workFilters(req)
  res.json({ asOf: dateKey(new Date()), rows: await overallScores(undefined, new Date(), scope, filters) })
})

/** The same report as an Excel file (Worker Performance export): one row per worker, a cell per day and the week. */
performanceRouter.get('/weekly.xlsx', requireModule('performance', 'export'), async (req, res) => {
  const { scope, filters } = await workFilters(req)
  const report = await weeklyScores(weekOf(weekQuery.parse(req.query)), undefined, scope, filters)
  // Says so in the file, so a filtered one is not taken for everyone's scores.
  const filtered = (
    [
      ['department', filters.departmentId],
      ['worker', filters.workerId],
      ['machine', filters.machineId],
      ['shift', filters.shiftId],
      ['check type', filters.activityId],
      ['PO No.', filters.jobNo]
    ] as const
  ).flatMap(([label, value]) => (value?.length ? [label] : []))
  const book = new ExcelJS.Workbook()
  const sheet = book.addWorksheet('Weekly scores')
  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  sheet.addRow([`Worker scores, week of ${formatDateKey(report.days[0])} to ${formatDateKey(report.days[report.days.length - 1])}`])
  sheet.addRow(['Score = done / assigned as a percentage, minus 100 (0% = every check done). Done = completed + exceptions; pending checks are not counted yet.'])
  sheet.addRow(filtered.length ? [`Filtered by ${filtered.join(', ')}: not every worker or check is included.`] : [])
  const header = sheet.addRow(['Worker', 'Employee ID', 'Department', ...report.days.map((d, i) => `${dayNames[i]} ${formatDateKey(d)}`), 'Week', 'Week done / assigned', 'Completed', 'Exceptions', 'Missed', 'Pending'])
  header.font = { bold: true }
  const fill = (score: number | null) =>
    score === null ? undefined : score === 0 ? 'FFDCFCE7' : score >= -20 ? 'FFFEF3C7' : 'FFFEE2E2'
  const text = (d: DayScore) => (d.score === null ? '—' : `${d.score}% (${d.done}/${d.assigned})`)
  for (const r of report.rows) {
    const row = sheet.addRow([
      r.name,
      r.employeeId,
      r.department ?? '',
      ...r.days.map(text),
      r.week.score === null ? '—' : `${r.week.score}%`,
      `${r.week.done}/${r.week.assigned}`,
      r.week.completed,
      r.week.exceptions,
      r.week.missed,
      r.week.pending
    ])
    ;[...r.days, r.week].forEach((d, i) => {
      const color = fill(d.score)
      if (color) row.getCell(4 + i).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: color } }
    })
  }
  sheet.columns.forEach((c, i) => (c.width = i === 0 ? 22 : i < 3 ? 14 : 16))
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  res.setHeader('Content-Disposition', `attachment; filename="worker-scores-${report.weekStart}.xlsx"`)
  res.send(Buffer.from(await book.xlsx.writeBuffer()))
})
