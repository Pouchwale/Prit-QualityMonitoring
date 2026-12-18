import React, { useMemo, useState } from 'react'
import { Search, UserPlus, X } from 'lucide-react'
import { useApi } from '../../lib/useApi'
import { DataState } from '../../components/common/DataState'

export interface Gp3Employee {
  employeeCode: string
  fullName: string
  username: string | null
  department: string | null
  designation: string | null
  phone: string | null
  email: string | null
  status: string | null
  /** The account here that already is this employee, e.g. "om.d (GP3-1443)". */
  addedAs: string | null
}

/**
 * Add User → Pick from GP3: GP3 Home's employee list (GET /api/users/gp3-employees), searchable.
 * Picking one fills the form; the role is still chosen in the form. Employees already added here are
 * shown but cannot be picked again.
 */
export const Gp3EmployeePicker: React.FC<{ picked: Gp3Employee | null; onPick: (e: Gp3Employee | null) => void }> = ({ picked, onPick }) => {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const { data, error, loading, reload } = useApi<Gp3Employee[]>(open ? '/api/users/gp3-employees' : null)

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase()
    const list = (data ?? []).filter((e) => !q || [e.fullName, e.employeeCode, e.username, e.department, e.designation].some((v) => v?.toLowerCase().includes(q)))
    return { rows: list.slice(0, 60), total: list.length }
  }, [data, search])

  if (picked) {
    return (
      <div className="flex items-center gap-3 rounded-xl border-2 border-line-strong bg-accent-soft px-3 py-2.5">
        <UserPlus className="w-4 h-4 shrink-0 text-ink" aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="text-[14px] font-semibold text-ink truncate">
            From GP3: {picked.fullName} <span className="font-mono text-ink-secondary">({picked.employeeCode})</span>
          </div>
          <div className="text-[12.5px] text-ink-muted truncate">
            {[picked.username && `GP3 username ${picked.username}`, picked.department, picked.designation].filter(Boolean).join(' · ')}
          </div>
        </div>
        <button type="button" className="text-[13px] font-semibold text-ink-secondary hover:text-ink inline-flex items-center gap-1" onClick={() => onPick(null)}>
          <X className="w-3.5 h-3.5" aria-hidden /> Clear
        </button>
      </div>
    )
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="w-full flex items-center gap-3 rounded-xl border-2 border-dashed border-line-strong px-3 py-2.5 text-left hover:bg-subtle"
      >
        <UserPlus className="w-4 h-4 shrink-0" aria-hidden />
        <span className="min-w-0">
          <span className="block text-[14px] font-semibold text-ink">Pick from GP3</span>
          <span className="block text-[12.5px] text-ink-muted">Choose a GP3 employee: name, Employee ID, phone and email fill in, and they can sign in with their GP3 Home password.</span>
        </span>
      </button>
    )
  }

  return (
    <div className="rounded-xl border-2 border-line-strong overflow-hidden">
      <div className="flex items-center gap-2 px-3 py-2 border-b border-line bg-subtle">
        <Search className="w-4 h-4 text-ink-muted shrink-0" aria-hidden />
        <input
          autoFocus
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search GP3 employees: name, code, department…"
          aria-label="Search GP3 employees"
          className="flex-1 min-w-0 bg-transparent text-[14px] outline-none"
        />
        <button type="button" aria-label="Close" className="text-ink-muted hover:text-ink" onClick={() => setOpen(false)}>
          <X className="w-4 h-4" />
        </button>
      </div>
      <DataState flush loading={loading} error={error} onRetry={reload} empty={data ? false : undefined}>
        <ul className="max-h-64 overflow-y-auto divide-y divide-line">
          {shown.rows.map((e) => (
            <li key={e.employeeCode}>
              <button
                type="button"
                disabled={!!e.addedAs}
                onClick={() => {
                  onPick(e)
                  setOpen(false)
                  setSearch('')
                }}
                className="w-full flex items-center gap-3 px-3 py-2 text-left hover:bg-accent-soft disabled:opacity-55 disabled:hover:bg-transparent disabled:cursor-not-allowed"
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-[14px] font-semibold text-ink truncate">
                    {e.fullName} <span className="font-mono text-[12.5px] text-ink-secondary">{e.employeeCode}</span>
                  </span>
                  <span className="block text-[12.5px] text-ink-muted truncate">{[e.department, e.designation, e.username].filter(Boolean).join(' · ') || '—'}</span>
                </span>
                {e.addedAs ? (
                  <span className="shrink-0 text-[12px] font-semibold text-ink-muted">Added as {e.addedAs}</span>
                ) : e.status && e.status !== 'active' ? (
                  <span className="shrink-0 text-[12px] font-semibold text-missed">{e.status}</span>
                ) : null}
              </button>
            </li>
          ))}
          {shown.total === 0 && <li className="px-3 py-4 text-[13.5px] text-ink-muted">No GP3 employee matches.</li>}
        </ul>
        {shown.total > shown.rows.length && (
          <div className="px-3 py-1.5 border-t border-line text-[12.5px] text-ink-muted">
            Showing {shown.rows.length} of {shown.total}: type more of the name to narrow it down.
          </div>
        )}
      </DataState>
    </div>
  )
}
