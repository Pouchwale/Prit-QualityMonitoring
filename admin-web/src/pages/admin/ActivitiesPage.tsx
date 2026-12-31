import React, { useMemo, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  Briefcase,
  Camera,
  CircleSlash,
  ClipboardList,
  Clock3,
  Cpu,
  FileText,
  Hash,
  Info,
  ListChecks,
  Pencil,
  Plus,
  Search,
  ShieldCheck,
  Trash2,
  Video,
  X
} from 'lucide-react'
import type { Activity, AppliesWhen, Department, Machine, Parameter, ParameterFrequency, ParameterType, QualityModule, Schedule, Shift, User } from '../../types'
import { api, errorText } from '../../lib/api'
import { NotificationDevicesSection } from './NotificationDevicesSection'
import { useApi } from '../../lib/useApi'
import { useModuleActions, useCanActivate, ACTIVATION_HINT } from '../../lib/auth'
import { PARAMETER_TYPE_LABEL } from '../../lib/format'
import { Button } from '../../components/common/Button'
import { Modal } from '../../components/common/Modal'
import { ConfirmModal } from '../../components/common/ConfirmModal'
import { PageHeader } from '../../components/common/PageHeader'
import { DataState } from '../../components/common/DataState'
import { StatusBadge } from '../../components/common/StatusBadge'
import { useToast } from '../../components/common/Toast'
import { Field, FormError, MultiSelectList, Select, TextArea, TextInput, Toggle, inputClass } from '../../components/common/Form'
import { Card, EmptyState } from '../../components/ui/Card'
import { IconButton, ResultCount, SearchInput, Segmented, Toolbar, ToolbarSpacer } from '../../components/ui/Toolbar'
import { Pagination, usePagination } from '../../components/ui/Pagination'
import { ReasonsSection } from './ReasonsSection'

interface FormParameter {
  parameterId: string
  isRequired: boolean
  isEnabled: boolean
  /** Per-parameter evidence: the worker captures it on that parameter's card. */
  requirePhoto: boolean
  requireVideo: boolean
  allowNa: boolean
  appliesWhen: AppliesWhen
  /** Job-based check types: checked at job start, every intervalMinutes, or at job end. */
  frequency: ParameterFrequency
  intervalMinutes: number
}

/** The "When checked" choices of a job-based check type's parameter. */
const FREQUENCY_CHOICES = [
  { value: 'JOB_START', label: 'Job start' },
  { value: '60', label: 'Every 1 hour' },
  { value: '120', label: 'Every 2 hours' },
  { value: '180', label: 'Every 3 hours' },
  { value: 'CUSTOM', label: 'Custom interval' },
  { value: 'JOB_END', label: 'Job end' }
] as const

const frequencyChoice = (p: FormParameter) =>
  p.frequency !== 'INTERVAL' ? p.frequency : ([60, 120, 180].includes(p.intervalMinutes) ? (String(p.intervalMinutes) as '60' | '120' | '180') : 'CUSTOM')

interface ActivityForm {
  name: string
  code: string
  module: QualityModule
  departmentId: string
  description: string
  isActive: boolean
  requireJobNo: boolean
  requirePhoto: boolean
  requireVideo: boolean
  allowManual: boolean
  reminderOnly: boolean
  /** SHIFT: checks from shift schedules. JOB: per job, each parameter at its own frequency. */
  monitoring: 'SHIFT' | 'JOB'
  graceMinutes: string
  /** Array order = order on the worker form. */
  parameters: FormParameter[]
  machineIds: string[]
}

/** Request body for POST / PUT /api/activities. */
interface ActivityBody {
  name: string
  code: string
  module: QualityModule
  departmentId: string | null
  description: string | null
  requirePhoto: boolean
  requireVideo: boolean
  requireJobNo: boolean
  allowManual: boolean
  reminderOnly: boolean
  monitoring: 'SHIFT' | 'JOB'
  graceMinutes: number
  isActive: boolean
  parameters: FormParameter[]
  machineIds: string[]
}

/** Display info for a parameter row in the form. */
interface ParameterInfo {
  name: string
  code: string
  type: ParameterType
  unit: string | null
  isActive: boolean
}

const emptyForm: ActivityForm = {
  name: '',
  code: '',
  module: 'IPQC',
  departmentId: '',
  description: '',
  isActive: true,
  requireJobNo: true,
  requirePhoto: true,
  requireVideo: false,
  allowManual: true,
  reminderOnly: false,
  monitoring: 'SHIFT',
  graceMinutes: '20',
  parameters: [],
  machineIds: []
}

const formFromActivity = (a: Activity): ActivityForm => ({
  name: a.name,
  code: a.code,
  module: a.module ?? 'IPQC',
  departmentId: a.departmentId ?? '',
  description: a.description ?? '',
  isActive: a.isActive,
  requireJobNo: a.requireJobNo,
  requirePhoto: a.requirePhoto,
  requireVideo: a.requireVideo,
  allowManual: a.allowManual,
  reminderOnly: a.reminderOnly,
  monitoring: a.monitoring ?? 'SHIFT',
  graceMinutes: String(a.graceMinutes ?? 20),
  parameters: a.parameters.map((p) => ({
    parameterId: p.parameterId,
    isRequired: p.isRequired,
    isEnabled: p.isEnabled,
    requirePhoto: p.requirePhoto,
    requireVideo: p.requireVideo,
    allowNa: p.allowNa,
    appliesWhen: p.appliesWhen,
    frequency: p.frequency ?? 'INTERVAL',
    intervalMinutes: p.intervalMinutes ?? 60
  })),
  machineIds: [...a.machineIds]
})

/** A small neutral chip, e.g. a check type code. */
const chip = 'inline-flex items-center h-5 px-1.5 rounded bg-subtle ring-2 ring-inset ring-line text-[12.5px] text-ink-secondary whitespace-nowrap'

/** IPQC (in-process) or QC (finished goods): the label says which, the tint only groups them. */
const ModulePill: React.FC<{ module: QualityModule }> = ({ module }) => (
  <span
    className={`inline-flex items-center h-5 px-2 rounded-full text-[12.5px] font-semibold tracking-wide ring-2 ring-inset whitespace-nowrap ${
      module === 'QC' ? 'bg-surface text-ink ring-line-strong' : 'bg-accent-soft text-accent-strong ring-accent-line'
    }`}
    title={module === 'QC' ? 'QC (Finished / Pouch Quality)' : 'IPQC (In-Process Quality)'}
  >
    {module}
  </span>
)

/** How checks are created: from shift schedules or per job. */
const ModePill: React.FC<{ mode: 'SHIFT' | 'JOB' }> = ({ mode }) => (
  <span className="inline-flex items-center gap-1 h-5 px-2 rounded-full bg-subtle text-ink-secondary ring-2 ring-inset ring-line text-[12.5px] font-medium whitespace-nowrap">
    {mode === 'JOB' ? <Briefcase className="w-3 h-3" aria-hidden /> : <Clock3 className="w-3 h-3" aria-hidden />}
    {mode === 'JOB' ? 'Job' : 'Shift'}
  </span>
)

/** One required evidence item as an icon tile; the name is its tooltip and accessible text. */
const EvidenceIcon: React.FC<{ icon: React.ReactNode; label: string }> = ({ icon, label }) => (
  <span className="w-6 h-6 inline-flex items-center justify-center rounded-md bg-due-bg text-due ring-2 ring-inset ring-due-line" title={label}>
    <span aria-hidden>{icon}</span>
    <span className="sr-only">{label}</span>
  </span>
)

/** One step of the check type form: a numbered heading, a short line and the fields. */
const Section: React.FC<{ step: number; title: string; description?: string; icon?: React.ReactNode; hidden?: boolean; children: React.ReactNode }> = ({
  step,
  title,
  description,
  icon,
  hidden,
  children
}) => (
  <section hidden={hidden} className="rounded-lg border border-line bg-surface" aria-labelledby={`check-type-step-${step}`}>
    <div className="flex items-center gap-2.5 px-3.5 py-2.5 border-b border-line bg-subtle/50 rounded-t-lg">
      <span
        className="w-6 h-6 shrink-0 rounded-full bg-accent-soft text-accent-strong ring-2 ring-inset ring-accent-line text-[13px] font-semibold tabular-nums flex items-center justify-center"
        aria-hidden
      >
        {step}
      </span>
      <div className="min-w-0 flex-1">
        <h4 id={`check-type-step-${step}`} className="text-[14.5px] font-semibold text-ink leading-tight">
          <span className="sr-only">Step {step}: </span>
          {title}
        </h4>
        {description && <p className="text-[13px] text-ink-muted leading-snug">{description}</p>}
      </div>
      {icon && (
        <span className="text-ink-faint shrink-0" aria-hidden>
          {icon}
        </span>
      )}
    </div>
    <div className="p-3.5 space-y-3">{children}</div>
  </section>
)

/** A short explanation under a group of fields. */
const Hint: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <p className="flex items-start gap-1.5 text-[13px] text-ink-muted leading-snug">
    <Info className="w-3.5 h-3.5 mt-px shrink-0 text-ink-faint" aria-hidden />
    <span>{children}</span>
  </p>
)

const TOTAL_STEPS = 5
const STEP_TITLES = ['Details', 'Worker form requirements', 'When it is checked', 'Parameters on this form', 'Machines']

/** Schedules made together with a new shift-based check type (one per worker and machine). */
interface ScheduleSetup {
  /** Make the schedules when the check type is created. */
  on: boolean
  /** DEPT: every active worker of the check type's department. PICK: the workers chosen. */
  who: 'DEPT' | 'PICK'
  workerIds: string[]
  /** '15', '30', '60', '120' or 'OTHER' (then `customMinutes`). */
  every: string
  customMinutes: string
  shiftId: string
  /** Each machine goes to one worker instead of every worker checking every machine. */
  split: boolean
  /** Split only: machine id to the worker who checks it. */
  assign: Record<string, string>
}

const emptySchedule: ScheduleSetup = { on: true, who: 'DEPT', workerIds: [], every: '30', customMinutes: '45', shiftId: '', split: false, assign: {} }

const EVERY_CHOICES = [
  { value: '15', label: '15 min' },
  { value: '30', label: '30 min' },
  { value: '60', label: '1 hour' },
  { value: '120', label: '2 hours' },
  { value: 'OTHER', label: 'Other' }
] as const

const minutesLabel = (m: number) => (m % 60 === 0 ? `${m / 60} hour${m === 60 ? '' : 's'}` : `${m} min`)

/** A pill-shaped choice button in the PouchWale style. */
const Pill: React.FC<{ on: boolean; onClick: () => void; children: React.ReactNode; dark?: boolean }> = ({ on, onClick, children, dark }) => (
  <button
    type="button"
    onClick={onClick}
    aria-pressed={on}
    className={`h-8 px-3.5 rounded-full border-2 border-ink text-[13px] font-bold whitespace-nowrap transition-colors ${
      on ? (dark ? 'bg-pw-ink text-white' : 'bg-pw-pink text-white') : 'bg-surface text-ink hover:bg-subtle'
    }`}
  >
    {children}
  </button>
)

const iconButton =
  'w-9 h-9 lg:w-6 lg:h-6 flex items-center justify-center rounded text-ink-muted hover:text-ink hover:bg-subtle disabled:opacity-30 disabled:hover:bg-transparent disabled:cursor-not-allowed'

export const ActivitiesPage: React.FC = () => {
  const canActivate = useCanActivate()
  const { canCreate, canEdit, canDelete, canWrite } = useModuleActions('activities')
  const notify = useToast()
  const { data, error, loading, reload } = useApi<Activity[]>('/api/activities')
  const { data: allParameters } = useApi<Parameter[]>('/api/parameters')
  const { data: machines } = useApi<Machine[]>('/api/machines')
  const { data: departments } = useApi<Department[]>('/api/departments')
  const { data: users } = useApi<User[]>('/api/users')
  const { data: shiftList } = useApi<Shift[]>('/api/shifts')
  const { data: scheduleList, reload: reloadSchedules } = useApi<Schedule[]>('/api/schedules')
  const schedulesByActivity = useMemo(() => {
    const map = new Map<string, Schedule[]>()
    for (const s of scheduleList ?? []) map.set(s.activityId, [...(map.get(s.activityId) ?? []), s])
    return map
  }, [scheduleList])
  /** A check type's schedules that are one worker on one machine: the ones this form manages. */
  const pairSchedulesOf = (activityId: string) => (schedulesByActivity.get(activityId) ?? []).filter((s) => s.workerId && s.machineId)

  const [search, setSearch] = useState('')
  const [sched, setSched] = useState<ScheduleSetup>(emptySchedule)
  const updateSched = (patch: Partial<ScheduleSetup>) => setSched((s) => ({ ...s, ...patch }))

  const [formOpen, setFormOpen] = useState(false)
  const [editing, setEditing] = useState<Activity | null>(null)
  const [form, setForm] = useState<ActivityForm>(emptyForm)
  const [formError, setFormError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [addParameterId, setAddParameterId] = useState('')
  const [step, setStep] = useState(1)

  const [deleting, setDeleting] = useState<Activity | null>(null)
  const [moduleFilter, setModuleFilter] = useState<'ALL' | 'IPQC' | 'QC'>('ALL')

  const activities = useMemo(() => data ?? [], [data])
  const visible = useMemo(() => {
    const q = search.trim().toLowerCase()
    return activities.filter((a) => {
      if (moduleFilter !== 'ALL' && a.module !== moduleFilter) return false
      if (!q) return true
      return [a.name, a.code, a.departmentName ?? '', a.description ?? '', a.module].some((s) => s.toLowerCase().includes(q))
    })
  }, [activities, search, moduleFilter])
  const page = usePagination(visible, 25, `${search}|${moduleFilter}`)
  const activeCount = activities.filter((a) => a.isActive).length
  const moduleCount = (m: QualityModule) => activities.filter((a) => (a.module ?? 'IPQC') === m).length

  const machineById = useMemo(() => new Map((machines ?? []).map((m) => [m.id, m])), [machines])

  /** Parameter details from the global list, falling back to what the activity returned. */
  const parameterInfo = useMemo(() => {
    const map = new Map<string, ParameterInfo>()
    for (const a of activities) {
      for (const p of a.parameters) {
        map.set(p.parameterId, { name: p.name, code: p.code, type: p.type, unit: p.unit, isActive: p.parameterActive })
      }
    }
    for (const p of allParameters ?? []) {
      map.set(p.id, { name: p.name, code: p.code, type: p.type, unit: p.unit, isActive: p.isActive })
    }
    return map
  }, [activities, allParameters])

  const update = <K extends keyof ActivityForm>(key: K, value: ActivityForm[K]) => setForm((f) => ({ ...f, [key]: value }))

  const openAdd = () => {
    setEditing(null)
    setForm(emptyForm)
    setSched(emptySchedule)
    setFormError(null)
    setAddParameterId('')
    setStep(1)
    setFormOpen(true)
  }

  const openEdit = (a: Activity) => {
    setEditing(a)
    setForm(formFromActivity(a))
    // Start from the check type's current schedules; nothing changes until "Change the schedules" is on.
    const current = pairSchedulesOf(a.id).filter((s) => s.isActive)
    const workerIds = [...new Set(current.map((s) => s.workerId!))]
    const machineIds = [...new Set(current.map((s) => s.machineId!))]
    const first = current[0]
    const deptIds = (users ?? [])
      .filter((u) => u.role === 'WORKER' && u.isActive && u.departmentId === a.departmentId && (u.workerQualityRole === 'BOTH' || u.workerQualityRole === a.module))
      .map((u) => u.id)
    const wholeDept = !!a.departmentId && workerIds.length > 0 && deptIds.length === workerIds.length && deptIds.every((id) => workerIds.includes(id))
    const preset = first && ['15', '30', '60', '120'].includes(String(first.intervalMinutes)) ? String(first.intervalMinutes) : 'OTHER'
    setSched({
      on: false,
      who: wholeDept ? 'DEPT' : 'PICK',
      workerIds,
      every: first ? preset : '30',
      customMinutes: first ? String(first.intervalMinutes) : '45',
      shiftId: first?.shiftId ?? '',
      split: current.length > 0 && current.length < workerIds.length * machineIds.length,
      assign: Object.fromEntries(current.map((s) => [s.machineId!, s.workerId!]))
    })
    setFormError(null)
    setAddParameterId('')
    setStep(1)
    setFormOpen(true)
  }

  const closeForm = () => {
    if (!saving) setFormOpen(false)
  }

  // ----- parameter list editing -----
  const updateParameter = (index: number, patch: Partial<FormParameter>) =>
    update(
      'parameters',
      form.parameters.map((p, i) => (i === index ? { ...p, ...patch } : p))
    )

  const moveParameter = (index: number, direction: -1 | 1) => {
    const target = index + direction
    if (target < 0 || target >= form.parameters.length) return
    const next = [...form.parameters]
    ;[next[index], next[target]] = [next[target], next[index]]
    update('parameters', next)
  }

  const removeParameter = (index: number) =>
    update(
      'parameters',
      form.parameters.filter((_, i) => i !== index)
    )

  /**
   * A check type may only use the parameters of its own department. A parameter with no department
   * is unassigned and fits every check type; a check type with no department can use anything.
   */
  const forThisDepartment = (p: Parameter) => !form.departmentId || p.departmentIds.length === 0 || p.departmentIds.includes(form.departmentId)
  const unused = (allParameters ?? []).filter((p) => !form.parameters.some((fp) => fp.parameterId === p.id))
  const availableParameters = unused.filter(forThisDepartment)
  const hiddenByDepartment = unused.length - availableParameters.length

  const addParameter = () => {
    const parameter = availableParameters.find((p) => p.id === addParameterId)
    if (!parameter) return
    update('parameters', [
      ...form.parameters,
      {
        parameterId: parameter.id,
        isRequired: parameter.isRequired,
        isEnabled: true,
        requirePhoto: false,
        requireVideo: false,
        allowNa: false,
        appliesWhen: 'ALWAYS',
        frequency: 'INTERVAL',
        intervalMinutes: 60
      }
    ])
    setAddParameterId('')
  }

  // ----- save / delete -----
  /** Returns the step and message of the first problem on steps 1 to `upTo`, or null. */
  const findProblem = (upTo: number): { step: number; message: string } | null => {
    if (upTo >= 1 && (!form.name.trim() || !form.code.trim())) return { step: 1, message: 'Name and code are required' }
    if (form.monitoring === 'JOB') {
      const grace = Number(form.graceMinutes)
      if (upTo >= 3 && (!Number.isInteger(grace) || grace < 5 || grace > 240)) return { step: 3, message: 'Grace must be 5 to 240 minutes' }
      const bad = form.parameters.find((p) => p.frequency === 'INTERVAL' && (!Number.isInteger(p.intervalMinutes) || p.intervalMinutes < 5 || p.intervalMinutes > 1440))
      if (upTo >= 4 && bad) return { step: 4, message: `${parameterInfo.get(bad.parameterId)?.name ?? 'A parameter'}: the interval must be 5 to 1440 minutes` }
    }
    if (makeSchedules && upTo >= 3) {
      if (schedWorkers.length === 0) return { step: 3, message: 'Choose who checks: no active worker found' }
      if (!Number.isInteger(everyMinutes) || everyMinutes < 5 || everyMinutes > 1440) return { step: 3, message: 'How often must be 5 to 1440 minutes' }
      if (!schedShift) return { step: 3, message: 'Add a shift first (Shifts page)' }
    }
    if (makeSchedules && upTo >= 5 && form.machineIds.length === 0) return { step: 5, message: 'Pick the machines to check, or turn off the schedules switch in step 3' }
    return null
  }

  const goNext = () => {
    const problem = findProblem(step)
    if (problem) {
      setStep(problem.step)
      return setFormError(problem.message)
    }
    setFormError(null)
    setStep((s) => Math.min(TOTAL_STEPS, s + 1))
  }

  const goBack = () => {
    setFormError(null)
    setStep((s) => Math.max(1, s - 1))
  }

  const submit = async (e?: React.SyntheticEvent) => {
    e?.preventDefault()
    if (step < TOTAL_STEPS) return goNext()
    const grace = Number(form.graceMinutes)
    const problem = findProblem(TOTAL_STEPS)
    if (problem) {
      setStep(problem.step)
      return setFormError(problem.message)
    }
    const body: ActivityBody = {
      name: form.name.trim(),
      code: form.code.trim(),
      module: form.module ?? 'IPQC',
      departmentId: form.departmentId || null,
      description: form.description.trim() || null,
      requirePhoto: form.requirePhoto,
      requireVideo: form.requireVideo,
      requireJobNo: form.requireJobNo,
      allowManual: form.allowManual,
      reminderOnly: form.reminderOnly,
      monitoring: form.monitoring,
      graceMinutes: Number.isInteger(grace) && grace >= 5 ? grace : 20,
      isActive: form.isActive,
      parameters: form.parameters,
      machineIds: form.machineIds
    }

    setSaving(true)
    setFormError(null)
    try {
      let activityId = editing?.id ?? ''
      if (editing) await api.put(`/api/activities/${editing.id}`, body)
      else activityId = (await api.post<Activity>('/api/activities', body)).id

      const title = editing ? 'Check type updated' : 'Check type created'
      if (makeSchedules && schedShift) {
        const { changed, failed } = await syncSchedules(activityId, schedShift)
        if (failed.length) notify('warning', `${title}, but ${failed.length} schedule change${failed.length === 1 ? '' : 's'} failed`, failed[0])
        else notify('success', title, `${body.name}: ${schedulePairs.length} schedule${schedulePairs.length === 1 ? '' : 's'}, every ${everyLabel}${changed ? '' : ' (no change)'}.`)
        reloadSchedules()
      } else {
        notify('success', title, `${body.name} — changes apply to the worker app now.`)
      }
      setFormOpen(false)
      reload()
    } catch (err) {
      setFormError(errorText(err))
    } finally {
      setSaving(false)
    }
  }

  /**
   * Makes the check type's worker-and-machine schedules match the form: missing ones are made, ones
   * no longer wanted are switched off (kept for history), and changed ones are updated.
   */
  const syncSchedules = async (activityId: string, shift: Shift) => {
    const existing = editing ? pairSchedulesOf(activityId) : []
    const key = (workerId: string, machineId: string) => `${workerId}|${machineId}`
    const wanted = new Set(schedulePairs.map((p) => key(p.workerId, p.machineId)))
    const bodyFor = (workerId: string, machineId: string, isActive: boolean) => ({
      activityId,
      workerId,
      machineId,
      shiftId: shift.id,
      departmentId: form.departmentId || null,
      module: form.module,
      mode: 'INTERVAL',
      intervalMinutes: everyMinutes,
      startTime: shift.startTime,
      endTime: shift.endTime,
      isActive
    })
    const shiftOf = (workerId: string) => users?.find((u) => u.id === workerId)?.shiftId ?? shift.id
    let changed = 0
    const failed: string[] = []
    const run = async (call: () => Promise<unknown>) => {
      try {
        await call()
        changed++
      } catch (err) {
        failed.push(errorText(err))
      }
    }
    for (const p of schedulePairs) {
      const same = existing.filter((s) => s.workerId === p.workerId && s.machineId === p.machineId)
      const current = same.find((s) => s.isActive) ?? same[0]
      if (!current) await run(() => api.post('/api/schedules', bodyFor(p.workerId, p.machineId, true)))
      else if (!current.isActive || current.intervalMinutes !== everyMinutes || (current.shiftId ?? '') !== shiftOf(p.workerId))
        await run(() => api.put(`/api/schedules/${current.id}`, bodyFor(p.workerId, p.machineId, true)))
    }
    for (const s of existing) {
      if (s.isActive && !wanted.has(key(s.workerId!, s.machineId!)))
        await run(() => api.put(`/api/schedules/${s.id}`, { ...bodyFor(s.workerId!, s.machineId!, false), intervalMinutes: s.intervalMinutes, shiftId: s.shiftId ?? shift.id }))
    }
    return { changed, failed }
  }

  const confirmDelete = async () => {
    if (!deleting) return
    try {
      const { result } = await api.del(`/api/activities/${deleting.id}`)
      if (result === 'disabled') {
        notify('warning', 'Check type disabled', `${deleting.name} already has quality checks or schedules, so it was disabled instead of deleted to keep history.`)
      } else {
        notify('success', 'Check type deleted', deleting.name)
      }
      reload()
    } catch (err) {
      notify('error', 'Could not delete check type', errorText(err))
    }
  }

  const departmentOptions = (departments ?? []).filter((d) => d.isActive || d.id === form.departmentId)
  const machineItems = (machines ?? [])
    .filter((m) => m.isActive || form.machineIds.includes(m.id))
    .map((m) => ({ id: m.id, label: m.isActive ? m.name : `${m.name} (inactive)`, detail: m.code }))

  const enabledOnForm = form.parameters.filter((p) => p.isEnabled).length

  // ----- schedules made with a new shift-based check type -----
  const makeSchedules = form.monitoring === 'SHIFT' && sched.on
  /** Active workers whose quality role covers this check type's module. */
  const moduleWorkers = (users ?? []).filter(
    (u) => u.role === 'WORKER' && u.isActive && (u.workerQualityRole === 'BOTH' || u.workerQualityRole === form.module)
  )
  const departmentWorkers = form.departmentId ? moduleWorkers.filter((u) => u.departmentId === form.departmentId) : []
  const departmentName = departmentOptions.find((d) => d.id === form.departmentId)?.name
  const who = form.departmentId ? sched.who : 'PICK'
  const schedWorkers = who === 'DEPT' ? departmentWorkers : moduleWorkers.filter((u) => sched.workerIds.includes(u.id))
  const activeShifts = (shiftList ?? []).filter((s) => s.isActive)
  const schedShift = activeShifts.find((s) => s.id === sched.shiftId) ?? activeShifts[0]
  const everyMinutes = sched.every === 'OTHER' ? Number(sched.customMinutes) : Number(sched.every)
  const everyLabel = sched.every === 'OTHER' ? `${sched.customMinutes} min` : EVERY_CHOICES.find((c) => c.value === sched.every)?.label
  /** Split: who checks each picked machine. A machine not moved by hand goes to the workers in even blocks. */
  const machineOwner = (machineId: string, index: number) => {
    const chosen = sched.assign[machineId]
    if (chosen && schedWorkers.some((w) => w.id === chosen)) return chosen
    return schedWorkers[Math.floor((index * schedWorkers.length) / Math.max(form.machineIds.length, 1))]?.id
  }
  /** The schedules Create makes: one per worker and machine. */
  const schedulePairs: { workerId: string; machineId: string }[] = sched.split
    ? form.machineIds.flatMap((m, i) => {
        const w = machineOwner(m, i)
        return w ? [{ workerId: w, machineId: m }] : []
      })
    : schedWorkers.flatMap((w) => form.machineIds.map((m) => ({ workerId: w.id, machineId: m })))

  return (
    <div className="space-y-5">
      <PageHeader
        icon={<ClipboardList className="w-4.5 h-4.5" />}
        title="Check Types"
        description={data ? `${activeCount} active · ${activities.length} total` : 'Parameters, evidence and machines per check'}
        info="What workers fill in for each quality check: parameters, evidence and machines. Changes apply to the worker app immediately."
        actions={
          canCreate && (
            <Button size="sm" variant="primary" onClick={openAdd} icon={<Plus className="w-3.5 h-3.5" />}>
              Add Check Type
            </Button>
          )
        }
      />

      {/* Module Notification Devices Configuration Section */}
      <NotificationDevicesSection />

      <DataState
        loading={loading}
        error={error}
        onRetry={reload}
        empty={data === null ? undefined : activities.length === 0}
        emptyText="No check types yet. Add the first one."
      >
        <Card className="overflow-hidden">
          <Toolbar>
            <SearchInput value={search} onChange={setSearch} label="Search check types" placeholder="Search check types…" />
            <Segmented
              label="Filter by module"
              value={moduleFilter}
              onChange={setModuleFilter}
              options={[
                { value: 'ALL', label: 'All Modules', count: activities.length },
                { value: 'IPQC', label: 'IPQC', count: moduleCount('IPQC') },
                { value: 'QC', label: 'QC', count: moduleCount('QC') }
              ]}
            />
            <ToolbarSpacer />
            <ResultCount shown={visible.length} total={activities.length} noun="check types" />
          </Toolbar>

          {visible.length === 0 ? (
            <EmptyState icon={<Search className="w-5 h-5" />} title="No check types match the search." compact />
          ) : (
            <div className="overflow-x-auto">
              <table className="data-table stack-sm">
                <thead>
                  <tr>
                    <th>Check type</th>
                    <th>Module</th>
                    <th>Schedule</th>
                    <th>Department</th>
                    <th>Parameters</th>
                    <th>Evidence</th>
                    <th className="num">Machines</th>
                    <th>Status</th>
                    {canWrite && <th className="text-right">Actions</th>}
                  </tr>
                </thead>
                <tbody>
                  {page.visible.map((a) => {
                    const shown = a.parameters.filter((p) => p.isEnabled && p.parameterActive)
                    const machineNames = a.machineIds.map((id) => machineById.get(id)?.name).filter(Boolean)
                    const hasEvidence = a.requireJobNo || a.requirePhoto || a.requireVideo
                    return (
                      <tr key={a.id}>
                        <td>
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className={`font-semibold ${a.isActive ? 'text-ink' : 'text-ink-muted'}`}>{a.name}</span>
                            <span className={`${chip} font-mono`} title="Code">
                              {a.code}
                            </span>
                          </div>
                          {a.description && <span className="block text-[13px] text-ink-muted truncate max-w-xs">{a.description}</span>}
                        </td>
                        <td>
                          <ModulePill module={a.module ?? 'IPQC'} />
                        </td>
                        <td className="whitespace-nowrap">
                          {(a.monitoring ?? 'SHIFT') === 'JOB' ? (
                            <ModePill mode="JOB" />
                          ) : (
                            (() => {
                              const list = (schedulesByActivity.get(a.id) ?? []).filter((s) => s.isActive)
                              if (!list.length) return <span className="text-[13.5px] text-ink-faint">No schedule</span>
                              const mins = [...new Set(list.map((s) => s.intervalMinutes))].sort((x, y) => x - y)
                              const workerCount = new Set(list.map((s) => s.workerId).filter(Boolean)).size
                              return (
                                <>
                                  <span className="font-semibold text-ink">Every {mins.map(minutesLabel).join(' / ')}</span>
                                  <span className="block text-[13px] text-ink-muted tabular-nums">
                                    {workerCount ? `${workerCount} worker${workerCount === 1 ? '' : 's'} · ` : ''}
                                    {list.length} schedule{list.length === 1 ? '' : 's'}
                                  </span>
                                </>
                              )
                            })()
                          )}
                        </td>
                        <td className="whitespace-nowrap text-ink-secondary">{a.departmentName ?? <span className="text-ink-faint">—</span>}</td>
                        <td>
                          <span className="whitespace-nowrap">
                            <span className="font-semibold text-ink tabular-nums">{shown.length}</span> <span className="text-ink-secondary">on form</span>
                            {shown.length !== a.parameters.length && (
                              <span className="text-ink-muted tabular-nums"> · {a.parameters.length - shown.length} off</span>
                            )}
                          </span>
                          {shown.length > 0 && (
                            <span className="block text-[13px] text-ink-muted max-w-[220px] truncate" title={shown.map((p) => p.name).join(', ')}>
                              {shown.map((p) => p.name).join(', ')}
                            </span>
                          )}
                        </td>
                        <td>
                          {hasEvidence ? (
                            <div className="flex items-center gap-1">
                              {a.requireJobNo && <EvidenceIcon icon={<Hash className="w-3.5 h-3.5" />} label="PO No. required" />}
                              {a.requirePhoto && <EvidenceIcon icon={<Camera className="w-3.5 h-3.5" />} label="Overall photo required" />}
                              {a.requireVideo && <EvidenceIcon icon={<Video className="w-3.5 h-3.5" />} label="Overall video required" />}
                            </div>
                          ) : (
                            <span className="text-[13.5px] text-ink-muted">None required</span>
                          )}
                        </td>
                        <td className="num whitespace-nowrap">
                          {a.machineIds.length ? (
                            <span className="text-ink" title={machineNames.join(', ')}>
                              {a.machineIds.length} <span className="text-ink-muted">machine{a.machineIds.length === 1 ? '' : 's'}</span>
                            </span>
                          ) : (
                            <span className="text-ink-faint">No machines</span>
                          )}
                        </td>
                        <td>
                          <StatusBadge status={a.isActive ? 'ACTIVE' : 'DISABLED'} size="sm" />
                        </td>
                        {canWrite && (
                          <td className="text-right whitespace-nowrap" data-label="">
                            <div className="inline-flex items-center gap-0.5">
                              {canEdit && (<IconButton label={`Edit ${a.name}`} onClick={() => openEdit(a)}>
                                <Pencil className="w-3.5 h-3.5" />
                              </IconButton>)}
                              {canDelete && (<IconButton label={`Delete ${a.name}`} tone="danger" onClick={() => setDeleting(a)}>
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
          <Pagination page={page.page} pages={page.pages} total={page.total} pageSize={page.pageSize} onPage={page.setPage} noun="check types" />
        </Card>
      </DataState>

      {/* What a worker may pick when a parameter cannot be read. Exception reasons are on Exception Configuration. */}
      <ReasonsSection
        title="N/A reasons"
        icon={<CircleSlash className="w-4 h-4" />}
        description="Why a parameter could not be read. A check with Not Applicable parameters still counts as Completed, never as a failure."
        endpoint="/api/monitoring-reasons"
        noun="N/A Reason"
        dialogSubtitle="Workers choose one of these when a parameter cannot be read"
        placeholder="e.g. No production"
      />

      {/* Create / edit */}
      <Modal
        isOpen={formOpen}
        onClose={closeForm}
        title={editing ? 'Edit Check Type' : 'Add Check Type'}
        subtitle="Saved changes apply to the worker app immediately"
        maxWidth="2xl"
        footer={
          <>
            <Button size="sm" variant="outline" onClick={closeForm} disabled={saving}>
              Cancel
            </Button>
            {step > 1 && (
              <Button size="sm" variant="outline" onClick={goBack} disabled={saving}>
                Back
              </Button>
            )}
            {step < TOTAL_STEPS ? (
              <Button size="sm" variant="primary" onClick={goNext} disabled={saving}>
                Next
              </Button>
            ) : (
              <Button size="sm" variant="primary" onClick={() => submit()} loading={saving}>
                {editing ? 'Save Changes' : 'Create Check Type'}
              </Button>
            )}
          </>
        }
      >
        <form onSubmit={submit} className="space-y-4">
          <div className="flex items-center gap-3" role="group" aria-label="Steps">
            <ol className="flex items-center gap-1.5">
              {STEP_TITLES.map((title, i) => {
                const n = i + 1
                const tone = n === step ? 'bg-pw-pink text-white' : n < step ? 'bg-pw-yellow text-ink' : 'bg-surface text-ink'
                return (
                  <li key={n}>
                    <button
                      type="button"
                      disabled={!editing && n > step}
                      onClick={() => {
                        if (n > step) {
                          const problem = findProblem(n - 1)
                          if (problem) {
                            setStep(problem.step)
                            return setFormError(problem.message)
                          }
                        }
                        setFormError(null)
                        setStep(n)
                      }}
                      aria-current={n === step ? 'step' : undefined}
                      aria-label={`Step ${n}: ${title}`}
                      title={title}
                      className={`w-7 h-7 rounded-full border-2 border-ink text-[13px] font-bold tabular-nums flex items-center justify-center ${tone} ${!editing && n > step ? 'cursor-default' : ''}`}
                    >
                      {n}
                    </button>
                  </li>
                )
              })}
            </ol>
            <p className="text-[13px] text-ink-muted tabular-nums">
              Step {step} of {TOTAL_STEPS}
            </p>
          </div>

          <FormError message={formError} />

          <Section step={1} hidden={step !== 1} title="Details" description="Name, module and department" icon={<FileText className="w-4 h-4" />}>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <Field label="Name" required className="sm:col-span-2">
                <TextInput value={form.name} onChange={(e) => update('name', e.target.value)} placeholder="e.g. Printing Hourly Check" autoFocus />
              </Field>
              <Field label="Code" required>
                <TextInput value={form.code} onChange={(e) => update('code', e.target.value)} placeholder="e.g. PRT-HOURLY" className="font-mono" />
              </Field>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <Field label="Quality Module" required hint="IPQC or QC determines which dedicated phone receives due alerts">
                <Select value={form.module} onChange={(e) => update('module', e.target.value as QualityModule)}>
                  <option value="IPQC">IPQC (In-Process Quality)</option>
                  <option value="QC">QC (Finished / Pouch Quality)</option>
                </Select>
              </Field>
              <Field label="Department" hint="Only this department's jobs get this check (a job's Item Code decides its department). No department: every job.">
                <Select value={form.departmentId} onChange={(e) => update('departmentId', e.target.value)}>
                  <option value="">No department</option>
                  {departmentOptions.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
                </Select>
              </Field>
              <div className="flex items-end pb-1.5">
                <Toggle
                  checked={form.isActive}
                  disabled={!canActivate}
                  onChange={(v) => update('isActive', v)}
                  label="Active"
                  description={canActivate ? 'Inactive check types are not scheduled and upcoming checks are removed.' : ACTIVATION_HINT}
                />
              </div>
            </div>
            <Field label="Description">
              <TextArea
                rows={2}
                value={form.description}
                onChange={(e) => update('description', e.target.value)}
                placeholder="When this check is done and any SOP reference…"
              />
            </Field>
          </Section>

          <Section step={2} hidden={step !== 2} title="Worker form requirements" description="What the worker must provide before submitting" icon={<ShieldCheck className="w-4 h-4" />}>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <Toggle
                checked={form.requireJobNo}
                onChange={(v) => update('requireJobNo', v)}
                label="PO No. required"
                description="Worker enters the PO number."
              />
              <Toggle
                checked={form.requirePhoto}
                onChange={(v) => update('requirePhoto', v)}
                label="Overall check photo"
                description="One extra live photo for the whole check."
              />
              <Toggle
                checked={form.requireVideo}
                onChange={(v) => update('requireVideo', v)}
                label="Overall check video"
                description="One extra video (up to 60 seconds) for the whole check."
              />
            </div>
            <Hint>
              Prefer per-parameter evidence: set Photo and Video on the parameters below so the worker captures each reading. The overall photo and video
              are captured once at the end of the form.
            </Hint>
            <Toggle
              checked={form.allowManual}
              onChange={(v) => update('allowManual', v)}
              label="Allow manual submission"
              description="Workers can start this check from the machine at any time, without waiting for a notification."
            />
            <Toggle
              checked={form.reminderOnly}
              onChange={(v) => update('reminderOnly', v)}
              label="Any time, with a reminder"
              description="Workers do this check whenever they want in the shift. The notification only reminds them, and it is never Missed."
            />
          </Section>

          <Section step={3} hidden={step !== 3} title="When it is checked" description="Shift schedules, or per job with a frequency per parameter" icon={<Clock3 className="w-4 h-4" />}>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {(
                [
                  { value: 'SHIFT', label: 'Shift schedules', hint: 'Every parameter at each scheduled check, every N minutes.', icon: <Clock3 className="w-4 h-4" /> },
                  { value: 'JOB', label: 'Job-based', hint: 'Job start, every N hours and job end: only the parameters due are asked.', icon: <Briefcase className="w-4 h-4" /> }
                ] as const
              ).map((o) => (
                <label
                  key={o.value}
                  className={`flex items-start gap-2.5 rounded-md border px-3 py-2.5 cursor-pointer transition-colors ${
                    form.monitoring === o.value ? 'border-accent bg-accent-soft ring-2 ring-accent-line' : 'border-line-strong hover:bg-subtle'
                  }`}
                >
                  <input type="radio" name="monitoring" className="mt-0.5 accent-accent" checked={form.monitoring === o.value} onChange={() => update('monitoring', o.value)} />
                  <span className={`mt-px shrink-0 ${form.monitoring === o.value ? 'text-accent' : 'text-ink-muted'}`} aria-hidden>
                    {o.icon}
                  </span>
                  <span>
                    <span className="block text-[14px] font-semibold text-ink">{o.label}</span>
                    <span className="block text-[12.5px] text-ink-muted">{o.hint}</span>
                  </span>
                </label>
              ))}
            </div>
            {form.monitoring === 'JOB' && (
              <div className="flex flex-wrap items-end gap-3">
                <Field label="Grace (minutes)" hint="A scheduled job check counts as Missed this long after it is due.">
                  <TextInput type="number" min={5} max={240} value={form.graceMinutes} onChange={(e) => update('graceMinutes', e.target.value)} className="w-28 font-mono" />
                </Field>
                <p className="text-[13px] text-ink-muted pb-2 max-w-md">
                  Set <span className="font-semibold">When checked</span> on each parameter below. The worker starts the job with the Job start parameters, gets
                  a notification when interval parameters are due (only those), and ends the job with the Job end parameters.
                </p>
              </div>
            )}
            {form.monitoring === 'SHIFT' && (
              <div className="space-y-3">
                {editing && (
                  <div className="rounded-lg border-2 border-ink bg-subtle/60 px-3 py-2 text-[13.5px]">
                    {(() => {
                      const list = (schedulesByActivity.get(editing.id) ?? []).filter((s) => s.isActive)
                      if (!list.length) return <span className="text-ink-muted">No schedule yet: no checks are sent for this check type.</span>
                      const names = [...new Set(list.map((s) => s.workerName).filter(Boolean))]
                      const mins = [...new Set(list.map((s) => s.intervalMinutes))].sort((x, y) => x - y)
                      return (
                        <>
                          <span className="font-bold">Now: every {mins.map(minutesLabel).join(' / ')}</span>
                          <span className="text-ink-muted">
                            {' '}
                            · {list.length} schedule{list.length === 1 ? '' : 's'}
                            {names.length ? ` · ${names.join(', ')}` : ''}
                          </span>
                        </>
                      )
                    })()}
                  </div>
                )}
                <Toggle
                  checked={sched.on}
                  onChange={(v) => updateSched({ on: v })}
                  label={editing ? 'Change the schedules' : 'Make the schedules now'}
                  description={
                    editing
                      ? 'Set who checks and how often. Schedules no longer needed are switched off; history is kept.'
                      : 'Set who checks and how often here. Off: no checks are sent until you edit this check type.'
                  }
                />
                {sched.on && (
                  <>
                    <div>
                      <p className="text-[12px] font-bold uppercase tracking-wide text-ink-muted mb-1.5">Who checks?</p>
                      <div className="flex flex-wrap gap-2">
                        {form.departmentId && (
                          <Pill dark on={who === 'DEPT'} onClick={() => updateSched({ who: 'DEPT' })}>
                            Whole department: {departmentName} ({departmentWorkers.length} worker{departmentWorkers.length === 1 ? '' : 's'})
                          </Pill>
                        )}
                        <Pill dark on={who === 'PICK'} onClick={() => updateSched({ who: 'PICK' })}>
                          Pick workers
                        </Pill>
                      </div>
                      {who === 'PICK' && (
                        <div className="mt-2">
                          <MultiSelectList
                            items={moduleWorkers.map((u) => ({ id: u.id, label: u.name, detail: [u.employeeId, u.departmentName].filter(Boolean).join(' · ') }))}
                            selected={sched.workerIds}
                            onChange={(ids) => updateSched({ workerIds: ids })}
                            emptyText={users === null ? 'Loading workers…' : `No active ${form.module} workers`}
                          />
                        </div>
                      )}
                    </div>
                    <div>
                      <p className="text-[12px] font-bold uppercase tracking-wide text-ink-muted mb-1.5">How often?</p>
                      <div className="flex flex-wrap items-center gap-2">
                        {EVERY_CHOICES.map((c) => (
                          <Pill key={c.value} on={sched.every === c.value} onClick={() => updateSched({ every: c.value })}>
                            {c.label}
                          </Pill>
                        ))}
                        {sched.every === 'OTHER' && (
                          <span className="flex items-center gap-1.5">
                            <TextInput
                              type="number"
                              min={5}
                              max={1440}
                              value={sched.customMinutes}
                              onChange={(e) => updateSched({ customMinutes: e.target.value })}
                              className="w-24 font-mono"
                              aria-label="Minutes"
                            />
                            <span className="text-[13px] text-ink-muted">min</span>
                          </span>
                        )}
                      </div>
                    </div>
                    <Field label="Shift" hint="A worker who has their own shift keeps it.">
                      <Select value={schedShift?.id ?? ''} onChange={(e) => updateSched({ shiftId: e.target.value })} className="max-w-xs">
                        {activeShifts.length === 0 && <option value="">No shifts yet</option>}
                        {activeShifts.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name} {s.startTime} to {s.endTime}
                          </option>
                        ))}
                      </Select>
                    </Field>
                    <Hint>Machines are picked in step 5. The schedules are made when you press Create.</Hint>
                  </>
                )}
              </div>
            )}
          </Section>

          <Section step={4} hidden={step !== 4} title="Parameters on this form" description="Workers see them in this order" icon={<ListChecks className="w-4 h-4" />}>
            <div className="border border-line rounded-md divide-y divide-line bg-surface overflow-hidden">
              {form.parameters.length === 0 ? (
                <div className="px-3 py-4 text-center text-[13.5px] text-ink-muted">No parameters yet. Add them below.</div>
              ) : (
                form.parameters.map((fp, index) => {
                  const info = parameterInfo.get(fp.parameterId)
                  return (
                    <div
                      key={fp.parameterId}
                      className={`flex flex-wrap items-center gap-x-3 gap-y-1.5 px-2 py-2 ${fp.isEnabled ? '' : 'bg-subtle/70'}`}
                    >
                      <div className="flex items-center gap-0.5">
                        <span className="w-5 text-right font-mono text-[12.5px] text-ink-faint">{index + 1}</span>
                        <button
                          type="button"
                          title="Move up"
                          aria-label={`Move ${info?.name ?? 'parameter'} up`}
                          className={iconButton}
                          disabled={index === 0}
                          onClick={() => moveParameter(index, -1)}
                        >
                          <ArrowUp className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          title="Move down"
                          aria-label={`Move ${info?.name ?? 'parameter'} down`}
                          className={iconButton}
                          disabled={index === form.parameters.length - 1}
                          onClick={() => moveParameter(index, 1)}
                        >
                          <ArrowDown className="w-3.5 h-3.5" />
                        </button>
                      </div>

                      <div className="flex-1 min-w-[160px]">
                        <span className={`text-[14px] font-medium ${fp.isEnabled ? 'text-ink' : 'text-ink-muted'}`}>{info?.name ?? 'Unknown parameter'}</span>
                        <span className="ml-1.5 text-[12.5px] text-ink-muted">
                          {info ? PARAMETER_TYPE_LABEL[info.type] : ''}
                          {info?.unit ? ` · ${info.unit}` : ''}
                        </span>
                        {info && !info.isActive && (
                          <span className="ml-1.5 px-1.5 py-px rounded-full ring-2 ring-inset ring-exception-line bg-exception-bg text-exception text-[12.5px] font-medium">
                            Disabled globally
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-3">
                        <Toggle checked={fp.isEnabled} onChange={(v) => updateParameter(index, { isEnabled: v })} label="Enabled" />
                        <button
                          type="button"
                          title="Remove from this check type"
                          aria-label={`Remove ${info?.name ?? 'parameter'} from this check type`}
                          className={`${iconButton} hover:!text-missed hover:!bg-missed-bg`}
                          onClick={() => removeParameter(index)}
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>

                      {/* Per-parameter rules: what the worker must provide for this reading. */}
                      <div className="basis-full flex flex-wrap items-center gap-x-4 gap-y-1 ml-[26px] pl-2.5 border-l-2 border-line">
                        <Toggle checked={fp.isRequired} onChange={(v) => updateParameter(index, { isRequired: v })} label="Required" />
                        <Toggle checked={fp.requirePhoto} onChange={(v) => updateParameter(index, { requirePhoto: v })} label="Photo" />
                        <Toggle checked={fp.requireVideo} onChange={(v) => updateParameter(index, { requireVideo: v })} label="Video" />
                        <Toggle checked={fp.allowNa} onChange={(v) => updateParameter(index, { allowNa: v })} label="Allow N/A" />
                        {form.monitoring === 'SHIFT' && (
                          <Toggle
                            checked={fp.appliesWhen === 'JOB_RUNNING'}
                            onChange={(v) => updateParameter(index, { appliesWhen: v ? 'JOB_RUNNING' : 'ALWAYS' })}
                            label="Only while a job is running"
                          />
                        )}
                        {form.monitoring === 'JOB' && (
                          <span className="inline-flex items-center gap-1.5">
                            <span className="text-[12.5px] font-semibold text-ink-secondary">When checked</span>
                            <select
                              aria-label={`When checked: ${info?.name ?? 'parameter'}`}
                              value={frequencyChoice(fp)}
                              onChange={(e) => {
                                const v = e.target.value
                                if (v === 'JOB_START' || v === 'JOB_END') updateParameter(index, { frequency: v })
                                else if (v === 'CUSTOM') updateParameter(index, { frequency: 'INTERVAL', intervalMinutes: fp.frequency === 'INTERVAL' && ![60, 120, 180].includes(fp.intervalMinutes) ? fp.intervalMinutes : 90 })
                                else updateParameter(index, { frequency: 'INTERVAL', intervalMinutes: Number(v) })
                              }}
                              className={`${inputClass} w-auto px-2`}
                            >
                              {FREQUENCY_CHOICES.map((c) => (
                                <option key={c.value} value={c.value}>
                                  {c.label}
                                </option>
                              ))}
                            </select>
                            {frequencyChoice(fp) === 'CUSTOM' && (
                              <span className="inline-flex items-center gap-1">
                                <span className="text-[12.5px] text-ink-muted">every</span>
                                <input
                                  type="number"
                                  min={5}
                                  max={1440}
                                  aria-label={`Interval in minutes: ${info?.name ?? 'parameter'}`}
                                  value={fp.intervalMinutes}
                                  onChange={(e) => updateParameter(index, { intervalMinutes: Number(e.target.value) })}
                                  className="h-[40px] w-[96px] lg:h-8 lg:w-[84px] rounded-md border border-line-strong bg-surface px-2 text-center font-mono text-[17px] lg:text-[14.5px] tabular-nums text-ink focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25"
                                />
                                <span className="text-[12.5px] text-ink-muted">min</span>
                              </span>
                            )}
                          </span>
                        )}
                      </div>
                    </div>
                  )
                })
              )}
            </div>

            <div className="flex items-center gap-2">
              <Select value={addParameterId} onChange={(e) => setAddParameterId(e.target.value)} className="flex-1" aria-label="Parameter to add">
                <option value="">
                  {allParameters === null
                    ? 'Loading parameters…'
                    : availableParameters.length
                      ? 'Choose a parameter to add…'
                      : hiddenByDepartment
                        ? 'No parameter of this department is left to add'
                        : 'All parameters are already on this form'}
                </option>
                {availableParameters.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.code}) · {PARAMETER_TYPE_LABEL[p.type]}
                    {p.isActive ? '' : ' · disabled'}
                  </option>
                ))}
              </Select>
              <Button size="sm" variant="outline" type="button" onClick={addParameter} disabled={!addParameterId} icon={<Plus className="w-3 h-3" />}>
                Add
              </Button>
            </div>
            <Hint>
              <span className="font-medium text-ink-secondary tabular-nums">
                {enabledOnForm} of {form.parameters.length} enabled.
              </span> Turn a parameter off to hide it from this form without losing its settings. Photo and
              Video are captured on that parameter's own card; Allow N/A lets the worker record a reason instead of a value, which never counts as a
              failure.
            </Hint>
            {hiddenByDepartment > 0 && (
              <Hint>
                {hiddenByDepartment} parameter{hiddenByDepartment === 1 ? ' is' : 's are'} not offered here because they belong to other departments.
                Add this department to a parameter in Parameters to make it available.
              </Hint>
            )}
          </Section>

          <Section step={5} hidden={step !== 5} title="Machines" description="Which machines use this check type" icon={<Cpu className="w-4 h-4" />}>
            <MultiSelectList
              items={machineItems}
              selected={form.machineIds}
              onChange={(ids) => update('machineIds', ids)}
              emptyText={machines === null ? 'Loading machines…' : 'No machines configured yet'}
            />
            <p className="text-[13px] text-ink-muted tabular-nums">{form.machineIds.length} selected</p>

            {makeSchedules && form.machineIds.length > 0 && schedWorkers.length > 0 && (
              <div className="space-y-2.5 pt-1">
                <div className="rounded-xl border-2 border-ink bg-surface px-3.5 py-2.5">
                  <p className="font-display font-black uppercase text-[22px] leading-none tabular-nums">
                    {schedulePairs.length} schedule{schedulePairs.length === 1 ? '' : 's'}
                  </p>
                  <p className="text-[13px] text-ink-muted mt-1">
                    {sched.split
                      ? `${form.machineIds.length} machine${form.machineIds.length === 1 ? '' : 's'} · each once every ${everyLabel}`
                      : `${schedWorkers.length} worker${schedWorkers.length === 1 ? '' : 's'} x ${form.machineIds.length} machine${form.machineIds.length === 1 ? '' : 's'} · every ${everyLabel}`}
                    {schedShift ? ` · ${schedShift.name}` : ''}
                  </p>
                </div>
                {schedWorkers.length > 1 && (
                  <Toggle
                    checked={sched.split}
                    onChange={(v) => updateSched({ split: v })}
                    label="Split machines between workers"
                    description="Each machine is checked by one worker, so no machine is checked twice."
                  />
                )}
                <table className="w-full text-[13px] border-2 border-ink rounded-lg overflow-hidden">
                  <thead>
                    <tr className="bg-pw-yellow text-left">
                      <th className="px-2.5 py-1.5 font-bold">Worker</th>
                      <th className="px-2.5 py-1.5 font-bold">Machines</th>
                      <th className="px-2.5 py-1.5 font-bold num">Checks every {everyLabel}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {schedWorkers.map((w) => {
                      const mine = schedulePairs.filter((p) => p.workerId === w.id).map((p) => machineById.get(p.machineId)?.name ?? '?')
                      return (
                        <tr key={w.id} className="border-t border-line">
                          <td className="px-2.5 py-1.5 font-semibold">{w.name}</td>
                          <td className="px-2.5 py-1.5">{!sched.split ? `all ${form.machineIds.length}` : mine.join(', ') || <span className="text-ink-faint">none</span>}</td>
                          <td className="px-2.5 py-1.5 num tabular-nums">{mine.length}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
                {sched.split ? (
                  <details className="text-[13px]">
                    <summary className="cursor-pointer font-semibold text-ink">Move a machine to another worker</summary>
                    <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {form.machineIds.map((m, i) => (
                        <label key={m} className="flex items-center gap-2">
                          <span className="w-32 truncate">{machineById.get(m)?.name ?? m}</span>
                          <Select
                            value={machineOwner(m, i) ?? ''}
                            onChange={(e) => updateSched({ assign: { ...sched.assign, [m]: e.target.value } })}
                            className="flex-1"
                          >
                            {schedWorkers.map((w) => (
                              <option key={w.id} value={w.id}>
                                {w.name}
                              </option>
                            ))}
                          </Select>
                        </label>
                      ))}
                    </div>
                  </details>
                ) : (
                  schedWorkers.length > 1 && (
                    <p className="rounded-lg border-2 border-dashed border-ink px-3 py-2 text-[13px]">
                      <span className="font-bold">Each machine is checked {schedWorkers.length === 2 ? 'twice' : `${schedWorkers.length} times`}</span> every {everyLabel}, once
                      by each worker.
                    </p>
                  )
                )}
              </div>
            )}
          </Section>

          {/* Allows Enter to submit */}
          <button type="submit" className="hidden" aria-hidden="true" tabIndex={-1} />
        </form>
      </Modal>

      <ConfirmModal
        isOpen={deleting !== null}
        title="Delete check type?"
        danger
        confirmLabel="Delete"
        onConfirm={confirmDelete}
        onClose={() => setDeleting(null)}
        message={
          deleting && (
            <div className="space-y-2">
              <p>
                <span className="font-semibold text-ink">{deleting.name}</span> will be deleted and its upcoming pending checks removed.
              </p>
              <p>If it already has recorded checks or schedules, it will be disabled instead so the history is kept.</p>
            </div>
          )
        }
      />
    </div>
  )
}
