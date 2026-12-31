import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { settings } from '../db/schema'

/**
 * Airplane mode rule (Shifts page → Airplane mode; needs the Shift Sign-In edit permission).
 *
 * When it is on, a worker uses the Android app only with the phone in airplane mode (Wi-Fi on). The
 * phone reads its own airplane mode and shows a "Turn on Airplane mode" page (worker-mobile
 * useAirplaneRule.ts); the sign-in is refused here too when the phone says it is off. Phones that
 * cannot read it (app older than 1.5.0, the iPhone and browser app) say nothing and are not held.
 */
export interface AirplaneRule {
  enabled: boolean
}

/** The app's reason code for a sign-in refused by this rule. */
export const AIRPLANE_MODE_OFF = 'AIRPLANE_MODE_OFF'
export const AIRPLANE_RULE_KEY = 'airplaneRule'

export async function getAirplaneRule(): Promise<AirplaneRule> {
  const [row] = await db.select().from(settings).where(eq(settings.key, AIRPLANE_RULE_KEY))
  return { enabled: (row?.value as Partial<AirplaneRule> | undefined)?.enabled === true }
}

export async function saveAirplaneRule(next: AirplaneRule) {
  await db
    .insert(settings)
    .values({ key: AIRPLANE_RULE_KEY, value: next })
    .onConflictDoUpdate({ target: settings.key, set: { value: next, updatedAt: new Date() } })
}
