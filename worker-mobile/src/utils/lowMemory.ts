import * as Device from 'expo-device'
import { Platform } from 'react-native'

/** A phone sold as 4 GB reports a little less, so this covers 2, 3 and 4 GB phones. */
const LOW_MEMORY_BYTES = 4 * 1024 ** 3

/** An Android phone with little RAM: the app uses smaller camera frames and skips decorative motion. */
export const isLowMemoryDevice = Platform.OS === 'android' && (Device.totalMemory ?? Infinity) <= LOW_MEMORY_BYTES
