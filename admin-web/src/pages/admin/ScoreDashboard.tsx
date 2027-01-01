import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Camera,ChevronDown, ChevronRight, Download, Gauge, Play, RefreshCw, Search, SlidersHorizontal, Video, X } from 'lucide-react'
import type { DashboardData, PerformanceFilterValues, PerformanceResult } from '../../types'
import { useApi } from '../../lib/useApi'
import { useAuth } from '../../lib/auth'
import { api, download, errorText, mediaUrl } from '../../lib/api'
import { addDaysKey, dateKey, formatDateKey, formatTime } from '../../lib/format'
import { useCanSeePhotos, usePhotos, type PhotoItem } from '../../lib/photos'
import { Button } from '../../components/common/Button'
import { DataState } from '../../components/common/DataState'
import { PageHeader } from '../../components/common/PageHeader'
import { inputClass } from '../../components/common/Form'
import { DateInput } from '../../components/common/DateTimeInputs'
import { MultiSelect } from '../../components/common/FilterBar'
import { FilterSheet, FilterSheetButton } from '../../components/common/FilterSheet'
import { usePhone } from '../../lib/usePhone'
import { MediaViewer } from '../../components/common/EvidenceViewer'
import { useToast } from '../../components/common/Toast'
import { IconButton, Segmented } from '../../components/ui/Toolbar'
import { RoundsCard, type RoundRow } from './RoundsCard'
import { MyScoreCard, MyScoreSheet, MyScoreWorkers, averageScore, type ScoreLine } from './MyScoreCard'
import { OwnerReportButton } from './OwnerReport'
import { SCORE_INFO } from './scoreParts'
import { ChecksDrawer, ClosureBanner, RESULT_NAME, SplitBar, SummaryTiles, type ChecksQuery, type ResultKey, type Totals } from './DashboardParts'
import { useCanOpen } from '../../components/layout/Sidebar'
import { checkTypeOptions } from '../../lib/checkTypes'

/**
 * Score Dashboard: every worker's overall, week and today score in one table, with the chosen dates'
 * completed, exception and missed checks and their photos and videos. Clicking a worker opens all of
 * theirs beside the table, with that worker's report downloads. Everything uses the existing APIs,
 * so the figures are the same as on Worker Performance and Reports.
 */

interface Score {
  assigned: number
  done: number
  completed: number
  exceptions: number
  missed: number
  pending: number
  score: number | null
}
interface WeeklyReport {
  weekStart: string
  days: string[]
  rows: {
    workerId: string
    name: string
    employeeId: string
    department: string | null
    days: Score[]
    week: Score
  }[]
}
interface OverallReport {
  asOf: string
  rows: {
    workerId: string
    name: string
    employeeId: string
    department: string | null
    overall: Score
  }[]
}
interface MediaCounts {
  workers: { workerId: string; photos: number; videos: number }[]
}

interface Row {
  workerId: string
  name: string
  employeeId: string
  department: string | null
  overall: Score | null
  week: Score | null
  today: Score | null
  completed: number
  exceptions: number
  missed: number
  assigned: number
  open: number
  photos: number
  videos: number
  /** This week's days, Sunday to Saturday, for the trend bars. */
  trend: Score[]
}

/** Accounts left off the Dashboard at the user's request (ajay.p, ajay.p75): their cards and the figures on top. */
const HIDDEN_EMPLOYEE_IDS = new Set(['GP3-205', 'GP3-206'])

/** This week's Sunday (plant date); a week runs Sunday to Saturday. */
const weekSunday = () => addDaysKey(dateKey(), -new Date(`${dateKey()}T00:00:00Z`).getUTCDay())
const PRESETS = [
  { label: 'Today', from: () => dateKey(), to: () => dateKey() },
  // "This week" only: a separate "7 days" was nearly the same and confusing.
  { label: 'This week', from: weekSunday, to: () => dateKey() },
  {
    label: '30 days',
    from: () => addDaysKey(dateKey(), -29),
    to: () => dateKey()
  }
]

// Rounded down like the server's: any missed check shows as at least -1.
const scoreOf = (done: number, assigned: number) => (assigned ? Math.floor((done * 100) / assigned) - 100 : null)
/** The exact score with two decimals ("-0.32%"), shown next to the rounded one when they differ. */
const exactOf = (done: number, assigned: number) => {
  if (!assigned) return null
  const exact = (done * 100) / assigned - 100
  return Math.abs(exact - Math.floor((done * 100) / assigned) + 100) < 0.005 ? null : `${exact.toFixed(2)}%`
}
/** "-1%" with the exact figure after it, small: "-1% (-0.32%)". */
const Exact: React.FC<{ done: number; assigned: number }> = ({ done, assigned }) => {
  const e = exactOf(done, assigned)
  return e ? <span className="ml-1 font-sans text-[0.5em] font-bold align-middle opacity-80">({e})</span> : null
}
const periodText = (from: string, to: string) => (from === to ? formatDateKey(from) : `${formatDateKey(from)} – ${formatDateKey(to)}`)
const fmt = (n: number) => n.toLocaleString('en-IN')
const subOf = (r: Pick<Row, 'name' | 'employeeId' | 'department'>) => [r.employeeId.toLowerCase() === r.name.toLowerCase() ? null : r.employeeId, r.department].filter(Boolean).join(' · ')

/**
 * A worker's status for the chosen dates, from the same score bands as Worker Performance:
 * nothing missed is On track, down to −20% is Watch, below that is Action needed.
 */
type Status = 'act' | 'watch' | 'ok' | 'none'
const statusOf = (r: Row): Status => {
  const s = scoreOf(r.completed + r.exceptions, r.assigned)
  return s === null ? 'none' : s === 0 ? 'ok' : s >= -20 ? 'watch' : 'act'
}
const STATUS: Record<Status, { label: string; cls: string; avatar: string }> = {
  act: { label: 'Action needed', cls: 'bg-pw-pink text-white', avatar: 'bg-pw-pink text-white' },
  watch: { label: 'Watch', cls: 'bg-pw-yellow text-pw-ink', avatar: 'bg-pw-yellow text-pw-ink' },
  ok: { label: 'On track', cls: 'bg-surface text-ink', avatar: 'bg-surface text-ink' },
  none: { label: 'No checks', cls: 'bg-surface text-ink-faint border-dashed', avatar: 'bg-surface text-ink-faint' }
}
const STATUS_ORDER: Record<Status, number> = { act: 0, watch: 1, ok: 2, none: 3 }

interface HourSlot {
  hour: number
  done: number
  missed: number
  open: number
}
interface TodayHours {
  day: string
  workers: { workerId: string; hours: HourSlot[]; lastMissedAt: string | null }[]
}

/** One plain line on what happened in the chosen dates. */
function noteOf(r: Row, lastMissedAt: string | null) {
  if (!r.assigned) return r.open ? `${fmt(r.open)} ${r.open === 1 ? 'task' : 'tasks'} still to come` : 'No checks in these dates'
  if (r.missed) return `${fmt(r.missed)} ${r.missed === 1 ? 'task' : 'tasks'} missed${lastMissedAt ? ` · last today at ${formatTime(lastMissedAt)}` : ''}`
  if (r.exceptions) return `All done · ${fmt(r.exceptions)} with exception`
  return 'All tasks done'
}

/** Ring colour of a worker's card, by status. */
const RING: Record<Status, string> = { act: 'border-pw-pink', watch: 'border-pw-yellow', ok: 'border-success', none: 'border-line-strong' }
const DAY_LETTER = (day: string) => 'SMTWTFS'[new Date(`${day}T00:00:00Z`).getUTCDay()]

/**
 * One bar per day of this week: as tall as the share of that day's checks done, coloured by its score
 * band (all done, Watch, Action needed); a dashed stub when nothing was due. Today's letter is bold.
 */
const Trend: React.FC<{ days: Score[]; dates: string[] }> = ({ days, dates }) => {
  const today = dateKey()
  if (!days.length) return null
  return (
    <span className="block mt-3">
      <span className="flex items-end gap-1.5 h-[52px] border-b-2 border-ink">
        {days.map((d, i) => {
          const share = d.assigned ? Math.max(8, Math.round((d.done * 100) / d.assigned)) : 0
          const tone = d.score == null ? '' : d.score === 0 ? 'bg-success' : d.score >= -20 ? 'bg-exception' : 'bg-missed'
          // The tooltip opens over the bar; the first and last day align to the edge so it stays on the card.
          const align = i === 0 ? 'left-0' : i === days.length - 1 ? 'right-0' : 'left-1/2 -translate-x-1/2'
          const scoreCls = d.score == null ? 'text-ink-faint' : d.score === 0 ? 'text-success' : d.score >= -20 ? 'text-exception' : 'text-missed'
          return (
            <span key={dates[i] ?? i} className="group relative flex-1 h-full flex items-end rounded-[4px] transition-colors hover:bg-subtle">
              <span className={`block w-full rounded-t-[4px] border-2 border-b-0 border-ink transition-transform group-hover:-translate-y-0.5 ${d.assigned ? tone : 'border-dashed bg-surface'}`} style={{ height: `${share}%` }} />
              <span role="tooltip" className={`pointer-events-none absolute bottom-full mb-2 z-20 hidden group-hover:block whitespace-nowrap rounded-md border-2 border-ink bg-surface px-2.5 py-1.5 shadow-[3px_3px_0_0_var(--color-pw-ink)] ${align}`}>
                <span className="block text-[11.5px] font-extrabold uppercase tracking-[0.04em] text-ink-muted">{formatDateKey(dates[i])}</span>
                <span className={`block font-display text-[20px] leading-tight tabular-nums ${scoreCls}`}>{d.assigned ? `${d.score}%` : 'No checks'}{d.assigned > 0 && <Exact done={d.done} assigned={d.assigned} />}</span>
                {d.assigned > 0 && (
                  <span className="block text-[12px] font-semibold text-ink-muted tabular-nums">
                    {fmt(d.done)} of {fmt(d.assigned)} done{d.missed ? ` · ${fmt(d.missed)} missed` : ''}
                  </span>
                )}
              </span>
            </span>
          )
        })}
      </span>
      <span className="flex gap-1.5 mt-1">
        {days.map((_, i) => (
          <span key={dates[i] ?? i} className={`flex-1 text-center text-[11px] font-extrabold ${dates[i] === today ? 'text-ink' : 'text-ink-muted'}`}>
            {DAY_LETTER(dates[i])}
          </span>
        ))}
      </span>
    </span>
  )
}

/** A summary figure as a stamp card; the attention one turns pink when there is something to see. */
const Stat: React.FC<{ label: string; /** The label where three figures share a phone's width. */ short: string; value: string; sub?: string; hot?: boolean; on?: boolean; onClick?: () => void }> = ({ label, short, value, sub, hot, on, onClick }) => {
  const body = (
    <>
      <span className={`block text-[12.5px] lg:text-[11.5px] font-extrabold lg:uppercase lg:tracking-[0.06em] ${hot ? 'text-white' : 'text-ink-muted'}`}>
        <span className="lg:hidden">{short}</span>
        <span className="hidden lg:inline">{label}</span>
      </span>
      <span className={`block font-display text-[28px] sm:text-[32px] leading-none mt-1 tabular-nums ${hot ? 'text-white' : 'text-ink'}`}>{value}</span>
      {sub && <span className={`hidden lg:block mt-1.5 text-[12.5px] font-bold truncate ${hot ? 'text-white' : 'text-ink-muted'}`}>{sub}</span>}
    </>
  )
  const cls = `block w-full h-full text-left px-3 lg:px-4 py-3 ${hot ? 'bg-accent-fill lg:bg-pw-pink' : 'bg-surface'} ${on ? 'ring-3 ring-pw-ink' : ''}`
  return onClick ? (
    <button type="button" onClick={onClick} aria-pressed={on} className={`${cls} transition-transform hover:-translate-y-0.5`}>
      {body}
    </button>
  ) : (
    <div className={cls}>{body}</div>
  )
}

const filterLabel = 'block text-[12.5px] font-medium text-ink-muted mb-1'

/** The page refreshes itself this often while it shows today. */
const REFRESH_MS = 60_000

export const ScoreDashboard: React.FC<{
  onViewCheck?: (id: string) => void
  onOpenExceptions?: () => void
}> = ({ onViewCheck, onOpenExceptions }) => {
  // Opens on today.
  const [from, setFrom] = useState(() => dateKey())
  const [to, setTo] = useState(() => dateKey())
  const [activityId, setActivityId] = useState('')
  const [workerId, setWorkerId] = useState('')
  const [jobInput, setJobInput] = useState('')
  const [jobNo, setJobNo] = useState('')
  const [picked, setPicked] = useState<string | null>(null)
  const [showAll, setShowAll] = useState(false)
  const [moreFilters, setMoreFilters] = useState(false)
  const [pickDates, setPickDates] = useState(false)
  const phone = usePhone()
  const [sheet, setSheet] = useState(false)
  const [scoreSheet, setScoreSheet] = useState(false)
  const [drawer, setDrawer] = useState<{
    query: ChecksQuery
    title: string
  } | null>(null)
  const { can, user } = useAuth()
  const canOpen = useCanOpen()
  const canPhotos = useCanSeePhotos()
  // Each part follows its own permission: scores (Worker Performance), the plant's figures (Quality
  // Monitoring), the lists of checks (checks, dashboard or reports) and a check's detail page.
  const canPerf = can('performance')
  const canPlant = can('dashboard') || can('checks') || can('exceptions')
  const canList = can('checks') || can('dashboard') || can('reports')
  // A Manager's page leads with their own score, the average of their workers'.
  const manager = user?.role === 'MANAGER' && canPerf
  const canDetail = (['checks', 'dashboard', 'exceptions', 'jobs'] as const).some((t) => canOpen(t))
  const viewCheck = canDetail ? onViewCheck : undefined

  const filters = { activityId, workerId, jobNo }
  const period = useApi<PerformanceResult>(canPerf ? '/api/performance/workers' : null, { from, to, ...filters })
  const weekly = useApi<WeeklyReport>(canPerf ? '/api/performance/weekly' : null, filters)
  const lastWeek = useApi<WeeklyReport>(manager ? '/api/performance/weekly' : null, { week: addDaysKey(weekSunday(), -7) })
  const overall = useApi<OverallReport>(canPerf ? '/api/performance/overall' : null, filters)
  const todayHours = useApi<TodayHours>(canPerf ? '/api/performance/today-hours' : null, filters)
  // The rounds of one day; a longer period would be hundreds of lines.
  const rounds = useApi<{ rounds: RoundRow[] }>(canPerf && from === to ? '/api/performance/rounds' : null, { from, to, ...filters })
  const media = useApi<MediaCounts>(canPhotos && canPerf ? '/api/photos/counts' : null, { from, to, ...filters })
  const values = useApi<PerformanceFilterValues>(canPerf ? '/api/performance/filter-values' : null)
  const plant = useApi<DashboardData>(canPlant ? '/api/dashboard' : null, {
    from,
    to
  })
  const poList = useApi<{ jobNos: string[] }>(can('reports') ? '/api/reports/filter-values' : null, { from, to })

  const rows = useMemo<Row[]>(() => {
    const today = weekly.data?.days.indexOf(dateKey()) ?? -1
    const byId = new Map<string, Row>()
    const row = (w: { workerId: string; name: string; employeeId: string; department?: string | null }) => {
      let r = byId.get(w.workerId)
      if (!r) {
        r = {
          workerId: w.workerId,
          name: w.name,
          employeeId: w.employeeId,
          department: w.department ?? null,
          overall: null,
          week: null,
          today: null,
          completed: 0,
          exceptions: 0,
          missed: 0,
          assigned: 0,
          open: 0,
          photos: 0,
          videos: 0,
          trend: []
        }
        byId.set(w.workerId, r)
      }
      if (!r.department && w.department) r.department = w.department
      return r
    }
    for (const w of weekly.data?.rows ?? []) {
      const r = row(w)
      r.week = w.week
      r.today = today >= 0 ? w.days[today] : null
      r.trend = w.days
    }
    for (const w of overall.data?.rows ?? []) row(w).overall = w.overall
    for (const w of period.data?.workers ?? []) {
      const r = row({
        workerId: w.workerId,
        name: w.workerName,
        employeeId: w.employeeId
      })
      Object.assign(r, {
        completed: w.completed,
        exceptions: w.exceptions,
        missed: w.missed,
        assigned: w.assigned,
        open: w.open
      })
    }
    for (const m of media.data?.workers ?? []) {
      const r = byId.get(m.workerId)
      if (r) Object.assign(r, { photos: m.photos, videos: m.videos })
    }
    // Action needed first, then Watch, On track and No checks; the lowest score leads within each.
    const key = (r: Row) => scoreOf(r.completed + r.exceptions, r.assigned) ?? 1
    return [...byId.values()]
      .filter((r) => !HIDDEN_EMPLOYEE_IDS.has(r.employeeId.toUpperCase()))
      .sort((a, b) => STATUS_ORDER[statusOf(a)] - STATUS_ORDER[statusOf(b)] || key(a) - key(b) || a.name.localeCompare(b.name))
  }, [weekly.data, overall.data, period.data, media.data])

  const chosen = rows.find((r) => r.workerId === picked) ?? null
  const loading = period.loading || weekly.loading || overall.loading
  const error = period.error || weekly.error || overall.error
  const reload = () => {
    period.reload()
    weekly.reload()
    lastWeek.reload()
    overall.reload()
    todayHours.reload()
    rounds.reload()
    media.reload()
    plant.reload()
  }
  // While it shows today the figures follow the plant, once a minute.
  const live = to >= dateKey()
  const reloadRef = useRef(reload)
  reloadRef.current = reload
  useEffect(() => {
    if (!live) return
    const timer = setInterval(() => reloadRef.current(), REFRESH_MS)
    return () => clearInterval(timer)
  }, [live])

  const totals: Totals | null = canPerf
    ? period.data
      ? {
          checks: period.data.totals.assigned + period.data.totals.open,
          completed: period.data.totals.completed,
          exceptions: period.data.totals.exceptions,
          missed: period.data.totals.missed,
          open: period.data.totals.open,
          score: period.data.totals.assigned ? period.data.totals.score : null
        }
      : null
    : plant.data
      ? {
          checks: plant.data.kpi.scheduled,
          completed: plant.data.kpi.completed,
          exceptions: plant.data.kpi.exceptions,
          missed: plant.data.kpi.missed,
          open: plant.data.kpi.open,
          score: null
        }
      : null
  const openChecks = (result: ResultKey, extra: Partial<ChecksQuery> = {}, who?: string) =>
    setDrawer({
      query: { from, to, ...filters, result, ...extra },
      title: who ? `${RESULT_NAME[result]} · ${who}` : RESULT_NAME[result]
    })
  const activePreset = PRESETS.find((p) => p.from() === from && p.to() === to)?.label ?? ''
  // The From and To boxes show only when asked for, or when the dates are not one of the quick choices.
  const datesOpen = pickDates || !activePreset
  const filtered = !!(activityId || workerId || jobNo)
  const clear = () => {
    setFrom(dateKey())
    setTo(dateKey())
    setPickDates(false)
    setActivityId('')
    setWorkerId('')
    setJobInput('')
    setJobNo('')
  }
  const query = { from, to, ...filters }
  const hoursOf = useMemo(() => new Map((todayHours.data?.workers ?? []).map((w) => [w.workerId, w])), [todayHours.data])
  const counts = rows.reduce((c, r) => ({ ...c, [statusOf(r)]: c[statusOf(r)] + 1 }), { act: 0, watch: 0, ok: 0, none: 0 } as Record<Status, number>)
  const attention = counts.act + counts.watch
  // Only the workers who need help are listed first; the rest are one button away. A chosen worker or
  // nobody needing help lists everyone.
  const problems = rows.filter((r) => ['act', 'watch'].includes(statusOf(r)))
  const everyone = showAll || attention === 0 || !!workerId
  const rest = rows.filter((r) => !problems.includes(r))
  const shown = everyone ? rows : problems
  const others = rows.length - problems.length
  // Summed from the listed workers, so hidden accounts are not counted.
  const t = period.data
    ? rows.reduce(
        (a, r) => ({ assigned: a.assigned + r.assigned, completed: a.completed + r.completed, exceptions: a.exceptions + r.exceptions, missed: a.missed + r.missed }),
        { assigned: 0, completed: 0, exceptions: 0, missed: 0 }
      )
    : undefined
  const doneShare = t?.assigned ? Math.floor(((t.completed + t.exceptions) * 100) / t.assigned) : null
  const mostMissed = rows.reduce<Row | null>((m, r) => (r.missed > (m?.missed ?? 0) ? r : m), null)
  const weekDays = weekly.data?.days ?? []

  // The score is of all their work, so it steps aside while a filter shows only part of it.
  // Without its figures the page shows the ordinary list, which says what went wrong.
  const myScore = manager && !filtered && !(error && !(period.data && weekly.data))
  const lineOf = (r: { workerId: string; name: string }, s: Pick<Score, 'assigned' | 'missed' | 'score'> | null): ScoreLine => ({
    id: r.workerId,
    name: r.name,
    assigned: s?.assigned ?? 0,
    missed: s?.missed ?? 0,
    score: s?.score ?? null
  })
  const periodLines = rows.map((r) => lineOf(r, { ...r, score: scoreOf(r.completed + r.exceptions, r.assigned) }))
  const todayLines = rows.map((r) => lineOf(r, r.today))
  const weekLines = rows.map((r) => lineOf(r, r.week))
  const lastWeekLines = (lastWeek.data?.rows ?? []).filter((r) => !HIDDEN_EMPLOYEE_IDS.has(r.employeeId.toUpperCase())).map((r) => lineOf(r, r.week))
  const periodLabel = activePreset || periodText(from, to)
  const scorePeriods = [
    ...(['Today', 'This week'].includes(activePreset) ? [] : [{ label: activePreset || 'Dates', lines: periodLines }]),
    { label: 'Today', lines: activePreset === 'Today' ? periodLines : todayLines },
    { label: 'This week', lines: activePreset === 'This week' ? periodLines : weekLines },
    { label: 'Last week', lines: lastWeekLines }
  ]
  const myScoreCard = myScore && (
    <MyScoreCard
      period={['Today', 'This week'].includes(activePreset) ? activePreset.toLowerCase() : `· ${periodLabel}`}
      lines={periodLines}
      loading={!period.data || !weekly.data}
      days={weekDays.map((date, i) => ({ date, score: averageScore(rows.map((r) => r.trend[i]?.score ?? null)) }))}
      week={averageScore(weekLines.map((l) => l.score))}
      lastWeek={averageScore(lastWeekLines.map((l) => l.score))}
      onOpen={phone ? () => setScoreSheet(true) : undefined}
    />
  )

  const dateSwitch = (
    <Segmented
      label="Dates"
      className={phone ? 'w-full [&>button]:flex-1 [&>button]:justify-center [&>button]:px-1.5' : ''}
      value={datesOpen ? 'Dates' : activePreset}
      onChange={(label) => {
        if (label === 'Dates') {
          setPickDates(true)
          return
        }
        const p = PRESETS.find((x) => x.label === label)
        if (p) {
          setPickDates(false)
          setFrom(p.from())
          setTo(p.to())
        }
      }}
      options={[...PRESETS.map((p) => ({ value: p.label, label: phone ? p.label.replace('This week', 'Week') : p.label })), { value: 'Dates', label: 'Dates' }]}
    />
  )
  const dateInputs = datesOpen && (
    <>
      <label className="min-w-0">
        <span className={filterLabel}>From</span>
        <DateInput
          value={from}
          max={to}
          onChange={(e) => {
            const v = e.target.value
            setFrom(v)
            if (v && to && v > to) setTo(v)
          }}
          className="sm:w-[150px] lg:w-[132px]"
        />
      </label>
      <label className="min-w-0">
        <span className={filterLabel}>To</span>
        <DateInput
          value={to}
          min={from}
          onChange={(e) => {
            const v = e.target.value
            setTo(v)
            if (v && from && v < from) setFrom(v)
          }}
          className="sm:w-[150px] lg:w-[132px]"
        />
      </label>
    </>
  )
  const moreFields = (
    <>
      <MultiSelect
        label="Check type"
        value={activityId}
        onChange={setActivityId}
        allLabel="All check types"
        options={checkTypeOptions(values.data?.activities ?? [])}
      />
      <MultiSelect
        label="Worker"
        value={workerId}
        onChange={setWorkerId}
        allLabel="All workers"
        options={(values.data?.workers ?? []).map((w) => ({
          value: w.id,
          label: w.name
        }))}
      />
      <form
        className="min-w-0 col-span-2 sm:col-auto"
        role="search"
        onSubmit={(e) => {
          e.preventDefault()
          setJobNo(jobInput.trim())
        }}
      >
        <label className={filterLabel} htmlFor="score-po">
          PO No.
        </label>
        <div className="relative sm:w-[190px]">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-ink-faint pointer-events-none" aria-hidden />
          <input
            id="score-po"
            type="search"
            list="score-po-list"
            value={jobInput}
            onChange={(e) => {
              setJobInput(e.target.value)
              // Emptied, or a PO No. picked from the list: apply at once.
              const v = e.target.value.trim()
              if (!v || poList.data?.jobNos.includes(v)) setJobNo(v)
            }}
            onBlur={() => setJobNo(jobInput.trim())}
            placeholder="Search PO No."
            className={`${inputClass} pl-8 ${jobNo ? 'border-accent bg-accent-soft/40' : ''}`}
          />
          <datalist id="score-po-list">
            {(poList.data?.jobNos ?? []).map((j) => (
              <option key={j} value={j} />
            ))}
          </datalist>
        </div>
      </form>
    </>
  )

  /** One worker of the list: opens their panel. */
  const workerCard = (r: Row) => {
    const on = r.workerId === picked
    const st = statusOf(r)
    const s = scoreOf(r.completed + r.exceptions, r.assigned)
    const note = noteOf(r, hoursOf.get(r.workerId)?.lastMissedAt ?? null)
    return (
      <li key={r.workerId} className="min-w-0">
        <button
          type="button"
          aria-pressed={on}
          title={`${r.name}: ${STATUS[st].label}`}
          onClick={() => setPicked(on ? null : r.workerId)}
          className={`card block w-full text-left p-3.5 transition-transform hover:-translate-y-0.5 focus-visible:outline-2 ${on ? 'ring-3 ring-pw-ink' : ''}`}
        >
          <span className="flex items-center gap-3">
            <span className={`w-12 h-12 shrink-0 rounded-full border-[5px] bg-surface grid place-content-center font-display text-[16px] uppercase text-ink ${RING[st]}`} aria-hidden>
              {r.name.slice(0, 1)}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block font-display uppercase text-[15px] leading-tight text-ink truncate">{r.name}</span>
              <span className="block mt-0.5 text-[12.5px] font-semibold text-ink-muted truncate">{note}</span>
            </span>
            <span className="text-right">
              <span className={`block font-display text-[24px] tabular-nums leading-none ${s === null ? 'text-ink-faint' : s === 0 ? 'text-success' : s >= -20 ? 'text-exception' : 'text-missed'}`}>
                {s === null ? '—' : `${s}%`}
                <Exact done={r.completed + r.exceptions} assigned={r.assigned} />
              </span>
              <span className="block mt-1 text-[11.5px] font-extrabold uppercase tracking-[0.04em] text-ink-muted">{STATUS[st].label}</span>
            </span>
          </span>
        </button>
      </li>
    )
  }

  const figures = canPerf ? (
    <div className="card grid grid-cols-3 overflow-hidden divide-x-2 divide-line-strong">
      <Stat
        label="Need attention"
        short="Attention"
        value={fmt(attention)}
        // Beside a Manager's score the figures have half the width: only what is not zero.
        sub={attention ? (myScore ? [counts.act && `${counts.act} action needed`, counts.watch && `${counts.watch} watch`].filter(Boolean).join(' · ') : `${counts.act} action needed · ${counts.watch} watch`) : 'Everyone is on track'}
        hot={attention > 0}
      />
      <Stat
        label="Missed tasks"
        short="Missed"
        value={t ? fmt(t.missed) : '—'}
        sub={mostMissed ? `Most: ${mostMissed.name} (${fmt(mostMissed.missed)})` : t ? 'Nothing missed' : undefined}
        onClick={canList && t?.missed ? () => openChecks('MISSED') : undefined}
      />
      <Stat
        label="Tasks done"
        short="Done"
        value={doneShare == null ? '—' : `${doneShare}%`}
        sub={t ? `${fmt(t.completed + t.exceptions)} of ${fmt(t.assigned)}${t.exceptions && !myScore ? ` · ${fmt(t.exceptions)} with exception` : ''}` : undefined}
        onClick={canList ? () => openChecks('COMPLETED') : undefined}
      />
    </div>
  ) : (
    <SummaryTiles totals={totals} onOpen={canList ? (result) => openChecks(result) : undefined} />
  )
  const workerPanel = chosen && (
    <WorkerPanel
      key={chosen.workerId}
      row={chosen}
      weekDays={weekDays}
      from={from}
      to={to}
      filters={filters}
      canPhotos={canPhotos}
      onClose={() => setPicked(null)}
      onOpenChecks={canList ? (result) => openChecks(result, { workerId: chosen.workerId }, chosen.name) : undefined}
    />
  )

  return (
    <div className="space-y-4">
      <PageHeader
        icon={<Gauge className="w-4.5 h-4.5" />}
        title="Dashboard"
        description={`${periodText(from, to)}${canPerf ? ` · ${rows.length} ${rows.length === 1 ? 'worker' : 'workers'}` : ''}`}
        info={`${manager ? 'My score is the average of your workers\' scores; a worker with no task counted in the dates is left out. ' : ''}Each card's ring and the figures on top follow the dates chosen above: nothing missed is On track, down to −20% is Watch, below −20% is Action needed. Open a worker to see this week day by day, photos and videos. ${SCORE_INFO}`}
        actions={
          <>
            {user?.role === 'SUPER_ADMIN' && <OwnerReportButton compact={phone} />}
            <DownloadMenu query={query} compact={phone} />
            <IconButton label="Refresh" size="md" onClick={reload} className="border border-line-strong bg-surface">
              <RefreshCw className={`w-4 h-4 ${loading && period.data ? 'animate-spin' : ''}`} />
            </IconButton>
          </>
        }
        beside={
          manager && !phone ? (
            <>
              {dateSwitch}
              <IconButton label="Filters" size="md" aria-expanded={moreFilters || filtered} onClick={() => setMoreFilters((v) => !v)} className="border-2 border-line-strong bg-surface">
                <SlidersHorizontal className="w-4 h-4" />
              </IconButton>
            </>
          ) : undefined
        }
      />

      {/* Filters: dates, check type, worker and PO No. On phones all but the dates are in a panel. */}
      {phone ? (
        <div className="space-y-2.5">
          <div className="flex items-center gap-2.5">
            <div className="flex-1 min-w-0">{dateSwitch}</div>
            {canPerf && <FilterSheetButton active={[activityId, workerId, jobNo].filter(Boolean).length} onClick={() => setSheet(true)} />}
          </div>
          {datesOpen && <div className="grid grid-cols-2 gap-2.5">{dateInputs}</div>}
          <FilterSheet isOpen={sheet} onClose={() => setSheet(false)} onClear={clear} doneLabel={`Show ${fmt(rows.length)} ${rows.length === 1 ? 'worker' : 'workers'}`}>
            {moreFields}
          </FilterSheet>
        </div>
      ) : manager && !datesOpen && !moreFilters && !filtered ? null : (
      <div className="card px-3 py-2.5">
        <div className="flex flex-wrap items-end gap-2.5">
          {!manager && dateSwitch}
          {dateInputs}
          {manager && (moreFilters || filtered) && moreFields}
          {canPerf && !manager && (
            <Button size="field" variant="outline" onClick={() => setMoreFilters((v) => !v)} aria-expanded={moreFilters || filtered} icon={<ChevronDown className={`w-3.5 h-3.5 transition-transform ${moreFilters || filtered ? 'rotate-180' : ''}`} />}>
              More filters{filtered ? ` (${[activityId, workerId, jobNo].filter(Boolean).length})` : ''}
            </Button>
          )}
          {(filtered || activePreset !== 'Today') && (
            <Button size="field" variant="ghost" onClick={clear} icon={<X className="w-3.5 h-3.5" />}>
              Clear
            </Button>
          )}
        </div>
        {/* Check type, worker and PO No. filter the scores; without Worker Performance they would change nothing. */}
        {canPerf && !manager && (moreFilters || filtered) && (
          <div className="flex flex-wrap items-end gap-2.5 mt-2.5 pt-2.5 border-t-2 border-line">
            {moreFields}
          </div>
        )}
      </div>
      )}

      {from === to && <ClosureBanner closure={plant.data?.closure ?? null} day={to} />}

      {myScore && !phone ? (
        // On a computer the score has the left half; the figures and every worker the right one. A
        // chosen worker's panel takes the list's place.
        <div className="grid grid-cols-2 gap-5">
          {myScoreCard}
          <div className="min-w-0 flex flex-col gap-4">
            {figures}
            {workerPanel || (
              <DataState loading={loading && !period.data} error={error} onRetry={reload} empty={!loading && rows.length === 0} emptyText="No workers yet">
                <MyScoreWorkers lines={periodLines} onPick={setPicked} />
              </DataState>
            )}
          </div>
        </div>
      ) : (
        <>
          {myScoreCard}
          {figures}
        </>
      )}

      {canPerf && !(myScore && !phone) && (
        <div className={`grid gap-4 items-start ${chosen ? 'lg:grid-cols-[minmax(0,1fr)_360px] 2xl:grid-cols-[minmax(0,1fr)_420px]' : ''}`}>
          <section className="card phone-plain min-w-0 overflow-hidden" aria-label="Workers">
            {(!everyone || (phone && attention > 0 && !workerId)) && (
              <h2 className="lg:px-4 lg:pt-3 max-lg:mb-2.5 font-display uppercase text-[16px] text-ink">
                Look at these first <span className="text-ink-muted text-[13px] font-sans normal-case font-bold">· {problems.length} {problems.length === 1 ? 'worker' : 'workers'}</span>
              </h2>
            )}
            <DataState loading={loading && !period.data} error={error} onRetry={reload} empty={!loading && shown.length === 0} emptyText={filtered ? 'No workers match the filters' : 'No workers yet'}>
              <ul className={`grid gap-3 lg:p-3 sm:grid-cols-2 ${chosen ? '2xl:grid-cols-3' : 'xl:grid-cols-3'}`} aria-label="Workers">
                {(phone && !workerId ? problems : shown).map(workerCard)}
              </ul>
              {phone && !workerId && rest.length > 0 && (
                <>
                  {attention > 0 && <h2 className="mt-5 mb-2.5 text-[16px] text-ink">On track</h2>}
                  <ul className="grid gap-3 sm:grid-cols-2" aria-label="Workers on track">
                    {rest.map(workerCard)}
                  </ul>
                </>
              )}
              {!phone && attention > 0 && others > 0 && !workerId && (
                <div className="px-3 pb-3 text-center">
                  <Button size="sm" variant="outline" onClick={() => setShowAll((v) => !v)}>
                    {showAll ? 'Show only workers who need attention' : `Show all ${fmt(others)} on track`}
                  </Button>
                </div>
              )}
              <p className="hidden lg:block px-4 py-2 border-t-2 border-line text-[12px] font-bold text-ink-muted">Click a worker for the week, photos, videos and reports</p>
            </DataState>
          </section>

          {workerPanel}
        </div>
      )}

      {canPerf && from === to && <RoundsCard rounds={rounds.data?.rounds ?? []} />}

      {scoreSheet && myScore && phone && <MyScoreSheet start={activePreset || 'Dates'} periods={scorePeriods} onClose={() => setScoreSheet(false)} />}
      <ChecksDrawer query={drawer?.query ?? null} title={drawer?.title ?? ''} onClose={() => setDrawer(null)} onViewCheck={viewCheck} />
    </div>
  )
}

/** Longest range the worker panel lists day by day; a longer one shows only its total. */
const DAY_LIST_MAX = 31

/** One worker's score of each day from `from` to `to`, read week by week from the weekly scores. */
async function loadDays(path: string, query?: Record<string, string | number | boolean | null | undefined>) {
  const from = String(query?.from)
  const to = String(query?.to)
  const weeks: string[] = []
  for (let day = addDaysKey(from, -new Date(`${from}T00:00:00Z`).getUTCDay()); day <= to; day = addDaysKey(day, 7)) weeks.push(day)
  const reports = await Promise.all(weeks.map((week) => api.get<WeeklyReport>(path, { ...query, from: undefined, to: undefined, week })))
  return reports.flatMap((r) => r.days.map((day, i) => ({ day, score: r.rows[0]?.days[i] ?? null }))).filter((d) => d.day >= from && d.day <= to)
}

/** Everything about one worker: their scores, the chosen dates' checks, report downloads and every photo and video. */
const WorkerPanel: React.FC<{
  row: Row
  weekDays: string[]
  from: string
  to: string
  filters: { activityId: string; workerId: string; jobNo: string }
  canPhotos: boolean
  onClose: () => void
  /** Opens the worker's checks of one result; left out for accounts that may not list checks. */
  onOpenChecks?: (result: 'COMPLETED' | 'EXCEPTION' | 'MISSED') => void
}> = ({ row, weekDays, from, to, filters, canPhotos, onClose, onOpenChecks }) => {
  // One tab at a time: the scores, the photos or the videos.
  const [tab, setTab] = useState<'SCORES' | 'PHOTO' | 'VIDEO'>('SCORES')
  const kind = tab === 'PHOTO' || tab === 'VIDEO' ? tab : ''
  const [open, setOpen] = useState<number | null>(null)
  const photos = usePhotos(
    canPhotos && tab !== 'SCORES'
      ? {
          from,
          to,
          activityId: filters.activityId,
          jobNo: filters.jobNo,
          workerId: row.workerId,
          ...(kind ? { kind } : {})
        }
      : null
  )
  const ref = useRef<HTMLElement>(null)

  // Escape closes it (the big photo closes itself first); on a phone it covers the screen, so it starts at the top.
  useEffect(() => {
    ref.current?.focus({ preventScroll: true })
    // A window over the page (the big photo, a list of checks) closes first, on its own.
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && open === null && !e.defaultPrevented && !document.querySelector('[role="dialog"]') && onClose()
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, onClose])

  const periodScore = scoreOf(row.completed + row.exceptions, row.assigned)
  const dayCount = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1
  const byDay = useApi(
    dayCount > 1 && dayCount <= DAY_LIST_MAX ? '/api/performance/weekly' : null,
    { from, to, activityId: filters.activityId, jobNo: filters.jobNo, workerId: row.workerId },
    loadDays
  )
  const tiles = [
    { label: from === to ? formatDateKey(from) : `Selected ${dayCount} days`, score: periodScore, done: row.completed + row.exceptions, assigned: row.assigned },
    { label: 'Since start', score: row.overall?.score ?? null, done: row.overall?.done ?? 0, assigned: row.overall?.assigned ?? 0 }
  ]
  const scoreCls = (score: number | null) => (score === null ? 'text-ink-faint' : score === 0 ? 'text-success' : score >= -20 ? 'text-exception' : 'text-missed')
  const tabs = [
    { value: 'SCORES' as const, label: 'Score by day', n: null },
    ...(canPhotos
      ? [
          { value: 'PHOTO' as const, label: 'Photos', n: row.photos },
          { value: 'VIDEO' as const, label: 'Videos', n: row.videos }
        ]
      : [])
  ]

  return (
    <aside
      ref={ref}
      tabIndex={-1}
      aria-label={`${row.name}: scores, photos and videos`}
      className="card outline-none fixed inset-0 z-40 overflow-y-auto lg:sticky lg:z-auto lg:top-0 lg:max-h-[calc(100vh-8rem)]"
    >
      <div className="flex items-center gap-3 px-4 py-3 border-b border-line-strong bg-surface sticky top-0 z-10">
        <span className="w-10 h-10 shrink-0 rounded-full bg-accent-soft text-ink font-bold grid place-content-center uppercase" aria-hidden>
          {row.name.slice(0, 1)}
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-[17px] text-ink truncate">{row.name}</h2>
          <p className="text-[13px] text-ink-muted truncate">{subOf(row) || ' '}</p>
        </div>
        <DownloadMenu query={{ from, to, ...filters, workerId: row.workerId }} compact />
        <IconButton label="Close" size="md" onClick={onClose}>
          <X className="w-4 h-4" />
        </IconButton>
      </div>

      <div className="flex gap-1 px-3 pt-2 border-b border-line" role="tablist" aria-label="Worker details">
        {tabs.map((t) => (
          <button
            key={t.value}
            type="button"
            role="tab"
            aria-selected={tab === t.value}
            onClick={() => setTab(t.value)}
            className={`px-2.5 pb-2 -mb-px border-b-2 text-[14px] font-semibold ${tab === t.value ? 'border-pw-pink text-ink' : 'border-transparent text-ink-muted hover:text-ink'}`}
          >
            {t.label}
            {t.n !== null && <span className="ml-1 px-1.5 rounded-full bg-subtle text-[12px] tabular-nums">{fmt(t.n)}</span>}
          </button>
        ))}
      </div>

      {tab === 'SCORES' && (
      <>
      <dl className="grid grid-cols-2 border-b border-line">
        {tiles.map((t) => (
          <div key={t.label} className="px-3 py-2.5 border-r border-line last:border-r-0 flex flex-col">
            <dt className="text-[12.5px] text-ink-muted">{t.label}</dt>
            <dd className={`text-[22px] font-bold tabular-nums leading-tight ${scoreCls(t.score)}`}>{t.score === null ? '—' : `${t.score}%`}{t.score !== null && <Exact done={t.done} assigned={t.assigned} />}</dd>
            <dd className="text-[12px] text-ink-muted tabular-nums">{t.assigned ? `${fmt(t.done)} of ${fmt(t.assigned)} done` : 'No checks'}</dd>
          </div>
        ))}
      </dl>
      {/* Each of the chosen days on its own, when more than one is chosen. */}
      {dayCount > 1 && dayCount <= DAY_LIST_MAX && byDay.data && (
        <ul className="grid grid-cols-3 gap-2 px-3 py-2.5 border-b border-line" aria-label="Score of each day">
          {byDay.data.map(({ day, score }) => (
            <li key={day} className="rounded-md border border-line px-2 py-1.5">
              <span className="block text-[11.5px] text-ink-muted tabular-nums">{formatDateKey(day).slice(0, 5)}</span>
              <span className={`block text-[16px] font-bold tabular-nums leading-tight ${scoreCls(score?.score ?? null)}`}>{score?.score == null ? '—' : `${score.score}%`}{score?.assigned ? <Exact done={score.done} assigned={score.assigned} /> : null}</span>
              <span className="block text-[11px] text-ink-muted tabular-nums">{score?.assigned ? `${fmt(score.done)} of ${fmt(score.assigned)}` : 'No checks'}</span>
            </li>
          ))}
        </ul>
      )}
      {byDay.error && <p className="px-3 py-2 text-[13px] text-missed font-semibold" role="alert">{byDay.error}</p>}
      {/* Each count opens its checks (with their photos, reasons and details). */}
      <div className="grid grid-cols-3 gap-2 px-3 py-2.5 border-b border-line">
        {[
          {
            label: 'Completed',
            n: row.completed,
            dot: 'bg-success',
            result: 'COMPLETED' as const
          },
          {
            label: 'Exceptions',
            n: row.exceptions,
            dot: 'bg-exception',
            result: 'EXCEPTION' as const
          },
          {
            label: 'Missed',
            n: row.missed,
            dot: 'bg-missed',
            result: 'MISSED' as const
          }
        ].map((c) => {
          const inner = (
            <>
              <span className="block text-[19px] font-bold tabular-nums text-ink">{fmt(c.n)}</span>
              <span className="flex items-center gap-1.5 text-[12.5px] text-ink-muted">
                <span className={`w-2 h-2 rounded-full ${c.dot}`} aria-hidden />
                {c.label}
                {onOpenChecks && c.n > 0 && <ChevronRight className="w-3 h-3 ml-auto" aria-hidden />}
              </span>
            </>
          )
          return onOpenChecks && c.n > 0 ? (
            <button
              key={c.label}
              type="button"
              onClick={() => onOpenChecks(c.result)}
              aria-label={`${c.label}: ${c.n}. Show these checks`}
              className="rounded-md bg-subtle px-2.5 py-1.5 text-left border border-transparent hover:border-line-strong hover:bg-surface transition-colors focus-visible:outline-2"
            >
              {inner}
            </button>
          ) : (
            <div key={c.label} className="rounded-md bg-subtle px-2.5 py-1.5">
              {inner}
            </div>
          )
        })}
      </div>
      {/* This week, one bar per day (the dates above do not change it). */}
      {row.trend.length > 0 && (
        <div className="px-3 py-2.5">
          <span className="block text-[12.5px] font-bold text-ink-muted">This week</span>
          <Trend days={row.trend} dates={weekDays} />
        </div>
      )}
      </>
      )}

      {canPhotos && tab !== 'SCORES' && (
        <div>
          <MediaGrid photos={photos} onOpen={setOpen} />
          {open !== null && photos.items[open] && (
            <MediaViewer
              files={photos.items}
              start={open}
              total={photos.total ?? photos.items.length}
              onNearEnd={photos.loadMore}
              onClose={() => setOpen(null)}
              caption={(p) => (
                <div className="text-center text-white">
                  <div className="text-[17px] font-bold">{[p.machineName, p.activityName].filter(Boolean).join(' · ')}</div>
                  <div className="text-[14.5px]">
                    {[p.jobNo ? `PO ${p.jobNo}` : null, p.workerName, `${formatDateKey(dateKey(new Date(p.takenAt)))}, ${formatTime(p.takenAt)}`].filter(Boolean).join(' · ')}
                  </div>
                  {p.result === 'EXCEPTION' && <div className="text-[14.5px] font-bold text-pw-yellow">Exception{p.reason ? `: ${p.reason}` : ''}</div>}
                </div>
              )}
            />
          )}
        </div>
      )}
    </aside>
  )
}

const MediaGrid: React.FC<{
  photos: ReturnType<typeof usePhotos>
  onOpen: (i: number) => void
}> = ({ photos, onOpen }) => {
  const { items, total, error, loading, hasMore, loadMore, reload } = photos
  if (total === null)
    return error ? (
      <div className="p-4 text-center text-[14px]" role="alert">
        <p className="text-missed font-semibold mb-2">{error}</p>
        <Button size="sm" variant="outline" onClick={reload}>
          Try again
        </Button>
      </div>
    ) : (
      <div className="grid grid-cols-3 gap-2 p-3" role="status" aria-label="Loading photos">
        {Array.from({ length: 6 }, (_, i) => (
          <div key={i} className="aspect-square rounded-md bg-line animate-pulse" />
        ))}
      </div>
    )
  if (total === 0) return <p className="p-6 text-center text-[14px] text-ink-muted">No photos or videos for these dates</p>
  return (
    <>
      <ul className="grid grid-cols-3 gap-2 p-3">
        {items.map((p: PhotoItem, i) => (
          <li key={p.id} className="min-w-0">
            <button
              type="button"
              onClick={() => onOpen(i)}
              aria-label={`Open ${p.kind === 'PHOTO' ? 'photo' : 'video'}: ${[p.machineName ?? p.activityName, p.jobNo, formatTime(p.takenAt)].filter(Boolean).join(', ')}`}
              className="w-full text-left rounded-md border border-line overflow-hidden bg-surface hover:border-line-strong focus-visible:outline-2"
            >
              <span className="relative block aspect-square bg-media">
                {p.kind === 'PHOTO' ? (
                  <img src={`${mediaUrl(p.url)}&thumb=1`} alt="" loading="lazy" decoding="async" className="absolute inset-0 w-full h-full object-cover" />
                ) : (
                  <span className="absolute inset-0 grid place-content-center justify-items-center text-white text-[12px] font-semibold">
                    <Play className="w-6 h-6" aria-hidden />
                    {p.durationSeconds ? `${Math.floor(p.durationSeconds / 60)}:${String(Math.round(p.durationSeconds % 60)).padStart(2, '0')}` : 'Video'}
                  </span>
                )}
                {(p.result === 'COMPLETED' || p.result === 'EXCEPTION') && (
                  <span
                    className={`absolute top-1 right-1 w-2.5 h-2.5 rounded-full ring-2 ring-white ${p.result === 'EXCEPTION' ? 'bg-exception' : 'bg-success'}`}
                    title={p.result === 'EXCEPTION' ? 'Exception' : 'Completed'}
                  />
                )}
              </span>
              <span className="block px-1.5 py-1">
                <span className="block text-[12.5px] font-semibold text-ink truncate">{p.machineName ?? p.activityName}</span>
                {p.jobNo && <span className="block text-[11.5px] text-ink-secondary truncate">{p.jobNo}</span>}
                <span className="block text-[11.5px] text-ink-muted truncate tabular-nums">{`${formatDateKey(dateKey(new Date(p.takenAt))).slice(0, 5)}, ${formatTime(p.takenAt)}`}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      <div className="flex items-center justify-between gap-2 px-3 pb-3 text-[12.5px] text-ink-muted">
        <span className="tabular-nums" aria-live="polite">
          {fmt(items.length)} of {fmt(total)}
        </span>
        <span className="flex items-center gap-3">
          <span className="inline-flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-success" aria-hidden />
            Completed
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-exception" aria-hidden />
            Exception
          </span>
          {hasMore && (
            <Button size="sm" variant="outline" onClick={loadMore} loading={loading}>
              Show more
            </Button>
          )}
        </span>
      </div>
      {error && (
        <p className="px-3 pb-3 text-[13px] text-missed font-semibold" role="alert">
          {error}
        </p>
      )}
    </>
  )
}

/**
 * The reports of what is on screen (or of one worker): the Quality Monitoring Report PDF, the Worker
 * Score Report PDF and the week's scores in Excel. Each is listed only for accounts allowed to download
 * it; the server checks the same.
 */
const DownloadMenu: React.FC<{
  query: {
    from: string
    to: string
    activityId: string
    workerId: string
    jobNo: string
  }
  compact?: boolean
}> = ({ query, compact }) => {
  const { user, can } = useAuth()
  const notify = useToast()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => box.current && !box.current.contains(e.target as Node) && setOpen(false)
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    // Capture: Escape closes only this menu, not the worker panel around it.
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [open])

  const { from, to, activityId, workerId, jobNo } = query
  const stamp = `${from.replace(/-/g, '')}${to !== from ? `-${to.replace(/-/g, '')}` : ''}`
  const week = to < dateKey() ? to : dateKey()
  const items = [
    (user?.role === 'HOD' || can('reports', 'export')) && {
      id: 'qmr',
      label: 'Quality report (PDF)',
      hint: 'Every check, with the filters above',
      run: () => download('/api/reports/quality-monitoring.pdf', { from, to, activityId, workerId, jobNo }, `QMR-${stamp}.pdf`)
    },
    can('reports', 'export') && {
      id: 'score',
      label: 'Score report (PDF)',
      hint: jobNo || activityId ? 'Scores for these dates (all check types and PO Nos.)' : 'Scores for these dates',
      run: () => download('/api/reports/score-summary.pdf', { from, to, workerId }, `Worker-Score-Report-${stamp}.pdf`)
    },
    can('performance', 'export') && {
      id: 'xlsx',
      label: 'Week scores (Excel)',
      hint: 'Day by day, the week of the To date',
      run: () => download('/api/performance/weekly.xlsx', { week, activityId, workerId, jobNo }, `worker-scores-${week}.xlsx`)
    }
  ].filter(Boolean) as {
    id: string
    label: string
    hint: string
    run: () => Promise<string>
  }[]
  if (!items.length) return null

  const start = async (item: (typeof items)[number]) => {
    setOpen(false)
    setBusy(item.id)
    try {
      notify('success', 'Downloaded', await item.run())
    } catch (err) {
      notify('error', `Could not download the ${item.label.toLowerCase()}`, errorText(err))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="relative" ref={box}>
      <Button
        size="sm"
        variant={compact ? 'outline' : 'primary'}
        onClick={() => setOpen((o) => !o)}
        loading={!!busy}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={compact ? (workerId ? 'Download this worker’s report' : 'Download reports') : undefined}
        title={compact ? (workerId ? 'Download this worker’s report' : 'Download reports') : undefined}
        icon={<Download className="w-3.5 h-3.5" />}
        iconRight={compact ? undefined : <ChevronDown className="w-3.5 h-3.5" />}
      >
        {compact ? null : 'Download'}
      </Button>
      {open && (
        <div role="menu" className="absolute right-0 z-30 mt-1.5 w-[250px] rounded-lg border border-line-strong bg-surface shadow-[var(--shadow-pop,0_8px_24px_rgba(0,0,0,.12))] py-1">
          {items.map((item) => (
            <button key={item.id} type="button" role="menuitem" onClick={() => start(item)} className="w-full text-left px-3 py-2 hover:bg-subtle focus-visible:bg-subtle outline-none">
              <span className="flex items-center gap-2 text-[14px] font-semibold text-ink">{item.label}</span>
              <span className="block text-[12.5px] text-ink-muted">{item.hint}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
