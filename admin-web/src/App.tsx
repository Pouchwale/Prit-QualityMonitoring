import React, { useCallback, useEffect, useRef, useState } from 'react'
import { AlertCircle, Loader2 } from 'lucide-react'
import type { DashboardData, LeavePendingCount, Settings } from './types'
import { api, hasSession } from './lib/api'
import { dateKey } from './lib/format'
import { AuthProvider, useAuth } from './lib/auth'
import { ToastProvider } from './components/common/Toast'
import { Button } from './components/common/Button'
import { BrowserRouter, Link, Navigate, Route, Routes, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { Sidebar, NAV_LABEL, NAV_ORDER, useCanOpen, type NavTab } from './components/layout/Sidebar'
import { LOGIN_PATH, MODULES, MORE_PATH, NAV_PATH, checkPath, moduleOf, safeNext, signOutIntent, tabFromPath } from './lib/routes'
import { ModuleTabs, ModuleTabsSlot, type ViewCounts } from './components/layout/ModuleTabs'
import { Topbar } from './components/layout/Topbar'
import { MorePage, PhoneMenuBar } from './components/layout/PhoneMenu'
import { ReportEmailFailurePopup } from './components/layout/ReportEmailFailurePopup'
import { LoginPage } from './pages/LoginPage'

import { PhotosProvider } from './components/common/Photos'
import { QualityChecksPage } from './pages/admin/QualityChecksPage'
import { QualityCheckDetailPage } from './pages/admin/QualityCheckDetailPage'
import { ExceptionsPage } from './pages/admin/ExceptionsPage'
import { BreakdownsPage } from './pages/admin/BreakdownsPage'
import { ReportsPage } from './pages/admin/ReportsPage'
import { MachinesPage } from './pages/admin/MachinesPage'
import { DepartmentConfigPage } from './pages/admin/DepartmentConfigPage'
import { ParametersPage } from './pages/admin/ParametersPage'
import { ActivitiesPage } from './pages/admin/ActivitiesPage'
import { JobsPage } from './pages/admin/JobsPage'
import { WorkersPage } from './pages/admin/WorkersPage'
import { ShiftsPage } from './pages/admin/ShiftsPage'
import { PlantCalendarPage } from './pages/admin/PlantCalendarPage'
import { AuditLogsPage } from './pages/admin/AuditLogsPage'
import { BackupRestorePage } from './pages/admin/BackupRestorePage'
import { ApiKeysPage } from './pages/admin/ApiKeysPage'
import { ExceptionConfigPage } from './pages/admin/ExceptionConfigPage'
import { RolesPermissionsPage } from './pages/admin/RolesPermissionsPage'
import { AccountPage } from './pages/admin/AccountPage'
import { LeaveRequestsPage } from './pages/admin/leave/LeaveRequestsPage'
import { LeaveReportsPage } from './pages/admin/leave/LeaveReportsPage'
import { LeaveSettingsPage } from './pages/admin/leave/LeaveSettingsPage'
import { ScoreDashboard } from './pages/admin/ScoreDashboard'
import { WeekPerformancePage } from './pages/admin/WeekPerformancePage'
import { StreakAwardsPage } from './pages/admin/StreakSection'
import { NetworkLogPage } from './pages/admin/NetworkLogPage'
import { RollCheckPage } from './pages/admin/RollCheckPage'
import { TodoPage } from './pages/admin/TodoPage'

/** Redirects to the first page this user may open (e.g. "/" or a page whose access was removed). */
const FirstAllowed: React.FC = () => {
  const canOpen = useCanOpen()
  return <Navigate to={NAV_PATH[NAV_ORDER.find(canOpen) ?? 'account']} replace />
}

/** A page the user may open, or a redirect to one they can. */
const Guard: React.FC<{ tab: NavTab; children: React.ReactNode }> = ({ tab, children }) => {
  const canOpen = useCanOpen()
  return canOpen(tab) ? <>{children}</> : <FirstAllowed />
}

/**
 * A quality check's detail page, opened from Quality Checks, the Dashboard, Exceptions or Jobs.
 * Any one of those pages is enough, so the Jobs module alone opens a job's checks (as on the server).
 */
const CheckDetailRoute: React.FC = () => {
  const { checkId = '' } = useParams()
  const navigate = useNavigate()
  const location = useLocation()
  const canOpen = useCanOpen()
  if (!(['checks', 'dashboard', 'exceptions', 'jobs'] as NavTab[]).some(canOpen)) return <FirstAllowed />
  // Back returns to where the check was opened; a bookmarked detail page goes to Quality Checks.
  const back = () => (location.key !== 'default' ? navigate(-1) : navigate(NAV_PATH.checks))
  return <QualityCheckDetailPage key={checkId} checkId={checkId} onBack={back} />
}

const NotFoundPage: React.FC = () => (
  <div className="max-w-md mx-auto mt-16 text-center space-y-2">
    <h1 className="text-lg font-bold text-ink">Page not found</h1>
    <p className="text-[13px] text-ink-muted">This address is not a page of the admin panel. It may have been mistyped or moved.</p>
    <Link to="/" className="inline-block mt-2 text-[13px] font-semibold text-accent hover:underline">
      Go to the start page
    </Link>
  </div>
)

const Shell: React.FC = () => {
  const { user, logout, can } = useAuth()
  const canOpen = useCanOpen()
  const navigateTo = useNavigate()
  const location = useLocation()
  const [plantName, setPlantName] = useState('')
  const [counts, setCounts] = useState({ missed: 0, exceptions: 0 })

  // The header's missed/exception counts come from the dashboard summary.
  const seesCounts = can('dashboard') || can('checks') || can('exceptions')
  const refreshCounts = useCallback(async () => {
    if (!seesCounts) return setCounts({ missed: 0, exceptions: 0 })
    try {
      const data = await api.get<DashboardData>('/api/dashboard', { date: dateKey() })
      setCounts({ missed: data.kpi.missed, exceptions: data.kpi.exceptions })
    } catch {
      /* badges are best-effort */
    }
  }, [seesCounts])

  // The Leave Approval badges: requests waiting for a decision.
  const seesLeave = can('leave')
  const [leavePending, setLeavePending] = useState<LeavePendingCount | undefined>()
  const refreshLeave = useCallback(async () => {
    if (!seesLeave) return setLeavePending(undefined)
    try {
      setLeavePending(await api.get<LeavePendingCount>('/api/leave/pending-count'))
    } catch {
      /* badges are best-effort */
    }
  }, [seesLeave])
  useEffect(() => {
    if (!user) return
    refreshLeave()
    const timer = setInterval(refreshLeave, 60_000)
    return () => clearInterval(timer)
  }, [user, refreshLeave])

  // The Machine Breakdowns badge: reports waiting for a decision.
  const seesBreakdowns = can('breakdowns')
  const [breakdownPending, setBreakdownPending] = useState<number | undefined>()
  const refreshBreakdowns = useCallback(async () => {
    if (!seesBreakdowns) return setBreakdownPending(undefined)
    try {
      setBreakdownPending((await api.get<{ pending: number }>('/api/breakdowns/pending-count')).pending)
    } catch {
      /* badges are best-effort */
    }
  }, [seesBreakdowns])
  useEffect(() => {
    if (!user) return
    refreshBreakdowns()
    const timer = setInterval(refreshBreakdowns, 60_000)
    return () => clearInterval(timer)
  }, [user, refreshBreakdowns])

  useEffect(() => {
    if (!user) return
    api
      .get<Settings>('/api/settings')
      .then((s) => {
        const plant = s.plant as { name?: string } | undefined
        if (plant?.name) setPlantName(plant.name)
      })
      .catch(() => undefined)
    refreshCounts()
    const timer = setInterval(refreshCounts, 60_000)
    return () => clearInterval(timer)
  }, [user, refreshCounts])

  // The page for the sidebar and header; a check's detail belongs to where it was opened from.
  const fromTab = (location.state as { from?: NavTab } | null)?.from
  const isDetail = /^\/quality-checks\/[^/]+/.test(location.pathname)
  const current: NavTab | null = isDetail ? (fromTab ?? 'checks') : tabFromPath(location.pathname)
  // The sidebar and the header name the module, while the browser tab names the view, so two open
  // tabs can still be told apart.
  const currentModule = isDetail ? undefined : moduleOf(current)
  const showModuleName = !!currentModule && (currentModule.keepName || currentModule.views.filter(canOpen).length > 1)
  const isMore = location.pathname === MORE_PATH
  const title = isMore ? 'More' : isDetail ? 'Check Details' : showModuleName ? currentModule.label : current ? NAV_LABEL[current] : 'Page not found'
  const browserTitle = (current && currentModule?.viewLabel[current]) || title

  // A phone shows one title, so it names the view; a module's first page there carries the module's name.
  const namedByModule = current === MODULES.today.views[0] || current === MODULES.todo.views[0]
  // Leave's Reports and Settings would read like the main ones.
  const leavePage = current === 'leave-reports' || current === 'leave-settings'
  const phoneTitle = namedByModule ? title : leavePage ? `Leave ${browserTitle}` : browserTitle

  // Every page starts at the top, and the browser tab names the page.
  // After moving to another page (not on the first load) focus goes to the page content, so keyboard
  // and screen-reader users start there instead of back at the menu.
  const firstPage = useRef(true)
  useEffect(() => {
    const main = document.querySelector<HTMLElement>('main')
    main?.scrollTo({ top: 0 })
    if (firstPage.current) {
      firstPage.current = false
      return
    }
    if (main && !main.contains(document.activeElement)) main.focus({ preventScroll: true })
  }, [location.pathname])
  useEffect(() => {
    document.title = `${browserTitle} · Quality Monitoring`
  }, [browserTitle])

  if (!user) return null

  const navigate = (next: NavTab) => {
    if (canOpen(next)) navigateTo(NAV_PATH[next])
  }
  const signOut = () => {
    signOutIntent.active = true
    return logout()
  }
  const viewCounts: ViewCounts = {
    checks: counts.missed,
    exceptions: counts.exceptions,
    breakdowns: breakdownPending,
    'leave-approval': (leavePending?.leave ?? 0) + (leavePending?.shiftChanges ?? 0)
  }
  const todoCount = (canOpen('breakdowns') ? (viewCounts.breakdowns ?? 0) : 0) + (canOpen('leave-approval') ? (viewCounts['leave-approval'] ?? 0) : 0)
  const tabsFor = (tab: NavTab, className?: string) => <ModuleTabs current={tab} counts={viewCounts} className={className} />
  /**
   * A page with its module's tabs above it. No wrapper element: the page's root stays a direct
   * child of .page-enter, so its sections animate in and its dialogs are never inside a transform.
   */
  const moduleView = (tab: NavTab, page: React.ReactNode) => (
    <Guard tab={tab}>
      <ModuleTabsSlot.Provider value={tabsFor(tab)}>{page}</ModuleTabsSlot.Provider>
    </Guard>
  )
  const viewCheck = (id: string) => navigateTo(checkPath(id), { state: { from: current ?? 'checks' } })

  return (
    <div className="app-shell flex h-screen supports-[height:100dvh]:h-dvh bg-canvas text-ink font-sans antialiased overflow-hidden">
      {/* First stop for keyboard users: jump past the menu and header. */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[80] focus:px-3 focus:py-2 focus:rounded focus:bg-surface focus:text-accent focus:font-semibold focus:shadow-lg focus:border focus:border-line-strong"
        onClick={(e) => {
          e.preventDefault()
          document.getElementById('main-content')?.focus()
        }}
      >
        Skip to main content
      </a>
      <Sidebar
        currentTab={current}
        missedCount={counts.missed}
        exceptionCount={counts.exceptions}
        leavePending={leavePending}
        breakdownPending={breakdownPending}
        plantName={plantName}
      />
      <div className="app-shell flex-1 flex flex-col min-w-0 overflow-hidden">
        <Topbar
          user={user}
          plantName={plantName}
          pageTitle={title}
          phoneTitle={phoneTitle}
          missedCount={counts.missed}
          exceptionCount={counts.exceptions}
          onOpenAlerts={() => {
            const target = (counts.missed > 0 ? ['checks', 'exceptions', 'dashboard'] : ['exceptions', 'checks', 'dashboard']) as NavTab[]
            const allowed = target.find(canOpen)
            if (allowed) navigate(allowed)
          }}
          onOpenAccount={() => navigate('account')}
          onLogout={signOut}
        />
        {/* overflow-x-hidden: a wide table scrolls inside its own container, never the whole page */}
        <main id="main-content" tabIndex={-1} className="app-shell relative flex-1 overflow-y-auto overflow-x-hidden p-3 sm:p-5 lg:p-6 outline-none">
          {/* Content width is capped on very wide screens so tables and cards stay readable. */}
          {/* Keyed by the address: each page's sections rise in when it opens (index.css .page-enter). */}
          <div key={location.pathname} className="page-enter mx-auto w-full max-w-[1680px]">
          <Routes>
            <Route index element={<FirstAllowed />} />
            {/* The Photos & Score page was removed; its links open the first page. */}
            <Route path="/photos" element={<FirstAllowed />} />
            {/* Quality Monitoring: its views show the tabs inside their page header. */}
            <Route path={NAV_PATH.score} element={moduleView('score', <ScoreDashboard onViewCheck={viewCheck} />)} />
            <Route
              path={NAV_PATH.todo}
              element={moduleView(
                'todo',
                <TodoPage
                  onCountsChange={() => {
                    refreshLeave()
                    refreshBreakdowns()
                  }}
                />
              )}
            />
            {/* The Overview is part of the Dashboard now; old links and bookmarks open it. */}
            <Route path={NAV_PATH.dashboard} element={<Navigate to={NAV_PATH.score} replace />} />
            <Route path={NAV_PATH.checks} element={<Guard tab="checks"><QualityChecksPage onViewCheck={viewCheck} tabs={tabsFor('checks')} /></Guard>} />
            <Route path={`${NAV_PATH.checks}/:checkId`} element={<CheckDetailRoute />} />
            <Route path={NAV_PATH.jobs} element={<Guard tab="jobs"><JobsPage onViewCheck={viewCheck} tabs={tabsFor('jobs')} /></Guard>} />
            <Route path={NAV_PATH.exceptions} element={<Guard tab="exceptions"><ExceptionsPage onViewCheck={viewCheck} tabs={tabsFor('exceptions')} /></Guard>} />
            <Route path={NAV_PATH.breakdowns} element={moduleView('breakdowns', <BreakdownsPage onCountsChange={refreshBreakdowns} />)} />
            <Route path={NAV_PATH.machines} element={moduleView('machines', <MachinesPage />)} />
            <Route path={NAV_PATH.reports} element={moduleView('reports', <ReportsPage />)} />
            {/* Performance: one date's scores and its week. */}
            <Route path={NAV_PATH.performance} element={moduleView('performance', <WeekPerformancePage />)} />
            {/* Network Log: when each worker's phone could reach the server. */}
            <Route path={NAV_PATH.streaks} element={moduleView('streaks', <StreakAwardsPage />)} />
            <Route path={NAV_PATH['roll-check']} element={moduleView('roll-check', <RollCheckPage />)} />
            <Route path={NAV_PATH.network} element={moduleView('network', <NetworkLogPage />)} />
            <Route path={NAV_PATH.workers} element={moduleView('workers', <WorkersPage />)} />
            {/* Departments was merged into Department Configuration. */}
            <Route path="/departments" element={<Navigate to={NAV_PATH['department-config']} replace />} />
            <Route path={NAV_PATH['department-config']} element={moduleView('department-config', <DepartmentConfigPage />)} />
            <Route path={NAV_PATH.shifts} element={moduleView('shifts', <ShiftsPage />)} />
            <Route path={NAV_PATH['leave-approval']} element={moduleView('leave-approval', <LeaveRequestsPage key="la" mode="approval" onCountsChange={refreshLeave} />)} />
            {/* Shift Change Approval was merged into Approvals. */}
            <Route path="/leave/shift-changes" element={<Navigate to={NAV_PATH['leave-approval']} replace />} />
            <Route path={NAV_PATH['leave-requests']} element={moduleView('leave-requests', <LeaveRequestsPage key="lr" mode="all" onCountsChange={refreshLeave} />)} />
            <Route path={NAV_PATH.calendar} element={moduleView('calendar', <PlantCalendarPage />)} />
            {/* The Leave Calendar was merged into the Plant Calendar, which shows who is on leave. */}
            <Route path="/leave/calendar" element={<Navigate to={NAV_PATH.calendar} replace />} />
            <Route path={NAV_PATH['leave-reports']} element={moduleView('leave-reports', <LeaveReportsPage />)} />
            <Route path={NAV_PATH['leave-settings']} element={moduleView('leave-settings', <LeaveSettingsPage />)} />
            <Route path={NAV_PATH.parameters} element={moduleView('parameters', <ParametersPage />)} />
            <Route path={NAV_PATH.activities} element={moduleView('activities', <ActivitiesPage />)} />
            {/* Schedules are set inside Check Types now. */}
            <Route path={NAV_PATH.schedules} element={<Navigate to={NAV_PATH.activities} replace />} />
            <Route path={NAV_PATH['exception-config']} element={moduleView('exception-config', <ExceptionConfigPage />)} />
            <Route path={NAV_PATH.access} element={moduleView('access', <RolesPermissionsPage />)} />
            <Route path={NAV_PATH['audit-logs']} element={moduleView('audit-logs', <AuditLogsPage />)} />
            <Route path={NAV_PATH.backup} element={moduleView('backup', <BackupRestorePage />)} />
            <Route path={NAV_PATH['api-keys']} element={moduleView('api-keys', <ApiKeysPage />)} />
            <Route path={NAV_PATH.account} element={<AccountPage />} />
            <Route path={MORE_PATH} element={<MorePage counts={viewCounts} onLogout={signOut} />} />
            <Route path="*" element={<NotFoundPage />} />
          </Routes>
          </div>
        </main>
        <PhoneMenuBar current={current} todoCount={todoCount} />
      </div>
      {/* Failed automated report emails: the Super Admin only (the server refuses everyone else). */}
      {user.role === 'SUPER_ADMIN' && <ReportEmailFailurePopup />}
    </div>
  )
}

/**
 * Shown instead of the sign-in page when a saved session exists but the server could not be
 * reached to check it. Try again re-checks; Sign out drops the session and opens sign-in.
 */
const ServerUnreachable: React.FC<{ message: string }> = ({ message }) => {
  const { refresh, logout } = useAuth()
  const [busy, setBusy] = useState(false)
  const retry = async () => {
    setBusy(true)
    await refresh()
    setBusy(false)
  }
  return (
    <div className="h-screen flex items-center justify-center bg-canvas px-4">
      <div className="w-full max-w-sm bg-surface border border-line rounded-lg p-6 text-center" role="alert">
        <AlertCircle className="w-5 h-5 text-failed mx-auto mb-2" />
        <div className="text-[14.5px] font-semibold text-ink">Cannot reach the server</div>
        <div className="text-[13px] text-ink-muted mt-1">{message}</div>
        <div className="mt-4 flex justify-center gap-2">
          <Button size="sm" variant="primary" onClick={retry} loading={busy}>
            Try again
          </Button>
          <Button size="sm" variant="outline" onClick={() => logout()} disabled={busy}>
            Sign out
          </Button>
        </div>
      </div>
    </div>
  )
}

/** Signed out: every page asks for sign-in first and comes back to it afterwards. */
const AppRoutes: React.FC = () => {
  const { user, loading, connectionError } = useAuth()
  const location = useLocation()
  const [params] = useSearchParams()
  // The redirect below has read the sign-out flag by the time this runs.
  useEffect(() => {
    if (!user) signOutIntent.active = false
  }, [user])

  if (loading) {
    return (
      <div className="h-screen flex items-center justify-center text-[13px] text-ink-muted gap-2">
        <Loader2 className="w-4 h-4 animate-spin" /> Loading…
      </div>
    )
  }

  // The saved session could not be checked (server down): keep it and offer to try again.
  if (!user && connectionError && hasSession()) return <ServerUnreachable message={connectionError} />

  return (
    <Routes>
      <Route path={LOGIN_PATH} element={user ? <Navigate to={safeNext(params.get('next'))} replace /> : <LoginPage />} />
      <Route
        path="*"
        element={
          user ? (
            <PhotosProvider>
              <Shell />
            </PhotosProvider>
          ) : (
            <Navigate
              to={
                location.pathname === '/' || signOutIntent.active
                  ? LOGIN_PATH
                  : `${LOGIN_PATH}?next=${encodeURIComponent(location.pathname + location.search)}`
              }
              replace
            />
          )
        }
      />
    </Routes>
  )
}

export const App: React.FC = () => (
  <BrowserRouter>
    <ToastProvider>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </ToastProvider>
  </BrowserRouter>
)

export default App
