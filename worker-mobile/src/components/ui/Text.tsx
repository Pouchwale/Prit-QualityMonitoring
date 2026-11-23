import React, { createContext, forwardRef, useContext } from 'react'
import { Text as RNText, type TextProps } from 'react-native'

const HAS_FONT = /(^|\s)font-(normal|medium|semibold|bold|extrabold|black|display|body|mono)(\s|$)/
const InsideText = createContext(false)

/**
 * React Native text in the PouchWale body font (Mulish). A font-* class picks another weight or Mada;
 * text nested inside another Text inherits its parent's font.
 */
export const Text = forwardRef<RNText, TextProps & { className?: string }>(({ className = '', children, ...props }, ref) => {
  const nested = useContext(InsideText)
  const font = nested || HAS_FONT.test(className) ? '' : 'font-body '
  return (
    <RNText ref={ref} className={`${font}${className}`} {...props}>
      <InsideText.Provider value>{children}</InsideText.Provider>
    </RNText>
  )
})

Text.displayName = 'Text'

export type Text = RNText
