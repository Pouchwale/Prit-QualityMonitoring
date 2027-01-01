import React, { useEffect, useState } from 'react'
import { View } from 'react-native'
import { Text } from './ui/Text'
import { Button } from './ui/Button'
import { Icon } from './ui/Icon'
import { finishMaintenance } from '../services/api'
import { resyncLocalAlerts } from '../services/notifications'
import { showDialog, showError } from '../utils/dialog'
import { formatTime } from '../utils/datetime'
import type { Breakdown } from '../types'

/** The worker's maintenance that runs now: waiting for the manager, or approved and not over. */
export const maintenanceNow = (items: Breakdown[]): Breakdown | null =>
  items.find((b) => b.kind === 'MAINTENANCE' && (b.status === 'PENDING' || b.status === 'APPROVED') && new Date(b.endsAt).getTime() > Date.now()) ?? null

/** "1h 13m", "13m". The last minute still shows 1m. */
const timeLeft = (endsAt: string) => {
  const minutes = Math.max(1, Math.ceil((new Date(endsAt).getTime() - Date.now()) / 60_000))
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`
}

/** The machine in maintenance: how long is left, and the button that ends it early. */
export const MaintenanceCard: React.FC<{ maintenance: Breakdown; onChanged: () => Promise<void> | void }> = ({ maintenance: m, onChanged }) => {
  const approved = m.status === 'APPROVED'
  const [busy, setBusy] = useState(false)
  const [, tick] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 15_000)
    return () => clearInterval(timer)
  }, [])

  const finish = () =>
    showDialog('Is the machine running again?', approved ? 'Your tasks start again now.' : 'Alerts start again now. Your manager still decides about the time it stood.', [
      { text: 'Not yet', style: 'cancel' },
      {
        text: 'Yes, it runs',
        onPress: async () => {
          setBusy(true)
          try {
            await finishMaintenance(m.id)
            resyncLocalAlerts()
          } catch (err) {
            showError(err, { title: 'Not changed' })
          } finally {
            await onChanged()
            setBusy(false)
          }
        }
      }
    ])

  return (
    <View className="gap-4">
      <View className="rounded-2xl bg-pw-yellow-tint stamp-card px-4 py-4" accessibilityRole="summary">
        <View className="flex-row items-center gap-2.5">
          <Icon name="construct-outline" size={22} color="ink" />
          <Text className="flex-1 text-[18px] font-bold leading-[23px] text-ink">{m.machineName} in maintenance</Text>
        </View>
        <Text className="mt-3 font-display text-[52px] leading-[58px] text-ink">{approved ? timeLeft(m.endsAt) : 'Waiting'}</Text>
        <Text className="text-[16px] font-semibold text-ink">{approved ? `left, until ${formatTime(m.endsAt)}` : 'for your manager to set the time'}</Text>
        <Text className="mt-1.5 text-[14px] leading-[19px] text-ink-muted">
          {approved
            ? `Approved by ${m.decidedByName ?? 'your manager'}${m.decisionComment ? `: ${m.decisionComment}` : ''}`
            : `Sent ${formatTime(m.startedAt)} · alerts are off`}
        </Text>
      </View>
      <Button label="Machine is running again" icon="play-outline" variant="secondary" onPress={finish} loading={busy} />
      {approved ? (
        <View className="rounded-2xl bg-surface stamp-card px-4 py-3.5">
          <Text className="text-[17px] font-semibold text-ink">No tasks now</Text>
          <Text className="mt-0.5 text-[14px] leading-[20px] text-ink-muted">Tasks in this time are not counted as Missed and do not change your score.</Text>
        </View>
      ) : null}
    </View>
  )
}
