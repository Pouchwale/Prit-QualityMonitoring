import React from 'react'
import { View, type ViewStyle } from 'react-native'
import { Text } from './ui/Text'
import type { AwardShape } from '../types'

const INK = '#111111'
const LOCK_FILL = '#EDEDF0'
const LOCK_INK = '#A3A3AB'

interface Props {
  shape: AwardShape
  color: string
  text: string
  small?: string
  /** Not earned yet: drawn in grey. */
  locked?: boolean
  /** Width of the badge; everything scales with it. */
  size?: number
}

/** Dark fills get white text, light ones ink. */
const textOn = (fill: string) => (['#111111', '#FF561D', '#DB3E0B', '#FE4587', '#149EDA'].includes(fill.toUpperCase()) ? '#FFFFFF' : INK)

/**
 * One award badge, drawn with plain views (no SVG in this build): each kind of award has its own
 * shape so it is told apart at a glance. Flame = streak, star = perfect, hexagon = month challenge,
 * ribbon medal = #1 rank, stand-up pouch = checks done.
 */
export const AwardBadge: React.FC<Props> = ({ shape, color, text, small, locked, size = 64 }) => {
  const s = size
  const fill = locked ? LOCK_FILL : color
  const ink = locked ? LOCK_INK : INK
  const fg = locked ? LOCK_INK : textOn(color)
  const big = Math.round(s * (text.length > 2 ? 0.27 : 0.36))
  const label = (
    <View style={{ alignItems: 'center' }} pointerEvents="none">
      <Text style={{ fontFamily: 'Mada_900Black', fontSize: big, lineHeight: big * 1.05, color: fg }}>{text}</Text>
      {small ? <Text style={{ fontFamily: 'Mulish_800ExtraBold', fontSize: Math.max(7, s * 0.12), letterSpacing: 0.5, color: fg, marginTop: -2 }}>{small}</Text> : null}
    </View>
  )
  const box: ViewStyle = { width: s, height: s * 1.12, alignItems: 'center', justifyContent: 'center' }
  const center: ViewStyle = { position: 'absolute', alignItems: 'center', justifyContent: 'center' }

  if (shape === 'flame') {
    // A teardrop: a square with three round corners, turned so the sharp corner points up.
    const d = s * 0.74
    const drop = (bg: string, dx: number, dy: number, border = 0): ViewStyle => ({
      position: 'absolute',
      width: d,
      height: d,
      top: s * 0.26 + dy,
      left: (s - d) / 2 + dx,
      backgroundColor: bg,
      borderColor: ink,
      borderWidth: border,
      borderRadius: d / 2,
      borderTopLeftRadius: s * 0.06,
      transform: [{ rotate: '45deg' }]
    })
    return (
      <View style={box}>
        {locked ? null : <View style={drop(INK, 3, 3)} />}
        <View style={drop(fill, 0, 0, 2)} />
        <View style={[center, { top: s * 0.36, left: 0, right: 0 }]}>{label}</View>
      </View>
    )
  }

  if (shape === 'star' || shape === 'hex') {
    // Star: two squares at 0° and 45°. Hexagon: three bars at 0°, 60° and 120°. An ink copy a little
    // larger behind the colour gives the outline.
    const turns = shape === 'star' ? ['0deg', '45deg'] : ['0deg', '60deg', '120deg']
    const w = shape === 'star' ? s * 0.7 : s * 0.94
    const h = shape === 'star' ? w : w * 0.577
    const layer = (bg: string, grow: number, dx = 0, dy = 0) =>
      turns.map((r) => (
        <View
          key={`${bg}${grow}${dx}${r}`}
          style={{
            position: 'absolute',
            width: w + grow,
            height: h + grow,
            left: (s - w - grow) / 2 + dx,
            top: (s * 1.12 - h - grow) / 2 + dy,
            backgroundColor: bg,
            borderRadius: shape === 'star' ? 3 : 1,
            transform: [{ rotate: r }]
          }}
        />
      ))
    return (
      <View style={box}>
        {locked ? null : layer(INK, 5, 3, 3)}
        {layer(ink, 5)}
        {layer(fill, 0)}
        <View style={[center, { top: 0, left: 0, right: 0, bottom: 0 }]}>{label}</View>
      </View>
    )
  }

  if (shape === 'medal') {
    const coin = s * 0.74
    const ribbon = (left: boolean, bg: string): ViewStyle => ({
      position: 'absolute',
      top: 0,
      width: s * 0.24,
      height: s * 0.5,
      left: left ? s * 0.22 : undefined,
      right: left ? undefined : s * 0.22,
      backgroundColor: bg,
      borderColor: ink,
      borderWidth: 2,
      transform: [{ skewX: left ? '14deg' : '-14deg' }]
    })
    return (
      <View style={box}>
        <View style={ribbon(true, locked ? LOCK_FILL : '#FE4587')} />
        <View style={ribbon(false, locked ? LOCK_FILL : '#149EDA')} />
        <View
          style={{
            position: 'absolute',
            bottom: 0,
            width: coin,
            height: coin,
            borderRadius: coin / 2,
            backgroundColor: fill,
            borderColor: ink,
            borderWidth: 2,
            borderRightWidth: locked ? 2 : 4,
            borderBottomWidth: locked ? 2 : 4,
            alignItems: 'center',
            justifyContent: 'center'
          }}
        >
          <View style={{ width: coin * 0.74, height: coin * 0.74, borderRadius: coin, borderWidth: 2, borderStyle: 'dashed', borderColor: locked ? LOCK_INK : 'rgba(17,17,17,0.45)', alignItems: 'center', justifyContent: 'center' }}>
            {label}
          </View>
        </View>
      </View>
    )
  }

  // pouch: a stand-up pouch with its zipper line and tear notch
  return (
    <View style={box}>
      <View
        style={{
          width: s * 0.78,
          height: s * 1.04,
          backgroundColor: fill,
          borderColor: ink,
          borderWidth: 2,
          borderRightWidth: locked ? 2 : 4,
          borderBottomWidth: locked ? 2 : 4,
          borderTopLeftRadius: 6,
          borderTopRightRadius: 6,
          borderBottomLeftRadius: s * 0.2,
          borderBottomRightRadius: s * 0.2,
          alignItems: 'center',
          justifyContent: 'center',
          paddingTop: s * 0.12
        }}
      >
        <View style={{ position: 'absolute', top: s * 0.14, left: 4, right: 4, borderTopWidth: 2, borderStyle: 'dashed', borderColor: ink }} />
        <View style={{ position: 'absolute', top: s * 0.03, right: -6, width: 9, height: 9, borderRadius: 5, backgroundColor: '#FFFFFF', borderLeftWidth: 2, borderColor: ink }} />
        {label}
      </View>
    </View>
  )
}
