import { Router } from 'express'
import { z } from 'zod'
import { and, asc, desc, eq, exists, gte, inArray, isNotNull, isNull, lt, max, ne, notExists, or, sql, type SQL } from 'drizzle-orm'
import { config } from '../config'
import { db, withDbRetry } from '../db/client'
import {
  activities,
  activityParameters,
  departmentMappings,
  departments,
  jobHandovers,
  machineActivities,
  machineDepartments,
  machines,
  checkExceptions,
  media,
  monitoringReasons,
  parameters,
  pushTokens,
  qualityCheckValues,
  qualityChecks,
  scheduleTimers,
  schedules,
  shifts,
  users,
} from '../db/schema'
import { byShiftName } from '../lib/shiftOrder'
import { exceptionDetailsError, idParam, itemCodesMatch, readingText, validItemCode, validReading, VISCOSITY_MACHINE_REASON, VISCOSITY_NA_ITEM_CODES, VISCOSITY_SKIPPED_REASON, viscosityNaRule } from '../lib/validate'
import { badRequest, conflict, forbidden, notFound } from '../lib/http'
import { requireModule } from '../lib/permissions'
import { audit } from '../lib/audit'
import { MINUTE, PLANT_TIMEZONE, addDays, dateKey, formatLocalTime, parseDateKey, startOfDay } from '../lib/time'
import { maintenanceCuts } from '../services/breakdownWindow'
import { checkLocked, checkLockedMessage } from '../services/checkLock'
import { countChecks, listChecks, type CheckDto } from '../services/checks'
import { roundNameOf } from '../services/rounds'
import { missedSeen, unseenMissed } from '../services/markMissed'
import {
  MIN_MANUAL_WINDOW_MINUTES,
  currentSchedule,
  makeCheckCode,
  prepareChecks,
  prepareChecksForRead,
  refreshStatuses,
  removePendingJobChecks
} from '../services/checkGenerator'
import { activeMeasureFields, emptyValue, isEmpty, notApplicableValue, PHOTO_VALUE, readingValue, ruleText } from '../services/evaluate'
import { jobById, jobDtoById, plannedJobs, runningJob, runningJobs, type JobDto } from '../services/jobs'
import {
  PRE_START_INCOMPLETE,
  RUNNING_STATUSES,
  activateIfStarted,
  completeIfEnded,
  handover,
  intervalDueTimes,
  jobCheckPlan,
  jobCheckTypes,
  jobCheckTypesFor,
  jobDepartmentFor,
  jobHandoverList,
  requestEnd,
  startIntervalCheckNow,
  startJob
} from '../services/jobMonitoring'
import { normalizeItemCode, requireItemCodeDepartment } from '../services/itemCodeDepartment'
import { checkTypeInDepartment, checkTypeInScope, jobDepartmentOptions, userDepartmentId, userDepartmentScope } from '../services/checkTypeScope'
import { VOICE_LANGUAGES, sendToUser } from '../services/notifications'
import { resetScheduleTimer, settleNextDue } from '../services/monitoringTimer'
import { exceptionReasonsForWorker } from '../services/exceptionConfig'
import {
  checkEvidenceUpload,
  cleanupTemp,
  evidenceUpload,
  fieldKind,
  fieldParameterId,
  filesByField,
  removeStored,
  stageUpload,
  storeEvidence,
  withStagedFiles,
  type EvidenceInput,
  type StoredEvidence,
  type UploadedFiles
} from '../services/uploads'
import { requestVideoProcessing } from '../services/mediaOptimizer'
import { inCheckDays, overallScores, performanceOf, weeklyScores } from '../services/performance'
import { workerAwards } from '../services/awards'
import { markOnNetwork } from '../services/wifiRule'
import { performanceRange } from './performance'
import { shiftAt } from '../services/shiftTime'
import { loadProfile } from './auth'
import { webPushPublicKey } from '../services/webPush'
import { lockedMachine } from '../services/machineLock'
import { clearUnneededViscosity, viscosityOffMachines } from '../services/viscosityRule'
import { machineClosureOn, machineClosuresOn, type MachineClosure } from '../services/machineDays'
import { onDutyDays, ownWeeklyOffWorkers } from '../services/dayOffs'
import { workerDayPlans } from '../services/leave'

export const workerRouter = Router()

/**
 * Checks a worker may see and submit: the checks assigned to them. The quality role (IPQC, QC or
 * BOTH) decides which checks a worker is given, when a schedule is set up for them
 * (routes/schedules.ts) and when they start one by hand (below); a check assigned to them is always
 * theirs to do, so it can never be left open where nobody can reach it. The checks of a job go to the
 * worker holding the job, whatever its module.
 */
async function workerScope(userId: string): Promise<SQL> {
  return eq(qualityChecks.workerId, userId)
}

const QUALITY_ROLE_MODULES: Record<string, readonly string[]> = { IPQC: ['IPQC'], QC: ['QC'], BOTH: ['IPQC', 'QC'] }

/** Refuses a check of a module (IPQC / QC) the worker's quality role does not cover. */
async function assertQualityRole(userId: string, module: 'IPQC' | 'QC', checkTypeName: string) {
  const [user] = await db.select({ role: users.workerQualityRole }).from(users).where(eq(users.id, userId))
  const allowed = QUALITY_ROLE_MODULES[user?.role ?? 'IPQC'] ?? ['IPQC']
  if (!allowed.includes(module)) {
    throw forbidden(`${checkTypeName} is a ${module} check. Your account does ${allowed.join(' and ')} checks.`)
  }
}

/**
 * The machines a worker may use: active machines that Check Types link to an active check type of
 * the worker's quality role (IPQC, QC or both). That link is where admins split IPQC and QC
 * machines, so a change there or to the worker's role applies on the next request.
 */
export async function roleMachineIds(userId: string): Promise<string[]> {
  const [user] = await db.select({ role: users.workerQualityRole, departmentId: users.departmentId }).from(users).where(eq(users.id, userId))
  const modules = (QUALITY_ROLE_MODULES[user?.role ?? 'IPQC'] ?? ['IPQC']) as ('IPQC' | 'QC')[]
  // A QC-only worker (Pouch or Lamination) sees only the machines of their own department; a machine
  // with no department set is open to all, as in Machines settings. IPQC and both-role workers are unchanged.
  const ownOnly = user?.role === 'QC' && !!user.departmentId
  const rows = await db
    .selectDistinct({ id: machines.id })
    .from(machines)
    .innerJoin(machineActivities, eq(machineActivities.machineId, machines.id))
    .innerJoin(activities, eq(activities.id, machineActivities.activityId))
    .where(
      and(
        eq(machines.isActive, true),
        eq(activities.isActive, true),
        inArray(activities.module, modules),
        ownOnly
          ? or(
              notExists(db.select({ x: sql`1` }).from(machineDepartments).where(eq(machineDepartments.machineId, machines.id))),
              exists(db.select({ x: sql`1` }).from(machineDepartments).where(and(eq(machineDepartments.machineId, machines.id), eq(machineDepartments.departmentId, user!.departmentId!))))
            )
          : undefined
      )
    )
  return rows.map((r) => r.id)
}

/** Refuses a machine outside the worker's IPQC / QC machines (roleMachineIds). */
async function assertRoleMachine(userId: string, machineId: string) {
  if (!(await roleMachineIds(userId)).includes(machineId)) {
    throw forbidden('This machine is not one of your machines. Ask your administrator to assign it.')
  }
}

/**
 * Refuses a machine picked for a check that has none: it must be one of the worker's machines and
 * linked to this check's type in Check Types, so Lamination work cannot be saved on a Pouch machine.
 */
export async function assertCheckMachine(userId: string, machineId: string, activityId: string) {
  await assertRoleMachine(userId, machineId)
  const [link] = await db
    .select({ machineId: machineActivities.machineId })
    .from(machineActivities)
    .where(and(eq(machineActivities.machineId, machineId), eq(machineActivities.activityId, activityId)))
    .limit(1)
  if (!link) throw badRequest('This machine is not set up for this check type. Select another machine.')
}

/**
 * An IPQC worker stays on the machine of their first check of the shift (services/machineLock.ts):
 * another one needs an approved Machine Change. A check type not set up for that machine is free.
 */
async function assertOwnMachine(userId: string, machineId: string, activity: { id: string; module: 'IPQC' | 'QC' }) {
  if (activity.module !== 'IPQC') return
  const own = await lockedMachine(userId)
  if (!own || own.id === machineId) return
  const linked = await checkMachineRows(userId, activity.id, null)
  if (linked.some((m) => m.id === own.id)) {
    throw badRequest(`You are on ${own.name} this shift. To check another machine, send a Machine Change request from the Leave tab.`)
  }
}

/** A check type linked to no machine in Check Types is done without one. */
async function checkTypeUsesMachine(activityId: string) {
  const [link] = await db
    .select({ machineId: machineActivities.machineId })
    .from(machineActivities)
    .where(eq(machineActivities.activityId, activityId))
    .limit(1)
  return !!link
}

/** Every machine a worker may pick from: their IPQC / QC machines that are running today. */
export async function workableMachineIds(userId: string): Promise<string[]> {
  const mine = await roleMachineIds(userId)
  if (!mine.length) return []
  const rows = await db
    .select({ id: machines.id })
    .from(machines)
    .where(and(inArray(machines.id, mine), eq(machines.status, 'ACTIVE')))
  return rows.map((r) => r.id)
}

/** The Registration check: its photos and videos have their own folder, which the plant keeps on the D: drive. */
const REGISTRATION_CODE = 'POUCH-REGISTRATION-IPQC'

function openState(check: { status: CheckDto['status']; scheduledAt: Date; leaveExcuse?: CheckDto['leaveExcuse']; markedMissed?: CheckDto['markedMissed']; notNeeded?: boolean; reminderOpensAt?: Date | null }): { canSubmit: boolean; message: string | null } {
  switch (check.status) {
    case 'DUE':
    case 'IN_PROGRESS':
      return { canSubmit: true, message: null }
    case 'PENDING': {
      // Time lock (services/checkLock.ts): a check opens at its scheduled time, never before.
      // A reminder-only check opens one interval earlier: any time, the alert only reminds (not just after an exception).
      const opensAt = check.reminderOpensAt ?? new Date(check.scheduledAt)
      return Date.now() >= opensAt.getTime()
        ? { canSubmit: true, message: null }
        : { canSubmit: false, message: checkLockedMessage(opensAt) }
    }
    case 'COMPLETED':
      return { canSubmit: false, message: 'This check is already submitted.' }
    case 'EXCEPTION':
      return { canSubmit: false, message: 'An exception was already raised for this check.' }
    case 'MISSED':
      return {
        canSubmit: false,
        message: check.markedMissed ? `Marked as missed by the Super Admin: ${check.markedMissed.reason}` : 'This check was missed. The time window is over.'
      }
    case 'EXCUSED':
      if (check.notNeeded) return { canSubmit: false, message: 'White Viscosity is not needed here, so this check is not counted.' }
      return { canSubmit: false, message: check.leaveExcuse ? `This check was excused: your ${check.leaveExcuse.typeName} was approved.` : 'This check was excused: the machine was not running.' }
  }
}

function summary(check: CheckDto) {
  return {
    id: check.id,
    code: check.code,
    scheduleId: check.scheduleId,
    /** Pouch and Lamination: the round (one task over all its machines) this check is part of. */
    round: check.roundKey ? { key: check.roundKey, name: roundNameOf(check.roundKey)! } : null,
    machineId: check.machineId,
    machineName: check.machineName,
    machineCode: check.machineCode,
    departmentName: check.departmentName,
    activityName: check.activityName,
    module: check.module ?? 'IPQC',
    scheduledAt: check.scheduledAt,
    windowEndsAt: check.windowEndsAt,
    /** Done any time in the shift; scheduledAt is only the next reminder. */
    reminderOnly: !!check.reminderOpensAt,
    status: check.status,
    result: check.result,
    itemCode: check.itemCode,
    jobNo: check.jobNo,
    submissionType: check.submissionType,
    /** SCHEDULED, or a job check: JOB_START, JOB_INTERVAL, JOB_END. */
    kind: check.kind,
    jobId: check.jobId,
    nextDueAt: check.nextDueAt,
    submittedAt: check.submittedAt,
    /** Submitted, then marked as missed by the Super Admin: why (null otherwise). */
    missedReason: check.markedMissed?.reason ?? null,
    /** White Viscosity the machine or the item did not need: counted nowhere. */
    notNeeded: check.notNeeded,
    ...openState(check)
  }
}

async function loadWorkerCheck(userId: string, checkId: string) {
  const [check] = await listChecks({ ids: [checkId], where: await workerScope(userId) })
  if (!check) throw notFound('Check')
  return check
}

/** The form's parameters: every enabled one of the check type, or only those a job check asks for. */
async function formParameters(activityId: string, only: string[] | null = null) {
  const rows = await db
    .select({
      id: parameters.id,
      name: parameters.name,
      type: parameters.type,
      unit: parameters.unit,
      minValue: parameters.minValue,
      maxValue: parameters.maxValue,
      options: parameters.options,
      materialOptions: parameters.materialOptions,
      multiSelect: parameters.multiSelect,
      measureFields: parameters.measureFields,
      measureEnabled: parameters.measureEnabled,
      description: parameters.description,
      isRequired: activityParameters.isRequired,
      /** Evidence and applicability rules of this parameter inside this check type. */
      requirePhoto: activityParameters.requirePhoto,
      requireVideo: activityParameters.requireVideo,
      allowNa: activityParameters.allowNa,
      appliesWhen: activityParameters.appliesWhen,
      sortOrder: activityParameters.sortOrder
    })
    .from(activityParameters)
    .innerJoin(parameters, eq(activityParameters.parameterId, parameters.id))
    .where(
      and(
        eq(activityParameters.activityId, activityId),
        eq(activityParameters.isEnabled, true),
        eq(parameters.isActive, true)
      )
    )
    .orderBy(asc(activityParameters.sortOrder))
  // Measurements switched off by the Super Admin or an Admin: the form asks for a plain Pass / Fail.
  const active = rows.map((p) => ({ ...p, measureFields: p.type === 'PASS_FAIL' ? activeMeasureFields(p) : [] }))
  return only ? active.filter((p) => only.includes(p.id)) : active
}

/**
 * The Worker role's switchable app features (Roles & Permissions → Worker): starting, ending and
 * handing over jobs, the worker's own performance and check history. Doing checks and reporting
 * exceptions are always allowed. The app hides what is off (profile.actions); these refuse it too.
 */
const jobStart = requireModule('app_jobs', 'create')
const jobChange = requireModule('app_jobs', 'edit')
const ownPerformance = requireModule('app_performance', 'view')
const ownHistory = requireModule('app_history', 'view')

workerRouter.get('/profile', async (req, res) => {
  // sessionEndsAt: the end of the worker's shift, when this sign-in ends (null: not limited by a shift).
  res.json({ ...(await loadProfile(req.user!.id)), sessionEndsAt: req.user!.sessionEndsAt ?? null })
})

/**
 * The worker's voice alert language (Profile → Voice Notification Language): English, Hindi or
 * Gujarati. Only what the phone speaks changes; notifications stay in English. Takes effect with the
 * next alert, with no app update.
 */
workerRouter.put('/voice-language', async (req, res) => {
  const { language } = z.object({ language: z.enum(VOICE_LANGUAGES) }).parse(req.body)
  await db.update(users).set({ voiceNotificationLanguage: language, updatedAt: new Date() }).where(eq(users.id, req.user!.id))
  res.json({ voiceNotificationLanguage: language })
})

/** The device reports whether it could turn on alerts, and if not, why. */
workerRouter.put('/push-status', async (req, res) => {
  const body = z
    .object({
      status: z.enum([
        'registered',
        'permission-denied',
        'no-project-id',
        'expo-go-unsupported',
        'insecure-context',
        'ios-needs-home-screen',
        'unsupported-browser',
        'error'
      ]),
      platform: z.string().trim().max(60).optional(),
      detail: z.string().trim().max(300).optional()
    })
    .parse(req.body)
  await db
    .update(users)
    .set({ alertStatus: { status: body.status, platform: body.platform ?? null, detail: body.detail ?? null, at: new Date().toISOString() } })
    .where(eq(users.id, req.user!.id))
  res.status(204).end()
})

/** Public key the web app needs to subscribe the browser to notifications. */
workerRouter.get('/push/web-key', async (_req, res) => {
  res.json({ publicKey: await webPushPublicKey() })
})

const webSubscription = z.object({
  endpoint: z.url().max(1000),
  keys: z.object({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) })
})

/**
 * Registers this device for "check is due" notifications.
 * The app sends its Expo push token (Android app 1.2.0+ also its Firebase token, for alerts its voice
 * service can speak with the app closed); the web app sends its browser push subscription.
 */
workerRouter.put('/push-token', async (req, res) => {
  const body = z
    .union([
      z.object({ kind: z.literal('web'), subscription: webSubscription, platform: z.string().trim().max(40).optional() }),
      z.object({
        kind: z.literal('expo').optional(),
        token: z.string().trim().min(1).max(255),
        platform: z.string().trim().max(40).optional(),
        fcmToken: z.string().trim().min(1).max(4096).optional()
      })
    ])
    .parse(req.body)

  const row =
    body.kind === 'web'
      ? { token: body.subscription.endpoint, kind: 'web' as const, subscription: body.subscription, platform: body.platform ?? 'web', fcmToken: null }
      : { token: body.token, kind: 'expo' as const, subscription: null, platform: body.platform, fcmToken: body.fcmToken ?? null }

  // A Firebase token belongs to one installed app: an older row of the same phone gives it up.
  if (row.fcmToken) await db.update(pushTokens).set({ fcmToken: null }).where(and(eq(pushTokens.fcmToken, row.fcmToken), ne(pushTokens.token, row.token)))

  await db
    .insert(pushTokens)
    .values({ userId: req.user!.id, ...row, onNetworkAt: new Date() })
    .onConflictDoUpdate({
      target: pushTokens.token,
      set: { userId: req.user!.id, kind: row.kind, subscription: row.subscription, platform: row.platform, fcmToken: row.fcmToken, lastSeenAt: new Date(), signedOutAt: null, onNetworkAt: new Date() }
    })
  res.status(204).end()
})

/**
 * The app reports that it can reach this server, so this device is on company Wi-Fi now (Company
 * Wi-Fi rule, services/wifiRule.ts). `token`: the phone's push token; the web app, which has none at
 * hand, marks this worker's browsers.
 */
workerRouter.post('/presence', async (req, res) => {
  const body = z.object({ token: z.string().trim().min(1).max(4096).optional() }).parse(req.body ?? {})
  await markOnNetwork(body.token ? { token: body.token, userId: req.user!.id } : { webOfUser: req.user!.id })
  res.status(204).end()
})

/**
 * The worker signed out on this phone: it stops getting due-check and other alerts, but stays
 * registered so the shift-start login reminder can reach it (services/workerShifts.ts). Signing in
 * again (PUT /push-token) turns the alerts back on.
 */
workerRouter.delete('/push-token', async (req, res) => {
  // `token` is the Expo push token, or the subscription endpoint for the web app.
  const body = z.object({ token: z.string().trim().min(1) }).parse(req.body)
  await db
    .update(pushTokens)
    .set({ signedOutAt: new Date() })
    .where(and(eq(pushTokens.token, body.token), eq(pushTokens.userId, req.user!.id)))
  res.status(204).end()
})

/** The machine has to exist, be running and be one of the worker's IPQC / QC machines. */
async function assertMachineUsable(machineId: string, userId: string) {
  const [machine] = await db.select({ isActive: machines.isActive, status: machines.status }).from(machines).where(eq(machines.id, machineId))
  if (!machine) throw notFound('Machine')
  if (!machine.isActive || machine.status !== 'ACTIVE') throw badRequest('This machine is not running.')
  await assertRoleMachine(userId, machineId)
}

/** Why a machine cannot run today, in the worker's words. */
const notRunningMessage = (closure: MachineClosure) =>
  closure.planned
    ? 'This machine is not scheduled to run today.'
    : `The plant is closed today (${closure.label}${closure.reason ? `: ${closure.reason}` : ''}).`

/**
 * Refuses anything that would start a check or a job on a machine that does not run today: the
 * plant is closed, or a machine day plan leaves the machine out. A machine the plan runs can be
 * started even on a closed day.
 */
async function assertMachineRuns(machineId: string, at: Date, userId: string) {
  const [shift, works] = await Promise.all([workerShiftTimes(userId), worksClosedDay(userId, at)])
  const closure = await machineClosureOn(machineId, at, shift, works)
  if (closure) throw badRequest(notRunningMessage(closure))
}

/**
 * Whether the worker works on a closed day: 'ON_DUTY' (approved On Duty on that date), true (their
 * department has its own weekly day off, so the plant's weekly off is a working day), or false.
 */
async function worksClosedDay(userId: string, at = new Date()): Promise<boolean | 'ON_DUTY'> {
  const key = dateKey(at)
  const [own, onDuty] = await Promise.all([ownWeeklyOffWorkers(), onDutyDays(key, key)])
  return onDuty.has(`${userId}|${key}`) ? 'ON_DUTY' : own.has(userId)
}

/** The times of the worker's shift: a night shift keeps running into a Weekly Off until it ends. */
async function workerShiftTimes(userId: string) {
  const [row] = await db
    .select({ startTime: shifts.startTime, endTime: shifts.endTime })
    .from(users)
    .innerJoin(shifts, eq(users.shiftId, shifts.id))
    .where(eq(users.id, userId))
  return row ?? null
}

/**
 * The machines assigned to this worker, with everything the machine screen shows: the running
 * job, and per check type the mode, whether it can be started by hand, the open check and when
 * the next check is due.
 */
workerRouter.get('/machines', async (req, res) => {
  const ids = await workableMachineIds(req.user!.id)
  if (ids.length === 0) return res.json([])
  await prepareChecksForRead()

  const [myScope, rows, links, scheduleRows, openChecks, lastDone, jobs, closures, planned, jobTypes, departmentOptions] = await Promise.all([
    userDepartmentScope(req.user!.id),
    db
      .select({ id: machines.id, name: machines.name, code: machines.code, status: machines.status, isActive: machines.isActive })
      .from(machines)
      .where(inArray(machines.id, ids))
      .orderBy(asc(machines.name)),
    db
      .select({
        machineId: machineActivities.machineId,
        activityId: activities.id,
        name: activities.name,
        code: activities.code,
        departmentId: activities.departmentId,
        description: activities.description,
        allowManual: activities.allowManual,
        requireJobNo: activities.requireJobNo,
        monitoring: activities.monitoring
      })
      .from(machineActivities)
      .innerJoin(activities, eq(machineActivities.activityId, activities.id))
      .where(and(inArray(machineActivities.machineId, ids), eq(activities.isActive, true)))
      .orderBy(asc(activities.name)),
    db
      .select({ schedule: schedules, shiftName: shifts.name, shiftStart: shifts.startTime, shiftEnd: shifts.endTime })
      .from(schedules)
      .innerJoin(shifts, eq(schedules.shiftId, shifts.id))
      .where(and(inArray(schedules.machineId, ids), eq(schedules.isActive, true), eq(shifts.isActive, true))),
    db
      .select({
        id: qualityChecks.id,
        code: qualityChecks.code,
        machineId: qualityChecks.machineId,
        activityId: qualityChecks.activityId,
        scheduledAt: qualityChecks.scheduledAt,
        windowEndsAt: qualityChecks.windowEndsAt,
        status: qualityChecks.status,
        submissionType: qualityChecks.submissionType,
        kind: qualityChecks.kind,
        parameterIds: qualityChecks.parameterIds,
        jobId: qualityChecks.jobId
      })
      .from(qualityChecks)
      .where(
        and(
          inArray(qualityChecks.machineId, ids),
          eq(qualityChecks.workerId, req.user!.id),
          inArray(qualityChecks.status, ['PENDING', 'DUE', 'IN_PROGRESS'])
        )
      )
      .orderBy(asc(qualityChecks.scheduledAt)),
    db
      .select({ machineId: qualityChecks.machineId, activityId: qualityChecks.activityId, at: max(qualityChecks.submittedAt) })
      .from(qualityChecks)
      .where(and(inArray(qualityChecks.machineId, ids), eq(qualityChecks.status, 'COMPLETED')))
      .groupBy(qualityChecks.machineId, qualityChecks.activityId),
    runningJobs(ids),
    Promise.all([workerShiftTimes(req.user!.id), worksClosedDay(req.user!.id)]).then(([shift, works]) => machineClosuresOn(ids, new Date(), shift, works)),
    plannedJobs(ids),
    jobCheckTypes(ids),
    jobDepartmentOptions(ids)
  ])
  const me = req.user!.id
  /** Parameter names of a job check, e.g. ["Viscosity", "Printing quality"]. */
  const parameterNames = (machineId: string, ids: string[] | null) => {
    const all = (jobTypes.get(machineId) ?? []).flatMap((t) => t.parameters)
    return (ids ?? []).map((id) => all.find((p) => p.parameterId === id)?.name).filter((n): n is string => !!n)
  }
  const jobCheckSummary = (c: (typeof openChecks)[number]) => ({
    id: c.id,
    code: c.code,
    kind: c.kind,
    activityId: c.activityId,
    status: c.status,
    scheduledAt: c.scheduledAt,
    windowEndsAt: c.windowEndsAt,
    parameterNames: c.machineId ? parameterNames(c.machineId, c.parameterIds) : [],
    ...openState(c)
  })

  // The running jobs' check plans: the configuration of the job's department, and when each interval
  // group is next due (worked out like the scheduler; nothing is created here).
  const runningPlans = new Map<string, unknown>()
  await Promise.all(
    rows.map(async (machine) => {
      const job = jobs.get(machine.id)
      if (!job) return
      const types = jobCheckTypesFor(jobTypes.get(machine.id) ?? [], job.departmentId)
      const plan = jobCheckPlan(types)
      const due =
        job.status === 'ACTIVE'
          ? await intervalDueTimes({ id: job.id, activatedAt: job.activatedAt, startedAt: job.startedAt }, types)
          : new Map<string, Date>()
      runningPlans.set(machine.id, {
        ...plan,
        intervals: plan.intervals.map((g) => {
          const times = g.items.map((i) => due.get(i.parameterId)?.getTime()).filter((t): t is number => t !== undefined)
          return { ...g, nextDueAt: times.length ? new Date(Math.min(...times)) : null }
        })
      })
    })
  )

  res.json(
    rows.map((machine) => {
      const job = jobs.get(machine.id) ?? null
      // The plant calendar, or a machine day plan, decides whether this machine runs today.
      const closure = closures.get(machine.id)
      const machineLinks = links.filter((l) => l.machineId === machine.id)
      // The department of the work decides the check types: the running job's, from its Item Code.
      // With no job, a job-based check type waits for Start Job (the Item Code decides the department
      // then), and a shift check type still follows the worker's own account.
      const inDepartment = (l: (typeof links)[number]) =>
        job ? checkTypeInDepartment(l.departmentId, job.departmentId) : l.monitoring !== 'JOB' && checkTypeInScope(l.departmentId, myScope)
      const checkTypes = machineLinks
        // A check open in their name is always shown, so a check is never left unreachable.
        .filter((l) => inDepartment(l) || openChecks.some((c) => c.machineId === machine.id && c.activityId === l.activityId))
        .map((link) => {
          // Shown only because a check of it is open in their name: they finish that one, but they
          // do not start another of a check type outside the work's department.
          const mine = inDepartment(link)
          const forType = scheduleRows.filter((s) => s.schedule.machineId === machine.id && s.schedule.activityId === link.activityId)
          const jobBased = link.monitoring === 'JOB'
          // A job-based check type's card shows its next interval check; start / end checks are on the job card.
          const open =
            openChecks.find(
              (c) => c.machineId === machine.id && c.activityId === link.activityId && (jobBased ? c.kind === 'JOB_INTERVAL' : c.kind === 'SCHEDULED')
            ) ?? null
          const last = lastDone.find((l) => l.machineId === machine.id && l.activityId === link.activityId)?.at ?? null
          const mode = jobBased ? 'JOB' : forType.length === 0 ? 'MANUAL' : forType.some((s) => s.schedule.mode === 'JOB') ? 'JOB' : 'INTERVAL'
          const jobActiveForMe = !!job && job.status === 'ACTIVE' && job.assignedWorkerId === me
          // The next check is planned and its time has not come: it stays locked until then.
          const lockedUntil = open && !openState(open).canSubmit ? open.scheduledAt : null
          const canStart = mine && link.allowManual && !closure && !lockedUntil && machine.isActive && machine.status === 'ACTIVE' && (!jobBased || jobActiveForMe)
          return {
            activityId: link.activityId,
            activityName: link.name,
            activityCode: link.code,
            description: link.description,
            allowManual: mine && link.allowManual,
            requireJobNo: link.requireJobNo,
            /** INTERVAL: every interval during the shift. JOB: only while a job runs. MANUAL: no schedule. */
            mode,
            /** JOB: checked per job (start, intervals, end), with only the parameters that are due. */
            monitoring: link.monitoring,
            schedules: forType.map((s) => ({
              id: s.schedule.id,
              shiftId: s.schedule.shiftId,
              shiftName: s.shiftName,
              intervalMinutes: s.schedule.intervalMinutes,
              mode: s.schedule.mode,
              startTime: s.schedule.startTime ?? s.shiftStart,
              endTime: s.schedule.endTime ?? s.shiftEnd
            })),
            openCheck: open
              ? {
                  id: open.id,
                  code: open.code,
                  status: open.status,
                  scheduledAt: open.scheduledAt,
                  windowEndsAt: open.windowEndsAt,
                  submissionType: open.submissionType,
                  kind: open.kind,
                  parameterNames: parameterNames(machine.id, open.parameterIds),
                  ...openState(open)
                }
              : null,
            /** When this check type is next due; null when nothing is scheduled (manual, or no job). */
            nextDueAt: open?.scheduledAt ?? null,
            lastSubmittedAt: last,
            canStart,
            startMessage: canStart
              ? null
              : closure
                ? closure.planned
                  ? notRunningMessage(closure)
                  : `The plant is closed today (${closure.label}).`
                : lockedUntil
                  ? checkLockedMessage(lockedUntil)
                  : !link.allowManual
                    ? 'This check can only be done when it is due.'
                    : jobBased && !jobActiveForMe
                      ? job
                        ? job.assignedWorkerId !== me
                          ? `The job is with ${job.assignedWorkerName ?? 'another worker'}.`
                          : job.status === 'STARTING'
                            ? PRE_START_INCOMPLETE
                            : 'The job is ending.'
                        : 'Start a job to check this.'
                      : 'This machine is not running.'
          }
        })
      return {
        id: machine.id,
        name: machine.name,
        code: machine.code,
        status: machine.status,
        runningJob: job,
        /** False when the plant is closed today or a machine day plan leaves this machine out. */
        runsToday: !closure,
        /** Why the machine does not run today (null when it runs). */
        notRunning: closure ? { label: closure.label, reason: closure.reason, planned: closure.planned, message: notRunningMessage(closure) } : null,
        /** True when at least one check type on this machine only runs during a job. */
        jobBased: machineLinks.some(
          (l) =>
            l.monitoring === 'JOB' ||
            scheduleRows.some((s) => s.schedule.machineId === machine.id && s.schedule.activityId === l.activityId && s.schedule.mode === 'JOB')
        ),
        /**
         * Kept only for older app builds, which still ask "Which department is this job for?" at
         * Start Job: the departments a job on this machine can be for. What they pick is not read
         * (the Item Code decides the department); newer app builds ignore this list.
         */
        jobDepartments: departmentOptions.get(machine.id) ?? [],
        /** The running job's checks for this worker: Job Start, Job End and the next interval check. */
        jobChecks: job
          ? openChecks.filter((c) => c.machineId === machine.id && c.jobId === job.id && c.kind !== 'SCHEDULED').map(jobCheckSummary)
          : [],
        /** Jobs planned for this machine that this worker may start (assigned to them, or to nobody). */
        plannedJobs: planned.filter((j) => j.machineId === machine.id && (!j.assignedWorkerId || j.assignedWorkerId === me)),
        /**
         * What the job-based check types ask at job start, at intervals and at job end. While a job
         * runs, only its department's. Before Start Job, every department's with its departmentId:
         * kept only for older app builds, whose department popup shows the plan of the department
         * picked there; newer app builds ignore it.
         */
        jobPlan: (job ? jobCheckTypesFor(jobTypes.get(machine.id) ?? [], job.departmentId) : (jobTypes.get(machine.id) ?? [])).map((t) => ({
          activityId: t.activityId,
          name: t.name,
          departmentId: t.departmentId,
          start: t.parameters.filter((p) => p.frequency === 'JOB_START').map((p) => p.name),
          intervals: [...new Set(t.parameters.filter((p) => p.frequency === 'INTERVAL').map((p) => p.intervalMinutes))]
            .sort((a, b) => a - b)
            .map((minutes) => ({ minutes, parameters: t.parameters.filter((p) => p.frequency === 'INTERVAL' && p.intervalMinutes === minutes).map((p) => p.name) })),
          end: t.parameters.filter((p) => p.frequency === 'JOB_END').map((p) => p.name)
        })),
        /**
         * The running job's check plan: its department's checks before start, every N minutes (with
         * when each group is next due while the job is active) and at job end. Null with no job.
         */
        checkPlan: runningPlans.get(machine.id) ?? null,
        checkTypes
      }
    })
  )
})

/**
 * The check plan of a job before it starts: the department the Item Code (or the planned job's
 * Item Code) names, and every check its job checks ask, grouped by when they are done, straight
 * from the check type configuration. Read only: no job, check or notification is created. Refused
 * like Start Job: an Item Code with no active mapping, a department without checks on this machine.
 */
workerRouter.get('/machines/:machineId/job-plan', async (req, res) => {
  const machineId = idParam(req, 'machineId')
  const q = z.object({ itemCode: z.string().trim().max(60).optional(), plannedJobId: z.uuid().optional() }).parse(req.query)
  await assertMachineUsable(machineId, req.user!.id)
  await assertMachineRuns(machineId, new Date(), req.user!.id)
  if (await runningJob(machineId)) throw conflict('A job is already running on this machine. End it before starting a new one.')
  let itemCode = q.itemCode ?? ''
  if (q.plannedJobId) {
    const planned = await jobById(q.plannedJobId)
    if (!planned || planned.machineId !== machineId) throw notFound('Job')
    if (planned.status !== 'PLANNED') throw conflict('This job has already been started')
    if (planned.assignedWorkerId && planned.assignedWorkerId !== req.user!.id) throw forbidden('This job is assigned to another worker')
    if (!planned.itemCode?.trim()) throw badRequest('This planned job has no Item Code. Ask your supervisor to add it.')
    itemCode = planned.itemCode
  }
  // A typed Item Code must have the standard format; a planned job's was checked when planned.
  itemCode = q.plannedJobId ? normalizeItemCode(itemCode) : validItemCode(itemCode)
  if (!itemCode) throw badRequest('Enter the Item Code.')
  const department = await jobDepartmentFor(machineId, itemCode)
  const types = jobCheckTypesFor((await jobCheckTypes([machineId])).get(machineId) ?? [], department.id)
  res.json({ itemCode, department: { id: department.id, code: department.code, name: department.name }, plan: jobCheckPlan(types) })
})

/** Open job checks of a job for this worker, in the order they should be done. */
async function openJobCheckSummaries(userId: string, jobId: string) {
  const checks = await listChecks({
    where: and(eq(qualityChecks.jobId, jobId), eq(qualityChecks.workerId, userId), inArray(qualityChecks.status, ['PENDING', 'DUE', 'IN_PROGRESS']))!
  })
  const order = { JOB_START: 0, JOB_END: 1, JOB_INTERVAL: 2, SCHEDULED: 3 } as const
  return checks.sort((a, b) => order[a.kind] - order[b.kind] || +new Date(a.scheduledAt) - +new Date(b.scheduledAt)).map(summary)
}

/** The worker responsible for a running job, or 403 for anyone else. */
async function assertJobWorker(userId: string, jobId: string) {
  const job = await jobById(jobId)
  if (!job) throw notFound('Job')
  if (job.assignedWorkerId && job.assignedWorkerId !== userId) {
    throw forbidden('This job is assigned to another worker. Ask them to hand it over to you.')
  }
  return job
}

/**
 * Start Job: a planned job ({ plannedJobId }) or a new one ({ jobNo, itemCode }). The backend works
 * out the job's department (Pouch, Sleeve, Label) from its Item Code prefix
 * (services/itemCodeDepartment.ts); the worker never picks it. Only that department's check types
 * are done on the job. The job waits for its Job Start check(s) before interval checks begin; the
 * response lists them, with the department. The worker is the signed-in account, never one named in
 * the request.
 */
workerRouter.post('/machines/:machineId/jobs', jobStart, async (req, res) => {
  const machineId = idParam(req, 'machineId')
  const body = z
    .object({
      plannedJobId: z.uuid().optional(),
      // Required for a new job; startJob (services/jobMonitoring.ts) asks for it in a plain sentence.
      itemCode: z.string().trim().max(60).nullish(),
      jobNo: z.string().trim().max(60).optional()
      // Older app builds also send the department the worker picked ("departmentId"). It is not read:
      // the Item Code decides the department.
    })
    .refine((b) => b.plannedJobId || b.jobNo, { message: 'Enter the PO No.' })
    .parse(req.body)
  const [machine] = await db.select().from(machines).where(eq(machines.id, machineId))
  if (!machine) throw notFound('Machine')
  if (!machine.isActive || machine.status !== 'ACTIVE') throw badRequest('This machine is not running.')
  await assertRoleMachine(req.user!.id, machineId)
  await assertMachineRuns(machineId, new Date(), req.user!.id)

  const { job, startCheckIds, department } = await startJob({
    machineId,
    userId: req.user!.id,
    plannedJobId: body.plannedJobId ?? null,
    jobNo: body.jobNo ?? null,
    itemCode: body.itemCode ?? null
  })
  await audit(req, 'START_JOB', 'Job', job.id, {
    newValue: {
      machine: machine.name,
      itemCode: job.itemCode,
      jobNo: job.jobNo,
      department: department.name,
      planned: !!body.plannedJobId,
      startedAt: job.startedAt,
      startChecks: startCheckIds.length
    }
  })
  await prepareChecks([new Date()])
  const started = await jobDtoById(job.id)
  // The job's own fields stay at the top level for app versions that read the job directly.
  const startChecks = (await openJobCheckSummaries(req.user!.id, job.id)).filter((c) => c.kind === 'JOB_START')
  // The department the Item Code gave the job, for the app to show.
  res.status(201).json({ ...started, job: started, startChecks, department: { id: department.id, code: department.code, name: department.name } })
})

/**
 * End Job, from the button or from "Continue or end?" after a check. The Job End check(s) are
 * created; the job completes when they are submitted (at once when there are none).
 */
workerRouter.post('/jobs/:id/end', jobChange, async (req, res) => {
  const jobId = idParam(req)
  const job = await assertJobWorker(req.user!.id, jobId)
  const ended = await requestEnd(jobId, req.user!.id)
  // Checks of JOB-mode shift schedules nobody was told about go with the job.
  const removedChecks = ended.job.status === 'COMPLETED' ? await removePendingJobChecks(job.machineId) : 0
  await audit(req, ended.job.status === 'COMPLETED' ? 'END_JOB' : 'REQUEST_END_JOB', 'Job', jobId, {
    oldValue: { status: job.status, jobNo: job.jobNo },
    newValue: { status: ended.job.status, endChecks: ended.endCheckIds.length, withdrawnChecks: ended.withdrawn + removedChecks }
  })
  const now = await jobDtoById(jobId)
  // The job's own fields stay at the top level for app versions that read the job directly.
  const endChecks = (await openJobCheckSummaries(req.user!.id, jobId)).filter((c) => c.kind === 'JOB_END')
  res.json({ ...now, job: now, endChecks })
})

/** Workers who can take over the job, with their shift (for the handover sheet). */
workerRouter.get('/jobs/:id/handover-options', jobChange, async (req, res) => {
  const job = await assertJobWorker(req.user!.id, idParam(req))
  const [workers, shiftRows] = await Promise.all([
    db
      .select({ id: users.id, name: users.name, employeeId: users.employeeId, shiftId: users.shiftId })
      .from(users)
      .where(and(eq(users.role, 'WORKER'), eq(users.isActive, true), eq(users.appAccess, true)))
      .orderBy(asc(users.name)),
    db
      .select({ id: shifts.id, name: shifts.name, startTime: shifts.startTime, endTime: shifts.endTime })
      .from(shifts)
      .where(eq(shifts.isActive, true))
  ])
  res.json({ shifts: shiftRows.sort(byShiftName), workers: workers.filter((w) => w.id !== req.user!.id) })
})

/** Handover Job: the running job and its open checks move to the chosen worker, who is notified. */
workerRouter.post('/jobs/:id/handover', jobChange, async (req, res) => {
  const jobId = idParam(req)
  const body = z
    .object({ toUserId: z.uuid('Choose the worker'), shiftId: z.uuid().nullish(), note: z.string().trim().max(500).optional() })
    .parse(req.body)
  const job = await assertJobWorker(req.user!.id, jobId)
  const result = await handover({
    jobId,
    toUserId: body.toUserId,
    shiftId: body.shiftId ?? null,
    note: body.note || null,
    byUserId: req.user!.id,
    asWorker: true
  })
  const [machine] = await db.select({ name: machines.name }).from(machines).where(eq(machines.id, job.machineId))
  await sendToUser(
    body.toUserId,
    'Job handed over to you',
    `${machine?.name ?? 'Machine'} · Job ${job.jobNo}${job.itemCode ? ` · ${job.itemCode}` : ''} from ${req.user!.name}`,
    { jobId }
  )
  await audit(req, 'HANDOVER_JOB', 'Job', jobId, {
    oldValue: { assignedWorkerId: job.assignedWorkerId },
    newValue: { assignedWorkerId: body.toUserId, to: result.toName, shiftId: body.shiftId ?? null, note: body.note ?? null, movedChecks: result.movedChecks }
  })
  res.json({ job: await jobDtoById(jobId), movedChecks: result.movedChecks })
})

/**
 * True when the worker has to do with this job: they hold it, started it, did or were given one of
 * its checks, or it was handed over to or from them. Only those workers may open the job.
 */
async function involvedInJob(userId: string, job: JobDto) {
  if (job.assignedWorkerId === userId || job.startedById === userId) return true
  const result = await db.execute(sql`
    select 1 from ${qualityChecks}
    where ${qualityChecks.jobId} = ${job.id} and (${qualityChecks.workerId} = ${userId} or ${qualityChecks.submittedById} = ${userId})
    union all
    select 1 from ${jobHandovers}
    where ${jobHandovers.jobId} = ${job.id} and (${jobHandovers.fromUserId} = ${userId} or ${jobHandovers.toUserId} = ${userId})
    limit 1`)
  return result.rows.length > 0
}

/** A job the worker has to do with: details, handovers, open checks and history. */
workerRouter.get('/jobs/:id', async (req, res) => {
  const jobId = idParam(req)
  const job = await jobDtoById(jobId)
  if (!job) throw notFound('Job')
  if (!(await involvedInJob(req.user!.id, job))) throw forbidden('This job is not yours.')
  const [checks, handovers, machineRow] = await Promise.all([
    listChecks({ where: eq(qualityChecks.jobId, jobId) }, { order: 'desc' }),
    jobHandoverList(jobId),
    db.select({ name: machines.name, code: machines.code }).from(machines).where(eq(machines.id, job.machineId))
  ])
  const isOpen = (status: string) => ['PENDING', 'DUE', 'IN_PROGRESS'].includes(status)
  res.json({
    job,
    machine: machineRow[0] ?? null,
    handovers,
    open: checks.filter((c) => isOpen(c.status) && c.workerId === req.user!.id).map(summary),
    history: checks
      .filter((c) => !isOpen(c.status))
      .map((c) => ({
        ...summary(c),
        workerName: c.submittedByName ?? c.workerName,
        values: c.values.map((v) => ({
          parameterName: v.parameterName,
          value: v.value,
          unit: v.unit,
          result: v.result,
          notApplicable: v.notApplicable,
          naReason: v.naReason
        })),
        exception: c.exception ? { reason: c.exception.reason, remark: c.exception.remark, reading: c.exception.reading } : null
      }))
  })
})


/**
 * The time lock on starting a check by hand. A check type on a schedule for this worker or machine
 * is done only at its scheduled times: returns the check open now, refuses with the time the next
 * one opens, and returns null when it has no schedule or nothing is planned.
 */
async function openScheduledCheck(userId: string, machineId: string, activityId: string, now: Date) {
  const rows = await db
    .select({ id: schedules.id })
    .from(schedules)
    .where(and(eq(schedules.activityId, activityId), eq(schedules.isActive, true), or(eq(schedules.workerId, userId), eq(schedules.machineId, machineId))))
  if (rows.length === 0) return null
  const ids = rows.map((r) => r.id)
  const [open, timers] = await Promise.all([
    db
      .select()
      .from(qualityChecks)
      .where(and(inArray(qualityChecks.scheduleId, ids), inArray(qualityChecks.status, ['PENDING', 'DUE', 'IN_PROGRESS'])))
      .orderBy(asc(qualityChecks.scheduledAt)),
    db.select({ nextDueAt: scheduleTimers.nextDueAt }).from(scheduleTimers).where(inArray(scheduleTimers.scheduleId, ids))
  ])
  // A check already given to another worker stays theirs.
  const mine = open.filter((c) => !c.workerId || c.workerId === userId)
  if (open.length && !mine.length) throw conflict('This check is assigned to another worker.')
  const due = mine.find((c) => c.status !== 'PENDING' || c.scheduledAt <= now)
  if (due) return due
  const next = [...mine.map((c) => c.scheduledAt), ...timers.flatMap((t) => (t.nextDueAt && t.nextDueAt > now ? [t.nextDueAt] : []))]
  if (next.length) throw checkLocked(new Date(Math.min(...next.map((at) => at.getTime()))))
  return null
}

/**
 * The worker starts a check from the machine screen. A scheduled check type opens only when it is
 * due (openScheduledCheck), so a schedule never ends up with two open checks or an early one.
 */
workerRouter.post('/machines/:machineId/checks', async (req, res) => {
  const machineId = idParam(req, 'machineId')
  const body = z.object({ activityId: z.uuid('Choose a check type') }).parse(req.body)
  await assertMachineUsable(machineId, req.user!.id)

  const [machine] = await db.select().from(machines).where(eq(machines.id, machineId))
  if (!machine) throw notFound('Machine')
  if (!machine.isActive || machine.status !== 'ACTIVE') throw badRequest('This machine is not running.')

  const [activity] = await db.select().from(activities).where(eq(activities.id, body.activityId))
  if (!activity || !activity.isActive) throw notFound('Quality check type')
  // The department of the work decides the check types (services/checkTypeScope.ts): the one the
  // Item Code gave the job running on this machine. Only a shift check type started with no job
  // running still follows the worker's own account.
  const runningHere = await runningJob(machineId)
  if (activity.monitoring === 'JOB' && !runningHere) throw conflict('Start a job on this machine first.')
  // The job's checks belong to the worker holding it: nobody else adds checks to another worker's job.
  if (runningHere?.assignedWorkerId && runningHere.assignedWorkerId !== req.user!.id) {
    throw forbidden(`The job on ${machine.name} is with ${runningHere.assignedWorkerName ?? 'another worker'}. Ask them to hand it over to you.`)
  }
  // Without a job, the worker's quality role decides which checks they may start.
  if (!runningHere) await assertQualityRole(req.user!.id, activity.module, activity.name)
  if (runningHere) {
    if (!checkTypeInDepartment(activity.departmentId, runningHere.departmentId)) throw forbidden(`${activity.name} is not part of this job's department.`)
  } else if (!checkTypeInScope(activity.departmentId, await userDepartmentScope(req.user!.id))) {
    throw forbidden(`${activity.name} is done by another department.`)
  }
  if (!activity.allowManual) throw badRequest(`${activity.name} can only be done when it is due.`)
  const [link] = await db
    .select({ machineId: machineActivities.machineId })
    .from(machineActivities)
    .where(and(eq(machineActivities.machineId, machineId), eq(machineActivities.activityId, activity.id)))
  if (!link) throw badRequest(`${activity.name} is not set up for ${machine.name}.`)
  if (activity.monitoring === 'SHIFT') await assertOwnMachine(req.user!.id, machineId, activity)

  const now = new Date()
  await assertMachineRuns(machineId, now, req.user!.id)
  const maintenance = activity.module === 'IPQC' ? (await maintenanceCuts(now, new Date(now.getTime() + 1))).get(req.user!.id) : undefined
  if (maintenance) throw conflict(`Your machine is in maintenance until ${formatLocalTime(maintenance[0].to)}. When it runs again, tap Machine is running again on Today.`)
  await refreshStatuses()
  // The department of the work: the running job's, the check type's, else the worker's own.
  const myDepartment = await userDepartmentId(req.user!.id)

  if (activity.monitoring === 'JOB') {
    // Job-based: checked within the job, by the worker responsible for it, when an interval is due.
    const running = await runningJob(machineId)
    if (!running) throw conflict('Start a job on this machine first.')
    if (running.assignedWorkerId !== req.user!.id) throw forbidden(`The job is with ${running.assignedWorkerName ?? 'another worker'}.`)
    const started = await startIntervalCheckNow(running.id, activity.id)
    const [jobCheck] = await listChecks({ ids: [started.id] })
    await audit(req, 'START_MANUAL_CHECK', 'QualityCheck', jobCheck.code, {
      newValue: { machine: machine.name, activity: activity.name, jobId: running.id, kind: 'JOB_INTERVAL', created: started.created }
    })
    return res.status(started.created ? 201 : 200).json({ ...summary(jobCheck), created: started.created })
  }

  const scheduled = await openScheduledCheck(req.user!.id, machineId, activity.id, now)
  const current = await currentSchedule(machineId, activity.id, now)
  // Rounds open by themselves for every machine together (services/rounds.ts): nothing is added in between.
  if (!scheduled && current && activity.roundGroup && activity.roundsFrom && activity.roundsFrom <= now) {
    throw conflict(`${activity.name} opens with the next round.`)
  }
  const shift = current?.shift ?? (await shiftAt(now))
  const windowMinutes = Math.max(shift?.graceMinutes ?? 0, MIN_MANUAL_WINDOW_MINUTES)
  const windowEndsAt = new Date(now.getTime() + windowMinutes * MINUTE)
  const job = await runningJob(machineId)

  let checkId: string | null = null
  let created = false
  if (scheduled) {
    // A check that came with its machine (machine rotation) is done on that machine only.
    if (scheduled.machineId && scheduled.machineId !== machineId) {
      const [own] = await db.select({ name: machines.name }).from(machines).where(eq(machines.id, scheduled.machineId))
      throw conflict(`This ${activity.name} check is for ${own?.name ?? 'another machine'}. Open it from your tasks.`)
    }
    // A check is due for this schedule: the worker fills that one in.
    await db
      .update(qualityChecks)
      .set({
        machineId: scheduled.machineId ?? machineId,
        submissionType: 'MANUAL',
        workerId: req.user!.id,
        jobId: job?.id ?? scheduled.jobId,
        departmentId: scheduled.departmentId ?? job?.departmentId ?? activity.departmentId ?? myDepartment
      })
      .where(eq(qualityChecks.id, scheduled.id))
    checkId = scheduled.id
  }

  if (!checkId) {
    // Without a schedule, nothing in the database stops a second open check of the same machine and
    // check type, so starting one is serialised and an open one is reused.
    const row = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`manual:${machineId}:${activity.id}`}))`)
      if (!current) {
        const [existing] = await tx
          .select({ id: qualityChecks.id, workerId: qualityChecks.workerId })
          .from(qualityChecks)
          .where(
            and(
              isNull(qualityChecks.scheduleId),
              eq(qualityChecks.machineId, machineId),
              eq(qualityChecks.activityId, activity.id),
              eq(qualityChecks.kind, 'SCHEDULED'),
              inArray(qualityChecks.status, ['PENDING', 'DUE', 'IN_PROGRESS'])
            )
          )
          .limit(1)
        if (existing?.workerId === req.user!.id) return { id: existing.id, reused: true }
        // Someone else's open check only blocks a worker with no job here; the worker holding the
        // machine's job (checked above) always does its checks, e.g. after a handover.
        if (existing && !runningHere) throw conflict('Another worker already has this check open on this machine.')
      }
      const [inserted] = await tx
      .insert(qualityChecks)
      .values({
        code: makeCheckCode(now),
        scheduleId: current?.schedule.id ?? null,
        machineId,
        activityId: activity.id,
        module: current?.schedule.module ?? activity.module,
        workerId: req.user!.id,
        // The work's department: the running job's, the check type's, else the worker's own.
        departmentId: job?.departmentId ?? activity.departmentId ?? myDepartment,
        shiftId: current?.schedule.shiftId ?? shift?.id ?? null,
        jobId: job?.id ?? null,
        scheduledAt: now,
        windowEndsAt,
        status: 'DUE',
        submissionType: 'MANUAL',
        // Started by the worker: no "check is due" alert is needed for it.
        notifiedAt: now
      })
      .onConflictDoNothing()
      .returning({ id: qualityChecks.id })
      return inserted ? { id: inserted.id, reused: false } : null
    })
    if (!row) throw conflict('A check is already open for this machine. Open it from the machine screen.')
    checkId = row.id
    created = !row.reused
  }

  const [check] = await listChecks({ ids: [checkId] })
  await audit(req, 'START_MANUAL_CHECK', 'QualityCheck', check.code, {
    newValue: { machine: machine.name, activity: activity.name, scheduledAt: check.scheduledAt, jobId: job?.id ?? null, created }
  })
  res.status(created ? 201 : 200).json({ ...summary(check), created })
})

/**
 * Whether the plant is closed today (Plant Calendar), shown at the top of the worker app. When a
 * machine day plan exists for today it decides for this worker's machines: the worker is "closed"
 * only when none of their machines runs, and open when one does, even on a closed plant day.
 */
workerRouter.get('/plant-status', async (req, res) => {
  const ids = await workableMachineIds(req.user!.id)
  const today = dateKey(new Date())
  const [shift, own, dayPlans] = await Promise.all([workerShiftTimes(req.user!.id), ownWeeklyOffWorkers(), workerDayPlans([req.user!.id], today, today)])
  // The worker's own day off (department or personal, services/dayOffs.ts): closed for them today.
  const myDayOff = dayPlans.get(req.user!.id)?.get(today)?.dayOff
  if (myDayOff) {
    return res.json({ closed: true, date: today, type: 'CLOSED', label: myDayOff, reason: 'You have no tasks today.', weeklyOff: false, machinePlan: null })
  }
  // Approved On Duty: the worker works today although it is their day off.
  const onDuty = !!dayPlans.get(req.user!.id)?.get(today)?.onDuty
  const { plan, closure } = await machineClosuresOn(ids, new Date(), shift, onDuty ? 'ON_DUTY' : own.has(req.user!.id))
  const plantClosed = closure
    ? { closed: true, date: closure.date, type: closure.type, label: closure.label, reason: closure.reason, weeklyOff: closure.weeklyOff }
    : null
  if (!plan || ids.length === 0) return res.json({ ...(plantClosed ?? { closed: false }), machinePlan: null })

  const running = ids.filter((id) => plan.has(id))
  const machinePlan = { planned: true, runningMachineIds: running, count: running.length }
  if (running.length) return res.json({ closed: false, plantClosed: !!closure, machinePlan })
  res.json(
    plantClosed
      ? { ...plantClosed, planned: true, machinePlan }
      : {
          closed: true,
          date: dateKey(new Date()),
          type: 'CLOSED',
          label: 'Not scheduled to run',
          reason: 'None of your machines is scheduled to run today.',
          weeklyOff: false,
          planned: true,
          machinePlan
        }
  )
})

workerRouter.get('/checks/today', async (req, res) => {
  const today = startOfDay(new Date())
  await prepareChecksForRead()
  // Tasks excused by an approved Late Entry / Early Exit are removed from the worker's list (kept for the record).
  // White Viscosity that was not needed is no task of theirs either (excused without a breakdown).
  const scope = and(await workerScope(req.user!.id), isNull(qualityChecks.leaveRequestId), or(ne(qualityChecks.status, 'EXCUSED'), isNotNull(qualityChecks.breakdownId)))!
  // A night shift belongs to the day it started, the same as the score (checkDayAt): its checks after
  // midnight stay on that day. While that night run is still going (or one of its checks is still
  // open), "today" is the day it started, so the worker sees the whole night.
  const [nightRun] = await db
    .select({ id: qualityChecks.id })
    .from(qualityChecks)
    .innerJoin(shifts, eq(shifts.id, qualityChecks.shiftId))
    .where(
      and(
        scope,
        gte(qualityChecks.scheduledAt, today),
        lt(qualityChecks.scheduledAt, addDays(today, 1)),
        sql`${shifts.endTime} <= ${shifts.startTime}`,
        sql`to_char(${qualityChecks.scheduledAt} at time zone ${PLANT_TIMEZONE}, 'HH24:MI') < ${shifts.endTime}`,
        sql`(to_char(now() at time zone ${PLANT_TIMEZONE}, 'HH24:MI') < ${shifts.endTime} or ${qualityChecks.windowEndsAt} > now())`
      )
    )
    .limit(1)
  const day = nightRun ? addDays(today, -1) : today
  const checks = await listChecks({ where: and(scope, inCheckDays(day, addDays(day, 1))) })
  res.json(checks.map(summary))
})

/**
 * "My performance": this worker's own figures only. The worker id comes from the signed-in
 * account, never from the request, so nobody can read another worker's score here.
 */
workerRouter.get('/performance', ownPerformance, async (req, res) => {
  const q = z.object({ date: z.string().optional(), from: z.string().optional(), to: z.string().optional() }).parse(req.query)
  const { from, to } = performanceRange(q)
  res.json({ from, to, ...(await performanceOf(req.user!.id, { from, to })) })
})

/**
 * The signed-in worker's own week, Sunday to Saturday (services/performance.ts weeklyScores). The
 * worker is always the one signed in: no worker id is read from the request, so nobody else's
 * scores can be asked for. `?week=YYYY-MM-DD` is any day of the week; nothing means this week.
 */
workerRouter.get('/performance/weekly', ownPerformance, async (req, res) => {
  const q = z.object({ week: z.string().optional() }).parse(req.query)
  let day: Date
  try {
    day = q.week ? parseDateKey(q.week) : startOfDay(new Date())
  } catch {
    throw badRequest('Invalid week date')
  }
  const report = await weeklyScores(day, req.user!.id)
  const mine = report.rows[0]
  // `dates`: the six days; `days`: this worker's score on each of them; `week`: the whole week.
  res.json({ weekStart: report.weekStart, dates: report.days, days: mine?.days ?? [], week: mine?.week ?? null })
})

/** The signed-in worker's own overall score, from their first check up to now (nobody else's). */
workerRouter.get('/performance/overall', ownPerformance, async (req, res) => {
  const [mine] = await overallScores(req.user!.id)
  res.json({ asOf: dateKey(new Date()), since: mine?.since ?? null, overall: mine?.overall ?? null })
})

/**
 * The signed-in worker's streak and awards (services/awards.ts): worked out from their checks, with
 * the same counts as the scores. Only this worker's own figures, plus how many workers hold each award.
 */
workerRouter.get('/awards', ownPerformance, async (req, res) => {
  res.json(await workerAwards(req.user!.id))
})

/** Filter options for the history screen: only machines this worker has records for. */
workerRouter.get('/history/filters', ownHistory, async (req, res) => {
  const scope = await workerScope(req.user!.id)
  const rows = await db
    .selectDistinct({
      machineId: machines.id,
      machineName: machines.name,
      departmentId: departments.id,
      departmentName: departments.name
    })
    .from(qualityChecks)
    .innerJoin(machines, eq(qualityChecks.machineId, machines.id))
    // The department of the work, recorded on the check; a machine is shared between departments.
    .leftJoin(departments, eq(qualityChecks.departmentId, departments.id))
    .where(and(scope, isNotNull(qualityChecks.submittedAt)))
    .orderBy(asc(machines.name))

  const departmentList = new Map<string, { id: string; name: string }>()
  for (const r of rows) if (r.departmentId && r.departmentName) departmentList.set(r.departmentId, { id: r.departmentId, name: r.departmentName })

  res.json({
    machines: rows.map((r) => ({ id: r.machineId, name: r.machineName })),
    departments: [...departmentList.values()].sort((a, b) => a.name.localeCompare(b.name))
  })
})

/** Everything this worker has submitted, newest first, one page at a time. */
workerRouter.get('/checks/history', ownHistory, async (req, res) => {
  const q = z
    .object({
      page: z.coerce.number().int().min(1).default(1),
      pageSize: z.coerce.number().int().min(1).max(50).default(10),
      from: z.string().optional(),
      to: z.string().optional(),
      machineId: z.uuid().optional(),
      departmentId: z.uuid().optional(),
      kind: z.enum(['ALL', 'CHECK', 'EXCEPTION']).default('ALL')
    })
    .parse(req.query)

  let from: Date | undefined
  let to: Date | undefined
  try {
    if (q.from) from = parseDateKey(q.from)
    if (q.to) to = addDays(parseDateKey(q.to), 1)
  } catch {
    throw badRequest('Invalid date')
  }
  if (from && to && to <= from) throw badRequest('The "to" date must be on or after the "from" date')

  const statuses =
    q.kind === 'CHECK' ? (['COMPLETED'] as const) : q.kind === 'EXCEPTION' ? (['EXCEPTION'] as const) : (['COMPLETED', 'EXCEPTION'] as const)
  // One marked as missed afterwards stays in the history (shown as Missed), under what it was.
  const ofKind = or(inArray(qualityChecks.status, [...statuses]), inArray(qualityChecks.missedFromStatus, [...statuses]))!

  // Dates filter on the submission time, which is what the worker sees in the list.
  const submitted: SQL[] = [eq(qualityChecks.submittedById, req.user!.id), ofKind]
  if (from) submitted.push(gte(qualityChecks.submittedAt, from))
  if (to) submitted.push(lt(qualityChecks.submittedAt, to))

  const filters = {
    machineId: q.machineId,
    departmentId: q.departmentId,
    where: and(...submitted)
  }

  const total = await countChecks(filters)
  const totalPages = Math.max(1, Math.ceil(total / q.pageSize))
  const page = Math.min(q.page, totalPages)
  const checks = await listChecks(filters, {
    order: 'desc',
    orderBy: 'submittedAt',
    limit: q.pageSize,
    offset: (page - 1) * q.pageSize
  })

  res.json({
    items: checks.map((c) => ({
      ...summary(c),
      machineName: c.machineName,
      departmentName: c.departmentName,
      exceptionReason: c.exception?.reason ?? null,
      exceptionReading: c.exception?.reading ?? null,
      photoUrl: c.media.find((m) => m.kind === 'PHOTO')?.url ?? c.exception?.media.find((m) => m.kind === 'PHOTO')?.url ?? null,
      hasVideo: c.media.some((m) => m.kind === 'VIDEO'),
      valueCount: c.values.length
    })),
    page,
    pageSize: q.pageSize,
    total,
    totalPages
  })
})

/** Checks the Super Admin marked as missed that this worker has not been shown yet: the app's popup. */
workerRouter.get('/missed-notices', async (req, res) => {
  res.json(await unseenMissed(req.user!.id))
})

workerRouter.post('/missed-notices/:id/seen', async (req, res) => {
  const { markedAt } = z.object({ markedAt: z.iso.datetime() }).parse(req.body)
  await missedSeen(req.user!.id, idParam(req), new Date(markedAt))
  res.status(204).end()
})

/** One submitted record with all its values and evidence. */
workerRouter.get('/checks/:id/record', ownHistory, async (req, res) => {
  const check = await loadWorkerCheck(req.user!.id, idParam(req))
  res.json({
    ...summary(check),
    machineName: check.machineName,
    machineCode: check.machineCode,
    departmentName: check.departmentName,
    shiftName: check.shiftName,
    values: check.values,
    media: check.media,
    exception: check.exception,
    // Excused checks: the approved machine breakdown (who approved it and why).
    breakdown: check.breakdown,
    submittedByName: check.submittedByName
  })
})

/** The reasons a worker may pick when marking a parameter Not Applicable. */
async function activeNaReasons() {
  return db
    .select({ id: monitoringReasons.id, label: monitoringReasons.label, requiresRemark: monitoringReasons.requiresRemark })
    .from(monitoringReasons)
    .where(eq(monitoringReasons.isActive, true))
    .orderBy(asc(monitoringReasons.sortOrder), asc(monitoringReasons.label))
}

/** Reason used when a "only while a job is running" parameter is skipped automatically. */
const NO_JOB_REASON = 'No job running'

/** The check with its current form configuration. Always read fresh from the database. */
workerRouter.get('/checks/:id', async (req, res) => {
  await refreshStatuses()
  const check = await loadWorkerCheck(req.user!.id, idParam(req))
  const [activity] = await db.select().from(activities).where(eq(activities.id, check.activityId))
  if (!activity) throw notFound('Quality check type')
  const [params, naReasons, exceptionReasonRows, job, machineRows] = await Promise.all([
    formParameters(activity.id, check.parameterIds),
    activeNaReasons(),
    // The reasons this worker's department may use (Exception Configuration).
    exceptionReasonsForWorker(req.user!.id),
    // A job check belongs to its own job; any other check to the job running now.
    check.jobId && check.kind !== 'SCHEDULED' ? jobDtoById(check.jobId) : (check.machineId ? runningJob(check.machineId) : Promise.resolve(null)),
    checkMachineRows(req.user!.id, check.activityId, check.machineId)
  ])

  const machineRequired = !!check.machineId || (await checkTypeUsesMachine(check.activityId))
  // IPQC: the machine this worker is on this shift; it is the only one offered (services/machineLock.ts).
  const own = !check.machineId && check.module === 'IPQC' ? await lockedMachine(req.user!.id) : null
  const onMachine = own && machineRows.some((m) => m.id === own.id) ? own : null
  // White Viscosity on a machine that has none: not on the form; saved as Not Applicable on submit.
  const offMachines = await viscosityOffMachines()
  const formMachineId = check.machineId ?? onMachine?.id
  const viscosityOff = !!formMachineId && offMachines.has(formMachineId)
  res.json({
    check: summary(check),
    machines: onMachine ? [onMachine] : machineRows,
    /** The worker's machine this shift: shown, changed only with an approved Machine Change. */
    lockedMachine: onMachine,
    /** False for a check type with no machine: the form does not ask for one. */
    machineRequired,
    /** Job Start / Job End checks cannot be skipped with an exception: the job waits for them. */
    allowException: check.kind === 'SCHEDULED' || check.kind === 'JOB_INTERVAL',
    activity: {
      id: activity.id,
      name: activity.name,
      description: activity.description,
      /** "Overall check photo/video", next to the per-parameter evidence below. */
      requirePhoto: activity.requirePhoto,
      requireVideo: activity.requireVideo,
      requireJobNo: activity.requireJobNo,
      allowManual: activity.allowManual
    },
    parameters: params.filter((p) => !(viscosityOff && viscosityNaRule(p.name, check.module))).map((p) => ({
      ...p,
      rule: ruleText(p),
      /** False for a "only while a job is running" parameter when no job runs: it is auto N/A. */
      applicable: p.appliesWhen === 'ALWAYS' || !!job,
      notApplicableReason: p.appliesWhen === 'JOB_RUNNING' && !job ? NO_JOB_REASON : null,
      /** Not Applicable only when every Item Code starts with one of these (IPQC Viscosity: FGLA, FGSL); null: any. */
      naItemCodes: p.allowNa && viscosityNaRule(p.name, check.module) ? VISCOSITY_NA_ITEM_CODES : null,
      /** The parameter's photo is still required when it is marked Not Applicable. */
      naNeedsPhoto: p.allowNa && viscosityNaRule(p.name, check.module),
      /** Left out of the form when every Item Code starts with one of these (IPQC Viscosity: FGLA, FGSL); null: never. */
      skipItemCodes: viscosityNaRule(p.name, check.module) ? VISCOSITY_NA_ITEM_CODES : null,
      /** Shown as Not Applicable on these machines (White Viscosity switched off there), when the machine is chosen on the form. */
      skipMachineIds: viscosityNaRule(p.name, check.module) ? [...offMachines] : null,
      /** Older apps: whether a skipped parameter's photo is still asked. It never is. */
      skipKeepsPhoto: false
    })),
    naReasons,
    job,
    overallEvidence: { photo: activity.requirePhoto, video: activity.requireVideo },
    exceptionReasons: exceptionReasonRows.map((r) => r.label),
    /** Which reasons need the PO No. / Item Code as well as the machine (older apps go by the reason's name). */
    exceptionReasonRules: exceptionReasonRows.map((r) => ({
      label: r.label,
      requiresJobDetails: r.requiresJobDetails,
      requiresRemark: r.requiresRemark,
      photoEvidence: r.photoEvidence,
      videoEvidence: r.videoEvidence,
      readingLabel: r.readingLabel,
      readingUnit: r.readingUnit,
      requiresResult: r.requiresResult
    })),
    /**
     * Item Code prefixes in use (Department Configuration), so the form shows the department a typed
     * Item Code will give the check before it is sent (the server decides it again on submit).
     */
    itemCodeDepartments: await db
      .select({ prefix: departmentMappings.prefix, name: departments.name, productName: departmentMappings.productName })
      .from(departmentMappings)
      .innerJoin(departments, eq(departmentMappings.departmentId, departments.id))
      .where(and(eq(departmentMappings.isActive, true), eq(departments.isActive, true))),
    maxVideoSeconds: config.maxVideoSeconds,
    captureFreshnessMinutes: config.captureFreshnessMinutes
  })
})

/** The worker's IPQC / QC machines for a machine picker, by name. */
async function roleMachineRows(userId: string) {
  const ids = await roleMachineIds(userId)
  if (!ids.length) return []
  return db
    .select({ id: machines.id, name: machines.name, code: machines.code })
    .from(machines)
    .where(inArray(machines.id, ids))
    .orderBy(asc(machines.name))
}

/**
 * The machines offered on a check's form: the worker's machines linked to this check type. A check
 * that already has its own machine always keeps it in the list.
 */
export async function checkMachineRows(userId: string, activityId: string, ownMachineId: string | null) {
  const [mine, linked] = await Promise.all([
    roleMachineIds(userId),
    db.select({ id: machineActivities.machineId }).from(machineActivities).where(eq(machineActivities.activityId, activityId))
  ])
  const linkedIds = new Set(linked.map((l) => l.id))
  const ids = mine.filter((id) => linkedIds.has(id) || id === ownMachineId)
  if (!ids.length) return []
  return db
    .select({ id: machines.id, name: machines.name, code: machines.code })
    .from(machines)
    .where(inArray(machines.id, ids))
    .orderBy(asc(machines.name))
}

/** The worker's machines for selection (roleMachineIds). */
workerRouter.get('/machines-list', async (req, res) => {
  res.json(await roleMachineRows(req.user!.id))
})

async function assertOpen(userId: string, checkId: string) {
  await refreshStatuses()
  const check = await loadWorkerCheck(userId, checkId)
  const state = openState(check)
  if (!state.canSubmit) throw conflict(state.message ?? 'This check cannot be submitted')
  return check
}

/**
 * Evidence field names depend on the form, so the file limit is worked out per check:
 * one photo and one video per parameter, plus the overall photo and video.
 */
const submitUpload: import('express').RequestHandler = async (req, res, next) => {
  try {
    const [row] = await db
      .select({ activityId: qualityChecks.activityId })
      .from(qualityChecks)
      .where(eq(qualityChecks.id, idParam(req)))
    const [count] = row
      ? await db
          .select({ n: sql<number>`count(*)::int` })
          .from(activityParameters)
          .where(and(eq(activityParameters.activityId, row.activityId), eq(activityParameters.isEnabled, true)))
      : [{ n: 0 }]
    checkEvidenceUpload(2 * (count?.n ?? 0) + 2)(req, res, next)
  } catch (err) {
    next(err)
  }
}

/**
 * A photo or video sent as soon as it is taken (services/uploads.ts withStagedFiles), so the
 * submission itself only carries the readings. Nothing is checked or stored here yet.
 */
workerRouter.post('/uploads', stageUpload, (req, res) => {
  const uploadId = (req as { uploadId?: string }).uploadId
  if (!uploadId || !filesByField(req.files as UploadedFiles | undefined).size) throw badRequest('No photo or video was sent')
  res.status(201).json({ uploadId })
})

workerRouter.post('/checks/:id/submit', submitUpload, withStagedFiles, async (req, res) => {
  const uploaded = req.files as UploadedFiles | undefined
  let stored: StoredEvidence[] = []
  // Once the submission is saved its files belong to it: a later step failing must not delete them.
  let committed = false
  try {
    const checkId = idParam(req)
    const body = z
      .object({
        itemCode: z.string().trim().max(60).default(''),
        jobNo: z.string().trim().max(60).default(''),
        machineId: z.string().trim().uuid().optional().or(z.literal('').transform(() => undefined)),
        values: z
          .string()
          .default('[]')
          .transform((v, ctx) => {
            try {
              return JSON.parse(v)
            } catch {
              ctx.addIssue({ code: 'custom', message: 'Invalid values' })
              return z.NEVER
            }
          })
          .pipe(
            z.array(
              z.object({
                parameterId: z.uuid(),
                /** A list for a multi-select dropdown; the app may also send them comma-separated. */
                value: z.union([z.string(), z.number(), z.null(), z.array(z.string())]).optional(),
                notApplicable: z.boolean().optional(),
                naReasonId: z.uuid().nullish(),
                naRemark: z.string().trim().max(500).nullish()
              })
            )
          ),
        /** [{ field: "photo:<parameterId>", capturedAt, durationSeconds }] for every file sent. */
        evidence: z
          .string()
          .default('[]')
          .transform((v, ctx) => {
            try {
              return JSON.parse(v)
            } catch {
              ctx.addIssue({ code: 'custom', message: 'Invalid evidence' })
              return z.NEVER
            }
          })
          .pipe(
            z.array(
              z.object({
                field: z.string().min(1).max(80),
                capturedAt: z.string().optional(),
                durationSeconds: z.coerce.number().min(0).optional()
              })
            )
          ),
        photoCapturedAt: z.string().optional(),
        videoCapturedAt: z.string().optional(),
        videoDurationSeconds: z.coerce.number().min(0).optional(),
        deviceInfo: z.string().trim().max(200).optional()
      })
      .parse(req.body)

    const check = await assertOpen(req.user!.id, checkId)
    // A check with its own machine stays on it; a machine is only chosen for a check that has none.
    if (check.machineId && body.machineId && body.machineId !== check.machineId) {
      throw badRequest(`This check belongs to ${check.machineName ?? 'another machine'}.`)
    }
    // A check type with no machine is saved without one, whatever an older app still sends.
    const usesMachine = !!check.machineId || (await checkTypeUsesMachine(check.activityId))
    const machineId = check.machineId ?? (usesMachine ? body.machineId : null) ?? null
    if (usesMachine && !machineId) throw badRequest('Please select a machine')
    let machineName: string | null = null
    if (machineId) {
      const [mach] = await db
        .select({ id: machines.id, name: machines.name, isActive: machines.isActive, status: machines.status })
        .from(machines)
        .where(eq(machines.id, machineId))
      if (!mach) throw badRequest('Selected machine does not exist')
      if (!check.machineId && (!mach.isActive || mach.status !== 'ACTIVE')) throw badRequest('This machine is not running.')
      if (!check.machineId) {
        await assertCheckMachine(req.user!.id, machineId, check.activityId)
        await assertOwnMachine(req.user!.id, machineId, { id: check.activityId, module: check.module })
      }
      machineName = mach.name
    }

    const [activity] = await db.select().from(activities).where(eq(activities.id, check.activityId))
    const isJobCheck = check.kind !== 'SCHEDULED' && !!check.jobId
    const [params, reasons, job] = await Promise.all([
      formParameters(check.activityId, check.parameterIds),
      db.select().from(monitoringReasons),
      isJobCheck ? jobDtoById(check.jobId!) : (machineId ? runningJob(machineId) : Promise.resolve(null))
    ])

    const files = filesByField(uploaded)
    const byParameter = new Map(params.map((p) => [p.id, p]))
    for (const field of files.keys()) {
      const parameterId = fieldParameterId(field)
      if (parameterId && !byParameter.has(parameterId)) throw badRequest(`Unexpected file for "${field}"`)
    }
    const capture = new Map(body.evidence.map((e) => [e.field, e]))
    const evidenceFor = (field: string, label: string): EvidenceInput | null => {
      const file = files.get(field)
      if (!file) return null
      const kind = fieldKind(field)
      const manifest = capture.get(field)
      const legacy = field === 'photo' ? body.photoCapturedAt : field === 'video' ? body.videoCapturedAt : undefined
      return {
        file,
        kind,
        parameterId: fieldParameterId(field),
        label,
        capturedAt: manifest?.capturedAt ?? legacy,
        durationSeconds: manifest?.durationSeconds ?? (field === 'video' ? body.videoDurationSeconds : undefined)
      }
    }

    // During a job the Item Code and PO No. are the job's, whatever the app sends; only a check done
    // with no job running records what the worker typed.
    const itemCode = job ? (job.itemCode ?? '') : validItemCode(body.itemCode)
    // A typed Item Code decides the check's department (FGPO -> Pouch, FGLA -> Label, FGSL -> Sleeve:
    // Department Configuration), as it does for a job; a job's check keeps the job's department.
    const itemDepartment = !job && itemCode ? await requireItemCodeDepartment(itemCode) : null
    const jobNo = job ? job.jobNo : body.jobNo
    const missing: string[] = []
    const missingMedia: string[] = []
    // A check the worker started manually (Manual Start, Click Image) does not ask for the PO No.
    if (activity.requireJobNo && check.submissionType !== 'MANUAL' && !jobNo) missing.push('PO No.')

    // White Viscosity is not needed on a Label / Sleeve item (FGLA, FGSL) nor on a machine where it is off.
    const isViscosity = (name: string) => viscosityNaRule(name, check.module ?? activity.module)
    const viscositySkipped = itemCodesMatch(itemCode, VISCOSITY_NA_ITEM_CODES)
      ? VISCOSITY_SKIPPED_REASON
      : machineId && (await viscosityOffMachines()).has(machineId)
        ? VISCOSITY_MACHINE_REASON
        : null
    // A check that asks for nothing else (the White Viscosity check) is then not needed: counted nowhere.
    const notNeeded = !!viscositySkipped && check.kind === 'SCHEDULED' && params.length > 0 && params.every((p) => isViscosity(p.name))

    const submitted = new Map(body.values.map((v) => [v.parameterId, v]))
    const valueRows: (typeof qualityCheckValues.$inferInsert)[] = []
    const evidence: EvidenceInput[] = []
    for (const [index, p] of params.entries()) {
      const entry = submitted.get(p.id)
      const base = {
        checkId,
        parameterId: p.id,
        parameterName: p.name,
        parameterType: p.type,
        // A measured Pass / Fail has the unit inside its reading ("Height 120 mm"), so it is not
        // stored again here, where the reports would add it after the reading.
        unit: p.type === 'PASS_FAIL' ? null : p.unit,
        rule: ruleText(p),
        appliesWhen: p.appliesWhen,
        sortOrder: index
      }
      const applicable = p.appliesWhen === 'ALWAYS' || !!job

      if (!applicable) {
        // "Only while a job is running" and no job: recorded as Not Applicable, never Missed or FAIL.
        valueRows.push({ ...base, ...notApplicableValue(NO_JOB_REASON, entry?.naRemark ?? null) })
        continue
      }

      if (viscositySkipped && isViscosity(p.name)) {
        // Not Applicable without a photo; an older app's reading is ignored, a photo it sends is kept.
        const photo = evidenceFor(`photo:${p.id}`, `${p.name} photo`)
        if (photo) evidence.push(photo)
        valueRows.push({ ...base, ...notApplicableValue(viscositySkipped, null) })
        continue
      }

      if (entry?.notApplicable) {
        if (!p.allowNa) throw badRequest(`${p.name} cannot be marked Not Applicable`)
        const reason = reasons.find((r) => r.id === entry.naReasonId)
        if (!reason || !reason.isActive) throw badRequest(`Choose a reason for ${p.name}`)
        if (reason.requiresRemark && !entry.naRemark) throw badRequest(`Please write a remark for ${p.name}`)
        if (viscosityNaRule(p.name, check.module ?? activity.module)) {
          if (!itemCodesMatch(itemCode, VISCOSITY_NA_ITEM_CODES)) {
            throw badRequest(`${p.name} can be Not Applicable only for FGLA or FGSL Item Codes. Enter the reading for FGPO.`)
          }
          const photo = evidenceFor(`photo:${p.id}`, `${p.name} photo`)
          if (photo) evidence.push(photo)
          else if (p.requirePhoto || p.isRequired) missingMedia.push(`${p.name} photo`)
        }
        valueRows.push({ ...base, ...notApplicableValue(reason.label, entry.naRemark ?? null) })
        continue
      }

      if (p.type === 'PHOTO') {
        // A Photo parameter (e.g. Ink Photo): the photo is the answer, so "Required" means the
        // photo is required. A video is only asked for when the Video rule is on.
        const photo = evidenceFor(`photo:${p.id}`, `${p.name} photo`)
        const video = evidenceFor(`video:${p.id}`, `${p.name} video`)
        if ((p.isRequired || p.requirePhoto) && !photo) missingMedia.push(`${p.name} photo`)
        if (p.requireVideo && !video) missingMedia.push(`${p.name} video`)
        valueRows.push({ ...base, ...(photo ? readingValue(p, PHOTO_VALUE) : emptyValue()) })
        if (photo) evidence.push(photo)
        if (video) evidence.push(video)
        continue
      }

      const raw = entry?.value
      if (isEmpty(raw)) {
        if (p.isRequired) missing.push(p.name)
        else valueRows.push({ ...base, ...emptyValue() })
      } else {
        valueRows.push({ ...base, ...readingValue(p, raw) })
      }

      const photo = evidenceFor(`photo:${p.id}`, `${p.name} photo`)
      const video = evidenceFor(`video:${p.id}`, `${p.name} video`)
      if (p.requirePhoto && !photo) missingMedia.push(`${p.name} photo`)
      if (p.requireVideo && !video) missingMedia.push(`${p.name} video`)
      if (photo) evidence.push(photo)
      if (video) evidence.push(video)
    }
    if (missing.length) throw badRequest(`Please fill: ${missing.join(', ')}`)
    if (missingMedia.length) throw badRequest(`Please add: ${missingMedia.join(', ')}`)

    // Overall check evidence (the legacy `photo` / `video` fields).
    const overallPhoto = evidenceFor('photo', 'Photo')
    const overallVideo = evidenceFor('video', 'Video')
    if (activity.requirePhoto && !overallPhoto && !notNeeded) throw badRequest('Please take a photo')
    if (activity.requireVideo && !overallVideo && !notNeeded) throw badRequest('Please record a video')
    if (overallPhoto) evidence.push(overallPhoto)
    if (overallVideo) evidence.push(overallVideo)

    stored = await storeEvidence(evidence, activity.code === REGISTRATION_CODE ? 'registration' : 'quality-checks')

    // A submitted check is Completed. Readings outside limits stay recorded as FAIL on the
    // reading; a Not Applicable parameter is never a failure.
    const failed = valueRows.some((v) => v.result === 'FAIL')
    const status = notNeeded ? 'EXCUSED' : 'COMPLETED'
    const submittedAt = new Date()
    const submissionType = check.submissionType ?? 'NOTIFICATION'
    let nextDueAt: Date | null = null

    // Short transaction, files already stored; repeated once or twice on a deadlock / lock timeout
    // (it rolls back as a whole, so repeating is safe).
    await withDbRetry(() => db.transaction(async (tx) => {
      const updated = await tx
        .update(qualityChecks)
        .set({
          machineId,
          status,
          overallResult: notNeeded ? null : failed ? 'FAIL' : 'PASS',
          itemCode: itemCode || null,
          jobNo: jobNo || null,
          jobId: job?.id ?? check.jobId ?? null,
          ...(itemDepartment ? { departmentId: itemDepartment.id } : {}),
          submissionType,
          ...(check.scheduledAt > submittedAt ? { scheduledAt: submittedAt } : {}),
          submittedAt,
          submittedById: req.user!.id,
          workerId: check.workerId ?? req.user!.id,
          deviceInfo: body.deviceInfo ?? null
        })
        .where(and(eq(qualityChecks.id, checkId), inArray(qualityChecks.status, ['PENDING', 'DUE', 'IN_PROGRESS'])))
        .returning({ id: qualityChecks.id })
      if (!updated.length) throw conflict('This check was already submitted')

      // The monitoring timer restarts from this submission (services/monitoringTimer.ts).
      if (check.scheduleId) {
        nextDueAt = await resetScheduleTimer(tx, check.scheduleId, checkId, submittedAt)
        await tx.update(qualityChecks).set({ nextDueAt }).where(eq(qualityChecks.id, checkId))
      }

      if (valueRows.length) await tx.insert(qualityCheckValues).values(valueRows)
      if (stored.length) {
        await tx.insert(media).values(stored.map((s) => ({ ...s, checkId, uploadedById: req.user!.id })))
      }
      await audit(
        req,
        'SUBMIT_CHECK',
        'QualityCheck',
        check.code,
        {
          oldValue: { status: check.status },
          newValue: {
            machineId,
            machineName,
            status,
            submissionType,
            itemCode,
            jobNo,
            jobId: job?.id ?? null,
            nextDueAt,
            values: valueRows.map((v) => ({
              name: v.parameterName,
              value: v.value,
              result: v.result,
              notApplicable: v.notApplicable ?? false,
              naReason: v.naReason ?? null,
              naRemark: v.naRemark ?? null
            })),
            media: stored.map((m) => ({ kind: m.kind, parameterId: m.parameterId }))
          }
        },
        tx
      )
    }))
    committed = true

    // Videos are compressed in the background once the answer has gone to the worker, so it never
    // waits for it and the compression never competes with this submission's own work.
    if (stored.some((m) => m.processing === 'PENDING')) res.once('finish', requestVideoProcessing)

    // The job moves on: active after its Job Start check, completed after its Job End check.
    let jobActivated = false
    let jobCompleted = false
    if (isJobCheck && check.kind === 'JOB_START') jobActivated = await activateIfStarted(check.jobId!)
    if (isJobCheck && check.kind === 'JOB_END') {
      jobCompleted = await completeIfEnded(check.jobId!, req.user!.id)
      if (jobCompleted) await audit(req, 'END_JOB', 'Job', check.jobId!, { newValue: { jobNo: job?.jobNo, completedBy: 'Job End check' } })
    }

    // This Item Code may end the need for White Viscosity: its waiting task goes at once.
    if (check.module === 'IPQC') await clearUnneededViscosity().catch((err) => console.error('Clearing unneeded viscosity checks failed; the scheduler will retry.', err))
    // Create the next check straight away and record when it is really due.
    const settled = await settleNextDue({ id: checkId, scheduleId: check.scheduleId, machineId: check.machineId, activityId: check.activityId })

    const [result] = await listChecks({ ids: [checkId] })
    const jobNow = isJobCheck ? await jobDtoById(check.jobId!) : null
    res.json({
      ...summary(result),
      nextDueAt: settled,
      notApplicableCount: valueRows.filter((v) => v.notApplicable).length,
      job: jobNow,
      jobActivated,
      jobCompleted,
      /** After a scheduled job check: ask the worker "Continue the job or end the job?". */
      askContinue: check.kind === 'JOB_INTERVAL' && jobNow?.status === 'ACTIVE' && jobNow.assignedWorkerId === req.user!.id,
      /** Job checks still open for this job (e.g. another check type's Job Start / Job End check). */
      pendingJobChecks: isJobCheck ? await openJobCheckSummaries(req.user!.id, check.jobId!) : []
    })
  } catch (err) {
    if (!committed) await removeStored(stored)
    throw err
  } finally {
    await cleanupTemp(uploaded)
  }
})

workerRouter.post('/checks/:id/exception', evidenceUpload, withStagedFiles, async (req, res) => {
  const files = req.files as UploadedFiles | undefined
  let stored: StoredEvidence[] = []
  let committed = false
  try {
    const checkId = idParam(req)
    const body = z
      .object({
        reason: z.string().trim().min(1, 'Please choose a reason').max(200),
        remark: z.string().trim().max(1000).default(''),
        itemCode: z.string().trim().max(60).default(''),
        jobNo: z.string().trim().max(60).default(''),
        machineId: z.string().trim().uuid().optional().or(z.literal('').transform(() => undefined)),
        photoCapturedAt: z.string().optional(),
        videoCapturedAt: z.string().optional(),
        videoDurationSeconds: z.coerce.number().min(0).optional(),
        /** The reading the reason asks for (e.g. White Viscosity: the viscosity in sec), as typed. */
        readingValue: z.union([z.string().max(20), z.number()]).optional(),
        /** Pass or Fail, when the reason asks for it (e.g. Registration). */
        result: z.enum(['PASS', 'FAIL'], 'Choose Pass or Fail').optional(),
        deviceInfo: z.string().trim().max(200).optional()
      })
      .parse(req.body)
    // The reason must be one the admin offers now, and it decides whether a remark is needed.
    const reason = (await exceptionReasonsForWorker(req.user!.id)).find((r) => r.label === body.reason)
    if (!reason) throw badRequest('Please choose a reason')
    if (reason.requiresRemark && !body.remark) throw badRequest('Please write a remark')
    // A reason that asks for Pass or Fail. An app without the choice yet says how to get it.
    if (reason.requiresResult && !body.result) {
      throw badRequest(`Choose Pass or Fail for ${reason.label}. If you do not see this choice, close the app and open it again to update it.`)
    }
    const result = reason.requiresResult ? (body.result ?? null) : null
    // A reason that asks for a reading (Check Types → Exception reasons) cannot be sent without a valid one.
    const reading = reason.readingLabel
      ? {
          readingLabel: reason.readingLabel,
          readingUnit: reason.readingUnit,
          readingValue: validReading(body.readingValue, `${reason.readingLabel}${reason.readingUnit ? ` (${reason.readingUnit})` : ''}`)
        }
      : null

    const check = await assertOpen(req.user!.id, checkId)
    if (check.kind === 'JOB_START' || check.kind === 'JOB_END') {
      throw badRequest(
        `The Job ${check.kind === 'JOB_START' ? 'Start' : 'End'} check cannot be skipped. Mark a parameter Not applicable where allowed, or ask a supervisor to close the job.`
      )
    }
    // Every exception names its machine and PO No. / Item Code, taken the same way as a check
    // submission: the check's own machine and the job's numbers win over what the app sends.
    if (check.machineId && body.machineId && body.machineId !== check.machineId) {
      throw badRequest(`This check belongs to ${check.machineName ?? 'another machine'}.`)
    }
    const usesMachine = !!check.machineId || (await checkTypeUsesMachine(check.activityId))
    const machineId = check.machineId ?? (usesMachine ? body.machineId : null) ?? null
    const job = check.kind !== 'SCHEDULED' && check.jobId ? await jobDtoById(check.jobId) : machineId ? await runningJob(machineId) : null
    const itemCode = job ? (job.itemCode ?? '') : validItemCode(body.itemCode)
    // A typed Item Code decides the check's department (FGPO -> Pouch, FGLA -> Label, FGSL -> Sleeve:
    // Department Configuration), as it does for a job; a job's check keeps the job's department.
    const itemDepartment = !job && itemCode ? await requireItemCodeDepartment(itemCode) : null
    const jobNo = job ? job.jobNo : body.jobNo
    // The reason decides whether the PO No. / Item Code is needed too (the Super Admin sets it per reason).
    const missingDetails = usesMachine
      ? exceptionDetailsError(machineId, jobNo || itemCode, !reason.requiresJobDetails)
      : reason.requiresJobDetails && !(jobNo || itemCode)
      ? 'PO No. / Item Code is required for an Exception.'
      : null
    if (missingDetails) throw badRequest(missingDetails)
    // White Viscosity is not needed for this item or machine: never an exception. The White Viscosity
    // check is counted nowhere; any other check is done without the reading.
    const viscositySkipped = itemCodesMatch(itemCode, VISCOSITY_NA_ITEM_CODES)
      ? VISCOSITY_SKIPPED_REASON
      : machineId && (await viscosityOffMachines()).has(machineId)
        ? VISCOSITY_MACHINE_REASON
        : null
    const params = check.module === 'IPQC' && viscositySkipped ? await formParameters(check.activityId, check.parameterIds) : []
    const notNeeded = check.kind === 'SCHEDULED' && params.length > 0 && params.every((p) => viscosityNaRule(p.name, check.module))
    if (viscositySkipped && !notNeeded && viscosityNaRule(body.reason, check.module)) {
      throw badRequest('White Viscosity is not needed for this item or machine. Do the check without it.')
    }
    // A stopped or under-maintenance machine is often the reason for the exception, so only a
    // machine switched off in Machines is refused, never one whose status is Maintenance or Idle.
    if (machineId) {
      const [mach] = await db.select({ isActive: machines.isActive }).from(machines).where(eq(machines.id, machineId))
      if (!mach) throw badRequest('Selected machine does not exist')
      if (!check.machineId && !mach.isActive) throw badRequest('This machine is switched off in Machines.')
      if (!check.machineId) {
        await assertCheckMachine(req.user!.id, machineId, check.activityId)
        await assertOwnMachine(req.user!.id, machineId, { id: check.activityId, module: check.module })
      }
    }

    // The reason's evidence settings (Check Types → Exception reasons): a required photo or video must
    // come with it. Whatever is sent is kept, also evidence the reason no longer asks for (older apps).
    const sent = filesByField(files)
    const photo = sent.get('photo')
    const video = sent.get('video')
    if (reason.photoEvidence === 'REQUIRED' && !photo && !notNeeded) throw badRequest('Please take a photo')
    if (reason.videoEvidence === 'REQUIRED' && !video && !notNeeded) throw badRequest('Please record a video')

    stored = await storeEvidence(
      notNeeded ? [] : [
        ...(photo ? [{ file: photo, kind: 'PHOTO' as const, capturedAt: body.photoCapturedAt }] : []),
        ...(video ? [{ file: video, kind: 'VIDEO' as const, capturedAt: body.videoCapturedAt, durationSeconds: body.videoDurationSeconds }] : [])
      ],
      'exceptions'
    )

    await db.transaction(async (tx) => {
      const updated = await tx
        .update(qualityChecks)
        .set({
          status: notNeeded ? 'EXCUSED' : 'EXCEPTION',
          // Sent before its reminder: the time it was done.
          ...(check.scheduledAt > new Date() ? { scheduledAt: new Date() } : {}),
          overallResult: null,
          submittedAt: new Date(),
          submittedById: req.user!.id,
          workerId: check.workerId ?? req.user!.id,
          deviceInfo: body.deviceInfo ?? null,
          machineId,
          itemCode: itemCode || null,
          jobNo: jobNo || null,
          ...(itemDepartment ? { departmentId: itemDepartment.id } : {})
        })
        .where(and(eq(qualityChecks.id, checkId), inArray(qualityChecks.status, ['PENDING', 'DUE', 'IN_PROGRESS'])))
        .returning({ id: qualityChecks.id })
      if (!updated.length) throw conflict('This check was already submitted')
      if (notNeeded) {
        await tx.insert(qualityCheckValues).values(
          params.map((p, i) => ({ checkId, parameterId: p.id, parameterName: p.name, parameterType: p.type, unit: p.unit, rule: ruleText(p), appliesWhen: p.appliesWhen, sortOrder: i, ...notApplicableValue(viscositySkipped!, null) }))
        )
        await audit(req, 'SUBMIT_CHECK', 'QualityCheck', check.code, { oldValue: { status: check.status }, newValue: { status: 'EXCUSED', itemCode, jobNo, notNeeded: viscositySkipped, triedReason: body.reason } }, tx)
        return
      }

      const [exception] = await tx
        .insert(checkExceptions)
        .values({
          checkId,
          workerId: req.user!.id,
          machineId,
          reason: body.reason,
          remark: body.remark || null,
          ...(reading ?? {}),
          result,
          status: 'RESOLVED'
        })
        .returning()
      // A reason may ask for no evidence at all (photo and video Off).
      if (stored.length) await tx.insert(media).values(stored.map((s) => ({ ...s, exceptionId: exception.id, uploadedById: req.user!.id })))
      await audit(
        req,
        'SUBMIT_EXCEPTION',
        'QualityCheck',
        check.code,
        { oldValue: { status: check.status }, newValue: { status: 'EXCEPTION', reason: body.reason, remark: body.remark, ...(reading ? { reading: readingText(reading) } : {}), ...(result ? { result } : {}) } },
        tx
      )
    })
    committed = true

    // A video is compressed after the answer is sent, as for checks.
    if (stored.some((m) => m.processing === 'PENDING')) res.once('finish', requestVideoProcessing)
    const [saved] = await listChecks({ ids: [checkId] })
    res.json(summary(saved))
  } catch (err) {
    if (!committed) await removeStored(stored)
    throw err
  } finally {
    await cleanupTemp(files)
  }
})
