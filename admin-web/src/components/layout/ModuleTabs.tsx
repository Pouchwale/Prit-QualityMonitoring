import React from 'react'
import { Link } from 'react-router-dom'
import { MODULES, NAV_PATH, moduleOf } from '../../lib/routes'
import { useCanOpen, type NavTab } from './Sidebar'

export type ViewCounts = Partial<Record<NavTab, number>>

/**
 * The module's tabs for the page being shown (App.tsx moduleView). PageHeader draws them under its
 * colour band, so the band stays at the top of the page.
 */
export const ModuleTabsSlot = React.createContext<React.ReactNode>(null)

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
  // On phones the pages of Today and To do have their own tiles under More (PhoneMenu.tsx).
  const inMore = module === MODULES.today || module === MODULES.todo

  return (
    // A PouchWale pill switch: the current view is the black pill.
    <nav
      aria-label={`${module.label} views`}
      className={`no-print scroll-hint ${inMore ? 'hidden lg:flex' : 'flex'} w-fit items-center gap-1 p-1 rounded-full border-2 border-line-strong bg-surface shadow-[var(--shadow-card)] max-w-full overflow-x-auto ${className}`}
    >
      {views.map((view) => {
        const active = view === current
        const count = counts?.[view]
        const style = COUNT_STYLE[view] ?? PENDING_STYLE
        return (
          <Link
            key={view}
            to={NAV_PATH[view]}
            aria-current={active ? 'page' : undefined}
            className={`inline-flex items-center gap-1.5 h-10 lg:h-9 px-4 rounded-full text-[13px] font-extrabold uppercase tracking-[0.04em] whitespace-nowrap transition-colors ${
              active ? 'bg-ink text-canvas' : 'text-ink hover:bg-subtle'
            }`}
          >
            {module.viewLabel[view]}
            {count ? (
              <span className={`min-w-5 h-5 px-1.5 inline-flex items-center justify-center rounded-full text-[12px] font-extrabold tabular-nums ring-2 ring-inset ${style.className}`}>
                {count}
                <span className="sr-only"> {style.label}</span>
              </span>
            ) : null}
          </Link>
        )
      })}
    </nav>
  )
}
