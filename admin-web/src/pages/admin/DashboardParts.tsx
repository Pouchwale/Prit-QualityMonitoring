import React, { useMemo } from 'react'
import { AlertTriangle, CalendarOff, Camera, CheckCircle2, ClipboardList, Clock3, Gauge, Play, XCircle } from 'lucide-react'
import type { DashboardData, QualityCheck } from '../../types'
import { useApi } from '../../lib/useApi'
import { mediaUrl } from '../../lib/api'
import { dateKey, formatDateKey, formatTime } from '../../lib/format'
import { Drawer } from '../../components/common/Drawer'
import { CheckStatusBadge } from '../../components/common/StatusBadge'
import { DataState } from '../../components/common/DataState'
import { StatCard } from '../../components/ui/StatCard'

/**
 * Parts of the one Dashboard (ScoreDashboard.tsx): the period's totals as tiles, the list of checks
 * behind any figure, and the plant-closed notice.
 */

export type ResultKey = '' | 'COMPLETED' | 'EXCEPTION' | 'MISSED'
export const RESULT_NAME: Record<ResultKey, string> = { '': 'All checks', COMPLETED: 'Completed', EXCEPTION: 'Exceptions', MISSED: 'Missed' }

export interface Totals {
  checks: number
  completed: number
  exceptions: number
  missed: number
  open: number
  score: number | null
}

/** The period's totals; Checks, Completed, Exceptions and Missed open their checks. */
export const SummaryTiles: React.FC<{ totals: Totals | null; onOpen?: (result: ResultKey) => void }> = ({ totals, onOpen }) => {
  const t = totals
  const open = (r: ResultKey) => (onOpen && t ? () => onOpen(r) : undefined)
  const hint = onOpen ? 'Click to see the checks' : undefined
  return (
    <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
      <StatCard label="Checks" value={t?.checks ?? 0} icon={<ClipboardList className="w-4 h-4" />} meta="In these dates" onClick={open('')} title={hint} />
      <StatCard label="Completed" value={t?.completed ?? 0} icon={<CheckCircle2 className="w-4 h-4" />} tone="success" meta="Done on time" onClick={open('COMPLETED')} title={hint} />
      <StatCard
        label="Exceptions"
        value={t?.exceptions ?? 0}
        icon={<AlertTriangle className="w-4 h-4" />}
        tone={t?.exceptions ? 'exception' : 'neutral'}
        meta="With a reason"
        onClick={open('EXCEPTION')}
        title={hint}
      />
      <StatCard
        label="Missed"
        value={t?.missed ?? 0}
        icon={<XCircle className="w-4 h-4" />}
        tone={t?.missed ? 'missed' : 'neutral'}
        alert={!!t?.missed}
        meta={t?.missed ? 'Needs follow-up' : 'None'}
        onClick={open('MISSED')}
        title={hint}
      />
      <StatCard label="Open" value={t?.open ?? 0} icon={<Clock3 className="w-4 h-4" />} tone="due" meta="Time not over yet" />
      <StatCard
        label="Score"
        value={t?.score == null ? '—' : `${t.score}%`}
        icon={<Gauge className="w-4 h-4" />}
        tone={t?.score == null ? 'neutral' : t.score === 0 ? 'success' : t.score >= -20 ? 'exception' : 'missed'}
        meta="0% is best"
      />
      {t && t.checks > 0 && (
        <div className="col-span-full card px-4 py-3">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 mb-2.5">
            <h2 className="font-display uppercase text-[17px] leading-none text-ink">Where the checks went</h2>
            <span className="text-[12.5px] font-semibold text-ink-muted">{onOpen ? 'Click a colour to see those checks' : `${t.checks.toLocaleString('en-IN')} checks`}</span>
          </div>
          <SplitBar completed={t.completed} exceptions={t.exceptions} missed={t.missed} open={t.open} size="lg" onOpen={onOpen} />
        </div>
      )}
    </div>
  )
}

const PARTS = [
  { key: 'COMPLETED', label: 'Completed', fill: 'bg-[var(--color-chart-completed)]' },
  { key: 'EXCEPTION', label: 'Exceptions', fill: 'bg-[var(--color-chart-exception)]' },
  { key: 'MISSED', label: 'Missed', fill: 'bg-[var(--color-chart-missed)]' },
  { key: 'OPEN', label: 'Open', fill: 'bg-[var(--color-chart-open)]' }
] as const

/**
 * Completed, exceptions, missed (and open) as one bar split by colour, with the counts under it:
 * the share of each is seen at a glance instead of read from numbers. `lg` is the period's bar
 * (labels with the share in %), `sm` sits in a table row.
 */
export const SplitBar: React.FC<{
  completed: number
  exceptions: number
  missed: number
  open?: number
  size?: 'sm' | 'lg'
  onOpen?: (result: ResultKey) => void
}> = ({ completed, exceptions, missed, open = 0, size = 'sm', onOpen }) => {
  const n: Record<(typeof PARTS)[number]['key'], number> = { COMPLETED: completed, EXCEPTION: exceptions, MISSED: missed, OPEN: open }
  const parts = PARTS.filter((p) => p.key !== 'OPEN' || size === 'lg')
  const all = parts.reduce((s, p) => s + n[p.key], 0)
  const pct = (v: number) => (all ? (v * 100) / all : 0)
  const lg = size === 'lg'
  const clickable = (k: string) => (onOpen && k !== 'OPEN' ? () => onOpen(k as ResultKey) : undefined)
  return (
    <div className={lg ? '' : 'w-[170px]'}>
      <div
        className={`flex overflow-hidden rounded-full border-2 border-line-strong bg-subtle ${lg ? 'h-6 shadow-[3px_3px_0_0_var(--color-line-strong)]' : 'h-3'}`}
        role="img"
        aria-label={parts.map((p) => `${p.label} ${n[p.key]}`).join(', ')}
      >
        {parts.map((p) =>
          n[p.key] ? (
            <button
              key={p.key}
              type="button"
              tabIndex={lg && clickable(p.key) ? 0 : -1}
              disabled={!lg || !clickable(p.key)}
              onClick={lg ? clickable(p.key) : undefined}
              title={`${p.label}: ${n[p.key].toLocaleString('en-IN')} (${Math.round(pct(n[p.key]))}%)`}
              style={{ width: `${pct(n[p.key])}%` }}
              className={`${p.fill} h-full min-w-[4px] border-r-2 border-line-strong last:border-r-0 transition-[filter] duration-150 ${lg && clickable(p.key) ? 'cursor-pointer hover:brightness-90' : 'cursor-[inherit]'}`}
            />
          ) : null
        )}
      </div>
      <div className={`flex flex-wrap items-center ${lg ? 'mt-2.5 gap-x-5 gap-y-1.5' : 'mt-1.5 gap-x-2.5'}`}>
        {parts.map((p) => {
          const body = (
            <>
              <span className={`shrink-0 rounded-full border-2 border-line-strong ${p.fill} ${lg ? 'w-3 h-3' : 'w-2.5 h-2.5'}`} aria-hidden />
              {lg && <span className="text-[12.5px] font-extrabold uppercase tracking-[0.04em] text-ink-secondary">{p.label}</span>}
              <span className={`font-display tabular-nums ${lg ? 'text-[18px]' : 'text-[14.5px]'} ${n[p.key] ? 'text-ink' : 'text-ink-faint'}`}>{n[p.key].toLocaleString('en-IN')}</span>
              {lg && <span className="text-[12.5px] font-bold tabular-nums text-ink-muted">{Math.round(pct(n[p.key]))}%</span>}
            </>
          )
          const go = lg ? clickable(p.key) : undefined
          return go ? (
            <button key={p.key} type="button" onClick={go} className="inline-flex items-center gap-1.5 leading-none rounded-full hover:underline focus-visible:outline-2">
              {body}
            </button>
          ) : (
            <span key={p.key} className="inline-flex items-center gap-1 leading-none" title={p.label}>
              {body}
            </span>
          )
        })}
      </div>
    </div>
  )
}

export interface ChecksQuery {
  from: string
  to: string
  workerId?: string
  activityId?: string
  jobNo?: string
  machineId?: string
  result: ResultKey
}

/** At most this many checks are drawn in the list; the count above says how many there are. */
const SHOWN = 300

/** The checks behind a figure, newest first; each opens its full detail. */
export const ChecksDrawer: React.FC<{ query: ChecksQuery | null; title: string; onClose: () => void; onViewCheck?: (id: string) => void }> = ({
  query,
  title,
  onClose,
  onViewCheck
}) => {
  const { result, ...rest } = query ?? ({} as ChecksQuery)
  const list = useApi<QualityCheck[]>(query ? '/api/quality-checks' : null, query ? { ...rest, ...(result ? { result } : {}) } : undefined)
  const rows = useMemo(() => [...(list.data ?? [])].sort((a, b) => b.scheduledAt.localeCompare(a.scheduledAt)), [list.data])
  if (!query) return null
  const period = query.from === query.to ? formatDateKey(query.from) : `${formatDateKey(query.from)} – ${formatDateKey(query.to)}`
  return (
    <Drawer isOpen onClose={onClose} width="xl" title={title} subtitle={`${period}${list.data ? ` · ${rows.length} ${rows.length === 1 ? 'check' : 'checks'}` : ''}`}>
      <DataState loading={list.loading && !list.data} error={list.error} onRetry={list.reload} empty={!!list.data && rows.length === 0} emptyText="No checks here">
        <ul className="divide-y-2 divide-line">
          {rows.slice(0, SHOWN).map((c) => {
            const files = [...c.media, ...(c.exception?.media ?? [])]
            const photo = files.find((f) => f.kind === 'PHOTO')
            const body = (
              <>
                <span className="relative w-14 h-14 shrink-0 rounded-md overflow-hidden bg-media grid place-content-center text-white" aria-hidden>
                  {photo ? (
                    <img src={`${mediaUrl(photo.url)}&thumb=1`} alt="" loading="lazy" className="absolute inset-0 w-full h-full object-cover" />
                  ) : files.length ? (
                    <Play className="w-5 h-5" />
                  ) : (
                    <Camera className="w-5 h-5 opacity-40" />
                  )}
                  {files.length > 1 && <span className="absolute bottom-0.5 right-0.5 px-1 rounded bg-black/70 text-[11px] font-bold">{files.length}</span>}
                </span>
                <span className="flex-1 min-w-0">
                  <span className="flex items-center justify-between gap-2">
                    <span className="text-[14.5px] font-semibold text-ink truncate">{[c.activityName, c.machineName].filter(Boolean).join(' · ')}</span>
                    <CheckStatusBadge status={c.status} size="sm" />
                  </span>
                  <span className="block text-[13px] text-ink-secondary truncate">
                    {[c.submittedByName ?? c.workerName, c.jobNo ? `PO ${c.jobNo}` : null, c.itemCode ? `Item ${c.itemCode}` : null].filter(Boolean).join(' · ')}
                  </span>
                  <span className="block text-[12.5px] text-ink-muted tabular-nums">
                    {query.from === query.to ? '' : `${formatDateKey(dateKey(new Date(c.scheduledAt)))}, `}
                    {c.submittedAt ? `Sent ${formatTime(c.submittedAt)}` : `Due ${formatTime(c.scheduledAt)}–${formatTime(c.windowEndsAt)}`}
                  </span>
                  {c.exception && (
                    <span className="block text-[13px] font-semibold text-exception truncate">
                      {c.exception.reason}
                      {c.exception.reading ? ` · ${c.exception.reading}` : ''}
                    </span>
                  )}
                </span>
              </>
            )
            return (
              <li key={c.id}>
                {onViewCheck ? (
                  <button type="button" onClick={() => onViewCheck(c.id)} className="w-full flex items-start gap-3 px-4 py-3 text-left hover:bg-subtle focus-visible:bg-subtle outline-none" aria-label={`Open check ${c.code}`}>
                    {body}
                  </button>
                ) : (
                  <div className="flex items-start gap-3 px-4 py-3">{body}</div>
                )}
              </li>
            )
          })}
        </ul>
        {rows.length > SHOWN && <p className="px-4 py-3 text-[13px] text-ink-muted">Showing the latest {SHOWN} of {rows.length}. Pick fewer dates to see the rest.</p>}
      </DataState>
    </Drawer>
  )
}

/** Plant closed on the chosen day (Plant Calendar). */
export const ClosureBanner: React.FC<{ closure: DashboardData['closure']; day: string }> = ({ closure, day }) =>
  closure ? (
    <div className="card flex items-center gap-3 px-4 py-3" role="status">
      <CalendarOff className="w-5 h-5 shrink-0 text-ink-muted" aria-hidden />
      <div className="min-w-0">
        <div className="text-[15px] font-semibold text-ink">
          Plant closed on {formatDateKey(day)} · {closure.label}
          {closure.reason ? ` · ${closure.reason}` : ''}
        </div>
        <div className="text-[13.5px] text-ink-muted">No checks scheduled, no alerts sent, nothing marked Missed.</div>
      </div>
    </div>
  ) : null
