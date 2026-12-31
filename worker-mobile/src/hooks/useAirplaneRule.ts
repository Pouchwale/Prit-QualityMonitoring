import { useCallback, useEffect, useState } from 'react'
import { AppState } from 'react-native'
import { readAirplaneMode } from '../services/airplane'
import { getAirplaneRule } from '../services/api'
import { tokenStorage } from '../services/storage'

const RULE_KEY = 'quality.airplaneRule'
/** How often the open app reads the phone's airplane mode, and asks the server for the rule. */
const READ_MS = 2_000
const RULE_MS = 60_000

/**
 * Airplane mode rule (backend services/airplaneRule.ts). `blocked`: the rule is on and this phone is
 * not in airplane mode. The last known rule is kept on the phone, so it also holds while the server
 * cannot be reached. A phone that cannot read its airplane mode is never blocked.
 */
export function useAirplaneRule() {
  const [required, setRequired] = useState(false)
  const [mode, setMode] = useState<boolean | null>(null)

  const saveRule = useCallback((on: boolean) => {
    setRequired(on)
    tokenStorage.set(RULE_KEY, on ? '1' : '0').catch(() => undefined)
  }, [])

  useEffect(() => {
    let cancelled = false
    const read = async () => {
      const now = await readAirplaneMode()
      if (!cancelled) setMode(now)
    }
    const ask = async () => {
      const rule = await getAirplaneRule()
      if (!cancelled && rule !== null) saveRule(rule)
    }
    read()
    tokenStorage
      .get(RULE_KEY)
      .then((saved) => !cancelled && saved === '1' && setRequired(true))
      .catch(() => undefined)
      .finally(ask)
    const active = (run: () => void) => () => {
      if (AppState.currentState === 'active') run()
    }
    const readTimer = setInterval(active(read), READ_MS)
    const ruleTimer = setInterval(active(ask), RULE_MS)
    const sub = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return
      read()
      ask()
    })
    return () => {
      cancelled = true
      clearInterval(readTimer)
      clearInterval(ruleTimer)
      sub.remove()
    }
  }, [saveRule])

  /** The server has just refused a sign-in because of the rule. */
  const require = useCallback(() => saveRule(true), [saveRule])

  return { blocked: required && mode === false, require }
}
