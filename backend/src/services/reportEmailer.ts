import fs from 'node:fs'
import path from 'node:path'
import nodemailer from 'nodemailer'
import type { Attachment } from 'nodemailer/lib/mailer'
import { config } from '../config'
import type { CrystalReportCheck } from './crystalReportPdf'
import { formatDate, formatDateTime } from './reportData'
import { and, asc, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { departments, users } from '../db/schema'
import { workerPerformance } from './performance'

export interface SmtpConfig {
  host?: string | null
  port?: number | null
  secure?: boolean | null
  user?: string | null
  pass?: string | null
  from?: string | null
}

export interface SendReportEmailOptions {
  recipients: string[]
  subject?: string
  reportId: string
  periodFrom?: Date
  periodTo?: Date
  samplePercentage?: number
  totalEligible?: number
  checks: CrystalReportCheck[]
  pdfBuffer: Buffer
  smtpConfig?: SmtpConfig
}

/** A report email ready to send (services/reportDelivery.ts sends it and records the delivery). */
export interface BuiltReportMail {
  subject: string
  html: string
  attachments: Attachment[]
  videoCount: number
  pdfSizeBytes: number
}

/** Text from the database (worker-entered PO No., Item Code, names) made safe to put into the email HTML. */
const esc = (value: unknown) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')

/** Resolves effective SMTP settings from DB settings or process.env */
export function resolveSmtpConfig(custom?: SmtpConfig): {
  host: string
  port: number
  secure: boolean
  user: string
  pass: string
  from: string
} {
  const host = custom?.host || process.env.SMTP_HOST || 'smtp.gmail.com'
  const port = custom?.port || Number(process.env.SMTP_PORT) || 587
  const secure = custom?.secure ?? (process.env.SMTP_SECURE === 'true' || port === 465)
  const user = custom?.user || process.env.SMTP_USER || ''
  const pass = custom?.pass || process.env.SMTP_PASS || ''
  const from = custom?.from || process.env.SMTP_FROM || user || 'Quality Monitoring <quality@company.com>'

  return { host, port, secure, user, pass, from }
}

/** Creates a nodemailer transporter */
/**
 * Gmail (the configured mail server) and most others refuse a message over 25 MB once encoded, and
 * attachments grow by about a third when encoded. An email's files (PDF and videos) stay under this
 * raw size, so the email is accepted; videos that do not fit are listed in the email instead.
 */
export const EMAIL_FILES_BUDGET_BYTES = 17 * 1024 * 1024

/** A check video in a report email: attached, or listed because it did not fit. */
export interface EmailVideo {
  checkCode: string
  fileName: string
  sizeBytes: number
}

/**
 * The checks' videos (each check's own and its exception's) as attachments, in report order, up
 * to `budgetBytes` in total. A video that does not fit, or whose file is missing, is returned in
 * `skipped` so the email can say so instead of dropping it silently.
 */
export function videoAttachments(checks: CrystalReportCheck[], budgetBytes: number) {
  const attachments: Attachment[] = []
  const attached: EmailVideo[] = []
  const skipped: EmailVideo[] = []
  let used = 0
  for (const check of checks) {
    for (const vid of check.videos) {
      const fullPath = path.isAbsolute(vid.path) ? vid.path : path.resolve(config.uploadDir, vid.path)
      const item: EmailVideo = { checkCode: check.code, fileName: `${check.code}_${path.basename(vid.path)}`, sizeBytes: vid.sizeBytes }
      try {
        if (!fs.existsSync(fullPath)) {
          console.warn(`[Report email] Video ${vid.path} not found on disk; listed instead of attached.`)
          skipped.push(item)
          continue
        }
        item.sizeBytes = fs.statSync(fullPath).size
        if (used + item.sizeBytes > budgetBytes) {
          skipped.push(item)
          continue
        }
        attachments.push({ filename: item.fileName, path: fullPath, contentType: vid.mimeType || 'video/mp4' })
        used += item.sizeBytes
        attached.push(item)
      } catch (err) {
        console.error(`[Report email] Could not attach video ${vid.path}:`, err)
        skipped.push(item)
      }
    }
  }
  return { attachments, attached, skipped }
}

const mb = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MB`

/** The email's video section: what is attached, and what was too large for one email. */
export function videosHtml(attached: EmailVideo[], skipped: EmailVideo[]) {
  if (!attached.length && !skipped.length) return ''
  const list = (items: EmailVideo[]) =>
    items.map((v) => `<li style="margin: 2px 0;">${esc(v.checkCode)} &middot; ${esc(v.fileName)} (${mb(v.sizeBytes)})</li>`).join('')
  const attachedPart = attached.length
    ? `<strong>Inspection videos attached (${attached.length}):</strong><ul style="margin: 6px 0 0 18px; padding: 0;">${list(attached)}</ul>`
    : ''
  const skippedPart = skipped.length
    ? `<div style="margin-top: ${attached.length ? '8px' : '0'};"><strong>Not attached (${skipped.length}):</strong> too large to fit in one email. Open the check in the admin panel to watch ${skipped.length === 1 ? 'it' : 'them'}.<ul style="margin: 6px 0 0 18px; padding: 0;">${list(skipped)}</ul></div>`
    : ''
  return `
    <div style="margin-top: 12px; padding: 10px 14px; background-color: #eff6ff; border-left: 4px solid #2563eb; border-radius: 4px; color: #1e3a8a; font-size: 13px;">
      ${attachedPart}
      ${skippedPart}
    </div>`
}

export function createTransporter(custom?: SmtpConfig) {
  const resolved = resolveSmtpConfig(custom)
  if (!resolved.user || !resolved.pass) {
    throw new Error(
      'SMTP credentials are missing. Please configure SMTP User and Password in the Admin Email Settings or environment variables (SMTP_USER, SMTP_PASS).'
    )
  }

  return nodemailer.createTransport({
    host: resolved.host,
    port: resolved.port,
    secure: resolved.secure,
    auth: {
      user: resolved.user,
      pass: resolved.pass
    },
    // A mail server that does not answer is a (temporary) failure after this, not a scheduler that waits.
    connectionTimeout: 30_000,
    greetingTimeout: 30_000,
    // Long enough for an email with videos (up to ~23 MB encoded) on a slow plant line.
    socketTimeout: 300_000,
    // The server's certificate is checked, so the password cannot be read by a machine in between.
    // SMTP_ALLOW_SELF_SIGNED=1 accepts a company mail server's own certificate.
    tls: {
      rejectUnauthorized: process.env.SMTP_ALLOW_SELF_SIGNED !== '1'
    }
  })
}

/** Verifies SMTP connection */
export async function verifySmtpConnection(custom?: SmtpConfig): Promise<{ ok: boolean; message: string }> {
  try {
    const transporter = createTransporter(custom)
    await transporter.verify()
    return { ok: true, message: 'SMTP connection verified successfully.' }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    return { ok: false, message: `SMTP verification failed: ${msg}` }
  }
}

/** Builds a professional business HTML email body */
interface ScoreRow {
  name: string
  employeeId: string
  department: string | null
  assigned: number
  completed: number
  missed: number
  exceptions: number
  pending: number
  completionRate: number
  score: number
}

/**
 * Every worker's figures for the report period, with the same rules and score as the Performance
 * page (services/performance.ts): assigned = completed + missed + exceptions; pending checks are
 * still inside their window and not counted yet. Workers without checks are listed with zeros.
 */
export async function scoreSummary(from?: Date, to?: Date): Promise<ScoreRow[] | null> {
  if (!from || !to) return null
  const [{ workers }, people] = await Promise.all([
    workerPerformance({ from, to }),
    db
      .select({ id: users.id, name: users.name, employeeId: users.employeeId, isActive: users.isActive, department: departments.name })
      .from(users)
      .leftJoin(departments, eq(departments.id, users.departmentId))
      // Test accounts are never in a report email.
      .where(and(eq(users.role, 'WORKER'), eq(users.isTestAccount, false)))
      .orderBy(asc(users.name))
  ])
  const figures = new Map(workers.map((w) => [w.workerId, w]))
  return people
    // Active workers always; a disabled one only when they had checks in the period.
    .filter((p) => p.isActive || figures.has(p.id))
    .map((p) => {
      const w = figures.get(p.id)
      return {
        name: p.name,
        employeeId: p.employeeId,
        department: p.department,
        assigned: w?.assigned ?? 0,
        completed: w?.completed ?? 0,
        missed: w?.missed ?? 0,
        exceptions: w?.exceptions ?? 0,
        pending: w?.open ?? 0,
        completionRate: w?.completionRate ?? 100,
        score: w?.score ?? 0
      }
    })
    .sort((a, b) => a.score - b.score || b.assigned - a.assigned || a.name.localeCompare(b.name))
}

/** The all-users table at the top of the email; empty when the period is unknown or failed to load. */
export function scoreSummaryHtml(rows: ScoreRow[] | null, heading = 'ALL USERS: SCORE SUMMARY'): string {
  if (!rows) return ''
  const th = 'padding: 8px 10px; text-align: right;'
  const td = 'padding: 7px 10px; border-top: 1px solid #e2e8f0; text-align: right; font-variant-numeric: tabular-nums;'
  const body = rows.length
    ? rows
        .map(
          (r) => `
            <tr style="font-size: 12px; color: #1e293b;">
              <td style="${td} text-align: left;"><strong>${esc(r.name)}</strong></td>
              <td style="${td} text-align: left; font-family: monospace;">${esc(r.employeeId)}</td>
              <td style="${td} text-align: left;">${esc(r.department) || '—'}</td>
              <td style="${td}">${r.assigned}</td>
              <td style="${td}">${r.completed}</td>
              <td style="${td} color: ${r.missed ? '#dc2626' : '#1e293b'};">${r.missed}</td>
              <td style="${td}">${r.exceptions}</td>
              <td style="${td} color: #64748b;">${r.pending}</td>
              <td style="${td}">${r.assigned ? `${r.completionRate}%` : '—'}</td>
              <td style="${td} font-weight: 700; color: ${r.score < 0 ? '#dc2626' : '#16a34a'};">${r.score}</td>
            </tr>`
        )
        .join('')
    : `<tr><td colspan="10" style="${td} text-align: center; color: #64748b;">No workers found.</td></tr>`
  return `
    <!-- All-users score summary (services/performance.ts rules) -->
    <tr>
      <td style="padding: 24px 32px 0 32px;">
        <h3 style="font-size: 14px; font-weight: 700; color: #1e3a8a; margin: 0 0 8px 0;">${heading}</h3>
        <table width="100%" border="0" cellspacing="0" cellpadding="0" style="border: 1px solid #cbd5e1; border-collapse: collapse;">
          <thead>
            <tr style="background-color: #1e3a8a; color: #ffffff; font-size: 11px; font-weight: 700;">
              <th style="${th} text-align: left;">Employee</th>
              <th style="${th} text-align: left;">Employee ID</th>
              <th style="${th} text-align: left;">Department</th>
              <th style="${th}">Assigned</th>
              <th style="${th}">Completed</th>
              <th style="${th}">Missing</th>
              <th style="${th}">Exceptions</th>
              <th style="${th}">Pending</th>
              <th style="${th}">Completion</th>
              <th style="${th}">Score</th>
            </tr>
          </thead>
          <tbody>${body}</tbody>
        </table>
        <p style="margin: 6px 0 0 0; font-size: 11px; color: #64748b; line-height: 1.5;">
          Assigned = Completed + Missing + Exceptions (checks whose time is over). Pending checks are still open and not counted yet.
          Completion and Score follow the Performance page: (completed + exceptions) / assigned; Score = completion % − 100, so only missed checks lower it.
        </p>
      </td>
    </tr>`
}

export function buildEmailHtml(opts: SendReportEmailOptions, videoCount: number, summary: ScoreRow[] | null = null, skippedVideos: EmailVideo[] = []): string {
  const { checks, samplePercentage, totalEligible, periodFrom, periodTo, reportId } = opts

  const totalPassed = checks.filter((c) => c.status === 'COMPLETED' && !c.values.some((v) => v.result === 'FAIL')).length
  const totalDeviations = checks.filter((c) => c.values.some((v) => v.result === 'FAIL')).length
  const totalExceptions = checks.filter((c) => c.status === 'EXCEPTION').length
  const passRate = checks.length ? Math.round((totalPassed / checks.length) * 100) : 100

  const periodText =
    periodFrom && periodTo
      ? `${formatDateTime(periodFrom)} to ${formatDateTime(periodTo)}`
      : `Generated on ${formatDateTime(new Date())}`

  const tableRows = checks
    .slice(0, 50)
    .map((c, i) => {
      const hasFail = c.values.some((v) => v.result === 'FAIL')
      const statusColor = hasFail ? '#dc2626' : c.status === 'EXCEPTION' ? '#d97706' : '#16a34a'
      const statusText = hasFail ? 'LIMIT DEFECT' : c.status === 'EXCEPTION' ? 'EXCEPTION' : 'CONFORMING'
      const bg = i % 2 === 1 ? '#f8fafc' : '#ffffff'

      return `
      <tr style="background-color: ${bg}; border-bottom: 1px solid #e2e8f0; font-size: 12px;">
        <td style="padding: 8px 10px; font-weight: 600; color: #1e293b;">${esc(c.code)}</td>
        <td style="padding: 8px 10px; color: #334155;">${c.submittedAt ? formatDateTime(c.submittedAt) : '—'}</td>
        <td style="padding: 8px 10px; font-weight: 600; color: #1e3a8a;">${esc(c.itemCode || '—')}</td>
        <td style="padding: 8px 10px; color: #334155;">${esc(c.jobNo || '—')}</td>
        <td style="padding: 8px 10px; color: #334155;">${c.machineName ? `${esc(c.machineName)} (${esc(c.machineCode)})` : '—'}</td>
        <td style="padding: 8px 10px; color: #334155;">${esc(c.workerName)}</td>
        <td style="padding: 8px 10px; text-align: center;">
          <span style="display: inline-block; padding: 2px 8px; border-radius: 4px; font-size: 11px; font-weight: 700; color: ${statusColor}; background: #f1f5f9;">
            ${statusText}
          </span>
        </td>
        <td style="padding: 8px 10px; text-align: center; color: #64748b;">
          ${c.photos.length}P${c.videos.length ? ` · <strong style="color: #2563eb;">${c.videos.length}V</strong>` : ''}
        </td>
      </tr>
    `
    })
    .join('')

  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Quality Inspection Report</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; margin: 0; padding: 24px; background-color: #f1f5f9; color: #1e293b;">
  <table width="100%" border="0" cellspacing="0" cellpadding="0" style="max-width: 780px; margin: 0 auto; background-color: #ffffff; border-radius: 8px; overflow: hidden; border: 1px solid #cbd5e1; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05);">
    
    <!-- Corporate Header Banner -->
    <tr>
      <td style="background-color: #1e3a8a; padding: 24px 32px; color: #ffffff;">
        <table width="100%" border="0" cellspacing="0" cellpadding="0">
          <tr>
            <td>
              <h1 style="margin: 0; font-size: 20px; font-weight: 700; letter-spacing: 0.5px;">QUALITY INSPECTION REPORT</h1>
              <p style="margin: 4px 0 0 0; font-size: 13px; color: #93c5fd;">Automated Quality Verification & Compliance Record</p>
            </td>
            <td align="right" style="font-size: 12px; color: #bfdbfe;">
              <div><strong>Doc Ref:</strong> ${reportId}</div>
              <div><strong>Period:</strong> ${periodText}</div>
            </td>
          </tr>
        </table>
      </td>
    </tr>

${scoreSummaryHtml(summary)}

    <!-- Summary Metrics Card -->
    <tr>
      <td style="padding: 24px 32px 16px 32px;">
        <p style="margin: 0 0 16px 0; font-size: 14px; line-height: 1.5; color: #334155;">
          Dear Team,<br><br>
          Please find attached the official <strong>Crystal Reports-format Quality Inspection Report (PDF)</strong> covering 
          <strong>${checks.length} randomly selected checks</strong> (${samplePercentage ?? 20}% random sample of ${totalEligible ?? checks.length} eligible checks) 
          for the specified inspection interval.
        </p>

        <!-- KPI Grid -->
        <table width="100%" border="0" cellspacing="8" cellpadding="0" style="margin-bottom: 20px;">
          <tr>
            <td width="25%" style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 12px; text-align: center;">
              <div style="font-size: 11px; font-weight: 600; color: #64748b; text-transform: uppercase;">Sampled Checks</div>
              <div style="font-size: 22px; font-weight: 700; color: #1e3a8a; margin: 4px 0;">${checks.length}</div>
              <div style="font-size: 11px; color: #64748b;">${samplePercentage ?? 20}% Sample Rate</div>
            </td>
            <td width="25%" style="background-color: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 6px; padding: 12px; text-align: center;">
              <div style="font-size: 11px; font-weight: 600; color: #166534; text-transform: uppercase;">Conforming</div>
              <div style="font-size: 22px; font-weight: 700; color: #16a34a; margin: 4px 0;">${totalPassed}</div>
              <div style="font-size: 11px; color: #166534;">${passRate}% Pass Rate</div>
            </td>
            <td width="25%" style="background-color: ${totalDeviations ? '#fef2f2' : '#f8fafc'}; border: 1px solid ${totalDeviations ? '#fecaca' : '#e2e8f0'}; border-radius: 6px; padding: 12px; text-align: center;">
              <div style="font-size: 11px; font-weight: 600; color: ${totalDeviations ? '#991b1b' : '#64748b'}; text-transform: uppercase;">Outside Limits</div>
              <div style="font-size: 22px; font-weight: 700; color: ${totalDeviations ? '#dc2626' : '#64748b'}; margin: 4px 0;">${totalDeviations}</div>
              <div style="font-size: 11px; color: ${totalDeviations ? '#991b1b' : '#64748b'};">${totalDeviations ? 'Action Needed' : 'Zero Defects'}</div>
            </td>
            <td width="25%" style="background-color: #eff6ff; border: 1px solid #bfdbfe; border-radius: 6px; padding: 12px; text-align: center;">
              <div style="font-size: 11px; font-weight: 600; color: #1e40af; text-transform: uppercase;">Video Recordings</div>
              <div style="font-size: 22px; font-weight: 700; color: #2563eb; margin: 4px 0;">${videoCount}</div>
              <div style="font-size: 11px; color: #1e40af;">Attached to Email</div>
            </td>
          </tr>
        </table>

        ${
          videoCount > 0
            ? `
          <div style="background-color: #eff6ff; border-left: 4px solid #2563eb; padding: 12px 16px; border-radius: 4px; margin-bottom: 20px; font-size: 13px; color: #1e3a8a;">
            <strong>📹 Video Attachments:</strong> ${videoCount} inspection video file(s) are attached directly to this email for full-resolution playback.
          </div>
        `
            : ''
        }
        ${skippedVideos.length ? videosHtml([], skippedVideos) : ''}

        <!-- Tabular Overview of Sampled Checks -->
        <h3 style="font-size: 14px; font-weight: 700; color: #1e3a8a; margin: 16px 0 8px 0;">INSPECTION BATCH OVERVIEW</h3>
        <table width="100%" border="0" cellspacing="0" cellpadding="0" style="border: 1px solid #cbd5e1; border-radius: 4px; overflow: hidden; border-collapse: collapse;">
          <thead>
            <tr style="background-color: #1e3a8a; color: #ffffff; font-size: 11px; font-weight: 700; text-align: left;">
              <th style="padding: 8px 10px;">Check ID</th>
              <th style="padding: 8px 10px;">Date / Time</th>
              <th style="padding: 8px 10px;">Item Code</th>
              <th style="padding: 8px 10px;">PO No.</th>
              <th style="padding: 8px 10px;">Machine</th>
              <th style="padding: 8px 10px;">Worker</th>
              <th style="padding: 8px 10px; text-align: center;">Status</th>
              <th style="padding: 8px 10px; text-align: center;">Media</th>
            </tr>
          </thead>
          <tbody>
            ${tableRows}
          </tbody>
        </table>

        ${
          checks.length > 50
            ? `<p style="font-size: 12px; color: #64748b; font-style: italic; margin-top: 8px;">(Displaying first 50 checks. Please see attached PDF for all ${checks.length} complete inspection sheets.)</p>`
            : ''
        }

      </td>
    </tr>

    <!-- Footer -->
    <tr>
      <td style="background-color: #f8fafc; border-top: 1px solid #e2e8f0; padding: 16px 32px; font-size: 11px; color: #64748b;">
        <table width="100%" border="0" cellspacing="0" cellpadding="0">
          <tr>
            <td>
              Quality Monitoring System &bull; Confidential Inspection Document<br>
              Generated on ${formatDateTime(new Date())}
            </td>
            <td align="right">
              &copy; ${new Date().getFullYear()} Quality Assurance Department
            </td>
          </tr>
        </table>
      </td>
    </tr>

  </table>
</body>
</html>
`
}

/** Builds the Quality Inspection Report email: the PDF, any check videos (within the size limit) and the HTML body. */
export async function buildReportMail(options: SendReportEmailOptions): Promise<BuiltReportMail> {
  const { subject, reportId, pdfBuffer, checks } = options
  const attachments: Attachment[] = [
    {
      filename: `Quality_Inspection_Report_${reportId}.pdf`,
      content: pdfBuffer,
      contentType: 'application/pdf'
    }
  ]

  // The checks' videos, as many as fit in one email after the PDF; the rest are listed in the body.
  const videos = videoAttachments(checks, EMAIL_FILES_BUDGET_BYTES - pdfBuffer.length)
  attachments.push(...videos.attachments)
  const videoCount = videos.attached.length

  const emailSubject =
    subject ||
    `Quality Inspection Report - ${checks.length} Check${checks.length === 1 ? '' : 's'} (${options.samplePercentage ?? 20}% Sample) - ${formatDate(new Date())}`

  // The all-users summary must never stop the email: without it the rest is sent as before.
  const summary = await scoreSummary(options.periodFrom, options.periodTo).catch((err) => {
    console.error('[Report email] Score summary failed:', err)
    return null
  })
  const html = buildEmailHtml(options, videoCount, summary, videos.skipped)
  return { subject: emailSubject, html, attachments, videoCount, pdfSizeBytes: pdfBuffer.length }
}
