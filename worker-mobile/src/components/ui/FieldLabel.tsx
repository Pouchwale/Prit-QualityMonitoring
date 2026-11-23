import React from 'react'
import { View } from 'react-native'
import { Text } from './Text'

interface Props {
  label: string
  required?: boolean
  hint?: string | null
}

/** Plain label above a form field. Optional fields say so; required ones stay quiet. */
export const FieldLabel: React.FC<Props> = ({ label, required = true, hint }) => (
  <View className="mb-2">
    <View className="flex-row items-baseline">
      <Text className="flex-1 text-[13px] font-extrabold uppercase tracking-[0.5px] text-ink">{label}</Text>
      {!required ? <Text className="text-[13px] text-ink-muted">Optional</Text> : null}
    </View>
    {hint ? <Text className="mt-0.5 text-[13px] text-ink-muted">{hint}</Text> : null}
  </View>
)
