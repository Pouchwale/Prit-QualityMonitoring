import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Animated, AppState, Easing, Modal, Platform, Vibration, View } from 'react-native'
import { Text } from './ui/Text'
import { Button } from './ui/Button'
import { AwardIcon, TIER, nextAward } from './AwardIcon'
import { getMyAwards } from '../services/api'
import { draftStorage } from '../services/storage'
import type { Award } from '../types'

/** Not asked more often than this when the app comes back to the front. */
const CHECK_EVERY_MS = 10 * 60_000
const TIER_ORDER = (a: Award) => (a.tier === 'legend' ? 3 : a.tier === 'gold' ? 2 : a.tier === 'silver' ? 1 : 0)
const RAYS = Array.from({ length: 12 }, (_, i) => i * 30)
const CONFETTI = [
  { top: '8%', left: '12%', bg: '#F3E33F', r: '20deg' },
  { top: '13%', left: '82%', bg: '#149EDA', r: '-30deg' },
  { top: '22%', left: '22%', bg: '#FFFFFF', r: '60deg' },
  { top: '18%', left: '66%', bg: '#FF561D', r: '10deg' },
  { top: '74%', left: '8%', bg: '#F3E33F', r: '-50deg' },
  { top: '80%', left: '88%', bg: '#FFFFFF', r: '35deg' },
  { top: '88%', left: '40%', bg: '#149EDA', r: '-15deg' }
] as const

/**
 * "Navu award malyu": a full-screen popup when the worker has earned an award since they last saw
 * their awards on this phone (counts kept per worker on the phone). The newest one is shown; any
 * others are named under it. Closing it marks them all as seen.
 */
export const NewAwardPopup: React.FC<{ userId: string; enabled: boolean }> = ({ userId, enabled }) => {
  const [award, setAward] = useState<{ newest: Award; others: number; save: string; next: Award | null; ofWorkers: number } | null>(null)
  const lastCheck = useRef(0)
  const storeKey = `__awards-seen-${userId}`

  const check = useCallback(async () => {
    if (!enabled || Date.now() - lastCheck.current < CHECK_EVERY_MS) return
    lastCheck.current = Date.now()
    try {
      const data = await getMyAwards()
      const saved = await draftStorage.get(storeKey)
      const seen: Record<string, number> = saved ? JSON.parse(saved) : {}
      const counts = Object.fromEntries(data.awards.map((a) => [a.key, a.count]))
      const fresh = data.awards
        .filter((a) => a.count > (seen[a.key] ?? 0))
        // The biggest first (Legend, Gold, Silver, then the rest), the newest among equals.
        .sort((a, b) => TIER_ORDER(b) - TIER_ORDER(a) || (b.lastEarned ?? '').localeCompare(a.lastEarned ?? ''))
      if (!fresh.length) {
        await draftStorage.set(storeKey, JSON.stringify(counts))
        return
      }
      setAward({ newest: fresh[0], others: fresh.length - 1, save: JSON.stringify(counts), next: nextAward(data.awards), ofWorkers: data.ofWorkers })
    } catch {
      // Offline or an older server: asked again later.
      lastCheck.current = 0
    }
  }, [enabled, storeKey])

  useEffect(() => {
    void check()
    const sub = AppState.addEventListener('change', (state) => state === 'active' && void check())
    return () => sub.remove()
  }, [check])

  if (!award) return null
  return <Celebration {...award} onClose={() => {
    void draftStorage.set(storeKey, award.save)
    setAward(null)
  }} />
}

/** The full-screen celebration: turning rays, the trophy, how rare it is and the next goal. */
const Celebration: React.FC<{ newest: Award; others: number; next: Award | null; ofWorkers: number; onClose: () => void }> = ({ newest, others, next, ofWorkers, onClose }) => {
  const spin = useRef(new Animated.Value(0)).current
  const pop = useRef(new Animated.Value(0)).current
  useEffect(() => {
    Vibration.vibrate([0, 90, 70, 160])
    Animated.spring(pop, { toValue: 1, friction: 4, tension: 70, useNativeDriver: true }).start()
    const loop = Animated.loop(Animated.timing(spin, { toValue: 1, duration: 16000, easing: Easing.linear, useNativeDriver: true }))
    loop.start()
    return () => loop.stop()
  }, [pop, spin])
  const tier = newest.tier ? TIER[newest.tier] : null
  const pills = [tier?.name, newest.count > 1 ? `${newest.count}mi vaar` : null, newest.holders <= 3 ? `Fakt ${newest.holders} pase` : `${ofWorkers} ma thi ${newest.holders} pase`].filter(Boolean) as string[]
  return (
    <Modal visible transparent animationType={Platform.OS === 'web' ? 'none' : 'fade'} onRequestClose={onClose} statusBarTranslucent>
      <View className="flex-1 items-center justify-center overflow-hidden px-6" style={{ backgroundColor: '#16121f' }}>
        <Animated.View
          pointerEvents="none"
          style={{ position: 'absolute', width: 900, height: 900, alignItems: 'center', justifyContent: 'center', transform: [{ rotate: spin.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] }) }] }}
        >
          {RAYS.map((r) => (
            <View key={r} style={{ position: 'absolute', width: 70, height: 900, backgroundColor: 'rgba(243,227,63,0.10)', transform: [{ rotate: `${r}deg` }] }} />
          ))}
        </Animated.View>
        {CONFETTI.map((c, i) => (
          <View
            key={i}
            style={{ position: 'absolute', top: c.top, left: c.left, width: 10, height: 16, backgroundColor: c.bg, borderWidth: 2, borderColor: '#111111', transform: [{ rotate: c.r }] }}
          />
        ))}
        <Text style={{ color: '#F3E33F', letterSpacing: 2.5, fontFamily: 'Mulish_800ExtraBold' }} className="text-[13px]">
          {tier ? `🏆 ${tier.name} TROPHY UNLOCK` : '🎉 NAVU AWARD MALYU'}
        </Text>
        <Animated.View style={{ marginTop: 24, transform: [{ scale: pop.interpolate({ inputRange: [0, 1], outputRange: [0.3, 1] }) }] }}>
          <AwardIcon award={newest} size={200} float onDark />
        </Animated.View>
        <Text className="mt-5 text-center font-display text-[42px] uppercase leading-[42px] text-white">{newest.label}</Text>
        <Text style={{ color: '#d7d0e8' }} className="mt-2 text-center text-[15px] font-semibold leading-[21px]">{newest.description}</Text>
        <View className="mt-3 flex-row flex-wrap justify-center gap-2">
          {pills.map((p, i) => (
            <View key={p} className="rounded-full border-2 px-3 py-1" style={{ borderColor: '#FFFFFF', backgroundColor: i === 0 && tier ? tier.border : 'transparent' }}>
              <Text className={`text-[12px] font-extrabold ${i === 0 && tier ? 'text-ink' : 'text-white'}`}>{p}</Text>
            </View>
          ))}
        </View>
        {others > 0 ? <Text style={{ color: '#cfc8e0' }} className="mt-3 text-[13px] font-bold">+ {others} biju award pan malyu: Trophy Room ma juo</Text> : null}
        <View className="mt-6 w-full max-w-[380px]">
          <Button label="Wah! Trophy Room ma muko" variant="warning" onPress={onClose} />
        </View>
        {next?.progress ? (
          <Text style={{ color: '#9d94b5' }} className="mt-3 text-center text-[13px] font-bold">
            Aglu: {next.label} · {next.progress.target - next.progress.done} baki
          </Text>
        ) : null}
      </View>
    </Modal>
  )
}
