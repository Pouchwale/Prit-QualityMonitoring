import { createHash, randomBytes } from 'node:crypto'
import type { Request } from 'express'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { apiKeys } from '../db/schema'
import { HttpError } from './http'
import { ACTIONS, MODULES, MODULE_INFO, applies, modulesFor, summarize, type ActionMatrix, type ActionSet, type Module } from './permissions'
import type { AuthUser } from './auth'

/**
 * API keys: how the company's other apps read data from this one (e.g. the worker scores).
 *
 * A key is sent in the X-API-Key header. It reads only (GET), plant-wide, and only the modules ticked
 * on it; downloads (Excel / PDF) need its Export switch as well. It acts as a read-only HOD account
 * named after the key, so every existing endpoint checks it with the same module permissions as a
 * person, and no write, worker-app or Super Admin route can be reached with it.
 *
 * Only the SHA-256 of a key is stored; the key itself is shown once, when it is made.
 */

export const API_KEY_HEADER = 'x-api-key'

/** The modules a key can be given: the admin panel's modules. */
export const API_KEY_MODULES = modulesFor('ADMIN')

export const hashApiKey = (key: string) => createHash('sha256').update(key.trim()).digest('hex')

/** A new key: "qm_" and 40 random characters. */
export function newApiKey() {
  const key = `qm_${randomBytes(30).toString('base64url')}`
  return { key, prefix: key.slice(0, 9), hash: hashApiKey(key) }
}

/** What a key may do: view each of its modules, and export where the module has it and the key allows it. */
export function apiKeyActions(modules: readonly string[], canExport: boolean): ActionMatrix {
  const given = new Set(modules)
  return Object.fromEntries(
    MODULES.map((m) => {
      const on = given.has(m) && (API_KEY_MODULES as readonly Module[]).includes(m)
      const set = Object.fromEntries(ACTIONS.map((a) => [a, false])) as ActionSet
      if (on) {
        set.view = applies(m, 'view')
        set.export = canExport && applies(m, 'export')
      }
      return [m, set]
    })
  ) as ActionMatrix
}

/** last_used_at is written at most once a minute per key. */
const lastWritten = new Map<string, number>()

/**
 * The session of a request that carries an API key, or null when it carries none. Refuses an unknown
 * or switched-off key, and anything but reading.
 */
export async function apiKeyUser(req: Request): Promise<AuthUser | null> {
  const raw = req.headers[API_KEY_HEADER]
  const key = Array.isArray(raw) ? raw[0] : raw
  if (!key) return null
  const [row] = await db.select().from(apiKeys).where(eq(apiKeys.keyHash, hashApiKey(key)))
  if (!row || !row.isActive) throw new HttpError(401, 'This API key is not valid or has been switched off')
  if (!['GET', 'HEAD'].includes(req.method)) throw new HttpError(403, 'API keys can only read data (GET requests)')

  const now = Date.now()
  if (now - (lastWritten.get(row.id) ?? 0) > 60_000) {
    lastWritten.set(row.id, now)
    void db
      .update(apiKeys)
      .set({ lastUsedAt: new Date(now), lastUsedIp: req.ip ?? null })
      .where(eq(apiKeys.id, row.id))
      .catch(() => undefined)
  }

  const actions = apiKeyActions(row.modules, row.canExport)
  return {
    id: row.id,
    name: `API key: ${row.name}`,
    employeeId: row.keyPrefix,
    role: 'HOD',
    app: 'web',
    actions,
    permissions: summarize(actions),
    sessionEndsAt: null,
    apiKey: true
  }
}

/** The modules a key can be given, with their names, for the API Keys page. */
export const apiKeyModuleList = () =>
  API_KEY_MODULES.map((m) => ({ id: m, label: MODULE_INFO[m].label, description: MODULE_INFO[m].description, canExport: applies(m, 'export') }))
