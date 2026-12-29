import React, { useState } from 'react'
import { FileDown } from 'lucide-react'
import { download, errorText } from '../../lib/api'
import { useAuth } from '../../lib/auth'
import { Button } from './Button'
import { useToast } from './Toast'

type Query = Record<string, string | number | boolean | null | undefined>

/**
 * "Download Report": the formatted Quality Monitoring Report PDF (the same as Reports → Download PDF)
 * for the dates and filters on screen. Shown to users with Reports export, and to HODs, who may
 * download this report of what they already see (the server checks the same).
 */
export const DownloadReportButton: React.FC<{ query: Query; from: string; to: string }> = ({ query, from, to }) => {
  const { user, can } = useAuth()
  const notify = useToast()
  const [busy, setBusy] = useState(false)
  if (!(user?.role === 'HOD' || can('reports', 'export'))) return null
  const run = async () => {
    setBusy(true)
    try {
      const name = await download('/api/reports/quality-monitoring.pdf', { ...query, from, to }, `QMR-${from.replace(/-/g, '')}-${to.replace(/-/g, '')}.pdf`)
      notify('success', 'Report downloaded', name)
    } catch (err) {
      notify('error', 'Could not create the report', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Button size="sm" variant="outline" onClick={run} loading={busy} icon={<FileDown className="w-3.5 h-3.5" />} aria-label="Download Report" title="Download Report">
      <span className="hidden lg:inline">Download Report</span>
    </Button>
  )
}
