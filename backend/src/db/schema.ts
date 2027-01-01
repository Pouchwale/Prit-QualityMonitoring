import { sql } from 'drizzle-orm'
import {
  pgTable,
  pgEnum,
  uuid,
  text,
  integer,
  boolean,
  doublePrecision,
  timestamp,
  jsonb,
  primaryKey,
  unique,
  index,
  uniqueIndex,
  date,
  type AnyPgColumn
} from 'drizzle-orm/pg-core'

export const roleEnum = pgEnum('role', ['WORKER', 'ADMIN', 'MANAGER', 'SUPER_ADMIN', 'HOD'])
export const qualityModuleEnum = pgEnum('quality_module', ['IPQC', 'QC'])
export const parameterTypeEnum = pgEnum('parameter_type', ['NUMBER', 'TEXT', 'DROPDOWN', 'YES_NO', 'PASS_FAIL', 'PHOTO'])
export const machineStatusEnum = pgEnum('machine_status', ['ACTIVE', 'MAINTENANCE', 'IDLE'])
export const checkStatusEnum = pgEnum('check_status', [
  'PENDING',
  'DUE',
  'IN_PROGRESS',
  'COMPLETED',
  'MISSED',
  'EXCEPTION',
  /**
   * Not counted: the worker's machine broke down and a manager approved the breakdown report
   * (machine_breakdowns), or approved leave, Late Entry, Early Exit or Time Off covers it (leave_requests). Never
   * open, never due, never in a score; breakdownId or leaveRequestId says why.
   */
  'EXCUSED'
])
export const valueResultEnum = pgEnum('value_result', ['PASS', 'FAIL', 'NA'])
/** When a parameter has to be filled in: always, or only while a job is running on the machine. */
export const appliesWhenEnum = pgEnum('applies_when', ['ALWAYS', 'JOB_RUNNING'])
/** INTERVAL: due every interval inside the shift. JOB: due only while a job is running. */
export const scheduleModeEnum = pgEnum('schedule_mode', ['INTERVAL', 'JOB'])
/** How a check was submitted: after a due notification, or started by the worker. */
export const submissionTypeEnum = pgEnum('submission_type', ['NOTIFICATION', 'MANUAL'])
/** A job's lifecycle: planned → Job Start check → active → Job End check → completed. */
export const jobStatusEnum = pgEnum('job_status', ['PLANNED', 'STARTING', 'ACTIVE', 'ENDING', 'COMPLETED', 'CANCELLED'])
/** SCHEDULED: shift schedule check (every parameter). JOB_*: a job check with only the parameters due. */
export const checkKindEnum = pgEnum('check_kind', ['SCHEDULED', 'JOB_START', 'JOB_INTERVAL', 'JOB_END'])
/** When a parameter of a job-based check type is checked. */
export const parameterFrequencyEnum = pgEnum('parameter_frequency', ['JOB_START', 'INTERVAL', 'JOB_END'])
/** SHIFT: checks come from shift schedules. JOB: checks follow each job (start, intervals, end). */
export const activityMonitoringEnum = pgEnum('activity_monitoring', ['SHIFT', 'JOB'])
export const mediaKindEnum = pgEnum('media_kind', ['PHOTO', 'VIDEO'])
/**
 * How a stored photo/video was optimised (services/mediaOptimizer.ts): PENDING (video waiting to be
 * compressed), COMPRESSED (the stored file is the compressed one), ORIGINAL (kept as uploaded because
 * it was already small), FAILED (could not be compressed; the upload is kept). Null for older files.
 */
export const mediaProcessingEnum = pgEnum('media_processing', ['PENDING', 'COMPRESSED', 'ORIGINAL', 'FAILED'])
export const exceptionStatusEnum = pgEnum('exception_status', [
  'UNDER_REVIEW',
  'ACKNOWLEDGED',
  'ACTION_TAKEN',
  'RESOLVED'
])

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date())
}

export const departments = pgTable('departments', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(),
  code: text('code').notNull().unique(),
  /**
   * Other departments whose checks this department's workers also do, e.g. IPQC (Print) covers
   * Pouch, Label and Sleeve. Only widens what a worker may start by hand (services/checkTypeScope.ts);
   * a job's department and its checks still come from the Item Code.
   */
  coversDepartmentIds: uuid('covers_department_ids').array().notNull().default(sql`ARRAY[]::uuid[]`),
  isActive: boolean('is_active').notNull().default(true),
  ...timestamps
})

/**
 * Department Configuration: which department an Item Code prefix stands for, e.g. RMLA -> Label.
 * A job whose Item Code starts with the prefix is that department's job (services/itemCodeDepartment.ts).
 * This is the one place the mapping is kept. Prefixes are stored in upper case and never overlap
 * (RM and RMLA cannot both exist), so an Item Code matches at most one row. An inactive row still
 * reserves its prefix, but jobs with it cannot be planned or started.
 */
export const departmentMappings = pgTable(
  'department_mappings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    prefix: text('prefix').notNull().unique(),
    /** What an Item Code with this prefix is, shown to the worker (FGLA -> Label, FGSL -> Sleeve, FGPO -> Pouch). */
    productName: text('product_name'),
    departmentId: uuid('department_id')
      .notNull()
      .references(() => departments.id, { onDelete: 'restrict' }),
    isActive: boolean('is_active').notNull().default(true),
    createdById: uuid('created_by_id').references(() => users.id, { onDelete: 'set null' }),
    updatedById: uuid('updated_by_id').references(() => users.id, { onDelete: 'set null' }),
    ...timestamps
  },
  (t) => [index('department_mappings_department_idx').on(t.departmentId)]
)

export const shifts = pgTable('shifts', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  code: text('code').notNull().unique(),
  /** Local time, HH:MM */
  startTime: text('start_time').notNull(),
  endTime: text('end_time').notNull(),
  /** Minutes a check stays DUE after its scheduled time before it becomes MISSED. */
  graceMinutes: integer('grace_minutes').notNull().default(15),
  /**
   * The shift's daily break, HH:MM plant time, inside the shift's hours; both null: no break.
   * Every worker on the shift has this break (services/workerBreaks.ts), so a worker moved to
   * another shift takes that shift's break at once.
   */
  breakStartTime: text('break_start_time'),
  breakEndTime: text('break_end_time'),
  /**
   * The departments whose workers may pick this shift when signing in (set by the Super Admin).
   * Empty: every department, as before this existed.
   */
  departmentIds: uuid('department_ids').array().notNull().default(sql`ARRAY[]::uuid[]`),
  isActive: boolean('is_active').notNull().default(true),
  ...timestamps
})

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  employeeId: text('employee_id').notNull().unique(),
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  /**
   * The password encrypted with the server's password-view key (lib/passwordVault.ts), so the
   * Super Admin can view it. Null for passwords set before this existed, until they are next set.
   */
  passwordEncrypted: text('password_encrypted'),
  role: roleEnum('role').notNull().default('WORKER'),
  /**
   * The account's GP3 Home username when it was added from the GP3 employee list: it may then also
   * sign in with its GP3 Home password (services/masterLogin.ts), like MASTER_LOGIN_ACCOUNTS.
   */
  gp3Username: text('gp3_username').unique(),
  /** Job title shown on the worker profile, e.g. "Quality Inspector". */
  designation: text('designation'),
  departmentId: uuid('department_id').references(() => departments.id, { onDelete: 'set null' }),
  shiftId: uuid('shift_id').references(() => shifts.id, { onDelete: 'set null' }),
  phone: text('phone'),
  /** Optional email: leave decisions are sent here, and staff with the Leave approve permission get new requests. */
  email: text('email'),
  isActive: boolean('is_active').notNull().default(true),
  /** Whether the user may sign in to the worker mobile app. */
  appAccess: boolean('app_access').notNull().default(true),
  /**
   * When access (isActive and appAccess) was last turned back on: no task is due before it
   * (services/workerAccess.ts). Null: never turned off and on again.
   */
  accessSince: timestamp('access_since', { withTimezone: true }),
  /**
   * A test account (e.g. TEST): it works like any other, but it never appears in a report,
   * score, dashboard figure or report email (services/testAccounts.ts).
   */
  isTestAccount: boolean('is_test_account').notNull().default(false),
  /**
   * The language the phone speaks voice alerts in (the worker's choice on the Profile screen):
   * en English, hi Hindi, gu Gujarati. Notifications themselves are always in English.
   */
  voiceNotificationLanguage: text('voice_notification_language').$type<'en' | 'hi' | 'gu'>().notNull().default('en'),
  /** Worker's assigned quality role: IPQC, QC, or BOTH (IPQC + QC). */
  workerQualityRole: text('worker_quality_role').$type<'IPQC' | 'QC' | 'BOTH'>().notNull().default('IPQC'),
  /**
   * Managers only: the only workers this Manager sees (services/departmentScope.ts). Null: every
   * worker of their department.
   */
  visibleWorkerIds: uuid('visible_worker_ids').array(),
  /**
   * What the worker's latest device reported when it tried to turn on alerts, including why it
   * could not (e.g. Expo Go without a project id, permission denied, web app without HTTPS).
   * Lets "Test alert" explain a missing registration instead of just saying none exists.
   */
  alertStatus: jsonb('alert_status').$type<{ status: string; platform: string | null; detail: string | null; at: string }>(),
  /** Incremented to invalidate all refresh tokens for this user. */
  tokenVersion: integer('token_version').notNull().default(0),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
  /**
   * The shift picked at sign-in is fixed until this time: the later of the picked shift's end and the
   * next midnight (once per day; services/shiftChoice.ts). Null: the next sign-in asks again.
   */
  shiftChoiceLockedUntil: timestamp('shift_choice_locked_until', { withTimezone: true }),
  ...timestamps
})

export const machines = pgTable('machines', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  code: text('code').notNull().unique(),
  departmentId: uuid('department_id').references(() => departments.id, { onDelete: 'restrict' }),
  line: text('line'),
  model: text('model'),
  status: machineStatusEnum('status').notNull().default('ACTIVE'),
  notes: text('notes'),
  isActive: boolean('is_active').notNull().default(true),
  ...timestamps
})

/**
 * Every department a machine works for (Machines page). One machine record, many departments: a
 * pair is stored once (primary key). `machines.department_id` stays as the machine's main department
 * for older screens; the API keeps it equal to the first department chosen here.
 */
export const machineDepartments = pgTable(
  'machine_departments',
  {
    machineId: uuid('machine_id').notNull().references(() => machines.id, { onDelete: 'cascade' }),
    // Restrict: a department still in use by a machine is disabled, not deleted (lib/crud.ts).
    departmentId: uuid('department_id').notNull().references(() => departments.id, { onDelete: 'restrict' })
  },
  (t) => [primaryKey({ columns: [t.machineId, t.departmentId] }), index('machine_departments_department_idx').on(t.departmentId)]
)

/** Machines a worker is allowed to check (worker access). */
export const parameters = pgTable('parameters', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  code: text('code').notNull().unique(),
  type: parameterTypeEnum('type').notNull(),
  unit: text('unit'),
  minValue: doublePrecision('min_value'),
  maxValue: doublePrecision('max_value'),
  options: jsonb('options').$type<string[]>().notNull().default([]),
  /**
   * Dropdown only: a first choice the worker makes before the options above, e.g. the material
   * (BOPP 38 / PET 56) before the Corona Treatment dyne. Empty for an ordinary dropdown. Both
   * answers are recorded together as one value, "BOPP 38, 40 Dyne".
   */
  materialOptions: jsonb('material_options').$type<string[]>().notNull().default([]),
  /** Dropdown only: the worker may choose several options, stored as one comma-separated value. */
  multiSelect: boolean('multi_select').notNull().default(false),
  /**
   * Pass / Fail only: measurements the worker enters before choosing Pass or Fail, e.g. Pouch Size:
   * Height, Width, Gusset (in `unit`). Stored with the answer as one reading,
   * "PASS · Height 120 mm · Width 80 mm · Gusset 30 mm". Empty for a plain Pass / Fail.
   */
  measureFields: jsonb('measure_fields').$type<string[]>().notNull().default([]),
  /**
   * The measurements above are asked for only while this is on. Switched by the Super Admin or an
   * Admin (PUT /api/parameters/:id/measurements); off, the worker sees a plain Pass / Fail and the
   * list is kept for when it is switched back on.
   */
  measureEnabled: boolean('measure_enabled').notNull().default(true),
  /** Default for new activity assignments; each activity can override it. */
  isRequired: boolean('is_required').notNull().default(true),
  isActive: boolean('is_active').notNull().default(true),
  sortOrder: integer('sort_order').notNull().default(0),
  description: text('description'),
  ...timestamps
})

/**
 * The departments a parameter is used by. A parameter can serve several (Viscosity for Pouch and
 * Label), and one with no row here is unassigned: every check type may use it.
 */
export const parameterDepartments = pgTable(
  'parameter_departments',
  {
    parameterId: uuid('parameter_id').notNull().references(() => parameters.id, { onDelete: 'cascade' }),
    departmentId: uuid('department_id').notNull().references(() => departments.id, { onDelete: 'cascade' })
  },
  (t) => [primaryKey({ columns: [t.parameterId, t.departmentId] }), index('parameter_departments_department_idx').on(t.departmentId)]
)

/** A quality check template (process) with its parameters and evidence rules. */
export const activities = pgTable('activities', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  code: text('code').notNull().unique(),
  departmentId: uuid('department_id').references(() => departments.id, { onDelete: 'set null' }),
  description: text('description'),
  module: qualityModuleEnum('module').notNull().default('IPQC'),
  /** "Overall check photo/video": one photo/video for the whole check, next to the per-parameter rules. */
  requirePhoto: boolean('require_photo').notNull().default(true),
  requireVideo: boolean('require_video').notNull().default(false),
  requireJobNo: boolean('require_job_no').notNull().default(true),
  /** The worker may start this check from the machine screen without waiting for a notification. */
  allowManual: boolean('allow_manual').notNull().default(true),
  /**
   * The worker does this check any time in the shift; the alert only reminds them. It is never Missed:
   * when a reminder's time is over, the same open check moves on to the next one (checkGenerator.ts).
   */
  reminderOnly: boolean('reminder_only').notNull().default(false),
  /** SHIFT: shift schedules create the checks. JOB: each job's start, interval and end checks. */
  monitoring: activityMonitoringEnum('monitoring').notNull().default('SHIFT'),
  /** Job interval checks stay open this long after they are due, then count as Missed. */
  graceMinutes: integer('grace_minutes').notNull().default(20),
  /**
   * Shift-schedule checks of this type stay open this long, instead of the shift's grace time
   * (e.g. Lamination GSM: 15 minutes). Null: the shift's grace, as for every other check type.
   */
  scheduleGraceMinutes: integer('schedule_grace_minutes'),
  /**
   * Check types done as one round over all their machines ("Pouch"; "GSM"; "Lamination" for its other check
   * types): one alert, one task and one line in the score per round (services/rounds.ts). Null: every
   * check is a task of its own.
   */
  roundGroup: text('round_group'),
  /** Rounds apply to shifts starting from this time on; earlier shifts keep the old counting. */
  roundsFrom: timestamp('rounds_from', { withTimezone: true }),
  isActive: boolean('is_active').notNull().default(true),
  ...timestamps
})

export const activityParameters = pgTable(
  'activity_parameters',
  {
    activityId: uuid('activity_id').notNull().references(() => activities.id, { onDelete: 'cascade' }),
    parameterId: uuid('parameter_id').notNull().references(() => parameters.id, { onDelete: 'cascade' }),
    sortOrder: integer('sort_order').notNull().default(0),
    isRequired: boolean('is_required').notNull().default(true),
    isEnabled: boolean('is_enabled').notNull().default(true),
    /** Evidence the worker must capture for this parameter, on top of its reading. */
    requirePhoto: boolean('require_photo').notNull().default(false),
    requireVideo: boolean('require_video').notNull().default(false),
    /** The worker may mark this parameter "Not Applicable" with one of the monitoring reasons. */
    allowNa: boolean('allow_na').notNull().default(false),
    /** JOB_RUNNING parameters are automatically Not Applicable when no job runs on the machine. */
    appliesWhen: appliesWhenEnum('applies_when').notNull().default('ALWAYS'),
    /** Job-based check types: checked at job start, every `intervalMinutes`, or at job end. */
    frequency: parameterFrequencyEnum('frequency').notNull().default('INTERVAL'),
    intervalMinutes: integer('interval_minutes').notNull().default(60)
  },
  (t) => [primaryKey({ columns: [t.activityId, t.parameterId] })]
)

/** Which activities apply to which machines (machine-wise quality checks). */
export const machineActivities = pgTable(
  'machine_activities',
  {
    machineId: uuid('machine_id').notNull().references(() => machines.id, { onDelete: 'cascade' }),
    activityId: uuid('activity_id').notNull().references(() => activities.id, { onDelete: 'cascade' })
  },
  (t) => [primaryKey({ columns: [t.machineId, t.activityId] })]
)

export const schedules = pgTable('schedules', {
  id: uuid('id').primaryKey().defaultRandom(),
  machineId: uuid('machine_id').references(() => machines.id, { onDelete: 'restrict' }),
  activityId: uuid('activity_id').notNull().references(() => activities.id, { onDelete: 'restrict' }),
  shiftId: uuid('shift_id').references(() => shifts.id, { onDelete: 'restrict' }),
  /** The assigned worker for worker/role-based schedules. */
  workerId: uuid('worker_id').references(() => users.id, { onDelete: 'set null' }),
  departmentId: uuid('department_id').references(() => departments.id, { onDelete: 'set null' }),
  module: qualityModuleEnum('module').notNull().default('IPQC'),
  intervalMinutes: integer('interval_minutes').notNull(),
  /** Optional window inside the shift or day (HH:MM). Defaults to the shift times. */
  startTime: text('start_time'),
  endTime: text('end_time'),
  /** INTERVAL: checks all through the shift/window. JOB: only while a job runs on the machine. */
  mode: scheduleModeEnum('mode').notNull().default('INTERVAL'),
  /**
   * Machine rotation (worker schedules without a machine): each task gets the next machine of this
   * list, in order, and the worker cannot change it. A machine another rotating worker's open task
   * has is skipped, so two workers never get the same machine at once. Null: the worker picks.
   */
  machineRotation: uuid('machine_rotation').array(),
  isActive: boolean('is_active').notNull().default(true),
  ...timestamps
})

/**
 * A production job on a machine, started and ended by the worker. JOB schedules only create
 * checks while a job is running, and every submission records the job it belongs to.
 */
export const jobs = pgTable(
  'jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    machineId: uuid('machine_id').notNull().references(() => machines.id, { onDelete: 'restrict' }),
    /** The item (product) being produced in this job, entered with the PO No. */
    itemCode: text('item_code'),
    jobNo: text('job_no').notNull(),
    /** Null while the job is only planned (planned jobs insert it as null explicitly). */
    startedAt: timestamp('started_at', { withTimezone: true }).defaultNow(),
    startedById: uuid('started_by_id').references(() => users.id, { onDelete: 'set null' }),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    endedById: uuid('ended_by_id').references(() => users.id, { onDelete: 'set null' }),
    status: jobStatusEnum('status').notNull().default('ACTIVE'),
    /** The worker responsible now: job checks and their notifications go to this worker. */
    assignedWorkerId: uuid('assigned_worker_id').references(() => users.id, { onDelete: 'set null' }),
    plannedById: uuid('planned_by_id').references(() => users.id, { onDelete: 'set null' }),
    plannedFor: date('planned_for'),
    note: text('note'),
    /** When the Job Start check was completed; interval checks count from here. */
    activatedAt: timestamp('activated_at', { withTimezone: true }),
    endRequestedAt: timestamp('end_requested_at', { withTimezone: true }),
    endRequestedById: uuid('end_requested_by_id').references(() => users.id, { onDelete: 'set null' }),
    /** Closed by an Admin/Manager without the Job End check. */
    forceClosed: boolean('force_closed').notNull().default(false),
    /**
     * The department doing this job. Machines and workers are shared, so the department belongs to
     * the work, not to the machine or the worker: it is worked out from the job's Item Code prefix
     * (department_mappings) when the job is planned or started, and it never changes afterwards, not
     * even on a handover or when the mapping is edited later.
     */
    departmentId: uuid('department_id').references(() => departments.id, { onDelete: 'set null' }),
    ...timestamps
  },
  (t) => [
    // At most one running job per machine; planned jobs do not count.
    uniqueIndex('jobs_running_per_machine_idx').on(t.machineId).where(sql`${t.status} in ('STARTING', 'ACTIVE', 'ENDING')`),
    index('jobs_machine_started_idx').on(t.machineId, t.startedAt),
    index('jobs_status_idx').on(t.status)
  ]
)

/** Every handover of a running job from one worker to another. */
export const jobHandovers = pgTable(
  'job_handovers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    jobId: uuid('job_id').notNull().references(() => jobs.id, { onDelete: 'cascade' }),
    fromUserId: uuid('from_user_id').references(() => users.id, { onDelete: 'set null' }),
    toUserId: uuid('to_user_id').references(() => users.id, { onDelete: 'set null' }),
    toShiftId: uuid('to_shift_id').references(() => shifts.id, { onDelete: 'set null' }),
    note: text('note'),
    createdById: uuid('created_by_id').references(() => users.id, { onDelete: 'set null' }),
    /** Open checks that moved to the new worker. */
    movedChecks: integer('moved_checks').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [index('job_handovers_job_idx').on(t.jobId, t.createdAt)]
)

/**
 * The reasons a worker can choose when marking a parameter "Not Applicable" (Monitoring Setup).
 * Editable by admins; deleting is soft (isActive = false) so old submissions keep their reason.
 */
export const monitoringReasons = pgTable('monitoring_reasons', {
  id: uuid('id').primaryKey().defaultRandom(),
  label: text('label').notNull(),
  /** "Other" needs the worker to write what happened. */
  requiresRemark: boolean('requires_remark').notNull().default(false),
  isActive: boolean('is_active').notNull().default(true),
  sortOrder: integer('sort_order').notNull().default(0),
  ...timestamps
})

/**
 * The reasons a worker may choose when a check cannot be done at all (the Exception button).
 * Separate from the Not Applicable reasons above, which are about a single parameter.
 *
 * The chosen text is copied into `exceptions.reason`, so a reason that is renamed or switched off
 * later never changes what an old exception says.
 */
/** Whether a piece of evidence is asked for: not at all, optional, or required. */
export type EvidenceRule = 'OFF' | 'OPTIONAL' | 'REQUIRED'

export const exceptionReasons = pgTable('exception_reasons', {
  id: uuid('id').primaryKey().defaultRandom(),
  label: text('label').notNull(),
  /** "Other" needs the worker to write what happened. */
  requiresRemark: boolean('requires_remark').notNull().default(false),
  /**
   * The exception must name the PO No. / Item Code as well as the machine. Off for a machine problem
   * (Machine stopped, maintenance), which needs the machine only. Only the Super Admin changes it.
   */
  requiresJobDetails: boolean('requires_job_details').notNull().default(true),
  /**
   * Evidence the worker gives with an exception of this reason: OFF (not asked), OPTIONAL or REQUIRED.
   * Photo REQUIRED and video OFF is how every exception worked before these settings existed.
   */
  photoEvidence: text('photo_evidence').$type<EvidenceRule>().notNull().default('REQUIRED'),
  videoEvidence: text('video_evidence').$type<EvidenceRule>().notNull().default('OFF'),
  /**
   * A reading the worker must enter with an exception of this reason, e.g. "Viscosity" in "sec" for
   * White Viscosity: a number above 0 (lib/validate.ts validReading). Null: no reading is asked.
   */
  readingLabel: text('reading_label'),
  readingUnit: text('reading_unit'),
  /** The worker must choose Pass or Fail with an exception of this reason (e.g. Registration). */
  requiresResult: boolean('requires_result').notNull().default(false),
  isActive: boolean('is_active').notNull().default(true),
  sortOrder: integer('sort_order').notNull().default(0),
  ...timestamps
})

/**
 * The rolling timer of a schedule (machine + check type + shift): when the last check was
 * submitted and when the next one is due. Every submission restarts it (services/monitoringTimer.ts).
 */
export const scheduleTimers = pgTable('schedule_timers', {
  scheduleId: uuid('schedule_id')
    .primaryKey()
    .references(() => schedules.id, { onDelete: 'cascade' }),
  lastSubmittedAt: timestamp('last_submitted_at', { withTimezone: true }),
  lastCheckId: uuid('last_check_id').references(() => qualityChecks.id, { onDelete: 'set null' }),
  nextDueAt: timestamp('next_due_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
})

export const qualityChecks = pgTable(
  'quality_checks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    code: text('code').notNull().unique(),
    /** The round this check is part of, e.g. "Pouch|2026-12-24T15:00:00.000Z" (services/rounds.ts); null: a task of its own. */
    roundKey: text('round_key'),
    scheduleId: uuid('schedule_id').references(() => schedules.id, { onDelete: 'set null' }),
    machineId: uuid('machine_id').references(() => machines.id, { onDelete: 'restrict' }),
    activityId: uuid('activity_id').notNull().references(() => activities.id, { onDelete: 'restrict' }),
    workerId: uuid('worker_id').references(() => users.id, { onDelete: 'set null' }),
    shiftId: uuid('shift_id').references(() => shifts.id, { onDelete: 'set null' }),
    scheduledAt: timestamp('scheduled_at', { withTimezone: true }).notNull(),
    windowEndsAt: timestamp('window_ends_at', { withTimezone: true }).notNull(),
    status: checkStatusEnum('status').notNull().default('PENDING'),
    overallResult: text('overall_result').$type<'PASS' | 'FAIL' | null>(),
    itemCode: text('item_code'),
    jobNo: text('job_no'),
    /**
     * MANUAL for a check the worker started from the machine screen, NOTIFICATION for a check
     * the scheduler created. Set when the check is started and kept on submission.
     */
    submissionType: submissionTypeEnum('submission_type'),
    /** The job running on the machine when the check was started or submitted. */
    jobId: uuid('job_id').references(() => jobs.id, { onDelete: 'set null' }),
    /** When the next check of this schedule became due, worked out at submission (for audit). */
    nextDueAt: timestamp('next_due_at', { withTimezone: true }),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    submittedById: uuid('submitted_by_id').references(() => users.id, { onDelete: 'set null' }),
    deviceInfo: text('device_info'),
    /** When the "check is due" notification was sent, so it is sent only once. */
    notifiedAt: timestamp('notified_at', { withTimezone: true }),
    /** SCHEDULED (shift schedule) or a job check: JOB_START, JOB_INTERVAL, JOB_END. */
    kind: checkKindEnum('kind').notNull().default('SCHEDULED'),
    /** Job checks: exactly the parameters this check asks for. Null: every parameter of the check type. */
    parameterIds: uuid('parameter_ids').array(),
    /**
     * The department this check belongs to, written when the check is created: the job's
     * department, or the check type's when there is no job. Department filters use this, never the
     * machine, because a machine is used by several departments. It is never recalculated.
     */
    departmentId: uuid('department_id').references(() => departments.id, { onDelete: 'set null' }),
    /** IPQC or QC: the check type's (or schedule's) module, written on every insert. */
    module: qualityModuleEnum('module').notNull(),
    /** EXCUSED checks: the approved machine breakdown that excused this check (its reason and approver). */
    breakdownId: uuid('breakdown_id').references((): AnyPgColumn => machineBreakdowns.id, { onDelete: 'set null' }),
    /** EXCUSED checks: the approved leave, Late Entry, Early Exit or Time Off request that excused this check. */
    leaveRequestId: uuid('leave_request_id').references((): AnyPgColumn => leaveRequests.id, { onDelete: 'set null' }),
    /**
     * A submitted check the Super Admin marked as missed (services/markMissed.ts): the status it had
     * (COMPLETED or EXCEPTION; the undo puts it back), why, who and when. All null otherwise.
     */
    missedFromStatus: checkStatusEnum('missed_from_status'),
    missedReason: text('missed_reason'),
    missedByName: text('missed_by_name'),
    missedMarkedAt: timestamp('missed_marked_at', { withTimezone: true, precision: 3 }),
    /** When the worker closed the popup about it (null: still to be shown). */
    missedSeenAt: timestamp('missed_seen_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [
    unique('quality_checks_schedule_slot').on(t.scheduleId, t.scheduledAt),
    index('quality_checks_scheduled_at_idx').on(t.scheduledAt),
    /**
     * One open check per schedule: the rolling "next check" (services/checkGenerator.ts).
     * Concurrent ticks and processes insert with onConflictDoNothing against this index.
     */
    uniqueIndex('quality_checks_one_open_per_schedule')
      .on(t.scheduleId)
      .where(sql`${t.status} in ('PENDING', 'DUE')`),
    /**
     * One open job check per job, check type, kind and due time: each parameter runs on its own
     * frequency, so several interval checks can be open at once (services/jobMonitoring.ts).
     */
    uniqueIndex('quality_checks_one_open_job_check')
      .on(t.jobId, t.activityId, t.kind, t.scheduledAt)
      .where(sql`${t.kind} <> 'SCHEDULED' and ${t.status} in ('PENDING', 'DUE', 'IN_PROGRESS')`),
    index('quality_checks_job_idx').on(t.jobId),
    // The worker app, performance and history read checks by worker, submitter and department.
    index('quality_checks_worker_status_idx').on(t.workerId, t.status),
    index('quality_checks_submitted_by_idx').on(t.submittedById, t.submittedAt),
    index('quality_checks_department_scheduled_idx').on(t.departmentId, t.scheduledAt),
    // Moving open checks to Due or Missed (every minute and before reads) scans only the open ones.
    index('quality_checks_open_window_idx')
      .on(t.windowEndsAt)
      .where(sql`${t.status} in ('PENDING', 'DUE', 'IN_PROGRESS')`)
  ]
)

export const qualityCheckValues = pgTable(
  'quality_check_values',
  {
  id: uuid('id').primaryKey().defaultRandom(),
  checkId: uuid('check_id').notNull().references(() => qualityChecks.id, { onDelete: 'cascade' }),
  parameterId: uuid('parameter_id').references(() => parameters.id, { onDelete: 'set null' }),
  // Snapshot of the configuration at submission time, so history survives config changes.
  parameterName: text('parameter_name').notNull(),
  parameterType: parameterTypeEnum('parameter_type').notNull(),
  unit: text('unit'),
  rule: text('rule'),
  value: text('value'),
  result: valueResultEnum('result').notNull().default('NA'),
  /** The worker marked this parameter Not Applicable; it is never counted as a failed reading. */
  notApplicable: boolean('not_applicable').notNull().default(false),
  /** Reason label snapshot (monitoring_reasons) and the worker's remark. */
  naReason: text('na_reason'),
  naRemark: text('na_remark'),
  /** Applicability rule snapshot at submission time. */
  appliesWhen: appliesWhenEnum('applies_when'),
  sortOrder: integer('sort_order').notNull().default(0)
  },
  (t) => [index('quality_check_values_check_idx').on(t.checkId)]
)

export type BreakdownStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED'
/**
 * BREAKDOWN: a QC worker's machine, until the end of their shift.
 * MAINTENANCE: an IPQC worker's machine, for the time the manager sets (3 hours at most). The worker
 * gets no IPQC task in that time, whatever its machine field says: IPQC tasks have no machine until
 * they are submitted.
 */
export type BreakdownKind = 'BREAKDOWN' | 'MAINTENANCE'

/**
 * Machine breakdowns reported by a worker during their shift (services/breakdowns.ts). From the
 * report until the end of that shift, "check due" alerts for that machine stop. A manager of the
 * worker's department (or an Admin) approves or rejects it: approved, the worker's unsubmitted
 * checks on that machine in [startedAt, endsAt) become EXCUSED and leave the score; rejected,
 * they count as usual. The decision and its reason stay here for audit.
 */
export const machineBreakdowns = pgTable(
  'machine_breakdowns',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** e.g. BD-20261104-4821, shown to the worker and the manager. */
    code: text('code').notNull().unique(),
    kind: text('kind').$type<BreakdownKind>().notNull().default('BREAKDOWN'),
    workerId: uuid('worker_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    machineId: uuid('machine_id').notNull().references(() => machines.id, { onDelete: 'restrict' }),
    reason: text('reason').notNull(),
    /** Older reports only: the app no longer asks for a remark. */
    remark: text('remark'),
    /** The photo the worker took of the breakdown (required on new reports), storage-relative. */
    photoPath: text('photo_path'),
    photoMimeType: text('photo_mime_type'),
    photoSizeBytes: integer('photo_size_bytes'),
    photoCapturedAt: timestamp('photo_captured_at', { withTimezone: true }),
    /** When the worker reported it: the start of the period. */
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    /**
     * The end of the period. Breakdown: the end of the worker's shift at the time of the report.
     * Maintenance: waiting, the latest it can be (3 hours, or the shift end); approved, the end the
     * manager set; earlier when the worker said the machine runs again.
     */
    endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
    /** Maintenance: the time the manager approved, in minutes. */
    approvedMinutes: integer('approved_minutes'),
    /** Maintenance: when it ended early (the machine runs again, or the worker moved to another machine). */
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    shiftName: text('shift_name'),
    status: text('status').$type<BreakdownStatus>().notNull().default('PENDING'),
    decidedById: uuid('decided_by_id').references(() => users.id, { onDelete: 'set null' }),
    decidedByName: text('decided_by_name'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decisionComment: text('decision_comment'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [
    index('machine_breakdowns_status_idx').on(t.status, t.startedAt),
    index('machine_breakdowns_worker_machine_idx').on(t.workerId, t.machineId, t.endsAt)
  ]
)

export const checkExceptions = pgTable('exceptions', {
  id: uuid('id').primaryKey().defaultRandom(),
  checkId: uuid('check_id').notNull().unique().references(() => qualityChecks.id, { onDelete: 'cascade' }),
  workerId: uuid('worker_id').references(() => users.id, { onDelete: 'set null' }),
  machineId: uuid('machine_id').references(() => machines.id, { onDelete: 'restrict' }),
  reason: text('reason').notNull(),
  remark: text('remark'),
  /**
   * The reading the reason asked for (exception_reasons.reading_label), with its label and unit as
   * they were when the exception was sent, so a later change of the reason does not change history.
   */
  readingLabel: text('reading_label'),
  readingValue: doublePrecision('reading_value'),
  readingUnit: text('reading_unit'),
  /** Pass or Fail, when the reason asked for it (exception_reasons.requires_result); it never changes the score. */
  result: text('result').$type<'PASS' | 'FAIL'>(),
  status: exceptionStatusEnum('status').notNull().default('RESOLVED'),
  reviewedById: uuid('reviewed_by_id').references(() => users.id, { onDelete: 'set null' }),
  resolutionNotes: text('resolution_notes'),
  ...timestamps
})

export const media = pgTable('media', {
  id: uuid('id').primaryKey().defaultRandom(),
  kind: mediaKindEnum('kind').notNull(),
  checkId: uuid('check_id').references(() => qualityChecks.id, { onDelete: 'cascade' }),
  exceptionId: uuid('exception_id').references(() => checkExceptions.id, { onDelete: 'cascade' }),
  /** The parameter this evidence belongs to. Null means overall (or legacy) check evidence. */
  parameterId: uuid('parameter_id').references(() => parameters.id, { onDelete: 'set null' }),
  /** Storage-relative path, e.g. quality-checks/2026-09-15/<uuid>.jpg */
  path: text('path').notNull(),
  mimeType: text('mime_type').notNull(),
  sizeBytes: integer('size_bytes').notNull(),
  /** SHA-256 of the stored file. */
  sha256: text('sha256').notNull(),
  durationSeconds: doublePrecision('duration_seconds'),
  capturedAt: timestamp('captured_at', { withTimezone: true }),
  uploadedById: uuid('uploaded_by_id').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  processing: mediaProcessingEnum('processing'),
  /** Size and SHA-256 of the file as the phone sent it (a reused capture is refused by this hash). */
  originalSizeBytes: integer('original_size_bytes'),
  originalSha256: text('original_sha256'),
  /** Pixel size of the stored file, upright. */
  width: integer('width'),
  height: integer('height'),
  /**
   * SHA-256 of a photo's decoded pixels (services/uploads.ts). The same picture sent again with other
   * bytes (metadata changed, bytes appended) has the same pixels, so it is refused like an exact copy.
   */
  contentSha256: text('content_sha256'),
  /** Video compression queue (services/mediaOptimizer.ts): attempts so far, when to try again, last error. */
  processingAttempts: integer('processing_attempts').notNull().default(0),
  processingRetryAt: timestamp('processing_retry_at', { withTimezone: true }),
  processingError: text('processing_error'),
  /**
   * The media service process compressing it now (null when nobody is). A restarted media service
   * takes back the videos a crashed one left half done, instead of waiting out their 30-minute lease.
   */
  processingWorker: text('processing_worker'),
  /** When compression finished (for the queue's waiting-time figures). */
  processedAt: timestamp('processed_at', { withTimezone: true })
}, (t) => [
  index('media_sha256_idx').on(t.sha256),
  index('media_content_sha256_idx').on(t.contentSha256),
  index('media_check_idx').on(t.checkId),
  index('media_exception_idx').on(t.exceptionId),
  index('media_original_sha256_idx').on(t.originalSha256),
  index('media_processing_pending_idx').on(t.createdAt).where(sql`${t.processing} = 'PENDING'`)
])

/**
 * Resumable uploads (upload service, src/microservices/upload). The phone opens a session for one
 * photo or video, sends it in chunks and, after a dropped connection, asks how much arrived and goes
 * on from there. The bytes are in uploads/.tmp/part-<id> until complete; then the file becomes a
 * staged upload (services/uploads.ts) with the same id, used by the check submission. Owned by the
 * upload service: nothing else writes this table.
 */
export const uploadSessions = pgTable('upload_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  kind: mediaKindEnum('kind').notNull(),
  totalBytes: integer('total_bytes').notNull(),
  mimeType: text('mime_type'),
  /** OPEN while bytes arrive, COMPLETE when every byte is there. */
  status: text('status').$type<'OPEN' | 'COMPLETE'>().notNull().default('OPEN'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  /** The last chunk (an unfinished session idle for config.services.sessionKeepMs is removed). */
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true })
}, (t) => [index('upload_sessions_user_idx').on(t.userId, t.status), index('upload_sessions_updated_idx').on(t.updatedAt)])

/**
 * Devices that receive "check is due" notifications, one row per device a worker signs in on.
 * kind 'expo': the Android/iOS app, `token` is the Expo push token.
 * kind 'web': the browser/PWA, `token` is the Web Push endpoint URL and `subscription`
 * holds the full PushSubscription (endpoint + keys) needed to encrypt the message.
 */
/**
 * Network log (Network Log page): what a worker's phone recorded about reaching this server. While
 * the app is open it asks the server every few seconds; each unbroken stretch of answers (ONLINE) or
 * of failures (OFFLINE) is one row, kept on the phone and sent here once the server is reachable.
 * `id` is made on the phone, so sending a stretch again (it grew) updates the same row. Time the app
 * was closed is no row at all.
 */
export const networkSpans = pgTable(
  'network_spans',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    state: text('state').$type<'ONLINE' | 'OFFLINE'>().notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }).notNull(),
    /** OFFLINE: failed attempts in the stretch, and the last error the phone saw. */
    failures: integer('failures').notNull().default(0),
    lastError: text('last_error'),
    /** e.g. "android", "ios-web", "web". */
    platform: text('platform'),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [index('network_spans_user_time_idx').on(t.userId, t.startedAt)]
)

/**
 * The production Google Sheet's rows, copied every hour (services/rollCheck.ts). One row per run of a
 * PO on a machine; a PO has several. The rows of the last 90 days are replaced each time.
 */
export const rollChangeRows = pgTable(
  'roll_change_rows',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** The sheet's Actual Date: the day the shift started. */
    date: date('date', { mode: 'string' }).notNull(),
    machine: text('machine').notNull(),
    operator: text('operator').notNull(),
    po: text('po').notNull(),
    itemCode: text('item_code').notNull(),
    runMetres: doublePrecision('run_metres').notNull(),
    /** The sheet's Roll Change column (V), as it is. */
    rollChanges: integer('roll_changes').notNull()
  },
  (t) => [index('roll_change_rows_date_idx').on(t.date), index('roll_change_rows_po_idx').on(t.po)]
)

export const pushTokens = pgTable('push_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  token: text('token').notNull().unique(),
  kind: text('kind').$type<'expo' | 'web'>().notNull().default('expo'),
  subscription: jsonb('subscription').$type<{ endpoint: string; keys: { p256dh: string; auth: string } }>(),
  platform: text('platform'),
  /**
   * kind 'expo' on Android (app 1.2.0+): the phone's own Firebase (FCM) token. Due-check alerts then go
   * straight to Firebase as data messages, so the app's voice service can speak them with the app
   * closed (services/fcm.ts); without it, or if Firebase fails, they go through Expo as before.
   */
  fcmToken: text('fcm_token').unique(),
  /**
   * Set when the worker signed out on this phone (or their shift ended). The phone stays registered
   * so the shift-start login reminder can still reach it, but due-check and other alerts only go to
   * phones that are signed in (null). Signing in again clears it.
   */
  signedOutAt: timestamp('signed_out_at', { withTimezone: true }),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  /**
   * The last time this device reached this server. The server is only reachable on the company
   * network, so this is when the device was last known to be on company Wi-Fi (services/wifiRule.ts):
   * the app reports while open, and the native voice service answers presence probes when it is closed.
   */
  onNetworkAt: timestamp('on_network_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
})

/**
 * Voice alert steps reported by phones (push received, voice found, speaking started, spoken or
 * why not, with the phone state: app in front, screen on/off, locked), to check voice alerts from
 * the server. Only a log: nothing reads it to decide anything. Kept for 14 days.
 */
export const voiceEvents = pgTable(
  'voice_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    platform: text('platform'),
    /** When it happened on the phone. */
    at: timestamp('at', { withTimezone: true }).notNull(),
    step: text('step').notNull(),
    detail: text('detail'),
    /** The phone state then, e.g. "background · screen off · locked". */
    state: text('state'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [index('voice_events_user_at_idx').on(t.userId, t.at)]
)

/**
 * Old per-user grants, no longer read: the Admin delete permissions (keys `delete:*`) moved into the
 * permission matrix (role_permissions, user_permissions; migration 0040), and the Managers' module
 * rows were replaced by the Manager role's shared set before that. Kept as history.
 */
export const managerPermissions = pgTable(
  'manager_permissions',
  {
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    module: text('module').notNull(),
    canView: boolean('can_view').notNull().default(false),
    canManage: boolean('can_manage').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [primaryKey({ columns: [t.userId, t.module] })]
)

/**
 * What a role may do in each module, set by the Super Admin (lib/permissions.ts): the ADMIN, MANAGER
 * and HOD roles have rows for admin-panel modules, the WORKER role for its app features (app_*);
 * a missing row means no access. The Super Admin is not listed (always
 * everything) and Workers use the worker app only. `can_manage` is kept equal to "any of create,
 * edit, delete" for older readers.
 */
export const rolePermissions = pgTable(
  'role_permissions',
  {
    role: roleEnum('role').notNull(),
    module: text('module').notNull(),
    canView: boolean('can_view').notNull().default(false),
    canManage: boolean('can_manage').notNull().default(false),
    canCreate: boolean('can_create').notNull().default(false),
    canEdit: boolean('can_edit').notNull().default(false),
    canDelete: boolean('can_delete').notNull().default(false),
    canApprove: boolean('can_approve').notNull().default(false),
    canExport: boolean('can_export').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [primaryKey({ columns: [t.role, t.module] })]
)

/**
 * One Admin's, Manager's or HOD's own permissions for a module, set by the Super Admin: the row replaces
 * the role's for that module (lib/permissions.ts). Removed when the user's role changes.
 */
export const userPermissions = pgTable(
  'user_permissions',
  {
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    module: text('module').notNull(),
    canView: boolean('can_view').notNull().default(false),
    canCreate: boolean('can_create').notNull().default(false),
    canEdit: boolean('can_edit').notNull().default(false),
    canDelete: boolean('can_delete').notNull().default(false),
    canApprove: boolean('can_approve').notNull().default(false),
    canExport: boolean('can_export').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [primaryKey({ columns: [t.userId, t.module] })]
)

/**
 * Each worker's daily break (Shifts page → Break times; services/workerBreaks.ts), plant time,
 * every day. An end before the start runs past midnight. No due check, notification or Missed
 * deadline of that worker falls inside it: those checks move to the end of the break.
 */
/**
 * Leave types (Leave Settings, services/leave.ts): the yearly quota (null: no limit, e.g. unpaid
 * leave), paid or unpaid, and the rules a request of this type must meet.
 */
export const leaveTypes = pgTable('leave_types', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(),
  code: text('code').notNull().unique(),
  /** Days per leave year; null means no limit (nothing is deducted). */
  annualQuota: doublePrecision('annual_quota'),
  isPaid: boolean('is_paid').notNull().default(true),
  allowHalfDay: boolean('allow_half_day').notNull().default(true),
  requiresAttachment: boolean('requires_attachment').notNull().default(false),
  /** Longest single request in leave days; null: no limit. */
  maxConsecutiveDays: doublePrecision('max_consecutive_days'),
  /** Days before the start date the request must be made (0: same day). */
  advanceNoticeDays: integer('advance_notice_days').notNull().default(0),
  /** Unused days carried into the next leave year, at most this many (0: none). */
  carryForwardMax: doublePrecision('carry_forward_max').notNull().default(0),
  /** Custom: the employee types the leave's own name (e.g. "Marriage leave") when applying. */
  isCustom: boolean('is_custom').notNull().default(false),
  /**
   * LEAVE: days off. LATE_ENTRY / EARLY_EXIT: today only, with the arrival or leaving time; once
   * approved, that day's unfinished tasks before the arrival (after the leaving time) are excused.
   */
  kind: text('kind').$type<LeaveKind>().notNull().default('LEAVE'),
  isActive: boolean('is_active').notNull().default(true),
  sortOrder: integer('sort_order').notNull().default(0),
  ...timestamps
})

/** ON_DUTY: working on a day off (e.g. the weekly off) for a work requirement; approved, the day's tasks are assigned. */
/**
 * TIME_OFF: away for part of today's shift (from - to), then back; approved, the unfinished tasks in it
 * are excused. MACHINE_CHANGE: an IPQC worker moves to another machine for the rest of the shift
 * (services/machineLock.ts).
 */
export type LeaveKind = 'LEAVE' | 'LATE_ENTRY' | 'EARLY_EXIT' | 'ON_DUTY' | 'TIME_OFF' | 'MACHINE_CHANGE'

/** A request's state: waiting, decided, or withdrawn. */
export type RequestStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED'

/**
 * A worker's leave request (worker app → Leave; decided on Leave Approval). `dayPart` is FULL for
 * whole days, or FIRST_HALF / SECOND_HALF of the worker's shift for a single half day. `days` is
 * the leave counted (weekly offs and holidays left out by the Leave Settings).
 */
export const leaveRequests = pgTable(
  'leave_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workerId: uuid('worker_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    leaveTypeId: uuid('leave_type_id').notNull().references(() => leaveTypes.id, { onDelete: 'restrict' }),
    dayPart: text('day_part').$type<'FULL' | 'FIRST_HALF' | 'SECOND_HALF'>().notNull().default('FULL'),
    startDate: date('start_date').notNull(),
    endDate: date('end_date').notNull(),
    days: doublePrecision('days').notNull(),
    reason: text('reason').notNull(),
    /** The leave's own name the employee entered, for a custom leave type. */
    customType: text('custom_type'),
    /** Late Entry / Early Exit: the arrival or leaving time the employee entered (HH:MM, plant time). */
    requestedTime: text('requested_time'),
    /** Time Off: when the worker is back (HH:MM); requestedTime is when they leave. */
    requestedTimeTo: text('requested_time_to'),
    /** Machine Change: the machine the worker is on and the one they ask for. */
    machineFromId: uuid('machine_from_id').references(() => machines.id, { onDelete: 'set null' }),
    machineToId: uuid('machine_to_id').references(() => machines.id, { onDelete: 'set null' }),
    /**
     * Late Entry / Early Exit: the stretch of the worker's shift it covers, worked out when it is
     * sent (shift start to arrival; leaving time to shift end). Approved: unfinished tasks in it are
     * excused and no new ones are made in it.
     */
    affectsFrom: timestamp('affects_from', { withTimezone: true }),
    affectsTo: timestamp('affects_to', { withTimezone: true }),
    /** When approval excused the tasks (once), and how many. */
    tasksRemovedAt: timestamp('tasks_removed_at', { withTimezone: true }),
    tasksRemoved: integer('tasks_removed'),
    attachmentPath: text('attachment_path'),
    attachmentName: text('attachment_name'),
    attachmentType: text('attachment_type'),
    /** The approver the employee chose (by default their department's manager); notified first. */
    approverId: uuid('approver_id').references(() => users.id, { onDelete: 'set null' }),
    /** People kept informed (notified when it is sent and decided). */
    participantIds: uuid('participant_ids').array().notNull().default(sql`'{}'::uuid[]`),
    status: text('status').$type<RequestStatus>().notNull().default('PENDING'),
    decidedById: uuid('decided_by_id').references(() => users.id, { onDelete: 'set null' }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decisionComment: text('decision_comment'),
    cancelledById: uuid('cancelled_by_id').references(() => users.id, { onDelete: 'set null' }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    ...timestamps
  },
  (t) => [index('leave_requests_worker_idx').on(t.workerId, t.status), index('leave_requests_dates_idx').on(t.startDate, t.endDate)]
)

/**
 * A worker's request to work another shift on a range of dates (worker app → Leave). Once approved,
 * on those dates the worker's checks, sign-in and reminders follow the requested shift; afterwards
 * their own shift again (services/leave.ts workerDayPlans).
 */
export const shiftChangeRequests = pgTable(
  'shift_change_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workerId: uuid('worker_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    currentShiftId: uuid('current_shift_id').references(() => shifts.id, { onDelete: 'set null' }),
    requestedShiftId: uuid('requested_shift_id').notNull().references(() => shifts.id, { onDelete: 'restrict' }),
    startDate: date('start_date').notNull(),
    endDate: date('end_date').notNull(),
    reason: text('reason').notNull(),
    attachmentPath: text('attachment_path'),
    attachmentName: text('attachment_name'),
    attachmentType: text('attachment_type'),
    status: text('status').$type<RequestStatus>().notNull().default('PENDING'),
    decidedById: uuid('decided_by_id').references(() => users.id, { onDelete: 'set null' }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decisionComment: text('decision_comment'),
    cancelledById: uuid('cancelled_by_id').references(() => users.id, { onDelete: 'set null' }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    ...timestamps
  },
  (t) => [index('shift_change_requests_worker_idx').on(t.workerId, t.status)]
)

/**
 * Each worker's own break, from before breaks belonged to shifts (migration 0048 gave every shift
 * its workers' break). No longer read or written; kept so no recorded data is lost.
 */
export const workerBreaks = pgTable('worker_breaks', {
  workerId: uuid('worker_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  startTime: text('start_time').notNull(),
  endTime: text('end_time').notNull(),
  ...timestamps
})

/**
 * One row per worker and shift occurrence (services/workerShifts.ts): when the shift runs, whether
 * and when the worker signed in for it, the shift-start login reminders sent, and how the session
 * ended (signed out, or logged out automatically when the shift ended). Created at sign-in or at the
 * first reminder, whichever comes first. A record of activity only: no password or token is kept.
 */
export const workerShiftLogins = pgTable(
  'worker_shift_logins',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workerId: uuid('worker_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    shiftId: uuid('shift_id').references(() => shifts.id, { onDelete: 'set null' }),
    /** The shift occurrence, as instants (an overnight shift ends the next day). */
    shiftStart: timestamp('shift_start', { withTimezone: true }).notNull(),
    shiftEnd: timestamp('shift_end', { withTimezone: true }).notNull(),
    /** First and latest sign-in for this occurrence; null while the worker has not signed in. */
    loginAt: timestamp('login_at', { withTimezone: true }),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    logoutAt: timestamp('logout_at', { withTimezone: true }),
    /** MANUAL (signed out) or SHIFT_ENDED (logged out automatically at the end of the shift). */
    logoutReason: text('logout_reason').$type<'MANUAL' | 'SHIFT_ENDED'>(),
    remindersSent: integer('reminders_sent').notNull().default(0),
    firstReminderAt: timestamp('first_reminder_at', { withTimezone: true }),
    lastReminderAt: timestamp('last_reminder_at', { withTimezone: true }),
    /** IPQC: the printing machine picked at sign-in (services/machineLock.ts); null: none picked. */
    machineId: uuid('machine_id').references((): AnyPgColumn => machines.id, { onDelete: 'set null' }),
    /** When another machine was picked at a later sign-in of the same shift; null: picked once. */
    machineSince: timestamp('machine_since', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [
    uniqueIndex('worker_shift_logins_worker_start_idx').on(t.workerId, t.shiftStart),
    index('worker_shift_logins_open_idx').on(t.shiftEnd).where(sql`${t.logoutAt} is null`)
  ]
)

/**
 * Refresh tokens ended by signing out (routes/auth.ts). A row is kept until the token would have
 * expired anyway, then removed by the scheduler.
 */
export const revokedTokens = pgTable('revoked_tokens', {
  jti: text('jti').primaryKey(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
})

/**
 * Keys for the company's other apps to read data from this one (lib/apiKeys.ts). Only the SHA-256 of
 * a key is kept; the key itself is shown once, when it is made. A key may only read (GET) the
 * modules ticked on it, plant-wide, and download files when canExport is on. Managed by the Super
 * Admin on the API Keys page (routes/apiKeys.ts).
 */
export const apiKeys = pgTable('api_keys', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  /** The first characters of the key, to tell keys apart (e.g. "qm_Ab12Cd"). */
  keyPrefix: text('key_prefix').notNull(),
  keyHash: text('key_hash').notNull().unique(),
  modules: text('modules').array().notNull().default(sql`ARRAY[]::text[]`),
  canExport: boolean('can_export').notNull().default(false),
  isActive: boolean('is_active').notNull().default(true),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  lastUsedIp: text('last_used_ip'),
  createdById: uuid('created_by_id').references(() => users.id, { onDelete: 'set null' }),
  ...timestamps
})

export const auditLogs = pgTable('audit_logs', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
  userName: text('user_name'),
  role: text('role'),
  action: text('action').notNull(),
  entity: text('entity').notNull(),
  entityId: text('entity_id'),
  oldValue: jsonb('old_value'),
  newValue: jsonb('new_value'),
  ipAddress: text('ip_address'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => [index('audit_logs_created_at_idx').on(t.createdAt)])

/**
 * Plant Calendar entry type. CLOSED, HOLIDAY and SHUTDOWN close the plant; WORKING marks an
 * adjustment working day, shown in the calendar while the plant runs normally.
 */
export const closureTypeEnum = pgEnum('closure_type', ['CLOSED', 'HOLIDAY', 'SHUTDOWN', 'WORKING'])

/**
 * Days the plant is closed (Plant Calendar). One row per local date. On these dates no checks are
 * scheduled, no due alerts are sent and nothing is marked Missed (services/plantCalendar.ts).
 */
export const calendarYearStatusEnum = pgEnum('calendar_year_status', ['DRAFT', 'APPROVED'])

/**
 * A company holiday calendar for one year (2027 onwards). Its dates are reviewed as
 * calendar_year_items and only affect scheduling once approved, when they are published to
 * plant_closures. Dates before 2027 keep the original Plant Calendar data and are not modelled here.
 */
export const calendarYears = pgTable('calendar_years', {
  id: uuid('id').primaryKey().defaultRandom(),
  year: integer('year').notNull().unique(),
  status: calendarYearStatusEnum('status').notNull().default('DRAFT'),
  /** Approved year whose items were edited since: the published dates stay live until approved again. */
  pendingChanges: boolean('pending_changes').notNull().default(false),
  sourceFileName: text('source_file_name'),
  /** Relative to the calendar documents folder; served only to signed-in admins. */
  sourcePath: text('source_path'),
  sourceMimeType: text('source_mime_type'),
  /** EXCEL, PDF_TEXT, OCR or MANUAL. */
  extractionMethod: text('extraction_method'),
  extractionNote: text('extraction_note'),
  approvedById: uuid('approved_by_id').references(() => users.id, { onDelete: 'set null' }),
  approvedAt: timestamp('approved_at', { withTimezone: true }),
  createdById: uuid('created_by_id').references(() => users.id, { onDelete: 'set null' }),
  ...timestamps
})

/** A date in a calendar year under review: as extracted from the company document, then edited by the admin. */
export const calendarYearItems = pgTable(
  'calendar_year_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    calendarYearId: uuid('calendar_year_id')
      .notNull()
      .references(() => calendarYears.id, { onDelete: 'cascade' }),
    type: closureTypeEnum('type').notNull(),
    /** Null when the date could not be read; the item then blocks approval. */
    date: date('date', { mode: 'string' }),
    /** Holiday name, or a note for an adjustment day. */
    name: text('name'),
    /** Adjustment Working Day: the holiday date it makes up for. */
    forHolidayDate: date('for_holiday_date', { mode: 'string' }),
    /** Weekday as printed on the document, for cross-checking the date. */
    printedWeekday: text('printed_weekday'),
    /** The original text read from the document, e.g. "૨૯/૦૧/૨૦૨૬". */
    sourceText: text('source_text'),
    sourceRow: integer('source_row'),
    /** Values the extraction could not read with confidence. They never count as approved until confirmed. */
    uncertainFields: jsonb('uncertain_fields').$type<string[]>().notNull().default([]),
    /** The admin has checked this item against the document. */
    confirmed: boolean('confirmed').notNull().default(false),
    position: integer('position').notNull().default(0),
    ...timestamps
  },
  (t) => [index('calendar_year_items_year_idx').on(t.calendarYearId)]
)

/**
 * Recurring weekly closures from 2027 onwards, e.g. every Thursday. A rule applies between its
 * effective dates (inclusive), so changing or ending a rule never rewrites earlier dates.
 */
export const plantWeeklyRules = pgTable('plant_weekly_rules', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** 0 = Sunday … 6 = Saturday. */
  weekday: integer('weekday').notNull(),
  effectiveFrom: date('effective_from', { mode: 'string' }).notNull(),
  effectiveTo: date('effective_to', { mode: 'string' }),
  note: text('note'),
  createdById: uuid('created_by_id').references(() => users.id, { onDelete: 'set null' }),
  updatedById: uuid('updated_by_id').references(() => users.id, { onDelete: 'set null' }),
  ...timestamps
})

export const plantClosures = pgTable('plant_closures', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** Local date, YYYY-MM-DD. */
  date: date('date', { mode: 'string' }).notNull().unique(),
  type: closureTypeEnum('type').notNull().default('CLOSED'),
  reason: text('reason'),
  /** Set for dates published from an approved calendar year (2027 onwards). */
  calendarYearId: uuid('calendar_year_id').references(() => calendarYears.id, { onDelete: 'set null' }),
  createdById: uuid('created_by_id').references(() => users.id, { onDelete: 'set null' }),
  updatedById: uuid('updated_by_id').references(() => users.id, { onDelete: 'set null' }),
  ...timestamps
})

/**
 * Day offs set in the Plant Calendar (services/dayOffs.ts), on top of the plant-wide calendar:
 *  - DEPARTMENT_WEEKLY: the department's own weekly day off. It replaces the plant's weekly closure
 *    for that department's workers (they work the plant's weekly off and are off on this weekday).
 *  - WORKER_WEEKLY: one worker off every week on this weekday.
 *  - WORKER_DATE: one worker off on one date.
 * A day off works like a full day of approved leave: no tasks, alerts or sign-in reminders, never Missed.
 */
export const dayOffKindEnum = pgEnum('day_off_kind', ['DEPARTMENT_WEEKLY', 'WORKER_WEEKLY', 'WORKER_DATE'])

export const dayOffs = pgTable(
  'day_offs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: dayOffKindEnum('kind').notNull(),
    departmentId: uuid('department_id').references(() => departments.id, { onDelete: 'cascade' }),
    workerId: uuid('worker_id').references(() => users.id, { onDelete: 'cascade' }),
    /** 0 = Sunday … 6 = Saturday (weekly kinds). */
    weekday: integer('weekday'),
    /** Local date, YYYY-MM-DD (WORKER_DATE). */
    date: date('date', { mode: 'string' }),
    note: text('note'),
    createdById: uuid('created_by_id').references(() => users.id, { onDelete: 'set null' }),
    ...timestamps
  },
  (t) => [index('day_offs_department_idx').on(t.departmentId), index('day_offs_worker_idx').on(t.workerId)]
)

export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
})

/**
 * Machine day plans: for a date, exactly which machines run. A date with a plan overrides the
 * plant calendar for machines (listed ones run even on a closed day, unlisted ones do not run);
 * a date without a plan follows the plant calendar (services/machineDays.ts).
 */
export const machineDayPlans = pgTable('machine_day_plans', {
  /** Local date, YYYY-MM-DD. */
  date: date('date', { mode: 'string' }).primaryKey(),
  note: text('note'),
  updatedById: uuid('updated_by_id').references(() => users.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
})

export const machineDayPlanMachines = pgTable(
  'machine_day_plan_machines',
  {
    date: date('date', { mode: 'string' })
      .notNull()
      .references(() => machineDayPlans.date, { onDelete: 'cascade' }),
    machineId: uuid('machine_id').notNull().references(() => machines.id, { onDelete: 'cascade' })
  },
  (t) => [primaryKey({ columns: [t.date, t.machineId] })]
)

/**
 * How a worker's performance score is calculated (services/performance.ts). One active row; the
 * Super Admin or an Admin changes the penalty in the admin panel, no new build needed.
 * Score = (assigned checks - completed checks) x penaltyPerMissed.
 */
export const scoreSettings = pgTable(
  'score_settings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Points per missed check, normally negative (default -1). */
    penaltyPerMissed: integer('penalty_per_missed').notNull().default(-1),
    isActive: boolean('is_active').notNull().default(true),
    updatedById: uuid('updated_by_id').references(() => users.id, { onDelete: 'set null' }),
    ...timestamps
  },
  // Only one active setting at a time.
  (t) => [uniqueIndex('score_settings_one_active').on(t.isActive).where(sql`${t.isActive}`)]
)

/** Every change of the scoring rule: what it was, what it became, who changed it and when. */
export const scoreSettingHistory = pgTable('score_setting_history', {
  id: uuid('id').primaryKey().defaultRandom(),
  previousPenalty: integer('previous_penalty'),
  newPenalty: integer('new_penalty').notNull(),
  changedById: uuid('changed_by_id').references(() => users.id, { onDelete: 'set null' }),
  changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow()
})

/**
 * Dedicated notification phone/user assignments per quality module (IPQC / QC).
 * When an IPQC check becomes due, notifications route to the IPQC assigned user's phone.
 * When a QC check becomes due, notifications route to the QC assigned user's phone.
 */
export const moduleNotificationAssignments = pgTable('module_notification_assignments', {
  module: text('module').primaryKey(), // 'IPQC' | 'QC'
  userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  updatedById: uuid('updated_by_id').references(() => users.id, { onDelete: 'set null' })
})

export const reportEmailSettings = pgTable('report_email_settings', {
  id: uuid('id').primaryKey().defaultRandom(),
  isEnabled: boolean('is_enabled').notNull().default(false),
  frequencyHours: integer('frequency_hours').notNull().default(1),
  frequencyMinutes: integer('frequency_minutes').default(60),
  frequencyMode: text('frequency_mode').default('INTERVAL'), // 'INTERVAL' | 'DAILY_AT' | 'DAILY_REPORT'
  scheduledTime: text('scheduled_time'), // e.g. "18:00"
  percentage: integer('percentage').notNull().default(20),
  /**
   * Send time of the daily previous-day task report (services/dailyTaskReport.ts), used when the
   * Email frequency is "Daily previous-day task report" (frequency_mode DAILY_REPORT).
   */
  dailyReportTime: text('daily_report_time').notNull().default('08:30'),
  /** Plant date (YYYY-MM-DD) the daily report was last sent on, so it goes out once a day. */
  dailyReportLastDate: text('daily_report_last_date'),
  recipients: text('recipients').array().notNull().default(sql`ARRAY[]::text[]`),
  lastRunAt: timestamp('last_run_at', { withTimezone: true }),
  nextRunAt: timestamp('next_run_at', { withTimezone: true }),
  smtpHost: text('smtp_host'),
  smtpPort: integer('smtp_port').default(587),
  smtpSecure: boolean('smtp_secure').default(false),
  smtpUser: text('smtp_user'),
  smtpPass: text('smtp_pass'),
  smtpFrom: text('smtp_from'),
  /**
   * Where a failure alert goes when an automated report email cannot be sent (services/reportDelivery.ts).
   * Set by the Super Admin only; empty means no alert email (the Super Admin still gets the popup).
   */
  failureAlertEmail: text('failure_alert_email'),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date())
})

/** One recipient of a report email: whether the mail server accepted it for them (services/reportDelivery.ts). */
export interface RecipientDelivery {
  email: string
  status: 'PENDING' | 'SENT' | 'FAILED' | 'RETRYING'
  /** The mail server's reason when it was not accepted. */
  error?: string | null
  /** When it was accepted or last failed (ISO). */
  at?: string | null
}

export const reportEmailLogs = pgTable(
  'report_email_logs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    trigger: text('trigger').notNull().default('AUTO'),
    /**
     * PENDING (waiting to be sent or being sent), SENT (the mail server accepted it for every
     * recipient), RETRYING (a temporary failure, sent again at next_retry_at) or FAILED. Rows from
     * before delivery tracking said SUCCESS; migration 0041 made them SENT.
     */
    status: text('status').notNull().default('PENDING'),
    recipients: text('recipients').array().notNull(),
    subject: text('subject').notNull(),
    checkIds: uuid('check_ids').array().notNull(),
    checksCount: integer('checks_count').notNull().default(0),
    periodFrom: timestamp('period_from', { withTimezone: true }),
    periodTo: timestamp('period_to', { withTimezone: true }),
    percentage: integer('percentage'),
    pdfSizeBytes: integer('pdf_size_bytes'),
    videoCount: integer('video_count').default(0),
    errorMessage: text('error_message'),
    sentAt: timestamp('sent_at', { withTimezone: true }).notNull().defaultNow(),
    sentById: uuid('sent_by_id').references(() => users.id, { onDelete: 'set null' }),
    sentByName: text('sent_by_name'),
    /** Each recipient's delivery; empty on rows from before delivery tracking. */
    recipientStatus: jsonb('recipient_status').$type<RecipientDelivery[]>().notNull().default([]),
    /** How many times it was handed to the mail server (the first send included). */
    attempts: integer('attempts').notNull().default(0),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
    /** RETRYING: when it is sent again. */
    nextRetryAt: timestamp('next_retry_at', { withTimezone: true }),
    /** TEMPORARY (retried) or PERMANENT (not retried) for the last failure. */
    failureKind: text('failure_kind'),
    /** When it was sent after failing first. */
    recoveredAt: timestamp('recovered_at', { withTimezone: true }),
    /** The mail server's id for the accepted message. */
    messageId: text('message_id')
  },
  (t) => [index('report_email_logs_sent_at_idx').on(t.sentAt), index('report_email_logs_retry_idx').on(t.status, t.nextRetryAt)]
)

/**
 * A failed automated report email, for the Super Admin's popup (services/reportDelivery.ts). One
 * per email (log row), so one incident never alerts twice. Dismissing keeps the row.
 */
export const reportEmailAlerts = pgTable('report_email_alerts', {
  id: uuid('id').primaryKey().defaultRandom(),
  logId: uuid('log_id')
    .notNull()
    .unique()
    .references(() => reportEmailLogs.id, { onDelete: 'cascade' }),
  failedAt: timestamp('failed_at', { withTimezone: true }).notNull().defaultNow(),
  /** The failure that raised the alert (the log row holds the latest one). */
  errorMessage: text('error_message'),
  failedRecipients: text('failed_recipients').array().notNull().default(sql`ARRAY[]::text[]`),
  /** The failure alert email: SENT, FAILED, NOT_CONFIGURED, or SKIPPED (one was sent for the same error shortly before). */
  alertEmailStatus: text('alert_email_status'),
  alertEmailTo: text('alert_email_to'),
  alertEmailError: text('alert_email_error'),
  alertEmailAt: timestamp('alert_email_at', { withTimezone: true }),
  readAt: timestamp('read_at', { withTimezone: true }),
  readById: uuid('read_by_id').references(() => users.id, { onDelete: 'set null' }),
  dismissedAt: timestamp('dismissed_at', { withTimezone: true }),
  dismissedById: uuid('dismissed_by_id').references(() => users.id, { onDelete: 'set null' })
})

