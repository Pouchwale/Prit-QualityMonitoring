import React from 'react'
import { ActivityIndicator, Pressable, View } from 'react-native'
import { Text } from './ui/Text'
import { Icon } from './ui/Icon'
import { Rise } from './ui/Rise'
import { Button } from './ui/Button'
import { AwardIcon, TIER, nextAward } from './AwardIcon'
import type { MissionItem, MyAwards, StreakDayState } from '../types'

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/** The circle of one day of this week on the streak card. */
const DAY: Record<StreakDayState, { bg: string; border: string; mark: string; color: string }> = {
  kept: { bg: '#FF561D', border: 'solid', mark: '🔥', color: '#111111' },
  broken: { bg: '#111111', border: 'solid', mark: '✕', color: '#FFFFFF' },
  pause: { bg: '#FAF1A6', border: 'solid', mark: '⏸', color: '#111111' },
  today: { bg: '#FFFFFF', border: 'dashed', mark: '?', color: '#111111' },
  future: { bg: '#FFFFFF', border: 'solid', mark: '·', color: '#111111' }
}

/** The orange streak card: the streak, today's missed against the limit and this week's days. */
export const StreakCard: React.FC<{ data: MyAwards }> = ({ data }) => {
  const { streak, rule } = data
  const missed = Math.min(streak.today.missed, rule.maxMissed + 1)
  const left = rule.maxMissed - streak.today.missed
  return (
    <View className="rounded-2xl stamp-card bg-pw-orange p-4">
      <View className="flex-row items-center">
        <Text style={{ fontSize: 44, lineHeight: 52 }}>{streak.today.broken ? '💔' : '🔥'}</Text>
        <View className="ml-3 flex-1">
          <Text className="font-display text-[52px] leading-[52px] text-white">{streak.current}</Text>
          <Text className="text-[14px] font-extrabold uppercase text-white">day streak</Text>
        </View>
        <View className="items-end">
          <Text className="text-[12px] font-bold text-white">Best</Text>
          <Text className="font-display text-[28px] leading-[30px] text-white">{streak.best}</Text>
        </View>
      </View>

      <View className="mt-3 rounded-xl border-2 border-ink bg-surface px-3 py-2.5">
        <View className="flex-row justify-between">
          <Text className="text-[13px] font-extrabold text-ink">Missed today</Text>
          <Text className="text-[13px] font-extrabold text-ink">
            {streak.today.missed} / {rule.maxMissed}
          </Text>
        </View>
        <View className="mt-1.5 flex-row gap-1.5">
          {Array.from({ length: rule.maxMissed }, (_, i) => (
            <View
              key={i}
              className="h-2.5 flex-1 rounded-full border-2 border-ink"
              style={{ backgroundColor: i < missed ? (missed >= rule.maxMissed - 1 && !streak.today.broken && i === missed - 1 ? '#F3E33F' : '#FF561D') : '#FFFFFF' }}
            />
          ))}
        </View>
        <Text className="mt-1.5 text-[12px] font-semibold text-ink-muted">
          {streak.today.broken
            ? `More than ${rule.maxMissed} missed today: the streak is broken. Start again tomorrow.`
            : left <= 1
            ? `Careful: only ${left} missed left. Missed check no. ${rule.maxMissed + 1} breaks the streak.`
            : `Your streak survives ${left} more missed. Missed check no. ${rule.maxMissed + 1} breaks it.`}
        </Text>
      </View>

      <View className="mt-3 flex-row justify-between rounded-xl border-2 border-ink bg-surface px-2 py-2">
        {streak.week.map((d) => {
          const look = DAY[d.state]
          const day = new Date(`${d.date}T00:00:00Z`).getUTCDay()
          return (
            <View key={d.date} className="items-center">
              <View
                className="h-[34px] w-[34px] items-center justify-center rounded-full border-2 border-ink"
                style={{ backgroundColor: look.bg, borderStyle: look.border as 'solid' | 'dashed' }}
              >
                <Text style={{ fontSize: 13, color: look.color, fontFamily: 'Mulish_800ExtraBold' }}>{look.mark}</Text>
              </View>
              <Text className="mt-0.5 text-[10.5px] font-bold text-ink-muted">{DAY_NAMES[day]}</Text>
            </View>
          )
        })}
      </View>
      <Text className="mt-2 text-[11.5px] font-bold text-white">🔥 kept · ✕ broken · ⏸ leave / off (streak stays)</Text>
    </View>
  )
}

const DARK = '#16121f'
const CARD = '#1f1830'
const LINE = '#3b3150'
const SOFT = '#cfc8e0'

/** A progress bar on the dark cards. */
export const DarkBar: React.FC<{ share: number; height?: number }> = ({ share, height = 10 }) => (
  <View style={{ height, borderRadius: 99, backgroundColor: LINE, overflow: 'hidden' }}>
    <View style={{ height: '100%', width: `${Math.max(0, Math.min(1, share)) * 100}%`, backgroundColor: '#F3E33F', borderRadius: 99 }} />
  </View>
)

const MISSION_MARK: Record<MissionItem['state'], { bg: string; mark: string }> = {
  done: { bg: '#F3E33F', mark: '✓' },
  open: { bg: '#FFFFFF', mark: '' },
  lost: { bg: '#E5E5E5', mark: '✕' }
}

/** The dark card on the Score tab: the next award to win, today's mission and this week's race. */
export const GoalCard: React.FC<{ data: MyAwards; onOpen: () => void }> = ({ data, onOpen }) => {
  const next = nextAward(data.awards)
  const mission = data.mission ?? []
  const race = data.race ?? null
  const won = mission.filter((m) => m.state === 'done').length
  const left = next?.progress ? next.progress.target - next.progress.done : 0
  const leader = race?.top[0]
  return (
    <View className="overflow-hidden rounded-2xl stamp-card">
      {next?.progress ? (
        <Pressable onPress={onOpen} style={{ backgroundColor: DARK }} className="flex-row items-center p-4 active:opacity-90" accessibilityRole="button" accessibilityLabel={`Next award: ${next.label}`}>
          <AwardIcon award={{ ...next, count: 1 }} size={92} float onDark />
          <View className="ml-3 flex-1">
            <Text style={{ color: '#F3E33F', fontSize: 11, letterSpacing: 1.2, fontFamily: 'Mulish_800ExtraBold' }}>
              NEXT AWARD{next.tier ? ` · ${TIER[next.tier].name}` : ''}
            </Text>
            <Text className="font-display text-[24px] uppercase leading-[25px] text-white">{next.label}</Text>
            <Text style={{ color: SOFT }} className="mt-1 text-[13px] font-bold leading-[17px]">
              Only <Text style={{ color: '#F3E33F' }} className="font-extrabold">{left}</Text> to go
              {next.holders === 0 ? '. Nobody in the plant has it yet!' : ` · ${next.holders} have it`}
            </Text>
            <View className="mt-2">
              <DarkBar share={next.progress.done / next.progress.target} />
            </View>
            <Text style={{ color: '#9d94b5' }} className="mt-1 text-[11.5px] font-bold">
              {next.progress.done} / {next.progress.target}
            </Text>
          </View>
        </Pressable>
      ) : null}

      {mission.length ? (
        <View className="bg-surface px-4 py-3">
          <Text className="text-[12px] font-extrabold uppercase tracking-[0.6px] text-ink-muted">
            Today's mission · {won} / {mission.length}
          </Text>
          {mission.map((m, i) => {
            const look = MISSION_MARK[m.state]
            return (
              <View key={m.key} className={`flex-row items-center py-2 ${i < mission.length - 1 ? 'border-b border-dashed border-line-strong' : ''}`}>
                <View className="h-6 w-6 items-center justify-center rounded-full border-2 border-ink" style={{ backgroundColor: look.bg }}>
                  <Text style={{ fontSize: 12, fontFamily: 'Mulish_800ExtraBold', color: '#111111' }}>{look.mark}</Text>
                </View>
                <Text className={`ml-2.5 flex-1 text-[14px] font-extrabold ${m.state === 'lost' ? 'text-ink-muted line-through' : 'text-ink'}`}>{m.label}</Text>
                <Text className="text-[11.5px] font-bold text-ink-muted">{m.reward}</Text>
              </View>
            )
          })}
        </View>
      ) : null}

      {race && race.top.length ? (
        <View className="border-t-2 border-ink bg-pw-yellow-tint px-4 py-3">
          <Text className="text-[12px] font-extrabold uppercase tracking-[0.6px] text-ink-muted">This week · Week #1 race</Text>
          {race.top.map((r, i) => (
            <View key={i} className={`mt-1.5 flex-row items-center rounded-xl px-2 py-1 ${r.me ? 'bg-pw-pink' : ''}`}>
              <Text className={`w-6 font-display text-[17px] ${r.me ? 'text-white' : 'text-ink'}`}>{i + 1}</Text>
              <Text className={`flex-1 text-[14px] font-extrabold ${r.me ? 'text-white' : 'text-ink'}`} numberOfLines={1}>
                {r.me ? 'You' : r.name}
              </Text>
              <Text className={`font-display text-[17px] ${r.me ? 'text-white' : 'text-ink'}`}>{r.percent}%</Text>
            </View>
          ))}
          {race.me && race.me.rank > 3 ? (
            <View className="mt-1.5 flex-row items-center rounded-xl bg-pw-pink px-2 py-1">
              <Text className="w-6 font-display text-[17px] text-white">{race.me.rank}</Text>
              <Text className="flex-1 text-[14px] font-extrabold text-white">You</Text>
              <Text className="font-display text-[17px] text-white">{race.me.percent}%</Text>
            </View>
          ) : null}
          <Text className="mt-2 text-[12.5px] font-extrabold text-ink">
            {race.me?.rank === 1
              ? '👑 You are in the lead! Stay there and the #1 trophy is yours when the week ends.'
              : race.me && leader
              ? `⚡ Only ${Math.max(1, leader.percent - race.me.percent)}% behind #1. Miss fewer checks and the trophy is yours!`
              : '⚡ Do this week\'s checks to join the race.'}
          </Text>
        </View>
      ) : null}
    </View>
  )
}

/**
 * The Home screen's streak strip: the streak, today's missed against the limit and the best, in one
 * line. Orange normally; black with a warning when one more missed would break the streak, or once
 * it broke today. A press opens the Score tab.
 */
export const StreakStrip: React.FC<{ data: MyAwards; onPress: () => void }> = ({ data, onPress }) => {
  const { streak, rule } = data
  const missed = Math.min(streak.today.missed, rule.maxMissed + 1)
  const left = rule.maxMissed - streak.today.missed
  const broken = streak.today.broken
  const risk = broken || left <= 1
  return (
    <View className="mt-3">
      <Pressable
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={`${streak.current} day streak, ${streak.today.missed} missed today, best ${streak.best}`}
        className="flex-row items-center gap-2.5 rounded-2xl border-[2.5px] border-ink px-3 py-2.5 active:opacity-90"
        style={{ backgroundColor: risk ? '#111111' : '#FF561D', shadowColor: '#111111', shadowOffset: { width: 4, height: 4 }, shadowOpacity: 1, shadowRadius: 0, elevation: 4 }}
      >
        <Text style={{ fontSize: 30, lineHeight: 36 }}>{broken ? '💔' : '🔥'}</Text>
        <View className="items-center">
          <Text className="font-display text-[32px] leading-[32px] text-white">{streak.current}</Text>
          <Text className="text-[10px] font-black uppercase text-white">days</Text>
        </View>
        <View className="flex-1 rounded-xl border-2 border-ink px-2 py-1.5" style={{ backgroundColor: risk ? '#FFE3EC' : '#FFFFFF' }}>
          <View className="flex-row justify-between">
            <Text className="text-[11.5px] font-black text-ink">Missed today</Text>
            <Text className="text-[11.5px] font-black" style={{ color: risk ? '#D52A6C' : '#111111' }}>
              {streak.today.missed} / {rule.maxMissed}
            </Text>
          </View>
          <View className="mt-1 flex-row gap-1">
            {Array.from({ length: rule.maxMissed }, (_, i) => (
              <View
                key={i}
                className="h-2 flex-1 rounded-full border-2 border-ink"
                style={{ backgroundColor: i < missed ? (risk && !broken && i === missed - 1 ? '#F3E33F' : '#FF561D') : '#FFFFFF' }}
              />
            ))}
          </View>
        </View>
        <View className="items-end">
          <Text className="text-[10px] font-black uppercase text-white">Best</Text>
          <Text className="font-display text-[22px] leading-[24px] text-white">{streak.best}</Text>
        </View>
      </Pressable>
      {risk && (
        <Text className="ml-1 mt-1.5 text-[12px] font-black" style={{ color: '#D52A6C' }}>
          {broken
            ? '💔 Your streak broke today. Start again tomorrow.'
            : left <= 0
              ? '⚠️ One more missed check will break your streak!'
              : '⚠️ Careful: only 1 missed left before your streak breaks.'}
        </Text>
      )}
    </View>
  )
}

/** The Score tab's top: the streak, the next award with today's mission and the race, and the Trophy Room. */
export const MyAwardsCard: React.FC<{ data: MyAwards | null; loading: boolean; error: string | null; onOpenAll: () => void }> = ({
  data,
  loading,
  error,
  onOpenAll
}) => {
  if (!data) {
    return (
      <Rise>
        <View className="rounded-2xl bg-surface stamp-card p-4">
          <Text className="font-display text-[22px] uppercase leading-[24px] text-ink">Streak &amp; Awards</Text>
          {loading ? (
            <View className="items-center py-6">
              <ActivityIndicator />
            </View>
          ) : (
            <View className="mt-3 flex-row items-start">
              <Icon name="cloud-offline-outline" size={18} color="muted" />
              <Text className="ml-2 flex-1 text-[14px] leading-[19px] text-ink-muted">{error ?? 'Could not load'}</Text>
            </View>
          )}
        </View>
      </Rise>
    )
  }
  const earned = data.awards.filter((a) => a.count > 0).length
  return (
    <Rise>
      <View className="gap-4">
        <StreakCard data={data} />
        <GoalCard data={data} onOpen={onOpenAll} />
        <Button label={`🏆 Trophy Room · ${earned} / ${data.awards.length} won`} variant="warning" onPress={onOpenAll} />
      </View>
    </Rise>
  )
}
