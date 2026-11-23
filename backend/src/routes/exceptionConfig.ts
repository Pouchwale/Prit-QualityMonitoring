import { Router } from 'express'
import { z } from 'zod'
import { and, asc, count, eq, inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { departments, users } from '../db/schema'
import { audit } from '../lib/audit'
import { badRequest } from '../lib/http'
import { requireSuperAdmin } from '../lib/permissions'
import { getExceptionConfig, saveExceptionRules, type ExceptionConfig } from '../services/exceptionConfig'
import { listExceptionReasons } from '../services/monitoringConfig'

/** Exception Configuration: the Super Admin's alone (services/exceptionConfig.ts). */
export const exceptionConfigRouter = Router()

exceptionConfigRouter.use(requireSuperAdmin('Only the Super Admin can configure exceptions'))

exceptionConfigRouter.get('/', async (_req, res) => {
  const [departmentRows, workerCounts, reasons, rules] = await Promise.all([
    db
      .select({ id: departments.id, name: departments.name, code: departments.code })
      .from(departments)
      .where(eq(departments.isActive, true))
      .orderBy(asc(departments.name)),
    db
      .select({ departmentId: users.departmentId, workers: count() })
      .from(users)
      .where(and(eq(users.role, 'WORKER'), eq(users.isActive, true)))
      .groupBy(users.departmentId),
    listExceptionReasons(),
    getExceptionConfig()
  ])
  const workersIn = new Map(workerCounts.map((w) => [w.departmentId, w.workers]))
  res.json({
    departments: departmentRows.map((d) => ({ ...d, workers: workersIn.get(d.id) ?? 0 })),
    reasons: reasons.map((r) => ({ id: r.id, label: r.label, isActive: r.isActive, sortOrder: r.sortOrder })),
    rules
  })
})

exceptionConfigRouter.put('/', async (req, res) => {
  const body = z
    .object({
      departments: z
        .array(
          z.object({
            departmentId: z.uuid(),
            visibleReasonIds: z.array(z.uuid()).max(500),
            limit: z.number().int().min(1, 'The maximum must be at least 1').max(500).nullable()
          })
        )
        .min(1)
        .max(200)
    })
    .parse(req.body)

  const ids = body.departments.map((d) => d.departmentId)
  if (new Set(ids).size !== ids.length) throw badRequest('A department was sent twice')
  const [departmentRows, reasons, before] = await Promise.all([
    db.select({ id: departments.id, name: departments.name }).from(departments).where(inArray(departments.id, ids)),
    listExceptionReasons(),
    getExceptionConfig()
  ])
  const nameOf = new Map(departmentRows.map((d) => [d.id, d.name]))
  const known = new Set(reasons.map((r) => r.id))
  const active = new Set(reasons.filter((r) => r.isActive).map((r) => r.id))

  const rules: ExceptionConfig = {}
  for (const d of body.departments) {
    const name = nameOf.get(d.departmentId)
    if (!name) throw badRequest('That department no longer exists')
    if (d.visibleReasonIds.some((id) => !known.has(id))) throw badRequest('An exception in the list no longer exists. Reload the page.')
    const visible = new Set(d.visibleReasonIds)
    const activeVisible = [...visible].filter((id) => active.has(id)).length
    if (!activeVisible) throw badRequest(`${name} needs at least one active exception, or its workers could not raise one.`)
    if (d.limit !== null && d.limit > activeVisible) throw badRequest(`${name}: the maximum (${d.limit}) is more than the ${activeVisible} exceptions selected.`)
    rules[d.departmentId] = { hiddenReasonIds: reasons.filter((r) => !visible.has(r.id)).map((r) => r.id), limit: d.limit }
  }

  await db.transaction(async (tx) => {
    await saveExceptionRules(rules, tx)
    for (const [departmentId, rule] of Object.entries(rules)) {
      await audit(req, 'UPDATE_EXCEPTION_CONFIG', 'Department', departmentId, { oldValue: before[departmentId] ?? null, newValue: { department: nameOf.get(departmentId), ...rule } }, tx)
    }
  })
  res.json({ rules: { ...before, ...rules } })
})
