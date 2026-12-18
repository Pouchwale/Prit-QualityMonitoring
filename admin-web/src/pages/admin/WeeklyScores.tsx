import React, { useState } from 'react'
import { CalendarDays, ChevronLeft, ChevronRight, Download } from 'lucide-react'
import { useApi } from '../../lib/useApi'
import { useCan } from '../../lib/auth'
import { FileText } from 'lucide-react'
import { download, errorText } from '../../lib/api'
import { addDaysKey, dateKey, formatDateKey } from '../../lib/format'
import { Button } from '../../components/common/Button'
import { PhotosButton } from '../../components/common/Photos'
import { DataState } from '../../components/common/DataState'
import { Card, CardHeader } from '../../components/ui/Card'
import { IconButton } from '../../components/ui/Toolbar'
import { useToast } from '../../components/common/Toast'
import type { ScoreFilters } from './OverallScores'

/** GET /api/performance/weekly (backend services/performance.ts weeklyScores). */
interface DayScore {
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
  rows: { workerId: string; name: string; employeeId: string; department: string | null; days: DayScore[]; week: DayScore }[]
}
type Row = WeeklyReport['rows'][number]

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
/** The weekday of a YYYY-MM-DD date. */
const dayName = (key: string) => DAY_NAMES[new Date(`${key}T00:00:00Z`).getUTCDay()]
const shortDate = (key: string) => `${key.slice(8, 10)}/${key.slice(5, 7)}`

/** Green for 0%, amber down to −20%, red below (the same bands as everywhere else). */
const tone = (score: number) => (score === 0 ? 'bg-success-bg text-success' : score >= -20 ? 'bg-exception-bg text-exception' : 'bg-missed-bg text-missed')
/** PouchWale stamp: ink border and a hard offset shadow. */
const STAMP = 'border-2 border-line-strong shadow-[3px_3px_0_0_var(--color-line-strong)]'

const tip = (d: DayScore) =>
  `${d.done} of ${d.assigned} done: ${d.completed} completed, ${d.exceptions} exception${d.exceptions === 1 ? '' : 's'}, ${d.missed} missed` +
  (d.pending ? `; ${d.pending} still open (not counted yet)` : '')

/** "AJAY ZALA" (ID same as the name) or "W-102 · Pouch". */
const subline = (r: Row) => [r.employeeId.toLowerCase() === r.name.toLowerCase() ? null : r.employeeId, r.department].filter(Boolean).join(' · ')

/** One day's (or the week's) score: a stamp with the score, then done of assigned and any missed checks. */
const Tile: React.FC<{ d: DayScore; upcoming?: boolean; week?: boolean }> = ({ d, upcoming, week }) => {
  if (d.score === null) {
    const title = d.pending ? `${d.pending} check${d.pending === 1 ? '' : 's'} still open, not counted yet` : upcoming ? 'Day still ahead' : 'No checks'
    return (
      <div title={title} className={`h-[58px] rounded-[10px] flex items-center justify-center ${upcoming && !d.pending ? '' : 'border-2 border-dashed border-line'}`}>
        {d.pending ? (
          <span className="px-2 py-0.5 rounded-full bg-subtle text-[11.5px] font-extrabold uppercase tracking-[0.04em] text-ink-muted">{d.pending} open</span>
        ) : (
          <span className="text-[15px] font-bold text-ink-faint">—</span>
        )}
      </div>
    )
  }
  return (
    <div
      title={tip(d)}
      className={`h-[58px] rounded-[10px] flex flex-col items-center justify-center leading-none ${tone(d.score)} ${week ? 'border-2 border-line-strong shadow-[3px_3px_0_0_var(--color-pw-pink)]' : STAMP}`}
    >
      <span className={`font-display tabular-nums ${week ? 'text-[24px]' : 'text-[21px]'}`}>{d.score}%</span>
      <span className="mt-1 text-[12px] font-bold tabular-nums whitespace-nowrap text-ink">
        {d.done}/{d.assigned}
        {d.missed ? <span className="text-missed"> · {d.missed} missed</span> : null}
      </span>
    </div>
  )
}

/** Phone: a small stamp per day, with its weekday. */
const DayChip: React.FC<{ d: DayScore; date: string; today: string }> = ({ d, date, today }) => (
  <div className="flex flex-col items-center gap-1 min-w-0">
    <span className={`text-[11.5px] font-extrabold uppercase ${date === today ? 'px-1.5 rounded-full bg-pw-pink text-pw-ink' : 'text-ink-muted'}`}>{dayName(date).slice(0, 2)}</span>
    {d.score === null ? (
      <span
        title={d.pending ? `${d.pending} check${d.pending === 1 ? '' : 's'} still open` : 'No checks'}
        className={`w-full h-8 rounded-md flex items-center justify-center text-[12.5px] font-bold text-ink-faint ${date > today ? '' : 'border-2 border-dashed border-line'}`}
      >
        {d.pending ? '…' : '—'}
      </span>
    ) : (
      <span title={tip(d)} className={`w-full h-8 rounded-md flex items-center justify-center font-display text-[14px] tabular-nums border-2 border-line-strong ${tone(d.score)}`}>
        {d.score}
      </span>
    )}
  </div>
)

const LEGEND = [
  { label: '0%: every check done', className: 'bg-success-bg' },
  { label: '0% to −20%', className: 'bg-exception-bg' },
  { label: 'Below −20%', className: 'bg-missed-bg' }
]

/**
 * Day-wise worker scores, Sunday to Saturday, with the week score: a coloured tile per worker and day
 * (a card per worker on phones). The page's filters apply. It shows the week of `day` (the page's To
 * date) and moves there when that changes; the arrows choose another week.
 */
/**
 * `pdf`: a Score PDF of the week shown, next
 * to the Excel file (Reports export; the check type and PO No. filters do not apply to it).
 */
/** `highlight`: a chosen day marked in the header instead of today (the Performance page's date). */
export const WeeklyScores: React.FC<{ filters: ScoreFilters; day: string; pdf?: boolean; title?: string; highlight?: string }> = ({ filters, day, pdf = false, title = 'Worker scores by day', highlight }) => {
  const [week, setWeek] = useState(day)
  const [shownDay, setShownDay] = useState(day)
  if (day !== shownDay) {
    setShownDay(day)
    setWeek(day)
  }
  const filtered = Object.values(filters).some(Boolean)
  const [exporting, setExporting] = useState(false)
  // The Excel file is an export: Worker Performance export (the server checks it too).
  const canExport = useCan('performance', 'export')
  const canPdf = useCan('reports', 'export') && pdf
  const [pdfBusy, setPdfBusy] = useState(false)
  const notify = useToast()
  const { data, error, loading, reload } = useApi<WeeklyReport>('/api/performance/weekly', { week, ...filters })
  const today = dateKey()
  /** A worker's photos of the week shown. */
  const photosOf = (r: Row) =>
    data && (
      <PhotosButton
        compact
        title={r.name}
        detail={`${formatDateKey(data.days[0])} – ${formatDateKey(data.days[6])}`}
        query={{ ...filters, workerId: r.workerId, from: data.days[0], to: data.days[6] }}
      />
    )
  const thisWeek = data ? today >= data.days[0] && today <= addDaysKey(data.days[0], 6) : false

  const exportExcel = async () => {
    setExporting(true)
    try {
      await download('/api/performance/weekly.xlsx', { week, ...filters }, `worker-scores-${data?.weekStart ?? week}.xlsx`)
    } catch (err) {
      notify('error', 'Could not download the Excel file', errorText(err))
    } finally {
      setExporting(false)
    }
  }

  const exportPdf = async () => {
    if (!data) return
    setPdfBusy(true)
    try {
      const [from, to] = [data.days[0], data.days[data.days.length - 1]]
      await download('/api/reports/score-summary.pdf', { from, to, workerId: filters.workerId }, `Worker-Score-Report-${from.replace(/-/g, '')}-${to.replace(/-/g, '')}.pdf`)
    } catch (err) {
      notify('error', 'Could not download the PDF', errorText(err))
    } finally {
      setPdfBusy(false)
    }
  }

  return (
    <Card className="overflow-hidden">
      <CardHeader
        icon={<CalendarDays className="w-4 h-4" />}
        title={title}
        subtitle={data ? `${thisWeek ? 'This week · ' : ''}${formatDateKey(data.days[0])} – ${formatDateKey(data.days[data.days.length - 1])}` : 'Sunday to Saturday'}
        info="Each day: checks done ÷ checks whose time is over, shown as the gap from 100%: 0% is every check done, −20% is 80% done. Exceptions count as done; checks still open are not counted yet. Point at a tile for its completed, exception and missed counts."
        actions={
          <div className="flex items-center gap-1.5">
            {!thisWeek && data && (
              <Button size="sm" variant="outline" onClick={() => setWeek(dateKey())}>
                This week
              </Button>
            )}
            <IconButton label="Previous week" onClick={() => setWeek(addDaysKey(data?.days[0] ?? week, -7))}>
              <ChevronLeft className="w-4 h-4" />
            </IconButton>
            <IconButton label="Next week" onClick={() => setWeek(addDaysKey(data?.days[0] ?? week, 7))} disabled={thisWeek}>
              <ChevronRight className="w-4 h-4" />
            </IconButton>
            {canExport && (
              <Button size="sm" variant="outline" onClick={exportExcel} loading={exporting} disabled={!data} icon={<Download className="w-3.5 h-3.5" />} aria-label="Download Excel">
                <span className="hidden sm:inline">Excel</span>
              </Button>
            )}
            {canPdf && (
              <Button size="sm" variant="outline" onClick={exportPdf} loading={pdfBusy} disabled={!data} icon={<FileText className="w-3.5 h-3.5" />} aria-label="Download PDF" title="Score report PDF of this week">
                <span className="hidden sm:inline">PDF</span>
              </Button>
            )}
          </div>
        }
      />
      <DataState loading={loading} error={error} onRetry={reload}>
        {data && data.rows.length === 0 && <p className="px-4 py-6 text-center text-[14.5px] text-ink-muted">{filtered ? 'No workers match the filters in this week.' : 'No workers yet.'}</p>}
        {data && data.rows.length > 0 && (
          <>
            {/* Wide screens: one row per worker, a column per day. */}
            <div className="hidden xl:block overflow-x-auto">
              <table className="w-full min-w-[900px] table-fixed border-separate border-spacing-x-2 border-spacing-y-2.5 px-3 py-2 text-[14.5px]">
                <caption className="sr-only">Each worker's score for every day of the week and for the whole week</caption>
                <colgroup>
                  <col className="w-[220px]" />
                  {data.days.map((d) => (
                    <col key={d} />
                  ))}
                  <col className="w-[118px]" />
                </colgroup>
                <thead>
                  <tr>
                    <th scope="col" className="sticky left-0 z-10 bg-surface text-left px-1.5 text-[12px] font-extrabold uppercase tracking-[0.04em] text-ink-muted">
                      Worker
                    </th>
                    {data.days.map((d) => {
                      const isToday = d === today
                      const marked = d === (highlight ?? today)
                      return (
                        <th
                          key={d}
                          scope="col"
                          className={`rounded-full px-1 py-1.5 text-center ${marked ? `bg-pw-pink text-pw-ink ${STAMP}` : d > today ? 'text-ink-muted' : 'bg-subtle text-ink'}`}
                        >
                          <div className="text-[12.5px] font-extrabold uppercase tracking-[0.04em]">{isToday ? 'Today' : dayName(d).slice(0, 3)}</div>
                          <div className="text-[12px] font-semibold tabular-nums opacity-80">{shortDate(d)}</div>
                        </th>
                      )
                    })}
                    <th scope="col" className="rounded-full px-1 py-1.5 text-center bg-inverse text-white border-2 border-line-strong shadow-[3px_3px_0_0_var(--color-pw-pink)]">
                      <div className="text-[12.5px] font-extrabold uppercase tracking-[0.04em]">Week</div>
                      <div className="text-[12px] font-semibold opacity-75">Sun – Sat</div>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.rows.map((r) => (
                    <tr key={r.workerId}>
                      <th scope="row" className="sticky left-0 z-10 bg-surface px-1.5 text-left font-normal">
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <div className="font-display uppercase text-[16px] leading-none text-ink truncate" title={r.name}>
                              {r.name}
                            </div>
                            {subline(r) && <div className="mt-1 text-[12.5px] font-semibold text-ink-muted truncate">{subline(r)}</div>}
                          </div>
                          {photosOf(r)}
                        </div>
                      </th>
                      {r.days.map((d, i) => (
                        // Today's column is tinted all the way down, so it is easy to follow.
                        <td key={data.days[i]}>
                          <Tile d={d} upcoming={data.days[i] > today} />
                        </td>
                      ))}
                      <td>
                        <Tile d={r.week} week />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Tablets and phones: a card per worker, the week score and a square per day. */}
            <ul className="xl:hidden grid grid-cols-1 md:grid-cols-2 gap-3 p-3">
              {data.rows.map((r) => (
                <li key={r.workerId} className={`rounded-xl bg-surface px-3.5 py-3 ${STAMP}`}>
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="font-display uppercase text-[16px] leading-none text-ink truncate">{r.name}</div>
                      {subline(r) && <div className="text-[13px] text-ink-muted truncate">{subline(r)}</div>}
                    </div>
                    {r.week.score === null ? (
                      <span className="text-[13.5px] text-ink-faint shrink-0">{r.week.pending ? `${r.week.pending} open` : 'No checks'}</span>
                    ) : (
                      <span title={tip(r.week)} className={`shrink-0 rounded-[10px] px-2.5 py-1 text-right leading-tight border-2 border-line-strong shadow-[3px_3px_0_0_var(--color-pw-pink)] ${tone(r.week.score)}`}>
                        <span className="block font-display text-[19px] tabular-nums">{r.week.score}%</span>
                        <span className="block text-[12px] tabular-nums opacity-85">
                          {r.week.done}/{r.week.assigned} this week
                        </span>
                      </span>
                    )}
                  </div>
                  <div className="mt-2.5 grid grid-cols-7 gap-1.5">
                    {r.days.map((d, i) => (
                      <DayChip key={data.days[i]} d={d} date={data.days[i]} today={today} />
                    ))}
                  </div>
                  <div className="mt-2.5 flex justify-end">{photosOf(r)}</div>
                </li>
              ))}
            </ul>

            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-4 py-2.5 border-t-2 border-line-strong text-[12px] font-bold uppercase tracking-[0.04em] text-ink-muted">
              {LEGEND.map((l) => (
                <span key={l.label} className="inline-flex items-center gap-1.5">
                  <span className={`w-3.5 h-3.5 rounded border-2 border-line-strong ${l.className}`} aria-hidden />
                  {l.label}
                </span>
              ))}
              <span className="inline-flex items-center gap-1.5">
                <span className="w-3.5 h-3.5 rounded border-2 border-dashed border-line" aria-hidden />No checks
              </span>
            </div>
          </>
        )}
      </DataState>
    </Card>
  )
}
