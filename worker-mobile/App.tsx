import './global.css'
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { StatusBar } from 'expo-status-bar'
import { AppState, Platform, View } from 'react-native'
import { useFonts } from 'expo-font'
import { Mada_900Black } from '@expo-google-fonts/mada/900Black'
import { Mulish_500Medium } from '@expo-google-fonts/mulish/500Medium'
import { Mulish_600SemiBold } from '@expo-google-fonts/mulish/600SemiBold'
import { Mulish_700Bold } from '@expo-google-fonts/mulish/700Bold'
import { Mulish_800ExtraBold } from '@expo-google-fonts/mulish/800ExtraBold'
import { Text } from './src/components/ui/Text'
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context'
import { Profile } from './src/types'
import { startNetworkLog, stopNetworkLog } from './src/services/networkLog'
import { ApiError, SHIFT_ENDED, canChangeServer, getMe, logout, onSessionExpired, restoreSession } from './src/services/api'
import { endShiftLocally, registerServiceWorker, stopAlertsLocally } from './src/services/notifications'
import { formatTime } from './src/utils/datetime'
import { Icon } from './src/components/ui/Icon'
import { clearDownloads } from './src/services/files'
import { draftStorage } from './src/services/storage'
// Defines the background voice alert task; it must be loaded before anything else runs.
import './src/services/voiceTask'
import { Loading, ErrorState } from './src/components/ui/LoadState'
import { Button } from './src/components/ui/Button'
import { ServerSettingsSheet } from './src/components/ServerSettingsSheet'
import { DialogHost } from './src/components/ui/AppDialog'
import { UpdatePrompt } from './src/components/UpdatePrompt'
import { AirplaneGate, AirplaneScreen } from './src/components/AirplaneScreen'
import { useAirplaneRule } from './src/hooks/useAirplaneRule'
import { LoginScreen } from './src/screens/LoginScreen'
import { WorkerApp } from './src/worker/WorkerApp'
import { StaffApp } from './src/staff/StaffApp'

const isWeb = Platform.OS === 'web'

/**
 * One app for every role. The account's role comes from the backend after sign-in:
 * Workers get the quality check app; Managers, Admins and the Super Admin get the monitoring and
 * administration app, limited to the modules their account may use (enforced by the backend).
 * The same code runs as the Android app and, exported for the web, as the web app at /app.
 */
export default function App() {
  // The PouchWale fonts ship inside the app. If one cannot load, the app carries on with the system font.
  const [fontsLoaded, fontError] = useFonts({ Mada_900Black, Mulish_500Medium, Mulish_600SemiBold, Mulish_700Bold, Mulish_800ExtraBold })
  const [booting, setBooting] = useState(true)
  const [bootError, setBootError] = useState<string | null>(null)
  const [profile, setProfile] = useState<Profile | null>(null)
  const [serverOpen, setServerOpen] = useState(false)
  /** Shown on the sign-in page after the server ended the sign-in at the end of the shift. */
  const [signInNotice, setSignInNotice] = useState<string | null>(null)
  /** The shift has ended but the server could not be reached yet to confirm it (offline). */
  const [awaitingShiftEnd, setAwaitingShiftEnd] = useState(false)
  /** Workers use the app only in airplane mode (when the Super Admin turned that rule on). */
  const airplane = useAirplaneRule()
  /** A Manager or Admin asked for the sign-in page; the rule is for workers only. */
  const [staffSignIn, setStaffSignIn] = useState(false)
  const profileRef = useRef<Profile | null>(null)
  profileRef.current = profile

  /** `quiet`: an automatic retry; the error stays on screen until the server answers. */
  const boot = useCallback(async (quiet = false) => {
    if (!quiet) {
      setBooting(true)
      setBootError(null)
    }
    try {
      setProfile(await restoreSession())
      setBootError(null)
    } catch (err) {
      setBootError(err instanceof Error ? err.message : 'Please try again.')
    } finally {
      setBooting(false)
    }
  }, [])
  const retrying = useRef(false)
  const retryQuietly = useCallback(async () => {
    if (retrying.current) return
    retrying.current = true
    try {
      await boot(true)
    } finally {
      retrying.current = false
    }
  }, [boot])

  // The server could not be reached at start (restarting, or the PC was off): try again by itself
  // every 10 seconds and whenever the app comes back to the front, so the app opens as soon as the
  // server is back without the worker having to tap Try again.
  useEffect(() => {
    if (!bootError) return
    const timer = setInterval(() => {
      if (AppState.currentState === 'active') retryQuietly()
    }, 10_000)
    const sub = AppState.addEventListener('change', (state) => state === 'active' && retryQuietly())
    return () => {
      clearInterval(timer)
      sub.remove()
    }
  }, [bootError, retryQuietly])

  useEffect(() => {
    boot()
    // Web app: the service worker makes it installable and receives notifications.
    registerServiceWorker()
    // The server no longer accepts this sign-in: this device stops that user's alerts and voice,
    // removes their downloaded reports and shows the sign-in page. Unsent check drafts are kept for
    // signing in again.
    onSessionExpired((reason) => {
      if (reason === SHIFT_ENDED) {
        // The shift is over: no more check alerts, but the phone keeps the voice service for the
        // next shift's login reminder (the server only sends that to a signed-out phone).
        endShiftLocally()
        const endsAt = profileRef.current?.sessionEndsAt
        setSignInNotice(
          `Your shift ended${endsAt ? ` at ${formatTime(endsAt)}` : ''}. Sign in again at the start of your next shift. Readings you had not sent yet are saved on this phone.`
        )
      } else {
        stopAlertsLocally()
      }
      clearDownloads()
      setProfile(null)
    })
  }, [boot])

  // Workers with a shift: at the end of the shift the app asks the server, which ends the sign-in
  // (api.ts then shows the sign-in page). Only the server's answer signs the worker out: without a
  // connection the app keeps working, says so, and asks again every 30 seconds.
  const sessionEndsAt = profile?.sessionEndsAt ?? null
  const profileId = profile?.id ?? null
  const isWorker = profile?.role === 'WORKER'

  // A worker's app features (Leave, history...) follow the Super Admin's switches while the app is
  // open: read them again every 2 minutes and whenever the app comes back to the front. The server
  // already refuses a switched-off feature; this takes its tab and buttons away too.
  useEffect(() => {
    if (!profileId || !isWorker) return
    let cancelled = false
    const sync = async () => {
      try {
        const me = await getMe()
        if (cancelled || me.id !== profileId) return
        setProfile((p) =>
          p && p.id === me.id && JSON.stringify(p.actions) !== JSON.stringify(me.actions)
            ? { ...p, actions: me.actions, permissions: me.permissions }
            : p
        )
      } catch {
        // Offline or the shift has ended: the session checks below deal with it.
      }
    }
    const timer = setInterval(() => {
      if (AppState.currentState === 'active') sync()
    }, 120_000)
    const sub = AppState.addEventListener('change', (state) => state === 'active' && sync())
    return () => {
      cancelled = true
      clearInterval(timer)
      sub.remove()
    }
  }, [profileId, isWorker])
  useEffect(() => {
    setAwaitingShiftEnd(false)
    const endsAt = sessionEndsAt ? new Date(sessionEndsAt).getTime() : NaN
    if (!profileId || !Number.isFinite(endsAt)) return
    let cancelled = false
    let busy = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const schedule = (ms: number) => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(check, Math.min(Math.max(ms, 1000), 2_147_000_000))
    }
    const check = async () => {
      if (cancelled || busy) return
      if (Date.now() < endsAt) return schedule(endsAt - Date.now())
      busy = true
      try {
        const me = await getMe()
        if (cancelled) return
        if ((me.sessionEndsAt ?? null) !== sessionEndsAt) {
          // The server has another end (the phone's clock differs, or the shift changed): follow it.
          setProfile((p) => (p && p.id === me.id ? { ...p, sessionEndsAt: me.sessionEndsAt ?? null } : p))
          return
        }
      } catch (err) {
        // Refused (401): api.ts has already ended the session.
        if (cancelled || (err instanceof ApiError && err.status === 401)) return
      } finally {
        busy = false
      }
      setAwaitingShiftEnd(true)
      schedule(30_000)
    }
    schedule(endsAt - Date.now())
    // Timers do not run while the phone sleeps: check again when the app comes back.
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active' && Date.now() >= endsAt) check()
    })
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
      sub.remove()
    }
  }, [profileId, sessionEndsAt])

  // Network log (src/services/networkLog.ts): while a worker is signed in, the phone records when it
  // can and cannot reach the server, for the admin panel's Network Log.
  useEffect(() => {
    if (!profileId || !isWorker) return
    startNetworkLog()
    return () => {
      void stopNetworkLog()
    }
  }, [profileId, isWorker])

  const signOut = async () => {
    // What the phone recorded is sent before the sign-in ends.
    await stopNetworkLog()
    await logout()
    // Nothing of this user is left for the next person on the device: downloaded reports and
    // unsent check drafts. (A session that only expired keeps the drafts for signing in again.)
    clearDownloads()
    await draftStorage.clear()
    setProfile(null)
  }

  if (!fontsLoaded && !fontError) return <View className="flex-1 bg-pw-yellow" />

  let screen: React.ReactNode
  if (booting) {
    screen = <Loading />
  } else if (bootError) {
    screen = (
      <View className="flex-1 justify-center px-5">
        <ErrorState message={bootError} onRetry={() => boot()} />
        {/* The server may have a new address: change it here, then the app starts again. */}
        {canChangeServer ? (
          <>
            <Button label="Server settings" icon="server-outline" variant="plain" onPress={() => setServerOpen(true)} className="mt-3" />
            <ServerSettingsSheet
              visible={serverOpen}
              problem={bootError}
              onClose={() => setServerOpen(false)}
              onSaved={() => {
                // Another server's address also removed the saved sign-in (api.ts setServerUrl),
                // so the app starts again from the sign-in page there.
                setServerOpen(false)
                setProfile(null)
                boot()
              }}
            />
          </>
        ) : null}
      </View>
    )
  } else if (!profile && airplane.blocked && !staffSignIn) {
    screen = <AirplaneScreen onStaffSignIn={() => setStaffSignIn(true)} />
  } else if (!profile) {
    screen = (
      <LoginScreen
        notice={signInNotice}
        onSignedIn={(p) => {
          setSignInNotice(null)
          setStaffSignIn(false)
          setProfile(p)
        }}
        onAirplaneModeOff={() => {
          setStaffSignIn(false)
          airplane.require()
        }}
      />
    )
  } else if (profile.role === 'WORKER') {
    screen = <WorkerApp key={profile.id} profile={profile} onLogout={signOut} />
  } else {
    screen = <StaffApp key={profile.id} profile={profile} onProfileChange={setProfile} onLogout={signOut} />
  }

  return (
    <SafeAreaProvider>
      <StatusBar style="dark" />
      {/* On a PC browser the app keeps a phone-like column instead of stretching across the screen. */}
      <View className={`flex-1 ${isWeb ? 'bg-subtle' : 'bg-canvas'}`}>
        <View className={isWeb ? 'w-full max-w-[640px] flex-1 self-center border-x border-line bg-canvas' : 'flex-1 bg-canvas'}>
          {screen}
          {profile && awaitingShiftEnd ? <ShiftEndBanner /> : null}
        </View>
      </View>
      {/* Messages, questions and error popups from any screen. */}
      <DialogHost />
      {/* A signed-in worker turned airplane mode off. Their screen stays open underneath, so nothing being sent is lost. */}
      <AirplaneGate visible={isWorker && airplane.blocked} />
      {/* A new app update: one UPDATE button, over everything (phones only). */}
      <UpdatePrompt />
    </SafeAreaProvider>
  )
}

/**
 * The shift has ended but the server could not be reached to end the sign-in. The worker is not
 * signed out by the phone alone; their unsent readings stay saved either way.
 */
function ShiftEndBanner() {
  const insets = useSafeAreaInsets()
  return (
    <View pointerEvents="none" className="absolute left-3 right-3" style={{ top: insets.top + 8 }}>
      <View className="flex-row items-start rounded-xl bg-ink px-3.5 py-3" accessibilityRole="alert" accessibilityLiveRegion="polite">
        <Icon name="time-outline" size={18} color="#FFFFFF" />
        <Text className="ml-2 flex-1 text-[14px] leading-[19px] text-white">
          Your shift has ended. Signing you out when the server can be reached. Unsent readings are kept.
        </Text>
      </View>
    </View>
  )
}
