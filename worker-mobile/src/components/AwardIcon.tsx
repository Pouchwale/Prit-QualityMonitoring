import React, { useEffect, useRef } from 'react'
import { Animated, Easing, Image, View } from 'react-native'
import { Text } from './ui/Text'
import { AwardBadge } from './AwardBadge'
import type { Award } from '../types'

/** The Khas pictures (trophies, pouches, podium), drawn once as PNG so the update needs no new APK. */
const ICONS: Record<string, number> = {
  'trophy-week': require('../../assets/awards/trophy-week.png'),
  'trophy-month': require('../../assets/awards/trophy-month.png'),
  podium: require('../../assets/awards/podium.png'),
  'pouch-king': require('../../assets/awards/pouch-king.png'),
  'pouch-hero': require('../../assets/awards/pouch-hero.png'),
  'pouch-diamond': require('../../assets/awards/pouch-diamond.png'),
  'pouch-time': require('../../assets/awards/pouch-time.png'),
  'pouch-comeback': require('../../assets/awards/pouch-comeback.png')
}

/** A slow up-and-down float, for earned trophies. */
export function useFloat(on: boolean) {
  const v = useRef(new Animated.Value(0)).current
  useEffect(() => {
    if (!on) return
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(v, { toValue: 1, duration: 1300, easing: Easing.inOut(Easing.sin), useNativeDriver: true }),
        Animated.timing(v, { toValue: 0, duration: 1300, easing: Easing.inOut(Easing.sin), useNativeDriver: true })
      ])
    )
    loop.start()
    return () => loop.stop()
  }, [on, v])
  return { transform: [{ translateY: v.interpolate({ inputRange: [0, 1], outputRange: [0, -6] }) }] }
}

/**
 * An award's picture: the Khas trophy / pouch PNG, or the drawn badge for streak and perfect awards.
 * Not earned yet: a dark shadow of it with a lock. `size` is the height.
 */
export const AwardIcon: React.FC<{ award: Award; size: number; float?: boolean; onDark?: boolean }> = ({ award, size, float = false, onDark = false }) => {
  const locked = award.count === 0
  const style = useFloat(float && !locked)
  const src = award.icon ? ICONS[award.icon] : undefined
  if (!src) {
    return (
      <Animated.View style={style}>
        <AwardBadge shape={award.shape} color={onDark && award.color === '#111111' ? '#FFFFFF' : award.color} text={award.text} small={award.small} locked={locked} size={size * 0.82} />
      </Animated.View>
    )
  }
  const w = size * (336 / 408)
  return (
    <Animated.View style={[{ width: w, height: size, alignItems: 'center', justifyContent: 'center' }, style]}>
      <Image source={src} style={{ width: w, height: size, ...(locked ? { tintColor: '#3b3150' } : null) }} resizeMode="contain" />
      {locked ? (
        <View style={{ position: 'absolute', top: size * 0.42 }}>
          <Text style={{ fontSize: Math.max(14, size * 0.22) }}>🔒</Text>
        </View>
      ) : null}
    </Animated.View>
  )
}

/** The Trophy Room colours of each level. */
export const TIER: Record<string, { name: string; border: string; glow: string; text: string }> = {
  legend: { name: 'LEGEND', border: '#FE4587', glow: '#5c1b3b', text: '#FE4587' },
  gold: { name: 'GOLD', border: '#F3E33F', glow: '#4a3f12', text: '#F3E33F' },
  silver: { name: 'SILVER', border: '#9fb0c3', glow: '#2a2d3c', text: '#c9d3df' }
}

/** The award closest to done that is not earned yet (Khas first when equally close). */
export function nextAward(awards: Award[]): Award | null {
  const open = awards.filter((a) => a.count === 0 && a.progress && a.progress.target > 0)
  if (!open.length) return null
  const share = (a: Award) => a.progress!.done / a.progress!.target
  return open.sort((a, b) => share(b) - share(a) || (b.icon ? 1 : 0) - (a.icon ? 1 : 0))[0]
}
