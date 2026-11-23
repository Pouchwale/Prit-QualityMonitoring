import React from 'react'
import { View } from 'react-native'
import { Text } from './Text'
import { QualityCheckStatus } from '../../types'

/** The only statuses shown. A check that is not finished yet has no status label. */
const STATUS: Partial<Record<QualityCheckStatus, { label: string; dot: string; text: string }>> = {
  COMPLETED: { label: 'Completed', dot: 'bg-success', text: 'text-success' },
  MISSED: { label: 'Missed', dot: 'bg-missed', text: 'text-missed' },
  EXCEPTION: { label: 'Exception', dot: 'bg-exception', text: 'text-exception' },
  // An approved machine breakdown covered it: not counted, so neutral grey.
  EXCUSED: { label: 'Excused', dot: 'bg-ink-faint', text: 'text-ink-muted' }
}

export const hasStatusLabel = (status: QualityCheckStatus) => STATUS[status] !== undefined

/** Small coloured dot plus coloured text. */
export const StatusLabel: React.FC<{ status: QualityCheckStatus }> = ({ status }) => {
  const s = STATUS[status]
  if (!s) return null

  return (
    <View className="flex-row items-center">
      <View className={`mr-1.5 h-2 w-2 rounded-full ${s.dot}`} />
      <Text className={`text-[13px] font-extrabold uppercase ${s.text}`}>{s.label}</Text>
    </View>
  )
}
