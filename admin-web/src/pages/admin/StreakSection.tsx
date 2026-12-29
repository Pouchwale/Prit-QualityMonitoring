import React from 'react'
import { Flame } from 'lucide-react'
import { useApi } from '../../lib/useApi'
import { DataState } from '../../components/common/DataState'
import { PageHeader } from '../../components/common/PageHeader'

type Shape = 'flame' | 'star' | 'hex' | 'medal' | 'pouch'
type DayState = 'kept' | 'broken' | 'pause' | 'today' | 'future'

interface StreakRow {
  workerId: string
  name: string
  employeeId: string
  department: string | null
  current: number
  best: number
  today: { date: string; assigned: number; missed: number; open: number; broken: boolean }
  week: { date: string; state: DayState }[]
  awards: number
  thisWeek: { key: string; shape: Shape; label: string; text: string; small?: string; color: string; icon?: string }[]
}

interface StreaksResult {
  asOf: string
  rule: { maxMissed: number }
  workers: StreakRow[]
}

/** The Khas pictures, the same as the worker app's. */
const ICONS = import.meta.glob<string>('../../assets/awards/*.png', { eager: true, import: 'default' })
const iconUrl = (name?: string) => (name ? ICONS[`../../assets/awards/${name}.png`] : undefined)

const DARK = ['#111111', '#FF561D', '#DB3E0B', '#FE4587', '#149EDA']
const CLIP: Partial<Record<Shape, string>> = {
  star: 'polygon(50% 0,61% 35%,98% 35%,68% 57%,79% 91%,50% 70%,21% 91%,32% 57%,2% 35%,39% 35%)',
  hex: 'polygon(50% 0,100% 25%,100% 75%,50% 100%,0 75%,0 25%)'
}

/** A small award badge in the shape of its kind (the worker app draws the same shapes). */
const MiniBadge: React.FC<{ shape: Shape; color: string; text: string; title: string; icon?: string }> = ({ shape, color, text, title, icon }) => {
  const url = iconUrl(icon)
  if (url) return <img src={url} alt={title} title={title} className="w-8 h-10 object-contain" />
  const fg = DARK.includes(color.toUpperCase()) ? '#FFFFFF' : '#111111'
  const label = <span className="font-display text-[11px] leading-none" style={{ color: fg }}>{text}</span>
  if (CLIP[shape]) {
    return (
      <span title={title} className="relative inline-grid w-8 h-8 place-content-center" style={{ clipPath: CLIP[shape], background: '#111111' }}>
        <span className="absolute inset-[2.5px] grid place-content-center" style={{ clipPath: CLIP[shape], background: color }}>
          {label}
        </span>
      </span>
    )
  }
  const radius = shape === 'flame' ? '50% 50% 50% 50% / 60% 60% 40% 40%' : shape === 'pouch' ? '4px 4px 10px 10px' : '50%'
  return (
    <span title={title} className="inline-grid w-8 h-8 place-content-center border-2 border-pw-ink" style={{ background: color, borderRadius: radius }}>
      {label}
    </span>
  )
}

const DAY_LOOK: Record<DayState, { cls: string; mark: string; name: string }> = {
  kept: { cls: 'bg-pw-orange text-ink', mark: '🔥', name: 'kept' },
  broken: { cls: 'bg-pw-ink text-white', mark: '✕', name: 'broken' },
  pause: { cls: 'bg-pw-yellow-tint text-ink', mark: '⏸', name: 'no checks (leave / off)' },
  today: { cls: 'bg-surface text-ink border-dashed', mark: '?', name: 'today' },
  future: { cls: 'bg-surface text-ink-faint', mark: '', name: 'to come' }
}
const DAY_NAMES = ['S', 'M', 'T', 'W', 'T', 'F', 'S']

type Status = 'broken' | 'risk' | 'on' | 'none'
const statusOf = (w: StreakRow, max: number): Status =>
  w.today.broken ? 'broken' : w.today.assigned + w.today.open > 0 && w.today.missed >= max - 1 ? 'risk' : w.current > 0 ? 'on' : 'none'
const STATUS: Record<Status, { label: string; cls: string }> = {
  broken: { label: 'Broken today', cls: 'bg-missed-bg text-missed border-missed' },
  risk: { label: 'At risk', cls: 'bg-exception-bg text-exception border-exception' },
  on: { label: 'Going', cls: 'bg-success-bg text-success border-success' },
  none: { label: 'No streak', cls: 'bg-subtle text-ink-muted border-line-strong' }
}

/**
 * Streak & Awards on the Score Dashboard: each worker's streak (the worker app's Score tab shows the
 * same), today's missed against the limit, and the awards earned this week. A day with more than the
 * limit missed breaks the streak; a day without checks (leave, off) pauses it.
 */
export const StreakSection: React.FC = () => {
  const data = useApi<StreaksResult>('/api/performance/streaks')
  const max = data.data?.rule.maxMissed ?? 5
  const workers = data.data?.workers ?? []
  const count = (s: Status) => workers.filter((w) => statusOf(w, max) === s).length
  const weekAwards = workers.reduce((n, w) => n + w.thisWeek.length, 0)

  return (
    <section className="card min-w-0 overflow-hidden" aria-label="Streak and awards">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 pt-3">
        <h2 className="flex items-center gap-2 font-display uppercase text-[16px] text-ink">
          <Flame className="w-4.5 h-4.5 text-pw-orange" aria-hidden />
          Streak &amp; Awards
        </h2>
        <span className="text-[12.5px] font-bold text-ink-muted">
          More than {max} missed in a day breaks the streak · a day without checks (leave, off) pauses it
        </span>
      </div>

      <div className="mx-3 mt-3 grid grid-cols-2 sm:grid-cols-4 gap-0.5 bg-line-strong border-2 border-line-strong rounded-xl overflow-hidden">
        {[
          { label: '🔥 Going', value: count('on') + count('risk'), cls: 'text-success' },
          { label: '⚠️ At risk today', value: count('risk'), cls: 'text-exception' },
          { label: '💔 Broken today', value: count('broken'), cls: 'text-missed' },
          { label: '🏅 Awards this week', value: weekAwards, cls: 'text-ink' }
        ].map((k) => (
          <div key={k.label} className="px-3 py-2 bg-surface">
            <div className="text-[11px] font-extrabold uppercase tracking-[0.04em] text-ink-muted">{k.label}</div>
            <div className={`font-display text-[24px] leading-tight tabular-nums ${k.cls}`}>{k.value}</div>
          </div>
        ))}
      </div>

      <DataState loading={data.loading && !data.data} error={data.error} onRetry={data.reload} empty={!data.loading && !workers.length} emptyText="No workers yet" flush>
        <div className="overflow-x-auto md:px-3 pt-2">
          <table className="stack-sm stack-grid w-full text-[13.5px]">
            <thead>
              <tr className="text-left text-[11px] font-extrabold uppercase tracking-[0.04em] text-ink-muted border-b-2 border-line-strong">
                <th className="py-2 pr-2">Worker</th>
                <th className="py-2 px-2">Streak</th>
                <th className="py-2 px-2">Best</th>
                <th className="py-2 px-2">Today missed ({max} max)</th>
                <th className="py-2 px-2">This week</th>
                <th className="py-2 px-2">Awards this week</th>
                <th className="py-2 px-2 text-right">Held</th>
                <th className="py-2 pl-2">Status</th>
              </tr>
            </thead>
            <tbody>
              {workers.map((w) => {
                const st = statusOf(w, max)
                const filled = Math.min(w.today.missed, max)
                return (
                  <tr key={w.workerId} className={`border-b border-line ${st === 'broken' ? 'bg-missed-bg/40' : st === 'risk' ? 'bg-exception-bg/50' : ''}`}>
                    <td className="py-2 pr-2">
                      <div className="font-bold text-ink">{w.name}</div>
                      <div className="text-[11.5px] text-ink-muted">{[w.employeeId, w.department].filter(Boolean).join(' · ')}</div>
                    </td>
                    <td className={`py-2 px-2 font-display text-[20px] tabular-nums ${w.current ? 'text-ink' : 'text-ink-faint'}`}>
                      {w.today.broken ? '💔' : w.current ? '🔥' : ''} {w.current}
                    </td>
                    <td className="py-2 px-2 tabular-nums">{w.best}</td>
                    <td className="py-2 px-2">
                      <span className="inline-flex items-center gap-1" title={`${w.today.missed} missed today`}>
                        {Array.from({ length: max }, (_, i) => (
                          <i key={i} className={`block w-3 h-3 rounded-[3px] border border-pw-ink ${i < filled ? (w.today.broken ? 'bg-missed' : 'bg-pw-orange') : 'bg-surface'}`} />
                        ))}
                        <b className={`ml-1 tabular-nums ${w.today.broken ? 'text-missed' : ''}`}>{w.today.missed}</b>
                      </span>
                    </td>
                    <td className="wide py-2 px-2">
                      <span className="inline-flex gap-1">
                        {w.week.map((d) => {
                          const look = DAY_LOOK[d.state]
                          const day = new Date(`${d.date}T00:00:00Z`).getUTCDay()
                          return (
                            <span key={d.date} title={`${d.date}: ${look.name}`} className={`w-6 h-6 rounded-full border-2 border-pw-ink grid place-content-center text-[10px] font-extrabold ${look.cls}`}>
                              {look.mark || DAY_NAMES[day]}
                            </span>
                          )
                        })}
                      </span>
                    </td>
                    <td className="wide py-2 px-2">
                      <span className="inline-flex flex-wrap gap-1">
                        {w.thisWeek.length ? w.thisWeek.map((a) => <MiniBadge key={a.key} shape={a.shape} color={a.color} text={a.text} title={a.label} icon={a.icon} />) : <span className="text-ink-faint">—</span>}
                      </span>
                    </td>
                    <td className="py-2 px-2 text-right tabular-nums font-bold">{w.awards}</td>
                    <td className="py-2 pl-2">
                      <span className={`inline-block whitespace-nowrap rounded-full border-2 px-2.5 py-0.5 text-[11.5px] font-extrabold ${STATUS[st].cls}`}>{STATUS[st].label}</span>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </DataState>
    </section>
  )
}

/** Streak & Awards page (Quality Monitoring): every worker's streak and awards, like the worker app's Score tab. */
export const StreakAwardsPage: React.FC = () => (
  <div className="space-y-4">
    <PageHeader
      icon={<Flame className="w-4.5 h-4.5" />}
      title="Streak & Awards"
      description="Each worker's streak, today's missed checks and the awards they earned"
      info="A day with more than 5 missed checks breaks the streak; a day without checks (leave, off) pauses it. Workers see the same streak and awards in the app's Score tab."
    />
    <StreakSection />
  </div>
)
