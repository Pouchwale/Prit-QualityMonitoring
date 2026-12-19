import React, { useEffect, useRef, useState } from 'react'
import { Animated, Easing, Modal, Pressable, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Text } from './ui/Text'
import type { MyAwards, StreakDayState } from '../types'

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/** One day's circle: orange tick when kept, a cross when broken, a dim tick otherwise. */
const DAY: Record<StreakDayState, { bg: string; mark: string; color: string }> = {
  kept: { bg: '#FF8A3D', mark: '✓', color: '#111111' },
  broken: { bg: '#3a2a2a', mark: '✕', color: '#FF6B6B' },
  pause: { bg: '#2a2420', mark: '⏸', color: '#8a7a68' },
  today: { bg: '#2a2420', mark: '✓', color: '#8a7a68' },
  future: { bg: '#2a2420', mark: '✓', color: '#5a4e42' }
}

const useNative = true

/**
 * Full-screen streak screen, shown once each time the worker's streak goes up (HomeScreen): the
 * flame with the number, this week's days and one Continue button.
 *
 * Motion: the flame pops in and then flickers (sways and breathes) for as long as the screen is
 * open, with soft rays turning behind it; the number counts up from the old streak and lands with a
 * bounce; the week's days pop in one after another; today's circle pulses; Continue rises last.
 */
export const StreakCelebration: React.FC<{ data: MyAwards; onClose: () => void }> = ({ data, onClose }) => {
  const insets = useSafeAreaInsets()
  const { current, best } = data.streak
  const week = data.streak.week

  const pop = useRef(new Animated.Value(0)).current
  const flicker = useRef(new Animated.Value(0)).current
  const rays = useRef(new Animated.Value(0)).current
  const numPop = useRef(new Animated.Value(0)).current
  const pulse = useRef(new Animated.Value(0)).current
  const days = useRef(week.map(() => new Animated.Value(0))).current
  const rise = useRef(new Animated.Value(0)).current
  const [shown, setShown] = useState(Math.max(0, current - 1))

  useEffect(() => {
    const loops = [
      Animated.loop(
        Animated.sequence([
          Animated.timing(flicker, { toValue: 1, duration: 650, easing: Easing.inOut(Easing.sin), useNativeDriver: useNative }),
          Animated.timing(flicker, { toValue: 0, duration: 650, easing: Easing.inOut(Easing.sin), useNativeDriver: useNative })
        ])
      ),
      Animated.loop(Animated.timing(rays, { toValue: 1, duration: 14000, easing: Easing.linear, useNativeDriver: useNative })),
      Animated.loop(
        Animated.sequence([
          Animated.timing(pulse, { toValue: 1, duration: 700, easing: Easing.out(Easing.quad), useNativeDriver: useNative }),
          Animated.timing(pulse, { toValue: 0, duration: 700, easing: Easing.in(Easing.quad), useNativeDriver: useNative })
        ])
      )
    ]
    Animated.sequence([
      Animated.spring(pop, { toValue: 1, friction: 4, tension: 70, useNativeDriver: useNative }),
      Animated.stagger(90, days.map((d) => Animated.spring(d, { toValue: 1, friction: 5, tension: 120, useNativeDriver: useNative }))),
      Animated.timing(rise, { toValue: 1, duration: 350, easing: Easing.out(Easing.cubic), useNativeDriver: useNative })
    ]).start()
    loops.forEach((l) => l.start())
    // The number ticks up to the new streak (one step for a big jump would feel slow: at most ~12 ticks).
    const from = Math.max(0, current - 1)
    const step = Math.max(1, Math.ceil((current - from) / 12))
    let n = from
    let ticker: ReturnType<typeof setTimeout> | undefined
    const timer = setTimeout(function tick() {
      n = Math.min(current, n + step)
      setShown(n)
      if (n >= current) {
        numPop.setValue(0)
        Animated.spring(numPop, { toValue: 1, friction: 3, tension: 140, useNativeDriver: useNative }).start()
      } else ticker = setTimeout(tick, 120)
    }, 450)
    return () => {
      loops.forEach((l) => l.stop())
      clearTimeout(timer)
      if (ticker) clearTimeout(ticker)
    }
  }, [current, days, flicker, numPop, pop, pulse, rays, rise])

  const line =
    current === 1
      ? 'Every 100-day streak\nstarted with Day 1.'
      : current >= best && current > 1
        ? `Well done! This is your longest streak.\nDo all your checks on time today too.`
        : `Well done! Do all your checks on time today\nand your streak will be ${current + 1} tomorrow.`

  const flameStyle = {
    opacity: pop,
    transform: [
      { scale: pop.interpolate({ inputRange: [0, 1], outputRange: [0.3, 1] }) },
      { scaleY: flicker.interpolate({ inputRange: [0, 1], outputRange: [1, 1.07] }) },
      { scaleX: flicker.interpolate({ inputRange: [0, 1], outputRange: [1, 0.96] }) },
      { rotate: flicker.interpolate({ inputRange: [0, 1], outputRange: ['-3deg', '3deg'] }) }
    ]
  }
  const numStyle = {
    transform: [{ scale: numPop.interpolate({ inputRange: [0, 1], outputRange: [1.35, 1] }) }]
  }

  return (
    <Modal visible animationType="fade" transparent={false} onRequestClose={onClose} statusBarTranslucent>
      <View style={{ flex: 1, backgroundColor: '#0d0a08', paddingTop: insets.top + 24, paddingBottom: insets.bottom + 20 }} className="px-6">
        <View className="flex-1 items-center justify-center">
          <View style={{ width: 240, height: 240, alignItems: 'center', justifyContent: 'center' }}>
            {/* Soft rays turning slowly behind the flame. */}
            <Animated.View
              pointerEvents="none"
              style={{
                position: 'absolute',
                width: 420,
                height: 420,
                alignItems: 'center',
                justifyContent: 'center',
                opacity: pop.interpolate({ inputRange: [0, 1], outputRange: [0, 0.55] }),
                transform: [{ rotate: rays.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] }) }]
              }}
            >
              {Array.from({ length: 8 }, (_, i) => (
                <View
                  key={i}
                  style={{ position: 'absolute', width: 70, height: 420, backgroundColor: '#3a2614', opacity: 0.5, transform: [{ rotate: `${i * 22.5}deg` }] }}
                />
              ))}
            </Animated.View>
            <Animated.View style={[{ alignItems: 'center', justifyContent: 'center' }, flameStyle]}>
              <Text style={{ fontSize: 170, lineHeight: 200 }}>🔥</Text>
            </Animated.View>
            <Animated.Text
              style={[
                {
                  position: 'absolute',
                  bottom: 30,
                  fontFamily: 'Mada_900Black',
                  fontSize: shown > 99 ? 72 : 96,
                  lineHeight: 100,
                  color: '#FFF6D6',
                  textShadowColor: '#111111',
                  textShadowOffset: { width: 3, height: 3 },
                  textShadowRadius: 1,
                  opacity: pop
                },
                numStyle
              ]}
            >
              {shown}
            </Animated.Text>
          </View>
          <Animated.Text
            style={{ marginTop: 4, fontFamily: 'Mada_900Black', fontSize: 34, textTransform: 'uppercase', color: '#E8D5B5', opacity: pop }}
          >
            Day Streak
          </Animated.Text>

          <View className="mt-8 w-full flex-row justify-between">
            {week.map((d, i) => {
              const look = DAY[d.state]
              const day = new Date(`${d.date}T00:00:00Z`).getUTCDay()
              const isToday = d.date === data.streak.today.date
              const v = days[i]
              return (
                <Animated.View
                  key={d.date}
                  className="items-center"
                  style={{ opacity: v, transform: [{ scale: v.interpolate({ inputRange: [0, 1], outputRange: [0.2, 1] }) }] }}
                >
                  <Text className="text-[14px] font-extrabold" style={{ color: isToday ? '#FFF6D6' : '#B08A5E' }}>
                    {DAY_NAMES[day]}
                  </Text>
                  <View className="mt-2 h-[40px] w-[40px] items-center justify-center">
                    {isToday && (
                      <Animated.View
                        style={{
                          position: 'absolute',
                          width: 40,
                          height: 40,
                          borderRadius: 20,
                          borderWidth: 2,
                          borderColor: '#FFB547',
                          opacity: pulse.interpolate({ inputRange: [0, 1], outputRange: [0.9, 0] }),
                          transform: [{ scale: pulse.interpolate({ inputRange: [0, 1], outputRange: [1, 1.45] }) }]
                        }}
                      />
                    )}
                    <View className="h-[40px] w-[40px] items-center justify-center rounded-full" style={{ backgroundColor: look.bg }}>
                      <Text style={{ fontSize: 17, color: look.color, fontFamily: 'Mulish_800ExtraBold' }}>{look.mark}</Text>
                    </View>
                  </View>
                </Animated.View>
              )
            })}
          </View>

          <Animated.View style={{ opacity: rise, transform: [{ translateY: rise.interpolate({ inputRange: [0, 1], outputRange: [16, 0] }) }] }}>
            <Text className="mt-8 text-center text-[17px] font-extrabold leading-[24px]" style={{ color: '#E8E1D6' }}>
              {line}
            </Text>
            <Text className="mt-3 text-center text-[13px] font-bold" style={{ color: '#8a7a68' }}>
              Best: {best} days · {data.rule.maxMissed} or fewer missed each day
            </Text>
          </Animated.View>
        </View>

        <Animated.View style={{ opacity: rise, transform: [{ translateY: rise.interpolate({ inputRange: [0, 1], outputRange: [30, 0] }) }] }}>
          <Pressable
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel="Continue"
            className="items-center rounded-full py-4 active:opacity-90"
            style={{ backgroundColor: '#FFB547' }}
          >
            <Text className="text-[19px] font-extrabold" style={{ color: '#2a1a08' }}>
              Continue
            </Text>
          </Pressable>
        </Animated.View>
      </View>
    </Modal>
  )
}
