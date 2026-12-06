import { useEffect } from 'react'
import { AppState } from 'react-native'
import { openDialog } from '../components/ui/AppDialog'
import { getMissedNotices, markMissedNoticeSeen } from '../services/api'
import { onMissedNotice } from '../services/notifications'
import { formatDateTime } from '../utils/datetime'

/** How often the open app asks for new ones (a notification or coming back to the app asks at once). */
const CHECK_EVERY_MS = 60_000

/**
 * The popup for a task the Super Admin marked as missed (e.g. a wrong photo), with the reason. Shown
 * until the worker closes it, also when the notification did not arrive or they were signed out.
 * `onNew` reloads the lists behind it.
 */
export function useMissedNotices(onNew: () => void) {
  useEffect(() => {
    let stopped = false
    let loading = false
    /** Markings already shown while the app is open, so one is never opened twice. */
    const shown = new Set<string>()

    const load = async () => {
      if (stopped || loading || AppState.currentState !== 'active') return
      loading = true
      try {
        const fresh = (await getMissedNotices()).filter((n) => !shown.has(`${n.id}|${n.markedAt}`))
        if (stopped || !fresh.length) return
        for (const n of fresh) {
          shown.add(`${n.id}|${n.markedAt}`)
          openDialog({
            tone: 'error',
            title: 'Task marked as missed',
            message: 'The Super Admin marked this task as missed. It now counts as missed in your score.',
            items: [
              { label: [n.activityName, n.machineName].filter(Boolean).join(' · '), detail: formatDateTime(n.scheduledAt), icon: 'document-text-outline' },
              { label: 'Reason', detail: n.reason, icon: 'information-circle' }
            ],
            // Cancel style: Back or a tap outside closes it the same way, so it is marked as seen.
            // If that cannot be saved (no connection), it shows again the next time the app opens.
            actions: [{ text: 'OK', style: 'cancel', onPress: () => void markMissedNoticeSeen(n.id, n.markedAt).catch(() => undefined) }]
          })
        }
        onNew()
      } catch {
        // Offline, or an older server without this: asked again on the next turn.
      } finally {
        loading = false
      }
    }

    void load()
    const timer = setInterval(load, CHECK_EVERY_MS)
    const sub = AppState.addEventListener('change', (state) => state === 'active' && void load())
    const offNotice = onMissedNotice(() => void load())
    return () => {
      stopped = true
      clearInterval(timer)
      sub.remove()
      offNotice()
    }
    // onNew only calls a state setter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
}
