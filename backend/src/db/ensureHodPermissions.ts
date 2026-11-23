import { db } from './client'
import { auditLogs, settings } from './schema'
import { HOD_DEFAULT_MODULES, MODULE_INFO, normalize, saveRoleModules, type ActionMatrix } from '../lib/permissions'

const SEEDED = 'hodPermissionsSeeded'

/**
 * Gives the HOD role its View-only defaults, once. The marker means a later restart never brings back
 * a permission the Super Admin removed. It runs after the migrations because PostgreSQL cannot use a
 * new enum value in the transaction that adds it.
 */
export async function ensureHodPermissions() {
  await db.transaction(async (tx) => {
    const first = await tx.insert(settings).values({ key: SEEDED, value: true }).onConflictDoNothing().returning({ key: settings.key })
    if (!first.length) return
    const defaults = Object.fromEntries(HOD_DEFAULT_MODULES.map((m) => [m, normalize(m, { view: true })])) as Partial<ActionMatrix>
    await saveRoleModules('HOD', defaults, tx)
    await tx.insert(auditLogs).values({
      userName: 'System',
      action: 'UPDATE_ROLE_PERMISSIONS',
      entity: 'Role',
      entityId: 'HOD',
      newValue: {
        role: 'HOD',
        permissions: defaults,
        changed: HOD_DEFAULT_MODULES.map((m) => `${MODULE_INFO[m].label}: No access → View`)
      }
    })
  })
}
