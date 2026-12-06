import React, { forwardRef, useState } from 'react'
import { View, TextInput, TextInputProps, Platform } from 'react-native'
import { Text } from './Text'
import { useRevealInput } from '../../utils/keyboard'

interface Props extends Omit<TextInputProps, 'className'> {
  suffix?: string | null
  multiline?: boolean
  /** Draws the field in the "still needed" colour. */
  invalid?: boolean
  /** "filled" (grey) inside a white group; "outlined" (white with a hairline) on the grey page. */
  variant?: 'filled' | 'outlined'
  className?: string
  /** A button at the right end of the field, e.g. show / hide the password. */
  accessory?: React.ReactNode
}

export const PLACEHOLDER_COLOR = '#5F5F5F' // ink-faint
/** The text the worker types, and the caret, so both are legible on every Android theme. */
export const INK = '#111111'
export const ACCENT = '#D52A6C'

/** Large input used across the worker app: grey fill, accent outline while typing. */
export const TextField = forwardRef<TextInput, Props>(
  ({ suffix, multiline, invalid = false, variant = 'filled', className = '', accessory, onFocus, onBlur, ...props }, ref) => {
    const [focused, setFocused] = useState(false)
    const reveal = useRevealInput()
    const frame = invalid ? 'border-missed bg-surface' : focused ? 'border-pw-pink bg-surface' : 'border-ink bg-surface'

    return (
      <View
        className={`flex-row rounded-xl border px-4 ${frame} ${multiline ? 'min-h-[104px] items-start py-3' : 'h-[52px] items-center'} ${className}`}
      >
        <TextInput
          ref={ref}
          placeholderTextColor={PLACEHOLDER_COLOR}
          // Android otherwise draws the caret in the platform accent, which can vanish on the grey fill.
          cursorColor={ACCENT}
          selectionColor={ACCENT}
          multiline={multiline}
          textAlignVertical={multiline ? 'top' : 'center'}
          className={`flex-1 font-body text-[17px] text-ink ${multiline ? 'min-h-[80px] py-0' : 'h-full py-0'}`}
          // The browser focus ring is replaced by the accent border.
          style={Platform.OS === 'web' ? ({ outlineStyle: 'none', color: INK } as object) : { color: INK }}
          onFocus={(e) => {
            setFocused(true)
            // Scroll this field above the keyboard, whatever screen or sheet it sits in.
            reveal?.()
            onFocus?.(e)
          }}
          onBlur={(e) => {
            setFocused(false)
            onBlur?.(e)
          }}
          {...props}
        />
        {suffix ? <Text className="ml-2 text-[17px] text-ink-muted">{suffix}</Text> : null}
        {accessory}
      </View>
    )
  }
)

TextField.displayName = 'TextField'
