import React from 'react'
import { Sparkline } from './charts'
import { useCountUp } from '../../lib/useCountUp'

const TONE = {
  neutral: { icon: 'bg-subtle text-ink', value: 'text-ink', spark: 'var(--color-chart-primary)' },
  accent: { icon: 'bg-pw-pink text-pw-ink', value: 'text-ink', spark: 'var(--color-chart-primary)' },
  success: { icon: 'bg-[var(--color-chart-completed)] text-pw-ink', value: 'text-ink', spark: 'var(--color-chart-completed)' },
  missed: { icon: 'bg-pw-orange text-pw-ink', value: 'text-missed', spark: 'var(--color-chart-missed)' },
  exception: { icon: 'bg-pw-yellow text-pw-ink', value: 'text-exception', spark: 'var(--color-chart-exception)' },
  due: { icon: 'bg-pw-blue text-pw-ink', value: 'text-ink', spark: 'var(--color-chart-open)' }
} as const

export type StatTone = keyof typeof TONE

interface StatCardProps {
  label: string
  value: React.ReactNode
  icon: React.ReactNode
  tone?: StatTone
  /** A short secondary figure under the value, e.g. "92% of scheduled". */
  meta?: React.ReactNode
  /** Recent values for a small trend line (oldest first). */
  trend?: number[]
  /** Something under the value instead of the meta line, e.g. a progress bar. */
  footer?: React.ReactNode
  /** Draws attention: a non-zero Missed count, for example. */
  alert?: boolean
  onClick?: () => void
  title?: string
  /** The tile is the filter in use (a pink ring). */
  selected?: boolean
}

/**
 * A KPI tile (design-system/MASTER.md "KPI cards"): icon, label, big tabular number, an optional
 * meta line and trend. The value's colour only changes for Missed / Exception, so the numbers that
 * need action stand out and everything else stays calm.
 */
export const StatCard: React.FC<StatCardProps> = ({ label, value, icon, tone = 'neutral', meta, trend, footer, alert, onClick, title, selected }) => {
  const t = TONE[tone]
  // The figure counts up to its value when the card appears.
  const shown = useCountUp(value)
  const body = (
    <>
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className={`w-8 h-8 rounded-full border border-line-strong flex items-center justify-center shrink-0 ${t.icon}`} aria-hidden>
            {icon}
          </span>
          <span className="text-[12px] leading-[1.15] font-extrabold uppercase tracking-[0.03em] text-ink line-clamp-2">{label}</span>
        </div>
        {alert && <span className="mt-1 w-2 h-2 rounded-full bg-[var(--color-chart-missed)] ring-4 ring-missed-bg shrink-0" aria-hidden />}
      </div>
      <div className="mt-2.5 flex items-end justify-between gap-2">
        <div className={`font-display text-[36px] leading-none tabular-nums ${t.value}`}>{shown}</div>
        {trend && trend.length > 1 && (
          <div className="shrink-0">
            <Sparkline values={trend} color={t.spark} width={64} height={24} />
          </div>
        )}
      </div>
      {meta && <div className="mt-1.5 text-[13.5px] leading-snug text-ink-muted line-clamp-2 sm:line-clamp-1">{meta}</div>}
      {footer && <div className="mt-2.5">{footer}</div>}
    </>
  )
  // Fills its grid cell, so a row of tiles lines up whatever the numbers are.
  const cls = `card p-3.5 text-left min-w-0 w-full h-full ${alert ? 'bg-missed-bg' : ''} ${selected ? 'ring-[3px] ring-pw-pink ring-offset-2' : ''}`
  return onClick ? (
    <button type="button" onClick={onClick} title={title} className={`${cls} card-lift`}>
      {body}
    </button>
  ) : (
    <div className={cls} title={title}>
      {body}
    </div>
  )
}
