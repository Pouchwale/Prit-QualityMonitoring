import React, { useCallback, useEffect, useState } from 'react'
import { ScrollView, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { LargeHeader } from '../components/ui/LargeHeader'
import { MyPerformanceCard } from '../components/MyPerformanceCard'
import { MyOverallCard } from '../components/MyOverallCard'
import { MyWeekCard } from '../components/MyWeekCard'
import { MyAwardsCard } from '../components/MyAwardsCard'
import { AwardsScreen } from './AwardsScreen'
import { getMyAwards } from '../services/api'
import { friendlyMessage } from '../utils/friendlyError'
import type { MyAwards } from '../types'

/**
 * The Score tab: the worker's streak and awards, then their own scores for today, overall and by
 * week. The numbers are the backend's, the same ones the admin panel shows. The cards load again each
 * time the tab is opened. "Badha awards jovo" opens My Awards over this tab.
 */
export const ScoreScreen: React.FC = () => {
  const insets = useSafeAreaInsets()
  const [awards, setAwards] = useState<MyAwards | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [showAll, setShowAll] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setAwards(await getMyAwards())
    } catch (err) {
      setError(friendlyMessage(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const back = useCallback(() => setShowAll(false), [])
  if (showAll && awards) return <AwardsScreen data={awards} onBack={back} />

  return (
    <View className="flex-1 bg-pw-yellow" style={{ paddingTop: insets.top }}>
      <ScrollView className="flex-1 bg-canvas" contentContainerClassName="px-5 pb-12">
        <LargeHeader title="Score" />
        <View className="gap-8">
          <MyAwardsCard data={awards} loading={loading} error={error} onOpenAll={() => setShowAll(true)} />
          <MyPerformanceCard />
          <MyOverallCard />
          <MyWeekCard />
        </View>
      </ScrollView>
    </View>
  )
}
