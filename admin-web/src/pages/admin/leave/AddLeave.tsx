import React, { useState } from 'react'
import { Minus, Plus } from 'lucide-react'
import { Button } from '../../../components/common/Button'
import { DateInput } from '../../../components/common/DateTimeInputs'
import { Field, Select, TextInput } from '../../../components/common/Form'
import { Modal } from '../../../components/common/Modal'
import { useToast } from '../../../components/common/Toast'
import { api, errorText } from '../../../lib/api'
import { addDaysKey, dateKey, formatDateKey } from '../../../lib/format'
import { useApi } from '../../../lib/useApi'

const MAX_DAYS = 60
const stepClass = 'w-[42px] h-[42px] shrink-0 flex items-center justify-center rounded-full border-2 border-line-strong bg-surface text-ink enabled:hover:bg-subtle disabled:opacity-40 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-pw-pink'

/** Super Admin: leave for a worker who called and cannot use the app; approved as soon as it is saved. */
export const AddLeaveButton: React.FC<{ onAdded: () => void }> = ({ onAdded }) => {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button size="sm" variant="outline" icon={<Plus className="w-3.5 h-3.5" />} onClick={() => setOpen(true)}>
        Add Leave
      </Button>
      {open && <AddLeaveModal onClose={() => setOpen(false)} onAdded={onAdded} />}
    </>
  )
}

const AddLeaveModal: React.FC<{ onClose: () => void; onAdded: () => void }> = ({ onClose, onAdded }) => {
  const notify = useToast()
  const workers = useApi<{ id: string; name: string; employeeId: string; department: string | null }[]>('/api/leave/add/workers')
  const [workerId, setWorkerId] = useState('')
  const [startDate, setStartDate] = useState(() => dateKey())
  const [days, setDays] = useState(1)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const worker = workers.data?.find((w) => w.id === workerId)
  const last = startDate ? addDaysKey(startDate, days - 1) : ''

  const save = async () => {
    setBusy(true)
    setError('')
    try {
      await api.post('/api/leave/add', { workerId, startDate, days, reason })
      notify('success', 'Leave added', `${worker?.name}: ${days === 1 ? formatDateKey(startDate) : `${formatDateKey(startDate)} – ${formatDateKey(last)}`}`)
      onAdded()
      onClose()
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }

  return (
    <Modal isOpen onClose={onClose} title="Add Leave">
      <Field label="Worker" required error={workers.error}>
        <Select value={workerId} onChange={(e) => setWorkerId(e.target.value)}>
          <option value="">Choose the worker</option>
          {(workers.data ?? []).map((w) => (
            <option key={w.id} value={w.id}>
              {[w.name, w.employeeId, w.department].filter(Boolean).join(' · ')}
            </option>
          ))}
        </Select>
      </Field>
      <div className="grid grid-cols-2 gap-4">
        <Field label="From" required>
          <DateInput value={startDate} onChange={(e) => setStartDate(e.target.value)} />
        </Field>
        <div role="group" aria-label="How many days">
          <span className="block text-[12.5px] lg:text-[12px] font-extrabold uppercase tracking-[0.05em] text-ink mb-1.5">How many days</span>
          <div className="flex items-center gap-2">
            <button type="button" className={stepClass} aria-label="One day less" disabled={days <= 1} onClick={() => setDays(days - 1)}>
              <Minus className="w-4 h-4" />
            </button>
            <output className="flex-1 text-center font-display text-[28px] leading-none tabular-nums">{days}</output>
            <button type="button" className={stepClass} aria-label="One day more" disabled={days >= MAX_DAYS} onClick={() => setDays(days + 1)}>
              <Plus className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>
      <Field label="Reason" hint="Not required">
        <TextInput value={reason} maxLength={1000} onChange={(e) => setReason(e.target.value)} placeholder="Told by phone" />
      </Field>
      {worker && startDate && (
        <p className="rounded-xl border-2 border-pw-ink bg-pw-yellow-tint text-pw-ink px-3.5 py-3 text-[14.5px] font-semibold">
          <span className="block font-extrabold text-[16px]">
            {worker.name}: {days === 1 ? formatDateKey(startDate) : `${formatDateKey(startDate)} – ${formatDateKey(last)}`}
          </span>
          No tasks on {days === 1 ? 'this day' : 'these days'}. Tasks start again on {formatDateKey(addDaysKey(last, 1))}.
        </p>
      )}
      {error && (
        <p role="alert" className="text-[14px] font-bold text-missed">
          {error}
        </p>
      )}
      <Button variant="primary" size="lg" className="w-full" loading={busy} disabled={!workerId || !startDate} onClick={save}>
        Save Leave
      </Button>
    </Modal>
  )
}
