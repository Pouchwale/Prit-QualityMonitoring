import { and, asc, count, desc, eq, gte, inArray, lt, or, sql, type AnyColumn, type SQL } from 'drizzle-orm'
import { signedMediaUrl } from '../lib/mediaLinks'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '../db/client'
import {
  activities,
  checkExceptions,
  departments,
  jobs,
  leaveRequests,
  leaveTypes,
  machineBreakdowns,
  machines,
  media,
  qualityCheckValues,
  qualityChecks,
  shifts,
  users
} from '../db/schema'
import { resultOf } from '../lib/result'
import { readingText } from '../lib/validate'

const worker = alias(users, 'worker')
const submitter = alias(users, 'submitter')
const reviewer = alias(users, 'reviewer')
const leaveDecider = alias(users, 'leave_decider')

export interface CheckFilters {
  from?: Date
  to?: Date
  statuses?: (typeof qualityChecks.$inferSelect.status)[]
  /** One id, or several (any of them matches): the admin panel's multi-select filters. */
  machineId?: string | string[]
  workerId?: string | string[]
  shiftId?: string | string[]
  activityId?: string | string[]
  departmentId?: string | string[]
  module?: 'IPQC' | 'QC'
  /** Item Code / PO No. of the check or of the job it ran in; case-insensitive, whole value. */
  itemCode?: string
  jobNo?: string
  /** Part of a PO No. or Item Code (the check's own or its job's), case-insensitive: the Checks page search. */
  search?: string
  ids?: string[]
  /** Extra condition, e.g. a worker's visibility scope. */
  where?: SQL
}

export function mediaDto(row: typeof media.$inferSelect) {
  return {
    id: row.id,
    kind: row.kind,
    /** The parameter this evidence belongs to; null for overall (or legacy) check evidence. */
    parameterId: row.parameterId,
    // Signed and short-lived: only callers allowed to see this check receive it (lib/mediaLinks.ts).
    url: signedMediaUrl(row.path),
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    /** Compression (services/mediaOptimizer.ts); null for files stored before it existed. */
    processing: row.processing,
    /** Size of the file as the phone sent it. */
    originalSizeBytes: row.originalSizeBytes,
    width: row.width,
    height: row.height,
    durationSeconds: row.durationSeconds,
    capturedAt: row.capturedAt,
    createdAt: row.createdAt
  }
}

export interface ListOptions {
  order?: 'asc' | 'desc'
  /** Column to sort on. History is sorted by submission time. */
  orderBy?: 'scheduledAt' | 'submittedAt'
  limit?: number
  offset?: number
}

/**
 * The check's own Item Code / PO No., or, when it has none (e.g. a check missed during a job),
 * the one of the job it belongs to. Compared trimmed and case-insensitive, as a whole value.
 */
function matchesJobValue(column: 'item_code' | 'job_no', value: string): SQL {
  const wanted = value.trim().toLowerCase()
  const own = column === 'item_code' ? qualityChecks.itemCode : qualityChecks.jobNo
  const ofJob = column === 'item_code' ? jobs.itemCode : jobs.jobNo
  // A field may hold several values separated by commas ("FGPO123, FGPO234"): one of them matching is enough.
  const holds = (col: typeof own | typeof ofJob) =>
    sql`(lower(trim(${col})) = ${wanted} or ${wanted} = any(string_to_array(regexp_replace(lower(trim(coalesce(${col}, ''))), ${'\\s*,\\s*'}, ',', 'g'), ',')))`
  return or(
    holds(own),
    and(
      sql`coalesce(trim(${own}), '') = ''`,
      sql`exists (select 1 from ${jobs} where ${jobs.id} = ${qualityChecks.jobId} and ${holds(ofJob)})`
    )
  )!
}

/**
 * PO No. or Item Code containing `value`, on the check or on the job it ran in. Spaces, dashes and
 * other punctuation are ignored on both sides, since workers type the same code in different ways:
 * "FGPO7446" finds "FGPO-7446", "FGPO- 7446" and "fgpo 7446".
 */
function searchJobValues(value: string): SQL {
  const letters = value.toLowerCase().replace(/[^a-z0-9]/g, '')
  // Only punctuation typed: match it as typed (% and _ are not wildcards here).
  const literal = !letters
  const pattern = `%${literal ? value.trim().toLowerCase().replace(/[\\%_]/g, (c) => '\\' + c) : letters}%`
  const norm = (col: typeof qualityChecks.itemCode | typeof jobs.itemCode | typeof qualityChecks.jobNo | typeof jobs.jobNo) =>
    literal ? sql`lower(coalesce(${col}, ''))` : sql`regexp_replace(lower(coalesce(${col}, '')), '[^a-z0-9]', '', 'g')`
  const either = (item: typeof qualityChecks.itemCode | typeof jobs.itemCode, po: typeof qualityChecks.jobNo | typeof jobs.jobNo) =>
    sql`(${norm(item)} like ${pattern} or ${norm(po)} like ${pattern})`
  return or(either(qualityChecks.itemCode, qualityChecks.jobNo), sql`exists (select 1 from ${jobs} where ${jobs.id} = ${qualityChecks.jobId} and ${either(jobs.itemCode, jobs.jobNo)})`)!
}

/** column = id, or column in (ids); undefined when nothing is asked (all). */
function oneOf(column: AnyColumn, value: string | string[] | undefined): SQL | undefined {
  if (!value || (Array.isArray(value) && !value.length)) return undefined
  if (!Array.isArray(value)) return eq(column, value)
  return value.length === 1 ? eq(column, value[0]) : inArray(column, value)
}

function buildWhere(filters: CheckFilters) {
  const where: SQL[] = []
  if (filters.from) where.push(gte(qualityChecks.scheduledAt, filters.from))
  if (filters.to) where.push(lt(qualityChecks.scheduledAt, filters.to))
  if (filters.statuses?.length) where.push(inArray(qualityChecks.status, filters.statuses))
  const machine = oneOf(qualityChecks.machineId, filters.machineId)
  if (machine) where.push(machine)
  const workerAssigned = oneOf(qualityChecks.workerId, filters.workerId)
  const workerSubmitted = oneOf(qualityChecks.submittedById, filters.workerId)
  // Assigned worker, or the worker who actually submitted it.
  if (workerAssigned && workerSubmitted) where.push(or(workerAssigned, workerSubmitted)!)
  const shift = oneOf(qualityChecks.shiftId, filters.shiftId)
  if (shift) where.push(shift)
  const activity = oneOf(qualityChecks.activityId, filters.activityId)
  if (activity) where.push(activity)
  if (filters.module) where.push(eq(qualityChecks.module, filters.module))
  // The department of the work, recorded on the check. Machines are shared between departments,
  // so the machine's own department says nothing about who the check belongs to.
  const department = oneOf(qualityChecks.departmentId, filters.departmentId)
  if (department) where.push(department)
  if (filters.itemCode?.trim()) where.push(matchesJobValue('item_code', filters.itemCode))
  if (filters.jobNo?.trim()) where.push(matchesJobValue('job_no', filters.jobNo))
  if (filters.search?.trim()) where.push(searchJobValues(filters.search))
  if (filters.where) where.push(filters.where)
  if (filters.ids) where.push(inArray(qualityChecks.id, filters.ids.length ? filters.ids : ['00000000-0000-0000-0000-000000000000']))

  return where.length ? and(...where) : undefined
}

/** Number of checks matching the filters, for pagination. */
export async function countChecks(filters: CheckFilters) {
  const [row] = await db
    .select({ n: count() })
    .from(qualityChecks)
    .leftJoin(machines, eq(qualityChecks.machineId, machines.id))
    .where(buildWhere(filters))
  return row?.n ?? 0
}

/** Lists checks with names, submitted values, media and exception details. */
export async function listChecks(filters: CheckFilters, options: ListOptions = {}) {
  const { order = 'asc', orderBy = 'scheduledAt', limit = 5000, offset = 0 } = options
  const sortColumn = orderBy === 'submittedAt' ? qualityChecks.submittedAt : qualityChecks.scheduledAt

  const rows = await db
    .select({
      check: qualityChecks,
      machineName: machines.name,
      machineCode: machines.code,
      departmentId: departments.id,
      departmentName: departments.name,
      activityName: activities.name,
      activityModule: activities.module,
      workerName: worker.name,
      workerEmployeeId: worker.employeeId,
      shiftName: shifts.name,
      submittedByName: submitter.name,
      submittedByEmployeeId: submitter.employeeId,
      /** The production job this check belongs to, when it was done during one. */
      itemCodeOfJob: jobs.itemCode,
      jobNoOfJob: jobs.jobNo,
      jobStartedAt: jobs.startedAt,
      jobEndedAt: jobs.endedAt,
      /** EXCUSED checks: the approved machine breakdown that excused them. */
      breakdown: {
        id: machineBreakdowns.id,
        code: machineBreakdowns.code,
        reason: machineBreakdowns.reason,
        remark: machineBreakdowns.remark,
        photoPath: machineBreakdowns.photoPath,
        startedAt: machineBreakdowns.startedAt,
        endsAt: machineBreakdowns.endsAt,
        decidedByName: machineBreakdowns.decidedByName,
        decidedAt: machineBreakdowns.decidedAt,
        decisionComment: machineBreakdowns.decisionComment
      },
      /** EXCUSED checks: the approved Late Entry / Early Exit that excused them. */
      leaveExcuse: {
        id: leaveRequests.id,
        kind: leaveTypes.kind,
        typeName: leaveTypes.name,
        date: leaveRequests.startDate,
        requestedTime: leaveRequests.requestedTime,
        reason: leaveRequests.reason,
        decidedByName: leaveDecider.name,
        decidedAt: leaveRequests.decidedAt,
        decisionComment: leaveRequests.decisionComment
      }
    })
    .from(qualityChecks)
    .leftJoin(machines, eq(qualityChecks.machineId, machines.id))
    .leftJoin(departments, eq(qualityChecks.departmentId, departments.id))
    .innerJoin(activities, eq(qualityChecks.activityId, activities.id))
    .leftJoin(worker, eq(qualityChecks.workerId, worker.id))
    .leftJoin(shifts, eq(qualityChecks.shiftId, shifts.id))
    .leftJoin(submitter, eq(qualityChecks.submittedById, submitter.id))
    .leftJoin(jobs, eq(qualityChecks.jobId, jobs.id))
    .leftJoin(machineBreakdowns, eq(qualityChecks.breakdownId, machineBreakdowns.id))
    .leftJoin(leaveRequests, eq(qualityChecks.leaveRequestId, leaveRequests.id))
    .leftJoin(leaveTypes, eq(leaveRequests.leaveTypeId, leaveTypes.id))
    .leftJoin(leaveDecider, eq(leaveRequests.decidedById, leaveDecider.id))
    .where(buildWhere(filters))
    .orderBy(order === 'asc' ? asc(sortColumn) : desc(sortColumn))
    .limit(limit)
    .offset(offset)

  const ids = rows.map((r) => r.check.id)
  const [values, mediaRows, exceptionRows] = ids.length
    ? await Promise.all([
        db.select().from(qualityCheckValues).where(inArray(qualityCheckValues.checkId, ids)).orderBy(asc(qualityCheckValues.sortOrder)),
        db.select().from(media).where(inArray(media.checkId, ids)),
        db
          .select({ exception: checkExceptions, reviewedByName: reviewer.name })
          .from(checkExceptions)
          .leftJoin(reviewer, eq(checkExceptions.reviewedById, reviewer.id))
          .where(inArray(checkExceptions.checkId, ids))
      ])
    : [[], [], []]

  const exceptionIds = exceptionRows.map((e) => e.exception.id)
  const exceptionMedia = exceptionIds.length
    ? await db.select().from(media).where(inArray(media.exceptionId, exceptionIds))
    : []

  return rows.map((r) => {
    const exc = exceptionRows.find((e) => e.exception.checkId === r.check.id)
    return {
      id: r.check.id,
      code: r.check.code,
      scheduleId: r.check.scheduleId,
      machineId: r.check.machineId,
      machineName: r.machineName,
      machineCode: r.machineCode,
      departmentId: r.departmentId,
      departmentName: r.departmentName,
      activityId: r.check.activityId,
      activityName: r.activityName,
      module: (r.check.module ?? r.activityModule ?? 'IPQC') as 'IPQC' | 'QC',
      workerId: r.check.workerId,
      workerName: r.workerName,
      workerEmployeeId: r.workerEmployeeId,
      shiftId: r.check.shiftId,
      shiftName: r.shiftName,
      scheduledAt: r.check.scheduledAt,
      windowEndsAt: r.check.windowEndsAt,
      status: r.check.status,
      /** Overall result: Completed, Missed, Exception or Excused (null while still open). */
      result: resultOf(r.check.status),
      /** Excused checks: the approved machine breakdown, its reason and who approved it (audit). */
      breakdown:
        r.check.breakdownId && r.breakdown?.id
          ? (({ photoPath, ...b }) => ({ ...b, photoUrl: photoPath ? signedMediaUrl(photoPath) : null }))(r.breakdown)
          : null,
      /** Excused checks: the approved Late Entry / Early Exit, its time and who approved it (audit). */
      leaveExcuse: r.check.leaveRequestId && r.leaveExcuse?.id ? r.leaveExcuse : null,
      itemCode: r.check.itemCode,
      jobNo: r.check.jobNo,
      /** MANUAL when the worker started the check, NOTIFICATION when the scheduler did. */
      submissionType: r.check.submissionType,
      /** SCHEDULED (shift schedule) or a job check: JOB_START, JOB_INTERVAL, JOB_END. */
      kind: r.check.kind,
      /** When the "check is due" notification was sent (null: not sent). */
      notifiedAt: r.check.notifiedAt,
      /** Job checks: the parameters this check asks for (null: every parameter of the check type). */
      parameterIds: r.check.parameterIds,
      jobId: r.check.jobId,
      /** The production job the check was done in, or null when no job was running. */
      job:
        r.check.jobId && r.jobNoOfJob !== null
          ? { id: r.check.jobId, itemCode: r.itemCodeOfJob, jobNo: r.jobNoOfJob, startedAt: r.jobStartedAt, endedAt: r.jobEndedAt }
          : null,
      /** When the next check of this schedule became due, worked out at submission. */
      nextDueAt: r.check.nextDueAt,
      submittedAt: r.check.submittedAt,
      submittedById: r.check.submittedById,
      submittedByName: r.submittedByName,
      submittedByEmployeeId: r.submittedByEmployeeId,
      deviceInfo: r.check.deviceInfo,
      values: values
        .filter((v) => v.checkId === r.check.id)
        .map((v) => ({
          parameterId: v.parameterId,
          parameterName: v.parameterName,
          parameterType: v.parameterType,
          unit: v.unit,
          rule: v.rule,
          value: v.value,
          result: v.result,
          /** Marked Not Applicable by the worker (or because no job was running). */
          notApplicable: v.notApplicable,
          naReason: v.naReason,
          naRemark: v.naRemark,
          appliesWhen: v.appliesWhen
        })),
      media: mediaRows.filter((m) => m.checkId === r.check.id).map(mediaDto),
      exception: exc
        ? {
            id: exc.exception.id,
            reason: exc.exception.reason,
            remark: exc.exception.remark,
            /** The reading the reason asked for, e.g. "Viscosity: 21.5 sec" (null: none), and its parts. */
            reading: readingText(exc.exception),
            readingLabel: exc.exception.readingLabel,
            readingValue: exc.exception.readingValue,
            readingUnit: exc.exception.readingUnit,
            status: exc.exception.status,
            reviewedByName: exc.reviewedByName,
            resolutionNotes: exc.exception.resolutionNotes,
            createdAt: exc.exception.createdAt,
            media: exceptionMedia.filter((m) => m.exceptionId === exc.exception.id).map(mediaDto)
          }
        : null
    }
  })
}

export type CheckDto = Awaited<ReturnType<typeof listChecks>>[number]
