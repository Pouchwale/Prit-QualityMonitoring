import React, { useState } from 'react'
import { AlertTriangle, ArrowLeft, Camera, Clock3, ListChecks, Printer, RefreshCw, Trash2, Undo2, Wrench, XCircle } from 'lucide-react'
import type { MediaFile, QualityCheck } from '../../types'
import { mediaUrl } from '../../lib/api'
import { useApi } from '../../lib/useApi'
import { useAuth } from '../../lib/auth'
import { PARAMETER_TYPE_LABEL, formatClock, formatDate, formatDateKey, formatDateTime, formatTime, RESULT_HINT, RESULT_LABEL } from '../../lib/format'
import { Button } from '../../components/common/Button'
import { DataState } from '../../components/common/DataState'
import { CheckStatusBadge, StatusBadge } from '../../components/common/StatusBadge'
import { EvidenceViewer } from '../../components/common/EvidenceViewer'
import { DeleteRecordsModal } from '../../components/common/DeleteRecordsModal'
import { useToast } from '../../components/common/Toast'
import { useDeletePermissions } from '../../lib/deletePermissions'
import { Card, CardHeader, EmptyState } from '../../components/ui/Card'
import { MoreMenu } from '../../components/ui/MoreMenu'
import { MarkMissedModal, canMarkMissed, canUndoMissed } from './MarkMissedModal'

interface QualityCheckDetailPageProps {
  checkId: string
  onBack: () => void
}

/**
 * Evidence grouped the way the worker captured it: one group per parameter (in form order),
 * then the overall check evidence (media with no parameter, including older checks).
 */
function evidenceGroups(check: QualityCheck): { key: string; label?: string; media: MediaFile[] }[] {
  // A reading's own photos and videos sit beside that reading; only the rest is listed here.
  const groups: { key: string; label?: string; media: MediaFile[] }[] = []
  for (const v of check.values) if (v.parameterId) groups.push({ key: v.parameterId, media: [] })
  const overall = check.media.filter((m) => !m.parameterId)
  // Evidence of a parameter that is no longer on the form still belongs somewhere.
  const grouped = new Set(groups.map((g) => g.key))
  for (const m of check.media) {
    if (!m.parameterId || grouped.has(m.parameterId)) continue
    grouped.add(m.parameterId)
    groups.push({ key: m.parameterId, label: 'Removed parameter', media: check.media.filter((x) => x.parameterId === m.parameterId) })
  }
  if (overall.length > 0) groups.push({ key: 'overall', label: 'Whole check', media: overall })
  return groups.filter((g) => g.media.length > 0)
}

/** The one-line answer at the top of the page, and its colours. */
function verdictOf(check: QualityCheck, failCount: number): { title: string; cls: string } {
  if (check.notNeeded) return { title: 'Not applicable: not counted', cls: 'bg-subtle text-ink' }
  if (check.status === 'EXCUSED') return { title: 'Excused', cls: 'bg-subtle text-ink' }
  if (check.status === 'MISSED') return { title: 'Missed', cls: 'bg-pw-ink text-white' }
  if (failCount > 0) return { title: `${failCount} ${failCount === 1 ? 'reading' : 'readings'} outside limits`, cls: 'bg-pw-pink text-white' }
  if (check.status === 'EXCEPTION' || check.result === 'EXCEPTION') return { title: 'Exception raised', cls: 'bg-pw-yellow text-ink' }
  if (check.status === 'COMPLETED') return { title: 'All readings passed', cls: 'bg-success text-white' }
  if (check.status === 'IN_PROGRESS') return { title: 'In progress', cls: 'bg-surface text-ink' }
  if (check.status === 'DUE') return { title: 'Due now', cls: 'bg-surface text-ink' }
  return { title: 'Not due yet', cls: 'bg-surface text-ink' }
}

/** "on time" or "late by 12 min", against the end of the check's window. */
function timingOf(check: QualityCheck): { text: string; late: boolean } | null {
  if (!check.submittedAt || !check.windowEndsAt) return null
  const late = Math.round((Date.parse(check.submittedAt) - Date.parse(check.windowEndsAt)) / 60_000)
  return late > 0 ? { text: `late by ${late} min`, late: true } : { text: 'on time', late: false }
}

export const QualityCheckDetailPage: React.FC<QualityCheckDetailPageProps> = ({ checkId, onBack }) => {
  const { data: check, error, loading, reload } = useApi<QualityCheck>(`/api/quality-checks/${checkId}`)
  // Permanent delete: needs Delete Checks (checked again by the server).
  const canDeleteChecks = useDeletePermissions().DELETE_CHECKS
  // Printing is an export: it needs Quality Checks export.
  const { can, isSuperAdmin } = useAuth()
  const canExport = can('checks', 'export')
  const [marking, setMarking] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const notify = useToast()

  const itemCode = check ? (check.itemCode ?? check.job?.itemCode ?? null) : null
  const jobNo = check ? (check.jobNo ?? check.job?.jobNo ?? null) : null
  const naCount = check?.values.filter((v) => v.notApplicable).length ?? 0
  const failCount = check?.values.filter((v) => !v.notApplicable && v.result === 'FAIL').length ?? 0

  const verdict = check ? verdictOf(check, failCount) : null
  const timing = check ? timingOf(check) : null
  // Readings outside limits first, then the rest in form order.
  const readings = check ? [...check.values].sort((x, y) => Number(y.result === 'FAIL' && !y.notApplicable) - Number(x.result === 'FAIL' && !x.notApplicable)) : []
  const sentBy = check ? (check.submittedByName ?? check.workerName) : ''

  return (
    <div className="space-y-4 max-w-5xl">
      <div className="no-print flex items-center gap-2">
        <Button size="sm" variant="ghost" onClick={onBack} icon={<ArrowLeft className="w-3.5 h-3.5" />} className="-ml-2">
          Back
        </Button>
        {check && <span className="ml-auto text-[12.5px] font-mono text-ink-muted">{check.code}</span>}
      </div>
      <MarkMissedModal
        check={marking ? check : null}
        onClose={() => setMarking(false)}
        onSaved={(undone) => {
          setMarking(false)
          notify('success', undone ? 'Missed undone' : 'Marked as missed', 'The worker has been told. Recorded in the audit log.')
          reload()
        }}
      />
      <DeleteRecordsModal
        type={deleting ? 'checks' : null}
        ids={[checkId]}
        onClose={() => setDeleting(false)}
        onDeleted={(r) => {
          notify('success', 'Check deleted', `${r.filesRemoved} evidence file${r.filesRemoved === 1 ? '' : 's'} removed. Recorded in the audit log.`)
          onBack()
        }}
      />

      <DataState loading={loading} error={error} onRetry={reload} empty={check === null ? undefined : false}>
        {check && verdict && (
          <>
            {/* Print-only heading */}
            <div className="hidden print:block border-b border-ink pb-2">
              <h2 className="text-base font-bold uppercase">Quality Check Record</h2>
              <p className="text-[13px] font-mono">
                {check.code} · {check.status}
                {check.result ? ` · Result: ${RESULT_LABEL[check.result]}` : ''} · printed {formatDateTime(new Date().toISOString())}
              </p>
            </div>

            {/* The answer first: did it pass, and one plain line on what it was. */}
            <section className={`rounded-xl border-2 border-line-strong shadow-[4px_4px_0_0_var(--color-pw-ink)] px-5 py-4 printable-card ${verdict.cls}`} aria-label="Result">
              <div className="flex flex-wrap items-start gap-3">
                <div className="min-w-0 flex-1">
                  <h1 className="font-display uppercase text-[28px] sm:text-[38px] leading-none">{verdict.title}</h1>
                  <p className="mt-2 text-[15px] font-bold">
                    {[
                      `${check.activityName} on ${check.machineName ?? 'no machine'} by ${sentBy}`,
                      formatDateTime(check.submittedAt ?? check.scheduledAt),
                      jobNo ? `PO ${jobNo}` : null
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                </div>
                <div className="no-print flex items-center gap-2">
                  {canExport && (
                    <Button size="sm" variant="outline" onClick={() => window.print()} icon={<Printer className="w-3.5 h-3.5" />}>
                      Print
                    </Button>
                  )}
                  <MoreMenu
                    label="More actions for this check"
                    items={[
                      { label: 'Refresh', icon: <RefreshCw />, onClick: () => reload() },
                      isSuperAdmin && canMarkMissed(check) && { label: 'Mark as missed', icon: <XCircle />, onClick: () => setMarking(true) },
                      isSuperAdmin && canUndoMissed(check) && { label: 'Undo missed', icon: <Undo2 />, onClick: () => setMarking(true) },
                      canDeleteChecks && { label: 'Delete', icon: <Trash2 />, tone: 'danger' as const, onClick: () => setDeleting(true) }
                    ]}
                  />
                </div>
              </div>
            </section>

            {/* What happened: missed, excused or an exception, right under the answer. */}
            {check.markedMissed && (
              <Card className="printable-card overflow-hidden">
                <CardHeader
                  icon={<XCircle className="w-4 h-4 text-missed" />}
                  title="Marked as missed"
                  subtitle={`Was ${RESULT_LABEL[check.markedMissed.fromStatus]} · counts as missed in the worker's score`}
                  actions={<CheckStatusBadge status="MISSED" size="sm" />}
                  className="bg-missed-bg/40"
                />
                <dl className="grid grid-cols-2 md:grid-cols-4 gap-x-4 gap-y-3.5 p-4">
                  <Info label="Reason" value={check.markedMissed.reason} className="col-span-2" multiline />
                  <Info label="Marked by" value={check.markedMissed.byName} detail={formatDateTime(check.markedMissed.at)} className="col-span-2" />
                </dl>
              </Card>
            )}

            {check.leaveExcuse && (
              <Card className="printable-card overflow-hidden">
                <CardHeader
                  icon={<Clock3 className="w-4 h-4" />}
                  title={`Excused: ${check.leaveExcuse.typeName}`}
                  subtitle="Approved by the manager · not counted in the worker's score"
                  actions={<CheckStatusBadge status="EXCUSED" size="sm" />}
                  className="bg-subtle/70"
                />
                <dl className="grid grid-cols-2 md:grid-cols-4 gap-x-4 gap-y-3.5 p-4">
                  <Info label="Date" value={formatDateKey(check.leaveExcuse.date)} />
                  {check.leaveExcuse.requestedTime && <Info label={check.leaveExcuse.kind === 'LATE_ENTRY' ? 'Arrival time' : 'Leaving time'} value={formatClock(check.leaveExcuse.requestedTime)} />}
                  <Info label="Approved by" value={check.leaveExcuse.decidedByName ? `${check.leaveExcuse.decidedByName}, ${formatDateTime(check.leaveExcuse.decidedAt)}` : null} className="col-span-2" />
                  <Info label="Worker's reason" value={check.leaveExcuse.reason} className="col-span-2" multiline />
                  <Info label="Approval remarks" value={check.leaveExcuse.decisionComment} className="col-span-2" multiline />
                </dl>
              </Card>
            )}

            {check.breakdown && (
              <Card className="printable-card overflow-hidden">
                <CardHeader
                  icon={<Wrench className="w-4 h-4" />}
                  title={check.breakdown.kind === 'MAINTENANCE' ? 'Excused: machine maintenance' : 'Excused: machine breakdown'}
                  subtitle={`${check.breakdown.code} · not counted in the worker's score`}
                  actions={<CheckStatusBadge status="EXCUSED" size="sm" />}
                  className="bg-subtle/70"
                />
                <dl className="grid grid-cols-2 md:grid-cols-4 gap-x-4 gap-y-3.5 p-4">
                  <Info label={check.breakdown.kind === 'MAINTENANCE' ? 'Work' : 'Breakdown reason'} value={check.breakdown.reason} className="col-span-2" />
                  <Info label="Period" value={`${formatDateTime(check.breakdown.startedAt)} → ${formatDateTime(check.breakdown.endsAt)}`} className="col-span-2" />
                  <Info label="Approved by" value={check.breakdown.decidedByName ? `${check.breakdown.decidedByName}, ${formatDateTime(check.breakdown.decidedAt)}` : null} className="col-span-2" />
                  <Info label="Approval reason" value={check.breakdown.decisionComment} className="col-span-2" multiline />
                  {check.breakdown.remark && <Info label="Worker remark" value={check.breakdown.remark} className="col-span-4" multiline />}
                </dl>
                {check.breakdown.photoUrl && (
                  <div className="px-4 pb-4">
                    <div className="text-[12.5px] font-semibold uppercase tracking-[0.06em] text-ink-muted mb-1.5">Machine photo</div>
                    <a href={mediaUrl(check.breakdown.photoUrl)} target="_blank" rel="noreferrer" className="block w-fit" title="Open the photo full size">
                      <img src={mediaUrl(check.breakdown.photoUrl)} alt="Machine photo" className="max-h-56 max-w-full rounded-md ring-2 ring-line object-contain bg-subtle" />
                    </a>
                  </div>
                )}
              </Card>
            )}

            {check.exception && (
              <Card className="printable-card overflow-hidden !bg-pw-yellow">
                <div className="flex flex-wrap items-start gap-3 p-4">
                  <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5" aria-hidden />
                  <div className="min-w-0 flex-1">
                    <h2 className="text-[16px] font-extrabold text-ink">Exception: {check.exception.reason}</h2>
                    <p className="mt-0.5 text-[13.5px] font-semibold text-ink">
                      {[
                        check.exception.remark ? `“${check.exception.remark}”` : null,
                        check.exception.reading ? `${check.exception.result ? 'Result' : 'Reading'} ${check.exception.reading}` : null,
                        `raised ${formatDateTime(check.exception.createdAt)}`
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  </div>
                </div>
                {check.exception.media.length > 0 && (
                  <div className="px-4 pb-4">
                    <EvidenceViewer media={check.exception.media} workerName={sentBy} />
                  </div>
                )}
              </Card>
            )}

            {/* The facts, in one quiet block: small labels, bold values. */}
            <Card className="printable-card">
              <dl className="grid grid-cols-2 md:grid-cols-3 gap-x-6 gap-y-4 p-4">
                <Fact label="Machine" value={check.machineName ?? 'No machine'} detail={[check.machineCode, check.departmentName].filter(Boolean).join(' · ')} />
                <Fact label="Check type" value={check.activityName} detail={check.shiftName ? `Shift ${check.shiftName}` : null} />
                <Fact label="Worker" value={check.workerName} detail={check.workerEmployeeId} />
                <Fact label="PO No. / Item Code" value={jobNo} detail={itemCode ? `Item ${itemCode}` : null} mono />
                <Fact label="Due" value={`${formatTime(check.scheduledAt)} to ${formatTime(check.windowEndsAt)}`} detail={formatDate(check.scheduledAt)} />
                <div className="min-w-0">
                  <dt className="text-[11.5px] font-extrabold uppercase tracking-[0.06em] text-ink-muted">Sent</dt>
                  <dd className="mt-0.5 flex items-center gap-2 text-[15px] font-bold text-ink tabular-nums">
                    {check.submittedAt ? formatTime(check.submittedAt) : <span className="text-ink-faint">Not sent</span>}
                    {timing && (
                      <span className={`px-2 py-0.5 rounded-full border-2 border-line-strong text-[11.5px] font-extrabold ${timing.late ? 'bg-pw-pink text-white' : 'bg-success text-white'}`}>{timing.text}</span>
                    )}
                  </dd>
                  {check.submittedByName && check.submittedByName !== check.workerName && <dd className="text-[12.5px] text-ink-muted truncate">by {check.submittedByName}</dd>}
                </div>
              </dl>
              <details className="border-t-2 border-line px-4 py-2.5">
                <summary className="cursor-pointer text-[13px] font-extrabold text-ink-muted">More details</summary>
                <dl className="grid grid-cols-2 md:grid-cols-3 gap-x-6 gap-y-3 pt-3">
                  <Info label="Check code" value={check.code} />
                  <Info label="Started from" value={check.submissionType ? (check.submissionType === 'MANUAL' ? 'The worker app' : 'A due notification') : 'Not submitted'} />
                  <Info label="Submitted by" value={check.submittedByName} detail={check.submittedByEmployeeId} />
                  <Info label="Device" value={check.deviceInfo} className="col-span-2 md:col-span-3" />
                </dl>
              </details>
            </Card>

            {/* Each reading with its own photos; outside limits first. */}
            <Card className="overflow-hidden printable-card">
              <CardHeader
                icon={<ListChecks className="w-4 h-4" />}
                title="Readings"
                subtitle={[
                  `${check.values.length} ${check.values.length === 1 ? 'parameter' : 'parameters'}`,
                  failCount > 0 ? `${failCount} outside limits` : null,
                  naCount > 0 ? `${naCount} not applicable` : null
                ]
                  .filter(Boolean)
                  .join(' · ')}
                info={`Values entered by the worker against the configured acceptance rules. Not applicable parameters are never counted as a failure. ${RESULT_HINT}`}
              />
              {readings.length === 0 ? (
                <EmptyState icon={<ListChecks className="w-5 h-5" />} title="No parameter values were submitted for this check." compact />
              ) : (
                <ul className="p-3 space-y-2">
                  {readings.map((v, i) => {
                    const evidence = v.parameterId ? check.media.filter((m) => m.parameterId === v.parameterId) : []
                    const bad = v.result === 'FAIL' && !v.notApplicable
                    const hasValue = v.value !== null && v.value !== ''
                    return (
                      <li key={v.parameterId ?? i} className={`flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border-2 border-line-strong px-3.5 py-2.5 ${bad ? 'bg-missed-bg' : 'bg-surface'}`}>
                        <div className="min-w-[160px] flex-1">
                          <div className="font-bold text-ink">{v.parameterName}</div>
                          <div className="text-[12.5px] text-ink-muted">
                            {v.notApplicable
                              ? [v.naReason ?? 'No reason given', v.naRemark].filter(Boolean).join(' · ')
                              : v.rule
                                ? `Limit ${v.rule}`
                                : PARAMETER_TYPE_LABEL[v.parameterType]}
                          </div>
                        </div>
                        {!v.notApplicable && hasValue && (
                          <span className="font-display text-[22px] leading-none tabular-nums text-ink">
                            {v.value}
                            {v.unit && <span className="ml-1 text-[14px] font-sans font-bold text-ink-muted">{v.unit}</span>}
                          </span>
                        )}
                        {v.notApplicable ? (
                          <span className="inline-flex items-center h-6 px-2 rounded-full border-2 border-line-strong bg-surface text-[12px] font-bold text-ink-muted">Not applicable</span>
                        ) : hasValue ? (
                          <StatusBadge status={v.result} size="sm" />
                        ) : (
                          <span className="text-ink-faint">—</span>
                        )}
                        {evidence.length > 0 && <EvidenceViewer media={evidence} compact />}
                      </li>
                    )
                  })}
                </ul>
              )}
            </Card>

            {/* Photos and videos of the whole check (and of parameters no longer on the form). */}
            <Card className="printable-card">
              <CardHeader icon={<Camera className="w-4 h-4" />} title="Whole check photos" subtitle={check.media.length > 0 ? `${check.media.length} ${check.media.length === 1 ? 'file' : 'files'} in all · captured live in the app` : 'Nothing attached'} />
              <div className="p-4 space-y-3">
                {evidenceGroups(check).length === 0 ? (
                  <p className="text-[13.5px] text-ink-muted">{check.media.length > 0 ? 'Every photo is shown beside its reading above.' : 'No photos or videos.'}</p>
                ) : (
                  evidenceGroups(check).map((group) => (
                    <EvidenceViewer key={group.key} label={group.label} media={group.media} workerName={sentBy} deviceInfo={check.deviceInfo} />
                  ))
                )}
              </div>
            </Card>
          </>
        )}
      </DataState>
    </div>
  )
}

/** One fact of the quiet block: a small grey label, the value in bold, a muted detail line. */
const Fact: React.FC<{ label: string; value: string | null | undefined; detail?: string | null; mono?: boolean }> = ({ label, value, detail, mono }) => (
  <div className="min-w-0">
    <dt className="text-[11.5px] font-extrabold uppercase tracking-[0.06em] text-ink-muted">{label}</dt>
    <dd className={`mt-0.5 text-[15px] font-bold truncate ${value ? 'text-ink' : 'text-ink-faint'} ${mono ? 'font-mono' : ''}`} title={value ?? undefined}>
      {value || '—'}
    </dd>
    {detail && <dd className={`text-[12.5px] text-ink-muted truncate ${mono ? 'font-mono' : ''}`}>{detail}</dd>}
  </div>
)

const Info: React.FC<{
  label: string
  value: string | null | undefined
  detail?: string | null
  multiline?: boolean
  className?: string
}> = ({ label, value, detail, multiline, className = '' }) => (
  <div className={`min-w-0 ${className}`}>
    <dt className="text-[13px] text-ink-muted">{label}</dt>
    <dd
      className={`mt-0.5 text-[14.5px] font-medium tabular-nums ${value ? 'text-ink' : 'text-ink-faint'} ${multiline ? 'whitespace-pre-wrap' : 'truncate'}`}
      title={multiline ? undefined : (value ?? undefined)}
    >
      {value || '—'}
    </dd>
    {detail && <dd className="text-[13px] text-ink-muted truncate">{detail}</dd>}
  </div>
)
