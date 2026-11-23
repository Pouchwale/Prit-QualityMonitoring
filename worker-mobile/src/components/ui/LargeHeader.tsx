import React from 'react'
import { View } from 'react-native'
import { Text } from './Text'

interface Props {
  eyebrow?: string
  title: string
  subtitle?: string
  /** Replaces the subtitle line, e.g. an icon plus text. */
  children?: React.ReactNode
  /** Beside the title, e.g. the Today's score card. */
  right?: React.ReactNode
}

/** PouchWale yellow band with an ALL CAPS title at the top of a tab screen. */
export const LargeHeader: React.FC<Props> = ({ eyebrow, title, subtitle, children, right }) => (
  <View className="-mx-5 mb-5 flex-row items-center border-b-2 border-ink bg-pw-yellow px-5 pb-5 pt-3">
    <View className="flex-1">
      {eyebrow ? <Text className="text-[14px] font-extrabold text-ink">{eyebrow}</Text> : null}
      <Text className="mt-0.5 font-display text-[36px] uppercase leading-[38px] text-ink" accessibilityRole="header">
        {title}
      </Text>
      {subtitle ? <Text className="mt-1 text-[15px] font-semibold text-ink-secondary">{subtitle}</Text> : null}
      {children}
    </View>
    {right}
  </View>
)
