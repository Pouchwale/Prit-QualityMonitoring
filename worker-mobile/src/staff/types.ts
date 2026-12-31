import type { Breakdown, CheckBreakdown } from '../types'

// Shapes returned by the backend API (backend/src/routes).

export type Role = 'WORKER' | 'MANAGER' | 'ADMIN' | 'SUPER_ADMIN'
/** A worker's checks: in-process (IPQC), final (QC) or both. */
export type WorkerQualityRole = 'IPQC' | 'QC' | 'BOTH'

/**
 * Admin-panel modules the Super Admin can give the Manager role (backend/src/lib/permissions.ts).
 * Export (PDF, CSV and print) is view-only.
 */
export type ModuleKey =
  | 'dashboard'
  | 'checks'
  | 'jobs'
  | 'exceptions'
  | 'reports'
  | 'export'
  | 'machines'
  | 'parameters'
  | 'activities'
  | 'schedules'
  | 'shifts'
  | 'departments'
  | 'workers'
  | 'audit_logs'
  | 'settings'
  | 'calendar'
  | 'performance'
  | 'breakdowns'

export type Access = 'none' | 'view' | 'manage'
export type Permissions = Record<ModuleKey, Access>

export interface ModuleInfo {
  key: ModuleKey
  label: string
  description: string
  viewOnly?: boolean
}

/** A Manager account, as listed on Manager Access. */
export interface ManagerAccount {
  id: string
  employeeId: string
  name: string
  designation: string | null
  isActive: boolean
  lastLoginAt: string | null
}

/**
 * The Manager role's permissions (GET /api/access/roles/manager): one set for every Manager, set
 * by the Super Admin only, with the Manager accounts it applies to.
 */
export interface ManagerRoleAccess {
  permissions: Permissions
  managers: ManagerAccount[]
}
export type ParameterType = 'NUMBER' | 'TEXT' | 'DROPDOWN' | 'YES_NO' | 'PASS_FAIL' | 'PHOTO'
export type MachineStatus = 'ACTIVE' | 'MAINTENANCE' | 'IDLE'
/**
 * Internal check state from the API. Only COMPLETED, MISSED and EXCEPTION are ever shown as a
 * status; PENDING / DUE / IN_PROGRESS mean "not finished yet" and are displayed as "—".
 */
export type QualityCheckStatus = 'PENDING' | 'DUE' | 'IN_PROGRESS' | 'COMPLETED' | 'MISSED' | 'EXCEPTION' | 'EXCUSED'
export type ExceptionStatus = 'UNDER_REVIEW' | 'ACKNOWLEDGED' | 'ACTION_TAKEN' | 'RESOLVED'
export type ValueResult = 'PASS' | 'FAIL' | 'NA'

/** When a parameter has to be filled in: always, or only while a production job runs on the machine. */
export type AppliesWhen = 'ALWAYS' | 'JOB_RUNNING'

/** Who started the check: the scheduler (a notification) or the worker (manual submission). */
export type SubmissionType = 'NOTIFICATION' | 'MANUAL'

/** How a schedule creates checks: on a rolling interval, or only while a job runs. */
export type ScheduleMode = 'INTERVAL' | 'JOB'

/** A check type on a machine has no interval schedule, so it can only be started by hand. */
export type MonitoringMode = ScheduleMode | 'MANUAL'

/** Overall result of a check (backend/src/lib/result.ts). Null while the check is still open. */
export type CheckResult = 'COMPLETED' | 'MISSED' | 'EXCEPTION' | 'EXCUSED'

export interface CurrentUser {
  id: string
  name: string
  employeeId: string
  role: Role
  designation: string | null
  departmentName: string | null
  shiftName: string | null
  shiftStartTime: string | null
  shiftEndTime: string | null
  /** What this user may use; Admins and Super Admins have manage on everything, every Manager the Manager role's set. */
  permissions: Permissions
}

export interface Department {
  id: string
  name: string
  code: string
  isActive: boolean
  /**
   * The active Item Code prefixes of this department (upper case), set in the admin panel's
   * Department Configuration. A job whose Item Code starts with one belongs to this department.
   */
  itemCodePrefixes?: string[]
}

export interface Shift {
  id: string
  name: string
  code: string
  startTime: string
  endTime: string
  graceMinutes: number
  /** The shift's daily break (HH:MM, plant time); both null: no break. Every worker on the shift has it. */
  breakStartTime?: string | null
  breakEndTime?: string | null
  isActive: boolean
}

export interface Machine {
  id: string
  name: string
  code: string
  departmentId: string | null
  departmentName: string | null
  /** Every department of the machine (newer servers); the first is departmentId. */
  departmentIds?: string[]
  departments?: { id: string; name: string }[]
  line: string | null
  model: string | null
  status: MachineStatus
  notes: string | null
  isActive: boolean
  activityIds: string[]
}

export interface Parameter {
  id: string
  name: string
  code: string
  type: ParameterType
  unit: string | null
  minValue: number | null
  maxValue: number | null
  options: string[]
  /**
   * Dropdown only: an optional first choice asked before the options (e.g. the material for
   * Corona Treatment). Both are recorded together, e.g. "BOPP 38, 40 Dyne". Empty for most.
   */
  materialOptions: string[]
  /** Dropdown only: the worker may choose several options instead of one. */
  multiSelect: boolean
  /** Default "required" value when the parameter is added to a quality check type. */
  isRequired: boolean
  isActive: boolean
  sortOrder: number
  description: string | null
  /** The departments this parameter is used by. Empty: unassigned, so every check type may use it. */
  departmentIds: string[]
  departmentNames: string[]
  /** Human-readable acceptance rule generated by the server. */
  rule: string | null
  activityIds: string[]
}

export interface ActivityParameter {
  parameterId: string
  sortOrder: number
  isRequired: boolean
  isEnabled: boolean
  name: string
  code: string
  type: ParameterType
  unit: string | null
  parameterActive: boolean
  /** Evidence the worker must capture for this parameter, on top of its reading. */
  requirePhoto: boolean
  requireVideo: boolean
  /** The worker may mark this parameter "Not applicable" with one of the monitoring reasons. */
  allowNa: boolean
  /** JOB_RUNNING parameters are automatically Not applicable when no job runs on the machine. */
  appliesWhen: AppliesWhen
  /** Job-based check types: when this parameter is checked. */
  frequency?: 'JOB_START' | 'INTERVAL' | 'JOB_END'
  intervalMinutes?: number
}

/** A quality check type (process): its parameters, evidence rules and machines. */
export interface Activity {
  id: string
  name: string
  code: string
  departmentId: string | null
  departmentName: string | null
  description: string | null
  requirePhoto: boolean
  requireVideo: boolean
  requireJobNo: boolean
  /** The worker may start this check from the machine screen without waiting for a notification. */
  allowManual: boolean
  /** SHIFT: shift schedules. JOB: checked per job (start, intervals, end). */
  monitoring?: 'SHIFT' | 'JOB'
  graceMinutes?: number
  isActive: boolean
  parameters: ActivityParameter[]
  machineIds: string[]
}

export interface Schedule {
  id: string
  machineId: string
  activityId: string
  shiftId: string
  workerId: string | null
  intervalMinutes: number
  startTime: string | null
  endTime: string | null
  /** INTERVAL: checks all through the shift. JOB: only while a job runs on the machine. */
  mode: ScheduleMode
  isActive: boolean
  machineName: string
  activityName: string
  shiftName: string
  shiftStartTime: string
  shiftEndTime: string
  workerName: string | null
  workerEmployeeId: string | null
  /** Workers who get this schedule's checks. Empty: no worker on this machine and shift, so no checks. */
  /** Rolling timer (only sent by endpoints that read schedule_timers). */
  nextDueAt?: string | null
  lastSubmittedAt?: string | null
}

/** A schedule that creates no checks because its machine has no worker on that shift. */
export interface WorkerGap {
  scheduleId: string
  machineName: string
  shiftName: string
  activityName: string
}

export interface User {
  id: string
  employeeId: string
  name: string
  role: Role
  designation: string | null
  departmentId: string | null
  departmentName: string | null
  shiftId: string | null
  shiftName: string | null
  phone: string | null
  /** Workers: which checks they do (IPQC, QC or both). Older servers leave it out. */
  workerQualityRole?: WorkerQualityRole
  isActive: boolean
  /** May sign in to the worker mobile app. */
  appAccess: boolean
  lastLoginAt: string | null
  createdAt: string
}

export interface MediaFile {
  id: string
  kind: 'PHOTO' | 'VIDEO'
  /** The parameter this evidence belongs to; null for overall (or legacy) check evidence. */
  parameterId: string | null
  /** Relative URL, use mediaUrl() from lib/api. */
  url: string
  mimeType: string
  sizeBytes: number
  sha256: string
  durationSeconds: number | null
  capturedAt: string | null
  createdAt: string
}

export interface CheckValue {
  parameterId: string | null
  parameterName: string
  parameterType: ParameterType
  unit: string | null
  rule: string | null
  value: string | null
  result: ValueResult
  /** Marked "Not applicable" by the worker, or automatically because no job was running. */
  notApplicable: boolean
  naReason: string | null
  naRemark: string | null
  appliesWhen: AppliesWhen | null
}

export interface CheckException {
  id: string
  reason: string
  /** The reading the reason asked for, e.g. "Viscosity: 21.5 sec" (null: none). */
  reading?: string | null
  /** Pass or Fail, when the reason asked for it (it is in `reading` too). */
  result?: 'PASS' | 'FAIL' | null
  remark: string | null
  status: ExceptionStatus
  reviewedByName: string | null
  resolutionNotes: string | null
  createdAt: string
  media: MediaFile[]
}

export interface QualityCheck {
  id: string
  code: string
  scheduleId: string | null
  machineId: string
  machineName: string
  machineCode: string
  departmentId: string | null
  departmentName: string | null
  activityId: string
  activityName: string
  workerId: string | null
  workerName: string | null
  workerEmployeeId: string | null
  shiftId: string | null
  shiftName: string | null
  scheduledAt: string
  windowEndsAt: string
  status: QualityCheckStatus
  result: CheckResult | null
  itemCode?: string | null
  jobNo: string | null
  /** MANUAL when the worker started the check, NOTIFICATION when the scheduler did. */
  submissionType: SubmissionType
  jobId: string | null
  /** When the next check of this schedule became due, worked out at submission. */
  nextDueAt: string | null
  /** The production job this check belongs to (only sent by the single-check endpoint). */
  job?: { id: string; itemCode?: string | null; jobNo: string; startedAt: string; endedAt: string | null } | null
  submittedAt: string | null
  submittedById: string | null
  submittedByName: string | null
  submittedByEmployeeId: string | null
  deviceInfo: string | null
  values: CheckValue[]
  media: MediaFile[]
  exception: CheckException | null
  /** SCHEDULED (shift schedule) or a job check (older servers leave it out). */
  kind?: CheckKind
  /** Job checks: the parameters this check asks for. */
  parameterIds?: string[] | null
  /** EXCUSED checks: the approved machine breakdown that excused it (audit). */
  breakdown?: CheckBreakdown | null
  /** EXCUSED checks: the approved Late Entry / Early Exit that excused it (audit). */
  leaveExcuse?: { kind: 'LEAVE' | 'LATE_ENTRY' | 'EARLY_EXIT'; typeName: string; date: string; requestedTime: string | null; decidedByName: string | null; decisionComment: string | null } | null
  /** EXCUSED because White Viscosity is not needed on that machine or item. */
  notNeeded?: boolean
}

export interface ExceptionRecord extends CheckException {
  checkId: string
  checkCode: string
  machineId: string
  machineName: string
  departmentName: string | null
  activityName: string
  workerName: string | null
  workerEmployeeId: string | null
  scheduledAt: string
}

export interface AuditLog {
  id: string
  userId: string | null
  userName: string | null
  role: string | null
  action: string
  entity: string
  entityId: string | null
  oldValue: unknown
  newValue: unknown
  ipAddress: string | null
  createdAt: string
}

export interface KPISummary {
  scheduled: number
  /** Checks whose result is Completed. */
  completed: number
  missed: number
  exceptions: number
  /** Checks not finished yet (no status). */
  open: number
  completionRate: number
}

export interface MachineSummary {
  machineId: string
  machineName: string
  total: number
  completed: number
  missed: number
  exceptions: number
  open: number
}

/**
 * Which department a dashboard covers. Managers see every department now, so `restricted` is
 * false for everyone (older servers still limited a Manager to their own department).
 */
export interface DepartmentScope {
  departmentId: string | null
  departmentName: string | null
  restricted: boolean
  missingDepartment: boolean
}

export interface DashboardData {
  scope?: DepartmentScope
  from: string
  to: string
  kpi: KPISummary
  byMachine: MachineSummary[]
  recent: QualityCheck[]
  /** Set when the plant is closed on the chosen day (Plant Calendar). */
  closure: { id: string | null; date: string; type: ClosureType; label: string; reason: string | null; weeklyOff?: boolean } | null
  /** Set when the chosen day has a machine plan: only these machines run. */
  machinePlan?: { machineIds: string[]; count: number } | null
}

/** Plant Calendar entry type. WORKING is an adjustment working day: the plant runs normally. */
export type ClosureType = 'CLOSED' | 'HOLIDAY' | 'SHUTDOWN' | 'WORKING'

/** Whether the plant is open on a date, and why (GET /api/plant-closures/days). */
export interface DayState {
  date: string
  closed: boolean
  source: 'ENTRY' | 'WEEKLY' | 'OPEN'
  /** The weekly closure falls on this date (an entry may override it). */
  weeklyClosed: boolean
  entry: { id: string; type: ClosureType; reason: string | null; calendarYearId: string | null } | null
  label: string | null
  /** Set when the date has a machine plan: exactly these machines run (GET /api/machine-days). */
  machinePlan?: { count: number; machineIds: string[] } | null
}

/**
 * The machines that run on one date (GET/PUT /api/machine-days). With a plan exactly the listed
 * machines run, even on a closed day; without one the plant calendar decides for all machines.
 */
export interface MachineDayPlan {
  date: string
  note: string | null
  machineIds: string[]
  machines: { id: string; name: string; code: string }[]
  updatedAt: string
  updatedByName: string | null
}

/** A recurring weekly closure from 2027 onwards (inclusive dates; no end date = open-ended). */
export interface WeeklyRule {
  id: string
  weekday: number
  effectiveFrom: string
  effectiveTo: string | null
  note: string | null
  updatedAt: string
}

export type CalendarYearStatus = 'DRAFT' | 'APPROVED'

export interface CalendarYear {
  id: string
  year: number
  status: CalendarYearStatus
  pendingChanges: boolean
  sourceFileName: string | null
  sourceMimeType: string | null
  extractionMethod: 'EXCEL' | 'PDF_TEXT' | 'OCR' | 'MANUAL' | null
  extractionNote: string | null
  hasDocument: boolean
  approvedAt: string | null
  updatedAt: string
}

export interface CalendarYearSummary extends CalendarYear {
  holidays: number
  workingDays: number
  openIssues: number
}

export interface CalendarYearItem {
  id: string
  type: ClosureType
  date: string | null
  name: string | null
  forHolidayDate: string | null
  printedWeekday: string | null
  sourceText: string | null
  sourceRow: number | null
  uncertainFields: string[]
  confirmed: boolean
  position: number
}

export interface CalendarIssue {
  code: string
  severity: 'BLOCKING' | 'CHECK' | 'INFO'
  message: string
  itemId: string | null
}

export interface CalendarYearDetail {
  year: CalendarYear
  items: CalendarYearItem[]
  issues: CalendarIssue[]
  canApprove: boolean
  publishedCount: number
}

/** A date the plant is closed. No checks, alerts or Missed checks on that date. */
export interface PlantClosure {
  id: string
  /** Local date, YYYY-MM-DD. */
  date: string
  type: ClosureType
  reason: string | null
  updatedAt: string
}

export type Settings = Record<string, unknown>

// ---------------------------------------------------------------- advanced monitoring

/** A reason a worker may pick when marking a parameter "Not applicable" (GET /api/monitoring-reasons). */
export interface MonitoringReason {
  id: string
  label: string
  /** The worker must also write what happened (e.g. "Other"). */
  requiresRemark: boolean
  isActive: boolean
  sortOrder: number
}

/** A production job on a machine, started and ended by the worker (GET /api/jobs). */
export interface Job {
  id: string
  machineId: string
  machineName: string
  machineCode: string
  itemCode?: string | null
  jobNo: string
  /** Null while the job is only planned. */
  startedAt: string | null
  startedById: string | null
  startedByName: string | null
  endedAt: string | null
  endedById: string | null
  endedByName: string | null
  /** Checks submitted during the job. */
  checkCount: number
  durationMinutes: number
  status?: JobStatus
}

/** PLANNED → STARTING (Job Start check) → ACTIVE → ENDING (Job End check) → COMPLETED. */
export type JobStatus = 'PLANNED' | 'STARTING' | 'ACTIVE' | 'ENDING' | 'COMPLETED' | 'CANCELLED'

/** SCHEDULED: shift schedule check. JOB_*: a job's start, interval or end check. */
export type CheckKind = 'SCHEDULED' | 'JOB_START' | 'JOB_INTERVAL' | 'JOB_END'

/** A job in the Jobs list (GET /api/jobs), the same as the web panel. */
export interface JobRow extends Job {
  status: JobStatus
  /**
   * The department doing this job. Nobody picks it: the server works it out from the Item Code
   * prefix (set on Departments) when the job is planned, and again when a worker starts it.
   */
  departmentId: string | null
  departmentName: string | null
  activatedAt: string | null
  endRequestedAt: string | null
  assignedWorkerId: string | null
  assignedWorkerName: string | null
  plannedFor: string | null
  note: string | null
  forceClosed: boolean
  startCheck: 'NONE' | 'PENDING' | 'DONE'
  endCheck: 'NONE' | 'PENDING' | 'DONE'
  handovers: number
  counts: { total: number; pending: number; due: number; overdue: number; completed: number; missed: number; exception: number }
}

export interface JobHandover {
  id: string
  at: string
  fromName: string | null
  toName: string | null
  byName: string | null
  shiftName: string | null
  note: string | null
  movedChecks: number
}

/** The job running on a machine, as sent inside the monitoring overview. */
export interface RunningJob {
  id: string
  machineId: string
  itemCode?: string | null
  jobNo: string
  startedAt: string
  startedById: string | null
  startedByName: string | null
  endedAt: string | null
}

/** Traceability for an Item Code / PO No. / worker report (GET /api/reports/trace). */
export interface TraceCounts {
  checks: number
  completed: number
  missed: number
  exceptions: number
  open: number
  readings: number
  outsideLimits: number
  notApplicable: number
  changes: number
  corrections: number
}

export interface TraceGroup extends TraceCounts {
  key: string
  itemCodes: string[]
  jobNos: string[]
  workers: string[]
  machines: string[]
  firstAt: string | null
  lastAt: string | null
}

export interface TraceWorker extends TraceGroup {
  workerId: string | null
  name: string
  employeeId: string | null
  items: { itemCode: string; jobNos: string[]; checks: number; completed: number; missed: number; exceptions: number; changes: number }[]
}

export interface TraceChange {
  at: string
  checkId: string
  checkCode: string
  machineName: string
  machineCode: string
  itemCode: string
  jobNo: string
  parameterName: string
  unit: string | null
  from: string
  to: string
  fromResult: string
  toResult: string
  correction: boolean
  wentOutside: boolean
  byName: string
  byEmployeeId: string | null
  byId: string | null
  previousAt: string
  previousByName: string
}

export interface TraceReport {
  counts: TraceCounts
  items: TraceGroup[]
  jobs: TraceGroup[]
  workers: TraceWorker[]
  changes: TraceChange[]
}

// ---------------------------------------------------------------------------- Machine breakdowns

// The same shapes as the worker app's (src/types).
export type { Breakdown, BreakdownStatus, CheckBreakdown } from '../types'

/** One check a breakdown covers (GET /api/breakdowns/:id): what approving excuses. */
export interface BreakdownCheck {
  id: string
  code: string
  activityName: string
  scheduledAt: string
  windowEndsAt: string
  status: QualityCheckStatus
  submittedAt: string | null
}

export interface BreakdownDetail {
  breakdown: Breakdown
  checks: BreakdownCheck[]
}
