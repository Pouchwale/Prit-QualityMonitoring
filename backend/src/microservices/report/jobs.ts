import { executeAutomatedReportRun } from '../../services/automatedReports'
import { executeDailyTaskReport } from '../../services/dailyTaskReport'
import { processReportEmailRetries } from '../../services/reportDelivery'

/**
 * The scheduled report emails, once a minute: automated report runs, the daily task report and
 * retries of emails that failed for a passing reason. Each builds a PDF, so they run in the report
 * service (or in the API when it runs alone). Each has its own try: one failing never stops the rest.
 */
export async function runReportJobs() {
  await executeAutomatedReportRun().catch((err) => console.error('[Automated reports] failed', err))
  await executeDailyTaskReport().catch((err) => console.error('[Daily task report] failed', err))
  await processReportEmailRetries().catch((err) => console.error('[Report email retries] failed', err))
}
