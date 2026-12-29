import React, { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, CheckCircle2, ClipboardCheck, Clock, Download, Layers, Eye, FlaskConical, Pencil, RefreshCw, SearchX, SlidersHorizontal, Trash2, Undo2, XCircle } from 'lucide-react'
import type { CheckResult, QualityCheck } from '../../types'
import { useApi } from '../../lib/useApi'
import { usePhone } from '../../lib/usePhone'
import { splitList, usePersistentState, usePersistentString } from '../../lib/usePersistentState'
import { useAuth, useCan } from '../../lib/auth'
import { CreateTestCheckModal } from './CreateTestCheckModal'
import { EditCheckModal } from './EditCheckModal'
import { MarkMissedModal, canMarkMissed, canUndoMissed } from './MarkMissedModal'
import { api, mediaUrl, type Page } from '../../lib/api'
import { CHECK_STATUSES, RESULT_HINT, RESULT_LABEL, addDaysKey, checkStatusLabel, dateKey, downloadCsv, formatDateKey, formatDateTime, formatTime } from '../../lib/format'
import { Button } from '../../components/common/Button'
import { DownloadReportButton } from '../../components/common/DownloadReportButton'
import { PageHeader } from '../../components/common/PageHeader'
import { DataState, TruncatedNotice } from '../../components/common/DataState'
import { CheckStatusBadge } from '../../components/common/StatusBadge'
import { Card, EmptyState, InfoTip } from '../../components/ui/Card'
import { StatCard, type StatTone } from '../../components/ui/StatCard'
import { MoreMenu } from '../../components/ui/MoreMenu'
import { Chips, ResultCount, SearchInput, Toolbar, ToolbarSpacer } from '../../components/ui/Toolbar'
import { Pagination, usePagination } from '../../components/ui/Pagination'
import { FilterBar, matchesValueFilter, type MonitoringFilters } from '../../components/common/FilterBar'
import { DeleteRecordsModal } from '../../components/common/DeleteRecordsModal'
import { BulkDeleteBar, RowCheckbox, useSelection } from '../../components/common/BulkSelection'
import { useToast } from '../../components/common/Toast'
import { useDeletePermissions } from '../../lib/deletePermissions'

/** The "Open" pill is a status filter of its own: every check not Completed / Missed / Exception yet. */
const OPEN = 'OPEN'

const STATUS_DOT: Record<string, string> = {
  COMPLETED: 'bg-[var(--color-chart-completed)]',
  MISSED: 'bg-[var(--color-chart-missed)]',
  EXCEPTION: 'bg-[var(--color-chart-exception)]'
}

const defaultFilters = (): MonitoringFilters => {
  const today = dateKey()
  return { from: today, to: today, shiftId: '', machineId: '', workerId: '', activityId: '', departmentId: '', status: '', value: '', module: '' }
}

const workerLabel = (c: QualityCheck) => c.submittedByName ?? c.workerName ?? '—'

const reading = (v: QualityCheck['values'][number]) => `${v.parameterName}=${v.value ?? ''}${v.unit ? ` ${v.unit}` : ''}`

// Readings and their within/outside-limits result are separate recorded data, not the check Result.
const valueText = (c: QualityCheck) =>
  c.values
    .map((v) =>
      v.notApplicable
        ? `${v.parameterName}=not applicable (${v.naReason ?? 'no reason'})`
        : `${reading(v)} (${v.result === 'PASS' ? 'within limits' : v.result === 'FAIL' ? 'outside limits' : 'no limit'})`
    )
    .join('; ')

const outsideLimitsText = (c: QualityCheck) => c.values.filter((v) => v.result === 'FAIL').map(reading).join('; ')

/** Parameters the worker marked Not Applicable, e.g. "Viscosity: Machine stopped". */
const notApplicableText = (c: QualityCheck) =>
  c.values
    .filter((v) => v.notApplicable)
    .map((v) => `${v.parameterName}: ${v.naReason ?? 'no reason'}${v.naRemark ? ` (${v.naRemark})` : ''}`)
    .join('; ')

/** How the check was started: by the worker, or from the due notification. */
const SUBMISSION_LABEL = { MANUAL: 'Manual', NOTIFICATION: 'Notification' } as const

/** Loads the checks with the total the filters match and whether the server capped the list. */
const loadPage = (path: string, query?: Record<string, string | number | boolean | null | undefined>) => api.getPage<QualityCheck>(path, query)

export const QualityChecksPage: React.FC<{ onViewCheck: (id: string) => void; tabs?: React.ReactNode }> = ({ onViewCheck, tabs }) => {
  // Kept while the admin opens a check's photos or videos and comes back; only Clear Filters resets them.
  const [filters, setFilters] = usePersistentState<MonitoringFilters>('checks.filters', defaultFilters)
  const [testOpen, setTestOpen] = useState(false)
  // Creating test checks: Quality Checks create in Roles & Permissions.
  const canEdit = useCan('checks', 'create')
  // The CSV needs the Export Reports module.
  const canExport = useAuth().can('checks', 'export')
  // Correcting a submitted check is the Super Admin's alone; the server refuses everyone else.
  const canCorrect = useAuth().isSuperAdmin
  const [editingId, setEditingId] = useState<string | null>(null)
  // Marking a submitted check as missed (and undoing it): the Super Admin's alone too.
  const [marking, setMarking] = useState<QualityCheck | null>(null)
  // Search by PO No. or Item Code (part of either), sent to the server a moment after typing stops.
  const [search, setSearch] = usePersistentString('checks.search')
  const [searchQuery, setSearchQuery] = useState(() => search.trim())
  useEffect(() => {
    const t = setTimeout(() => setSearchQuery(search.trim()), 300)
    return () => clearTimeout(t)
  }, [search])

  // Status is applied client-side so the summary chips can show counts for every status.
  // Loaded with the total too: the server caps the list and says so (X-Truncated).
  const phone = usePhone()
  const { data, error, loading, reload } = useApi<Page<QualityCheck>>('/api/quality-checks', {
    from: filters.from,
    to: filters.to,
    shiftId: filters.shiftId,
    machineId: filters.machineId,
    workerId: filters.workerId,
    activityId: filters.activityId,
    departmentId: filters.departmentId,
    module: filters.module || undefined,
    search: searchQuery || undefined
  }, loadPage)

  const all = useMemo(() => data?.rows ?? [], [data])
  const counts = useMemo(() => {
    const map = new Map<string, number>()
    for (const c of all) map.set(c.status, (map.get(c.status) ?? 0) + 1)
    return map
  }, [all])
  // The checks of the chosen status pill (or statuses saved earlier); Open = not finished yet.
  const statusRows = useMemo(() => {
    if (filters.status === OPEN) return all.filter((c) => !CHECK_STATUSES.includes(c.status as CheckResult))
    const statuses = splitList(filters.status)
    return statuses.length ? all.filter((c) => statuses.includes(c.status)) : all
  }, [all, filters.status])
  const rows = useMemo(() => {
    // Value: the readings against their limits (within, outside, not applicable, none yet).
    const values = splitList(filters.value)
    return statusRows.filter((c) => matchesValueFilter(c.values, values))
  }, [statusRows, filters.value])
  const multiDay = filters.from !== filters.to
  // Checks not finished yet (no Completed / Missed / Exception status), for the KPI strip.
  const openCount = all.length - CHECK_STATUSES.reduce((n, s) => n + (counts.get(s) ?? 0), 0)
  const completedCount = counts.get('COMPLETED') ?? 0
  const missedCount = counts.get('MISSED') ?? 0
  const exceptionCount = counts.get('EXCEPTION') ?? 0
  // More filters stays open while any filter besides the dates (and the status pills) is set.
  const extraSet = !!(filters.shiftId || filters.machineId || filters.workerId || filters.activityId || filters.departmentId || filters.module || filters.value || search)
  const [moreFilters, setMoreFilters] = useState(extraSet)
  useEffect(() => {
    if (extraSet) setMoreFilters(true)
  }, [extraSet])
  const period = multiDay ? `${formatDateKey(filters.from)} – ${formatDateKey(filters.to)}` : formatDateKey(filters.from)

  // Only one page of rows is rendered; the CSV below still uses every filtered row.
  const paging = usePagination(rows, 25, JSON.stringify(filters) + searchQuery)

  // Permanent delete: needs Delete Checks (checked again by the server). Only rows on the current
  // page can be selected, so nothing out of sight is ever deleted.
  const notify = useToast()
  const canDeleteChecks = useDeletePermissions().DELETE_CHECKS
  // Selecting many at once is for the desktop; a phone deletes one check from its menu.
  const canSelect = canDeleteChecks && !phone
  const selection = useSelection(useMemo(() => (canSelect ? paging.visible.map((c) => c.id) : []), [paging.visible, canSelect]))
  const [deleting, setDeleting] = useState<{ ids: string[]; bulk: boolean } | null>(null)

  const exportCsv = () => {
    downloadCsv(
      `quality-checks_${filters.from}_${filters.to}${filters.status ? `_${filters.status.toLowerCase().replace(/,/g, '-')}` : ''}.csv`,
      // prettier-ignore
      ['Scheduled at', 'Check code', 'Type', 'Worker', 'Employee ID', 'Check type', 'Item Code', 'PO No.', 'Status', 'Result', 'Department', 'Machine', 'Machine code', 'Shift', 'Submission type', 'Submitted at', 'Parameters', 'Parameters outside limits', 'N/A parameters', 'Exception reason', 'Exception reading', 'Evidence URLs'],
      rows.map((c) => [
        formatDateTime(c.scheduledAt),
        c.code,
        c.module ?? 'IPQC',
        workerLabel(c),
        c.submittedByEmployeeId ?? c.workerEmployeeId,
        c.activityName,
        c.itemCode,
        c.jobNo,
        checkStatusLabel(c.status),
        c.result ? RESULT_LABEL[c.result] : '',
        c.departmentName,
        c.machineName,
        c.machineCode,
        c.shiftName,
        c.submissionType ? SUBMISSION_LABEL[c.submissionType] : '',
        c.submittedAt ? formatDateTime(c.submittedAt) : '',
        valueText(c),
        outsideLimitsText(c),
        notApplicableText(c),
        c.exception?.reason,
        c.exception?.reading,
        c.media.map((m) => mediaUrl(m.url)).join(' ')
      ])
    )
  }

  // The KPI tiles filter the loaded list; each shows how many checks it holds and their share.
  const share = (n: number) => (all.length ? `${Math.round((n / all.length) * 100)}% of all checks` : 'No checks')
  const kpis: { value: string; label: string; count: number; tone: StatTone; icon: React.ReactNode; meta: string; alert?: boolean }[] = [
    { value: '', label: 'All checks', count: all.length, tone: 'neutral', icon: <Layers className="w-4 h-4" />, meta: period },
    { value: 'COMPLETED', label: 'Completed', count: completedCount, tone: 'success', icon: <CheckCircle2 className="w-4 h-4" />, meta: share(completedCount) },
    { value: 'MISSED', label: 'Missed', count: missedCount, tone: 'missed', icon: <XCircle className="w-4 h-4" />, meta: share(missedCount), alert: missedCount > 0 },
    { value: 'EXCEPTION', label: 'Exceptions', count: exceptionCount, tone: 'exception', icon: <AlertTriangle className="w-4 h-4" />, meta: share(exceptionCount) },
    { value: OPEN, label: 'Open', count: openCount, tone: 'due', icon: <Clock className="w-4 h-4" />, meta: 'Not done yet' }
  ]

  return (
    <div className="space-y-5">
      <PageHeader
        tabs={tabs}
        icon={<ClipboardCheck className="w-4.5 h-4.5" />}
        title="Quality Monitoring"
        description={`${period} · ${all.length.toLocaleString('en-IN')} ${all.length === 1 ? 'check' : 'checks'}`}
        info="Every scheduled check for the selected period, with submitted values and live evidence."
        actions={
          <>
            {/* The Quality Monitoring Report PDF for these dates and filters (Reports export, and HODs). */}
            <DownloadReportButton
              from={filters.from}
              to={filters.to}
              query={{
                shiftId: filters.shiftId,
                machineId: filters.machineId,
                workerId: filters.workerId,
                activityId: filters.activityId,
                departmentId: filters.departmentId,
                module: filters.module || undefined,
                status: filters.status && filters.status !== OPEN ? filters.status : undefined
              }}
            />
            <MoreMenu
              label="More actions"
              items={[
                { label: 'Refresh', icon: <RefreshCw />, onClick: () => reload() },
                canExport && { label: 'Download CSV', icon: <Download />, onClick: exportCsv, disabled: rows.length === 0 },
                canEdit && { label: 'Create test check', icon: <FlaskConical />, onClick: () => setTestOpen(true) }
              ]}
            />
          </>
        }
      />

      <CreateTestCheckModal
        isOpen={testOpen}
        onClose={() => setTestOpen(false)}
        onCreated={() => {
          const today = dateKey()
          setFilters({ ...defaultFilters(), from: today, to: today })
          reload()
        }}
      />

      {/* KPI tiles: the counts of the period; a click shows only those checks (All shows every one). */}
      {data !== null && (
        <>
          <div className="hidden lg:grid lg:grid-cols-3 xl:grid-cols-5 gap-3" role="group" aria-label="Filter by status">
            {kpis.map((k) => {
              const on = filters.status === k.value
              return (
                <StatCard
                    key={k.label}
                    selected={on}
                    label={k.label}
                    value={k.count.toLocaleString('en-IN')}
                    icon={k.icon}
                    tone={k.tone}
                    meta={k.meta}
                    alert={k.alert}
                    title={on ? 'Showing these checks' : `Show only: ${k.label}`}
                    onClick={() => setFilters({ ...filters, status: k.value })}
                  />
              )
            })}
          </div>
          <div className="hidden lg:flex flex-wrap items-center gap-2.5">
            <InfoTip text={RESULT_HINT} />
            <Button size="field" variant="outline" onClick={() => setMoreFilters((v) => !v)} aria-expanded={moreFilters} icon={<SlidersHorizontal className="w-3.5 h-3.5" />}>
              {moreFilters ? 'Fewer filters' : 'More filters'}
            </Button>
          </div>
        </>
      )}

      {/* Dates and the PO / Item search always; the other filters behind More filters. */}
      <FilterBar
        value={filters}
        onChange={setFilters}
        onReset={() => {
          setFilters(defaultFilters())
          setSearch('')
        }}
        fields={phone ? ['worker', 'machine', 'activity', 'value', 'shift', 'module'] : moreFilters ? ['module', 'worker', 'activity', 'value', 'shift', 'machine'] : []}
        doneLabel={`Show ${rows.length.toLocaleString('en-IN')} ${rows.length === 1 ? 'check' : 'checks'}`}
      >
        <div className="w-full lg:w-72">
          <span className="hidden lg:block text-[12.5px] font-medium text-ink-muted mb-1">PO No. / Item Code</span>
          <SearchInput value={search} onChange={setSearch} label="Search by PO No. or Item Code" placeholder={phone ? 'PO No. or Item Code' : 'Search PO No. or Item Code…'} className="sm:w-full" />
        </div>
      </FilterBar>

      {/* Phones: the same status filter as the tiles above, as one row of chips. */}
      {data !== null && (
        <Chips
          label="Filter by status"
          value={filters.status}
          onChange={(status) => setFilters({ ...filters, status })}
          options={[
            { value: '', label: 'All', count: all.length },
            { value: 'MISSED', label: 'Missed', count: missedCount },
            { value: 'EXCEPTION', label: 'Exception', count: exceptionCount },
            { value: 'COMPLETED', label: 'Done', count: completedCount },
            { value: OPEN, label: 'Open', count: openCount }
          ]}
        />
      )}

      {data?.truncated && <TruncatedNotice shown={all.length} total={data.total} />}

      {canSelect && (
        <BulkDeleteBar
          count={selection.selected.length}
          noun={selection.selected.length === 1 ? 'check' : 'checks'}
          onClear={selection.clear}
          onDelete={() => setDeleting({ ids: selection.selected, bulk: true })}
        />
      )}

      <DataState loading={loading} error={error} onRetry={reload} empty={data === null ? undefined : false}>
        <Card className="overflow-hidden phone-plain">
          <Toolbar className="max-lg:hidden">
            {canSelect && paging.visible.length > 0 && (
              <label className="inline-flex items-center gap-2 text-[13px] text-ink-muted">
                <RowCheckbox checked={selection.allChecked} indeterminate={selection.partial} onChange={selection.toggleAll} label="Select all checks shown" />
                Select all shown
              </label>
            )}
            <ToolbarSpacer />
            <ResultCount shown={rows.length} total={all.length} noun="checks" />
          </Toolbar>

          {rows.length === 0 ? (
            <EmptyState
              icon={<SearchX className="w-5 h-5" />}
              title={searchQuery ? `No checks with a PO No. or Item Code containing “${searchQuery}” in this period.` : 'No quality checks match these filters.'}
              hint={searchQuery ? 'Check the spelling, or search a longer period.' : 'Try another status, date range or filter.'}
              action={
                // A PO from an earlier day: one click searches the last 12 months (the longest period allowed).
                searchQuery && filters.from > addDaysKey(dateKey(), -365) ? (
                  <Button size="sm" variant="outline" onClick={() => setFilters({ ...filters, from: addDaysKey(dateKey(), -365), to: dateKey() })}>
                    Search the last 12 months
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <ul className="max-lg:space-y-2.5">
              {paging.visible.map((c) => (
                // A plain click opens the check; everything else (department, evidence, reasons) is on its page.
                <li
                  key={c.id}
                  onClick={() => onViewCheck(c.id)}
                  className="flex items-center gap-3 px-3 py-2.5 cursor-pointer max-lg:min-h-[68px] max-lg:rounded-[14px] max-lg:border-2 max-lg:border-line-strong max-lg:bg-surface lg:border-b-2 lg:border-line lg:last:border-b-0 lg:hover:bg-subtle"
                >
                  {canSelect && (
                    <span className="shrink-0 flex" onClick={(e) => e.stopPropagation()}>
                      <RowCheckbox checked={selection.isSelected(c.id)} onChange={() => selection.toggle(c.id)} label={`Select check ${c.code}`} />
                    </span>
                  )}
                  <span className={`max-lg:hidden w-3 h-3 rounded-full shrink-0 border border-line-strong ${STATUS_DOT[c.status] ?? 'bg-surface'}`} aria-hidden />
                  <div className="min-w-0 flex-1">
                    <button type="button" aria-label={`View check ${c.code}`} className="block max-w-full text-left font-semibold text-ink max-lg:line-clamp-2 lg:truncate">
                      {phone ? (
                        [c.activityName, c.machineName].filter(Boolean).join(' · ')
                      ) : (
                        <>
                          {c.activityName} · <span className={c.submittedByName || c.workerName ? '' : 'italic text-ink-muted'}>{workerLabel(c)}</span>
                        </>
                      )}
                    </button>
                    <div className="text-[13px] text-ink-muted tabular-nums max-lg:line-clamp-2 lg:truncate">
                      {phone && `${workerLabel(c)} · `}
                      {multiDay ? formatDateTime(c.scheduledAt) : formatTime(c.scheduledAt)}
                      {(c.jobNo || c.itemCode) && <span className="font-mono max-lg:font-sans"> · {[c.jobNo, c.itemCode].filter(Boolean).join(' / ')}</span>}
                    </div>
                  </div>
                  <CheckStatusBadge status={c.status} size="sm" className="shrink-0" />
                  <MoreMenu
                    label={`Actions for check ${c.code}`}
                    items={[
                      { label: 'View', icon: <Eye />, onClick: () => onViewCheck(c.id) },
                      canCorrect && (c.status === 'COMPLETED' || c.status === 'EXCEPTION') && { label: 'Correct', icon: <Pencil />, onClick: () => setEditingId(c.id) },
                      canCorrect && canMarkMissed(c) && { label: 'Mark as missed', icon: <XCircle />, tone: 'danger', onClick: () => setMarking(c) },
                      canCorrect && canUndoMissed(c) && { label: 'Undo missed', icon: <Undo2 />, onClick: () => setMarking(c) },
                      canDeleteChecks && { label: 'Delete permanently', icon: <Trash2 />, tone: 'danger', onClick: () => setDeleting({ ids: [c.id], bulk: false }) }
                    ]}
                  />
                </li>
              ))}
            </ul>
          )}
          <Pagination page={paging.page} pages={paging.pages} total={paging.total} pageSize={paging.pageSize} onPage={paging.setPage} noun="checks" />
        </Card>
      </DataState>
      <EditCheckModal
        checkId={editingId}
        onClose={() => setEditingId(null)}
        onSaved={() => {
          setEditingId(null)
          notify('success', 'Check corrected', 'The old and new values are recorded in the audit log.')
          reload()
        }}
      />
      <MarkMissedModal
        check={marking}
        onClose={() => setMarking(null)}
        onSaved={(undone) => {
          setMarking(null)
          notify('success', undone ? 'Missed undone' : 'Marked as missed', 'The worker has been told. Recorded in the audit log.')
          reload()
        }}
      />
      <DeleteRecordsModal
        type={deleting ? 'checks' : null}
        ids={deleting?.ids ?? []}
        bulk={deleting?.bulk}
        onClose={() => setDeleting(null)}
        onDeleted={(r) => {
          notify('success', r.deleted === 1 ? 'Check deleted' : `${r.deleted} checks deleted`, `${r.filesRemoved} evidence file${r.filesRemoved === 1 ? '' : 's'} removed. Recorded in the audit log.`)
          if (r.filesNotRemoved.length) notify('error', 'Some files could not be removed', `${r.filesNotRemoved.length} evidence file(s) are still on the server.`)
          selection.clear()
          reload()
        }}
      />
    </div>
  )
}
