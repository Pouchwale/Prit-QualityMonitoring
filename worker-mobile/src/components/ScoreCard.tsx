import React, { useEffect, useState } from 'react'
import { View } from 'react-native'
import { Text } from './ui/Text'
import { getMyPerformance } from '../services/api'
import { TODAY_RANGE } from '../utils/score'
import { Icon } from './ui/Icon'

/**
 * The small "Today's score" card next to the heading on the Today screen: the worker's own score for
 * today (the same as Score → My performance), and
 * nothing else. It is **display only** — it is not a button and opens nothing.
 *
 * The number comes from the backend (GET /api/worker/performance), the same score the admin panel
 * shows; while it loads, or if it cannot be read, the card simply shows no number.
 */
export const ScoreCard: React.FC<{ refreshKey?: number }> = ({ refreshKey = 0 }) => {
  const [score, setScore] = useState<number | null>(null)

  useEffect(() => {
    let alive = true
    getMyPerformance(TODAY_RANGE())
      .then((p) => {
        if (alive) setScore(p.score)
      })
      .catch(() => {
        /* the card stays in place without the number */
      })
    return () => {
      alive = false
    }
  }, [refreshKey])

  return (
    <View
      className="ml-3 min-h-[64px] min-w-[76px] items-center justify-center rounded-2xl bg-surface stamp-card px-3 py-2"
      accessible
      accessibilityLabel={score === null ? "Today's score" : `Today's score: ${score} percent`}
    >
      <View className="flex-row items-center">
        <Icon name="trophy-outline" size={14} color="ink" />
        <Text className="ml-1 text-[12px] font-extrabold text-ink">{"Today's score"}</Text>
      </View>
      <Text className="mt-0.5 font-display text-[26px] leading-[28px] text-ink" numberOfLines={1}>
        {score === null ? '—' : `${score}%`}
      </Text>
    </View>
  )
}
