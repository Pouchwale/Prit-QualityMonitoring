import React from 'react'
import Ionicons from '@expo/vector-icons/Ionicons'

/** Any Ionicons glyph name, e.g. "camera-outline". */
export type IconName = React.ComponentProps<typeof Ionicons>['name']

/** Icon colours, matching the worker tokens in tailwind.config.js. */
export const ICON_COLOR = {
  ink: '#111111',
  secondary: '#2E2E2E',
  muted: '#4A4A4A',
  faint: '#5F5F5F',
  accent: '#D52A6C',
  white: '#FFFFFF',
  success: '#047857',
  due: '#0B6A94',
  missed: '#B92F06',
  exception: '#6B5F00',
  failed: '#B92F06'
} as const

export type IconColor = keyof typeof ICON_COLOR

/** Decorative icon. Hidden from screen readers — the surrounding control carries the name. */
export const Icon: React.FC<{ name: IconName; size?: number; color?: IconColor | (string & {}) }> = ({
  name,
  size = 20,
  color = 'ink'
}) => (
  <Ionicons
    name={name}
    size={size}
    color={ICON_COLOR[color as IconColor] ?? color}
    accessible={false}
    accessibilityElementsHidden
    importantForAccessibility="no-hide-descendants"
    aria-hidden
  />
)
