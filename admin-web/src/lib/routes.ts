import type { NavTab } from '../components/layout/Sidebar'

/** The URL of every admin panel page. Bookmarks and shared links use these, so keep them stable. */
export const NAV_PATH: Record<NavTab, string> = {
  score: '/score-dashboard',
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

export type ModuleId = 'monitoring' | 'machines' | 'reports' | 'people' | 'leave' | 'setup'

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
  monitoring: {
    label: 'Quality Monitoring',
    keepName: true,
    // The one Dashboard first (scores and the old Overview together): the sidebar entry and sign-in open it.
    // Performance: one date's scores and its week, with filters.
    views: ['score', 'performance', 'streaks', 'network', 'checks', 'jobs', 'exceptions'],
    viewLabel: { score: 'Dashboard', dashboard: 'Overview', performance: 'Performance', streaks: 'Streak & Awards', network: 'Network Log', checks: 'Checks', jobs: 'Jobs', exceptions: 'Exceptions' }
  },
  machines: {
    label: 'Machines',
    // Breakdowns first: the sidebar badge counts them, so the entry opens where the work is.
    views: ['breakdowns', 'machines'],
    viewLabel: { breakdowns: 'Breakdowns', machines: 'All Machines' }
  },
  reports: {
    label: 'Reports',
    views: ['reports'],
    viewLabel: { reports: 'Quality Reports' }
  },
  people: {
    label: 'Workers & Departments',
    views: ['workers', 'department-config', 'shifts'],
    viewLabel: { workers: 'Workers & Users', 'department-config': 'Department Configuration', shifts: 'Shifts' }
  },
  leave: {
    label: 'Leave Management',
    keepName: true,
    views: ['leave-approval', 'leave-requests', 'calendar', 'leave-reports', 'leave-settings'],
    viewLabel: {
      // Leave and shift change requests together.
      'leave-approval': 'Approvals',
      'leave-requests': 'All Requests',
      // Also shows who is on leave (the separate Leave Calendar was merged into it).
      calendar: 'Plant Calendar',
      'leave-reports': 'Reports',
      'leave-settings': 'Settings'
    }
  },
  setup: {
    // Quality setup and administration together: one sidebar entry, each page keeps its own permission.
    label: 'Setup & Access',
    // Schedules are set inside Check Types; /schedules goes there.
    views: ['parameters', 'activities', 'exception-config', 'access', 'audit-logs', 'backup', 'api-keys'],
    viewLabel: {
      parameters: 'Parameters',
      activities: 'Check Types',
      'exception-config': 'Exception Configuration',
      access: 'Roles & Permissions',
      'audit-logs': 'Audit Logs',
      backup: 'Backup & Restore',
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
