import React, { useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { dateKey } from '../../lib/format'
import { FilterSheet } from '../../components/common/FilterSheet'
import { Segmented } from '../../components/ui/Toolbar'

/**
 * A Manager's own score on their Dashboard: the average of their workers' scores. A worker with no
 * task counted in the dates has no score and is left out.
 */

export interface ScoreLine {
  id: string
  name: string
  assigned: number
  missed: number
  /** Null while nothing is counted. */
  score: number | null
}

const summed = (scores: (number | null)[]) => {
  const counted = scores.filter((s): s is number => s !== null)
  return { total: counted.reduce((a, s) => a + s, 0), workers: counted.length }
}
/** The average with at most two decimals ("-2.38"); null when no worker has a score. */
export const averageScore = (scores: (number | null)[]) => {
  const { total, workers } = summed(scores)
  return workers ? Number((total / workers).toFixed(2)) : null
}
const percent = (score: number | null) => (score === null ? '—' : `${score}%`)
const workersText = (n: number) => `${n} ${n === 1 ? 'worker' : 'workers'}`

/** Width of each character of the display font in em, to size the figure to the card. */
const EM: Record<string, number> = { '-': 0.34, '.': 0.28, '%': 0.88, '—': 1 }
const widthOf = (text: string) => [...text].reduce((w, c) => w + (EM[c] ?? 0.53), 0)

/** The card: the score as large as the card allows, this week day by day, this week and last week. */
export const MyScoreCard: React.FC<{
  /** What the score covers: "today", "this week", "30 days"... */
  period: string
  lines: ScoreLine[]
  loading: boolean
  /** This week's dates and the average of each, Sunday to Saturday. */
  days: { date: string; score: number | null }[]
  week: number | null
  lastWeek: number | null
  /** On phones the card opens the workers behind the score. */
  onOpen?: () => void
}> = ({ period, lines, loading, days, week, lastWeek, onOpen }) => {
  const scores = lines.map((l) => l.score)
  const score = averageScore(scores)
  const { workers } = summed(scores)
  const text = percent(score)
  const today = dateKey()
  const body = (
    <>
      <span className="flex-1 flex flex-col justify-between gap-3 px-4 lg:px-6 pt-3.5 lg:pt-5 pb-3.5 lg:pb-5">
        <span className="flex items-center justify-between text-[15.5px] lg:text-[18px] font-extrabold">
          My score {period}
          {onOpen && <ChevronRight className="w-6 h-6" aria-hidden />}
        </span>
        <span className="block [container-type:inline-size]">
          {loading ? (
            <span className="block h-[84px] lg:h-[140px] rounded-xl bg-pw-yellow-shade animate-pulse" aria-label="Loading" />
          ) : (
            <span
              className="block font-display leading-[0.9] tracking-[-0.02em] tabular-nums whitespace-nowrap [--most:104px] lg:[--most:164px]"
              style={{ fontSize: `min(var(--most), ${(100 / widthOf(text)).toFixed(1)}cqw)` }}
            >
              {text}
            </span>
          )}
        </span>
        <span className="text-[14.5px] lg:text-[17px] font-bold">{loading ? ' ' : workers ? `${workers === 1 ? 'Score' : 'Average'} of my ${workersText(workers)}` : 'No task counted yet'}</span>
        <span className="grid grid-cols-7 gap-1 lg:gap-2 text-center">
          {days.map((d) => (
            <span key={d.date} className="min-w-0">
              <span className="block mb-1 text-[12px] lg:text-[14px] font-extrabold">{'SMTWTFS'[new Date(`${d.date}T00:00:00Z`).getUTCDay()]}</span>
              <span
                className={`grid place-items-center h-[42px] lg:h-[50px] rounded-[11px] border-2 text-[12px] max-[350px]:text-[10.5px] lg:text-[15px] font-extrabold tabular-nums ${
                  d.date === today ? 'bg-pw-ink text-white border-pw-ink' : d.score === null ? 'border-dashed border-pw-ink/45' : 'bg-white border-pw-ink'
                }`}
              >
                {d.score ?? '–'}
              </span>
            </span>
          ))}
        </span>
      </span>
      <span className="grid grid-cols-2 border-t-2 border-pw-ink bg-white">
        {[
          { label: 'This week', value: week },
          { label: 'Last week', value: lastWeek }
        ].map((w, i) => (
          <span key={w.label} className={`block px-4 lg:px-6 py-2.5 lg:py-3 ${i ? 'border-l-2 border-pw-ink' : ''}`}>
            <span className="block text-[13px] lg:text-[14.5px] font-bold">{w.label}</span>
            <span className="block font-display text-[25px] lg:text-[34px] leading-[1.1] tabular-nums">{percent(w.value)}</span>
          </span>
        ))}
      </span>
    </>
  )
  const cls = 'w-full h-full flex flex-col text-left overflow-hidden rounded-[18px] border-2 border-pw-ink bg-pw-yellow text-pw-ink shadow-[5px_5px_0_0_#111111]'
  return onOpen ? (
    <button type="button" onClick={onOpen} aria-haspopup="dialog" className={cls}>
      {body}
    </button>
  ) : (
    <section aria-label="My score" className={cls}>
      {body}
    </section>
  )
}

/** The workers behind the score, lowest first, and how the average is worked out. */
const ScoreLines: React.FC<{ lines: ScoreLine[]; onPick?: (id: string) => void }> = ({ lines, onPick }) => {
  const sorted = [...lines].sort((a, b) => (a.score ?? 1) - (b.score ?? 1) || a.name.localeCompare(b.name))
  return (
    <ul>
      {sorted.map((l) => {
        const note = !l.assigned ? 'No task counted yet' : l.missed ? `${l.missed} missed of ${l.assigned}` : `All ${l.assigned} done`
        const row = (
          <>
            <span className="min-w-0 max-lg:flex-1 lg:flex-1">
              <span className="block text-[15.5px] font-bold text-ink truncate">{l.name}</span>
              <span className="block lg:hidden text-[13px] font-semibold text-ink-muted">{note}</span>
            </span>
            <span className="hidden lg:block text-[14px] font-semibold text-ink-muted tabular-nums">{note}</span>
            <span className={`w-[64px] text-right font-display text-[20px] leading-none tabular-nums ${l.score === null ? 'text-ink-faint' : l.score === 0 ? 'text-success' : l.score >= -20 ? 'text-exception' : 'text-missed'}`}>{percent(l.score)}</span>
          </>
        )
        return (
          <li key={l.id} className="border-b-2 border-line">
            {onPick ? (
              <button type="button" onClick={() => onPick(l.id)} className="w-[calc(100%+8px)] flex items-center gap-3 py-2 lg:py-[5px] px-1 -mx-1 text-left rounded-md hover:bg-subtle">
                {row}
              </button>
            ) : (
              <div className="flex items-center gap-3 py-2">{row}</div>
            )}
          </li>
        )
      })}
    </ul>
  )
}

const ScoreSum: React.FC<{ lines: ScoreLine[] }> = ({ lines }) => {
  const scores = lines.map((l) => l.score)
  const { total, workers } = summed(scores)
  return (
    <div className="flex items-center justify-between gap-3 rounded-xl border-2 border-pw-ink bg-pw-yellow text-pw-ink px-3.5 py-2.5">
      <span className="text-[15px] font-extrabold tabular-nums">{workers ? `Total ${total} ÷ ${workersText(workers)}` : 'No task counted yet'}</span>
      <span className="font-display text-[25px] leading-none tabular-nums">{percent(averageScore(scores))}</span>
    </div>
  )
}

/** Beside the card on a computer: every worker, one click from their panel. */
export const MyScoreWorkers: React.FC<{ lines: ScoreLine[]; onPick: (id: string) => void }> = ({ lines, onPick }) => (
  <section aria-label="My workers" className="card flex-1 flex flex-col justify-between gap-3 px-4 pt-1.5 pb-3.5">
    <ScoreLines lines={lines} onPick={onPick} />
    <ScoreSum lines={lines} />
  </section>
)

/** The same list on a phone, in a panel from the bottom, for each of the periods. */
export const MyScoreSheet: React.FC<{ onClose: () => void; periods: { label: string; lines: ScoreLine[] }[]; start: string }> = ({ onClose, periods, start }) => {
  const [label, setLabel] = useState(start)
  const lines = (periods.find((p) => p.label === label) ?? periods[0]).lines
  return (
    <FilterSheet isOpen title="My score" onClose={onClose} footer={<ScoreSum lines={lines} />}>
      <Segmented
        label="Period"
        className="w-full [&>button]:flex-1 [&>button]:justify-center [&>button]:px-1.5"
        value={label}
        onChange={setLabel}
        options={periods.map((p) => ({ value: p.label, label: p.label }))}
      />
      <ScoreLines lines={lines} />
    </FilterSheet>
  )
}
