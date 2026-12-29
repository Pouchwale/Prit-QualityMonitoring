import React, { useMemo, useState } from 'react'
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, RotateCcw, Wifi, WifiOff } from 'lucide-react'
import type { PerformanceFilterValues } from '../../types'
import { useApi } from '../../lib/useApi'
import { addDaysKey, dateKey, formatDateKey, formatTime } from '../../lib/format'
import { Button } from '../../components/common/Button'
import { DataState } from '../../components/common/DataState'
import { PageHeader } from '../../components/common/PageHeader'
import { DateInput } from '../../components/common/DateTimeInputs'
import { MultiSelect } from '../../components/common/FilterBar'
import { Card, CardHeader } from '../../components/ui/Card'
import { IconButton } from '../../components/ui/Toolbar'

interface Span {
  state: 'ONLINE' | 'OFFLINE'
  startedAt: string
  endedAt: string
  failures: number
  lastError: string | null
  platform: string | null
}
interface WorkerLog {
  id: string
  name: string
  employeeId: string
  department: string | null
  shift: string | null
  spans: Span[]
  missed: { code: string; scheduledAt: string; windowEndsAt: string }[]
  onlineSeconds: number
  offlineSeconds: number
  offlineCount: number
}
interface NetworkLog {
  date: string
  from: string
  to: string
  workers: WorkerLog[]
}

const filterLabel = 'block text-[12.5px] font-medium text-ink-muted mb-1'
const INFO =
  'While the worker app is open, the phone checks every 15 seconds that it can reach the server. "Lost" means it could not (no Wi-Fi, weak signal or server down). Only time with the app open is recorded. Missed checks "while offline" were due when the phone had no connection. One day runs from 06:00 to 09:00 the next morning, so a night shift is counted whole.'

/** "1 h 5 min", "21 min", "40 s". */
function duration(seconds: number) {
  if (seconds < 60) return `${seconds} s`
  const m = Math.round(seconds / 60)
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`
}

const secondsOf = (s: Span) => Math.round((new Date(s.endedAt).getTime() - new Date(s.startedAt).getTime()) / 1000)

const overlaps = (a1: string, a2: string, b1: string, b2: string) => new Date(a1) < new Date(b2) && new Date(b1) < new Date(a2)

/** Missed checks whose time fell while the phone had no connection. */
const missedOffline = (w: WorkerLog) =>
  w.missed.filter((m) => w.spans.some((s) => s.state === 'OFFLINE' && overlaps(s.startedAt, s.endedAt, m.scheduledAt, m.windowEndsAt))).length

/**
 * Network Log: for a chosen day, one row per worker: did the phone lose the connection to the
 * server, for how long, and how many checks were missed while it had none. Click a row for the times.
 */
export const NetworkLogPage: React.FC = () => {
  const today = dateKey()
  const [day, setDay] = useState(today)
  const [departmentId, setDepartmentId] = useState('')
  const [workerId, setWorkerId] = useState('')

  const options = useApi<PerformanceFilterValues>('/api/performance/filter-values')
  const { data, error, loading, reload } = useApi<NetworkLog>('/api/network-log', { date: day, workerId, departmentId })

  const depts = departmentId ? departmentId.split(',') : []
  const workerOptions = (options.data?.workers ?? []).filter((w) => !depts.length || depts.includes(w.departmentId ?? '')).map((w) => ({ value: w.id, label: w.name }))
  const [openId, setOpenId] = useState<string | null>(null)
  const withRecord = useMemo(() => (data?.workers ?? []).filter((w) => w.spans.length), [data])
  const lost = withRecord.filter((w) => w.offlineCount)
  const without = (data?.workers.length ?? 0) - withRecord.length
  const changed = day !== today || !!(departmentId || workerId)
  const reset = () => {
    setDay(today)
    setDepartmentId('')
    setWorkerId('')
  }

  return (
    <div className="space-y-4">
      <PageHeader
        icon={<Wifi className="w-4.5 h-4.5" />}
        title="Network Log"
        description={`${day === today ? 'Today · ' : ''}${formatDateKey(day)}, 06:00 to 09:00 next day`}
        info={INFO}
      />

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
          {changed && (
            <Button size="field" variant="ghost" onClick={reset} icon={<RotateCcw className="w-3 h-3" />}>
              Reset
            </Button>
          )}
        </div>
      </div>

      <Card className="overflow-hidden">
        <CardHeader
          icon={<Wifi className="w-4 h-4" />}
          title="Network by worker"
          subtitle={
            data
              ? `${lost.length} lost the connection · ${withRecord.length - lost.length} no problem${without ? ` · ${without} no record (app not opened or not updated)` : ''}`
              : undefined
          }
          info={INFO}
        />
        <DataState loading={loading && !data} error={error} onRetry={reload} empty={!!data && data.workers.length === 0} emptyText="No workers.">
          <div className="overflow-x-auto">
            <table className="stack-sm w-full md:min-w-[640px] text-[14px]">
              <thead>
                <tr className="text-[12px] font-extrabold uppercase tracking-[0.04em] text-ink-muted border-b-2 border-line">
                  <th className="px-4 py-2 text-left">Worker</th>
                  <th className="px-3 py-2 text-left">Network</th>
                  <th className="px-3 py-2 text-right">Time lost</th>
                  <th className="px-3 py-2 text-left">Longest</th>
                  <th className="px-4 py-2 text-right">Missed checks</th>
                </tr>
              </thead>
              <tbody>
                {(data?.workers ?? []).map((w) => {
                  const offline = w.spans.filter((s) => s.state === 'OFFLINE')
                  const longest = offline.reduce<Span | null>((m, s) => (!m || secondsOf(s) > secondsOf(m) ? s : m), null)
                  const open = openId === w.id
                  const whileOffline = missedOffline(w)
                  return (
                    <React.Fragment key={w.id}>
                      <tr
                        className={`border-b border-line ${offline.length ? 'cursor-pointer hover:bg-subtle' : ''} ${!w.spans.length ? 'text-ink-faint' : ''}`}
                        onClick={() => offline.length && setOpenId(open ? null : w.id)}
                      >
                        <td className="px-4 py-2">
                          <div className={`font-semibold ${w.spans.length ? 'text-ink' : ''}`}>{w.name}</div>
                          <div className="text-[12.5px] text-ink-muted">
                            {w.employeeId}
                            {w.department ? ` · ${w.department}` : ''}
                          </div>
                        </td>
                        <td className="px-3 py-2">
                          {!w.spans.length ? (
                            <span className="inline-block rounded-full bg-line px-2.5 py-0.5 text-[12.5px] font-semibold text-ink-muted">No record</span>
                          ) : offline.length ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-missed-bg px-2.5 py-0.5 text-[12.5px] font-bold text-missed">
                              <WifiOff className="w-3.5 h-3.5" />
                              Lost {offline.length} time{offline.length === 1 ? '' : 's'}
                              {open ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 rounded-full bg-success-bg px-2.5 py-0.5 text-[12.5px] font-bold text-success">
                              <Wifi className="w-3.5 h-3.5" />
                              No problem
                            </span>
                          )}
                        </td>
                        <td className={`px-3 py-2 text-right tabular-nums ${offline.length ? 'font-bold text-missed' : ''}`}>{offline.length ? duration(w.offlineSeconds) : '—'}</td>
                        <td className="px-3 py-2 tabular-nums">
                          {longest ? `${formatTime(longest.startedAt)} – ${formatTime(longest.endedAt)} (${duration(secondsOf(longest))})` : '—'}
                        </td>
                        <td className="px-4 py-2 text-right tabular-nums">
                          {w.missed.length ? (
                            <>
                              <span className="font-bold text-missed">{w.missed.length}</span>
                              {whileOffline ? <span className="text-[12.5px] text-missed"> ({whileOffline} while offline)</span> : null}
                            </>
                          ) : (
                            '—'
                          )}
                        </td>
                      </tr>
                      {open && (
                        <tr className="border-b border-line bg-subtle">
                          <td colSpan={5} className="px-4 py-2.5">
                            <div className="text-[12.5px] font-semibold text-ink-muted mb-1">When the phone could not reach the server</div>
                            <ul className="space-y-0.5 text-[13.5px] tabular-nums">
                              {offline.map((s, i) => (
                                <li key={i}>
                                  <span className="font-semibold text-missed">
                                    {formatTime(s.startedAt, true)} to {formatTime(s.endedAt, true)}
                                  </span>
                                  <span className="text-ink-muted"> · {duration(secondsOf(s))}</span>
                                </li>
                              ))}
                            </ul>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  )
                })}
              </tbody>
            </table>
          </div>
        </DataState>
      </Card>
    </div>
  )
}
