import React, { useMemo, useState } from 'react'
import { AlertTriangle, Camera, CheckCircle2, ChevronDown, RefreshCw, Video } from 'lucide-react'
import type { ExceptionRecord } from '../../types'
import { useApi } from '../../lib/useApi'
import { usePhone } from '../../lib/usePhone'
import { splitList, usePersistentState } from '../../lib/usePersistentState'
import { mediaUrl } from '../../lib/api'
import { addDaysKey, dateKey, formatDateTime } from '../../lib/format'
import { PageHeader } from '../../components/common/PageHeader'
import { DataState } from '../../components/common/DataState'
import { Button } from '../../components/common/Button'
import { FilterBar, type MonitoringFilters } from '../../components/common/FilterBar'
import { Card, EmptyState } from '../../components/ui/Card'
import { IconButton } from '../../components/ui/Toolbar'
import { Pagination, usePagination } from '../../components/ui/Pagination'

const defaultFilters = (): MonitoringFilters => {
  const today = dateKey()
  return { from: addDaysKey(today, -6), to: today, shiftId: '', machineId: '', workerId: '', activityId: '', departmentId: '', status: '' }
}

export const ExceptionsPage: React.FC<{ onViewCheck: (id: string) => void; tabs?: React.ReactNode }> = ({ onViewCheck, tabs }) => {
  // Kept while the admin opens a record's photo or video and comes back; only Clear Filters resets them.
  const [filters, setFilters] = usePersistentState<MonitoringFilters>('exceptions.filters', defaultFilters)
  // Filters other than the dates are behind "More filters"; open from the start if one is set.
  const otherSet = !!(filters.machineId || filters.shiftId || filters.workerId || filters.activityId || filters.departmentId)
  const [moreOpen, setMoreOpen] = useState(otherSet)

  const { data, error, loading, reload } = useApi<ExceptionRecord[]>('/api/exceptions', { from: filters.from, to: filters.to })

  const machines = splitList(filters.machineId)
  const all = useMemo(() => (data ?? []).filter((e) => !machines.length || machines.includes(e.machineId)), [data, filters.machineId]) // eslint-disable-line react-hooks/exhaustive-deps
  // Newest first.
  const rows = useMemo(() => [...all].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), [all])
  const paging = usePagination(rows, 25, JSON.stringify(filters))

  const phone = usePhone()
  const showMore = moreOpen || otherSet

  return (
    <div className="space-y-5">
      <PageHeader
        tabs={tabs}
        icon={<AlertTriangle className="w-4.5 h-4.5" />}
        title="Exceptions"
        description={
          data === null
            ? 'Checks workers could not perform'
            : `${all.length} in this period`
        }
        info="Checks that workers could not perform, with their reason, remark and photo. Open a card for the full record."
        actions={
          <IconButton label="Refresh" size="md" onClick={() => reload()} className="border border-line-strong bg-surface">
            <RefreshCw className={`w-4 h-4 ${loading && data !== null ? 'animate-spin' : ''}`} />
          </IconButton>
        }
      />

      {/* The dates always show; the other filters are behind the toggle. */}
      <FilterBar
        value={filters}
        onChange={setFilters}
        onReset={() => setFilters(defaultFilters())}
        fields={showMore || phone ? ['machine'] : []}
        doneLabel={`Show ${rows.length.toLocaleString('en-IN')} ${rows.length === 1 ? 'exception' : 'exceptions'}`}
      >
        {!phone && <Button type="button" size="field" variant="outline" aria-expanded={showMore} onClick={() => setMoreOpen(!showMore)} icon={<ChevronDown className={`w-3.5 h-3.5 transition-transform ${showMore ? 'rotate-180' : ''}`} />}>
          {showMore ? 'Fewer filters' : 'More filters'}
        </Button>}
      </FilterBar>

      <DataState loading={loading} error={error} onRetry={reload} empty={data === null ? undefined : false}>
        <Card className="overflow-hidden phone-plain">
          {rows.length === 0 ? (
            <EmptyState
              icon={<CheckCircle2 className="w-5 h-5" />}
              title="No exceptions in this period."
              hint="Checks workers could not perform show up here."
            />
          ) : (
            <ul className="max-lg:space-y-2.5 lg:divide-y lg:divide-line-strong">
              {paging.visible.map((e) => (
                <ExceptionCard key={e.id} e={e} onOpen={() => onViewCheck(e.checkId)} />
              ))}
            </ul>
          )}
          <Pagination page={paging.page} pages={paging.pages} total={paging.total} pageSize={paging.pageSize} onPage={paging.setPage} noun="exceptions" />
        </Card>
      </DataState>
    </div>
  )
}

const ExceptionCard: React.FC<{ e: ExceptionRecord; onOpen: () => void }> = ({ e, onOpen }) => {
  const photo = e.media.find((m) => m.kind === 'PHOTO')

  return (
    // The whole card opens the check; the button is the keyboard route to the same place.
    <li className="flex items-center gap-3 sm:gap-4 p-3 sm:p-4 cursor-pointer max-lg:rounded-[14px] max-lg:border-2 max-lg:border-line-strong max-lg:bg-surface lg:hover:bg-subtle/60" onClick={onOpen}>
      <div className="relative w-[84px] h-[84px] sm:w-[104px] sm:h-[104px] shrink-0 rounded-lg overflow-hidden border border-line-strong bg-subtle grid place-items-center text-ink-faint">
        {photo ? (
          <img src={`${mediaUrl(photo.url)}&thumb=1`} alt="" loading="lazy" decoding="async" className="w-full h-full object-cover" />
        ) : e.media.length > 0 ? (
          <Video className="w-7 h-7" aria-hidden />
        ) : (
          <Camera className="w-7 h-7" aria-hidden />
        )}
        {e.media.length > 1 && <span className="absolute bottom-1 right-1 px-1.5 rounded-full bg-pw-ink text-white text-[12px] font-bold tabular-nums">+{e.media.length - 1}</span>}
      </div>

      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h3 className="text-[16px] font-bold text-ink leading-tight break-words">{e.reason}</h3>
        </div>
        <div className="text-[13.5px] text-ink-muted">
          {[e.machineName ?? e.activityName, e.workerName ?? 'Unknown worker', formatDateTime(e.createdAt)].join(' · ')}
        </div>
        {e.remark && (
          <div className="text-[13px] text-ink-secondary line-clamp-2" title={e.remark}>
            “{e.remark}”
          </div>
        )}
      </div>

      {/* On phones the card itself is the button. */}
      <Button
        variant="outline"
        className="max-lg:sr-only"
        aria-label={`Open check ${e.checkCode}`}
        onClick={(ev) => {
          ev.stopPropagation()
          onOpen()
        }}
      >
        Open
      </Button>
    </li>
  )
}
