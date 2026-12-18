import React, { useEffect, useState } from 'react'
import { BackHandler, Modal, Pressable, ScrollView, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Text } from '../components/ui/Text'
import { Button } from '../components/ui/Button'
import { NavBar } from '../components/ui/NavBar'
import { AwardIcon, TIER, nextAward } from '../components/AwardIcon'
import { DarkBar } from '../components/MyAwardsCard'
import type { Award, AwardGroup, MyAwards } from '../types'

const GROUPS: { key: AwardGroup; title: string }[] = [
  { key: 'streak', title: '🔥 Streak' },
  { key: 'perfect', title: '⭐ Perfect' },
  { key: 'special', title: '👑 Khas trophies' }
]

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** "2026-12-13" as "13 Dec 2026". */
export const longDate = (key: string) => `${Number(key.slice(8, 10))} ${MONTHS[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}`

/** The sheet that opens on a badge: what it is, when it was earned and how rare it is. */
export const AwardSheet: React.FC<{ award: Award | null; ofWorkers: number; onClose: () => void }> = ({ award, ofWorkers, onClose }) => {
  const insets = useSafeAreaInsets()
  if (!award) return null
  const locked = award.count === 0
  const rows: [string, string][] = []
  if (!locked) {
    if (award.lastEarned) rows.push(['Kyare malyu', longDate(award.lastEarned)])
    rows.push(['Ketli vaar', `×${award.count}`])
  } else if (award.progress) {
    rows.push(['Atyare', `${award.progress.done} / ${award.progress.target}`])
  }
  rows.push(['Ketla pase chhe', `${ofWorkers} ma thi ${award.holders} jan`])
  return (
    <Modal visible transparent animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <Pressable className="flex-1 bg-black/40" onPress={onClose} accessibilityLabel="Close" />
      <View className="rounded-t-3xl border-t-2 border-ink bg-surface px-5 pt-3" style={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}>
        <View className="mb-4 h-[5px] w-11 self-center rounded-full bg-ink" />
        <View className="items-center">
          <AwardIcon award={award} size={award.icon ? 130 : 128} float={!locked} />
          {award.tier ? (
            <View className="mt-2 rounded-full border-2 border-ink px-3 py-0.5" style={{ backgroundColor: TIER[award.tier].border }}>
              <Text className="text-[11px] font-extrabold text-ink">{TIER[award.tier].name}</Text>
            </View>
          ) : null}
          <Text className="mt-3 text-center font-display text-[28px] uppercase leading-[30px] text-ink">{award.label}</Text>
          <Text className="mt-1.5 text-center text-[14px] font-semibold leading-[19px] text-ink-secondary">{award.description}</Text>
          {locked ? <Text className="mt-1 text-[13px] font-extrabold text-accent">Haji nathi malyu</Text> : null}
        </View>
        <View className="mt-4">
          {rows.map(([k, v], i) => (
            <View key={k} className={`flex-row justify-between py-2 ${i < rows.length - 1 ? 'border-b-2 border-line' : ''}`}>
              <Text className="text-[14px] text-ink-muted">{k}</Text>
              <Text className="text-[14px] font-extrabold text-ink">{v}</Text>
            </View>
          ))}
        </View>
        <View className="mt-4">
          <Button label="Barobar" variant="warning" onPress={onClose} />
        </View>
      </View>
    </Modal>
  )
}

const DARK = '#16121f'
const CARD = '#1f1830'
const LINE = '#3b3150'

/** One award on the Trophy Room: its picture in a card coloured by its level. */
const TrophyTile: React.FC<{ award: Award; onPress: () => void }> = ({ award, onPress }) => {
  const locked = award.count === 0
  const tier = award.tier ? TIER[award.tier] : null
  const lit = !locked && tier
  return (
    <View className="w-1/3 p-1">
      <Pressable
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={award.label}
        className="items-center rounded-2xl px-1 pb-2.5 pt-3 active:opacity-80"
        style={{ backgroundColor: lit ? tier.glow : CARD, borderWidth: 2, borderColor: lit ? tier.border : LINE }}
      >
        <AwardIcon award={award} size={award.icon ? 84 : 70} float={!!award.icon} onDark />
        <Text className="mt-1.5 text-center text-[12px] font-extrabold leading-[14px] text-white" numberOfLines={2}>
          {award.label}
        </Text>
        <Text style={{ color: locked ? '#7d7494' : tier ? tier.text : '#cfc8e0', fontSize: 9.5, letterSpacing: 1, fontFamily: 'Mulish_800ExtraBold' }} className="mt-0.5">
          {[tier?.name, award.count > 1 ? `×${award.count}` : null].filter(Boolean).join(' · ') || (locked ? 'HAJI NATHI' : 'JEETYU')}
        </Text>
        {locked && award.progress ? (
          <View className="mt-1.5 w-[70%]">
            <DarkBar share={award.progress.done / award.progress.target} height={6} />
          </View>
        ) : null}
      </Pressable>
    </View>
  )
}

/** The Trophy Room: the award closest to done on top, then every award by kind (Khas last, biggest). */
export const AwardsScreen: React.FC<{ data: MyAwards; onBack: () => void }> = ({ data, onBack }) => {
  const [open, setOpen] = useState<Award | null>(null)

  // Android Back: close the sheet first, then this page.
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (open) setOpen(null)
      else onBack()
      return true
    })
    return () => sub.remove()
  }, [open, onBack])

  const earned = data.awards.filter((a) => a.count > 0).length
  const next = nextAward(data.awards)
  return (
    <View className="flex-1" style={{ backgroundColor: DARK }}>
      <NavBar leftLabel="Score" onLeftPress={onBack} title="Trophy Room" />
      <ScrollView className="flex-1" contentContainerClassName="px-4 pb-12 pt-3">
        {next?.progress ? (
          <Pressable onPress={() => setOpen(next)} className="mb-2 flex-row items-center rounded-3xl p-4" style={{ backgroundColor: CARD, borderWidth: 2, borderColor: LINE }}>
            <AwardIcon award={{ ...next, count: 1 }} size={104} float onDark />
            <View className="ml-3 flex-1">
              <Text style={{ color: '#F3E33F', fontSize: 11, letterSpacing: 1.2, fontFamily: 'Mulish_800ExtraBold' }}>⚡ HAATH MA J CHHE</Text>
              <Text className="font-display text-[26px] uppercase leading-[27px] text-white">{next.label}</Text>
              <Text style={{ color: '#cfc8e0' }} className="mt-1 text-[13px] font-bold">
                <Text style={{ color: '#F3E33F' }} className="font-extrabold">{next.progress.done}</Text> / {next.progress.target}
              </Text>
              <View className="mt-2">
                <DarkBar share={next.progress.done / next.progress.target} />
              </View>
              {next.tier ? (
                <View className="mt-2 self-start rounded-full px-2.5 py-0.5" style={{ backgroundColor: TIER[next.tier].border }}>
                  <Text className="text-[11px] font-extrabold text-ink">{TIER[next.tier].name}{next.holders === 0 ? ' · koi pase nathi' : ` · ${next.holders} pase`}</Text>
                </View>
              ) : null}
            </View>
          </Pressable>
        ) : null}
        <Text style={{ color: '#9d94b5' }} className="mb-1 mt-2 text-[13px] font-bold">
          {earned} jeetya · {data.awards.length - earned} baki · trophy par click karo
        </Text>
        {GROUPS.map((g) => {
          const list = data.awards.filter((a) => a.group === g.key)
          if (!list.length) return null
          // Earned first, then the closest to done.
          const sorted = [...list].sort((a, b) => (b.count > 0 ? 1 : 0) - (a.count > 0 ? 1 : 0))
          return (
            <View key={g.key} className="mt-4">
              <View className="mb-1.5 flex-row items-baseline justify-between px-1">
                <Text className="font-display text-[19px] uppercase text-white">{g.title}</Text>
                <Text style={{ color: '#9d94b5' }} className="text-[12px] font-bold">
                  {list.filter((a) => a.count > 0).length} / {list.length}
                </Text>
              </View>
              <View className="flex-row flex-wrap">
                {(g.key === 'special' ? sorted : list).map((a) => (
                  <TrophyTile key={a.key} award={a} onPress={() => setOpen(a)} />
                ))}
              </View>
            </View>
          )
        })}
      </ScrollView>
      <AwardSheet award={open} ofWorkers={data.ofWorkers} onClose={() => setOpen(null)} />
    </View>
  )
}
