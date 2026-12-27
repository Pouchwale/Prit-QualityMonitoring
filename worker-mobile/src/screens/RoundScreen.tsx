import React, { useCallback, useEffect, useRef, useState } from 'react'
import { BackHandler, Pressable, RefreshControl, ScrollView, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { getTodayChecks } from '../services/api'
import type { CheckSummary } from '../types'
import { useAutoRefresh } from '../hooks/useAutoRefresh'
import { formatTime } from '../utils/format'
import { friendlyMessage } from '../utils/friendlyError'
import { hasCheckTypes, minutesLeft, partState, roundsOf, shortCheckName, type PartState } from '../utils/rounds'
import { Pill } from '../components/RoundCard'
import { Button } from '../components/ui/Button'
import { EmptyState, ErrorState, Loading } from '../components/ui/LoadState'
import { NavBar } from '../components/ui/NavBar'
import { Text } from '../components/ui/Text'

const STATE: Record<PartState, { label: string; tone: string }> = {
  DONE: { label: 'Done', tone: 'bg-pw-blue-tint' },
  EXCEPTION: { label: 'Exception', tone: 'bg-pw-yellow' },
  MISSED: { label: 'Missed', tone: 'bg-pw-orange-tint' },
  EXCUSED: { label: 'Excused', tone: 'bg-subtle' },
  OPEN: { label: 'To do', tone: 'bg-surface' }
}

interface Props {
  roundKey: string
  refreshKey: number
  onBack: () => void
  onOpenCheck: (checkId: string) => void
}

/**
 * One round: its machines in a list, the next one highlighted, and one button that opens it. After a
 * check the worker comes back here with the following machine next.
 */
export const RoundScreen: React.FC<Props> = ({ roundKey, refreshKey, onBack, onOpenCheck }) => {
  const insets = useSafeAreaInsets()
  const [checks, setChecks] = useState<CheckSummary[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  // An answer that arrives after a newer load started is dropped.
  const requestId = useRef(0)

  const load = useCallback(async () => {
    const id = ++requestId.current
    try {
      const today = await getTodayChecks()
      if (id !== requestId.current) return
      setChecks(today)
      setError(null)
    } catch (err) {
      if (id === requestId.current) setError(friendlyMessage(err))
    }
  }, [])
  useEffect(() => {
    load()
  }, [load, refreshKey])
  useAutoRefresh(load, 30_000)

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      onBack()
      return true
    })
    return () => sub.remove()
  }, [onBack])

  const round = roundsOf(checks ?? []).find((r) => r.key === roundKey)
  const types = !!round && hasCheckTypes(round)
  const missed = round?.machines.filter((m) => m.state === 'MISSED').length ?? 0

  return (
    <View className="flex-1 bg-canvas">
      <NavBar leftLabel="Today" onLeftPress={onBack} />
      {!round ? (
        <View className="px-5 pt-8">
          {checks === null && error ? (
            <ErrorState message={error} onRetry={load} />
          ) : checks === null ? (
            <Loading />
          ) : (
            <EmptyState icon="calendar-outline" title="Round not found" message="This round is no longer in your list for today." action={{ label: 'Back', onPress: onBack }} />
          )}
        </View>
      ) : (
        <>
          <ScrollView
            className="flex-1"
            contentContainerClassName="px-5 pb-6 pt-4"
            refreshControl={
              <RefreshControl
                refreshing={refreshing}
                onRefresh={async () => {
                  setRefreshing(true)
                  await load()
                  setRefreshing(false)
                }}
              />
            }
          >
            <Text className="font-display text-[26px] uppercase leading-[30px] text-ink" accessibilityRole="header">
              {round.name} {formatTime(round.startsAt)}
            </Text>
            <Text className="mt-1 text-[15px] text-ink-muted">
              {round.done} of {round.machines.length} machines done
              {round.next ? ` | ${minutesLeft(round)} min left` : ''}
            </Text>
            {error ? <Text className="mt-2 text-[14px] text-missed">{error}</Text> : null}

            {round.state === 'MISSED' ? (
              <View className="mt-4 rounded-2xl border border-ink bg-pw-orange-tint p-4">
                <Text className="font-display text-[20px] uppercase text-ink">Task missed</Text>
                <Text className="mt-1 text-[14px] font-semibold text-ink">
                  {missed} {missed === 1 ? 'machine was' : 'machines were'} not checked
                </Text>
              </View>
            ) : round.state === 'DONE' ? (
              <View className="mt-4 rounded-2xl border border-ink bg-pw-blue-tint p-4">
                <Text className="font-display text-[20px] uppercase text-ink">Task done</Text>
              </View>
            ) : null}

            <View className="mt-4 gap-2.5">
              {round.machines.map((m) => {
                const isNext = !!round.next && m.checks.includes(round.next)
                const open = m.checks.find((c) => partState(c) === 'OPEN' && (c.canSubmit || c.status !== 'PENDING'))
                const doneHere = m.checks.filter((c) => partState(c) !== 'OPEN').length
                const label = m.state === 'OPEN' && doneHere ? `${doneHere} of ${m.checks.length}` : isNext ? 'Next' : STATE[m.state].label
                return (
                  <Pressable
                    key={m.name}
                    disabled={!open}
                    onPress={() => open && onOpenCheck(open.id)}
                    accessibilityRole="button"
                    accessibilityLabel={`${m.name}, ${label}`}
                    className={`min-h-[56px] justify-center rounded-2xl px-4 py-3 active:opacity-80 ${isNext ? 'stamp-card bg-pw-yellow-tint' : 'border border-ink bg-surface'}`}
                  >
                    <View className="flex-row items-center justify-between gap-2">
                      <Text className="flex-1 text-[16px] font-bold text-ink" numberOfLines={2}>
                        {m.name}
                      </Text>
                      <Pill label={label} tone={m.state === 'OPEN' && doneHere ? 'bg-pw-yellow' : STATE[m.state].tone} />
                    </View>
                    {types ? (
                      <View className="mt-2 flex-row flex-wrap gap-1.5">
                        {m.checks.map((c) => (
                          <Pill key={c.id} label={shortCheckName(round, c)} tone={STATE[partState(c)].tone} />
                        ))}
                      </View>
                    ) : null}
                  </Pressable>
                )
              })}
            </View>
          </ScrollView>
          {round.next ? (
            <View className="border-t-2 border-ink bg-surface px-5 pt-3" style={{ paddingBottom: Math.max(insets.bottom, 12) }}>
              <Button
                // Lamination: the machine is the highlighted one; its name and the check would not fit on one line.
                label={`Check ${types ? shortCheckName(round, round.next) : (round.next.machineName ?? '')}`}
                accessibilityLabel={`Check ${round.next.machineName ?? ''}${types ? ` ${shortCheckName(round, round.next)}` : ''}`}
                onPress={() => round.next && onOpenCheck(round.next.id)}
              />
            </View>
          ) : null}
        </>
      )}
    </View>
  )
}
