import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { AppState, Platform, View } from 'react-native'
import { AssignedMachine, Profile } from '../types'
import { getPushToken, onBreakdownNotificationTap, onLeaveNotificationTap, onNotificationTap, registerForPush, requestNotificationPermission, unregisterForPush } from '../services/notifications'
import { getTodayChecks, reportPresence } from '../services/api'
import { TabBar } from '../components/ui/TabBar'
import type { IconName } from '../components/ui/Icon'
import { HomeScreen } from '../screens/HomeScreen'
import { MachineScreen } from '../screens/MachineScreen'
import { RoundScreen } from '../screens/RoundScreen'
import { HistoryScreen } from '../screens/HistoryScreen'
import { ProfileScreen } from '../screens/ProfileScreen'
import { ScoreScreen } from '../screens/ScoreScreen'
import { LeaveScreen } from '../screens/LeaveScreen'
import { CheckScreen } from '../screens/CheckScreen'
import { HistoryDetailScreen } from '../screens/HistoryDetailScreen'
import { JobScreen } from '../screens/JobScreen'
import { BreakdownScreen } from '../screens/BreakdownScreen'
import { dismissKeyboard } from '../utils/keyboard'
import { WorkerFeaturesContext, featuresOf } from './features'
import { useMissedNotices } from './useMissedNotices'
import { NewAwardPopup } from '../components/NewAwardPopup'

/** How often the open app tells the server it is on company Wi-Fi (Company Wi-Fi rule). */
const PRESENCE_EVERY_MS = 2 * 60_000

type Tab = 'today' | 'history' | 'score' | 'leave' | 'profile'

type TabItem = { key: Tab; label: string; icon: IconName; featured?: boolean }

const TABS: TabItem[] = [
  { key: 'today', label: 'Today', icon: 'today-outline' },
  { key: 'history', label: 'History', icon: 'time-outline' },
  { key: 'leave', label: 'Leave', icon: 'calendar-outline' },
  { key: 'profile', label: 'Profile', icon: 'person-circle-outline' }
]

/** The big round button, placed in the middle of whichever tabs this worker has. */
const SCORE_TAB: TabItem = { key: 'score', label: 'Score', icon: 'trophy-outline', featured: true }

const isWeb = Platform.OS === 'web'

/**
 * The worker part of the mobile app: machines, checks with photo/video, exceptions, history and
 * alerts. The same code runs on Android and as the web app (served by the backend at /app).
 */
export const WorkerApp: React.FC<{ profile: Profile; onLogout: () => Promise<void> }> = ({ profile, onLogout }) => {
  // The app features the Super Admin allows for workers (worker/features.tsx).
  const features = useMemo(() => featuresOf(profile), [profile])
  const tabs = useMemo(() => {
    const side = TABS.filter((t) => (t.key !== 'history' || features.history) && (t.key !== 'leave' || features.leave))
    if (!features.performance) return side
    const middle = Math.ceil(side.length / 2)
    return [...side.slice(0, middle), SCORE_TAB, ...side.slice(middle)]
  }, [features])
  const [tab, setTab] = useState<Tab>('today')
  const [machine, setMachine] = useState<AssignedMachine | null>(null)
  const [openCheck, setOpenCheck] = useState<{ id: string; startWith?: 'exception' } | null>(null)
  /** The Pouch or Lamination round on screen; a check opened from it comes back to it. */
  const [openRound, setOpenRound] = useState<string | null>(null)
  const [openRecordId, setOpenRecordId] = useState<string | null>(null)
  const [openJobId, setOpenJobId] = useState<string | null>(null)
  /** Breakdown opens from the Today screen. */
  const [breakdownOpen, setBreakdownOpen] = useState(false)
  const [refreshKey, setRefreshKey] = useState(0)
  const [leaveForm, setLeaveForm] = useState(false)

  // A task the Super Admin marked as missed: a popup with the reason.
  useMissedNotices(() => setRefreshKey((k) => k + 1))

  // The Super Admin switched Leave off while it was open: leave the tab (and any half-filled form).
  useEffect(() => {
    if (!features.leave && tab === 'leave') {
      setLeaveForm(false)
      setTab('today')
    }
  }, [features.leave, tab])

  // The Super Admin switched scores off while the Score tab was open.
  useEffect(() => {
    if (!features.performance && tab === 'score') setTab('today')
  }, [features.performance, tab])

  // Opening another screen closes the keyboard: it must never be left over the new one.
  useEffect(() => {
    dismissKeyboard()
  }, [tab, machine?.id, openCheck?.id, openRecordId, openJobId, breakdownOpen])

  // Register this device for alerts. Phones ask for permission here; browsers only allow asking
  // after a tap, so the web app asks from Profile → "Turn on alerts".
  useEffect(() => {
    if (isWeb) {
      registerForPush()
      return
    }
    // registerForPush also reports a refusal to the backend, so call it either way.
    requestNotificationPermission().then(() => registerForPush())
  }, [])

  // Try again whenever the app comes back to the front: the worker may have allowed
  // notifications in Settings meanwhile, or the server was unreachable last time.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') registerForPush()
    })
    return () => sub.remove()
  }, [])

  // Company Wi-Fi rule: while the app is open, tell the plant server every 2 minutes (and on coming
  // back to the front) that this device can reach it. The server is only reachable on company Wi-Fi,
  // so a report that gets through is the proof; one that fails changes nothing here.
  useEffect(() => {
    const report = () => {
      if (AppState.currentState === 'active') reportPresence(getPushToken()).catch(() => undefined)
    }
    report()
    const timer = setInterval(report, PRESENCE_EVERY_MS)
    const sub = AppState.addEventListener('change', (state) => state === 'active' && report())
    return () => {
      clearInterval(timer)
      sub.remove()
    }
  }, [])

  // Tapping "Quality check due" opens that check; a round's alert opens the round with its machines.
  useEffect(() => {
    return onNotificationTap(async (checkId) => {
      const checks = await getTodayChecks().catch(() => [])
      const round = checks.find((c) => c.id === checkId)?.round?.key ?? null
      setBreakdownOpen(false)
      setOpenRecordId(null)
      setOpenJobId(null)
      setTab('today')
      setOpenRound(round)
      setOpenCheck(round ? null : { id: checkId })
    })
  }, [])

  // Tapping "Leave approved / rejected" opens the Leave tab.
  useEffect(() => {
    if (!features.leave) return
    return onLeaveNotificationTap(() => {
      setOpenCheck(null)
      setOpenRecordId(null)
      setOpenJobId(null)
      setMachine(null)
      setBreakdownOpen(false)
      setTab('leave')
      setRefreshKey((k) => k + 1)
    })
  }, [features.leave])

  // Tapping "Breakdown approved / rejected" opens Breakdown with the worker's reports.
  useEffect(() => {
    return onBreakdownNotificationTap('BREAKDOWN_DECISION', () => {
      setOpenCheck(null)
      setOpenRecordId(null)
      setOpenJobId(null)
      setMachine(null)
      setTab('today')
      setBreakdownOpen(true)
      setRefreshKey((k) => k + 1)
    })
  }, [])

  const handleLogout = async () => {
    // The phone still gets this worker's shift-start login reminder (only that, until they sign in).
    await unregisterForPush({ keepShiftReminders: true })
    await onLogout()
  }

  const closeCheck = (submitted: boolean) => {
    setOpenCheck(null)
    if (submitted) setRefreshKey((k) => k + 1)
  }

  const closeRound = useCallback(() => {
    setOpenRound(null)
    setRefreshKey((k) => k + 1)
  }, [])

  let screen: React.ReactNode
  if (openCheck) {
    screen = (
      <CheckScreen
        key={openCheck.id}
        checkId={openCheck.id}
        startWith={openCheck.startWith}
        onClose={closeCheck}
        onOpenCheck={(id) => {
          setRefreshKey((k) => k + 1)
          setOpenCheck({ id })
        }}
      />
    )
  } else if (openRecordId) {
    screen = <HistoryDetailScreen checkId={openRecordId} onClose={() => setOpenRecordId(null)} />
  } else if (openJobId) {
    screen = <JobScreen key={`${openJobId}-${refreshKey}`} jobId={openJobId} onBack={() => setOpenJobId(null)} onOpenCheck={(id) => setOpenCheck({ id })} />
  } else if (openRound && tab === 'today' && !breakdownOpen) {
    screen = <RoundScreen roundKey={openRound} refreshKey={refreshKey} onBack={closeRound} onOpenCheck={(id) => setOpenCheck({ id })} />
  } else if (breakdownOpen) {
    screen = <BreakdownScreen refreshKey={refreshKey} onBack={() => setBreakdownOpen(false)} />
  } else if (tab === 'today' && machine) {
    screen = (
      <MachineScreen
        machine={machine}
        meId={profile.id}
        refreshKey={refreshKey}
        onBack={() => setMachine(null)}
        onStart={(id, startWith) => setOpenCheck({ id, startWith })}
        onOpenJob={setOpenJobId}
      />
    )
  } else {
    screen = (
      <>
        <View className="flex-1">
          {tab === 'today' && (
            <HomeScreen
              profile={profile}
              refreshKey={refreshKey}
              onOpenMachine={setMachine}
              onStartCheck={(id, startWith) => setOpenCheck({ id, startWith })}
              onReportBreakdown={() => setBreakdownOpen(true)}
              onOpenRound={setOpenRound}
              onOpenScore={() => setTab('score')}
            />
          )}
          {tab === 'history' && features.history && <HistoryScreen refreshKey={refreshKey} onOpenRecord={setOpenRecordId} />}
          {tab === 'score' && features.performance && <ScoreScreen />}
          {tab === 'leave' && features.leave && <LeaveScreen refreshKey={refreshKey} onFormChange={setLeaveForm} />}
          {tab === 'profile' && <ProfileScreen profile={profile} onLogout={handleLogout} />}
        </View>
        {tab === 'leave' && leaveForm ? null : (
        <TabBar
          tabs={tabs}
          active={tab}
          onChange={(next) => {
            setTab(next)
            if (next !== 'today') setMachine(null)
          }}
        />
        )}
      </>
    )
  }

  return (
    <WorkerFeaturesContext.Provider value={features}>
      <View className="flex-1 bg-canvas">{screen}</View>
      {/* "Navu award malyu": only for workers who may see their scores. */}
      <NewAwardPopup userId={profile.id} enabled={features.performance} />
    </WorkerFeaturesContext.Provider>
  )
}
