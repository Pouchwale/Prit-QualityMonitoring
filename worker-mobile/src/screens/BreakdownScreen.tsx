import React, { useCallback, useEffect, useRef, useState } from 'react'
import { BackHandler, View, Pressable, Image, RefreshControl } from 'react-native'
import { Text } from '../components/ui/Text'
import { cancelBreakdown, fileUrl, getMyBreakdowns, getMyMachines, reportBreakdown, thumbUrl } from '../services/api'
import { friendlyMessage } from '../utils/friendlyError'
import { showDialog, showError, showSuccess } from '../utils/dialog'
import { resyncLocalAlerts } from '../services/notifications'
import { AssignedMachine, Breakdown, BreakdownStatus, Capture, MyBreakdowns } from '../types'
import { formatDate, formatDateTime, formatTime } from '../utils/datetime'
import { KeyboardAwareScrollView } from '../utils/keyboard'
import { useAutoRefresh } from '../hooks/useAutoRefresh'
import { NavBar } from '../components/ui/NavBar'
import { SectionHeader } from '../components/ui/SectionHeader'
import { ListGroup } from '../components/ui/ListGroup'
import { Button } from '../components/ui/Button'
import { TextField } from '../components/ui/TextField'
import { Icon } from '../components/ui/Icon'
import { EmptyState, ErrorState, Loading } from '../components/ui/LoadState'
import { RadioMark } from '../components/RadioMark'
import { EvidenceField } from '../components/EvidenceField'
import { MaintenanceCard, maintenanceNow } from '../components/MaintenanceCard'
import { CameraModal } from '../components/CameraModal'
import { PhotoViewer } from '../components/PhotoViewer'

const STATUS: Record<BreakdownStatus, { label: string; box: string; text: string }> = {
  PENDING: { label: 'Waiting', box: 'bg-due-bg', text: 'text-due' },
  APPROVED: { label: 'Approved', box: 'bg-success-bg', text: 'text-success' },
  REJECTED: { label: 'Rejected', box: 'bg-missed-bg', text: 'text-missed' },
  CANCELLED: { label: 'Withdrawn', box: 'bg-subtle', text: 'text-ink-muted' }
}

const StatusPill: React.FC<{ status: BreakdownStatus }> = ({ status }) => (
  <View className={`rounded-full px-2.5 py-1 ${STATUS[status].box}`}>
    <Text className={`text-[13px] font-semibold ${STATUS[status].text}`}>{STATUS[status].label}</Text>
  </View>
)

/** "18/09/2026, 2:30 PM – 8:00 PM"; the end gets its date too when it is another day (night shift). */
const period = (b: Breakdown) =>
  b.kind === 'MAINTENANCE' && b.status !== 'APPROVED' ? formatDateTime(b.startedAt) : `${formatDateTime(b.startedAt)} – ${formatDate(b.startedAt) === formatDate(b.endsAt) ? formatTime(b.endsAt) : formatDateTime(b.endsAt)}`

const ReportRow: React.FC<{ b: Breakdown; busy: boolean; onWithdraw: () => void; onOpenPhoto: (uri: string) => void }> = ({ b, busy, onWithdraw, onOpenPhoto }) => {
  const decided = b.status === 'APPROVED' || b.status === 'REJECTED'
  const photo = b.photoUrl ? fileUrl(b.photoUrl) : null
  return (
    <View className="px-4 py-3.5">
      <View className="flex-row items-start">
        {photo ? (
          <Pressable
            onPress={() => onOpenPhoto(photo)}
            accessibilityRole="imagebutton"
            accessibilityLabel={`Photo of ${b.machineName}, tap to enlarge`}
            className="mr-3 active:opacity-70"
          >
            <Image source={{ uri: thumbUrl(photo) }} className="h-12 w-12 rounded-[10px] bg-subtle" resizeMode="cover" resizeMethod="resize" />
          </Pressable>
        ) : null}
        <View className="flex-1 pr-3">
          <Text className="text-[17px] font-semibold leading-[22px] text-ink" numberOfLines={1}>
            {b.machineName}
          </Text>
          <Text className="mt-0.5 text-[15px] leading-[20px] text-ink-secondary">{b.reason}</Text>
        </View>
        <StatusPill status={b.status} />
      </View>
      {b.remark ? <Text className="mt-1 text-[14px] leading-[19px] text-ink-muted">{b.remark}</Text> : null}
      <Text className="mt-1 text-[14px] text-ink-muted">
        {period(b)}
        {b.shiftName ? ` · ${b.shiftName}` : ''}
      </Text>
      {decided ? (
        <View className="mt-2.5 rounded-xl bg-subtle px-3 py-2.5">
          <Text className="text-[14px] font-semibold text-ink-secondary">
            {b.status === 'APPROVED' ? 'Approved' : 'Rejected'}
            {b.decidedByName ? ` by ${b.decidedByName}` : ''}
            {b.decidedAt ? ` · ${formatDateTime(b.decidedAt)}` : ''}
          </Text>
          {b.decisionComment ? <Text className="mt-0.5 text-[14px] leading-[19px] text-ink-secondary">{b.decisionComment}</Text> : null}
          <Text className="mt-0.5 text-[13px] text-ink-muted">
            {b.status === 'APPROVED' ? `${b.excusedCount} check${b.excusedCount === 1 ? '' : 's'} excused` : 'Missed checks count as usual.'}
          </Text>
        </View>
      ) : null}
      {b.status === 'PENDING' ? (
        <Button
          label="Withdraw"
          variant="destructive"
          size="compact"
          loading={busy}
          accessibilityLabel={`Withdraw report: ${b.machineName}`}
          onPress={onWithdraw}
          className="mt-3"
        />
      ) : null}
    </View>
  )
}

/**
 * Machine maintenance (IPQC): send the machine with a photo taken now and what is being done, and
 * the worker's reports of the last 30 days. Alerts stop at once; the manager sets how long it may
 * take, and no task comes until that time is over.
 */
export const BreakdownScreen: React.FC<{ refreshKey: number; onBack: () => void }> = ({ refreshKey, onBack }) => {
  // The phone's Back button returns to Today instead of leaving the app.
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      onBack()
      return true
    })
    return () => sub.remove()
  }, [onBack])

  const [data, setData] = useState<MyBreakdowns | null>(null)
  const [machines, setMachines] = useState<AssignedMachine[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [zoom, setZoom] = useState<string | null>(null)

  // The report form.
  const [machineId, setMachineId] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  const [photo, setPhoto] = useState<Capture | null>(null)
  const [camera, setCamera] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [sending, setSending] = useState(false)

  /** Counts the loads, so an older answer arriving late never replaces a newer one. */
  const requestId = useRef(0)

  const load = useCallback(async () => {
    const id = ++requestId.current
    try {
      const [reports, mine] = await Promise.all([getMyBreakdowns(), getMyMachines()])
      if (id !== requestId.current) return
      setData(reports)
      setMachines(mine)
      setError(null)
    } catch (err) {
      if (id === requestId.current) setError(friendlyMessage(err))
    }
  }, [])

  useEffect(() => {
    load()
  }, [load, refreshKey])

  useAutoRefresh(load)

  const text = reason.trim()
  const picked = data?.machine ?? null
  const chosenId = picked?.id ?? machineId
  const ready = !!chosenId && text.length >= 3 && !!photo

  const submit = async () => {
    if (!chosenId) return setFormError('Choose the machine.')
    if (!photo) return setFormError('Take a photo of the machine.')
    if (text.length < 3) return setFormError('Write what is being done (at least 3 characters).')
    setSending(true)
    setFormError(null)
    try {
      await reportBreakdown({ machineId: chosenId, reason: text, photo })
      setMachineId(null)
      setReason('')
      setPhoto(null)
      await load()
      resyncLocalAlerts()
      showSuccess('Sent to your manager', 'Alerts have stopped. Your manager sets the time.')
    } catch (err) {
      setFormError(friendlyMessage(err))
      load()
    } finally {
      setSending(false)
    }
  }

  const withdraw = (b: Breakdown) =>
    showDialog('Withdraw this report?', 'Alerts start again, and missed checks count as usual.', [
      { text: 'Keep', style: 'cancel' },
      {
        text: 'Withdraw',
        style: 'destructive',
        onPress: async () => {
          setBusyId(b.id)
          try {
            await cancelBreakdown(b.id)
            resyncLocalAlerts()
          } catch (err) {
            showError(err, { title: 'Not withdrawn' })
          } finally {
            setBusyId(null)
            await load()
          }
        }
      }
    ])

  const shift = data?.shift ?? null

  const running = data ? maintenanceNow(data.items) : null

  const form = !data || !machines || !data.maintenance ? null : running ? (
    <MaintenanceCard maintenance={running} onChanged={load} />
  ) : !shift ? (
    <View className="flex-row rounded-2xl bg-surface stamp-card px-4 py-4" accessibilityRole="summary">
      <View className="mr-3 h-10 w-10 items-center justify-center rounded-full bg-subtle">
        <Icon name="moon-outline" size={20} color="secondary" />
      </View>
      <Text className="flex-1 self-center text-[15px] leading-[21px] text-ink-secondary">
        You are not on shift now. Maintenance can only be sent during your shift.
      </Text>
    </View>
  ) : !picked && machines.length === 0 ? (
    <EmptyState icon="construct-outline" title="No machine assigned" message="Ask your supervisor to assign your machine." />
  ) : (
    <View className="gap-6">
      <View>
        <SectionHeader title="Machine" />
        {picked ? (
          <View className="min-h-[56px] flex-row items-center justify-between rounded-2xl bg-surface stamp-card px-4 py-3">
            <Text className="flex-1 text-[19px] font-bold text-ink">{picked.name}</Text>
            <Text className="text-[14px] text-ink-muted">Picked at sign-in</Text>
          </View>
        ) : (
          <ListGroup inset="radio">
            {machines.map((m) => (
              <Pressable
                key={m.id}
                onPress={() => {
                  setMachineId(m.id)
                  setFormError(null)
                }}
                accessibilityRole="radio"
                accessibilityState={{ checked: m.id === machineId }}
                accessibilityLabel={m.name}
                className="min-h-[56px] flex-row items-center px-4 py-3 active:bg-subtle"
              >
                <RadioMark selected={m.id === machineId} />
                <Text className={`ml-3 flex-1 text-[17px] text-ink ${m.id === machineId ? 'font-semibold' : ''}`}>{m.name}</Text>
              </Pressable>
            ))}
          </ListGroup>
        )}
      </View>

      <View>
        <SectionHeader title="Photo of the machine" />
        <EvidenceField kind="photo" capture={photo} required highlight={!!chosenId} onOpenCamera={() => setCamera(true)} />
      </View>

      <View>
        <SectionHeader title="What is being done?" />
        <TextField
          placeholder="e.g. Roller cleaning"
          value={reason}
          onChangeText={(v) => {
            setReason(v)
            setFormError(null)
          }}
          accessibilityLabel="What is being done"
          variant="outlined"
          maxLength={300}
        />
      </View>

      <Text className="px-1 text-[14px] leading-[20px] text-ink-muted">Your manager sees the photo and sets the time. Alerts stop while you wait.</Text>
      {formError ? <Text className="px-1 text-[15px] font-medium text-missed">{formError}</Text> : null}
      <Button label="Send to manager" icon="send-outline" onPress={submit} loading={sending} disabled={!ready} />
    </View>
  )

  return (
    <View className="flex-1 bg-canvas">
      <NavBar leftLabel="Today" onLeftPress={onBack} title="Maintenance" />
      <KeyboardAwareScrollView
        className="flex-1"
        contentContainerClassName="px-5 pb-12"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={async () => {
              setRefreshing(true)
              await load()
              setRefreshing(false)
            }}
          />
        }
      >
        <Text className="pb-5 pt-4 text-[15px] text-ink-muted">
          {shift ? `${shift.name} · until ${formatTime(shift.end)}` : 'Report a machine in maintenance during your shift'}
        </Text>

        {!data || !machines ? (
          error ? (
            <ErrorState message={error} onRetry={load} />
          ) : (
            <Loading />
          )
        ) : (
          <View className="gap-8">
            {form}

            <View>
              <SectionHeader title="My reports" detail={data.items.length ? 'Last 30 days' : undefined} />
              {data.items.length === 0 ? (
                <EmptyState icon="construct-outline" title="No reports" message="Your reports and your manager's decisions appear here." />
              ) : (
                <ListGroup>
                  {data.items.map((b) => (
                    <ReportRow key={b.id} b={b} busy={busyId === b.id} onWithdraw={() => withdraw(b)} onOpenPhoto={setZoom} />
                  ))}
                </ListGroup>
              )}
            </View>
            {error ? <Text className="px-4 text-[14px] text-missed">Could not refresh: {error}</Text> : null}
          </View>
        )}
      </KeyboardAwareScrollView>

      <CameraModal
        visible={camera}
        mode="photo"
        maxVideoSeconds={60}
        onCancel={() => setCamera(false)}
        onDone={(capture) => {
          setCamera(false)
          setPhoto(capture)
          setFormError(null)
        }}
      />
      <PhotoViewer uri={zoom} label="Machine photo" onClose={() => setZoom(null)} />
    </View>
  )
}
