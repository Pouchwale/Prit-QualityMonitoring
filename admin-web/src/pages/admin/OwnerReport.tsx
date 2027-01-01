import React, { useState } from 'react'
import { Button } from '../../components/common/Button'
import { Modal } from '../../components/common/Modal'
import { useToast } from '../../components/common/Toast'
import { download, errorText } from '../../lib/api'
import { addDaysKey, dateKey, formatDateKey } from '../../lib/format'
import { useApi } from '../../lib/useApi'

/** This week's Sunday (plant date), or an earlier week's; a week runs Sunday to Saturday. */
const sunday = (weeksAgo = 0) => addDaysKey(dateKey(), -new Date(`${dateKey()}T00:00:00Z`).getUTCDay() - 7 * weeksAgo)
const PERIODS = [
  { label: 'Today', dates: () => ({ from: dateKey(), to: dateKey() }) },
  { label: 'This week', dates: () => ({ from: sunday(), to: dateKey() }) },
  { label: 'Last week', dates: () => ({ from: sunday(1), to: addDaysKey(sunday(), -1) }) },
  { label: '30 days', dates: () => ({ from: addDaysKey(dateKey(), -29), to: dateKey() }) }
]

const plural = (n: number, word: string) => `${n} ${n === 1 ? word : `${word}s`}`
const label = 'block text-[14px] font-extrabold mb-2'
const focus = 'has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-pw-pink'

/** Super Admin: every department's score with its managers and team, as a simple PDF for the owner. */
export const OwnerReportButton: React.FC<{ compact?: boolean }> = ({ compact }) => {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Owner Report"
        className="h-[42px] lg:h-[40px] px-4 lg:px-5 rounded-full border-2 border-pw-ink bg-pw-yellow! text-pw-ink text-[14px] font-extrabold whitespace-nowrap shadow-[3px_3px_0_0_#111111] transition-colors hover:bg-pw-yellow-shade! active:translate-x-[3px] active:translate-y-[3px] active:shadow-none focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-white"
      >
        {compact ? 'Report' : 'Owner Report'}
      </button>
      {open && <OwnerReportModal onClose={() => setOpen(false)} />}
    </>
  )
}

const OwnerReportModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const notify = useToast()
  const list = useApi<{ departments: { id: string; name: string; workers: number }[] }>('/api/reports/owner-score')
  const [period, setPeriod] = useState('This week')
  const [departmentId, setDepartmentId] = useState('')
  const [busy, setBusy] = useState(false)
  const departments = list.data?.departments ?? []
  const { from, to } = PERIODS.find((p) => p.label === period)!.dates()

  const start = async () => {
    setBusy(true)
    try {
      notify('success', 'Downloaded', await download('/api/reports/owner-score.pdf', { from, to, departmentId }, 'Owner-Report.pdf'))
      onClose()
    } catch (err) {
      notify('error', 'Could not download the owner report', errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal isOpen onClose={onClose} title="Owner Report" maxWidth="lg">
      <fieldset>
        <legend className={label}>Dates</legend>
        <div className="grid grid-cols-4 rounded-xl border-2 border-line-strong overflow-hidden">
          {PERIODS.map((p, i) => (
            <label key={p.label} className={`h-[44px] flex items-center justify-center cursor-pointer text-[13px] sm:text-[14px] font-extrabold whitespace-nowrap ${i ? 'border-l-2 border-line-strong' : ''} ${p.label === period ? 'bg-pw-yellow text-pw-ink' : 'bg-surface hover:bg-subtle'} ${focus} has-[:focus-visible]:ring-inset`}>
              <input type="radio" name="owner-dates" className="sr-only" checked={p.label === period} onChange={() => setPeriod(p.label)} />
              {p.label}
            </label>
          ))}
        </div>
        <p className="mt-2 text-[13px] font-semibold text-ink-muted">{from === to ? formatDateKey(from) : `${formatDateKey(from)} – ${formatDateKey(to)}`}</p>
      </fieldset>
      <fieldset>
        <legend className={label}>Department</legend>
        <div className="space-y-2">
          {[{ id: '', name: 'All departments', hint: list.data ? plural(departments.length, 'department') : '' }, ...departments.map((d) => ({ id: d.id, name: d.name, hint: plural(d.workers, 'worker') }))].map((d) => (
            <label key={d.id} className={`min-h-[46px] flex items-center gap-3 rounded-xl border-2 border-line-strong px-3.5 cursor-pointer ${d.id === departmentId ? 'bg-pw-yellow-tint text-pw-ink' : 'bg-surface hover:bg-subtle'} ${focus}`}>
              <input type="radio" name="owner-department" className="w-[18px] h-[18px] shrink-0 accent-pw-pink outline-none" checked={d.id === departmentId} onChange={() => setDepartmentId(d.id)} />
              <span className="flex-1 min-w-0 text-[15px] font-extrabold">{d.name}</span>
              <span className={`text-[13px] font-semibold ${d.id === departmentId ? '' : 'text-ink-muted'}`}>{d.hint}</span>
            </label>
          ))}
        </div>
        {list.error && <p className="mt-2 text-[13px] font-bold text-danger">{list.error}</p>}
      </fieldset>
      <Button variant="primary" size="lg" className="w-full" loading={busy} disabled={!departments.length} onClick={start}>
        Download PDF
      </Button>
    </Modal>
  )
}
