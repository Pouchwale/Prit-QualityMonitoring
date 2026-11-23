import React from 'react'
import { ActivityIndicator, Pressable, View } from 'react-native'
import { Text } from './Text'
import { Icon, ICON_COLOR, type IconName } from './Icon'

/**
 * PouchWale pills with an ink stamp edge.
 * primary   pink, one per screen
 * tinted    yellow (secondary action)
 * secondary white
 * plain     accent text only (tertiary)
 * destructive orange; warning / warningOutline yellow.
 */
type Variant = 'primary' | 'tinted' | 'secondary' | 'plain' | 'destructive' | 'warning' | 'warningOutline'

const CONTAINER: Record<Variant, string> = {
  primary: 'stamp-btn bg-pw-pink active:bg-pw-pink-shade',
  tinted: 'stamp-btn bg-pw-yellow active:bg-pw-yellow-shade',
  secondary: 'stamp-btn bg-surface active:bg-subtle',
  plain: 'bg-transparent active:opacity-60',
  destructive: 'stamp-btn bg-pw-orange active:bg-pw-orange-shade',
  warning: 'stamp-btn bg-pw-yellow active:bg-pw-yellow-shade',
  warningOutline: 'stamp-btn bg-surface active:bg-subtle'
}

const LABEL: Record<Variant, string> = {
  primary: 'text-ink',
  tinted: 'text-ink',
  secondary: 'text-ink',
  plain: 'text-accent',
  destructive: 'text-ink',
  warning: 'text-ink',
  warningOutline: 'text-ink'
}

const TINT: Record<Variant, string> = {
  primary: ICON_COLOR.ink,
  tinted: ICON_COLOR.ink,
  secondary: ICON_COLOR.ink,
  plain: ICON_COLOR.accent,
  destructive: ICON_COLOR.ink,
  warning: ICON_COLOR.ink,
  warningOutline: ICON_COLOR.ink
}

interface Props {
  label: string
  onPress: () => void
  /** Screen-reader name when the visible label needs more context, e.g. which check type. */
  accessibilityLabel?: string
  variant?: Variant
  loading?: boolean
  disabled?: boolean
  /** Optional leading icon (Ionicons outline). */
  icon?: IconName
  /** "compact" is 48 tall for secondary actions; default is 52. */
  size?: 'default' | 'compact'
  className?: string
}

export const Button: React.FC<Props> = ({
  label,
  onPress,
  accessibilityLabel,
  variant = 'primary',
  loading = false,
  disabled = false,
  icon,
  size = 'default',
  className = ''
}) => (
  <Pressable
    onPress={onPress}
    disabled={disabled || loading}
    accessibilityRole="button"
    accessibilityLabel={accessibilityLabel ?? label}
    accessibilityState={{ disabled: disabled || loading, busy: loading }}
    className={`${size === 'compact' ? 'h-12' : 'h-[52px]'} flex-row items-center justify-center rounded-full px-5 active:scale-[0.98] ${CONTAINER[variant]} ${disabled ? 'opacity-40' : ''} ${className}`}
  >
    {loading ? (
      <View className="mr-2">
        <ActivityIndicator color={TINT[variant]} />
      </View>
    ) : icon ? (
      <View className="mr-2">
        <Icon name={icon} size={20} color={TINT[variant]} />
      </View>
    ) : null}
    <Text className={`text-[15px] font-extrabold uppercase tracking-[0.6px] ${LABEL[variant]}`} numberOfLines={1}>
      {label}
    </Text>
  </Pressable>
)
