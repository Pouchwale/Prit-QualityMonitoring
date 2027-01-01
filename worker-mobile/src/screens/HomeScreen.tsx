import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useWorkerFeatures } from '../worker/features'
import { View, ScrollView, RefreshControl, Pressable } from 'react-native'
import { Text } from '../components/ui/Text'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { getMyAwards, getMyBreakdowns, getMyMachines, getPlantStatus, getTodayChecks, type PlantStatus } from '../services/api'
import { Button } from '../components/ui/Button'
import { friendlyMessage } from '../utils/friendlyError'
import { AssignedMachine, Breakdown, CheckSummary, MyAwards, Profile } from '../types'
import { formatDate, formatTime } from '../utils/format'
import { useAutoRefresh, useRefreshAt } from '../hooks/useAutoRefresh'
import { syncLocalAlerts } from '../services/notifications'
import { LargeHeader } from '../components/ui/LargeHeader'
import { SectionHeader } from '../components/ui/SectionHeader'
import { ListGroup } from '../components/ui/ListGroup'
import { Icon } from '../components/ui/Icon'
import { EmptyState, ErrorState, Loading } from '../components/ui/LoadState'
import { ScoreCard } from '../components/ScoreCard'
import { MaintenanceCard, maintenanceNow } from '../components/MaintenanceCard'
import { RoundCard } from '../components/RoundCard'
import { roundsOf, type Round } from '../utils/rounds'
import { StreakStrip } from '../components/MyAwardsCard'
import { StreakCelebration } from '../components/StreakCelebration'
import { tokenStorage } from '../services/storage'
import { formatClockRange } from '../utils/datetime'

export type { AssignedMachine } from '../types'

interface Props {
  profile: Profile
  refreshKey: number
  onOpenMachine: (machine: AssignedMachine) => void
  onStartCheck?: (checkId: string, startWith?: 'exception') => void
  onReportBreakdown: () => void
  /** Opens a round's machines (Pouch, Lamination). */
  onOpenRound: (roundKey: string) => void
  /** Opens the Score tab (the streak strip). */
  onOpenScore?: () => void
}

type SectionTab = 'ALL' | 'DUE' | 'UPCOMING' | 'COMPLETED' | 'MISSED'

export const HomeScreen: React.FC<Props> = ({ profile, refreshKey, onOpenMachine, onStartCheck, onReportBreakdown, onOpenRound, onOpenScore }) => {
  const features = useWorkerFeatures()
  const insets = useSafeAreaInsets()
  const [checks, setChecks] = useState<CheckSummary[] | null>(null)
  const [machines, setMachines] = useState<AssignedMachine[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [machinesError, setMachinesError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [plant, setPlant] = useState<PlantStatus>({ closed: false })
  const [sectionTab, setSectionTab] = useState<SectionTab>('ALL')
  const [awards, setAwards] = useState<MyAwards | null>(null)
  const [celebrate, setCelebrate] = useState(false)
  const [reports, setReports] = useState<Breakdown[]>([])

  // The streak screen: once each time the streak goes up. The last streak shown is kept on the phone;
  // after a break the lower number is kept quietly, so Day 1 shows again.
  const seenKey = `streakSeen_${profile.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`
  const current = awards?.streak.current ?? 0
  useEffect(() => {
    if (!awards) return
    let gone = false
    tokenStorage.get(seenKey).then((v) => {
      if (gone) return
      const seen = Number(v ?? '0') || 0
      if (current > seen) setCelebrate(true)
      else if (current < seen) tokenStorage.set(seenKey, String(current))
    }, () => undefined)
    return () => {
      gone = true
    }
  }, [awards, current, seenKey])
  const closeCelebrate = () => {
    setCelebrate(false)
    tokenStorage.set(seenKey, String(current)).catch(() => undefined)
  }

  const workerQualityRole = profile.workerQualityRole ?? 'IPQC'

  /**
   * Counts the loads: an answer that arrives after a newer load started (a slow refresh, then a
   * pull to refresh) is dropped, so older data never replaces newer data.
   */
  const requestId = useRef(0)

  const load = useCallback(async () => {
    const id = ++requestId.current
    try {
      const [today, mine, status, streak, maintenance] = await Promise.all([
        getTodayChecks(),
        // A failure keeps the machines already shown (and says so) instead of showing none.
        getMyMachines().then(
          (list) => ({ list, error: null }),
          (err: unknown) => ({ list: null, error: friendlyMessage(err) })
        ),
        getPlantStatus().catch(() => ({ closed: false }) as PlantStatus),
        // The streak strip; a failure keeps the strip already shown.
        features.performance ? getMyAwards().catch(() => null) : Promise.resolve(null),
        // The machine in maintenance (IPQC); a failure keeps the card already shown.
        workerQualityRole === 'QC' ? Promise.resolve(null) : getMyBreakdowns().catch(() => null)
      ])
      if (id !== requestId.current) return
      setChecks(today)
      if (mine.list) setMachines(mine.list)
      setMachinesError(mine.error)
      setPlant(status)
      if (streak) setAwards(streak)
      if (maintenance) setReports(maintenance.items)
      setError(null)
      syncLocalAlerts(today)
    } catch (err) {
      if (id === requestId.current) setError(friendlyMessage(err))
    }
  }, [features.performance, workerQualityRole])

  useEffect(() => {
    load()
  }, [load, refreshKey])

  useAutoRefresh(load)

  const onPullRefresh = async () => {
    setRefreshing(true)
    await load()
    setRefreshing(false)
  }

  // The server sends only this worker's own checks, so the list needs no IPQC / QC filter.
  // A Pouch or Lamination round is one task over all its machines: shown and counted as one card.
  const allChecks = useMemo(() => checks ?? [], [checks])
  const filteredChecks = useMemo(() => allChecks.filter((c) => !c.round), [allChecks])
  const rounds = roundsOf(allChecks)
  const roundsIn = (state: Round['state']) => rounds.filter((r) => r.state === state)
  const dueRounds = roundsIn('DUE')
  const upcomingRounds = roundsIn('UPCOMING')
  // Latest first: the round just finished is on top.
  const doneRounds = roundsIn('DONE').reverse()
  const missedRounds = roundsIn('MISSED').reverse()
  const roundCards = (list: Round[]) =>
    list.length > 0 ? (
      <View className="mb-3 gap-3">
        {list.map((r) => (
          <RoundCard key={r.key} round={r} onPress={() => onOpenRound(r.key)} />
        ))}
      </View>
    ) : null

  // Categorize checks
  const dueChecks = useMemo(
    () => filteredChecks.filter((c) => c.status === 'DUE' || c.status === 'IN_PROGRESS' || (c.status === 'PENDING' && c.canSubmit)),
    [filteredChecks]
  )
  const upcomingChecks = useMemo(
    () => filteredChecks.filter((c) => c.status === 'PENDING' && !c.canSubmit),
    [filteredChecks]
  )
  // A locked check moves to Due Checks at its time.
  const maintenance = maintenanceNow(reports)
  useRefreshAt([...[...upcomingChecks, ...allChecks.filter((c) => c.round && c.status === 'PENDING')].map((c) => c.scheduledAt), ...(maintenance ? [maintenance.endsAt] : [])], load)
  // An exception is a reasoned "could not do it": counted as done, never as missed (the same rule as
  // the score, backend services/performance.ts). It is listed with the done checks, marked Exception.
  const isException = (c: CheckSummary) => c.status === 'EXCEPTION' || c.result === 'EXCEPTION'
  // Excused (approved machine breakdown) is not counted either way; it is listed with the done checks, in grey.
  const isExcused = (c: CheckSummary) => c.status === 'EXCUSED' || c.result === 'EXCUSED'
  const completedChecks = useMemo(
    () => filteredChecks.filter((c) => c.status === 'COMPLETED' || c.result === 'COMPLETED' || isException(c) || isExcused(c)),
    [filteredChecks]
  )
  const missedChecks = useMemo(
    () => filteredChecks.filter((c) => !isException(c) && (c.status === 'MISSED' || c.result === 'MISSED')),
    [filteredChecks]
  )

  const shift = profile.shiftName
    ? `${profile.shiftName}${profile.shiftStartTime ? ` · ${formatClockRange(profile.shiftStartTime, profile.shiftEndTime)}` : ''}`
    : profile.departmentName ?? profile.name

  const showDue = sectionTab === 'ALL' || sectionTab === 'DUE'
  const showUpcoming = sectionTab === 'ALL' || sectionTab === 'UPCOMING'
  const showCompleted = sectionTab === 'ALL' || sectionTab === 'COMPLETED'
  const showMissed = sectionTab === 'ALL' || sectionTab === 'MISSED'

  return (
    <View className="flex-1 bg-pw-yellow" style={{ paddingTop: insets.top }}>
      <ScrollView
        className="flex-1 bg-canvas"
        contentContainerClassName="px-5 pb-10"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onPullRefresh} />}
      >
        <LargeHeader
          eyebrow={formatDate(new Date())}
          title={profile.name}
          right={features.performance ? <ScoreCard refreshKey={refreshKey} /> : null}
        >
              <View className="mt-1 flex-row items-center gap-2">
                <View
                  className={`px-2 py-0.5 rounded border ${
                    workerQualityRole === 'BOTH'
                      ? 'bg-pw-yellow border-ink'
                      : workerQualityRole === 'QC'
                        ? 'bg-pw-pink-tint border-ink'
                        : 'bg-pw-blue-tint border-ink'
                  }`}
                >
                  <Text
                    className={`text-[12px] font-bold ${
                      workerQualityRole === 'BOTH'
                        ? 'text-ink'
                        : workerQualityRole === 'QC'
                          ? 'text-ink'
                          : 'text-ink'
                    }`}
                  >
                    {workerQualityRole === 'BOTH' ? 'IPQC + QC' : workerQualityRole}
                  </Text>
                </View>
                <Text className="text-[14px] font-semibold text-ink-secondary" numberOfLines={1}>
                  {shift}
                </Text>
              </View>
        </LargeHeader>

        {features.performance && awards && <StreakStrip data={awards} onPress={() => onOpenScore?.()} />}
        {features.performance && awards && celebrate && <StreakCelebration data={awards} onClose={closeCelebrate} />}

        {/* Section Pill Badges for Quick Filtering */}
        <View className="mt-3 flex-row gap-2">
          <Pressable
            onPress={() => setSectionTab('ALL')}
            className={`flex-1 items-center py-2 px-1 rounded-lg border ${
              sectionTab === 'ALL' ? 'bg-ink border-ink' : 'bg-surface border-ink'
            }`}
          >
            <Text className={`text-[11px] font-semibold ${sectionTab === 'ALL' ? 'text-white' : 'text-ink'}`}>All</Text>
            <Text className={`text-[13px] font-bold ${sectionTab === 'ALL' ? 'text-white' : 'text-ink'}`}>{filteredChecks.length + rounds.length}</Text>
          </Pressable>

          <Pressable
            onPress={() => setSectionTab(sectionTab === 'DUE' ? 'ALL' : 'DUE')}
            className={`flex-1 items-center py-2 px-1 rounded-lg border ${
              sectionTab === 'DUE' ? 'bg-due border-ink' : 'bg-surface border-ink'
            }`}
          >
            <Text className={`text-[11px] font-semibold ${sectionTab === 'DUE' ? 'text-white' : 'text-due'}`}>Due</Text>
            <Text className={`text-[13px] font-bold ${sectionTab === 'DUE' ? 'text-white' : 'text-due'}`}>{dueChecks.length + dueRounds.length}</Text>
          </Pressable>

          <Pressable
            onPress={() => setSectionTab(sectionTab === 'UPCOMING' ? 'ALL' : 'UPCOMING')}
            className={`flex-1 items-center py-2 px-1 rounded-lg border ${
              sectionTab === 'UPCOMING' ? 'bg-accent border-ink' : 'bg-surface border-ink'
            }`}
          >
            <Text className={`text-[11px] font-semibold ${sectionTab === 'UPCOMING' ? 'text-white' : 'text-ink-muted'}`}>Upcoming</Text>
            <Text className={`text-[13px] font-bold ${sectionTab === 'UPCOMING' ? 'text-white' : 'text-ink-muted'}`}>{upcomingChecks.length + upcomingRounds.length}</Text>
          </Pressable>

          <Pressable
            onPress={() => setSectionTab(sectionTab === 'COMPLETED' ? 'ALL' : 'COMPLETED')}
            className={`flex-1 items-center py-2 px-1 rounded-lg border ${
              sectionTab === 'COMPLETED' ? 'bg-success border-ink' : 'bg-surface border-ink'
            }`}
          >
            <Text className={`text-[11px] font-semibold ${sectionTab === 'COMPLETED' ? 'text-white' : 'text-success'}`}>Done</Text>
            <Text className={`text-[13px] font-bold ${sectionTab === 'COMPLETED' ? 'text-white' : 'text-success'}`}>{completedChecks.length + doneRounds.length}</Text>
          </Pressable>

          <Pressable
            onPress={() => setSectionTab(sectionTab === 'MISSED' ? 'ALL' : 'MISSED')}
            className={`flex-1 items-center py-2 px-1 rounded-lg border ${
              sectionTab === 'MISSED' ? 'bg-missed border-ink' : 'bg-surface border-ink'
            }`}
          >
            <Text className={`text-[11px] font-semibold ${sectionTab === 'MISSED' ? 'text-white' : 'text-missed'}`}>Missed</Text>
            <Text className={`text-[13px] font-bold ${sectionTab === 'MISSED' ? 'text-white' : 'text-missed'}`}>{missedChecks.length + missedRounds.length}</Text>
          </Pressable>
        </View>

        {/* IPQC only: the machine in maintenance, or the button to report it. */}
        {workerQualityRole === 'QC' ? null : (
          <View className="mt-4">
            {maintenance ? (
              <MaintenanceCard maintenance={maintenance} onChanged={load} />
            ) : (
              <Button label="Machine Maintenance" icon="construct-outline" variant="tinted" onPress={onReportBreakdown} />
            )}
          </View>
        )}

        {checks === null && error ? (
          <View className="mt-6">
            <ErrorState message={error} onRetry={load} />
          </View>
        ) : checks === null ? (
          <View className="mt-8">
            <Loading />
          </View>
        ) : allChecks.length === 0 ? maintenance ? null : (
          <View className="mt-6">
            <EmptyState
              icon="calendar-outline"
              title="No checks scheduled"
              message="No quality checks are scheduled for you today. Ask your supervisor if checks should be configured."
              action={{ label: 'Refresh', onPress: load }}
            />
          </View>
        ) : (
          <View className="mt-6 gap-6">
            {/* 1. DUE CHECKS */}
            {showDue && dueChecks.length + dueRounds.length > 0 && (
              <View>
                <SectionHeader size="large" title="Due Checks" detail={`${dueChecks.length + dueRounds.length} ready`} />
                {roundCards(dueRounds)}
                {dueChecks.length > 0 && (
                <ListGroup>
                  {dueChecks.map((c) => {
                    const mod = c.module ?? 'IPQC'
                    return (
                      <Pressable
                        key={c.id}
                        onPress={() => onStartCheck?.(c.id)}
                        className="min-h-[72px] flex-row items-center py-3 pl-4 pr-3 active:bg-subtle"
                      >
                        <View className={`mr-3 h-3 w-3 rounded-full ${c.reminderOnly && c.status === 'PENDING' ? 'bg-line-strong' : 'bg-due'}`} />
                        <View className="flex-1">
                          <View className="flex-row items-center gap-2">
                            <View
                              className={`px-1.5 py-0.2 rounded border ${
                                mod === 'QC' ? 'bg-pw-pink-tint border-ink' : 'bg-pw-blue-tint border-ink'
                              }`}
                            >
                              <Text className={`text-[10px] font-bold ${mod === 'QC' ? 'text-ink' : 'text-ink'}`}>
                                {mod}
                              </Text>
                            </View>
                            <Text className="text-[17px] font-semibold text-ink" numberOfLines={1}>
                              {c.activityName}{c.machineName ? ` · ${c.machineName}` : ''}
                            </Text>
                          </View>
                          <Text className={`mt-0.5 text-[14px] ${c.reminderOnly && c.status === 'PENDING' ? 'text-ink-muted' : 'text-due'}`} numberOfLines={1}>
                            {!c.reminderOnly
                              ? `Due now · until ${formatTime(c.windowEndsAt)}`
                              : c.status === 'PENDING'
                                ? `Reminder ${formatTime(c.scheduledAt)} · any time`
                                : 'Any time · do it now'}
                            {c.departmentName ? ` · ${c.departmentName}` : ''}
                          </Text>
                        </View>
                        <View className="ml-2 flex-row items-center rounded-lg bg-due px-3 py-1.5">
                          <Text className="text-[13px] font-bold text-white">Start</Text>
                          <Icon name="chevron-forward" size={14} color="white" />
                        </View>
                      </Pressable>
                    )
                  })}
                </ListGroup>
                )}
              </View>
            )}

            {/* 2. UPCOMING CHECKS */}
            {showUpcoming && upcomingChecks.length + upcomingRounds.length > 0 && (
              <View>
                <SectionHeader size="large" title="Upcoming Checks" detail={`${upcomingChecks.length + upcomingRounds.length} scheduled`} />
                {roundCards(upcomingRounds)}
                {upcomingChecks.length > 0 && (
                <ListGroup>
                  {upcomingChecks.map((c) => {
                    const mod = c.module ?? 'IPQC'
                    return (
                      <View
                        key={c.id}
                        accessible
                        accessibilityLabel={`${c.activityName}${c.machineName ? ` ${c.machineName}` : ''}, locked until ${formatTime(c.scheduledAt)}`}
                        className="min-h-[64px] flex-row items-center py-3 pl-4 pr-3"
                      >
                        <View className="mr-3 h-2.5 w-2.5 rounded-full bg-line-strong" />
                        <View className="flex-1">
                          <View className="flex-row items-center gap-2">
                            <View
                              className={`px-1.5 py-0.2 rounded border ${
                                mod === 'QC' ? 'bg-pw-pink-tint border-ink' : 'bg-pw-blue-tint border-ink'
                              }`}
                            >
                              <Text className={`text-[10px] font-bold ${mod === 'QC' ? 'text-ink' : 'text-ink'}`}>
                                {mod}
                              </Text>
                            </View>
                            <Text className="text-[16px] font-medium text-ink" numberOfLines={1}>
                              {c.activityName}{c.machineName ? ` · ${c.machineName}` : ''}
                            </Text>
                          </View>
                          <Text className="mt-0.5 text-[13px] text-ink-muted" numberOfLines={1}>
                            Locked until {formatTime(c.scheduledAt)}
                            {c.departmentName ? ` · ${c.departmentName}` : ''}
                          </Text>
                        </View>
                        <Icon name="lock-closed-outline" size={16} color="muted" />
                      </View>
                    )
                  })}
                </ListGroup>
                )}
              </View>
            )}

            {/* 3. COMPLETED CHECKS */}
            {showCompleted && completedChecks.length + doneRounds.length > 0 && (
              <View>
                <SectionHeader size="large" title="Completed Checks" detail={`${completedChecks.length + doneRounds.length} done`} />
                {roundCards(doneRounds)}
                {completedChecks.length > 0 && (
                <ListGroup>
                  {completedChecks.map((c) => {
                    const mod = c.module ?? 'IPQC'
                    return (
                      <View key={c.id} className="min-h-[64px] flex-row items-center py-3 pl-4 pr-3">
                        {isExcused(c) ? (
                          <View className="mr-3 h-5 w-5 items-center justify-center rounded-full bg-subtle">
                            <Icon name="remove" size={12} color="muted" />
                          </View>
                        ) : (
                          <View className={`mr-3 h-5 w-5 items-center justify-center rounded-full ${isException(c) ? 'bg-exception-bg' : 'bg-success-bg'}`}>
                            <Icon name={isException(c) ? 'alert' : 'checkmark'} size={12} color={isException(c) ? 'exception' : 'success'} />
                          </View>
                        )}
                        <View className="flex-1">
                          <View className="flex-row items-center gap-2">
                            <View
                              className={`px-1.5 py-0.2 rounded border ${
                                mod === 'QC' ? 'bg-pw-pink-tint border-ink' : 'bg-pw-blue-tint border-ink'
                              }`}
                            >
                              <Text className={`text-[10px] font-bold ${mod === 'QC' ? 'text-ink' : 'text-ink'}`}>
                                {mod}
                              </Text>
                            </View>
                            <Text className="text-[16px] font-medium text-ink" numberOfLines={1}>
                              {c.activityName}{c.machineName ? ` · ${c.machineName}` : ''}
                            </Text>
                          </View>
                          {isExcused(c) ? (
                            <Text className="mt-0.5 text-[13px] text-ink-muted" numberOfLines={1}>
                              {formatTime(c.scheduledAt)} · Machine stopped, approved
                            </Text>
                          ) : (
                            <Text className="mt-0.5 text-[13px] text-ink-secondary" numberOfLines={1}>
                              Submitted {c.submittedAt ? formatTime(c.submittedAt) : 'today'}
                              {c.itemCode ? ` · Item: ${c.itemCode}` : ''}
                              {c.jobNo ? ` · PO: ${c.jobNo}` : ''}
                            </Text>
                          )}
                        </View>
                        {isExcused(c) ? (
                          <View className="rounded px-2 py-0.5 bg-subtle">
                            <Text className="text-[11px] font-bold text-ink-muted">Excused</Text>
                          </View>
                        ) : isException(c) ? (
                          <View className="rounded px-2 py-0.5 bg-exception-bg">
                            <Text className="text-[11px] font-bold text-exception">Exception</Text>
                          </View>
                        ) : (
                          <View className="rounded px-2 py-0.5 bg-success-bg">
                            <Text className="text-[11px] font-bold text-success">Done</Text>
                          </View>
                        )}
                      </View>
                    )
                  })}
                </ListGroup>
                )}
              </View>
            )}

            {/* 4. MISSED CHECKS */}
            {showMissed && missedChecks.length + missedRounds.length > 0 && (
              <View>
                <SectionHeader size="large" title="Missed Checks" detail={`${missedChecks.length + missedRounds.length} missed`} />
                {roundCards(missedRounds)}
                {missedChecks.length > 0 && (
                <ListGroup>
                  {missedChecks.map((c) => {
                    const mod = c.module ?? 'IPQC'
                    return (
                      <View key={c.id} className="min-h-[64px] flex-row items-center py-3 pl-4 pr-3">
                        <View className="mr-3 h-5 w-5 items-center justify-center rounded-full bg-missed-bg">
                          <Icon name="close" size={12} color="missed" />
                        </View>
                        <View className="flex-1">
                          <View className="flex-row items-center gap-2">
                            <View
                              className={`px-1.5 py-0.2 rounded border ${
                                mod === 'QC' ? 'bg-pw-pink-tint border-ink' : 'bg-pw-blue-tint border-ink'
                              }`}
                            >
                              <Text className={`text-[10px] font-bold ${mod === 'QC' ? 'text-ink' : 'text-ink'}`}>
                                {mod}
                              </Text>
                            </View>
                            <Text className="text-[16px] font-medium text-ink" numberOfLines={1}>
                              {c.activityName}{c.machineName ? ` · ${c.machineName}` : ''}
                            </Text>
                          </View>
                          <Text className="mt-0.5 text-[13px] text-missed" numberOfLines={1}>
                            {c.missedReason
                              ? `Marked as missed: ${c.missedReason}`
                              : `Window expired (${formatTime(c.scheduledAt)} – ${formatTime(c.windowEndsAt)})`}
                          </Text>
                        </View>
                        <View className="rounded px-2 py-0.5 bg-missed-bg">
                          <Text className="text-[11px] font-bold text-missed">Missed</Text>
                        </View>
                      </View>
                    )
                  })}
                </ListGroup>
                )}
              </View>
            )}

            {machinesError ? (
              <Text className="px-4 pt-2 text-[14px] text-missed">Could not load your machines: {machinesError}</Text>
            ) : null}

            {/* Legacy Machine access if machines exist */}
            {machines && machines.length > 0 && (
              <View className="pt-2">
                <SectionHeader title="Machines" detail={`${machines.length} active`} />
                <ListGroup>
                  {machines.slice(0, 5).map((m) => (
                    <Pressable
                      key={m.id}
                      onPress={() => onOpenMachine(m)}
                      className="min-h-[56px] flex-row items-center py-2.5 pl-4 pr-3 active:bg-subtle"
                    >
                      <Icon name="hardware-chip-outline" size={18} color="muted" />
                      <View className="ml-3 flex-1">
                        <Text className="text-[15px] font-medium text-ink" numberOfLines={1}>
                          {m.name}
                        </Text>
                        <Text className="text-[12px] text-ink-muted font-mono">{m.code}</Text>
                      </View>
                      <Icon name="chevron-forward" size={14} color="muted" />
                    </Pressable>
                  ))}
                </ListGroup>
              </View>
            )}
          </View>
        )}
      </ScrollView>
    </View>
  )
}
