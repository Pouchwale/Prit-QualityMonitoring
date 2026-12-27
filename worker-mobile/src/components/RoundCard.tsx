import React from 'react'
import { Pressable, View } from 'react-native'
import { Text } from './ui/Text'
import { formatTime } from '../utils/format'
import { minutesLeft, type PartState, type Round } from '../utils/rounds'

const BOX: Record<PartState, string> = {
  DONE: 'bg-pw-blue',
  EXCEPTION: 'bg-pw-yellow',
  MISSED: 'bg-pw-orange',
  EXCUSED: 'bg-line',
  OPEN: 'bg-surface'
}

/** A small stamped label: "18 min left", "Task done". */
export const Pill: React.FC<{ label: string; tone: string }> = ({ label, tone }) => (
  <View className={`rounded-full border border-ink px-2.5 py-1 ${tone}`}>
    <Text className="text-[12px] font-bold text-ink">{label}</Text>
  </View>
)

/** What the round says about its machines: "3 of 7 machines done", "6 of 7 done | zhoutai missed". */
export function roundLine(round: Round) {
  if (round.state === 'UPCOMING') return `Opens at ${formatTime(round.startsAt)}`
  const total = round.machines.length
  const missed = round.machines.filter((m) => m.state === 'MISSED').map((m) => m.name)
  const exceptions = round.machines.filter((m) => m.state === 'EXCEPTION').length
  if (missed.length) return `${round.done} of ${total} done | ${missed.join(', ')} missed`
  if (round.state === 'DUE') return `${round.done} of ${total} machines done`
  return `${round.done} of ${total} done${exceptions ? ` | ${exceptions} ${exceptions === 1 ? 'exception' : 'exceptions'}` : ''}`
}

/** One round as one task: its time, one small box per machine and what is left. Opens the machines. */
export const RoundCard: React.FC<{ round: Round; onPress: () => void }> = ({ round, onPress }) => {
  const upcoming = round.state === 'UPCOMING'
  const pill =
    round.state === 'DUE'
      ? { label: `${minutesLeft(round)} min left`, tone: 'bg-pw-yellow' }
      : round.state === 'MISSED'
        ? { label: 'Task missed', tone: 'bg-pw-orange-tint' }
        : upcoming
          ? { label: 'Next', tone: 'bg-surface' }
          : { label: 'Task done', tone: 'bg-pw-blue-tint' }
  const tone = round.state === 'DUE' ? 'stamp-card bg-pw-yellow-tint' : round.state === 'MISSED' ? 'border border-ink bg-pw-orange-tint' : 'border border-ink bg-surface'
  const line = roundLine(round)
  return (
    <Pressable
      onPress={onPress}
      disabled={upcoming}
      accessibilityRole="button"
      accessibilityLabel={`${round.name} round ${formatTime(round.startsAt)}, ${pill.label}, ${line}`}
      className={`rounded-2xl p-4 active:opacity-80 ${tone}`}
    >
      <View className="flex-row items-center justify-between gap-2">
        <Text className="flex-1 text-[17px] font-bold text-ink" numberOfLines={1}>
          {round.name} {formatTime(round.startsAt)}
        </Text>
        <Pill {...pill} />
      </View>
      {upcoming ? null : (
        <View className="mt-3 flex-row gap-1.5">
          {round.machines.map((m) => (
            <View key={m.name} className={`h-3.5 flex-1 rounded border border-ink ${BOX[m.state]}`} />
          ))}
        </View>
      )}
      <Text className="mt-2.5 text-[14px] text-ink-muted">{line}</Text>
    </Pressable>
  )
}
