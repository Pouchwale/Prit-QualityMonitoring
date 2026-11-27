import { Router, type RequestHandler } from 'express'
import { z } from 'zod'
import { requireModule, requireSuperAdmin } from '../lib/permissions'
import { badRequest, HttpError } from '../lib/http'
import { idParam } from '../lib/validate'
import { listReportEmailAlerts, markReportEmailAlert, resendReportEmail } from '../services/reportDelivery'
import { audit } from '../lib/audit'
import { dateKey } from '../lib/time'
import {
  MAX_REPORT_CHECKS,
  getReportEmailLogs,
  getReportSharingSettings,
  sampleEligibleChecks,
  updateReportSharingSettings,
  executeManualReportRun
} from '../services/automatedReports'
import { verifySmtpConnection } from '../services/reportEmailer'
import { checkScopeWhere, departmentScope } from '../services/departmentScope'
import { and, inArray } from 'drizzle-orm'
import { qualityChecks } from '../db/schema'
import { resendDailyTaskReport } from '../services/dailyTaskReport'
import {
  getChecksForCrystalReport,
  renderCrystalReportPdf,
  type CrystalReportBatchData
} from '../services/crystalReportPdf'
import { db } from '../db/client'
import { settings } from '../db/schema'
import { eq } from 'drizzle-orm'

export const reportSharingRouter = Router()

/**
 * Report Sharing & Email (mail account, recipients, schedules, send logs) is for the Super Admin and
 * Admins only: every other role (Manager, HOD, …) is refused, whatever their Reports permissions.
 * The routes below keep their own permission checks on top of this.
 */
reportSharingRouter.use((req, _res, next) =>
  req.user?.role === 'SUPER_ADMIN' || req.user?.role === 'ADMIN'
    ? next()
    : next(new HttpError(403, 'Report Sharing & Email is available to the Super Admin and Admins only'))
)

const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const updateSettingsSchema = z.object({
  isEnabled: z.boolean().optional(),
  frequencyHours: z.number().int().min(1).max(168).optional(),
  frequencyMinutes: z.number().int().min(10).max(10080).optional(),
  frequencyMode: z.enum(['INTERVAL', 'DAILY_AT', 'DAILY_REPORT']).optional(),
  scheduledTime: z.string().regex(/^\d{2}:\d{2}$/, 'Time must be in HH:MM format').nullable().optional(),
  percentage: z.number().int().min(1).max(100).optional(),
  recipients: z.array(z.string().regex(emailRegex, 'Invalid email address')).optional(),
  smtpHost: z.string().trim().max(255).nullable().optional(),
  smtpPort: z.number().int().min(1).max(65535).nullable().optional(),
  smtpSecure: z.boolean().optional(),
  smtpUser: z.string().trim().max(255).nullable().optional(),
  smtpPass: z.string().max(500).nullable().optional(),
  smtpFrom: z.string().trim().max(255).nullable().optional(),
  dailyReportTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Daily report time must be in HH:MM format').optional(),
  /** Super Admin only (checked below); empty clears it. */
  failureAlertEmail: z
    .string()
    .trim()
    .max(255)
    .refine((v) => v === '' || emailRegex.test(v), 'Invalid failure alert email address')
    .nullable()
    .optional()
})

/** An instant with its timezone (what the admin panel sends), e.g. 2026-10-06T00:00:00+05:30. */
const instant = z.iso.datetime({ offset: true, message: 'Send the period as a date and time with its timezone' })

/** The longest period one report may cover. */
const MAX_PERIOD_DAYS = 366

/** The period of a preview or send, checked: valid, in order, and not longer than MAX_PERIOD_DAYS. */
function period(from: string, to: string) {
  const periodFrom = new Date(from)
  const periodTo = new Date(to)
  if (periodTo <= periodFrom) throw badRequest('"Period To" must be after "Period From".')
  if (periodTo.getTime() - periodFrom.getTime() > MAX_PERIOD_DAYS * 24 * 60 * 60_000) {
    throw badRequest(`Choose a period of at most ${MAX_PERIOD_DAYS} days.`)
  }
  return { periodFrom, periodTo }
}

const sendNowSchema = z.object({
  recipients: z.array(z.string().regex(emailRegex, 'Invalid email address')).min(1, 'At least one recipient is required').max(50),
  periodFrom: instant,
  periodTo: instant,
  percentage: z.number().int().min(1).max(100).default(20),
  customCheckIds: z.array(z.uuid()).max(MAX_REPORT_CHECKS).optional(),
  customSubject: z.string().trim().max(200).optional()
})

const samplePreviewSchema = z.object({
  periodFrom: instant,
  periodTo: instant,
  percentage: z.number().int().min(1).max(100).default(20)
})

/** The settings for the audit log, without the password. */
const auditView = (s: Record<string, unknown>) => ({ ...s, smtpPass: s.smtpPass ? '(set)' : null })

/** Report Sharing holds mail settings and recipients: an HOD needs Reports edit, not just view. */
const sharingView: RequestHandler = (req, res, next) => requireModule('reports', req.user?.role === 'HOD' ? 'edit' : 'view')(req, res, next)

/** Fetch current automated email settings */
reportSharingRouter.get('/settings', sharingView, async (_req, res) => {
  const current = await getReportSharingSettings()
  // Mask password for safety in UI
  res.json({
    ...current,
    smtpPass: current.smtpPass ? '••••••••' : null
  })
})

/** Update automated email settings */
reportSharingRouter.put('/settings', requireModule('reports', 'manage'), async (req, res) => {
  const parsed = updateSettingsSchema.safeParse(req.body)
  if (!parsed.success) {
    throw badRequest(parsed.error.issues.map((i) => i.message).join(', '))
  }

  // If smtpPass is unchanged placeholder '••••••••', don't overwrite it
  const updateData = { ...parsed.data }
  if (updateData.smtpPass === '••••••••') {
    delete updateData.smtpPass
  }

  const before = await getReportSharingSettings()
  // Where failure alerts go is the Super Admin's decision; others may send it unchanged.
  if (updateData.failureAlertEmail !== undefined && (updateData.failureAlertEmail || null) !== before.failureAlertEmail && req.user?.role !== 'SUPER_ADMIN') {
    throw new HttpError(403, 'Only the Super Admin can change the failure alert email')
  }
  const updated = await updateReportSharingSettings(updateData)
  // Who changed the recipients, the schedule or the mail server, and when.
  await audit(req, 'UPDATE_REPORT_SHARING', 'ReportSharing', updated.id ?? null, {
    oldValue: auditView({ ...before }),
    newValue: auditView({ ...updated })
  })
  res.json({
    ...updated,
    smtpPass: updated.smtpPass ? '••••••••' : null
  })
})

/**
 * Test SMTP Connection. The stored password is only ever sent to the stored mail server with the
 * stored user: testing another server or user needs its password typed in, so the saved password
 * can never be sent to a server of the caller's choosing.
 */
reportSharingRouter.post('/test-smtp', requireModule('reports', 'manage'), async (req, res) => {
  const settings = await getReportSharingSettings()
  const custom = updateSettingsSchema.parse(req.body ?? {})
  const host = custom.smtpHost ?? settings.smtpHost
  const user = custom.smtpUser ?? settings.smtpUser
  const typed = custom.smtpPass && custom.smtpPass !== '••••••••' ? custom.smtpPass : null
  const sameServer = host === settings.smtpHost && user === settings.smtpUser
  if (!typed && !sameServer) throw badRequest('Enter the password for this mail server to test it.')

  const result = await verifySmtpConnection({
    host,
    port: custom.smtpPort ?? settings.smtpPort,
    secure: custom.smtpSecure ?? settings.smtpSecure,
    user,
    pass: typed ?? settings.smtpPass,
    from: custom.smtpFrom ?? settings.smtpFrom
  })
  await audit(req, 'TEST_SMTP', 'ReportSharing', null, { newValue: { host, user, ok: result.ok } })

  res.json(result)
})

/** Fetch email audit and delivery history */
reportSharingRouter.get('/logs', sharingView, async (req, res) => {
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50))
  const offset = Math.max(0, Number(req.query.offset) || 0)
  const logs = await getReportEmailLogs(limit, offset)
  res.json(logs)
})

// ---------------------------------------------------------------------------- Delivery failures (Super Admin)

const superAdminOnly = requireSuperAdmin('Only the Super Admin can see report email failures')

/**
 * Failed automated report emails (services/reportDelivery.ts): ?open=1 the ones not dismissed (the
 * popup), otherwise the latest 50. Only the Super Admin sees them.
 */
reportSharingRouter.get('/alerts', superAdminOnly, async (req, res) => {
  res.json(await listReportEmailAlerts({ open: req.query.open === '1' || req.query.open === 'true' }))
})

/** Opened (read) or acknowledged (dismissed: no longer shown as a popup). The record is kept. */
reportSharingRouter.post('/alerts/:id/read', superAdminOnly, async (req, res) => {
  res.json(await markReportEmailAlert(idParam(req), 'read', req.user!.id))
})
reportSharingRouter.post('/alerts/:id/dismiss', superAdminOnly, async (req, res) => {
  const row = await markReportEmailAlert(idParam(req), 'dismiss', req.user!.id)
  await audit(req, 'DISMISS_REPORT_EMAIL_ALERT', 'ReportEmailLog', row.logId)
  res.json(row)
})

/**
 * Retry Sending: the same email again, now, to the recipients it was not sent to. Only for a Failed
 * or Retrying email whose message is still kept; 409 when it is being sent or already sent.
 */
reportSharingRouter.post('/logs/:id/retry', superAdminOnly, async (req, res) => {
  const id = idParam(req)
  const result = await resendReportEmail(id, { manual: true })
  await audit(req, 'RETRY_REPORT_EMAIL', 'ReportEmailLog', id, { newValue: { status: result?.status, sent: result?.sent, failed: result?.failed.map((f) => f.email) } })
  res.json(result)
})

/** Preview randomly sampled checks for a given period and percentage */
reportSharingRouter.post('/sample-preview', sharingView, async (req, res) => {
  const parsed = samplePreviewSchema.safeParse(req.body)
  if (!parsed.success) {
    throw badRequest(parsed.error.issues.map((i) => i.message).join(', '))
  }

  const { periodFrom, periodTo } = period(parsed.data.periodFrom, parsed.data.periodTo)

  const sampling = await sampleEligibleChecks({
    periodFrom,
    periodTo,
    percentage: parsed.data.percentage,
    where: checkScopeWhere(await departmentScope(req.user!))
  })

  res.json({
    periodFrom,
    periodTo,
    percentage: parsed.data.percentage,
    eligibleTotal: sampling.eligibleTotal,
    sampleCount: sampling.checks.length,
    sampledCheckIds: sampling.sampledCheckIds,
    checks: sampling.checks.map((c) => ({
      id: c.id,
      code: c.code,
      submittedAt: c.submittedAt,
      scheduledAt: c.scheduledAt,
      itemCode: c.itemCode,
      jobNo: c.jobNo,
      machineName: c.machineName,
      machineCode: c.machineCode,
      workerName: c.workerName,
      status: c.status,
      result: c.result,
      photoCount: c.photos.length,
      videoCount: c.videos.length,
      hasException: !!c.exception,
      outsideLimitsCount: c.values.filter((v) => v.result === 'FAIL').length
    }))
  })
})

/** Manually trigger immediate report generation and email dispatch */
reportSharingRouter.post('/send-now', requireModule('reports', 'manage'), async (req, res) => {
  const parsed = sendNowSchema.safeParse(req.body)
  if (!parsed.success) {
    throw badRequest(parsed.error.issues.map((i) => i.message).join(', '))
  }

  const { periodFrom, periodTo } = period(parsed.data.periodFrom, parsed.data.periodTo)

  const settings = await getReportSharingSettings()

  try {
    const result = await executeManualReportRun({
      where: checkScopeWhere(await departmentScope(req.user!)),
      recipients: parsed.data.recipients,
      periodFrom,
      periodTo,
      percentage: parsed.data.percentage,
      customCheckIds: parsed.data.customCheckIds,
      customSubject: parsed.data.customSubject,
      sentById: req.user?.id,
      sentByName: req.user?.name,
      smtpConfig: {
        host: settings.smtpHost,
        port: settings.smtpPort,
        secure: settings.smtpSecure,
        user: settings.smtpUser,
        pass: settings.smtpPass,
        from: settings.smtpFrom
      }
    })

    await audit(req, 'SEND_REPORT_EMAIL', 'ReportSharing', null, {
      newValue: { recipients: parsed.data.recipients, periodFrom, periodTo, checks: result.checksCount, ok: result.success }
    })
    if (!result.success) {
      throw badRequest(result.error || 'Failed to dispatch report email.')
    }

    res.json(result)
  } catch (err: unknown) {
    if (err instanceof HttpError) throw err
    const msg = err instanceof Error ? err.message : String(err)
    throw badRequest(msg)
  }
})

/**
 * Report Sharing → "Resend today's report": the previous day's Daily Task Report with its Quality
 * Inspection Report PDF, again, to the configured recipients (services/dailyTaskReport.ts). Same right
 * as Manual send. The daily schedule is not changed.
 */
reportSharingRouter.post('/daily-report/resend', requireModule('reports', 'manage'), async (req, res) => {
  const result = await resendDailyTaskReport({ id: req.user?.id, name: req.user?.name })
  await audit(req, 'RESEND_DAILY_TASK_REPORT', 'ReportSharing', null, { newValue: { subject: result.subject, ok: result.success } })
  if (!result.success) throw badRequest(result.error || 'The daily report could not be sent.')
  res.json(result)
})

/** Stream Crystal Reports PDF directly in browser. A PDF is an export: it needs Export Reports too. */
reportSharingRouter.get('/preview-pdf', requireModule('reports', 'export'), async (req, res) => {
  const checkIds = z
    .string()
    .optional()
    .transform((v) => (v ? v.split(',').filter(Boolean) : []))
    .pipe(z.array(z.uuid('Invalid check id')).max(MAX_REPORT_CHECKS, `At most ${MAX_REPORT_CHECKS} checks per report`))
    .parse(req.query.checkIds)

  if (!checkIds.length) {
    throw badRequest('Please provide at least one check ID to generate the report.')
  }

  // A Manager previews only their department's checks.
  const scopeWhere = checkScopeWhere(await departmentScope(req.user!))
  const allowed = scopeWhere
    ? (await db.select({ id: qualityChecks.id }).from(qualityChecks).where(and(inArray(qualityChecks.id, checkIds), scopeWhere))).map((r) => r.id)
    : checkIds
  const checks = await getChecksForCrystalReport(allowed)
  if (!checks.length) {
    throw badRequest('No matching checks found for the requested IDs.')
  }

  const [row] = await db.select().from(settings).where(eq(settings.key, 'plant'))
  const val = (row?.value ?? {}) as { name?: string; code?: string }
  const companyName = val.name || 'Quality Monitoring System'
  const plantName = val.code || 'Plant 1'

  const now = new Date()
  const reportId = `QIR-PREVIEW-${dateKey(now).replace(/-/g, '')}-${String(Math.floor(1000 + Math.random() * 9000))}`

  const batchData: CrystalReportBatchData = {
    reportId,
    generatedAt: now,
    companyName,
    plantName,
    checks
  }

  const buffer = await renderCrystalReportPdf(batchData)

  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', `inline; filename="Quality_Inspection_Report_${reportId}.pdf"`)
  res.setHeader('Content-Length', buffer.length)
  res.send(buffer)
})
