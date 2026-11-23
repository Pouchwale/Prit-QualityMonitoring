import React from 'react'
import { View, Pressable } from 'react-native'
import { Text } from './Text'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Icon, type IconName } from './Icon'

interface Tab<T extends string> {
  key: T
  label: string
  /** Outline icon; the filled variant (name without "-outline") is shown when active. */
  icon?: IconName
  /** Shown as the big round button that rises above the bar. */
  featured?: boolean
}

interface Props<T extends string> {
  tabs: Tab<T>[]
  active: T
  onChange: (key: T) => void
}

const filled = (name: IconName) => name.replace(/-outline$/, '') as IconName

/** How far a featured button rises above the bar. */
const RAISE = 20
const BAR_HEIGHT = 58

/**
 * Bottom tab bar: icon over label, the active tab in the accent colour. A featured tab is a big round
 * button in the exact centre, with the other tabs sharing the space on each side. The row is pulled up
 * by RAISE so the raised part stays tappable on Android; the empty strip beside it lets touches through.
 */
export const TabBar = <T extends string>({ tabs, active, onChange }: Props<T>) => {
  const insets = useSafeAreaInsets()
  const featuredAt = tabs.findIndex((t) => t.featured)
  const featured = featuredAt < 0 ? null : tabs[featuredAt]
  const raise = featured ? RAISE : 0
  const left = featured ? tabs.slice(0, featuredAt) : tabs
  const right = featured ? tabs.slice(featuredAt + 1) : []

  const plainTab = (tab: Tab<T>) => {
    const isActive = tab.key === active
    return (
      <Pressable
        key={tab.key}
        onPress={() => onChange(tab.key)}
        accessibilityRole="tab"
        accessibilityLabel={tab.label}
        accessibilityState={{ selected: isActive }}
        className="flex-1 items-center justify-center pt-1 active:opacity-60"
        style={{ height: BAR_HEIGHT }}
      >
        {tab.icon ? (
          <View className={`h-7 w-12 items-center justify-center rounded-full border-2 ${isActive ? 'border-ink bg-pw-yellow' : 'border-transparent'}`}>
            <Icon name={isActive ? filled(tab.icon) : tab.icon} size={20} color={isActive ? 'ink' : 'muted'} />
          </View>
        ) : null}
        <Text className={`text-[12px] ${isActive ? 'font-extrabold text-ink' : 'font-semibold text-ink-muted'}`} numberOfLines={1}>
          {tab.label}
        </Text>
      </Pressable>
    )
  }

  return (
    <View
      className="flex-row"
      style={{ marginTop: -raise, paddingBottom: Math.max(insets.bottom, 4), pointerEvents: 'box-none' }}
      accessibilityRole="tablist"
    >
      <View className="absolute bottom-0 left-0 right-0 border-t-2 border-ink bg-surface" style={{ top: raise, pointerEvents: 'none' }} />
      <View className="flex-1 flex-row" style={{ marginTop: raise }}>
        {left.map(plainTab)}
      </View>
      {featured ? (
        <>
          <Pressable
            onPress={() => onChange(featured.key)}
            accessibilityRole="tab"
            accessibilityLabel={featured.label}
            accessibilityState={{ selected: featured.key === active }}
            className="w-[72px] items-center active:opacity-80"
            style={{ height: BAR_HEIGHT + raise }}
          >
            <View className="h-[60px] w-[60px] items-center justify-center rounded-full stamp-btn bg-pw-pink">
              {featured.icon ? <Icon name={featured.key === active ? filled(featured.icon) : featured.icon} size={28} color="ink" /> : null}
            </View>
            <Text className={`text-[12px] font-extrabold leading-[16px] ${featured.key === active ? 'text-accent' : 'text-ink'}`} numberOfLines={1}>
              {featured.label}
            </Text>
          </Pressable>
          <View className="flex-1 flex-row" style={{ marginTop: raise }}>
            {right.map(plainTab)}
          </View>
        </>
      ) : null}
    </View>
  )
}
