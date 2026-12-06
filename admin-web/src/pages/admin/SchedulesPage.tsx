import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Briefcase, CalendarClock, CalendarRange, Clock3, Cpu, Pencil, Plus, Repeat, Search, Trash2 } from 'lucide-react'
import type { Activity, Department, Machine, QualityModule, Schedule, ScheduleMode, Shift, User, WorkerQualityRole } from '../../types'
import { api, errorText } from '../../lib/api'
import { useApi } from '../../lib/useApi'
import { useLiveRefresh } from '../../lib/useLiveRefresh'
import { LiveBadge } from '../../components/common/LiveBadge'
import { useModuleActions, useCanActivate, ACTIVATION_HINT } from '../../lib/auth'
import { formatClockRange, formatDateTime, frequencyLabel } from '../../lib/format'
import { Button } from '../../components/common/Button'
import { ConfirmModal } from '../../components/common/ConfirmModal'
import { DataState } from '../../components/common/DataState'
import { Field, FormError, Select, Toggle, inputClass } from '../../components/common/Form'
import { MultiSelect } from '../../components/common/FilterBar'
import { Modal } from '../../components/common/Modal'
import { PageHeader } from '../../components/common/PageHeader'
import { StatusBadge } from '../../components/common/StatusBadge'
import { useToast } from '../../components/common/Toast'
import { TimeInput } from '../../components/common/DateTimeInputs'
import { Card, EmptyState } from '../../components/ui/Card'
import { IconButton, ResultCount, SearchInput, Segmented, Toolbar, ToolbarSpacer } from '../../components/ui/Toolbar'
import { Pagination, usePagination } from '../../components/ui/Pagination'

const PRESETS: { minutes: number; label: string }[] = [
  { minutes: 15, label: 'Every 15 min' },
  { minutes: 30, label: 'Every 30 min' },
  { minutes: 45, label: 'Every 45 min' },
  { minutes: 60, label: 'Every 1 hour' },
  { minutes: 120, label: 'Every 2 hours' },
  { minutes: 240, label: 'Every 4 hours' },
  { minutes: 480, label: 'Once per shift (every 8 hours)' },
  { minutes: 1440, label: 'Daily (once a day)' }
]

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/

const toMinutes = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number)
  return h * 60 + m
}

const fromMinutes = (minutes: number) => {
  const m = ((minutes % 1440) + 1440) % 1440
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}

function slotTimes(start: string, end: string, interval: number) {
  const s = toMinutes(start)
  let e = toMinutes(end)
  if (e <= s) e += 1440
  const times: string[] = []
  for (let t = s; t < e; t += Math.max(interval, 5)) times.push(fromMinutes(t))
  return times
}

/** Role / module pills: the label names the role; the tint only groups them (same look as Check Types). */
const QUALITY_ROLE_BADGE: Record<WorkerQualityRole, string> = {
  IPQC: 'bg-accent-soft text-accent-strong ring-accent-line',
  QC: 'bg-surface text-ink ring-line-strong',
  BOTH: 'bg-subtle text-ink-secondary ring-line'
}

const pill = 'inline-flex items-center gap-1 h-5 px-2 rounded-full ring-2 ring-inset text-[12.5px] font-semibold whitespace-nowrap'

const QUALITY_ROLE_LABEL: Record<WorkerQualityRole, string> = {
  IPQC: 'IPQC',
  QC: 'QC',
  BOTH: 'IPQC + QC'
}

type TabType = 'ALL' | 'IPQC' | 'QC'

/** DEPARTMENT is for adding only: it makes one worker schedule for each matching worker of the department. */
type TargetType = 'WORKER' | 'DEPARTMENT' | 'MACHINE'

interface FormState {
  targetType: TargetType
  workerId: string
  module: QualityModule
  departmentId: string
  activityId: string
  machineId: string
  shiftId: string
  mode: ScheduleMode
  preset: string
  intervalMinutes: string
  startTime: string
  endTime: string
  isActive: boolean
}

const emptyForm: FormState = {
  targetType: 'WORKER',
  workerId: '',
  module: 'IPQC',
  departmentId: '',
  activityId: '',
  machineId: '',
  shiftId: '',
  mode: 'INTERVAL',
  preset: '30',
  intervalMinutes: '30',
  startTime: '',
  endTime: '',
  isActive: true
}

export const SchedulesPage: React.FC = () => {
  const canActivate = useCanActivate()
  const { canCreate, canEdit, canDelete, canWrite } = useModuleActions('schedules')
  const notify = useToast()
  const schedulesApi = useApi<Schedule[]>('/api/schedules')
  const usersApi = useApi<User[]>('/api/users')
  const departmentsApi = useApi<Department[]>('/api/departments')
  const activitiesApi = useApi<Activity[]>('/api/activities')
  const machinesApi = useApi<Machine[]>('/api/machines')
  const shiftsApi = useApi<Shift[]>('/api/shifts')
  // Live: a change made elsewhere (e.g. a worker's shift changed in Workers & Users moves their
  // schedules) shows here within seconds, without a page refresh and without the loading state.
  const { setData: setSchedules } = schedulesApi
  const { setData: setUsers } = usersApi
  const { setData: setShifts } = shiftsApi
  const refreshQuietly = useCallback(async () => {
    const [nextSchedules, nextUsers, nextShifts] = await Promise.all([
      api.get<Schedule[]>('/api/schedules'),
      api.get<User[]>('/api/users'),
      api.get<Shift[]>('/api/shifts')
    ])
    setSchedules(nextSchedules)
    setUsers(nextUsers)
    setShifts(nextShifts)
  }, [setSchedules, setUsers, setShifts])
  const live = useLiveRefresh('/api/schedules/version', refreshQuietly)

  const [tab, setTab] = useState<TabType>('ALL')
  const [search, setSearch] = useState('')
  // Several at once (comma-separated); empty = all.
  const [workerFilter, setWorkerFilter] = useState('')
  const [departmentFilter, setDepartmentFilter] = useState('')
  const [editing, setEditing] = useState<Schedule | 'new' | null>(null)
  const [form, setForm] = useState<FormState>(emptyForm)
  const [formError, setFormError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState<Schedule | null>(null)

  const schedules = useMemo(() => schedulesApi.data ?? [], [schedulesApi.data])
  const users = useMemo(() => usersApi.data ?? [], [usersApi.data])
  const workers = useMemo(() => users.filter((u) => u.role === 'WORKER' && u.isActive), [users])
  const departments = useMemo(() => departmentsApi.data ?? [], [departmentsApi.data])
  const activities = useMemo(() => activitiesApi.data ?? [], [activitiesApi.data])
  const machines = useMemo(() => machinesApi.data ?? [], [machinesApi.data])
  const shifts = useMemo(() => shiftsApi.data ?? [], [shiftsApi.data])

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setForm((f) => ({ ...f, [key]: value }))

  const resolveShift = (shiftId?: string | null, workerId?: string | null): Shift | undefined => {
    if (workerId) {
      const w = workers.find((u) => u.id === workerId)
      if (w?.shiftId) {
        const match = shifts.find((s) => s.id === w.shiftId)
        if (match) return match
      }
    }
    if (shiftId) {
      const match = shifts.find((s) => s.id === shiftId)
      if (match) return match
    }
    return shifts.find((s) => s.isActive) ?? shifts[0]
  }

  const selectedShift = useMemo(() => shifts.find((s) => s.id === form.shiftId), [shifts, form.shiftId])

  const counts = useMemo(() => {
    let all = 0
    let ipqc = 0
    let qc = 0
    for (const s of schedules) {
      all++
      const m = s.module ?? s.activityModule ?? 'IPQC'
      if (m === 'IPQC') ipqc++
      else if (m === 'QC') qc++
    }
    return { ALL: all, IPQC: ipqc, QC: qc }
  }, [schedules])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return schedules.filter((s) => {
      const mod = s.module ?? s.activityModule ?? 'IPQC'
      if (tab !== 'ALL' && mod !== tab) return false
      if (workerFilter && !workerFilter.split(',').includes(s.workerId ?? '')) return false
      if (departmentFilter && !departmentFilter.split(',').includes(s.departmentId ?? '')) return false
      if (!q) return true
      return [
        s.workerName,
        s.workerEmployeeId,
        s.activityName,
        s.departmentName,
        s.machineName,
        s.shiftName,
        mod
      ].some((v) => v?.toLowerCase().includes(q))
    })
  }, [schedules, tab, workerFilter, departmentFilter, search])
  const page = usePagination(filtered, 25, `${tab}|${workerFilter}|${departmentFilter}|${search}`)
  const activeCount = schedules.filter((s) => s.isActive && !s.workerDisabled).length

  const openNew = () => {
    const firstWorker = workers[0]
    const initialRole: QualityModule = firstWorker?.workerQualityRole === 'QC' ? 'QC' : 'IPQC'
    const matchedShift = resolveShift(firstWorker?.shiftId, firstWorker?.id)
    setForm({
      ...emptyForm,
      targetType: 'WORKER',
      workerId: firstWorker?.id ?? '',
      module: initialRole,
      departmentId: firstWorker?.departmentId ?? '',
      activityId: '',
      shiftId: matchedShift?.id ?? '',
      startTime: matchedShift?.startTime ?? '',
      endTime: matchedShift?.endTime ?? ''
    })
    setFormError(null)
    setEditing('new')
  }

  const openEdit = (s: Schedule) => {
    const preset = PRESETS.some((p) => p.minutes === s.intervalMinutes) ? String(s.intervalMinutes) : 'custom'
    const isWorkerSched = Boolean(s.workerId) || !s.machineId
    const mod = s.module ?? s.activityModule ?? 'IPQC'
    const matchedShift = isWorkerSched ? resolveShift(null, s.workerId) : resolveShift(s.shiftId, null)

    const startTime = matchedShift?.startTime ?? s.startTime ?? ''
    const endTime = matchedShift?.endTime ?? s.endTime ?? ''

    setForm({
      targetType: isWorkerSched ? 'WORKER' : 'MACHINE',
      workerId: s.workerId ?? '',
      module: mod,
      departmentId: s.departmentId ?? '',
      activityId: s.activityId,
      machineId: s.machineId ?? '',
      shiftId: matchedShift?.id ?? s.shiftId ?? '',
      mode: s.mode ?? 'INTERVAL',
      preset,
      intervalMinutes: String(s.intervalMinutes),
      startTime,
      endTime,
      isActive: s.isActive
    })
    setFormError(null)
    setEditing(s)
  }

  const close = () => setEditing(null)

  const changePreset = (value: string) =>
    setForm((f) => ({ ...f, preset: value, intervalMinutes: value === 'custom' ? f.intervalMinutes : value }))

  const onWorkerChange = (wId: string) => {
    const w = workers.find((u) => u.id === wId)
    const allowed = w?.workerQualityRole ?? 'IPQC'
    let newMod: QualityModule = form.module
    if (allowed === 'QC') newMod = 'QC'
    else if (allowed === 'IPQC') newMod = 'IPQC'

    // Automatically use Worker's assigned Shift and populate Schedule Window from that Shift
    const targetShift = resolveShift(w?.shiftId, wId)

    setForm((f) => ({
      ...f,
      workerId: wId,
      module: newMod,
      departmentId: w?.departmentId ?? f.departmentId,
      activityId: '', // reset activity selection when worker changes
      shiftId: targetShift?.id ?? '',
      startTime: targetShift?.startTime ?? '',
      endTime: targetShift?.endTime ?? ''
    }))
  }

  const onShiftChange = (shiftId: string) => {
    const s = shifts.find((sh) => sh.id === shiftId)
    setForm((f) => ({
      ...f,
      shiftId,
      startTime: s?.startTime ?? '',
      endTime: s?.endTime ?? ''
    }))
  }

  const onTargetTypeChange = (targetType: TargetType) => {
    if (targetType === 'DEPARTMENT') {
      const targetShift = resolveShift(form.shiftId, null)
      setForm((f) => ({
        ...f,
        targetType,
        workerId: '',
        machineId: '',
        departmentId: f.departmentId || departments[0]?.id || '',
        shiftId: targetShift?.id ?? f.shiftId,
        startTime: targetShift?.startTime ?? f.startTime,
        endTime: targetShift?.endTime ?? f.endTime
      }))
    } else if (targetType === 'WORKER') {
      const w = workers.find((u) => u.id === form.workerId) ?? workers[0]
      const targetShift = resolveShift(w?.shiftId, w?.id)
      setForm((f) => ({
        ...f,
        targetType,
        workerId: w?.id ?? '',
        shiftId: targetShift?.id ?? '',
        startTime: targetShift?.startTime ?? '',
        endTime: targetShift?.endTime ?? ''
      }))
    } else {
      const targetShift = resolveShift(form.shiftId, null)
      setForm((f) => ({
        ...f,
        targetType,
        shiftId: targetShift?.id ?? f.shiftId,
        startTime: targetShift?.startTime ?? f.startTime,
        endTime: targetShift?.endTime ?? f.endTime
      }))
    }
  }

  // Automatically keep Shift and Schedule Window in sync with the selected worker's assigned shift
  useEffect(() => {
    if (!editing) return
    if (form.targetType === 'WORKER' && form.workerId) {
      const w = workers.find((u) => u.id === form.workerId)
      if (w?.shiftId) {
        const targetShift = shifts.find((sh) => sh.id === w.shiftId)
        if (targetShift) {
          if (form.shiftId !== targetShift.id || form.startTime !== targetShift.startTime || form.endTime !== targetShift.endTime) {
            setForm((f) => ({
              ...f,
              shiftId: targetShift.id,
              startTime: targetShift.startTime,
              endTime: targetShift.endTime
            }))
          }
        }
      }
    }
  }, [editing, form.targetType, form.workerId, workers, shifts, form.shiftId, form.startTime, form.endTime])

  const onModuleChange = (newMod: QualityModule) => {
    setForm((f) => ({
      ...f,
      module: newMod,
      activityId: '' // reset activity when switching module
    }))
  }

  /** Active workers of the chosen department whose quality role covers the chosen module. */
  const departmentWorkers = useMemo(
    () =>
      form.targetType !== 'DEPARTMENT' || !form.departmentId
        ? []
        : workers.filter((w) => {
            const role = w.workerQualityRole ?? 'IPQC'
            return w.departmentId === form.departmentId && (role === 'BOTH' || role === form.module)
          }),
    [workers, form.targetType, form.departmentId, form.module]
  )

  const interval = Number(form.intervalMinutes)
  const intervalValid = Number.isInteger(interval) && interval >= 5 && interval <= 1440
  const windowValid = HHMM.test(form.startTime) && HHMM.test(form.endTime) && form.startTime !== form.endTime

  /** The checks picked in the form: several when adding, one when editing. */
  const pickedActivityIds = form.activityId ? form.activityId.split(',').filter(Boolean) : []
  /** How many schedules the Create button makes: one per check, times the workers for a department. */
  const newCount = Math.max(pickedActivityIds.length, 1) * (form.targetType === 'DEPARTMENT' ? departmentWorkers.length : 1)
  const activityName = (id: string) => activities.find((a) => a.id === id)?.name ?? 'Check'

  /** Adds each schedule in turn; one that already exists is counted, not treated as an error. */
  const createMany = async (items: { label: string; body: Record<string, unknown> }[]) => {
    setSaving(true)
    setFormError(null)
    let created = 0
    let existing = 0
    const failed: string[] = []
    for (const { label, body } of items) {
      try {
        await api.post('/api/schedules', body)
        created++
      } catch (err) {
        if ((err as { status?: number })?.status === 409) existing++
        else failed.push(`${label}: ${errorText(err)}`)
      }
    }
    setSaving(false)
    schedulesApi.reload()
    const summary = `${created} created${existing ? `, ${existing} already existed` : ''}${failed.length ? `, ${failed.length} failed` : ''}`
    if (failed.length) {
      setFormError(`${summary}. ${failed.join(' · ')}`)
      return
    }
    notify('success', created === 1 && !existing ? 'Schedule created' : 'Schedules added', summary)
    setEditing(null)
  }

  /** One schedule per picked check for each worker of the department whose quality role covers the module, each on the worker's own shift. */
  const addForDepartment = async () => {
    if (!form.departmentId) return setFormError('Choose a department')
    if (pickedActivityIds.length === 0) return setFormError('Choose at least one check name')
    if (!intervalValid) return setFormError('Frequency must be a whole number of minutes between 5 and 1440')
    if (departmentWorkers.length === 0) return setFormError(`No active ${form.module} workers in this department`)
    const fallback = shifts.find((s) => s.id === form.shiftId)
    if (departmentWorkers.some((w) => !w.shiftId) && !fallback) return setFormError('Some workers have no shift: choose a shift for them')

    await createMany(
      departmentWorkers.flatMap((w) => {
        const shift = shifts.find((s) => s.id === w.shiftId) ?? fallback!
        return pickedActivityIds.map((activityId) => ({
          label: `${w.name} · ${activityName(activityId)}`,
          body: {
            workerId: w.id,
            module: form.module,
            departmentId: form.departmentId,
            activityId,
            machineId: null,
            shiftId: shift.id,
            mode: form.mode,
            intervalMinutes: interval,
            startTime: shift.startTime,
            endTime: shift.endTime,
            isActive: form.isActive
          }
        }))
      })
    )
  }

  const submit = async (e: React.SyntheticEvent) => {
    e.preventDefault()
    if (form.targetType === 'DEPARTMENT') return addForDepartment()
    if (!form.shiftId) return setFormError('Choose a shift for this schedule')
    if (form.targetType === 'WORKER') {
      if (!form.workerId) return setFormError('Choose a worker')
      if (pickedActivityIds.length === 0) return setFormError('Choose a check name')
      if (!windowValid) return setFormError('Valid start and end times are required from the selected shift')
      if (!intervalValid) return setFormError('Frequency must be a whole number of minutes between 5 and 1440')
    } else {
      if (!form.machineId) return setFormError('Choose a machine')
      if (pickedActivityIds.length === 0) return setFormError('Choose a check type')
      if (!windowValid) return setFormError('Valid start and end times are required from the selected shift')
      if (!intervalValid) return setFormError('Frequency must be between 5 and 1440 minutes')
    }

    let finalShiftId = form.shiftId
    let finalStartTime = form.startTime
    let finalEndTime = form.endTime
    if (form.targetType === 'WORKER') {
      const w = workers.find((u) => u.id === form.workerId)
      const targetShift = shifts.find((s) => s.id === w?.shiftId)
      if (targetShift) {
        finalShiftId = targetShift.id
        finalStartTime = targetShift.startTime
        finalEndTime = targetShift.endTime
      }
    }
    const bodyFor = (activityId: string) => ({
      workerId: form.targetType === 'WORKER' ? form.workerId : null,
      module: form.module,
      departmentId: form.departmentId || null,
      activityId,
      machineId: form.targetType === 'MACHINE' ? form.machineId : null,
      shiftId: finalShiftId,
      mode: form.mode,
      intervalMinutes: interval,
      startTime: finalStartTime,
      endTime: finalEndTime,
      isActive: form.isActive
    })
    if (editing === 'new') {
      await createMany(pickedActivityIds.map((id) => ({ label: activityName(id), body: bodyFor(id) })))
      return
    }

    setSaving(true)
    setFormError(null)
    try {
      if (editing) {
        await api.put(`/api/schedules/${editing.id}`, bodyFor(form.activityId))
        notify('success', 'Schedule updated', 'Upcoming checks were updated; completed history is kept.')
      }
      setEditing(null)
      schedulesApi.reload()
    } catch (err) {
      setFormError(errorText(err))
    } finally {
      setSaving(false)
    }
  }

  const remove = async () => {
    if (!deleting) return
    try {
      await api.del(`/api/schedules/${deleting.id}`)
      notify('success', 'Schedule deleted', `${deleting.activityName}. Upcoming checks were removed.`)
      schedulesApi.reload()
    } catch (err) {
      notify('error', 'Could not delete schedule', errorText(err))
    }
  }

  // Filtered check activities for the selected module
  const currentWorker = workers.find((w) => w.id === form.workerId)
  const workerAllowedModules: QualityModule[] = form.targetType !== 'WORKER' || currentWorker?.workerQualityRole === 'BOTH'
    ? ['IPQC', 'QC']
    : currentWorker?.workerQualityRole === 'QC'
      ? ['QC']
      : ['IPQC']

  const eligibleActivities = useMemo(() => {
    return activities.filter((a) => {
      if (a.module !== form.module) return false
      if (!a.isActive && !form.activityId.split(',').includes(a.id)) return false
      return true
    })
  }, [activities, form.module, form.activityId])

  // Preview
  const preview = useMemo(() => {
    if (!intervalValid || !windowValid) return null
    const times = slotTimes(form.startTime, form.endTime, interval)
    const shown = times.length <= 4 ? times.join(', ') : `${times.slice(0, 3).join(', ')} … ${times[times.length - 1]}`
    return { times, text: `${times.length === 1 ? 'Check at' : 'Checks at'} ${shown} (${times.length} checks/day)` }
  }, [intervalValid, windowValid, form.startTime, form.endTime, interval])

  const pickerError = schedulesApi.error || usersApi.error || activitiesApi.error

  return (
    <div className="space-y-5">
      <PageHeader
        icon={<CalendarClock className="w-4.5 h-4.5" />}
        title="Check Schedules"
        description={schedulesApi.data ? `${schedules.length} schedules · ${activeCount} active` : 'Routine IPQC and QC check reminders'}
        info="Schedule-based quality checks and routine reminders for IPQC and QC workers."
        actions={
          <div className="flex items-center gap-2">
            <LiveBadge state={live} />
            {canCreate && (
              <Button size="sm" variant="primary" onClick={openNew} icon={<Plus className="w-3.5 h-3.5" />}>
                Add Schedule
              </Button>
            )}
          </div>
        }
      />

      <DataState
        loading={schedulesApi.loading}
        error={schedulesApi.error}
        onRetry={schedulesApi.reload}
        empty={!schedulesApi.loading && schedules.length === 0}
        emptyText="No schedules configured yet. Click Add Schedule to create one."
      >
        <Card className="overflow-hidden">
          <Toolbar>
            <Segmented
              label="Filter by quality role"
              value={tab}
              onChange={setTab}
              options={(['ALL', 'IPQC', 'QC'] as TabType[]).map((t) => ({ value: t, label: t === 'ALL' ? 'All Roles' : t, count: counts[t] }))}
            />
            <SearchInput value={search} onChange={setSearch} label="Search schedules" placeholder="Search schedules…" />
            <MultiSelect hideLabel label="Worker" value={workerFilter} onChange={setWorkerFilter} allLabel="All workers" className="w-full sm:w-auto sm:min-w-[150px] sm:max-w-[220px]" options={workers.map((w) => ({ value: w.id, label: `${w.name} (${w.workerQualityRole ?? 'IPQC'})` }))} />
            <MultiSelect hideLabel label="Department" value={departmentFilter} onChange={setDepartmentFilter} allLabel="All departments" className="w-full sm:w-auto sm:min-w-[150px]" options={departments.map((d) => ({ value: d.id, label: d.name }))} />
            <ToolbarSpacer />
            <ResultCount shown={filtered.length} total={schedules.length} noun="schedules" />
          </Toolbar>

          {filtered.length === 0 ? (
            <EmptyState icon={<Search className="w-5 h-5" />} title="No schedules match the filters" compact />
          ) : (
            <div className="overflow-x-auto">
              <table className="data-table stack-sm">
                <thead>
                  <tr>
                    <th>Worker</th>
                    <th>Role</th>
                    <th>Check type</th>
                    <th>Shift window</th>
                    <th>Interval</th>
                    <th>Next due</th>
                    <th>Status</th>
                    {canWrite && <th className="text-right">Actions</th>}
                  </tr>
                </thead>
                <tbody>
                  {page.visible.map((s) => {
                    const mod = s.module ?? s.activityModule ?? 'IPQC'
                    return (
                      <tr key={s.id}>
                        <td className="whitespace-nowrap">
                          {s.workerName ? (
                            <div>
                              <div className="flex items-center gap-1.5">
                                <span className="font-semibold text-ink">{s.workerName}</span>
                                {s.workerQualityRole && (
                                  <span className={`${pill} font-medium ${QUALITY_ROLE_BADGE[s.workerQualityRole]}`} title="Worker quality role">
                                    {QUALITY_ROLE_LABEL[s.workerQualityRole]}
                                  </span>
                                )}
                              </div>
                              <span className="block font-mono text-[13px] text-ink-muted">{s.workerEmployeeId}</span>
                            </div>
                          ) : (
                            <div>
                              <span className="inline-flex items-center gap-1.5 font-semibold text-ink">
                                <Cpu className="w-3.5 h-3.5 text-ink-muted" aria-hidden />
                                {s.machineName ?? 'Machine schedule'}
                              </span>
                              <span className="block text-[13px] text-ink-muted">Legacy machine target</span>
                            </div>
                          )}
                        </td>
                        <td>
                          <span className={`${pill} tracking-wide ${QUALITY_ROLE_BADGE[mod]}`}>{mod}</span>
                        </td>
                        <td>
                          <span className="font-medium text-ink whitespace-nowrap">{s.activityName}</span>
                          {s.departmentName && <span className="block text-[13px] text-ink-muted whitespace-nowrap">{s.departmentName}</span>}
                        </td>
                        <td className="whitespace-nowrap">
                          {s.shiftName ? (
                            <div>
                              <span className="font-medium text-ink">{s.shiftName}</span>
                              <span className="block font-mono text-[13px] text-ink-muted tabular-nums">
                                {formatClockRange(s.startTime || s.shiftStartTime, s.endTime || s.shiftEndTime)}
                              </span>
                            </div>
                          ) : s.startTime && s.endTime ? (
                            <span className="font-mono text-ink tabular-nums">{formatClockRange(s.startTime, s.endTime)}</span>
                          ) : (
                            <span className="text-ink-muted">Whole day</span>
                          )}
                        </td>
                        <td>
                          <div className="flex flex-wrap items-center gap-1">
                            <span className={`${pill} font-medium bg-subtle text-ink ring-line`}>
                              <Repeat className="w-3 h-3 text-ink-muted" aria-hidden />
                              {frequencyLabel(s.intervalMinutes)}
                            </span>
                            {s.mode === 'JOB' && (
                              <span className={`${pill} font-medium bg-surface text-ink-secondary ring-line-strong`} title="Job-based schedule">
                                <Briefcase className="w-3 h-3" aria-hidden />
                                Job
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="whitespace-nowrap">
                          {s.nextDueAt ? (
                            <span className="inline-flex items-center gap-1 text-ink tabular-nums">
                              <Clock3 className="w-3 h-3 text-ink-muted" aria-hidden />
                              {formatDateTime(s.nextDueAt)}
                            </span>
                          ) : (
                            <span className="text-ink-faint">—</span>
                          )}
                          {s.lastSubmittedAt && <span className="block text-[13px] text-ink-muted">Last submitted {formatDateTime(s.lastSubmittedAt)}</span>}
                        </td>
                        <td>
                          <StatusBadge status={!s.isActive ? 'Paused' : s.workerDisabled ? 'DISABLED' : 'ACTIVE'} size="sm" />
                          {s.isActive && s.workerDisabled && (
                            <span className="block mt-0.5 text-[12.5px] text-ink-muted" title="Starts again when the worker's access is turned back on in Workers & Users">
                              Worker access is off
                            </span>
                          )}
                        </td>
                        {canWrite && (
                          <td className="text-right whitespace-nowrap" data-label="">
                            <div className="inline-flex gap-0.5">
                              {canEdit && (<IconButton label={`Edit ${s.activityName} schedule`} onClick={() => openEdit(s)}>
                                <Pencil className="w-3.5 h-3.5" />
                              </IconButton>)}
                              {canDelete && (<IconButton label={`Delete ${s.activityName} schedule`} tone="danger" onClick={() => setDeleting(s)}>
                                <Trash2 className="w-3.5 h-3.5" />
                              </IconButton>)}
                            </div>
                          </td>
                        )}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
          <Pagination page={page.page} pages={page.pages} total={page.total} pageSize={page.pageSize} onPage={page.setPage} noun="schedules" />
        </Card>
      </DataState>

      <Modal
        isOpen={editing !== null}
        onClose={close}
        title={editing === 'new' ? 'Add Check Schedule' : 'Edit Check Schedule'}
        subtitle="Configure schedule-based IPQC or QC checks for a worker without job dependency"
        maxWidth="lg"
        footer={
          <>
            <Button size="sm" variant="outline" onClick={close} disabled={saving}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" type="submit" form="schedule-form" loading={saving}>
              {editing !== 'new'
                ? 'Save Changes'
                : `Create ${newCount} Schedule${newCount === 1 ? '' : 's'}`}
            </Button>
          </>
        }
      >
        <form id="schedule-form" onSubmit={submit} className="space-y-3">
          <FormError message={formError} />
          {pickerError && <FormError message={`Could not load master data: ${pickerError}`} />}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label="Schedule Target" required>
              <Select
                value={form.targetType}
                onChange={(e) => onTargetTypeChange(e.target.value as TargetType)}
              >
                <option value="WORKER">Worker Schedule (Schedule-Based IPQC/QC)</option>
                {editing === 'new' && <option value="DEPARTMENT">Whole Department (every worker in it)</option>}
                {/* Machine schedules are no longer offered; the option stays only to show an old one being edited. */}
                {form.targetType === 'MACHINE' && <option value="MACHINE">Machine Schedule (Legacy)</option>}
              </Select>
            </Field>

            {form.targetType === 'WORKER' ? (
              <Field
                label="Worker"
                required
                hint={
                  currentWorker
                    ? `Quality Role: ${QUALITY_ROLE_LABEL[currentWorker.workerQualityRole ?? 'IPQC']}${
                        currentWorker.shiftName ? ` · Shift: ${currentWorker.shiftName}` : ''
                      }`
                    : undefined
                }
              >
                <Select value={form.workerId} onChange={(e) => onWorkerChange(e.target.value)} autoFocus>
                  <option value="">Choose worker…</option>
                  {workers.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name} ({w.employeeId}) — {QUALITY_ROLE_LABEL[w.workerQualityRole ?? 'IPQC']}{w.shiftName ? ` [${w.shiftName}]` : ''}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : form.targetType === 'DEPARTMENT' ? (
              <Field
                label="Department"
                required
                hint={
                  form.departmentId
                    ? `${departmentWorkers.length} active ${form.module} worker${departmentWorkers.length === 1 ? '' : 's'} will get the picked checks`
                    : undefined
                }
              >
                <Select value={form.departmentId} onChange={(e) => set('departmentId', e.target.value)} autoFocus>
                  <option value="">Choose department…</option>
                  {departments.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : (
              <Field label="Machine" required>
                <Select value={form.machineId} onChange={(e) => set('machineId', e.target.value)} autoFocus>
                  <option value="">Choose machine…</option>
                  {machines.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name} ({m.code})
                    </option>
                  ))}
                </Select>
              </Field>
            )}

            <Field
              label="Shift (Working Hours Source)"
              required
              hint={
                form.targetType === 'WORKER' && currentWorker?.shiftId
                  ? `Automatically selected from ${currentWorker.name}'s assigned shift (${currentWorker.shiftName || selectedShift?.name || 'Shift'})`
                  : form.targetType === 'DEPARTMENT'
                    ? "Each worker gets their own assigned shift; this one is used only for workers with no shift"
                  : form.targetType === 'WORKER'
                    ? 'Worker has no assigned shift in Workers master. Please select a shift.'
                    : 'Start and End times are taken directly from this shift'
              }
            >
              <Select
                value={form.shiftId}
                onChange={(e) => onShiftChange(e.target.value)}
                disabled={form.targetType === 'WORKER' && Boolean(currentWorker?.shiftId)}
              >
                <option value="">Choose shift…</option>
                {shifts.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({formatClockRange(s.startTime, s.endTime)}){s.isActive ? '' : ' (inactive)'}
                  </option>
                ))}
              </Select>
            </Field>

            <Field label="Role / Module" required hint="Separate IPQC and QC configurations">
              <Select
                value={form.module}
                onChange={(e) => onModuleChange(e.target.value as QualityModule)}
                disabled={form.targetType === 'WORKER' && currentWorker?.workerQualityRole !== 'BOTH' && workerAllowedModules.length === 1}
              >
                {workerAllowedModules.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </Select>
            </Field>

            {form.targetType !== 'DEPARTMENT' && (
              <div className="col-span-1 sm:col-span-2">
                <Field label="Department">
                  <Select value={form.departmentId} onChange={(e) => set('departmentId', e.target.value)}>
                    <option value="">Choose department (or inherit from check)…</option>
                    {departments.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>
            )}

            <div className="col-span-1 sm:col-span-2">
              <Field
                label="Check Name / Parameters"
                required
                hint={editing === 'new' ? `Pick one or more ${form.module} checks; each becomes its own schedule` : `Configured ${form.module} check parameters`}
              >
                {editing === 'new' ? (
                  <MultiSelect
                    hideLabel
                    label="Check names"
                    value={form.activityId}
                    onChange={(v) => set('activityId', v)}
                    allLabel="Choose checks…"
                    className="w-full"
                    options={eligibleActivities.map((a) => ({ value: a.id, label: `${a.name} (${a.module})` }))}
                  />
                ) : (
                  <Select value={form.activityId} onChange={(e) => set('activityId', e.target.value)}>
                    <option value="">Choose a check configuration…</option>
                    {eligibleActivities.map((a) => {
                      const paramsList = a.parameters
                        .filter((p) => p.isEnabled)
                        .map((p) => p.name)
                        .join(', ')
                      return (
                        <option key={a.id} value={a.id}>
                          {a.name} ({a.module}) — {paramsList || 'No parameters'}
                        </option>
                      )
                    })}
                  </Select>
                )}
                {activities.filter((a) => pickedActivityIds.includes(a.id)).map((picked) => (
                  <div key={picked.id} className="mt-2 p-2.5 rounded-md bg-subtle/60 border border-line text-[13.5px]">
                    <span className="font-semibold text-ink block mb-1">
                      {pickedActivityIds.length > 1 ? picked.name : 'Parameters for this check'} ({picked.parameters.filter((p) => p.isEnabled).length}):
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {picked.parameters
                        .filter((p) => p.isEnabled)
                        .map((p, idx) => (
                          <span
                            key={p.parameterId}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-surface ring-2 ring-inset ring-line text-ink text-[12.5px] font-medium"
                          >
                            <span className="text-[12.5px] text-accent font-semibold tabular-nums">{idx + 1}.</span>
                            {p.name}
                            {p.type === 'NUMBER' && p.unit && (
                              <span className="text-[12.5px] text-ink-muted">({p.unit})</span>
                            )}
                          </span>
                        ))}
                    </div>
                  </div>
                ))}
              </Field>
            </div>

            <div className="col-span-1 sm:col-span-2">
              <Field label="Interval (Frequency)" required hint="How often reminders trigger (e.g. Every 30 minutes, Every 1 hour)">
                <div className="flex gap-2">
                  <Select value={form.preset} onChange={(e) => changePreset(e.target.value)} className="flex-1">
                    {PRESETS.map((p) => (
                      <option key={p.minutes} value={String(p.minutes)}>
                        {p.label}
                      </option>
                    ))}
                    <option value="custom">Custom…</option>
                  </Select>
                  {form.preset === 'custom' && (
                    <div className="relative w-28 shrink-0">
                      <input
                        type="number"
                        min={5}
                        max={1440}
                        step={1}
                        value={form.intervalMinutes}
                        onChange={(e) => set('intervalMinutes', e.target.value)}
                        className={`${inputClass} pr-9`}
                        aria-label="Interval in minutes"
                      />
                      <span className="absolute right-2 top-2 text-[12.5px] text-ink-muted pointer-events-none">min</span>
                    </div>
                  )}
                </div>
              </Field>
            </div>

            <div className="col-span-1 sm:col-span-2 rounded-md border border-line p-3 space-y-2.5 bg-subtle/60">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <div>
                  <span className="flex items-center gap-1.5 text-[14px] font-semibold text-ink">
                    <CalendarRange className="w-3.5 h-3.5 text-ink-muted" aria-hidden />
                    Schedule Window (Start Time & End Time)
                  </span>
                  <span className="text-[12.5px] text-ink-secondary">
                    {selectedShift ? (
                      <>Directly synchronized from <strong>{selectedShift.name}</strong> ({formatClockRange(selectedShift.startTime, selectedShift.endTime)})</>
                    ) : (
                      'Please select a shift to populate the schedule window'
                    )}
                  </span>
                </div>
                {selectedShift && (
                  <span className="inline-flex items-center gap-1 h-5 px-2 rounded-full text-[12.5px] font-semibold bg-success-bg text-success ring-2 ring-inset ring-success-line">
                    Source: Shift Timings
                  </span>
                )}
              </div>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Start Time" required hint={selectedShift ? `Shift start: ${selectedShift.startTime}` : undefined}>
                  <TimeInput label="Start time" value={form.startTime} disabled={true} onChange={(v) => set('startTime', v)} />
                </Field>
                <Field label="End Time" required hint={selectedShift ? `Shift end: ${selectedShift.endTime}` : undefined}>
                  <TimeInput label="End time" value={form.endTime} disabled={true} onChange={(v) => set('endTime', v)} />
                </Field>
              </div>
            </div>
          </div>

          <Toggle checked={form.isActive} disabled={!canActivate} onChange={(v) => set('isActive', v)} label="Active" description={canActivate ? 'Inactive schedules do not generate notifications or checks.' : ACTIVATION_HINT} />

          {preview && (
            <div className="rounded-md border border-accent-line bg-accent-soft px-3 py-2 space-y-1 text-[13.5px]" role="status">
              <div className="flex items-start gap-1.5 text-ink">
                <CalendarClock className="w-3.5 h-3.5 shrink-0 mt-px text-accent" aria-hidden />
                <span>
                  <span className="font-mono font-medium">{preview.text}</span>
                </span>
              </div>
              <div className="text-ink-secondary">
                Notifications will be sent to the assigned worker's phone when each check becomes due.
              </div>
              {!form.isActive && <div className="text-ink-muted">Schedule is paused: no notifications or checks will be generated.</div>}
            </div>
          )}
        </form>
      </Modal>

      <ConfirmModal
        isOpen={deleting !== null}
        title="Delete check schedule"
        danger
        confirmLabel="Delete"
        message={
          <>
            Delete the <span className="font-semibold text-ink">{deleting?.activityName}</span> schedule? Upcoming checks are removed; completed history is kept.
          </>
        }
        onConfirm={remove}
        onClose={() => setDeleting(null)}
      />
    </div>
  )
}
