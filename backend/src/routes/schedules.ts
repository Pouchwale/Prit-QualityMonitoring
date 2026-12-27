import { Router } from 'express'
import { z } from 'zod'
import { and, asc, eq, ne, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { activities, departments, machineActivities, machines, schedules, shifts, users } from '../db/schema'
import { hhmm, idParam, optionalUuid } from '../lib/validate'
import { badRequest, conflict, notFound } from '../lib/http'
import { audit, snapshot } from '../lib/audit'
import { invalidateCheckGeneration, removeUpcomingChecks } from '../services/checkGenerator'
import { departmentScope, scopedWorkerIds, type DepartmentScope } from '../services/departmentScope'
import { HttpError } from '../lib/http'
import { accessOff } from '../services/workerAccess'

/**
 * Whether a schedule is in a Manager's area (services/departmentScope.ts): its module (IPQC / QC),
 * and its worker (a worker schedule) or its department (a machine schedule). Others: always.
 */
async function scheduleInScope(scope: DepartmentScope, row: { module: string | null; workerId: string | null; departmentId: string | null }, workerIds?: string[] | null) {
  if (!scope.restricted) return true
  if (scope.missingDepartment || !scope.modules.includes((row.module ?? 'IPQC') as 'IPQC' | 'QC')) return false
  if (row.workerId) return (workerIds ?? (await scopedWorkerIds(scope)) ?? []).includes(row.workerId)
  // A Manager limited to chosen workers sees only those workers' schedules.
  if (scope.workerIds) return false
  return !!row.departmentId && scope.departmentIds.includes(row.departmentId)
}
async function assertScheduleInScope(scope: DepartmentScope, row: { module: string | null; workerId: string | null; departmentId: string | null }) {
  if (!(await scheduleInScope(scope, row))) throw new HttpError(403, 'This schedule belongs to another department')
}

export const schedulesRouter = Router()

const input = z
  .object({
    machineId: optionalUuid,
    activityId: z.uuid('Choose a quality check'),
    shiftId: optionalUuid,
    workerId: optionalUuid,
    departmentId: optionalUuid,
    module: z.enum(['IPQC', 'QC']).default('IPQC'),
    intervalMinutes: z.coerce.number().int().min(5, 'Minimum frequency is 5 minutes').max(1440),
    /**
     * INTERVAL: checks all through the shift/window. JOB: only while a job runs on the machine.
     * Left as it is when not sent, so older screens keep the stored mode.
     */
    mode: z.enum(['INTERVAL', 'JOB']).optional(),
    startTime: hhmm.nullish().or(z.literal('')).transform((v) => v || null),
    endTime: hhmm.nullish().or(z.literal('')).transform((v) => v || null),
    isActive: z.boolean().default(true)
  })
  .refine((s) => (s.startTime === null) === (s.endTime === null), {
    message: 'Set both start and end time, or leave both empty to use the shift times',
    path: ['startTime']
  })

/**
 * A schedule given to a worker must name an active worker whose quality role covers the schedule's
 * module (IPQC, QC or both): the worker app shows a worker every check assigned to them.
 */
async function assertScheduleWorker(workerId: string | null, module: 'IPQC' | 'QC') {
  if (!workerId) return
  const [worker] = await db
    .select({ role: users.role, isActive: users.isActive, name: users.name, qualityRole: users.workerQualityRole })
    .from(users)
    .where(eq(users.id, workerId))
  if (!worker || worker.role !== 'WORKER' || !worker.isActive) throw badRequest('Choose an active worker')
  const covers = worker.qualityRole === 'BOTH' || worker.qualityRole === module
  if (!covers) throw badRequest(`${worker.name} does ${worker.qualityRole} checks; this schedule is ${module}.`)
}

/** Refuses a second active schedule for the same machine, check type, shift and worker. */
async function assertNotDuplicate(row: { machineId: string | null; activityId: string; shiftId: string | null; workerId: string | null; isActive: boolean }, exceptId?: string) {
  if (!row.isActive) return
  const [same] = await db
    .select({ id: schedules.id })
    .from(schedules)
    .where(
      and(
        eq(schedules.isActive, true),
        eq(schedules.activityId, row.activityId),
        sql`${schedules.machineId} is not distinct from ${row.machineId}`,
        sql`${schedules.shiftId} is not distinct from ${row.shiftId}`,
        sql`${schedules.workerId} is not distinct from ${row.workerId}`,
        exceptId ? ne(schedules.id, exceptId) : undefined
      )
    )
    .limit(1)
  if (same) throw conflict('An active schedule for this machine, check type, shift and worker already exists. Edit that one instead.')
}

async function validateRefs(data: z.infer<typeof input>) {
  if (data.machineId) {
    // Keep the machine ↔ quality check mapping in sync with schedules.
    await db.insert(machineActivities).values({ machineId: data.machineId, activityId: data.activityId }).onConflictDoNothing()
  }
}

/**
 * A fingerprint of the schedule list: it changes whenever a schedule is added, edited, removed or
 * moved to another shift (e.g. a worker's shift changed in Workers & Users), a shift is edited, or
 * a worker's access is turned off or on.
 * The Check Schedules page asks for it every few seconds and reloads the list only when it changed,
 * so every open page shows the change without a manual refresh.
 */
schedulesRouter.get('/version', async (_req, res) => {
  const [row] = await db
    .select({
      count: sql<number>`count(*)::int`,
      schedules: sql<string | null>`max(${schedules.updatedAt})::text`,
      shifts: sql<string | null>`(select max(${shifts.updatedAt})::text from ${shifts})`,
      blocked: sql<string | null>`(select md5(string_agg(${users.id}::text, ',' order by ${users.id})) from ${users} where ${accessOff})`
    })
    .from(schedules)
  res.setHeader('Cache-Control', 'no-store')
  res.json({ version: `${row.count}|${row.schedules ?? ''}|${row.shifts ?? ''}|${row.blocked ?? ''}` })
})

schedulesRouter.get('/', async (req, res) => {
  const scope = await departmentScope(req.user!)
  const workerIds = await scopedWorkerIds(scope)
  const rows = await db
    .select({
      schedule: schedules,
      machineName: machines.name,
      activityName: activities.name,
      activityModule: activities.module,
      departmentName: departments.name,
      shiftName: shifts.name,
      shiftStartTime: shifts.startTime,
      shiftEndTime: shifts.endTime,
      workerName: users.name,
      workerEmployeeId: users.employeeId,
      workerQualityRole: users.workerQualityRole,
      // The worker's access is off (services/workerAccess.ts): the schedule makes no tasks meanwhile.
      workerDisabled: sql<boolean>`coalesce(${accessOff}, false)`
    })
    .from(schedules)
    .innerJoin(activities, eq(schedules.activityId, activities.id))
    .leftJoin(machines, eq(schedules.machineId, machines.id))
    .leftJoin(shifts, eq(schedules.shiftId, shifts.id))
    .leftJoin(departments, eq(schedules.departmentId, departments.id))
    .leftJoin(users, eq(schedules.workerId, users.id))
    .orderBy(asc(activities.name), asc(schedules.startTime))

  // A Manager sees the schedules of their own area only.
  const mine = []
  for (const r of rows) if (await scheduleInScope(scope, r.schedule, workerIds)) mine.push(r)
  res.json(mine.map(({ schedule, ...names }) => ({ ...schedule, ...names, checkWorkers: [] })))
})

schedulesRouter.post('/', async (req, res) => {
  const data = input.parse(req.body)
  await validateRefs(data)
  // If departmentId is missing, inherit from activity
  let departmentId = data.departmentId
  let module = data.module
  let shiftId = data.shiftId
  let startTime = data.startTime
  let endTime = data.endTime

  if (data.workerId) {
    const [worker] = await db.select({ shiftId: users.shiftId }).from(users).where(eq(users.id, data.workerId))
    if (worker?.shiftId) {
      shiftId = worker.shiftId
      const [shift] = await db.select().from(shifts).where(eq(shifts.id, shiftId))
      if (shift) {
        startTime = shift.startTime
        endTime = shift.endTime
      }
    }
  }

  if (shiftId && (!startTime || !endTime)) {
    const [shift] = await db.select().from(shifts).where(eq(shifts.id, shiftId))
    if (shift) {
      startTime ??= shift.startTime
      endTime ??= shift.endTime
    }
  }

  if (!departmentId || !module) {
    const [act] = await db.select().from(activities).where(eq(activities.id, data.activityId))
    if (act) {
      departmentId ??= act.departmentId ?? null
      module ??= act.module ?? 'IPQC'
    }
  }
  await assertScheduleWorker(data.workerId, module)
  await assertScheduleInScope(await departmentScope(req.user!), { module, workerId: data.workerId, departmentId: departmentId ?? null })
  await assertNotDuplicate({ machineId: data.machineId, activityId: data.activityId, shiftId: shiftId ?? null, workerId: data.workerId, isActive: data.isActive })
  const { mode, ...rest } = data
  const [row] = await db
    .insert(schedules)
    .values({ ...rest, shiftId: shiftId ?? null, startTime: startTime ?? null, endTime: endTime ?? null, departmentId: departmentId ?? null, module, ...(mode === undefined ? {} : { mode }) })
    .returning()
  invalidateCheckGeneration()
  await audit(req, 'CREATE_SCHEDULE', 'Schedule', row.id, { newValue: snapshot(row) })
  res.status(201).json(row)
})

schedulesRouter.put('/:id', async (req, res) => {
  const id = idParam(req)
  const data = input.parse(req.body)
  const [before] = await db.select().from(schedules).where(eq(schedules.id, id))
  if (!before) throw notFound('Schedule')
  const scope = await departmentScope(req.user!)
  await assertScheduleInScope(scope, before)
  await validateRefs(data)
  let departmentId = data.departmentId ?? before.departmentId
  let module = data.module ?? before.module
  let shiftId = data.shiftId ?? before.shiftId
  let startTime = data.startTime ?? before.startTime
  let endTime = data.endTime ?? before.endTime

  const targetWorkerId = data.workerId !== undefined ? data.workerId : before.workerId
  if (targetWorkerId) {
    const [worker] = await db.select({ shiftId: users.shiftId }).from(users).where(eq(users.id, targetWorkerId))
    if (worker?.shiftId) {
      shiftId = worker.shiftId
      const [shift] = await db.select().from(shifts).where(eq(shifts.id, shiftId))
      if (shift) {
        startTime = shift.startTime
        endTime = shift.endTime
      }
    }
  }

  if (shiftId && (!startTime || !endTime)) {
    const [shift] = await db.select().from(shifts).where(eq(shifts.id, shiftId))
    if (shift) {
      startTime ??= shift.startTime
      endTime ??= shift.endTime
    }
  }

  if (!departmentId || !module) {
    const [act] = await db.select().from(activities).where(eq(activities.id, data.activityId))
    if (act) {
      departmentId ??= act.departmentId ?? null
      module ??= act.module ?? 'IPQC'
    }
  }
  await assertScheduleWorker(data.workerId, module)
  await assertScheduleInScope(scope, { module, workerId: data.workerId, departmentId: departmentId ?? null })
  await assertNotDuplicate({ machineId: data.machineId, activityId: data.activityId, shiftId: shiftId ?? null, workerId: data.workerId, isActive: data.isActive }, id)
  const { mode, ...rest } = data
  const [row] = await db
    .update(schedules)
    .set({ ...rest, shiftId: shiftId ?? null, startTime: startTime ?? null, endTime: endTime ?? null, departmentId: departmentId ?? null, module, ...(mode === undefined ? {} : { mode }) })
    .where(eq(schedules.id, id))
    .returning()
  await removeUpcomingChecks({ scheduleId: id })
  await audit(req, 'UPDATE_SCHEDULE', 'Schedule', id, { oldValue: snapshot(before), newValue: snapshot(row) })
  res.json(row)
})

schedulesRouter.delete('/:id', async (req, res) => {
  const id = idParam(req)
  const [before] = await db.select().from(schedules).where(eq(schedules.id, id))
  if (!before) throw notFound('Schedule')
  await assertScheduleInScope(await departmentScope(req.user!), before)
  await removeUpcomingChecks({ scheduleId: id })
  await db.delete(schedules).where(eq(schedules.id, id))
  await audit(req, 'DELETE_SCHEDULE', 'Schedule', id, { oldValue: snapshot(before) })
  res.json({ result: 'deleted' })
})
