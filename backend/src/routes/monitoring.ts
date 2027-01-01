import { taskKey, taskState } from '../services/rounds'
import { Router, type Request } from 'express'
import { z } from 'zod'
import { and, asc, count, desc, eq, gte, ilike, inArray, isNotNull, isNull, lt, ne, or, sql, type SQL, notInArray } from 'drizzle-orm'
import { db } from '../db/client'
import {
  activities,
  auditLogs,
  checkExceptions,
  departments,
  jobs,
  machineActivities,
  machines,
  exceptionReasons,
  monitoringReasons,
  qualityChecks,
  schedules,
  settings,
  shifts,
  users,
  moduleNotificationAssignments
} from '../db/schema'
import { idParam, optionalUuid, splitCodes } from '../lib/validate'
import { badRequest, forbidden, notFound } from '../lib/http'
import { audit } from '../lib/audit'
import { can, canView, requireAnyView, requireModule, requireSuperAdmin } from '../lib/permissions'
import { assertActivation, denyActivation, isSuperAdmin } from '../lib/activation'
import { PERMISSION_AUDIT_ACTIONS } from './access'
import { checkEditForm, checkEditInput, editCheck } from '../services/checkEdit'
import { CHECK_RESULTS, RESULT_LABEL, RESULT_STATUSES, resultOf } from '../lib/result'
import { addDays, dateKey, formatLocalDate, parseDateKey, startOfDay } from '../lib/time'
import { countChecks, listChecks, listPhotos, photoCounts } from '../services/checks'
import { markMissed, markMissedInput, undoMissed } from '../services/markMissed'
import { assertCheckInScope, assertWorkInScope, assertWorkerInScope, checkScopeWhere, departmentScope, jobScopeWhere, scopedDepartmentId, scopedWorkerIds } from '../services/departmentScope'
import { notTestAccount } from '../services/testAccounts'
import { buildQualityReport } from '../services/reportData'
import { buildTraceReport } from '../services/traceReport'
import { ownerDepartments, ownerReport, renderOwnerReportPdf } from '../services/ownerScoreReport'
import { renderScoreReportPdf, scoreReport } from '../services/scoreSummaryReport'
import { getChecksForCrystalReport, renderCrystalReportPdf } from '../services/crystalReportPdf'
import { inCheckDays, weeklyScores } from '../services/performance'

/** No limit on the checks of a Reports & Analytics PDF (as chosen for that report). */
const UNLIMITED = 1_000_000
import { config } from '../config'
import { shiftAt } from '../services/shiftTime'
import { RUNNING_STATUSES } from '../services/jobMonitoring'
import { closureOn, plansBetween } from '../services/plantCalendar'
import { machineClosureOn } from '../services/machineDays'
import { makeCheckCode, prepareChecksForRead } from '../services/checkGenerator'
import { sendTestNotification } from '../services/notifications'
import {
  exceptionReasonById,
  exceptionReasonDto,
  listExceptionReasons,
  listMonitoringReasons,
  monitoringOverview,
  monitoringReasonById,
  reasonDto
} from '../services/monitoringConfig'

export const monitoringRouter = Router()

/**
 * Department scope of this request (services/departmentScope.ts). Everything the dashboards,
 * lists and reports read goes through this: a Manager sees only the checks of their own area
 * (IPQC (Print), or QC of their department); Admins and the Super Admin see the whole plant.
 * `departmentId` is the department the request filters by (one of theirs), `where` the scope.
 */
async function scopeFor(req: Request, requested?: string | string[]) {
  const scope = await departmentScope(req.user!)
  const departmentId = scopedDepartmentId(scope, requested)
  // Lists, the dashboard and every report leave test accounts out (services/testAccounts.ts).
  return { scope, departmentId, where: and(checkScopeWhere(scope), notTestAccount(qualityChecks.workerId)) }
}

const formatDay = (d: Date) => formatLocalDate(d)

/** At most this many checks are returned by one list request. */
const LIST_LIMIT = 5000

/** The only statuses that can be filtered on or shown. Unfinished checks have no status yet. */
const CHECK_STATUSES = ['COMPLETED', 'MISSED', 'EXCEPTION', 'EXCUSED'] as const

/** The longest period one list, dashboard or report may cover. */
const MAX_RANGE_DAYS = 366

/** Reads ?date=YYYY-MM-DD or ?from=&to= (inclusive dates). Defaults to today. */
function dateRange(req: Request) {
  const q = z
    .object({ date: z.string().optional(), from: z.string().optional(), to: z.string().optional() })
    .parse(req.query)
  try {
    const from = q.from ? parseDateKey(q.from) : q.date ? parseDateKey(q.date) : startOfDay(new Date())
    const toInclusive = q.to ? parseDateKey(q.to) : q.date ? parseDateKey(q.date) : from
    if (toInclusive < from) throw badRequest('"to" date must be on or after "from" date')
    if (toInclusive.getTime() - from.getTime() > MAX_RANGE_DAYS * 24 * 60 * 60_000) {
      throw badRequest(`Choose a period of at most ${MAX_RANGE_DAYS} days`)
    }
    return { from, to: addDays(toInclusive, 1) }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Invalid date')) throw badRequest(err.message)
    throw err
  }
}

/**
 * Brings checks up to date (statuses, the next check of every schedule) before a page reads them.
 * The checks are rolling, one open check per schedule, so the requested days do not matter.
 */
async function prepareRange(_from: Date, _to: Date) {
  await prepareChecksForRead()
}

/** ?machineId=a,b,c → ['a','b','c'] (each a UUID); nothing → undefined (all). */
const idList = z
  .string()
  .optional()
  .transform((v) => (v ? [...new Set(v.split(',').map((x) => x.trim()).filter(Boolean))] : []))
  .pipe(z.array(z.uuid()).max(500))
  .transform((list) => (list.length ? list : undefined))

const checkFilters = z.object({
  status: z
    .string()
    .optional()
    .transform((v) => (v ? v.split(',') : []))
    .pipe(z.array(z.enum(CHECK_STATUSES))),
  /** Overall result filter (Completed / Missed / Exception); combines with status. */
  result: z
    .string()
    .optional()
    .transform((v) => (v ? v.split(',') : []))
    .pipe(z.array(z.enum(CHECK_RESULTS))),
  // One id or several separated by commas (the admin panel's multi-select filters); none = all.
  machineId: idList,
  workerId: idList,
  shiftId: idList,
  activityId: idList,
  departmentId: idList,
  /** IPQC, QC, or both (= no filter). */
  module: z
    .string()
    .optional()
    .transform((v) => (v ? [...new Set(v.split(',').filter(Boolean))] : []))
    .pipe(z.array(z.enum(['IPQC', 'QC'])))
    .transform((list) => (list.length === 1 ? list[0] : undefined)),
  /** Whole Item Code / PO No., case-insensitive (the check's own, or its job's). */
  itemCode: z.string().trim().max(60).optional(),
  jobNo: z.string().trim().max(60).optional(),
  /** Part of a PO No. or Item Code (Checks page search box). */
  search: z.string().trim().max(60).optional()
})

/**
 * Status and result filters combined into the statuses to query. When both are given, only
 * statuses matching both are kept; if none do, `ids: []` makes the query return nothing.
 */
function statusScope(f: { status: (typeof CHECK_STATUSES)[number][]; result: (typeof CHECK_RESULTS)[number][] }) {
  if (!f.result.length) return { statuses: f.status }
  const fromResult = f.result.flatMap((r) => RESULT_STATUSES[r])
  if (!f.status.length) return { statuses: fromResult }
  const both = f.status.filter((s) => fromResult.includes(s))
  return both.length ? { statuses: both } : { statuses: [], ids: [] as string[] }
}

monitoringRouter.get('/quality-checks', requireAnyView('checks', 'dashboard', 'reports'), async (req, res) => {
  const { from, to } = dateRange(req)
  const f = checkFilters.parse(req.query)
  await prepareRange(from, to)
  const { departmentId, where } = await scopeFor(req, f.departmentId)
  const filters = { ...f, from, to, departmentId, where, ...statusScope(f) }
  const [rows, total] = await Promise.all([listChecks(filters, { limit: LIST_LIMIT }), countChecks(filters)])
  // The list stops at LIST_LIMIT checks; the pages warn when there are more, so totals are never
  // silently computed from part of the period.
  res.setHeader('X-Total-Count', String(total))
  if (total > rows.length) res.setHeader('X-Truncated', '1')
  res.json(rows)
})

/**
 * Photos and videos of the checks above, with the same filters, scope and permission as their list:
 * whoever may see a check's photos there sees the same ones here.
 */
const photoPage = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(48),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  /** Photos only, or videos only; nothing: both. */
  kind: z.enum(['PHOTO', 'VIDEO']).optional()
})
monitoringRouter.get('/photos', requireAnyView('checks', 'dashboard', 'reports'), async (req, res) => {
  const { from, to } = dateRange(req)
  const f = checkFilters.parse(req.query)
  const { departmentId, where } = await scopeFor(req, f.departmentId)
  const { rows, total } = await listPhotos({ ...f, from, to, departmentId, where, ...statusScope(f) }, photoPage.parse(req.query))
  res.setHeader('X-Total-Count', String(total))
  res.json(rows)
})

/** Photos and videos per worker for the same filters, scope and permission as GET /photos. */
monitoringRouter.get('/photos/counts', requireAnyView('checks', 'dashboard', 'reports'), async (req, res) => {
  const { from, to } = dateRange(req)
  const f = checkFilters.parse(req.query)
  const { departmentId, where } = await scopeFor(req, f.departmentId)
  res.json({ workers: await photoCounts({ ...f, from, to, departmentId, where, ...statusScope(f) }) })
})

/**
 * Creates a one-off check outside the schedules, e.g. to test the worker app end to end.
 * DUE opens immediately; PENDING opens at the chosen start time.
 */
monitoringRouter.post('/quality-checks', requireModule('checks', 'manage'), async (req, res) => {
  const body = z
    .object({
      machineId: z.uuid('Choose a machine'),
      activityId: z.uuid('Choose a check type'),
      workerId: optionalUuid,
      status: z.enum(['DUE', 'PENDING']),
      scheduledAt: z.string().optional(),
      windowMinutes: z.coerce.number().int().min(5, 'Open for at least 5 minutes').max(1440).default(60)
    })
    .parse(req.body)

  const now = new Date()
  let scheduledAt = now
  if (body.status === 'PENDING') {
    scheduledAt = new Date(body.scheduledAt ?? '')
    if (Number.isNaN(scheduledAt.getTime())) throw badRequest('Choose a start time for the check')
    if (scheduledAt <= now) throw badRequest('A later check must start in the future. Use "Start now" to open it immediately.')
  }

  // The plant calendar, or that day's machine day plan, decides whether this machine runs.
  const closure = await machineClosureOn(body.machineId, scheduledAt)
  if (closure?.planned) {
    throw badRequest(
      `This machine is not scheduled to run on ${formatDay(scheduledAt)}. Add it to that day's machine plan in the Plant Calendar to create a check.`
    )
  }
  if (closure) {
    throw badRequest(
      `The plant is closed on ${formatDay(scheduledAt)} (${closure.label}${closure.reason ? `: ${closure.reason}` : ''}). Remove the date from the Plant Calendar to create a check.`
    )
  }

  const [machine] = await db.select().from(machines).where(eq(machines.id, body.machineId))
  if (!machine) throw notFound('Machine')
  const [activity] = await db.select().from(activities).where(eq(activities.id, body.activityId))
  if (!activity) throw notFound('Check type')
  if (!activity.isActive) throw badRequest('This check type is disabled')

  // A test check is only created for a check type set up on the machine (Machines or Check Types page).
  const [link] = await db
    .select({ machineId: machineActivities.machineId })
    .from(machineActivities)
    .where(and(eq(machineActivities.machineId, machine.id), eq(machineActivities.activityId, activity.id)))
  if (!link) throw badRequest(`${activity.name} is not set up on ${machine.name}. Add it on the Machines page first.`)

  let shiftId: string | null = null
  let workerId = body.workerId
  const [running] = await db
    .select({ assignedWorkerId: jobs.assignedWorkerId, departmentId: jobs.departmentId })
    .from(jobs)
    .where(and(eq(jobs.machineId, machine.id), inArray(jobs.status, [...RUNNING_STATUSES])))
  // The department of the work: the job running on the machine (from its Item Code), else the
  // check type's. Never the worker's own account: workers work for any department.
  const departmentId: string | null = running?.departmentId ?? activity.departmentId
  const myScope = await departmentScope(req.user!)
  assertWorkInScope(myScope, activity.module, departmentId)
  if (body.workerId) {
    await assertWorkerInScope(myScope, body.workerId)
    const [worker] = await db.select().from(users).where(eq(users.id, body.workerId))
    if (!worker || worker.role !== 'WORKER') throw badRequest('Choose a worker account')
    if (!worker.isActive || !worker.appAccess) throw badRequest('This worker cannot sign in to the app')
    const roleModules: Record<string, string[]> = { IPQC: ['IPQC'], QC: ['QC'], BOTH: ['IPQC', 'QC'] }
    if (!(roleModules[worker.workerQualityRole] ?? ['IPQC']).includes(activity.module)) {
      throw badRequest(`${worker.name} does ${worker.workerQualityRole} checks; ${activity.name} is a ${activity.module} check.`)
    }
    shiftId = worker.shiftId
  } else {
    // "Any worker": the check goes to whoever is running the job on this machine, as usual.
    const shift = await shiftAt(scheduledAt)
    shiftId = shift?.id ?? null
    if (!running?.assignedWorkerId) {
      throw badRequest(`No job is running on ${machine.name}, so no worker is responsible for it. Start a job on the machine, or choose a worker.`)
    }
    workerId = running.assignedWorkerId
    if (myScope.workerIds) await assertWorkerInScope(myScope, workerId)
  }

  const [row] = await db
    .insert(qualityChecks)
    .values({
      code: makeCheckCode(scheduledAt),
      machineId: machine.id,
      activityId: activity.id,
      module: activity.module,
      workerId,
      departmentId,
      shiftId,
      scheduledAt,
      windowEndsAt: new Date(scheduledAt.getTime() + body.windowMinutes * 60_000),
      status: body.status
    })
    .returning()

  await audit(req, 'CREATE_TEST_CHECK', 'QualityCheck', row.code, {
    newValue: { machine: machine.name, activity: activity.name, workerId, status: body.status, scheduledAt, windowMinutes: body.windowMinutes }
  })

  const [check] = await listChecks({ ids: [row.id] })
  res.status(201).json(check)
})

// The detail page opens from the check list, the dashboard, exceptions, reports and a job's checks.
monitoringRouter.get('/quality-checks/:id', requireAnyView('checks', 'jobs', 'dashboard', 'exceptions', 'reports'), async (req, res) => {
  const id = idParam(req)
  const { scope, departmentId } = await scopeFor(req)
  // One check opened by id (e.g. a test account's, from Create Test Check) still opens.
  const [check] = await listChecks({ ids: [id], departmentId, where: checkScopeWhere(scope) })
  if (!check) throw notFound('Quality check')
  res.json(check)
})

/** Super Admin corrections of a submitted check (services/checkEdit.ts): the form, then the save. */
const correctChecks = requireSuperAdmin('Only the Super Admin can correct quality checks')

monitoringRouter.get('/quality-checks/:id/edit', correctChecks, async (req, res) => {
  res.json(await checkEditForm(idParam(req)))
})

monitoringRouter.put('/quality-checks/:id', correctChecks, async (req, res) => {
  const id = idParam(req)
  await editCheck(req, id, checkEditInput.parse(req.body))
  const [check] = await listChecks({ ids: [id] })
  res.json(check)
})

/** The Super Admin counts a submitted check as missed (e.g. a wrong photo), or takes that back. */
const markMissedOnly = requireSuperAdmin('Only the Super Admin can mark a check as missed')

monitoringRouter.post('/quality-checks/:id/mark-missed', markMissedOnly, async (req, res) => {
  const id = idParam(req)
  await markMissed(req, id, markMissedInput.parse(req.body).reason)
  const [check] = await listChecks({ ids: [id] })
  res.json(check)
})

monitoringRouter.post('/quality-checks/:id/undo-missed', markMissedOnly, async (req, res) => {
  const id = idParam(req)
  await undoMissed(req, id)
  const [check] = await listChecks({ ids: [id] })
  res.json(check)
})

monitoringRouter.get('/exceptions', requireModule('exceptions', 'view'), async (req, res) => {
  const { from, to } = dateRange(req)
  const { departmentId, where } = await scopeFor(req)
  const checks = await listChecks({ from, to, statuses: ['EXCEPTION'], departmentId, where }, { order: 'desc' })
  res.json(
    checks
      .filter((c) => c.exception)
      .map((c) => ({
        ...c.exception!,
        checkId: c.id,
        checkCode: c.code,
        machineId: c.machineId,
        machineName: c.machineName,
        departmentName: c.departmentName,
        activityName: c.activityName,
        workerName: c.submittedByName ?? c.workerName,
        workerEmployeeId: c.submittedByEmployeeId ?? c.workerEmployeeId,
        scheduledAt: c.scheduledAt
      }))
  )
})

/**
 * Reviews an exception (Exceptions edit). Resolving it, or reopening a resolved one, is closing the
 * case: Exceptions approve.
 */
monitoringRouter.patch('/exceptions/:id', requireModule('exceptions', 'edit'), async (req, res) => {
  const id = idParam(req)
  const body = z
    .object({
      status: z.enum(['UNDER_REVIEW', 'ACKNOWLEDGED', 'ACTION_TAKEN', 'RESOLVED']),
      resolutionNotes: z.string().trim().max(1000).optional()
    })
    .parse(req.body)
  const [before] = await db.select().from(checkExceptions).where(eq(checkExceptions.id, id))
  if (!before) throw notFound('Exception')
  await assertCheckInScope(await departmentScope(req.user!), before.checkId)
  if ((body.status === 'RESOLVED') !== (before.status === 'RESOLVED') && !req.user!.actions.exceptions.approve) {
    throw forbidden('Resolving an exception needs the Exceptions approve permission')
  }
  const [row] = await db
    .update(checkExceptions)
    .set({
      status: body.status,
      resolutionNotes: body.resolutionNotes ?? before.resolutionNotes,
      reviewedById: req.user!.id
    })
    .where(eq(checkExceptions.id, id))
    .returning()
  await audit(req, 'UPDATE_EXCEPTION_STATUS', 'Exception', id, {
    oldValue: { status: before.status },
    newValue: { status: row.status, resolutionNotes: row.resolutionNotes }
  })
  res.json(row)
})

// Also feeds the missed/exception counts in the header, shown to anyone monitoring checks.
monitoringRouter.get('/dashboard', requireAnyView('dashboard', 'checks', 'exceptions'), async (req, res) => {
  const { from, to } = dateRange(req)
  await prepareRange(from, to)
  // Everyone sees the whole plant; `scope` stays in the response for older app builds that read it.
  const { scope, departmentId, where } = await scopeFor(req)

  // Counted in the database, so the figures are exact for any number of checks.
  // Status: Completed, Missed, Exception. Checks not finished yet have no status and count as open.
  // A night shift counts whole in the day it started, as in the scores.
  const period = and(inCheckDays(from, to), departmentId ? inArray(qualityChecks.departmentId, ([] as string[]).concat(departmentId)) : undefined, where)
  const counts = await db
    .select({
      machineId: qualityChecks.machineId,
      machineName: machines.name,
      // Excused checks (approved machine breakdown) are not tasks: counted on their own, never scheduled or open.
      total: sql<number>`count(*) filter (where ${qualityChecks.status} <> 'EXCUSED')::int`,
      completed: sql<number>`count(*) filter (where ${qualityChecks.status} = 'COMPLETED')::int`,
      missed: sql<number>`count(*) filter (where ${qualityChecks.status} = 'MISSED')::int`,
      exceptions: sql<number>`count(*) filter (where ${qualityChecks.status} = 'EXCEPTION')::int`,
      excused: sql<number>`count(*) filter (where ${qualityChecks.status} = 'EXCUSED')::int`
    })
    .from(qualityChecks)
    .leftJoin(machines, eq(qualityChecks.machineId, machines.id))
    .where(period)
    .groupBy(qualityChecks.machineId, machines.name)
  const byMachine = counts
    .filter((c) => c.machineId)
    .map((c) => ({
      machineId: c.machineId!,
      machineName: c.machineName ?? 'Unassigned',
      total: c.total,
      completed: c.completed,
      missed: c.missed,
      exceptions: c.exceptions,
      open: c.total - c.completed - c.missed - c.exceptions
    }))
    .sort((a, b) => a.machineName.localeCompare(b.machineName))
  // The plant's figures count tasks, as the scores do: a round over all its machines is one
  // (services/rounds.ts). By machine above, each check counts on its own machine.
  const tasks = db
    .select({ state: taskState.as('state') })
    .from(qualityChecks)
    .where(and(period, ne(qualityChecks.status, 'EXCUSED')))
    .groupBy(qualityChecks.workerId, taskKey)
    .as('tasks')
  const byState = new Map((await db.select({ state: tasks.state, n: sql<number>`count(*)::int` }).from(tasks).groupBy(tasks.state)).map((r) => [r.state, r.n]))
  const completed = byState.get('COMPLETED') ?? 0
  const missed = byState.get('MISSED') ?? 0
  const exceptions = byState.get('EXCEPTION') ?? 0
  const open = byState.get('OPEN') ?? 0
  const scheduled = completed + missed + exceptions + open
  const kpi = {
    scheduled,
    completed,
    missed,
    exceptions,
    open,
    excused: counts.reduce((n, c) => n + c.excused, 0),
    completionRate: scheduled ? Math.round((completed / scheduled) * 100) : 0
  }

  const recent = await listChecks(
    { from, to, departmentId, where: and(where, isNotNull(qualityChecks.submittedAt)) },
    { order: 'desc', orderBy: 'submittedAt', limit: 10 }
  )

  // Plant Calendar: tells the dashboard when the chosen day is a closed day.
  const closure = await closureOn(from)
  // Machine day plan of the chosen day: exactly these machines run (null: the plant calendar decides).
  const fromKey = dateKey(from)
  const plan = (await plansBetween(fromKey, fromKey)).get(fromKey)
  const machinePlan = plan ? { machineIds: [...plan], count: plan.size } : null
  res.json({ from, to, scope, kpi, byMachine: [...byMachine.values()], recent, closure, machinePlan })
})

/**
 * Traceability for the Quality Reports: per Item Code, PO No. and worker, and every reading
 * change and correction, for the same filters as the report. The detailed records themselves
 * come from /quality-checks with the same filters.
 */
monitoringRouter.get('/reports/trace', requireModule('reports', 'view'), async (req, res) => {
  const { from, to } = dateRange(req)
  const f = checkFilters.parse(req.query)
  await prepareRange(from, to)
  const { departmentId, where } = await scopeFor(req, f.departmentId)
  const base = {
    from,
    to,
    machineId: f.machineId,
    shiftId: f.shiftId,
    activityId: f.activityId,
    departmentId,
    where,
    itemCode: f.itemCode,
    jobNo: f.jobNo
  }
  const [checks, context] = await Promise.all([
    listChecks({ ...base, workerId: f.workerId, ...statusScope(f) }),
    // What can come before a reported reading: the same item/job/machine by any worker, any result.
    f.workerId || f.status.length || f.result.length ? listChecks(base) : null
  ])
  res.json(buildTraceReport(checks, context ?? checks))
})

/**
 * Item Codes and PO Nos. recorded in a period, for the report filters' suggestion lists: from
 * the checks (submitted values) and from the jobs that ran in the period. Every department's
 * values are suggested, since nobody is limited to a department.
 */
monitoringRouter.get('/reports/filter-values', requireModule('reports', 'view'), async (req, res) => {
  const { from, to } = dateRange(req)
  const { scope, where } = await scopeFor(req)
  const [fromChecks, fromJobs] = await Promise.all([
    db
      .selectDistinct({ itemCode: qualityChecks.itemCode, jobNo: qualityChecks.jobNo })
      .from(qualityChecks)
      .where(and(gte(qualityChecks.scheduledAt, from), lt(qualityChecks.scheduledAt, to), where)),
    db
      .selectDistinct({ itemCode: jobs.itemCode, jobNo: jobs.jobNo })
      .from(jobs)
      .where(and(lt(jobs.startedAt, to), or(isNull(jobs.endedAt), gte(jobs.endedAt, from)), jobScopeWhere(scope)))
  ])
  const rows = [...fromChecks, ...fromJobs]
  // Distinct ignoring case and spaces; the first spelling seen is kept.
  const distinct = (values: (string | null)[]) => {
    const seen = new Map<string, string>()
    for (const v of values) {
      const t = v?.trim()
      if (t && !seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t)
    }
    return [...seen.values()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  }
  // A field holding several codes ("FGPO123, FGPO234") offers each of them.
  res.json({ itemCodes: distinct(rows.flatMap((r) => splitCodes(r.itemCode))), jobNos: distinct(rows.flatMap((r) => splitCodes(r.jobNo, false))) })
})

/**
 * The Quality Monitoring Report as a PDF. Same filters as the checks list, so the
 * report always matches what the admin sees on screen. Downloading it needs Export Reports as
 * well as Reports.
 */
/**
 * Who may download the Quality Monitoring Report PDF: Reports export, as before; and an HOD who can
 * view Quality Monitoring (its Download Report button: the same checks they already see, read only).
 */
const qualityReportPdf: import('express').RequestHandler = (req, res, next) =>
  req.user?.role === 'HOD' && (can(req.user.actions, 'dashboard', 'view') || can(req.user.actions, 'checks', 'view'))
    ? next()
    : requireModule('reports', 'export')(req, res, next)

monitoringRouter.get('/reports/quality-monitoring.pdf', qualityReportPdf, async (req, res) => {
  const { from, to } = dateRange(req)
  const f = checkFilters.parse(req.query)
  await prepareRange(from, to)
  const { departmentId: scopedDepartment, where: scopeWhere } = await scopeFor(req, f.departmentId)

  // Human-readable names of the filters, printed in the report header.
  const labels: string[] = []
  // Each filter may hold several values (multi-select): all their names are listed.
  const namesOf = async (table: typeof machines | typeof activities | typeof shifts | typeof departments, ids?: string[]) => {
    if (!ids?.length) return []
    const rows = await db.select({ name: table.name }).from(table).where(inArray(table.id, ids))
    return rows.map((r) => r.name).sort((a, b) => a.localeCompare(b))
  }
  const add = (label: string, names: string[]) => names.length && labels.push(`${label}: ${names.join(', ')}`)
  add(f.machineId && f.machineId.length > 1 ? 'Machines' : 'Machine', await namesOf(machines, f.machineId))
  add(f.activityId && f.activityId.length > 1 ? 'Check types' : 'Check type', await namesOf(activities, f.activityId))
  if (f.workerId?.length) {
    const rows = await db.select({ name: users.name, employeeId: users.employeeId }).from(users).where(inArray(users.id, f.workerId))
    add(rows.length > 1 ? 'Workers' : 'Worker', rows.map((r) => `${r.name} (${r.employeeId})`).sort((a, b) => a.localeCompare(b)))
  }
  add(f.shiftId && f.shiftId.length > 1 ? 'Shifts' : 'Shift', await namesOf(shifts, f.shiftId))
  add(f.departmentId && f.departmentId.length > 1 ? 'Departments' : 'Department', await namesOf(departments, f.departmentId))
  if (f.itemCode) labels.push(`Item Code: ${f.itemCode}`)
  if (f.jobNo) labels.push(`PO No.: ${f.jobNo}`)
  if (f.status.length) labels.push(`Status: ${f.status.map((s) => RESULT_LABEL[s]).join(', ')}`)
  if (f.result.length) labels.push(`Result: ${f.result.map((r) => RESULT_LABEL[r]).join(', ')}`)

  // An Item Code, PO No. or worker report also gets the traceability sections. With a worker or
  // result filter, the readings that come before (by anyone) are needed to find the changes.
  const traced = !!(f.itemCode || f.jobNo || f.workerId)
  const traceContext =
    traced && (f.workerId || f.status.length || f.result.length)
      ? await listChecks({
          from,
          to,
          machineId: f.machineId,
          shiftId: f.shiftId,
          activityId: f.activityId,
          departmentId: scopedDepartment,
          where: scopeWhere,
          itemCode: f.itemCode,
          jobNo: f.jobNo
        })
      : undefined
  // Every check of the period goes in the report, however many (no limit).
  const reportFilters = {
    from,
    to,
    ...statusScope(f),
    machineId: f.machineId,
    workerId: f.workerId,
    shiftId: f.shiftId,
    activityId: f.activityId,
    departmentId: scopedDepartment,
    where: scopeWhere,
    itemCode: f.itemCode,
    jobNo: f.jobNo
  }
  const report = await buildQualityReport(reportFilters, {
    preparedBy: `${req.user!.name} (${req.user!.employeeId})`,
    uploadDir: config.uploadDir,
    filterLabels: labels,
    trace: traced ? { context: traceContext } : undefined,
    listLimit: UNLIMITED
  })
  // Laid out like the Quality Inspection Report (Report Sharing & Email): the summary and the list of
  // checks, the summaries by department, machine, worker, shift and date, then one sheet per check
  // (Missed and Open checks too) with its readings and photos.
  const ids = (await listChecks(reportFilters, { order: 'asc', limit: UNLIMITED })).map((c) => c.id)
  const order = new Map(ids.map((id, i) => [id, i]))
  const checks = (await getChecksForCrystalReport(ids)).sort((x, y) => (order.get(x.id) ?? 0) - (order.get(y.id) ?? 0))
  const scope = await departmentScope(req.user!)
  const pdf = await renderCrystalReportPdf({
    title: 'Quality Monitoring Report',
    reportId: report.meta.reportId,
    generatedAt: report.meta.generatedAt,
    companyName: report.meta.company,
    plantName: report.meta.plant ?? '',
    periodFrom: report.meta.periodFrom,
    periodTo: report.meta.periodTo,
    checks,
    // The week of the period, for the workers this user may see; with a Worker filter, only those workers.
    weekly: await weeklyScores(report.meta.periodTo, undefined, scope)
      .then((w) => (w && f.workerId?.length ? { ...w, rows: w.rows.filter((r) => f.workerId!.includes(r.workerId)) } : w))
      .catch(() => null),
    analytics: {
      preparedBy: report.meta.preparedBy,
      department: report.meta.department,
      filters: labels,
      counts: report.counts,
      completionRate: report.completionRate,
      groups: [
        { title: 'Department-wise', note: 'Each check is counted for the department it was done for.', nameHeader: 'Department', rows: report.byDepartment },
        { title: 'Machine-wise', nameHeader: 'Machine / code', rows: report.byMachine },
        { title: 'Shift-wise', nameHeader: 'Shift', rows: report.byShift },
        { title: 'Date-wise', nameHeader: 'Date', rows: report.byDate }
      ]
    }
  })
  await audit(req, 'EXPORT_REPORT', 'Report', report.meta.reportId, {
    newValue: { from, to, checks: report.counts.scheduled, filters: labels }
  })

  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', `attachment; filename="${report.meta.reportId}.pdf"`)
  res.setHeader('Content-Length', pdf.length)
  res.end(pdf)
})

/**
 * Worker Score Report (Reports → Score Summary): each worker's score with their missed and completed
 * tasks, for a period and optionally one worker (services/scoreSummaryReport.ts). The screen gets
 * the task lists for one worker only (`workerId`); the PDF has them for everyone in it and needs
 * Export Reports as well.
 */
async function scoreReportFor(req: Request, details: boolean) {
  const { from, to } = dateRange(req)
  const { workerId, departmentId } = z
    .object({
      /** One or several workers (multi-select, comma-separated). */
      workerId: idList,
      /** The workers' departments, one or several (multi-select); "none" = workers without a department. */
      departmentId: z
        .string()
        .optional()
        .transform((v) => (v ? [...new Set(v.split(',').map((x) => x.trim()).filter(Boolean))] : []))
        .pipe(z.array(z.union([z.uuid(), z.literal('none')])).max(200))
    })
    .parse(req.query)
  await prepareRange(from, to)
  const { scope, where } = await scopeFor(req)
  for (const id of workerId ?? []) await assertWorkerInScope(scope, id)
  // The screen lists one worker's tasks when exactly one is chosen; the PDF is the summary only.
  return scoreReport(from, to, {
    where,
    workerIds: workerId,
    departmentIds: departmentId.length ? departmentId : undefined,
    details: details && workerId?.length === 1,
    scopeWorkerIds: scope.restricted ? await scopedWorkerIds(scope) : null
  })
}

monitoringRouter.get('/reports/score-summary', requireModule('reports', 'view'), async (req, res) => {
  res.json(await scoreReportFor(req, true))
})

monitoringRouter.get('/reports/score-summary.pdf', requireModule('reports', 'export'), async (req, res) => {
  const report = await scoreReportFor(req, false)
  const pdf = await renderScoreReportPdf(report, `${req.user!.name} (${req.user!.employeeId})`)
  const name = `Worker-Score-Report-${report.from.replace(/-/g, '')}${report.to !== report.from ? `-${report.to.replace(/-/g, '')}` : ''}${report.worker ? `-${report.worker.employeeId.replace(/[^\w-]+/g, '_')}` : ''}`
  await audit(req, 'EXPORT_REPORT', 'Report', name, { newValue: { report: 'Worker Score Report', from: report.from, to: report.to, worker: report.pickedWorkers?.map((w) => w.employeeId).join(', ') || 'All', departments: report.departments?.join(', ') ?? 'All', ...report.totals } })
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', `attachment; filename="${name}.pdf"`)
  res.setHeader('Content-Length', pdf.length)
  res.end(pdf)
})

/**
 * Owner Report (Dashboard → Owner Report, services/ownerScoreReport.ts): every department's score, and
 * per department its managers and their team, for a period and optionally one department. No photos.
 */
const ownerOnly = requireSuperAdmin('Only the Super Admin can open the Owner Report')

monitoringRouter.get('/reports/owner-score', ownerOnly, async (_req, res) => {
  res.json({ departments: (await ownerDepartments()).map((d) => ({ id: d.id, name: d.name, workers: d.workerIds.length })) })
})

monitoringRouter.get('/reports/owner-score.pdf', ownerOnly, async (req, res) => {
  const { from, to } = dateRange(req)
  const { departmentId } = z.object({ departmentId: z.union([z.uuid(), z.literal('none')]).optional() }).parse(req.query)
  await prepareRange(from, to)
  const report = await ownerReport(from, to, departmentId)
  const pdf = await renderOwnerReportPdf(report)
  const only = departmentId ? `-${report.departments[0].name.replace(/[^\w]+/g, '-').replace(/^-|-$/g, '')}` : ''
  const name = `Owner-Report-${report.from.replace(/-/g, '')}${report.to !== report.from ? `-${report.to.replace(/-/g, '')}` : ''}${only}`
  await audit(req, 'EXPORT_REPORT', 'Report', name, { newValue: { report: 'Owner Report', from: report.from, to: report.to, departments: report.departments.map((d) => d.name).join(', ') } })
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', `attachment; filename="${name}.pdf"`)
  res.setHeader('Content-Length', pdf.length)
  res.end(pdf)
})

/**
 * Monitoring Setup — the reasons a worker may choose when marking a parameter "Not Applicable".
 *
 * Deleting is soft (isActive = false) so submitted checks keep the reason they recorded. There is
 * deliberately no "keep at least one active" rule: an admin may disable every reason. The worker
 * app still works in that case — it simply offers no reason list, so a parameter cannot be marked
 * Not Applicable by hand. A JOB_RUNNING parameter is still skipped automatically with its own
 * built-in reason (routes/worker.ts), which never comes from this table.
 */
const reasonInput = z.object({
  label: z.string().trim().min(1, 'Enter the reason').max(120),
  requiresRemark: z.boolean().optional(),
  /** Exception reasons only: the exception must name the PO No. / Item Code. Super Admin only. */
  requiresJobDetails: z.boolean().optional(),
  /** Exception reasons only: photo and video evidence, each OFF / OPTIONAL / REQUIRED. */
  photoEvidence: z.enum(['OFF', 'OPTIONAL', 'REQUIRED']).optional(),
  videoEvidence: z.enum(['OFF', 'OPTIONAL', 'REQUIRED']).optional(),
  /** Exception reasons only: a reading the worker must enter (label, e.g. "Viscosity", and unit); empty: none. */
  readingLabel: z.string().trim().max(60).nullable().optional(),
  readingUnit: z.string().trim().max(20).nullable().optional(),
  /** Exception reasons only: the worker must choose Pass or Fail. */
  requiresResult: z.boolean().optional(),
  isActive: z.boolean().optional(),
  sortOrder: z.coerce.number().int().min(0).max(9999).optional()
})

// Read by the Monitoring Setup page, the check detail (to explain an N/A) and the reports.
monitoringRouter.get('/monitoring-reasons', requireAnyView('activities', 'checks', 'exceptions'), async (_req, res) => {
  res.json(await listMonitoringReasons())
})

monitoringRouter.post('/monitoring-reasons', requireModule('activities', 'manage'), async (req, res) => {
  const body = reasonInput.parse(req.body)
  if (body.isActive === false && !isSuperAdmin(req)) await denyActivation(req, 'Reason', null, { to: false })
  const [row] = await db
    .insert(monitoringReasons)
    .values({
      label: body.label,
      requiresRemark: body.requiresRemark ?? false,
      isActive: body.isActive ?? true,
      sortOrder: body.sortOrder ?? 0
    })
    .returning()
  await audit(req, 'CREATE', 'MonitoringReason', row.id, { newValue: reasonDto(row) })
  res.status(201).json(reasonDto(row))
})

monitoringRouter.put('/monitoring-reasons/:id', requireModule('activities', 'manage'), async (req, res) => {
  const id = idParam(req)
  const body = reasonInput.parse(req.body)
  const before = await monitoringReasonById(id)
  if (!before) throw notFound('Reason')
  await assertActivation(req, 'MonitoringReason', id, before.isActive, body.isActive)
  // Fields the caller did not send keep their stored value.
  const [row] = await db
    .update(monitoringReasons)
    .set({
      label: body.label,
      requiresRemark: body.requiresRemark ?? before.requiresRemark,
      isActive: body.isActive ?? before.isActive,
      sortOrder: body.sortOrder ?? before.sortOrder,
      updatedAt: new Date()
    })
    .where(eq(monitoringReasons.id, id))
    .returning()
  await audit(req, 'UPDATE', 'MonitoringReason', id, { oldValue: reasonDto(before), newValue: reasonDto(row) })
  res.json(reasonDto(row))
})

/** Deactivates the reason (it is never deleted): the Super Admin only. */
monitoringRouter.delete('/monitoring-reasons/:id', requireModule('activities', 'manage'), async (req, res) => {
  const id = idParam(req)
  const before = await monitoringReasonById(id)
  if (!before) throw notFound('Reason')
  if (!isSuperAdmin(req)) await denyActivation(req, 'MonitoringReason', id, { to: false })
  const [row] = await db
    .update(monitoringReasons)
    .set({ isActive: false, updatedAt: new Date() })
    .where(eq(monitoringReasons.id, id))
    .returning()
  await audit(req, 'DELETE', 'MonitoringReason', id, { oldValue: reasonDto(before), newValue: reasonDto(row) })
  res.json({ result: 'disabled', ...reasonDto(row) })
})

/**
 * Exception reasons: what a worker may choose when a whole check cannot be done. Managed on the
 * Check Types page next to the N/A reasons, and read by the worker app with each check form.
 * Deactivating never deletes, so an exception raised months ago still reads the same.
 */
monitoringRouter.get('/exception-reasons', requireAnyView('activities', 'checks', 'exceptions'), async (_req, res) => {
  res.json(await listExceptionReasons())
})

/** Whether a reason needs the PO No. / Item Code is the Super Admin's decision; others keep the default. */
const JOB_DETAILS_SUPER_ADMIN = 'Only the Super Admin can decide whether a reason needs the PO No. / Item Code.'

monitoringRouter.post('/exception-reasons', requireModule('activities', 'manage'), async (req, res) => {
  const body = reasonInput.parse(req.body)
  if (body.isActive === false && !isSuperAdmin(req)) await denyActivation(req, 'Reason', null, { to: false })
  if (body.requiresJobDetails === false && req.user!.role !== 'SUPER_ADMIN') throw forbidden(JOB_DETAILS_SUPER_ADMIN)
  const [row] = await db
    .insert(exceptionReasons)
    .values({
      label: body.label,
      requiresRemark: body.requiresRemark ?? false,
      requiresJobDetails: body.requiresJobDetails ?? true,
      photoEvidence: body.photoEvidence ?? 'REQUIRED',
      videoEvidence: body.videoEvidence ?? 'OFF',
      readingLabel: body.readingLabel || null,
      readingUnit: body.readingLabel ? body.readingUnit || null : null,
      requiresResult: body.requiresResult ?? false,
      isActive: body.isActive ?? true,
      sortOrder: body.sortOrder ?? 0
    })
    .returning()
  await audit(req, 'CREATE', 'ExceptionReason', row.id, { newValue: exceptionReasonDto(row) })
  res.status(201).json(exceptionReasonDto(row))
})

monitoringRouter.put('/exception-reasons/:id', requireModule('activities', 'manage'), async (req, res) => {
  const id = idParam(req)
  const body = reasonInput.parse(req.body)
  const before = await exceptionReasonById(id)
  if (!before) throw notFound('Reason')
  await assertActivation(req, 'ExceptionReason', id, before.isActive, body.isActive)
  if (body.requiresJobDetails !== undefined && body.requiresJobDetails !== before.requiresJobDetails && req.user!.role !== 'SUPER_ADMIN') {
    throw forbidden(JOB_DETAILS_SUPER_ADMIN)
  }
  // Fields the caller did not send keep their stored value.
  const [row] = await db
    .update(exceptionReasons)
    .set({
      label: body.label,
      requiresRemark: body.requiresRemark ?? before.requiresRemark,
      requiresJobDetails: body.requiresJobDetails ?? before.requiresJobDetails,
      photoEvidence: body.photoEvidence ?? before.photoEvidence,
      videoEvidence: body.videoEvidence ?? before.videoEvidence,
      ...(body.readingLabel !== undefined
        ? { readingLabel: body.readingLabel || null, readingUnit: body.readingLabel ? body.readingUnit || null : null }
        : {}),
      requiresResult: body.requiresResult ?? before.requiresResult,
      isActive: body.isActive ?? before.isActive,
      sortOrder: body.sortOrder ?? before.sortOrder,
      updatedAt: new Date()
    })
    .where(eq(exceptionReasons.id, id))
    .returning()
  await audit(req, 'UPDATE', 'ExceptionReason', id, { oldValue: exceptionReasonDto(before), newValue: exceptionReasonDto(row) })
  res.json(exceptionReasonDto(row))
})

/** Deactivates the reason (it is never deleted): the Super Admin only. */
monitoringRouter.delete('/exception-reasons/:id', requireModule('activities', 'manage'), async (req, res) => {
  const id = idParam(req)
  const before = await exceptionReasonById(id)
  if (!before) throw notFound('Reason')
  if (!isSuperAdmin(req)) await denyActivation(req, 'ExceptionReason', id, { to: false })
  const [row] = await db
    .update(exceptionReasons)
    .set({ isActive: false, updatedAt: new Date() })
    .where(eq(exceptionReasons.id, id))
    .returning()
  await audit(req, 'DELETE', 'ExceptionReason', id, { oldValue: exceptionReasonDto(before), newValue: exceptionReasonDto(row) })
  res.json({ result: 'disabled', ...exceptionReasonDto(row) })
})

// Jobs (list, plan, detail, handover, force close) are in routes/jobs.ts.

/**
 * Machine-wise monitoring configuration for the admin Monitoring Setup screen: the check types on
 * each machine with their mode, schedules (including the live rolling timer) and parameters.
 */
monitoringRouter.get('/monitoring-overview', requireAnyView('activities', 'schedules'), async (req, res) => {
  // The running job on each machine is Jobs data: only for users who may view Jobs.
  const seesJobs = canView(req.user!.permissions, 'jobs')
  res.json({ machines: (await monitoringOverview()).map((m) => (seesJobs ? m : { ...m, runningJob: null })) })
})

/**
 * The audit log, newest first. `limit` and `offset` page through it; the number of entries the
 * filters match is sent in the `X-Total-Count` header, so the page can show "Page 2 of 17".
 * The body stays a plain array, as it always was, for callers that do not page.
 */
monitoringRouter.get('/audit-logs', requireModule('audit_logs', 'view'), async (req, res) => {
  const q = z
    .object({
      q: z.string().trim().optional(),
      entity: z.string().trim().optional(),
      limit: z.coerce.number().int().min(1).max(1000).default(300),
      offset: z.coerce.number().int().min(0).default(0),
      from: z.string().optional(),
      to: z.string().optional()
    })
    .parse(req.query)

  const where: SQL[] = []
  // Role and permission changes (and refused attempts) are the Super Admin's history only.
  if (req.user!.role !== 'SUPER_ADMIN') where.push(notInArray(auditLogs.action, PERMISSION_AUDIT_ACTIONS))
  // One entity or several, comma-separated (the multi-select filter).
  const entities = (q.entity ?? '').split(',').map((e) => e.trim()).filter(Boolean)
  if (entities.length) where.push(inArray(auditLogs.entity, entities))
  if (q.q) {
    const term = `%${q.q}%`
    where.push(or(ilike(auditLogs.action, term), ilike(auditLogs.userName, term), ilike(auditLogs.entityId, term), ilike(auditLogs.entity, term))!)
  }
  try {
    if (q.from) where.push(gte(auditLogs.createdAt, parseDateKey(q.from)))
    if (q.to) where.push(lt(auditLogs.createdAt, addDays(parseDateKey(q.to), 1)))
  } catch {
    throw badRequest('Invalid date')
  }

  const filter = where.length ? and(...where) : undefined
  const [rows, [totals]] = await Promise.all([
    db
      .select()
      .from(auditLogs)
      .where(filter)
      // id breaks ties, so paging never shows the same entry twice or skips one.
      .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
      .limit(q.limit)
      .offset(q.offset),
    db.select({ total: count() }).from(auditLogs).where(filter)
  ])
  res.setHeader('X-Total-Count', String(totals?.total ?? rows.length))
  res.json(rows)
})

// Readable by every admin-panel user: the header shows the plant name.
/**
 * The plant settings pages may read and change: the plant name and the company details on reports.
 * The settings table also holds internal values (the web push key pair, the weekly off, one-time
 * markers), which are never sent out and cannot be changed here: the Plant Calendar has its own,
 * locked, endpoint for the weekly off.
 */
const PUBLIC_SETTINGS = ['plant', 'company'] as const

monitoringRouter.get('/settings', async (_req, res) => {
  const rows = await db.select().from(settings).where(inArray(settings.key, [...PUBLIC_SETTINGS]))
  res.json(Object.fromEntries(rows.map((r) => [r.key, r.value])))
})

monitoringRouter.put('/settings', requireModule('settings', 'manage'), async (req, res) => {
  const body = z.record(z.string().min(1).max(60), z.unknown()).parse(req.body)
  if (Object.keys(body).some((key) => !(PUBLIC_SETTINGS as readonly string[]).includes(key))) {
    throw badRequest('Only the plant and company settings can be changed here')
  }
  const keys = Object.keys(body) as (typeof PUBLIC_SETTINGS)[number][]
  const before = keys.length ? await db.select().from(settings).where(inArray(settings.key, keys)) : []
  for (const key of keys) {
    const value = body[key]
    if (value === null || value === undefined) {
      await db.delete(settings).where(eq(settings.key, key))
      continue
    }
    await db
      .insert(settings)
      .values({ key, value })
      .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: new Date() } })
  }
  await audit(req, 'UPDATE_SETTINGS', 'Settings', null, {
    oldValue: Object.fromEntries(before.map((r) => [r.key, r.value])),
    newValue: body
  })
  res.json(body)
})

/**
 * Module Notification Devices: IPQC and QC dedicated phones/users.
 * Admin can view and assign which worker receives IPQC push notifications
 * and which worker receives QC push notifications.
 */
monitoringRouter.get('/notifications/module-devices', requireAnyView('settings', 'activities', 'machines', 'workers'), async (_req, res) => {
  const [assignments, workers] = await Promise.all([
    db
      .select({
        module: moduleNotificationAssignments.module,
        userId: moduleNotificationAssignments.userId,
        updatedAt: moduleNotificationAssignments.updatedAt,
        userName: users.name,
        userPhone: users.phone,
        employeeId: users.employeeId
      })
      .from(moduleNotificationAssignments)
      .leftJoin(users, eq(moduleNotificationAssignments.userId, users.id)),
    db
      .select({
        id: users.id,
        name: users.name,
        employeeId: users.employeeId,
        phone: users.phone
      })
      .from(users)
      .where(and(eq(users.isActive, true), eq(users.appAccess, true)))
      .orderBy(asc(users.name))
  ])

  const map = new Map(assignments.map((a) => [a.module, a]))
  res.json({
    ipqc: map.get('IPQC') ?? { module: 'IPQC', userId: null, userName: null, userPhone: null, employeeId: null },
    qc: map.get('QC') ?? { module: 'QC', userId: null, userName: null, userPhone: null, employeeId: null },
    workers
  })
})

const updateModuleDevicesSchema = z.object({
  ipqcUserId: z.string().uuid().nullable().optional(),
  qcUserId: z.string().uuid().nullable().optional()
})

// Choosing who receives every IPQC / QC alert is a plant setting: Settings manage only.
monitoringRouter.put('/notifications/module-devices', requireModule('settings', 'manage'), async (req, res) => {
  const body = updateModuleDevicesSchema.parse(req.body)
  const now = new Date()

  const setAssignment = async (moduleName: 'IPQC' | 'QC', userId: string | null | undefined) => {
    if (userId === undefined) return
    if (userId !== null) {
      const [user] = await db.select({ id: users.id }).from(users).where(and(eq(users.id, userId), eq(users.isActive, true)))
      if (!user) throw badRequest(`Selected user for ${moduleName} does not exist or is inactive`)
    }
    await db
      .insert(moduleNotificationAssignments)
      .values({ module: moduleName, userId, updatedAt: now, updatedById: req.user!.id })
      .onConflictDoUpdate({
        target: moduleNotificationAssignments.module,
        set: { userId, updatedAt: now, updatedById: req.user!.id }
      })
  }

  if (body.ipqcUserId !== undefined) await setAssignment('IPQC', body.ipqcUserId)
  if (body.qcUserId !== undefined) await setAssignment('QC', body.qcUserId)

  await audit(req, 'UPDATE_MODULE_NOTIFICATION_DEVICES', 'ModuleNotificationAssignments', null, { newValue: body })

  const assignments = await db
    .select({
      module: moduleNotificationAssignments.module,
      userId: moduleNotificationAssignments.userId,
      updatedAt: moduleNotificationAssignments.updatedAt,
      userName: users.name,
      userPhone: users.phone,
      employeeId: users.employeeId
    })
    .from(moduleNotificationAssignments)
    .leftJoin(users, eq(moduleNotificationAssignments.userId, users.id))

  const map = new Map(assignments.map((a) => [a.module, a]))
  res.json({
    ipqc: map.get('IPQC') ?? { module: 'IPQC', userId: null, userName: null, userPhone: null, employeeId: null },
    qc: map.get('QC') ?? { module: 'QC', userId: null, userName: null, userPhone: null, employeeId: null }
  })
})

const testModuleNotificationSchema = z.object({
  module: z.enum(['IPQC', 'QC'])
})

monitoringRouter.post('/notifications/module-devices/test', requireModule('settings', 'manage'), async (req, res) => {
  const { module: moduleName } = testModuleNotificationSchema.parse(req.body)

  const [assignment] = await db
    .select({ userId: moduleNotificationAssignments.userId })
    .from(moduleNotificationAssignments)
    .where(eq(moduleNotificationAssignments.module, moduleName))
    .limit(1)

  if (!assignment?.userId) {
    throw badRequest(`No dedicated phone/user configured for ${moduleName} yet. Please assign a user first.`)
  }

  const result = await sendTestNotification(assignment.userId, `${moduleName} Module`)
  await audit(req, 'TEST_MODULE_NOTIFICATION', 'ModuleNotificationAssignments', moduleName, { newValue: result })
  res.json({
    ok: true,
    module: moduleName,
    userId: assignment.userId,
    ...result
  })
})

