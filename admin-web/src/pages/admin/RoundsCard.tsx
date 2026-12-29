import React, { useState } from 'react'
import { Button } from '../../components/common/Button'
import { formatTime } from '../../lib/format'

/** One Pouch or Lamination round: one task over all its machines (backend services/rounds.ts). */
export interface RoundRow {
  key: string
  name: string
  workerId: string
  workerName: string
  at: string
  state: 'COMPLETED' | 'EXCEPTION' | 'MISSED' | 'OPEN' | 'EXCUSED'
  machines: { name: string; state: RoundRow['state'] }[]
}

const BOX: Record<RoundRow['state'], { cls: string; text: string }> = {
  COMPLETED: { cls: 'bg-pw-blue', text: 'done' },
  EXCEPTION: { cls: 'bg-pw-yellow', text: 'exception' },
  MISSED: { cls: 'bg-pw-orange', text: 'missed' },
  EXCUSED: { cls: 'bg-line', text: 'excused' },
  OPEN: { cls: 'bg-surface', text: 'to do' }
}
/** Rows shown before "Show all". */
const SHOWN = 6

const Result: React.FC<{ round: RoundRow }> = ({ round }) => {
  const missed = round.machines.filter((m) => m.state === 'MISSED').map((m) => m.name)
  const [text, cls] =
    round.state === 'MISSED' ? [`Missed: ${missed.join(', ')}`, 'bg-pw-orange-tint'] : round.state === 'OPEN' ? ['Open', 'bg-surface'] : ['Task done', 'bg-pw-blue-tint']
  return <span className={`inline-block rounded-2xl border-2 border-ink px-2.5 py-0.5 text-[12.5px] font-bold text-ink ${cls}`}>{text}</span>
}

/** The day's rounds, latest first: one line per round, naming the machines missed. */
export const RoundsCard: React.FC<{ rounds: RoundRow[] }> = ({ rounds }) => {
  const [all, setAll] = useState(false)
  const [missedOnly, setMissedOnly] = useState(false)
  if (!rounds.length) return null
  const missed = rounds.filter((r) => r.state === 'MISSED')
  const list = missedOnly ? missed : rounds
  const shown = all ? list : list.slice(0, SHOWN)
  return (
    <section className="card min-w-0 overflow-hidden" aria-label="Rounds">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-3">
        <h2 className="font-display uppercase text-[16px] text-ink">
          Rounds{' '}
          <span className="text-ink-muted text-[13px] font-sans normal-case font-bold">
            · {rounds.length} {rounds.length === 1 ? 'round' : 'rounds'}, {missed.length} missed
          </span>
        </h2>
        {(missed.length > 0 || missedOnly) && (
          <Button size="sm" variant="outline" aria-pressed={missedOnly} onClick={() => setMissedOnly((v) => !v)}>
            {missedOnly ? 'Show every round' : 'Only missed'}
          </Button>
        )}
      </div>
      <div className="overflow-x-auto md:px-4 pt-2">
        <table className="stack-sm w-full md:min-w-[560px] text-left">
          <thead>
            <tr className="border-b-2 border-ink text-[11.5px] font-extrabold uppercase tracking-[0.04em] text-ink-muted">
              <th className="py-2 pr-3">Round</th>
              <th className="py-2 pr-3">Worker</th>
              <th className="py-2 pr-3 w-[34%]">Machines</th>
              <th className="py-2">Result</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.key} className="border-b-2 border-line last:border-b-0">
                <td className="py-2.5 pr-3 text-[14px] font-bold text-ink whitespace-nowrap">
                  {r.name} {formatTime(r.at)}
                </td>
                <td className="py-2.5 pr-3 text-[14px] font-semibold text-ink-muted">{r.workerName}</td>
                <td className="py-2.5 pr-3">
                  <span className="flex gap-1" role="img" aria-label={r.machines.map((m) => `${m.name} ${BOX[m.state].text}`).join(', ')}>
                    {r.machines.map((m) => (
                      <span key={m.name} title={`${m.name}: ${BOX[m.state].text}`} className={`h-3.5 flex-1 rounded-[4px] border-2 border-ink ${BOX[m.state].cls}`} />
                    ))}
                  </span>
                </td>
                <td className="py-2.5">
                  <Result round={r} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-t-2 border-line">
        <p className="text-[12px] font-bold text-ink-muted">Blue = done | Yellow = exception | Orange = missed | White = to do</p>
        {list.length > SHOWN && (
          <Button size="sm" variant="outline" onClick={() => setAll((v) => !v)}>
            {all ? 'Show less' : `Show all ${list.length}`}
          </Button>
        )}
      </div>
    </section>
  )
}
