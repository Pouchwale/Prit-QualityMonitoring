import React from 'react'
import { Link } from 'react-router-dom'
import { AlertTriangle, CalendarCheck, ClipboardCheck, Factory, FileSpreadsheet, LayoutDashboard, ListTodo, LogOut, Menu, Repeat, SlidersHorizontal, TrendingUp, UserRound, Users, Wrench } from 'lucide-react'
import { useAuth } from '../../lib/auth'
import { MODULES, MORE_PATH, NAV_PATH, type ModuleId } from '../../lib/routes'
import { useCanOpen, type NavTab } from './Sidebar'
import type { ViewCounts } from './ModuleTabs'

/**
 * The phone and tablet menu (below `lg`): a bar fixed at the bottom with the pages used all day, and
 * the More page with a tile for everything else. The desktop keeps its sidebar.
 */

/** The bar's entries; each opens the first of its module's pages this account may see. */
const BAR: { id: ModuleId; label: string; Icon: typeof Menu }[] = [
  { id: 'today', label: 'Today', Icon: LayoutDashboard },
  { id: 'todo', label: 'To do', Icon: ListTodo },
  { id: 'performance', label: 'Scores', Icon: TrendingUp },
  { id: 'reports', label: 'Reports', Icon: FileSpreadsheet }
]

const Count: React.FC<{ n?: number; className: string }> = ({ n, className }) =>
  n ? (
    <span className={`absolute min-w-[22px] h-[22px] px-1 rounded-full border-2 border-pw-ink bg-accent-fill text-white text-[12px] leading-none font-extrabold tabular-nums inline-flex items-center justify-center ${className}`}>
      {n > 99 ? '99+' : n}
      <span className="sr-only"> waiting</span>
    </span>
  ) : null

export const PhoneMenuBar: React.FC<{ current: NavTab | null; todoCount: number }> = ({ current, todoCount }) => {
  const canOpen = useCanOpen()
  const items = BAR.flatMap(({ id, label, Icon }) => {
    const first = MODULES[id].views.find(canOpen)
    return first ? [{ label, Icon, to: NAV_PATH[first], on: !!current && MODULES[id].views.includes(current), count: id === 'todo' ? todoCount : 0 }] : []
  })
  // Everything that is not in the bar is reached through More, so More is the current entry there.
  const all = [...items, { label: 'More', Icon: Menu, to: MORE_PATH, on: !items.some((i) => i.on), count: 0 }]

  return (
    <nav aria-label="Main" className="lg:hidden no-print shrink-0 relative z-30 flex gap-1 px-1.5 pt-1.5 pb-[max(6px,env(safe-area-inset-bottom))] bg-pw-yellow border-t-2 border-pw-ink select-none">
      {all.map(({ label, Icon, to, on, count }) => (
        <Link
          key={label}
          to={to}
          aria-current={on ? 'page' : undefined}
          className={`relative flex-1 min-w-0 h-[56px] rounded-2xl flex flex-col items-center justify-center gap-1 text-[12.5px] leading-none font-extrabold ${on ? 'bg-pw-ink text-white' : 'text-pw-ink active:bg-pw-yellow-shade'}`}
        >
          <Icon className="w-[22px] h-[22px]" aria-hidden />
          {label}
          <Count n={count} className="top-0.5 left-1/2 ml-1" />
        </Link>
      ))}
    </nav>
  )
}

/** Every page that is not in the bar, as tiles, then Sign out. */
export const MorePage: React.FC<{ counts: ViewCounts; onLogout: () => void }> = ({ counts, onLogout }) => {
  const canOpen = useCanOpen()
  const { user } = useAuth()
  const module = (id: ModuleId) => MODULES[id].views.find(canOpen)
  const tiles: { label: string; Icon: typeof Menu; tab?: NavTab; count?: number; daily?: boolean }[] = [
    { label: 'Checks', Icon: ClipboardCheck, tab: 'checks', daily: true },
    { label: 'Exceptions', Icon: AlertTriangle, tab: 'exceptions', daily: true },
    { label: 'Jobs', Icon: Factory, tab: 'jobs' },
    { label: 'Maintenance', Icon: Wrench, tab: 'breakdowns', count: counts.breakdowns },
    { label: 'Roll Check', Icon: Repeat, tab: 'roll-check' },
    { label: 'Workers', Icon: Users, tab: module('workers') },
    { label: 'Leave', Icon: CalendarCheck, tab: module('leave'), count: counts['leave-approval'] },
    { label: 'Settings', Icon: SlidersHorizontal, tab: module('settings') },
    { label: 'My account', Icon: UserRound, tab: 'account' }
  ]
  return (
    <div className="space-y-3">
      <h1 className="sr-only">More</h1>
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
        {tiles.map(({ label, Icon, tab, count, daily }) =>
          tab && canOpen(tab) ? (
            <Link
              key={label}
              to={NAV_PATH[tab]}
              className={`relative min-h-[96px] p-3.5 rounded-[14px] border-2 border-line-strong flex flex-col justify-between text-[16px] font-extrabold text-ink active:bg-pw-yellow ${daily ? 'bg-pw-yellow-tint' : 'bg-surface'}`}
            >
              <Icon className="w-7 h-7" aria-hidden />
              {label}
              <Count n={count} className="top-3 right-3" />
            </Link>
          ) : null
        )}
      </div>
      <button type="button" onClick={onLogout} className="w-full min-h-[52px] px-3.5 rounded-[14px] border-2 border-line-strong bg-surface flex items-center gap-3 text-[16px] font-extrabold text-ink active:bg-subtle">
        <LogOut className="w-5 h-5 shrink-0" aria-hidden />
        Sign out
        <span className="ml-auto min-w-0 truncate text-[13.5px] font-semibold text-ink-muted">{user?.name}</span>
      </button>
    </div>
  )
}
