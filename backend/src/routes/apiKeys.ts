import { Router } from 'express'
import { z } from 'zod'
import { desc, eq } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '../db/client'
import { apiKeys, users } from '../db/schema'
import { idParam } from '../lib/validate'
import { notFound } from '../lib/http'
import { audit } from '../lib/audit'
import { requireSuperAdmin } from '../lib/permissions'
import { API_KEY_MODULES, apiKeyModuleList, newApiKey } from '../lib/apiKeys'

/**
 * API Keys page: the keys other company apps use to read data (lib/apiKeys.ts). Super Admin only;
 * a request made with an API key can never reach these routes (it is a read-only HOD session).
 */
export const apiKeysRouter = Router()
apiKeysRouter.use(requireSuperAdmin('Only the Super Admin can manage API keys'))

const modulesInput = z
  .array(z.string())
  .max(50)
  .transform((list) => [...new Set(list)].filter((m) => (API_KEY_MODULES as readonly string[]).includes(m)))

const createInput = z.object({
  name: z.string().trim().min(1, 'Give the key a name, e.g. the app that will use it').max(80),
  modules: modulesInput.refine((m) => m.length > 0, 'Tick at least one module'),
  canExport: z.boolean().default(false)
})

const updateInput = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  modules: modulesInput.refine((m) => m.length > 0, 'Tick at least one module').optional(),
  canExport: z.boolean().optional(),
  isActive: z.boolean().optional()
})

const creator = alias(users, 'creator')

/** What the audit log keeps of a key: never the key or its hash. */
const view = (row: typeof apiKeys.$inferSelect) => ({ name: row.name, keyPrefix: row.keyPrefix, modules: row.modules, canExport: row.canExport, isActive: row.isActive })

apiKeysRouter.get('/modules', (_req, res) => {
  res.json(apiKeyModuleList())
})

apiKeysRouter.get('/', async (_req, res) => {
  const rows = await db
    .select({
      id: apiKeys.id,
      name: apiKeys.name,
      keyPrefix: apiKeys.keyPrefix,
      modules: apiKeys.modules,
      canExport: apiKeys.canExport,
      isActive: apiKeys.isActive,
      lastUsedAt: apiKeys.lastUsedAt,
      lastUsedIp: apiKeys.lastUsedIp,
      createdAt: apiKeys.createdAt,
      createdByName: creator.name
    })
    .from(apiKeys)
    .leftJoin(creator, eq(creator.id, apiKeys.createdById))
    .orderBy(desc(apiKeys.createdAt))
  res.json(rows)
})

/** Makes a key. The answer holds the key itself: the only time it is shown. */
apiKeysRouter.post('/', async (req, res) => {
  const body = createInput.parse(req.body)
  const { key, prefix, hash } = newApiKey()
  const [row] = await db
    .insert(apiKeys)
    .values({ name: body.name, modules: body.modules, canExport: body.canExport, keyPrefix: prefix, keyHash: hash, createdById: req.user!.id })
    .returning()
  await audit(req, 'CREATE_API_KEY', 'ApiKey', row.id, { newValue: view(row) })
  res.status(201).json({ id: row.id, key })
})

apiKeysRouter.patch('/:id', async (req, res) => {
  const id = idParam(req)
  const body = updateInput.parse(req.body)
  const [before] = await db.select().from(apiKeys).where(eq(apiKeys.id, id))
  if (!before) throw notFound('API key')
  const [row] = await db
    .update(apiKeys)
    .set({ ...body, updatedAt: new Date() })
    .where(eq(apiKeys.id, id))
    .returning()
  await audit(req, 'UPDATE_API_KEY', 'ApiKey', id, { oldValue: view(before), newValue: view(row) })
  res.json({ ok: true })
})

/** Deletes a key: apps using it stop working at once. */
apiKeysRouter.delete('/:id', async (req, res) => {
  const id = idParam(req)
  const [before] = await db.select().from(apiKeys).where(eq(apiKeys.id, id))
  if (!before) throw notFound('API key')
  await db.delete(apiKeys).where(eq(apiKeys.id, id))
  await audit(req, 'DELETE_API_KEY', 'ApiKey', id, { oldValue: view(before) })
  res.json({ ok: true })
})
