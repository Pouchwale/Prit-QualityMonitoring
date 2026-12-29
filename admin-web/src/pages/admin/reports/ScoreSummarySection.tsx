import React, { useState } from 'react'
import { CheckCircle2, FileText, Info, Trophy, X, XCircle } from 'lucide-react'
import type { Department, User } from '../../../types'
import { MultiSelect } from '../../../components/common/FilterBar'
import { useApi } from '../../../lib/useApi'
import { splitList, usePersistentString } from '../../../lib/usePersistentState'
import { download, errorText } from '../../../lib/api'
import { formatDate, formatTime } from '../../../lib/format'
import { Button } from '../../../components/common/Button'
import { PhotosButton } from '../../../components/common/Photos'
import { DataState } from '../../../components/common/DataState'
import { useToast } from '../../../components/common/Toast'
import { Card, CardHeader } from '../../../components/ui/Card'

type Outcome = 'COMPLETED' | 'EXCEPTION' | 'MISSED'

interface ScoreTask {
  id: string
  code: string
  task: string
  machine: string | null
  shift: string | null
  jobNo: string | null
  scheduledAt: string
  dueBy: string | null
  submittedAt: string | null
  outcome: Outcome
  lateMinutes: number | null
  points: number
}

interface WorkerScore {
  workerId: string
  name: string
  employeeId: string
  assigned: number
  completed: number
  exceptions: number
  missed: number
  pending: number
  completionRate: number
  pointsPerTask: number
  deduction: number
  score: number
  /** Approved leave in the period ("Leave", "Half-day leave", "Leave, 2 days"); null when none. */
  leave?: string | null
  missedTasks?: ScoreTask[]
  completedTasks?: ScoreTask[]
}

interface ScoreReport {
  from: string
  to: string
  worker: { id: string; name: string; employeeId: string } | null
  /** The departments the report is filtered to; null for all. */
  departments?: string[] | null
  totals: { workers: number; assigned: number; completed: number; exceptions: number; missed: number; pending: number; completionRate: number; score: number }
  workers: WorkerScore[]
}

const SCORE_HINT =
  'Each assigned task is worth 100 ÷ assigned tasks points. A missed task deducts its points; a completed or exception task keeps them. Score = completion % − 100, so 0 is every task done and −100 is none. Assigned tasks are those whose time is over; open tasks are not counted yet, and tasks excused by an approved machine breakdown, Late Entry or Early Exit are never counted. The same score as the Performance page.'

/** On leave and given no tasks in the period: shown as "Leave", not as a score. */
const onLeaveOnly = (w: WorkerScore) => !!w.leave && !w.assigned && !w.pending

const pts = (n: number) => (n > 0 ? `+${n.toFixed(2)}` : n < 0 ? `−${Math.abs(n).toFixed(2)}` : '0.00')
const scoreTone = (s: number) => (s === 0 ? 'text-success' : s >= -20 ? 'text-exception' : 'text-missed')
/** YYYY-MM-DD as DD/MM/YYYY. */
const dmy = (key: string) => key.split('-').reverse().join('/')

/** One colour per worker, in rank order; all dark enough for white text. */
const BAR_COLORS = ['#D52A6C', '#0E7BAB', '#9333EA', '#B92F06', '#047857', '#6D28D9', '#DB3E0B', '#0F766E', '#BE185D', '#1D4ED8']

/** A summary figure, as in the report format: label on top, the value large and centred. */
const SummaryCard: React.FC<{ label: string; value: React.ReactNode; meta?: string; highlight?: boolean }> = ({ label, value, meta, highlight }) => (
  <div className={`rounded-xl border px-4 py-3.5 text-center ${highlight ? 'border-exception-line bg-exception-bg' : 'border-line bg-surface'}`}>
    <div className="flex items-center justify-center gap-1.5 text-[12px] font-bold uppercase tracking-[0.04em] text-ink-muted">
      {highlight && <Trophy className="w-3.5 h-3.5 text-exception" aria-hidden />}
      {label}
    </div>
    <div className={`mt-1 break-words text-[20px] font-bold leading-tight sm:text-[24px] ${highlight ? 'text-exception uppercase' : 'text-ink'}`}>{value}</div>
    {meta && <div className="mt-0.5 text-[12.5px] text-ink-muted">{meta}</div>}
  </div>
)

/**
 * One worker as a centred bar: longer for a better score (completion %), with the figures inside.
 * A floor keeps the text readable on the lowest scores. Click to show the worker's tasks.
 */
const ScoreBar: React.FC<{ w: WorkerScore; color: string; selected: boolean; photos: React.ReactNode; onPick: () => void }> = ({ w, color, selected, photos, onPick }) => (
  <li className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1 sm:grid-cols-[11rem_1fr_auto]">
    <div className="min-w-0 sm:text-right" title={`${w.name} (${w.employeeId})`}>
      <div className="truncate text-[13px] font-bold uppercase text-ink">{w.name}</div>
      {w.leave && <div className="text-[11.5px] font-bold uppercase text-exception">{w.leave}</div>}
    </div>
    {onLeaveOnly(w) ? (
      <div className="max-sm:order-last max-sm:col-span-2 mx-auto flex min-h-9 w-[45%] items-center justify-center rounded-md border border-exception-line bg-exception-bg px-3 py-1.5 text-center text-[12px] font-bold uppercase text-exception">
        {w.leave}
      </div>
    ) : (
    <button
      type="button"
      onClick={onPick}
      aria-pressed={selected}
      title={`${w.name} (${w.employeeId}): ${w.completed + w.exceptions} of ${w.assigned} tasks done, ${w.missed} missed${w.pending ? `, ${w.pending} still open` : ''}. Click for tasks.`}
      className={`max-sm:order-last max-sm:col-span-2 mx-auto flex min-h-9 items-center justify-center rounded-md px-3 py-1.5 text-center text-[12px] font-bold uppercase leading-tight text-white transition hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink ${selected ? 'ring-2 ring-ink ring-offset-2' : ''}`}
      style={{ background: color, width: `${45 + 0.55 * w.completionRate}%` }}
    >
      Score: {w.score} · Done: {w.completed + w.exceptions}/{w.assigned} · Missed: {w.missed}
    </button>
    )}
    {photos}
  </li>
)
const lateText = (m: number) => (m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min late` : `${m} min late`)

const When: React.FC<{ iso: string | null }> = ({ iso }) =>
  iso ? (
    <div className="whitespace-nowrap">
      <div>{formatDate(iso)}</div>
      <div className="text-[13px] text-ink-muted">{formatTime(iso)}</div>
    </div>
  ) : (
    <span className="text-ink-faint">—</span>
  )

const TaskName: React.FC<{ t: ScoreTask }> = ({ t }) => (
  <div className="min-w-[150px]">
    <div className="font-medium text-ink">{t.task}</div>
    <div className="text-[12.5px] text-ink-muted font-mono">
      {t.code}
      {t.jobNo ? ` · PO ${t.jobNo}` : ''}
    </div>
  </div>
)

/**
 * Worker Score Report: each worker's score and the tasks behind it, for the chosen dates and
 * optionally one worker (GET /api/reports/score-summary[.pdf]). Counted as on the Performance page.
 * The task lists show for one worker at a time; the PDF has them for everyone in it. Text only.
 */
export const ScoreSummarySection: React.FC<{ from: string; to: string; period: string; canExport: boolean }> = ({ from, to, period, canExport }) => {
  // Kept when leaving the page and coming back, like the other report filters.
  // Workers, several at once (comma-separated); one chosen shows that worker's tasks.
  const [workerIds, setWorkerIds] = usePersistentString('score-summary.worker')
  const pickedWorkers = splitList(workerIds)
  const workerId = pickedWorkers.length === 1 ? pickedWorkers[0] : ''
  // Departments, several at once ("none" = workers without a department); also kept when leaving the page.
  const [departmentIds, setDepartmentIds] = usePersistentString('score-summary.departments')
  const allWorkers = useApi<User[]>('/api/users', { role: 'WORKER', excludeTest: '1' })
  const departments = useApi<Department[]>('/api/departments')
  const pickedDepts = splitList(departmentIds)
  // The Worker list offers only the chosen departments' workers.
  const workers = {
    ...allWorkers,
    data: allWorkers.data && (pickedDepts.length ? allWorkers.data.filter((w) => pickedDepts.includes(w.departmentId ?? 'none')) : allWorkers.data)
  }
  const query = { from, to, workerId: workerIds || undefined, departmentId: departmentIds || undefined }
  const { data, error, loading, reload } = useApi<ScoreReport>('/api/reports/score-summary', query)
  const [downloading, setDownloading] = useState(false)
  const notify = useToast()

  const downloadPdf = async () => {
    setDownloading(true)
    try {
      const name = await download('/api/reports/score-summary.pdf', query, `Worker-Score-Report-${from.replace(/-/g, '')}.pdf`)
      notify('success', 'Worker Score Report downloaded', name)
    } catch (err) {
      notify('error', 'Could not create the PDF', errorText(err))
    } finally {
      setDownloading(false)
    }
  }

  const t = data?.totals
  const selected = workerId ? data?.workers.find((w) => w.workerId === workerId) : undefined
  const workerName = workerId ? (data?.worker?.name ?? allWorkers.data?.find((w) => w.id === workerId)?.name ?? 'Selected worker') : pickedWorkers.length ? `${pickedWorkers.length} workers` : null
  const dates = data ? `${dmy(data.from)} to ${dmy(data.to)}` : period

  // Best first, as in the report format; grouped by the worker's department.
  const ranked = [...(data?.workers ?? [])].sort((a, b) => b.score - a.score || b.completed + b.exceptions - (a.completed + a.exceptions) || a.name.localeCompare(b.name))
  const deptOf = new Map((allWorkers.data ?? []).map((u) => [u.id, u.departmentName ?? 'No department']))
  const groups = new Map<string, WorkerScore[]>()
  for (const w of ranked) {
    const d = deptOf.get(w.workerId) ?? 'No department'
    groups.set(d, [...(groups.get(d) ?? []), w])
  }
  // Workers on leave without tasks have no score: not in the average or the best performer.
  const scored = ranked.filter((w) => !onLeaveOnly(w))
  const best = scored[0]
  const average = scored.length ? Math.round((scored.reduce((n, w) => n + w.score, 0) / scored.length) * 100) / 100 : 0

  return (
    <>
      <section className="card px-3 py-2.5 flex flex-wrap items-end gap-2.5" aria-label="Department and worker filters">
        <div className="min-w-0 basis-full sm:basis-auto sm:flex-none sm:w-56">
          <MultiSelect
            label="Department"
            value={departmentIds}
            onChange={(next) => {
              setDepartmentIds(next)
              // A worker outside the chosen departments is no longer offered: show the departments instead.
              const picked = splitList(next)
              if (picked.length) {
                const keep = pickedWorkers.filter((id) => {
                  const w = allWorkers.data?.find((u) => u.id === id)
                  return !w || picked.includes(w.departmentId ?? 'none')
                })
                if (keep.length !== pickedWorkers.length) setWorkerIds(keep.join(','))
              }
            }}
            allLabel="All departments"
            options={[...(departments.data ?? []).map((d) => ({ value: d.id, label: d.name })), { value: 'none', label: 'No department' }]}
          />
        </div>
        <div className="min-w-0 basis-full sm:basis-auto sm:flex-none sm:w-64">
          <MultiSelect
            label="Worker"
            className="sm:w-64"
            value={workerIds}
            onChange={setWorkerIds}
            allLabel="All workers"
            options={(workers.data ?? []).map((w) => ({ value: w.id, label: `${w.name} (${w.employeeId})${w.isActive === false ? ' · disabled' : ''}` }))}
          />
        </div>
        {(workerIds || departmentIds) && (
          <Button
            size="field"
            variant="ghost"
            onClick={() => {
              setWorkerIds('')
              setDepartmentIds('')
            }}
            icon={<X className="w-3.5 h-3.5" />}
          >
            Clear Filters
          </Button>
        )}
        {canExport && (
          <Button size="field" variant="primary" className="sm:ml-auto" onClick={downloadPdf} loading={downloading} disabled={!data} icon={<FileText className="w-3.5 h-3.5" />}>
            Download PDF
          </Button>
        )}
        <p className="basis-full text-[13px] text-ink-muted">
          {workerName ? `${workerName} · ${period}.` : `${data?.departments?.length ? data.departments.join(', ') : 'All workers'} · ${period}.`}
          {workerId ? ' ' : ' Choose one worker to see each missed and completed task. '}
          The PDF has the score summary only.
        </p>
      </section>

      {/* Keeps the last figures on screen while new dates or another worker load. */}
      <DataState loading={loading} error={error} onRetry={reload} empty={data ? false : undefined}>
        <h2 className="mx-auto w-fit max-w-full rounded-lg border border-due-line bg-due-bg px-5 py-2.5 text-center text-[14px] font-bold uppercase tracking-[0.04em] text-ink">
          Worker Score Report — {dates}
        </h2>

        {t && (
          <div className="grid grid-cols-2 xl:grid-cols-4 gap-3">
            <SummaryCard label="Total workers" value={t.workers} />
            <SummaryCard label="Average score" value={average} />
            <SummaryCard label="Tasks done" value={(t.completed + t.exceptions).toLocaleString('en-IN')} meta={`of ${t.assigned.toLocaleString('en-IN')} assigned · ${t.missed} missed`} />
            <SummaryCard label="Best performer" value={best?.name ?? '—'} meta={best ? `Score: ${best.score}` : undefined} highlight />
          </div>
        )}

        {!ranked.length ? (
          <p className="card px-4 py-8 text-center text-[14px] text-ink-muted">No assigned tasks in this period.</p>
        ) : (
          [...groups].map(([dept, list]) => (
            <section key={dept} className="card overflow-hidden" aria-label={`${dept} worker scores`}>
              <h3 className="flex items-center justify-center gap-2 border-b border-due-line bg-due-bg px-4 py-3 text-center text-[14px] font-bold uppercase tracking-[0.04em] text-ink">
                {dept} — Worker Score | {dates}
                <span title={SCORE_HINT} className="text-ink-muted" aria-label="How the score is counted">
                  <Info className="w-4 h-4" />
                </span>
              </h3>
              <ul className="space-y-2 px-3 py-4 sm:px-5">
                {list.map((w) => (
                  <ScoreBar key={w.workerId} w={w} color={BAR_COLORS[ranked.indexOf(w) % BAR_COLORS.length]} selected={w.workerId === workerId} photos={<PhotosButton compact title={w.name} detail={period} query={{ from, to, workerId: w.workerId }} />} onPick={() => setWorkerIds(w.workerId === workerId ? '' : w.workerId)} />
                ))}
              </ul>
              {!workerId && <p className="border-t border-line px-4 py-2 text-center text-[12.5px] text-ink-muted">Click a worker to see their missed and completed tasks.</p>}
            </section>
          ))
        )}

        {selected && <WorkerTasks w={selected} />}
      </DataState>
    </>
  )
}

/** One worker's missed tasks (with the points each deducted), then completed and exception tasks (points kept). */
const WorkerTasks: React.FC<{ w: WorkerScore }> = ({ w }) => {
  const missed = w.missedTasks ?? []
  const done = w.completedTasks ?? []
  return (
    <>
      <p className="card px-4 py-3 text-[14px] text-ink-secondary">
        <span className="font-semibold text-ink">{w.name}:</span> {w.completed + w.exceptions} of {w.assigned} tasks done = {w.completionRate}% completion; {w.completionRate}% − 100 ={' '}
        <span className={`font-semibold ${scoreTone(w.score)}`}>{w.score}</span>. Each task is worth {w.pointsPerTask.toFixed(2)} points, so the {w.missed} missed task
        {w.missed === 1 ? '' : 's'} deducted {w.deduction.toFixed(2)}.{w.pending ? ` ${w.pending} task${w.pending === 1 ? ' is' : 's are'} still open and not counted yet.` : ''}
      </p>

      <Card className="overflow-hidden">
        <CardHeader icon={<XCircle className="w-4 h-4" />} title={`Missed tasks (${missed.length})`} subtitle={`${w.name} · ${pts(-w.deduction)} points`} />
        {missed.length === 0 ? (
          <p className="px-4 py-6 text-center text-[14px] text-success">No missed tasks.</p>
        ) : (
          <div className="overflow-x-auto lg:max-h-[480px] lg:overflow-y-auto">
            <table className="data-table stack-sm">
              <thead>
                <tr>
                  <th className="num">#</th>
                  <th>Scheduled</th>
                  <th>Due by</th>
                  <th>Task</th>
                  <th>Machine</th>
                  <th>Shift</th>
                  <th className="num">Deduction</th>
                </tr>
              </thead>
              <tbody>
                {missed.map((t, i) => (
                  <tr key={t.id}>
                    <td className="num text-ink-muted">{i + 1}</td>
                    <td>
                      <When iso={t.scheduledAt} />
                    </td>
                    <td className="whitespace-nowrap">{t.dueBy ? formatTime(t.dueBy) : '—'}</td>
                    <td>
                      <TaskName t={t} />
                    </td>
                    <td>{t.machine ?? '—'}</td>
                    <td className="whitespace-nowrap">{t.shift ?? '—'}</td>
                    <td className="num font-semibold text-missed">{pts(t.points)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card className="overflow-hidden">
        <CardHeader icon={<CheckCircle2 className="w-4 h-4" />} title={`Completed tasks (${done.length})`} subtitle={`${w.name} · completed and exception tasks keep their points`} />
        {done.length === 0 ? (
          <p className="px-4 py-6 text-center text-[14px] text-ink-muted">No completed tasks.</p>
        ) : (
          <div className="overflow-x-auto lg:max-h-[560px] lg:overflow-y-auto">
            <table className="data-table stack-sm">
              <thead>
                <tr>
                  <th className="num">#</th>
                  <th>Scheduled</th>
                  <th>Submitted</th>
                  <th>Task</th>
                  <th>Machine</th>
                  <th>Status</th>
                  <th className="num">Earned</th>
                </tr>
              </thead>
              <tbody>
                {done.map((t, i) => (
                  <tr key={t.id}>
                    <td className="num text-ink-muted">{i + 1}</td>
                    <td>
                      <When iso={t.scheduledAt} />
                    </td>
                    <td>
                      <When iso={t.submittedAt} />
                    </td>
                    <td>
                      <TaskName t={t} />
                    </td>
                    <td>{t.machine ?? '—'}</td>
                    <td className="whitespace-nowrap">
                      <div className={`font-semibold ${t.outcome === 'EXCEPTION' ? 'text-exception' : 'text-success'}`}>{t.outcome === 'EXCEPTION' ? 'Exception' : 'Completed'}</div>
                      <div className={`text-[13px] ${t.lateMinutes !== null ? 'text-exception' : 'text-ink-muted'}`}>{t.lateMinutes !== null ? lateText(t.lateMinutes) : 'On time'}</div>
                    </td>
                    <td className="num font-semibold text-success">{pts(t.points)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  )
}
