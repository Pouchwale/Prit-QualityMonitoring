import React, { useMemo, useState } from 'react'
import { CalendarDays, ChevronLeft, ChevronRight, RotateCcw, Trophy } from 'lucide-react'
import type { PerformanceFilterValues, PerformanceResult } from '../../types'
import { useApi } from '../../lib/useApi'
import { addDaysKey, dateKey, formatDateKey } from '../../lib/format'
import { checkTypeOptions } from '../../lib/checkTypes'
import { Button } from '../../components/common/Button'
import { DataState } from '../../components/common/DataState'
import { PageHeader } from '../../components/common/PageHeader'
import { DateInput } from '../../components/common/DateTimeInputs'
import { MultiSelect } from '../../components/common/FilterBar'
import { Card, CardHeader } from '../../components/ui/Card'
import { IconButton } from '../../components/ui/Toolbar'
import { WeeklyScores } from './WeeklyScores'
import type { ScoreFilters } from './OverallScores'
import { SCORE_INFO, scoreText } from './scoreParts'

const filterLabel = 'block text-[12.5px] font-medium text-ink-muted mb-1'
/** Green for 0%, amber down to −20%, red below: the same bands as everywhere else. */
const tone = (score: number) => (score === 0 ? 'bg-success-bg text-success' : score >= -20 ? 'bg-exception-bg text-exception' : 'bg-missed-bg text-missed')

/**
 * Performance: pick a date and see that day's score of every worker, then the whole week
 * (Sunday to Saturday) the date falls in. Department, worker and check type filter both.
 */
export const WeekPerformancePage: React.FC = () => {
  const today = dateKey()
  const [day, setDay] = useState(today)
  const [departmentId, setDepartmentId] = useState('')
  const [workerId, setWorkerId] = useState('')
  const [activityId, setActivityId] = useState('')

  const options = useApi<PerformanceFilterValues>('/api/performance/filter-values')
  const filters: ScoreFilters = { workerId, activityId, departmentId, machineId: '', shiftId: '', jobNo: '' }
  const { data, error, loading, reload } = useApi<PerformanceResult>('/api/performance/workers', { from: day, to: day, workerId, activityId, departmentId })

  // The Worker list offers only the chosen departments' workers.
  const depts = departmentId ? departmentId.split(',') : []
  const workerOptions = (options.data?.workers ?? []).filter((w) => !depts.length || depts.includes(w.departmentId ?? '')).map((w) => ({ value: w.id, label: w.name }))
  const rows = useMemo(() => [...(data?.workers ?? [])].sort((a, b) => a.score - b.score || b.missed - a.missed || a.workerName.localeCompare(b.workerName)), [data])
  const t = data?.totals
  const changed = day !== today || !!(departmentId || workerId || activityId)
  const reset = () => {
    setDay(today)
    setDepartmentId('')
    setWorkerId('')
    setActivityId('')
  }

  return (
    <div className="space-y-4">
      <PageHeader
        icon={<Trophy className="w-4.5 h-4.5" />}
        title="Performance"
        description={`${day === today ? 'Today · ' : ''}${formatDateKey(day)}`}
        info={`Choose a date: the first card shows that day's score of each worker, the second the whole week (Sunday to Saturday) the date falls in. ${SCORE_INFO}`}
      />

      {/* Filters: the date, then department, worker and check type. */}
      <div className="card px-3 py-2.5">
        <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-end gap-2.5">
          <div className="col-span-2 sm:col-auto">
            <span className={filterLabel}>Date</span>
            <div className="flex items-center gap-1.5">
              <IconButton label="Previous day" onClick={() => setDay(addDaysKey(day, -1))} className="border border-line-strong bg-surface">
                <ChevronLeft className="w-4 h-4" />
              </IconButton>
              <DateInput value={day} max={today} onChange={(e) => e.target.value && setDay(e.target.value)} className="sm:w-[150px]" />
              <IconButton label="Next day" onClick={() => setDay(addDaysKey(day, 1))} disabled={day >= today} className="border border-line-strong bg-surface">
                <ChevronRight className="w-4 h-4" />
              </IconButton>
              {day !== today && (
                <Button size="field" variant="outline" onClick={() => setDay(today)}>
                  Today
                </Button>
              )}
            </div>
          </div>
          <MultiSelect label="Department" value={departmentId} onChange={setDepartmentId} allLabel="All departments" options={(options.data?.departments ?? []).map((d) => ({ value: d.id, label: d.name }))} />
          <MultiSelect label="Worker" value={workerId} onChange={setWorkerId} allLabel="All workers" options={workerOptions} />
          <MultiSelect label="Check type" value={activityId} onChange={setActivityId} allLabel="All check types" options={checkTypeOptions(options.data?.activities ?? [])} />
          {changed && (
            <Button size="field" variant="ghost" onClick={reset} icon={<RotateCcw className="w-3 h-3" />}>
              Reset
            </Button>
          )}
        </div>
      </div>

      {/* The chosen day: one row per worker, lowest score first. */}
      <Card className="overflow-hidden">
        <CardHeader
          icon={<CalendarDays className="w-4 h-4" />}
          title={`Scores on ${formatDateKey(day)}`}
          subtitle={t ? `${t.workers} worker${t.workers === 1 ? '' : 's'} · ${t.completed + t.exceptions} of ${t.assigned} done · ${t.missed} missed${t.open ? ` · ${t.open} still open` : ''}` : undefined}
          info={SCORE_INFO}
          actions={t && t.assigned ? <span className={`rounded-full px-3 py-1 font-display text-[16px] tabular-nums ${tone(t.score)}`}>{scoreText(t.score)}</span> : undefined}
        />
        <DataState loading={loading && !data} error={error} onRetry={reload} empty={!!data && rows.length === 0} emptyText="No checks on this day.">
          <div className="overflow-x-auto">
            <table className="stack-sm stack-grid w-full md:min-w-[560px] text-[14px]">
              <thead>
                <tr className="text-[12px] font-extrabold uppercase tracking-[0.04em] text-ink-muted border-b-2 border-line">
                  <th className="px-4 py-2 text-left">Worker</th>
                  <th className="px-3 py-2 text-right">Done</th>
                  <th className="px-3 py-2 text-right">Completed</th>
                  <th className="px-3 py-2 text-right">Exceptions</th>
                  <th className="px-3 py-2 text-right">Missed</th>
                  <th className="px-3 py-2 text-right">Open</th>
                  <th className="px-4 py-2 text-right">Score</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((w) => (
                  <tr key={w.workerId} className="border-b border-line last:border-0">
                    <td className="px-4 py-2">
                      <div className="font-semibold text-ink">{w.workerName}</div>
                      <div className="text-[12.5px] text-ink-muted">{w.employeeId}</div>
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      {w.completed + w.exceptions}/{w.assigned}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">{w.completed}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{w.exceptions}</td>
                    <td className={`px-3 py-2 text-right tabular-nums ${w.missed ? 'font-bold text-missed' : ''}`}>{w.missed}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-ink-muted">{w.open}</td>
                    <td className="px-4 py-2 text-right">
                      {w.assigned ? (
                        <span className={`inline-block rounded-full px-2.5 py-0.5 font-bold tabular-nums ${tone(w.score)}`}>{scoreText(w.score)}</span>
                      ) : (
                        <span className="text-ink-faint">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </DataState>
      </Card>

      {/* The week the date falls in, day by day, with the same filters. */}
      <WeeklyScores filters={filters} day={day} highlight={day} title="Week scores" />
    </div>
  )
}
