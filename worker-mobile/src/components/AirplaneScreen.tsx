import React from 'react'
import { Modal, Pressable, ScrollView, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { openAirplaneSettings } from '../services/airplane'
import { Text } from './ui/Text'
import { Button } from './ui/Button'
import { Icon } from './ui/Icon'

const STEPS = ['Tap Open settings and turn on Airplane mode.', 'Turn Wi-Fi back on and join the company Wi-Fi.', 'Come back to this app. It opens by itself.']

/**
 * Shown to workers while the phone is not in airplane mode and the airplane mode rule is on
 * (useAirplaneRule.ts). Before sign-in the role is not known yet, so staff get a way to the sign-in page.
 */
export const AirplaneScreen: React.FC<{ onStaffSignIn?: () => void }> = ({ onStaffSignIn }) => {
  const insets = useSafeAreaInsets()
  return (
    <ScrollView className="flex-1 bg-pw-yellow" contentContainerClassName="flex-grow justify-center px-6">
      <View className="w-full max-w-[440px] self-center" style={{ paddingTop: insets.top + 24, paddingBottom: insets.bottom + 24 }}>
        <View className="h-20 w-20 items-center justify-center rounded-full border-2 border-ink bg-pw-pink">
          <Icon name="airplane" size={38} color="ink" />
        </View>
        <Text className="mt-6 font-display text-[44px] uppercase leading-[44px] text-ink" accessibilityRole="header">
          Turn on Airplane mode
        </Text>
        <Text className="mt-2 text-[17px] font-semibold leading-[22px] text-ink">The app works only in Airplane mode, with Wi-Fi on.</Text>

        <View className="mt-6 gap-4 rounded-2xl border-2 border-ink bg-surface px-4 py-4">
          {STEPS.map((step, i) => (
            <View key={step} className="flex-row items-center">
              <View className="h-8 w-8 items-center justify-center rounded-full bg-ink">
                <Text className="text-[15px] font-extrabold text-white">{i + 1}</Text>
              </View>
              <Text className="ml-3 flex-1 text-[16px] leading-[21px] text-ink">{step}</Text>
            </View>
          ))}
        </View>

        <Button label="Open settings" icon="settings-outline" onPress={openAirplaneSettings} className="mt-7" />
        {onStaffSignIn ? (
          <Pressable onPress={onStaffSignIn} accessibilityRole="button" className="mt-4 min-h-[48px] items-center justify-center active:opacity-60">
            <Text className="text-[15px] font-extrabold text-ink underline">Manager or Admin? Sign in</Text>
          </Pressable>
        ) : null}
      </View>
    </ScrollView>
  )
}

/** The same page over a signed-in worker's app. */
export const AirplaneGate: React.FC<{ visible: boolean }> = ({ visible }) => (
  <Modal visible={visible} animationType="fade" onRequestClose={() => undefined} statusBarTranslucent>
    <AirplaneScreen />
  </Modal>
)
