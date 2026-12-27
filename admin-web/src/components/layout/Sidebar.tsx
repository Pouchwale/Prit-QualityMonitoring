import React, { useEffect } from 'react'
import { CalendarCheck, Factory, FileSpreadsheet, LayoutDashboard, ListTodo, SlidersHorizontal, TrendingUp, Users, X } from 'lucide-react'
import type { ModuleKey } from '../../types'
import { portalLabel, useAuth } from '../../lib/auth'
import { Link } from 'react-router-dom'
import { MODULES, NAV_PATH, type ModuleId } from '../../lib/routes'
import { useDialogFocus } from '../../lib/useDialogFocus'

export type NavTab =
  | 'score'
  | 'todo'
  | 'dashboard'
  | 'checks'
  | 'jobs'
  | 'exceptions'
  | 'reports'
  | 'performance'
  | 'network'
  | 'streaks'
  | 'machines'
  | 'department-config'
  | 'exception-config'
  | 'parameters'
  | 'activities'
  | 'schedules'
  | 'calendar'
  | 'workers'
  | 'shifts'
  | 'breakdowns'
  | 'leave-approval'
  | 'leave-requests'
  | 'leave-reports'
  | 'leave-settings'
  | 'audit-logs'
  | 'access'
  | 'backup'
  | 'api-keys'
  | 'account'

/** Page names, also shown as the title in the compact mobile header. */
export const NAV_LABEL: Record<NavTab, string> = {
  score: 'Dashboard',
  todo: 'To do',
  dashboard: 'Dashboard',
  checks: 'Quality Checks',
  jobs: 'Jobs',
  exceptions: 'Exceptions',
  reports: 'Reports',
  performance: 'Performance',
  network: 'Network Log',
  streaks: 'Streak & Awards',
  parameters: 'Parameters',
  activities: 'Check Types',
  machines: 'Machines',
  schedules: 'Schedules',
  calendar: 'Plant Calendar',
  workers: 'Workers & Users',
  'department-config': 'Department Configuration',
  'exception-config': 'Exception Configuration',
  shifts: 'Shifts',
  breakdowns: 'Machine Breakdowns',
  'leave-approval': 'Approvals',
  'leave-requests': 'All Leave Requests',
  'leave-reports': 'Leave Reports',
  'leave-settings': 'Leave Settings',
  'audit-logs': 'Audit Logs',
  access: 'Roles & Permissions',
  backup: 'Backup & Restore',
  'api-keys': 'API Keys',
  account: 'My Account'
}

/** The permission module behind each page. Roles & Permissions (Super Admin only) and My Account are not modules. */
export const NAV_MODULE: Partial<Record<NavTab, ModuleKey>> = {
  // Scores of every worker, with their photos and report downloads (each by its own permission).
  score: 'performance',
  dashboard: 'dashboard',
  checks: 'checks',
  // Jobs have their own module: view to follow them, manage to plan / hand over / close.
  jobs: 'jobs',
  exceptions: 'exceptions',
  reports: 'reports',
  performance: 'performance',
  // When each worker's phone could reach the server: with the workers' scores.
  network: 'performance',
  // Every worker's streak and awards (the worker app's Score tab): with the workers' scores.
  streaks: 'performance',
  parameters: 'parameters',
  activities: 'activities',
  machines: 'machines',
  schedules: 'schedules',
  calendar: 'calendar',
  workers: 'workers',
  // Departments and their Item Code prefixes: view to see them, manage (Departments) to change them.
  'department-config': 'departments',
  shifts: 'shifts',
  'audit-logs': 'audit_logs',
  // Breakdown reports from the worker app: view to see them, approve to decide (Managers: their department).
  breakdowns: 'breakdowns',
  // Leave Management: requests, approvals, calendar and reports; its settings have their own module.
  'leave-approval': 'leave',
  'leave-requests': 'leave',
  'leave-reports': 'leave',
  'leave-settings': 'leave_settings'
}

/** Pages in menu order, used to find where to land when the current page is not allowed. */
export const NAV_ORDER: NavTab[] = [
  'score', 'todo', 'performance', 'streaks', 'network', 'checks', 'jobs', 'exceptions', 'breakdowns', 'reports', 'leave-approval', 'leave-requests', 'leave-reports', 'leave-settings', 'parameters', 'activities', 'machines', 'schedules', 'calendar',
  'workers', 'department-config', 'exception-config', 'shifts', 'audit-logs', 'access', 'backup', 'api-keys', 'account'
]

/** Whether the signed-in user may open a page. */
export function useCanOpen() {
  const { can, isSuperAdmin, isAdmin, user } = useAuth()
  return (tab: NavTab) => {
    if (tab === 'account') return true
    // Managers get no Settings pages at all.
    if (user?.role === 'MANAGER' && MODULES.settings.views.includes(tab)) return false
    // Managers limited to chosen workers only follow those workers: no To do pages.
    if (user?.role === 'MANAGER' && user.limitedToWorkers && MODULES.todo.views.includes(tab)) return false
    // Network Log and Streak & Awards: Admins and the Super Admin only, never Managers or HODs.
    if (tab === 'network' || tab === 'streaks') return isAdmin && can('performance')
    // Only the Super Admin sets roles' and users' permissions (the backend refuses everyone else).
    if (tab === 'access') return isSuperAdmin
    // Backup & Restore is the Super Admin's alone (the backend refuses everyone else too).
    if (tab === 'backup') return isSuperAdmin
    // API keys for other company apps: the Super Admin's alone too.
    if (tab === 'api-keys') return isSuperAdmin
    // Exception Configuration holds the exception reasons (Check Types permission); its department
    // rules are the Super Admin's alone (the backend refuses everyone else too).
    if (tab === 'exception-config') return isSuperAdmin || can('activities')
    // The Dashboard has the scores (Worker Performance) and the plant's figures (the old Overview,
    // Quality Monitoring view): either one opens it, and it shows the parts that account may see.
    if (tab === 'score') return can('performance') || can('dashboard')
    // To do lists what the other To do pages decide: any one of them opens it.
    if (tab === 'todo') return can('breakdowns') || can('leave')
    const module = NAV_MODULE[tab]
    return module ? can(module) : false
  }
}

interface SidebarProps {
  /** The page being shown; null for an unknown address. */
  currentTab: NavTab | null
  /** A menu item was chosen (the link itself changes the page). */
  onSelectTab: (tab: NavTab) => void
  missedCount: number
  exceptionCount: number
  /** Leave and shift change requests waiting for a decision. */
  leavePending?: { leave: number; shiftChanges: number }
  /** Machine breakdown reports waiting for a decision. */
  breakdownPending?: number
  plantName: string
  /** Below the `lg` breakpoint the sidebar is a slide-in panel opened from the header. */
  mobileOpen: boolean
  onMobileClose: () => void
}

interface NavBadge {
  count?: number
  /** What the badge counts, read out after the number by screen readers. */
  label: string
  color: string
}

interface NavItem {
  id: NavTab
  icon: React.ReactNode
  badge?: NavBadge
  /** Shown instead of the page name, for an entry that stands for several pages. */
  label?: string
  /** The pages this entry covers; it is highlighted on any of them. Defaults to its own page. */
  matches?: NavTab[]
}

export const Sidebar: React.FC<SidebarProps> = ({
  currentTab,
  onSelectTab,
  missedCount,
  exceptionCount,
  leavePending,
  breakdownPending,
  plantName,
  mobileOpen,
  onMobileClose
}) => {
  const canOpen = useCanOpen()
  const { user } = useAuth()
  // Focus moves into the panel and stays there; Escape closes it; focus returns to the menu button.
  const panelRef = useDialogFocus<HTMLDivElement>(mobileOpen, onMobileClose)

  useEffect(() => {
    if (!mobileOpen) return
    // The panel is only ever open on small screens; close it if the window grows to desktop width.
    const desktop = window.matchMedia('(min-width: 1024px)')
    const onResize = () => desktop.matches && onMobileClose()
    desktop.addEventListener('change', onResize)
    return () => desktop.removeEventListener('change', onResize)
  }, [mobileOpen, onMobileClose])

  // One entry per module, opening the first view this account may see; the page offers the others
  // as tabs. An account with only one view sees that page's own name (unless the module keeps its name).
  const moduleItem = (id: ModuleId, icon: React.ReactNode, badge?: NavBadge): NavItem[] => {
    const module = MODULES[id]
    const views = module.views.filter(canOpen)
    if (!views.length) return []
    return [{
      id: views[0],
      label: module.keepName || views.length > 1 ? module.label : undefined,
      matches: [...module.views],
      icon,
      badge: badge?.count ? badge : undefined
    }]
  }
  const seesMissed = (['dashboard', 'checks', 'jobs'] as NavTab[]).some(canOpen)
  const pendingLeave = (leavePending?.leave ?? 0) + (leavePending?.shiftChanges ?? 0)

  // Four entries: Today, To do, Workers, Settings.
  const todoCount = (canOpen('breakdowns') ? (breakdownPending ?? 0) : 0) + (canOpen('leave-approval') ? pendingLeave : 0)
  const allGroups: { title: string; items: NavItem[] }[] = [
    {
      title: 'Menu',
      items: [
        ...moduleItem('today', <LayoutDashboard className="w-4 h-4" />, { count: (seesMissed ? missedCount : 0) + (canOpen('exceptions') ? exceptionCount : 0), label: 'missed checks and exceptions today', color: 'bg-missed-bg text-missed ring-missed-line' }),
        ...moduleItem('todo', <ListTodo className="w-4 h-4" />, { count: todoCount, label: 'waiting on you', color: 'bg-due-bg text-due ring-due-line' }),
        ...moduleItem('performance', <TrendingUp className="w-4 h-4" />),
        ...moduleItem('workers', <Users className="w-4 h-4" />),
        ...moduleItem('leave', <CalendarCheck className="w-4 h-4" />, { count: pendingLeave, label: 'leave and shift change requests pending', color: 'bg-due-bg text-due ring-due-line' }),
        ...moduleItem('reports', <FileSpreadsheet className="w-4 h-4" />),
        ...moduleItem('settings', <SlidersHorizontal className="w-4 h-4" />)
      ]
    }
  ]
  // Groups with nothing this user may open are dropped. My Account is in the header's account menu.
  const groups = allGroups.filter((group) => group.items.length > 0)

  const brand = (
    <div className="flex items-center gap-3 min-w-0">
      {/* Pink on the yellow sidebar, yellow on the dark one. */}
      <img src="/pouchwale-pink.png" alt="PouchWale" className="pw-logo-light h-9 w-auto shrink-0" />
      <img src="/pouchwale-yellow.png" alt="" className="pw-logo-dark h-9 w-auto shrink-0" />
      <div className="min-w-0">
        <div className="font-display uppercase text-[15px] text-sidebar-ink leading-[0.95]">Quality Monitoring</div>
        <div className="text-[12px] font-bold text-sidebar-muted mt-0.5 truncate">{portalLabel(user?.role)}</div>
      </div>
    </div>
  )

  // PouchWale: white on the ink sidebar; the current page is a white stamp pill with a pink shadow.
  const nav = (
    <nav className="sidebar-nav flex-1 py-3 px-3 space-y-5 overflow-y-auto" aria-label="Main">
      {groups.map((group) => (
        <div key={group.title}>
          <div className="px-2.5 pb-1.5 text-[12px] font-extrabold text-sidebar-muted uppercase tracking-[0.08em]">{group.title}</div>
          <div className="space-y-0.5">
            {group.items.map((item) => {
              const isActive = (item.matches ?? [item.id]).includes(currentTab as NavTab)
              return (
                <Link
                  key={item.id}
                  to={NAV_PATH[item.id]}
                  onClick={() => onSelectTab(item.id)}
                  aria-current={isActive ? 'page' : undefined}
                  className={`group relative w-full flex items-center justify-between gap-2 h-11 lg:h-10 px-3.5 rounded-full border text-[15.5px] lg:text-[14.5px] font-extrabold transition-[background-color,box-shadow,transform] duration-[140ms] ${
                    isActive
                      ? 'bg-sidebar-active text-sidebar-active-ink border-sidebar-active'
                      : 'border-transparent text-sidebar-ink hover:bg-sidebar-hover'
                  }`}
                >
                  <span className="flex items-center gap-2.5 min-w-0">
                    <span className={`shrink-0 transition-colors ${isActive ? 'text-sidebar-active-icon' : 'text-sidebar-ink'}`} aria-hidden>
                      {item.icon}
                    </span>
                    <span className="truncate">{item.label ?? NAV_LABEL[item.id]}</span>
                  </span>
                  {item.badge && (
                    <span className={`shrink-0 min-w-5 h-5 px-1.5 inline-flex items-center justify-center rounded-full text-[12px] font-extrabold tabular-nums ring-2 ring-inset ${item.badge.color}`}>
                      {item.badge.count}
                      <span className="sr-only"> {item.badge.label}</span>
                    </span>
                  )}
                </Link>
              )
            })}
          </div>
        </div>
      ))}
    </nav>
  )

  const footer = plantName && (
    <div className="p-3 border-t border-sidebar-line">
      <div className="flex items-center gap-2 px-3 py-2 rounded-full border border-sidebar-line bg-sidebar-hover text-[13px] text-sidebar-ink">
        <Factory className="w-3.5 h-3.5 shrink-0" aria-hidden />
        <span className="truncate font-extrabold">{plantName}</span>
      </div>
    </div>
  )

  return (
    <>
      {/* Desktop: fixed sidebar */}
      <aside className="hidden lg:flex w-[264px] bg-sidebar border-r border-sidebar-line flex-col shrink-0 select-none no-print">
        <div className="h-16 px-4 border-b border-sidebar-line flex items-center">{brand}</div>
        {nav}
        {footer}
      </aside>

      {/* Phone and tablet: slide-in panel over a dimmed backdrop */}
      {mobileOpen && (
        <div className="lg:hidden fixed inset-0 z-40 no-print outline-none" role="dialog" aria-modal="true" aria-label="Navigation" ref={panelRef} tabIndex={-1}>
          <div className="absolute inset-0 bg-scrim/60" onClick={onMobileClose} />
          <aside className="absolute inset-y-0 left-0 w-72 max-w-[85vw] bg-sidebar border-r border-sidebar-line flex flex-col shadow-[var(--shadow-pop)] select-none">
            <div className="h-16 pl-4 pr-2 border-b border-sidebar-line flex items-center justify-between">
              {brand}
              <button
                data-autofocus
                onClick={onMobileClose}
                className="w-[40px] h-[40px] rounded-full border border-sidebar-line bg-sidebar-hover flex items-center justify-center text-sidebar-ink hover:bg-pw-pink hover:text-pw-ink"
                aria-label="Close navigation menu"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            {nav}
            {footer}
          </aside>
        </div>
      )}
    </>
  )
}
