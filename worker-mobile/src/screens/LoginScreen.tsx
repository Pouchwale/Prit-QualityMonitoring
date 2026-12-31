import React, { useRef, useState } from 'react'
import { View, Image, Pressable, TextInput } from 'react-native'
import { Text } from '../components/ui/Text'
import { KeyboardAwareScrollView } from '../utils/keyboard'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { AIRPLANE_MODE_OFF, canChangeServer, getApiUrl, ApiError, login, type MachinePrompt, type ShiftPrompt } from '../services/api'
import { Profile } from '../types'
import { Button } from '../components/ui/Button'
import { FieldLabel } from '../components/ui/FieldLabel'
import { TextField } from '../components/ui/TextField'
import { Icon } from '../components/ui/Icon'
import { ServerSettingsSheet } from '../components/ServerSettingsSheet'
import { ListGroup } from '../components/ui/ListGroup'
import { RadioMark } from '../components/RadioMark'
import { formatClockRange, formatTime } from '../utils/datetime'

interface Props {
  onSignedIn: (profile: Profile) => void
  /** Why the worker is here, e.g. their shift ended (App.tsx). */
  notice?: string | null
  /** The server refused a worker because the phone is not in airplane mode (App.tsx shows how to turn it on). */
  onAirplaneModeOff: () => void
}

export const LoginScreen: React.FC<Props> = ({ onSignedIn, notice: sessionNotice, onAirplaneModeOff }) => {
  const insets = useSafeAreaInsets()
  const [employeeId, setEmployeeId] = useState('')
  const [password, setPassword] = useState('')
  /** The eye button: shows the password as typed, to check it before signing in. */
  const [showPassword, setShowPassword] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** Information rather than a mistake: the shift ended, or it has not started yet. */
  const [info, setInfo] = useState<string | null>(sessionNotice ?? null)
  const [loading, setLoading] = useState(false)
  const [serverOpen, setServerOpen] = useState(false)
  /** "Connected to …" after the server address was changed. */
  const [notice, setNotice] = useState<string | null>(null)
  const [server, setServer] = useState(getApiUrl())
  const passwordRef = useRef<TextInput>(null)
  /** The password was right: the worker picks the shift they are working. */
  const [shiftPrompt, setShiftPrompt] = useState<ShiftPrompt | null>(null)
  const [shiftId, setShiftId] = useState<string | null>(null)

  /** The shift is picked: an IPQC worker picks the printing machine they work on. */
  const [machinePrompt, setMachinePrompt] = useState<MachinePrompt | null>(null)
  const [machineId, setMachineId] = useState<string | null>(null)

  /** Signed in, or the next picker (shift, machine) with the worker's last choice already chosen if it is open. */
  const finish = (result: Profile | ShiftPrompt | MachinePrompt) => {
    if ('needsMachine' in result) {
      setMachinePrompt(result)
      setMachineId(result.machines.some((m) => m.id === result.lastMachineId) ? result.lastMachineId : null)
      return
    }
    if (!('needsShift' in result)) return onSignedIn(result)
    setMachinePrompt(null)
    setShiftPrompt(result)
    setShiftId(result.shifts.some((s) => s.id === result.currentShiftId && s.isOpen) ? result.currentShiftId : null)
  }

  const submitShift = async () => {
    if (!shiftId) {
      setError('Select the shift you are working.')
      return
    }
    await pick(shiftId)
  }

  const submitMachine = async () => {
    if (!machineId) {
      setError('Select the machine you are working on.')
      return
    }
    await pick(shiftPrompt ? (shiftId ?? undefined) : undefined, machineId)
  }

  const pick = async (shift?: string, machine?: string) => {
    setLoading(true)
    setError(null)
    try {
      finish(await login(employeeId.trim(), password, shift, machine))
    } catch (err) {
      if (err instanceof ApiError && err.code === AIRPLANE_MODE_OFF) return onAirplaneModeOff()
      setError(err instanceof ApiError ? err.message : 'Could not sign in. Please try again.')
      // The shift closed while the picker was open: show the shifts open now.
      if (err instanceof ApiError && err.code === 'SHIFT_NOT_OPEN') {
        await login(employeeId.trim(), password).then(finish).catch(() => undefined)
      }
      // The machine was switched off meanwhile: show the machines open now.
      if (err instanceof ApiError && err.code === 'MACHINE_NOT_OPEN') {
        await login(employeeId.trim(), password, shift).then(finish).catch(() => undefined)
      }
    } finally {
      setLoading(false)
    }
  }

  const submit = async () => {
    if (!employeeId.trim() || !password) {
      setError('Enter your employee ID and password.')
      return
    }
    setLoading(true)
    setError(null)
    setInfo(null)
    setNotice(null)
    try {
      finish(await login(employeeId.trim(), password))
    } catch (err) {
      // Outside the worker's shift: the server says when they can sign in.
      if (err instanceof ApiError && err.code === 'SHIFT_NOT_STARTED') setInfo(err.message)
      else if (err instanceof ApiError && err.code === AIRPLANE_MODE_OFF) onAirplaneModeOff()
      else setError(err instanceof ApiError ? err.message : 'Could not sign in. Please try again.')
    } finally {
      setLoading(false)
    }
  }

  if (machinePrompt) {
    return (
      <View className="flex-1 bg-pw-yellow">
        <KeyboardAwareScrollView className="flex-1" contentContainerClassName="flex-grow justify-center px-6">
          <View className="w-full max-w-[440px] self-center" style={{ paddingTop: insets.top + 32, paddingBottom: insets.bottom + 24 }}>
            <Text className="font-display text-[44px] uppercase leading-[44px] text-ink" accessibilityRole="header">
              Select your machine
            </Text>
            <Text className="mt-2 text-[17px] font-semibold leading-[22px] text-ink">Your checks will follow the machine you choose.</Text>

            <View className="mt-7" accessibilityRole="radiogroup" accessibilityLabel="Machine">
              <ListGroup>
                {machinePrompt.machines.map((m) => {
                  const selected = m.id === machineId
                  const last = m.id === machinePrompt.lastMachineId
                  return (
                    <Pressable
                      key={m.id}
                      onPress={() => {
                        setMachineId(m.id)
                        setError(null)
                      }}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: selected }}
                      accessibilityLabel={`${m.name}${m.noViscosity ? ', no viscosity' : ''}${last ? ', your last machine' : ''}`}
                      className="min-h-[64px] flex-row items-center px-4 py-3 active:bg-subtle"
                    >
                      <RadioMark selected={selected} />
                      <View className="ml-3 flex-1">
                        <Text className={`text-[17px] text-ink ${selected ? 'font-semibold' : ''}`}>{m.name}</Text>
                        {m.noViscosity ? <Text className="mt-0.5 text-[14px] text-ink-muted">No viscosity</Text> : null}
                      </View>
                      {last ? (
                        <View className="rounded-full border-2 border-ink bg-pw-yellow px-2.5 py-0.5">
                          <Text className="text-[12px] font-extrabold text-ink">Last machine</Text>
                        </View>
                      ) : null}
                    </Pressable>
                  )
                })}
              </ListGroup>
            </View>

            {error ? (
              <View className="mt-5 flex-row items-start rounded-xl border-2 border-ink bg-missed-bg px-3 py-2.5" accessibilityLiveRegion="polite">
                <Icon name="alert-circle" size={18} color="missed" />
                <Text className="ml-2 flex-1 text-[15px] leading-[20px] text-missed">{error}</Text>
              </View>
            ) : null}

            <Button label="Start shift" onPress={submitMachine} loading={loading} className="mt-7" />
            <Button
              label="Back"
              variant="secondary"
              disabled={loading}
              onPress={() => {
                setMachinePrompt(null)
                setError(null)
              }}
              className="mt-3"
            />
          </View>
        </KeyboardAwareScrollView>
      </View>
    )
  }

  if (shiftPrompt) {
    return (
      <View className="flex-1 bg-pw-yellow">
        <KeyboardAwareScrollView className="flex-1" contentContainerClassName="flex-grow justify-center px-6">
          <View className="w-full max-w-[440px] self-center" style={{ paddingTop: insets.top + 32, paddingBottom: insets.bottom + 24 }}>
            <Text className="font-display text-[44px] uppercase leading-[44px] text-ink" accessibilityRole="header">
              Select your shift
            </Text>
            <Text className="mt-2 text-[17px] font-semibold leading-[22px] text-ink">Your checks will follow the shift you choose.</Text>

            <View className="mt-7" accessibilityRole="radiogroup" accessibilityLabel="Shift">
              <ListGroup>
                {shiftPrompt.shifts.map((s) => {
                  const selected = s.id === shiftId
                  const last = s.id === shiftPrompt.currentShiftId
                  const opens = s.isOpen ? '' : `Opens ${formatTime(s.opensAt)}`
                  return (
                    <Pressable
                      key={s.id}
                      disabled={!s.isOpen}
                      onPress={() => {
                        setShiftId(s.id)
                        setError(null)
                      }}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: selected, disabled: !s.isOpen }}
                      accessibilityLabel={`${s.name}, ${formatClockRange(s.startTime, s.endTime)}${opens ? `, ${opens}` : ''}${last ? ', your last shift' : ''}`}
                      className={`min-h-[64px] flex-row items-center px-4 py-3 ${s.isOpen ? 'active:bg-subtle' : 'opacity-60'}`}
                    >
                      <RadioMark selected={selected} />
                      <View className="ml-3 flex-1">
                        <Text className={`text-[17px] text-ink ${selected ? 'font-semibold' : ''}`}>{s.name}</Text>
                        <Text className="mt-0.5 text-[14px] text-ink-muted">
                          {formatClockRange(s.startTime, s.endTime)}
                          {opens ? ` · ${opens}` : ''}
                        </Text>
                      </View>
                      {last ? (
                        <View className="rounded-full border-2 border-ink bg-pw-yellow px-2.5 py-0.5">
                          <Text className="text-[12px] font-extrabold text-ink">Last shift</Text>
                        </View>
                      ) : null}
                    </Pressable>
                  )
                })}
              </ListGroup>
            </View>

            {error ? (
              <View className="mt-5 flex-row items-start rounded-xl border-2 border-ink bg-missed-bg px-3 py-2.5" accessibilityLiveRegion="polite">
                <Icon name="alert-circle" size={18} color="missed" />
                <Text className="ml-2 flex-1 text-[15px] leading-[20px] text-missed">{error}</Text>
              </View>
            ) : null}

            <Button label="Continue" onPress={submitShift} loading={loading} className="mt-7" />
            <Button
              label="Back"
              variant="secondary"
              disabled={loading}
              onPress={() => {
                setShiftPrompt(null)
                setError(null)
              }}
              className="mt-3"
            />
          </View>
        </KeyboardAwareScrollView>
      </View>
    )
  }

  return (
    <View className="flex-1 bg-pw-yellow">
      <KeyboardAwareScrollView className="flex-1" contentContainerClassName="flex-grow justify-center px-6">
        <View className="w-full max-w-[440px] self-center" style={{ paddingTop: insets.top + 32, paddingBottom: insets.bottom + 24 }}>
          <Image
            source={require('../../assets/pouchwale-pink.png')}
            accessibilityIgnoresInvertColors
            accessibilityLabel="PouchWale"
            resizeMode="contain"
            style={{ width: 190, height: 81, marginBottom: 24 }}
          />
          <Text className="text-[15px] font-extrabold uppercase tracking-[0.5px] text-ink">Quality Monitoring</Text>
          <Text className="mt-1 font-display text-[52px] uppercase leading-[52px] text-ink" accessibilityRole="header">
            Sign in
          </Text>
          <Text className="mt-2 text-[17px] font-semibold leading-[22px] text-ink">
            Use the employee ID and password given by your supervisor.
          </Text>

          {info ? (
            <View className="mt-6 flex-row items-start rounded-xl border-2 border-ink bg-surface px-3 py-2.5" accessibilityLiveRegion="polite">
              <Icon name="time-outline" size={18} color="ink" />
              <Text className="ml-2 flex-1 text-[15px] leading-[20px] text-ink">{info}</Text>
            </View>
          ) : null}

          <View className="mt-9 gap-5">
            <View>
              <FieldLabel label="Employee ID" />
              <TextField
                variant="outlined"
                placeholder="e.g. EMP-104"
                value={employeeId}
                onChangeText={(text) => {
                  setEmployeeId(text)
                  setError(null)
                }}
                autoCapitalize="characters"
                autoCorrect={false}
                autoComplete="username"
                returnKeyType="next"
                accessibilityLabel="Employee ID"
                onSubmitEditing={() => passwordRef.current?.focus()}
              />
            </View>

            <View>
              <FieldLabel label="Password" />
              <TextField
                ref={passwordRef}
                variant="outlined"
                placeholder="Password"
                value={password}
                onChangeText={(text) => {
                  setPassword(text)
                  setError(null)
                }}
                secureTextEntry={!showPassword}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="current-password"
                returnKeyType="go"
                accessibilityLabel="Password"
                onSubmitEditing={submit}
                accessory={
                  <Pressable
                    onPress={() => setShowPassword((v) => !v)}
                    accessibilityRole="button"
                    accessibilityLabel={showPassword ? 'Hide password' : 'Show password'}
                    hitSlop={8}
                    className="-mr-2 h-12 w-12 items-center justify-center active:opacity-50"
                  >
                    <Icon name={showPassword ? 'eye-off-outline' : 'eye-outline'} size={22} color="ink" />
                  </Pressable>
                }
              />
            </View>
          </View>

          {error ? (
            <View className="mt-5 flex-row items-start rounded-xl border-2 border-ink bg-missed-bg px-3 py-2.5" accessibilityLiveRegion="polite">
              <Icon name="alert-circle" size={18} color="missed" />
              <Text className="ml-2 flex-1 text-[15px] leading-[20px] text-missed">{error}</Text>
            </View>
          ) : null}

          <Button label="Sign In" onPress={submit} loading={loading} className="mt-8" />

          {notice ? (
            <View className="mt-5 flex-row items-start rounded-xl border-2 border-ink bg-success-bg px-3 py-2.5" accessibilityLiveRegion="polite">
              <Icon name="checkmark-circle" size={18} color="success" />
              <Text className="ml-2 flex-1 text-[15px] leading-[20px] text-success">{notice}</Text>
            </View>
          ) : null}

          {/* The server's address can change (new IP): the phone app sets it here, no new app needed. */}
          {canChangeServer ? (
            <>
              <Pressable
                onPress={() => setServerOpen(true)}
                className="mt-8 min-h-[48px] max-w-full items-center justify-center self-center rounded-xl px-3 py-1.5 active:opacity-60"
                accessibilityRole="button"
                accessibilityLabel={`Server settings. Server: ${server}`}
              >
                <View className="max-w-full flex-row items-center">
                  <Icon name="server-outline" size={15} color="ink" />
                  <Text className="ml-1.5 shrink text-[13px] font-semibold text-ink" numberOfLines={1}>
                    Server: {server}
                  </Text>
                </View>
                <Text className="mt-0.5 text-[14px] font-extrabold text-ink underline">Server settings</Text>
              </Pressable>
              <ServerSettingsSheet
                visible={serverOpen}
                onClose={() => setServerOpen(false)}
                onSaved={(url) => {
                  setServerOpen(false)
                  setServer(url)
                  setError(null)
                  setNotice(`Connected to ${url}. You can sign in.`)
                }}
              />
            </>
          ) : (
            <Text className="mt-8 text-center text-[13px] font-semibold text-ink">Server: {server}</Text>
          )}
        </View>
      </KeyboardAwareScrollView>
    </View>
  )
}
