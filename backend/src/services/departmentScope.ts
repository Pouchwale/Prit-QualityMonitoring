import { and, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm'
import { db } from '../db/client'
import { departments, jobs, qualityChecks, users } from '../db/schema'
import { HttpError } from '../lib/http'
import type { AuthUser } from '../lib/auth'

/**
 * Department-wise access for Managers. A Manager sees only the workers and the work of their own
 * area, set on their account (Workers & Users → Department):
 *
 *   IPQC (Print) Manager → IPQC workers and IPQC checks of Pouch, Label and Sleeve (the departments
 *                          IPQC (Print) covers);
 *   QC (Pouch) Manager   → QC workers of Pouch and the QC checks of Pouch; the same for Label, Sleeve.
 *
 * A worker set to IPQC + QC is seen by both: by the IPQC Manager for IPQC work and by their
 * department's QC Manager for QC work. A Manager with no department set sees nothing.
 * A Manager with chosen workers (users.visible_worker_ids) sees only those workers and their work.
 * Admins and the Super Admin see the whole plant. Setup pages (machines, check types, parameters,
 * shifts, plant calendar, departments) stay plant-wide; the module permissions decide which pages
 * a Manager may open at all (lib/permissions.ts).
 *
 * Every list, dashboard, report and action on workers or their work goes through this scope, in
 * the API, so no app can see past it.
 */
export type QualityModule = 'IPQC' | 'QC'

export interface DepartmentScope {
  /** The Manager's own department (null: not limited, or not set). */
  departmentId: string | null
  departmentName: string | null
  /** True for a Manager: only their area is visible. */
  restricted: boolean
  /** True for a Manager with no department set: nothing is visible. */
  missingDepartment: boolean
  /** Their department and the ones it covers (IPQC (Print): Pouch, Label, Sleeve). */
  departmentIds: string[]
  /** IPQC, QC or both (from the Manager's quality role). */
  modules: QualityModule[]
  /** A Manager limited to chosen workers: only these, and only their work. Null: not limited to workers. */
  workerIds: string[] | null
}

export const UNRESTRICTED: DepartmentScope = { workerIds: null, departmentId: null, departmentName: null, restricted: false, missingDepartment: false, departmentIds: [], modules: ['IPQC', 'QC'] }

/** What this user may see. */
export async function departmentScope(user: Pick<AuthUser, 'id' | 'role'>): Promise<DepartmentScope> {
  if (user.role !== 'MANAGER') return UNRESTRICTED
  const [row] = await db
    .select({ departmentId: users.departmentId, qualityRole: users.workerQualityRole, name: departments.name, covers: departments.coversDepartmentIds, workerIds: users.visibleWorkerIds })
    .from(users)
    .leftJoin(departments, eq(departments.id, users.departmentId))
    .where(eq(users.id, user.id))
  const modules: QualityModule[] = row?.qualityRole === 'BOTH' ? ['IPQC', 'QC'] : [(row?.qualityRole ?? 'IPQC') as QualityModule]
  const workerIds = row?.workerIds ?? null
  if (!row?.departmentId) return { workerIds, departmentId: null, departmentName: null, restricted: true, missingDepartment: true, departmentIds: [], modules }
  return {
    workerIds,
    departmentId: row.departmentId,
    departmentName: row.name,
    restricted: true,
    missingDepartment: false,
    departmentIds: [...new Set([row.departmentId, ...(row.covers ?? [])])],
    modules
  }
}

const FORBIDDEN = 'This belongs to another department'

/** The department a request filters by: any of the caller's departments, never another one. */
export function scopedDepartmentId(scope: DepartmentScope, requested?: string): string | undefined
export function scopedDepartmentId(scope: DepartmentScope, requested?: string | string[]): string | string[] | undefined
/** The departments asked for (one or several), each checked against a restricted account's own. */
export function scopedDepartmentId(scope: DepartmentScope, requested?: string | string[]): string | string[] | undefined {
  if (!scope.restricted || !requested || (Array.isArray(requested) && !requested.length)) return requested
  for (const id of Array.isArray(requested) ? requested : [requested]) {
    if (!scope.departmentIds.includes(id)) throw new HttpError(403, 'This department is not yours')
  }
  return requested
}

/** True when nothing may be returned. */
export const seesNothing = (scope: DepartmentScope) => scope.restricted && scope.missingDepartment

/** Extra condition for queries when nothing may be returned. */
export const blockAll = sql`false`

/** The quality roles of the workers a scope sees: its modules, and workers doing both. */
const workerRoles = (scope: DepartmentScope): ('IPQC' | 'QC' | 'BOTH')[] => [...scope.modules, 'BOTH']

/**
 * The workers this scope sees, as a condition on the users table (undefined: everyone).
 * Workers only: other Managers, Admins and the Super Admin are not in a Manager's scope.
 */
export function workerScopeWhere(scope: DepartmentScope): SQL | undefined {
  if (!scope.restricted) return undefined
  if (scope.missingDepartment) return blockAll
  if (scope.workerIds) return scope.workerIds.length ? and(eq(users.role, 'WORKER'), inArray(users.id, scope.workerIds)) : blockAll
  return and(eq(users.role, 'WORKER'), inArray(users.workerQualityRole, workerRoles(scope)), inArray(users.departmentId, scope.departmentIds))
}

/** The ids of the workers this scope sees; null: everyone. */
export async function scopedWorkerIds(scope: DepartmentScope): Promise<string[] | null> {
  if (!scope.restricted) return null
  if (scope.missingDepartment) return []
  return (await db.select({ id: users.id }).from(users).where(workerScopeWhere(scope))).map((r) => r.id)
}

/**
 * The checks this scope sees, as a condition on quality_checks (undefined: all): their module
 * (IPQC / QC), and the department of the work, or a worker of theirs when the check has none.
 */
export function checkScopeWhere(scope: DepartmentScope): SQL | undefined {
  if (!scope.restricted) return undefined
  if (scope.missingDepartment) return blockAll
  if (scope.workerIds) return scope.workerIds.length ? inArray(qualityChecks.workerId, scope.workerIds) : blockAll
  const mods = sql.join(scope.modules.map((m) => sql`${m}`), sql`, `)
  const depts = sql.join(scope.departmentIds.map((d) => sql`${d}::uuid`), sql`, `)
  const roles = sql.join(workerRoles(scope).map((r) => sql`${r}`), sql`, `)
  return sql`(${qualityChecks.module}::text in (${mods}) and (${qualityChecks.departmentId} in (${depts}) or (${qualityChecks.departmentId} is null and ${qualityChecks.workerId} in (select su.id from users su where su.role = 'WORKER' and su.worker_quality_role in (${roles}) and su.department_id in (${depts})))))`
}

// ---------------------------------------------------------------------------- Worker requests

/**
 * Hierarchy-based approval of worker requests (leave of every kind, shift changes, machine
 * breakdowns): a request goes to the Manager of the worker's own department. A Manager sees and
 * decides only the requests of workers whose department is exactly theirs — not the departments
 * their area covers for quality work, and never another department's. Admins and the Super Admin
 * see every request (oversight, and the fallback for a department without a Manager); other roles
 * follow their permissions as before.
 *
 * Returns the worker ids a user may handle requests for; null: everyone.
 */
export async function requestWorkerIds(user: Pick<AuthUser, 'id' | 'role'>): Promise<string[] | null> {
  if (user.role !== 'MANAGER') return null
  const [me] = await db.select({ departmentId: users.departmentId, workerIds: users.visibleWorkerIds }).from(users).where(eq(users.id, user.id))
  if (!me?.departmentId) return []
  if (me.workerIds) return me.workerIds
  return (await db.select({ id: users.id }).from(users).where(and(eq(users.role, 'WORKER'), eq(users.departmentId, me.departmentId)))).map((r) => r.id)
}

/** Refuses a request of a worker outside the user's department (403), per requestWorkerIds. */
export async function assertRequestWorker(user: Pick<AuthUser, 'id' | 'role'>, workerId: string | null | undefined) {
  const ids = await requestWorkerIds(user)
  if (ids && (!workerId || !ids.includes(workerId))) throw new HttpError(403, "This request belongs to another department's manager")
}

/** A Manager limited to chosen workers handles only those; any other Manager, everyone of the department. */
const managesWorker = (workerId: string) => or(isNull(users.visibleWorkerIds), sql`${workerId}::uuid = any(${users.visibleWorkerIds})`)

/** The active Manager(s) of a worker's department: who a new request of theirs goes to. */
export async function departmentManagersOf(workerId: string) {
  const [w] = await db.select({ departmentId: users.departmentId }).from(users).where(eq(users.id, workerId))
  if (!w?.departmentId) return []
  return db
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(and(eq(users.role, 'MANAGER'), eq(users.isActive, true), eq(users.departmentId, w.departmentId), managesWorker(workerId)))
}

/** Refuses a worker outside the scope (403). Admins and the Super Admin pass. */
export async function assertWorkerInScope(scope: DepartmentScope, workerId: string | null | undefined) {
  if (!scope.restricted) return
  const ids = await scopedWorkerIds(scope)
  if (!workerId || !ids!.includes(workerId)) throw new HttpError(403, FORBIDDEN)
}

/** Refuses a check outside the scope (403). */
export async function assertCheckInScope(scope: DepartmentScope, checkId: string) {
  const where = checkScopeWhere(scope)
  if (!where) return
  const [row] = await db.select({ id: qualityChecks.id }).from(qualityChecks).where(and(eq(qualityChecks.id, checkId), where))
  if (!row) throw new HttpError(403, FORBIDDEN)
}

/** Refuses work of a module (IPQC / QC) or department outside the scope (403); a null department passes. */
export function assertWorkInScope(scope: DepartmentScope, module: QualityModule | null | undefined, departmentId?: string | null) {
  if (!scope.restricted) return
  if (scope.missingDepartment) throw new HttpError(403, FORBIDDEN)
  if (module && !scope.modules.includes(module)) throw new HttpError(403, FORBIDDEN)
  if (departmentId && !scope.departmentIds.includes(departmentId)) throw new HttpError(403, FORBIDDEN)
}

/** The jobs this scope sees, as a condition on jobs (undefined: all): jobs of its departments. */
export function jobScopeWhere(scope: DepartmentScope): SQL | undefined {
  if (!scope.restricted) return undefined
  if (scope.missingDepartment) return blockAll
  if (scope.workerIds) {
    if (!scope.workerIds.length) return blockAll
    // Jobs those workers run now, or have checks in.
    const ids = sql.join(scope.workerIds.map((w) => sql`${w}::uuid`), sql`, `)
    return or(inArray(jobs.assignedWorkerId, scope.workerIds), sql`exists (select 1 from quality_checks jqc where jqc.job_id = ${jobs}.id and jqc.worker_id in (${ids}))`)
  }
  return inArray(jobs.departmentId, scope.departmentIds)
}

/**
 * Refuses an account a Manager may not create or turn it into: only workers of their own area
 * (their IPQC / QC role and one of their departments). Admins and the Super Admin pass.
 */
export function assertAccountInScope(scope: DepartmentScope, account: { role: string; workerQualityRole?: string | null; departmentId?: string | null }) {
  if (!scope.restricted) return
  const roleOk = workerRoles(scope).includes((account.workerQualityRole ?? 'IPQC') as 'IPQC' | 'QC' | 'BOTH')
  if (scope.missingDepartment || account.role !== 'WORKER' || !roleOk || !account.departmentId || !scope.departmentIds.includes(account.departmentId)) {
    throw new HttpError(403, 'You can only manage workers of your own department')
  }
}
