import { eq, sql } from 'drizzle-orm'
import { db, type Transaction } from '../db/client'
import { settings, users } from '../db/schema'
import { activeExceptionReasons } from './monitoringConfig'

/**
 * Exception Configuration (Super Admin): which exception reasons each department's workers may pick,
 * and how many. It only narrows the list of active reasons (services/monitoringConfig.ts), so the
 * reasons themselves, their evidence rules and past exceptions are untouched.
 *
 * A department with no rule, a worker with no department and a new reason all keep the default:
 * every active reason is offered. If a rule would leave a worker with nothing to pick (the reasons
 * it allows were deactivated later), the worker gets every active reason, so an exception can
 * always be raised.
 */

const SETTINGS_KEY = 'exceptionConfig'

export interface DepartmentExceptionRule {
  hiddenReasonIds: string[]
  /** The most reasons the department is shown, first ones in the reasons' order. Null: no limit. */
  limit: number | null
}

export type ExceptionConfig = Record<string, DepartmentExceptionRule>

export async function getExceptionConfig(): Promise<ExceptionConfig> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, SETTINGS_KEY))
  return (row?.value as ExceptionConfig | undefined) ?? {}
}

/** Merges these departments' rules into the stored ones in one statement; other departments stay as they are. */
export async function saveExceptionRules(rules: ExceptionConfig, tx: Transaction | typeof db = db) {
  const json = JSON.stringify(rules)
  await tx
    .insert(settings)
    .values({ key: SETTINGS_KEY, value: rules })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value: sql`settings.value || ${json}::jsonb`, updatedAt: new Date() }
    })
}

/** What a rule leaves of the active reasons, which are already in display order. */
export function reasonsUnderRule<T extends { id: string }>(reasons: T[], rule: DepartmentExceptionRule | undefined): T[] {
  if (!rule) return reasons
  const hidden = new Set(rule.hiddenReasonIds)
  const visible = reasons.filter((r) => !hidden.has(r.id))
  const allowed = rule.limit ? visible.slice(0, rule.limit) : visible
  return allowed.length ? allowed : reasons
}

/** The exception reasons this worker may pick, by the worker's own department. */
export async function exceptionReasonsForWorker(workerId: string) {
  const [[worker], reasons, config] = await Promise.all([
    db.select({ departmentId: users.departmentId }).from(users).where(eq(users.id, workerId)),
    activeExceptionReasons(),
    getExceptionConfig()
  ])
  return reasonsUnderRule(reasons, worker?.departmentId ? config[worker.departmentId] : undefined)
}
