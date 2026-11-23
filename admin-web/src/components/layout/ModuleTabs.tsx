import React from 'react'
import { Link } from 'react-router-dom'
import { NAV_PATH, moduleOf } from '../../lib/routes'
import { useCanOpen, type NavTab } from './Sidebar'

export type ViewCounts = Partial<Record<NavTab, number>>

const COUNT_STYLE: Partial<Record<NavTab, { className: string; label: string }>> = {
  checks: { className: 'bg-missed-bg text-missed ring-missed-line', label: 'missed today' },
  exceptions: { className: 'bg-exception-bg text-exception ring-exception-line', label: 'exceptions today' }
}
const PENDING_STYLE = { className: 'bg-due-bg text-due ring-due-line', label: 'pending' }

/**
 * The views of the current page's module. Each view is its own address, so the tabs are ordinary
 * links. Only the views this account may open are offered; with just one there are no tabs.
 */
export const ModuleTabs: React.FC<{ current: NavTab; counts?: ViewCounts; className?: string }> = ({ current, counts, className = '' }) => {
  const canOpen = useCanOpen()
  const module = moduleOf(current)
  const views = module?.views.filter(canOpen) ?? []
  if (!module || views.length < 2) return null

  return (
    <nav aria-label={`${module.label} views`} className={`no-print scroll-hint flex items-center gap-1 border-b border-line max-w-full overflow-x-auto ${className}`}>
      {views.map((view) => {
        const active = view === current
        const count = counts?.[view]
        const style = COUNT_STYLE[view] ?? PENDING_STYLE
        return (
          <Link
            key={view}
            to={NAV_PATH[view]}
            aria-current={active ? 'page' : undefined}
            className={`relative inline-flex items-center gap-1.5 h-10 lg:h-9 px-3 text-[14.5px] font-medium whitespace-nowrap transition-colors ${
              active ? 'text-accent-strong' : 'text-ink-muted hover:text-ink'
            }`}
          >
            {module.viewLabel[view]}
            {count ? (
              <span className={`min-w-5 h-5 px-1.5 inline-flex items-center justify-center rounded-full text-[12.5px] font-semibold tabular-nums ring-2 ring-inset ${style.className}`}>
                {count}
                <span className="sr-only"> {style.label}</span>
              </span>
            ) : null}
            {active && <span className="absolute left-2 right-2 -bottom-px h-[2px] rounded-full bg-accent" aria-hidden />}
          </Link>
        )
      })}
    </nav>
  )
}
