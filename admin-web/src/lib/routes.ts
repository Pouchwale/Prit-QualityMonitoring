import type { NavTab } from '../components/layout/Sidebar'

/** The URL of every admin panel page. Bookmarks and shared links use these, so keep them stable. */
export const NAV_PATH: Record<NavTab, string> = {
  score: '/score-dashboard',
  todo: '/to-do',
  dashboard: '/dashboard',
  checks: '/quality-checks',
  jobs: '/jobs',
  exceptions: '/exceptions',
  reports: '/reports',
  performance: '/performance',
  network: '/network-log',
  streaks: '/streak-awards',
  parameters: '/parameters',
  activities: '/check-types',
  machines: '/machines',
  schedules: '/schedules',
  calendar: '/plant-calendar',
  workers: '/workers',
  'department-config': '/department-configuration',
  'exception-config': '/exception-configuration',
  shifts: '/shifts',
  breakdowns: '/machine-breakdowns',
  'roll-check': '/roll-check',
  'leave-approval': '/leave/approval',
  'leave-requests': '/leave/requests',
  'leave-reports': '/leave/reports',
  'leave-settings': '/leave/settings',
  'audit-logs': '/audit-logs',
  access: '/roles-permissions',
  backup: '/backup-restore',
  'api-keys': '/api-keys',
  account: '/account'
}

/** The phone menu's last entry: a page with a tile for everything that is not in the bottom bar. */
export const MORE_PATH = '/more'

export type ModuleId = 'today' | 'todo' | 'performance' | 'rollCheck' | 'workers' | 'leave' | 'reports' | 'settings'

export interface AppModule {
  label: string
  /** Its pages, shown as tabs in this order. The sidebar entry opens the first one the account may see. */
  views: readonly NavTab[]
  viewLabel: Partial<Record<NavTab, string>>
  /** Keep the module's name for an account with only one view; otherwise that view's own name is shown. */
  keepName?: boolean
}

/**
 * The sidebar's modules. Each page keeps its own address and its own permission, so old links and
 * bookmarks still open the right tab and an account only gets the views it may open.
 */
export const MODULES: Record<ModuleId, AppModule> = {
  // Four menu entries only. Today: what is happening on the floor now.
  today: {
    label: 'Today',
    keepName: true,
    views: ['score', 'checks', 'jobs', 'exceptions'],
    viewLabel: { score: 'Dashboard', checks: 'Checks', jobs: 'Jobs', exceptions: 'Exceptions' }
  },
  // To do: everything waiting on a decision, with one list of all of it first.
  todo: {
    label: 'To do',
    keepName: true,
    views: ['todo', 'breakdowns'],
    viewLabel: { todo: 'All', breakdowns: 'Maintenance' }
  },
  // Performance: its own menu entry.
  performance: {
    label: 'Performance',
    keepName: true,
    views: ['performance'],
    viewLabel: { performance: 'Performance' }
  },
  // Roll Check: its own menu entry, shown only to who the Super Admin gives it to.
  rollCheck: {
    label: 'Roll Check',
    keepName: true,
    views: ['roll-check'],
    viewLabel: { 'roll-check': 'Roll Check' }
  },
  // Workers: the worker list, streaks and phones (the last two for Admins only).
  workers: {
    label: 'Workers',
    keepName: true,
    views: ['workers', 'streaks', 'network'],
    viewLabel: { workers: 'All Workers', streaks: 'Streak & Awards', network: 'Network Log' }
  },
  // Leave: its own menu entry, approvals first.
  leave: {
    label: 'Leave',
    keepName: true,
    views: ['leave-approval', 'leave-requests', 'calendar', 'leave-reports', 'leave-settings'],
    viewLabel: { 'leave-approval': 'Approvals', 'leave-requests': 'All Requests', calendar: 'Plant Calendar', 'leave-reports': 'Reports', 'leave-settings': 'Settings' }
  },
  // Reports: its own menu entry.
  reports: {
    label: 'Reports',
    keepName: true,
    views: ['reports'],
    viewLabel: { reports: 'Quality Reports' }
  },
  // Settings: what is set once and rarely changed. Schedules are set inside Check Types.
  settings: {
    label: 'Settings',
    keepName: true,
    views: ['machines', 'activities', 'parameters', 'exception-config', 'department-config', 'shifts', 'access', 'audit-logs', 'backup', 'api-keys'],
    viewLabel: {
      machines: 'Machines',
      activities: 'Check Types',
      parameters: 'Parameters',
      'exception-config': 'Exception Reasons',
      'department-config': 'Departments',
      shifts: 'Shifts',
      access: 'Roles',
      'audit-logs': 'Audit Logs',
      backup: 'Backup',
      'api-keys': 'API Keys'
    }
  }
}

/** The module a page belongs to (My Account belongs to none). */
export const moduleOf = (tab: NavTab | null): AppModule | undefined =>
  tab ? Object.values(MODULES).find((module) => module.views.includes(tab)) : undefined

/** One quality check's detail page. */
export const checkPath = (checkId: string) => `${NAV_PATH.checks}/${encodeURIComponent(checkId)}`

export const LOGIN_PATH = '/login'

/** The page a path belongs to (a check's detail belongs to Quality Checks), or null when unknown. */
export function tabFromPath(pathname: string): NavTab | null {
  const clean = pathname.replace(/\/+$/, '') || '/'
  for (const [tab, path] of Object.entries(NAV_PATH) as [NavTab, string][]) {
    if (clean === path || clean.startsWith(`${path}/`)) return tab
  }
  return null
}

/**
 * Where to go after signing in: only a path inside this app, never another site. It must start
 * with a single "/"; "//host", any backslash ("/\host" is read as "//host" by browsers) and control
 * characters (browsers drop tabs and newlines, so "/<tab>/host" becomes "//host") are refused.
 */
export function safeNext(next: string | null): string {
  // eslint-disable-next-line no-control-regex
  if (!next || !/^\/(?!\/)/.test(next) || /[\\\u0000-\u001f]/.test(next) || next.startsWith(LOGIN_PATH)) return '/'
  return next
}

/**
 * Set when the user signs out on purpose: the sign-in page then opens without "?next", so the
 * next person to sign in starts on their own first page instead of the previous user's page.
 */
export const signOutIntent = { active: false }

/**
 * Set when the server ends a signed-in session (a 401 after sign-in: expired, password changed,
 * account disabled), so the sign-in page can say so. Only a message: the session itself is
 * already cleared by lib/api.ts.
 */
export const sessionEnded = { active: false }
