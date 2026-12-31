import { requireOptionalNativeModule } from 'expo'
import { Linking } from 'react-native'

/**
 * The phone's airplane mode, read through expo-network's native part (Android app 1.5.0+). The module
 * is looked up by name and not imported: an update also reaches app 1.4.0, which does not have it, and
 * an import would stop that app from starting. Not available on iPhone and in the browser.
 */
const network = requireOptionalNativeModule<{ isAirplaneModeEnabledAsync?: () => Promise<boolean> }>('ExpoNetwork')

/** true or false; null when this phone or browser cannot tell. */
export async function readAirplaneMode(): Promise<boolean | null> {
  try {
    return (await network?.isAirplaneModeEnabledAsync?.()) ?? null
  } catch {
    return null
  }
}

/** Opens Android's own page with the airplane mode switch: an app may not turn it on itself. */
export async function openAirplaneSettings() {
  for (const page of ['android.settings.AIRPLANE_MODE_SETTINGS', 'android.settings.WIRELESS_SETTINGS', 'android.settings.SETTINGS']) {
    try {
      return await Linking.sendIntent(page)
    } catch {
      // Not on this phone: the next, more general page.
    }
  }
}
