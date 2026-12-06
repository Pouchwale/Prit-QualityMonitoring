/**
 * Sends one server alert mail (used by watchdog.ps1 when the server goes down or comes back).
 * Uses the same SMTP settings as the report emails (backend/.env). Runs on its own, so it works
 * while the server itself is down.
 *
 *   npx tsx scripts/send-alert.mts "subject" "body"
 */
import { createTransporter, resolveSmtpConfig } from '../src/services/reportEmailer'

const [subject = 'Quality server alert', body = ''] = process.argv.slice(2)
const to = process.env.ALERT_EMAIL || 'ai@pouchwale.com'
const cfg = resolveSmtpConfig()
try {
  await createTransporter().sendMail({ from: cfg.from || cfg.user, to, subject, text: body })
  console.log(`alert sent to ${to}`)
} catch (err) {
  console.error('alert not sent:', err instanceof Error ? err.message : err)
  process.exitCode = 1
}
