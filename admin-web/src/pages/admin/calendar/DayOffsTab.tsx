import React, { useMemo, useState } from 'react'
import { Building2, CalendarOff, Info, Plus, Trash2, UserMinus } from 'lucide-react'
import type { Department, User } from '../../../types'
import { api, errorText } from '../../../lib/api'
import { useApi } from '../../../lib/useApi'
import { useModuleActions } from '../../../lib/auth'
import { WEEKDAY_NAMES } from '../../../lib/closureTypes'
import { dateKey, formatDateKey } from '../../../lib/format'
import { Button } from '../../../components/common/Button'
import { ConfirmModal } from '../../../components/common/ConfirmModal'
import { DataState } from '../../../components/common/DataState'
import { Field, FormError, Select, TextInput } from '../../../components/common/Form'
import { Modal } from '../../../components/common/Modal'
import { useToast } from '../../../components/common/Toast'
import { DateInput } from '../../../components/common/DateTimeInputs'
import { Card, CardHeader, EmptyState } from '../../../components/ui/Card'
import { IconButton } from '../../../components/ui/Toolbar'

type Kind = 'DEPARTMENT_WEEKLY' | 'WORKER_WEEKLY' | 'WORKER_DATE'

/** GET /api/plant-closures/day-offs (backend services/dayOffs.ts). */
interface DayOff {
  id: string
  kind: Kind
  departmentId: string | null
  departmentName: string | null
  workerId: string | null
  workerName: string | null
  workerEmployeeId: string | null
  weekday: number | null
  weekdayName: string | null
  date: string | null
  note: string | null
}
interface DayOffsResponse {
  rows: DayOff[]
  /** The departments this account may change (null: all). */
  departments: string[] | null
  canSetAll: boolean
}

// Monday first, like the calendar.
const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0]

const KIND_LABEL: Record<Kind, string> = {
  DEPARTMENT_WEEKLY: 'Department weekly off',
  WORKER_WEEKLY: 'Worker weekly off',
  WORKER_DATE: 'Worker day off (one date)'
}

const DayChip: React.FC<{ day: string }> = ({ day }) => (
  <span className="inline-flex items-center gap-2 font-semibold text-ink">
    <span className="w-7 h-7 rounded-md bg-subtle ring-2 ring-inset ring-line text-[12.5px] font-semibold text-ink-secondary flex items-center justify-center" aria-hidden>
      {day.slice(0, 3)}
    </span>
    Every {day}
  </span>
)

/**
 * Day offs per department or worker, on top of the plant calendar. A department's weekly off
 * replaces the plant's weekly off for its workers; a worker can be off every week on a weekday or
 * on one date. A Manager sets these for their own department only (the server checks the same).
 */
/** `startAdding` opens the Add form for that kind straight away (from the calendar's Add menu). */
export const DayOffsTab: React.FC<{ startAdding?: Kind | null }> = ({ startAdding = null }) => {
  const { canWrite } = useModuleActions('calendar')
  const notify = useToast()
  const { data, error, loading, reload } = useApi<DayOffsResponse>('/api/plant-closures/day-offs')
  const departments = useApi<Department[]>('/api/departments')
  const workers = useApi<User[]>('/api/users', { role: 'WORKER' })
  const [adding, setAdding] = useState<Kind | null>(startAdding)
  const [deleting, setDeleting] = useState<DayOff | null>(null)

  const rows = data?.rows ?? []
  const deptRows = rows.filter((r) => r.kind === 'DEPARTMENT_WEEKLY')
  const workerRows = rows.filter((r) => r.kind !== 'DEPARTMENT_WEEKLY').sort((a, b) => (a.workerName ?? '').localeCompare(b.workerName ?? '') || (a.date ?? '').localeCompare(b.date ?? ''))
  const deptName = (id: string | null) => departments.data?.find((d) => d.id === id)?.name ?? null
  const workerDept = (r: DayOff) => deptName(workers.data?.find((w) => w.id === r.workerId)?.departmentId ?? null)
  // A Manager without a department on their account cannot set any.
  const noDepartment = data && data.departments !== null && data.departments.length === 0

  const describe = (r: DayOff) =>
    r.kind === 'WORKER_DATE' ? `${r.workerName} on ${formatDateKey(r.date!)}` : r.kind === 'WORKER_WEEKLY' ? `${r.workerName} every ${r.weekdayName}` : `${r.departmentName} every ${r.weekdayName}`

  const remove = async () => {
    if (!deleting) return
    try {
      await api.del(`/api/plant-closures/day-offs/${deleting.id}`)
      notify('success', 'Day off removed', `${describe(deleting)} is a working day again.`)
      reload()
    } catch (err) {
      notify('error', 'Could not remove the day off', errorText(err))
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3 px-4 py-3 rounded-[10px] border border-line bg-subtle/60 text-[14px] text-ink-secondary">
        <span className="w-7 h-7 shrink-0 rounded-md bg-surface ring-2 ring-inset ring-line text-ink-muted flex items-center justify-center" aria-hidden>
          <Info className="w-3.5 h-3.5" />
        </span>
        <div>
          <div className="font-semibold text-ink">How day offs work</div>
          <div>
            A <span className="font-medium text-ink">department weekly off</span> replaces the plant's weekly off for that department's workers: they work on the
            plant's weekly off and are off on their own day. A <span className="font-medium text-ink">worker day off</span> is one worker, every week or on one date.
            On a day off the worker gets no tasks, alerts or sign-in reminders, nothing is marked Missed and the score is not affected. Holidays and shutdowns still
            close the plant for everyone.
            {data && !data.canSetAll && !noDepartment && ' You can set day offs for your own department and its workers.'}
          </div>
          {noDepartment && <div className="mt-1 font-medium text-missed">Your account has no department, so you cannot set day offs. Ask an Admin to set your department.</div>}
        </div>
      </div>

      <DataState loading={loading} error={error} onRetry={reload} empty={data === null ? undefined : false}>
        <Card className="overflow-hidden">
          <CardHeader
            icon={<Building2 className="w-4 h-4" />}
            title="Department weekly offs"
            subtitle="Replaces the plant's weekly off for the department's workers"
            actions={
              canWrite &&
              !noDepartment && (
                <Button size="sm" variant="primary" onClick={() => setAdding('DEPARTMENT_WEEKLY')} icon={<Plus className="w-3.5 h-3.5" />}>
                  Add department off
                </Button>
              )
            }
          />
          {deptRows.length === 0 ? (
            <EmptyState icon={<CalendarOff className="w-5 h-5" />} title="No department weekly offs" hint="Every department follows the plant's weekly off." compact />
          ) : (
            <div className="overflow-x-auto">
              <table className="data-table stack-sm">
                <thead>
                  <tr>
                    <th>Department</th>
                    <th>Off</th>
                    <th>Note</th>
                    {canWrite && <th className="text-right">Actions</th>}
                  </tr>
                </thead>
                <tbody>
                  {deptRows.map((r) => (
                    <tr key={r.id}>
                      <td className="font-semibold text-ink">{r.departmentName}</td>
                      <td className="whitespace-nowrap">
                        <DayChip day={r.weekdayName ?? ''} />
                      </td>
                      <td className="text-ink-secondary">{r.note || <span className="text-ink-faint">—</span>}</td>
                      {canWrite && (
                        <td className="text-right" data-label="">
                          <IconButton label={`Remove ${describe(r)}`} tone="danger" onClick={() => setDeleting(r)}>
                            <Trash2 className="w-3.5 h-3.5" />
                          </IconButton>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card className="overflow-hidden">
          <CardHeader
            icon={<UserMinus className="w-4 h-4" />}
            title="Worker day offs"
            subtitle="One worker, every week or on one date"
            actions={
              canWrite &&
              !noDepartment && (
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="outline" onClick={() => setAdding('WORKER_DATE')} icon={<Plus className="w-3.5 h-3.5" />}>
                    One date
                  </Button>
                  <Button size="sm" variant="primary" onClick={() => setAdding('WORKER_WEEKLY')} icon={<Plus className="w-3.5 h-3.5" />}>
                    Weekly
                  </Button>
                </div>
              )
            }
          />
          {workerRows.length === 0 ? (
            <EmptyState icon={<CalendarOff className="w-5 h-5" />} title="No worker day offs" compact />
          ) : (
            <div className="overflow-x-auto">
              <table className="data-table stack-sm">
                <thead>
                  <tr>
                    <th>Worker</th>
                    <th>Department</th>
                    <th>Off</th>
                    <th>Note</th>
                    {canWrite && <th className="text-right">Actions</th>}
                  </tr>
                </thead>
                <tbody>
                  {workerRows.map((r) => {
                    const past = r.kind === 'WORKER_DATE' && r.date! < dateKey()
                    return (
                      <tr key={r.id} className={past ? 'opacity-60' : undefined}>
                        <td>
                          <div className="font-semibold text-ink">{r.workerName}</div>
                          <div className="text-[13px] text-ink-muted">{r.workerEmployeeId}</div>
                        </td>
                        <td className="text-ink-secondary">{workerDept(r) ?? '—'}</td>
                        <td className="whitespace-nowrap">
                          {r.kind === 'WORKER_WEEKLY' ? (
                            <DayChip day={r.weekdayName ?? ''} />
                          ) : (
                            <span className="font-semibold text-ink tabular-nums">
                              {formatDateKey(r.date!)}
                              {past && <span className="ml-1.5 text-[12.5px] font-normal text-ink-muted">(passed)</span>}
                            </span>
                          )}
                        </td>
                        <td className="text-ink-secondary">{r.note || <span className="text-ink-faint">—</span>}</td>
                        {canWrite && (
                          <td className="text-right" data-label="">
                            <IconButton label={`Remove ${describe(r)}`} tone="danger" onClick={() => setDeleting(r)}>
                              <Trash2 className="w-3.5 h-3.5" />
                            </IconButton>
                          </td>
                        )}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </DataState>

      {adding && data && (
        <DayOffModal
          kind={adding}
          allowed={data.departments}
          departments={departments.data ?? []}
          workers={workers.data ?? []}
          onClose={() => setAdding(null)}
          onSaved={(text) => {
            setAdding(null)
            reload()
            notify('success', 'Day off added', text)
          }}
        />
      )}
      <ConfirmModal
        isOpen={deleting !== null}
        title="Remove this day off?"
        message={deleting && `${describe(deleting)} becomes a normal working day again; tasks are made for it as usual.`}
        confirmLabel="Remove day off"
        danger
        onConfirm={remove}
        onClose={() => setDeleting(null)}
      />
    </div>
  )
}

const DayOffModal: React.FC<{
  kind: Kind
  allowed: string[] | null
  departments: Department[]
  workers: User[]
  onClose: () => void
  onSaved: (text: string) => void
}> = ({ kind, allowed, departments, workers, onClose, onSaved }) => {
  const myDepartments = useMemo(() => departments.filter((d) => d.isActive !== false && (!allowed || allowed.includes(d.id))), [departments, allowed])
  const myWorkers = useMemo(
    () => workers.filter((w) => w.isActive !== false && (!allowed || allowed.includes(w.departmentId ?? ''))).sort((a, b) => a.name.localeCompare(b.name)),
    [workers, allowed]
  )
  const [departmentId, setDepartmentId] = useState(myDepartments.length === 1 ? myDepartments[0].id : '')
  const [workerId, setWorkerId] = useState('')
  const [weekday, setWeekday] = useState(0)
  const [date, setDate] = useState(dateKey())
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (e: React.SyntheticEvent) => {
    e.preventDefault()
    setSaving(true)
    setError(null)
    try {
      const body =
        kind === 'DEPARTMENT_WEEKLY'
          ? { kind, departmentId, weekday, note: note.trim() || null }
          : kind === 'WORKER_WEEKLY'
            ? { kind, workerId, weekday, note: note.trim() || null }
            : { kind, workerId, date, note: note.trim() || null }
      await api.post('/api/plant-closures/day-offs', body)
      const who = kind === 'DEPARTMENT_WEEKLY' ? myDepartments.find((d) => d.id === departmentId)?.name : myWorkers.find((w) => w.id === workerId)?.name
      onSaved(kind === 'WORKER_DATE' ? `${who} is off on ${formatDateKey(date)}.` : `${who} is off every ${WEEKDAY_NAMES[weekday]}.`)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      isOpen
      onClose={onClose}
      title={`Add ${KIND_LABEL[kind].toLowerCase()}`}
      subtitle={
        kind === 'DEPARTMENT_WEEKLY'
          ? "The department's workers work on the plant's weekly off and are off on this day instead"
          : kind === 'WORKER_WEEKLY'
            ? 'This worker is off every week on this day'
            : 'This worker is off on this date only'
      }
      footer={
        <>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button type="submit" form="day-off-form" variant="primary" loading={saving} icon={<CalendarOff className="w-3.5 h-3.5" />}>
            Add day off
          </Button>
        </>
      }
    >
      <form id="day-off-form" onSubmit={submit} className="space-y-4">
        <FormError message={error} />
        {kind === 'DEPARTMENT_WEEKLY' ? (
          <Field label="Department" required>
            <Select value={departmentId} onChange={(e) => setDepartmentId(e.target.value)} required>
              <option value="">Choose a department</option>
              {myDepartments.map((d) => (
                <option key={d.id} value={d.id}>{d.name}</option>
              ))}
            </Select>
          </Field>
        ) : (
          <Field label="Worker" required>
            <Select value={workerId} onChange={(e) => setWorkerId(e.target.value)} required>
              <option value="">Choose a worker</option>
              {myWorkers.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name} ({w.employeeId}){w.departmentName ? ` · ${w.departmentName}` : ''}
                </option>
              ))}
            </Select>
          </Field>
        )}
        {kind === 'WORKER_DATE' ? (
          <Field label="Date" required hint="Today or later">
            <DateInput value={date} min={dateKey()} onChange={(e) => setDate(e.target.value)} required />
          </Field>
        ) : (
          <Field label="Off every" required>
            <Select value={weekday} onChange={(e) => setWeekday(Number(e.target.value))}>
              {WEEKDAY_ORDER.map((d) => (
                <option key={d} value={d}>{WEEKDAY_NAMES[d]}</option>
              ))}
            </Select>
          </Field>
        )}
        <Field label="Note" hint="Optional">
          <TextInput value={note} maxLength={200} placeholder="e.g. Rotating weekly off" onChange={(e) => setNote(e.target.value)} />
        </Field>
      </form>
    </Modal>
  )
}
