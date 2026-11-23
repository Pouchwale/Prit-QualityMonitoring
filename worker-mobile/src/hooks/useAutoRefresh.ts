import { useEffect, useRef } from 'react'
import { AppState } from 'react-native'

/** Runs `refresh` every `intervalMs` while the app is open, and whenever it comes back to the foreground. */
export function useAutoRefresh(refresh: () => void, intervalMs = 60_000) {
  const latest = useRef(refresh)
  latest.current = refresh

  useEffect(() => {
    const timer = setInterval(() => {
      if (AppState.currentState === 'active') latest.current()
    }, intervalMs)
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') latest.current()
    })
    return () => {
      clearInterval(timer)
      sub.remove()
    }
  }, [intervalMs])
}

/** A moment after the check's time, so the server's clock has reached it too. */
const AFTER_OPENING_MS = 1_000

/**
 * Runs `refresh` right after the earliest of these times, so a locked check opens on the screen at
 * its time. If the phone's clock is off, the regular refresh above still opens it.
 */
export function useRefreshAt(times: string[], refresh: () => void) {
  const latest = useRef(refresh)
  latest.current = refresh
  const now = Date.now()
  const upcoming = times.map((t) => new Date(t).getTime()).filter((t) => t > now)
  const next = upcoming.length ? Math.min(...upcoming) : null

  useEffect(() => {
    if (next === null) return
    const timer = setTimeout(() => {
      if (AppState.currentState === 'active') latest.current()
    }, next - Date.now() + AFTER_OPENING_MS)
    return () => clearTimeout(timer)
  }, [next])
}
