import React from 'react'
import { ScrollView, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { LargeHeader } from '../components/ui/LargeHeader'
import { MyPerformanceCard } from '../components/MyPerformanceCard'
import { MyOverallCard } from '../components/MyOverallCard'
import { MyWeekCard } from '../components/MyWeekCard'

/**
 * The Score tab: the worker's own scores for today, overall and by week. The numbers are the
 * backend's, the same ones the admin panel shows. The cards load again each time the tab is opened.
 */
export const ScoreScreen: React.FC = () => {
  const insets = useSafeAreaInsets()
  return (
    <View className="flex-1 bg-pw-yellow" style={{ paddingTop: insets.top }}>
      <ScrollView className="flex-1 bg-canvas" contentContainerClassName="px-5 pb-12">
        <LargeHeader title="Score" />
        <View className="gap-8">
          <MyPerformanceCard />
          <MyOverallCard />
          <MyWeekCard />
        </View>
      </ScrollView>
    </View>
  )
}
