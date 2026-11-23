import React from 'react'
import { View } from 'react-native'
import { Text } from './Text'

interface Props {
  title: string
  detail?: string
  className?: string
  /** "large" for a screen's main groups (e.g. "Due now"), default for grouped-list captions. */
  size?: 'default' | 'large'
}

/** Sentence-case heading above a grouped list. */
export const SectionHeader: React.FC<Props> = ({ title, detail, className = '', size = 'default' }) => (
  <View className={`mb-2 flex-row items-baseline justify-between ${size === 'large' ? 'px-1' : 'px-4'} ${className}`}>
    <Text
      className={size === 'large' ? 'font-display text-[24px] uppercase leading-[26px] text-ink' : 'text-[13px] font-extrabold uppercase tracking-[0.5px] text-ink'}
      accessibilityRole="header"
    >
      {title}
    </Text>
    {detail ? <Text className="text-[15px] text-ink-muted">{detail}</Text> : null}
  </View>
)
