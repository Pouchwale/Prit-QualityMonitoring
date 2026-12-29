import { Router } from 'express'
import { z } from 'zod'
import { audit } from '../lib/audit'
import { requireModule, requireSuperAdmin } from '../lib/permissions'
import { connectionForSetup, rollCheckReport, setScriptUrl, syncRollSheet } from '../services/rollCheck'

/**
 * Roll Check (services/rollCheck.ts). No role has it by default: the Super Admin gives it to a role
 * or to one person in Roles & Permissions. The sheet connection is the Super Admin's alone.
 */
export const rollCheckRouter = Router()
const superAdmin = requireSuperAdmin('Only the Super Admin can manage the sheet connection')

rollCheckRouter.get('/', requireModule('roll_check', 'view'), async (req, res) => {
  const q = z
    .object({ date: z.iso.date().optional(), po: z.string().trim().max(30).optional() })
    .parse(req.query)
  res.json(await rollCheckReport({ date: q.date, po: q.po || undefined }))
})

rollCheckRouter.get('/connection', superAdmin, async (_req, res) => {
  res.json(await connectionForSetup())
})

rollCheckRouter.put('/connection', superAdmin, async (req, res) => {
  const { url } = z.object({ url: z.string().trim().max(400) }).parse(req.body)
  await setScriptUrl(url)
  await audit(req, 'UPDATE_ROLL_CHECK_SHEET', 'Settings', null, { newValue: { url } })
  res.json({ rows: await syncRollSheet() })
})

rollCheckRouter.post('/sync', superAdmin, async (_req, res) => {
  res.json({ rows: await syncRollSheet() })
})
