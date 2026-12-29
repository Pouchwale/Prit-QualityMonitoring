import React, { useEffect, useId, useRef, useState } from 'react'
import { ChevronDown, RotateCcw, SlidersHorizontal } from 'lucide-react'
import type { Activity, Department, Machine, Shift, User } from '../../types'
import { useApi } from '../../lib/useApi'
import { addDaysKey, dateKey } from '../../lib/format'
import { checkTypeOptions } from '../../lib/checkTypes'
import { Button } from './Button'
import { inputClass } from './Form'
import { DateInput } from './DateTimeInputs'
import { FilterSheet, FilterSheetButton } from './FilterSheet'
import { Segmented } from '../ui/Toolbar'
import { usePhone } from '../../lib/usePhone'

/** Filters shared by the monitoring pages. Empty string means "all". */
export interface MonitoringFilters {
  from: string
  to: string
  shiftId: string
  machineId: string
  workerId: string
  activityId: string
  departmentId: string
  status: string
  /** Readings: WITHIN (all within limits), OUTSIDE (one outside limits), NA (a Not Applicable value), NONE (no readings yet). */
  value?: string
  /** IPQC, QC or both, comma-separated like the other multi-select filters. */
  module?: string
  /** Whole Item Code / PO No. (case-insensitive); only on pages that show these fields. */
  itemCode?: string
  jobNo?: string
}

export type FilterField = 'shift' | 'machine' | 'worker' | 'activity' | 'department' | 'status' | 'itemCode' | 'jobNo' | 'module' | 'value'

/** The Value filter's choices (the readings of a check against their limits). */
export const VALUE_OPTIONS = [
  { value: 'WITHIN', label: 'Passed (within limits)' },
  { value: 'OUTSIDE', label: 'Failed (outside limits)' },
  { value: 'NA', label: 'Not applicable' },
  { value: 'NONE', label: 'No readings yet' }
]

/** Whether a check's readings match the Value filter (any chosen choice; none chosen: all). */
export function matchesValueFilter(values: { result: string; notApplicable?: boolean }[], chosen: string[]) {
  if (!chosen.length) return true
  const readings = values.filter((v) => !v.notApplicable)
  const outside = readings.some((v) => v.result === 'FAIL')
  return chosen.some((c) =>
    c === 'OUTSIDE' ? outside : c === 'WITHIN' ? readings.length > 0 && !outside : c === 'NA' ? values.some((v) => v.notApplicable) : c === 'NONE' ? values.length === 0 : false
  )
}

interface FilterBarProps {
  value: MonitoringFilters
  onChange: (value: MonitoringFilters) => void
  onReset?: () => void
  /** Which select filters to show. */
  fields: FilterField[]
  /** Show the date range inputs and presets. Off when the page has its own date filter. */
  showDates?: boolean
  statusOptions?: { value: string; label: string }[]
  /** Label of the status select, e.g. "Result" on the Reports page. */
  statusLabel?: string
  /** Extra controls rendered at the end of the bar; on phones beside the filter button. */
  children?: React.ReactNode
  /** The phone panel's main button, e.g. "Show 24 checks". */
  doneLabel?: string
}

/** With more filters than this, only the simplest ones show at first; the rest are behind "More filters". */
const FEW_FILTERS = 3
const SIMPLE_FILTERS: FilterField[] = ['worker', 'activity']

/** Shows or hides a page's other filters, and says how many of them are set while they are hidden. */
export const MoreFiltersButton: React.FC<{ open: boolean; active: number; onToggle: () => void }> = ({ open, active, onToggle }) => (
  <Button type="button" size="field" variant="outline" aria-expanded={open} onClick={onToggle} icon={<SlidersHorizontal className="w-3.5 h-3.5" />}>
    {open ? 'Fewer filters' : active ? `More filters (${active} on)` : 'More filters'}
  </Button>
)

const selectClass = `${inputClass} px-2 sm:w-auto sm:min-w-[130px] sm:max-w-[190px] in-data-sheet:w-full! in-data-sheet:max-w-none!`

/**
 * Date range plus master-data filters. Loads its own option lists. On phones only `children` (or the
 * quick dates) and a filter button show; every filter is in a panel from the bottom.
 */
export const FilterBar: React.FC<FilterBarProps> = ({ value, onChange, onReset, fields, statusOptions = [], statusLabel = 'Status', showDates = true, children, doneLabel }) => {
  const phone = usePhone()
  const [sheet, setSheet] = useState(false)
  const valueOf: Record<FilterField, string | undefined> = {
    shift: value.shiftId, machine: value.machineId, worker: value.workerId, activity: value.activityId, department: value.departmentId,
    status: value.status, itemCode: value.itemCode, jobNo: value.jobNo, module: value.module, value: value.value
  }
  const extra = fields.length > FEW_FILTERS ? fields.filter((f) => !SIMPLE_FILTERS.includes(f)) : []
  const extraActive = extra.filter((f) => valueOf[f]).length
  // Open when the page starts with one of them set, so nothing is filtered out of sight.
  const [more, setMore] = useState(extraActive > 0)
  const has = (f: FilterField) => fields.includes(f) && (phone ? sheet : more || !extra.includes(f))
  const shifts = useApi<Shift[]>(has('shift') ? '/api/shifts' : null)
  const machines = useApi<Machine[]>(has('machine') ? '/api/machines' : null)
  const workers = useApi<User[]>(has('worker') ? '/api/users' : null, { role: 'WORKER', excludeTest: '1' })
  const activities = useApi<Activity[]>(has('activity') ? '/api/activities' : null)
  const departments = useApi<Department[]>(has('department') ? '/api/departments' : null)
  // Item Codes and PO Nos. recorded in the period, offered as suggestions (typing any value works too).
  const jobValues = useApi<{ itemCodes: string[]; jobNos: string[] }>(
    has('itemCode') || has('jobNo') ? '/api/reports/filter-values' : null,
    { from: value.from, to: value.to }
  )

  const set = (patch: Partial<MonitoringFilters>) => onChange({ ...value, ...patch })

  const setFrom = (from: string) => {
    if (!from) return
    set({ from, to: value.to < from ? from : value.to })
  }
  const setTo = (to: string) => {
    if (!to) return
    set({ to, from: value.from > to ? to : value.from })
  }

  const today = dateKey()
  const presets = [
    { label: 'Today', from: today, to: today },
    { label: '7 days', from: addDaysKey(today, -6), to: today },
    { label: '30 days', from: addDaysKey(today, -29), to: today }
  ]

  const dateInputs = (
    <>
      <label className="min-w-0">
        <span className="block text-[12.5px] font-medium text-ink-muted mb-1">From</span>
        <DateInput value={value.from} max={value.to} onChange={(e) => setFrom(e.target.value)} className="sm:w-[160px] lg:w-[132px]" />
      </label>
      <label className="min-w-0">
        <span className="block text-[12.5px] font-medium text-ink-muted mb-1">To</span>
        <DateInput value={value.to} min={value.from} onChange={(e) => setTo(e.target.value)} className="sm:w-[160px] lg:w-[132px]" />
      </label>
    </>
  )

  const selects = (
    <>
      {has('itemCode') && (
        <FilterText
          label="Item Code"
          value={value.itemCode ?? ''}
          suggestions={jobValues.data?.itemCodes ?? []}
          placeholder="All"
          onCommit={(itemCode) => set({ itemCode })}
        />
      )}
      {has('jobNo') && (
        <FilterText
          label="PO No."
          value={value.jobNo ?? ''}
          suggestions={jobValues.data?.jobNos ?? []}
          placeholder="All"
          onCommit={(jobNo) => set({ jobNo })}
        />
      )}

      {/* Every list filter takes several values at once (kept as "a,b,c"; empty = all). */}
      {has('module') && (
        <MultiSelect label="Quality Type" value={value.module ?? ''} onChange={(module) => set({ module: module as MonitoringFilters['module'] })} allLabel="All (IPQC & QC)" options={[{ value: 'IPQC', label: 'IPQC' }, { value: 'QC', label: 'QC' }]} />
      )}
      {has('shift') && (
        <MultiSelect label="Shift" value={value.shiftId} onChange={(shiftId) => set({ shiftId })} allLabel="All shifts" options={(shifts.data ?? []).map((s) => ({ value: s.id, label: s.name }))} />
      )}
      {has('machine') && (
        <MultiSelect label="Machine" value={value.machineId} onChange={(machineId) => set({ machineId })} allLabel="All machines" options={(machines.data ?? []).map((m) => ({ value: m.id, label: `${m.name} (${m.code})` }))} />
      )}
      {has('worker') && (
        <MultiSelect label="Worker" value={value.workerId} onChange={(workerId) => set({ workerId })} allLabel="All workers" options={(workers.data ?? []).map((w) => ({ value: w.id, label: `${w.name} (${w.employeeId})` }))} />
      )}
      {has('activity') && (
        <MultiSelect label="Check type" value={value.activityId} onChange={(activityId) => set({ activityId })} allLabel="All check types" options={checkTypeOptions(activities.data ?? [])} />
      )}
      {has('department') && (
        <MultiSelect label="Department" value={value.departmentId} onChange={(departmentId) => set({ departmentId })} allLabel="All departments" options={(departments.data ?? []).map((d) => ({ value: d.id, label: d.name }))} />
      )}
      {has('value') && (
        <MultiSelect label="Value" value={value.value ?? ''} onChange={(v) => set({ value: v })} allLabel="All values" options={VALUE_OPTIONS} />
      )}
      {has('status') && (
        <MultiSelect
          label={statusLabel}
          value={value.status}
          onChange={(status) => set({ status })}
          allLabel={`All ${statusLabel === 'Status' ? 'statuses' : `${statusLabel.toLowerCase()}s`}`}
          options={statusOptions}
        />
      )}
    </>
  )

  if (phone) {
    const quick = presets.find((p) => value.from === p.from && value.to === p.to)?.label ?? ''
    const quickDates = (
      <Segmented
        label="Dates"
        className="w-full [&>button]:flex-1 [&>button]:justify-center"
        value={quick}
        onChange={(label) => {
          const p = presets.find((x) => x.label === label)
          if (p) set({ from: p.from, to: p.to })
        }}
        options={presets.map((p) => ({ value: p.label, label: p.label }))}
      />
    )
    return (
      <div className="flex items-center gap-2.5 no-print">
        <div className="flex-1 min-w-0">{children || (showDates && quickDates)}</div>
        <FilterSheetButton active={fields.filter((f) => valueOf[f]).length + (showDates && !quick ? 1 : 0)} onClick={() => setSheet(true)} />
        <FilterSheet isOpen={sheet} onClose={() => setSheet(false)} onClear={onReset} doneLabel={doneLabel}>
          {showDates && (
            <>
              {quickDates}
              <div className="grid grid-cols-2 gap-2.5">{dateInputs}</div>
            </>
          )}
          {selects}
        </FilterSheet>
      </div>
    )
  }

  return (
    <div className="card px-3 py-2.5 no-print">
      <div className="flex flex-wrap items-end gap-2.5 text-[13px]">
        {showDates && (
          <>
            {dateInputs}
            <div className="flex items-center gap-0.5 p-0.5 rounded-md bg-subtle border border-line h-8" role="group" aria-label="Date presets">
              {presets.map((p) => {
                const active = value.from === p.from && value.to === p.to
                return (
                  <button
                    key={p.label}
                    type="button"
                    aria-pressed={active}
                    onClick={() => set({ from: p.from, to: p.to })}
                    className={`px-2.5 h-full rounded text-[13.5px] font-medium whitespace-nowrap transition-colors ${
                      active ? 'bg-surface text-ink shadow-[var(--shadow-card)] ring-2 ring-line' : 'text-ink-secondary hover:text-ink'
                    }`}
                  >
                    {p.label}
                  </button>
                )
              })}
            </div>
          </>
        )}
        {selects}
        {extra.length > 0 && <MoreFiltersButton open={more} active={extraActive} onToggle={() => setMore((m) => !m)} />}
        {onReset && (
          <Button size="field" variant="ghost" onClick={onReset} icon={<RotateCcw className="w-3 h-3" />}>
            Clear Filters
          </Button>
        )}
        {children && <div className="ml-auto flex flex-wrap items-end gap-2">{children}</div>}
      </div>
    </div>
  )
}

/**
 * A dropdown of checkboxes: pick any number of values. Nothing picked means "all". The value is
 * the picked ids joined with commas, as the API reads them.
 */
export const MultiSelect: React.FC<{
  label: string
  value: string
  allLabel: string
  options: { value: string; label: string }[]
  onChange: (value: string) => void
  /** In a toolbar: no label above (it stays for screen readers), as the plain dropdowns there. */
  hideLabel?: boolean
  /** Width classes; the button then fills that width. */
  className?: string
}> = ({ label, value, allLabel, options, onChange, hideLabel, className }) => {
  const phone = usePhone()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const box = useRef<HTMLDivElement>(null)
  const picked = value ? value.split(',').filter(Boolean) : []
  const listId = useId()

  // Closes on a click outside or Escape.
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  // An option may stand for a group ("a,b,c"): it is on when all of its values are picked, and
  // ticking it picks or drops them all.
  const valuesOf = (v: string) => v.split(',').filter(Boolean)
  const isOn = (v: string) => valuesOf(v).every((x) => picked.includes(x))
  const toggle = (v: string) => {
    const vs = valuesOf(v)
    onChange((isOn(v) ? picked.filter((p) => !vs.includes(p)) : [...picked, ...vs.filter((x) => !picked.includes(x))]).join(','))
  }
  const shown = query.trim() ? options.filter((o) => o.label.toLowerCase().includes(query.trim().toLowerCase())) : options
  const chosen = options.filter((o) => isOn(o.value))
  const summary = !picked.length ? allLabel : chosen.length === 1 ? chosen[0].label : `${chosen.length || picked.length} selected`

  return (
    <div className={`min-w-0 relative ${className ?? ''}`} ref={box}>
      <span className={hideLabel ? 'sr-only' : 'block text-[12.5px] font-medium text-ink-muted mb-1'}>{label}</span>
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-label={`${label}: ${summary}`}
        onClick={() => setOpen((o) => !o)}
        className={`${selectClass} ${className ? 'sm:w-full sm:max-w-none' : ''} w-full flex items-center justify-between gap-1.5 text-left ${picked.length ? 'border-accent bg-accent-soft/40' : ''}`}
      >
        <span className="truncate">{summary}</span>
        <ChevronDown className={`w-3.5 h-3.5 shrink-0 text-ink-muted transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden />
      </button>
      {open && (
        <div className="absolute z-30 mt-1 left-0 w-[min(280px,90vw)] in-data-sheet:static in-data-sheet:w-full in-data-sheet:shadow-none rounded-lg border border-line-strong bg-surface shadow-[var(--shadow-pop,0_8px_24px_rgba(0,0,0,.12))]">
          {options.length > 8 && (
            <div className="p-2 border-b border-line">
              <input
                type="search"
                autoFocus={!phone}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={`Search ${label.toLowerCase()}…`}
                aria-label={`Search ${label.toLowerCase()}`}
                className={`${inputClass} w-full`}
              />
            </div>
          )}
          <ul id={listId} role="listbox" aria-multiselectable="true" aria-label={label} className="max-h-64 overflow-y-auto py-1">
            {shown.map((o) => {
              const on = isOn(o.value)
              return (
                <li key={o.value} role="option" aria-selected={on}>
                  <label className="flex items-center gap-2 px-3 py-2.5 lg:py-1.5 text-[15px] lg:text-[13.5px] text-ink cursor-pointer hover:bg-subtle">
                    <input type="checkbox" checked={on} onChange={() => toggle(o.value)} className="accent-[var(--color-accent,#0E7BAB)] w-5 h-5 lg:w-3.5 lg:h-3.5 shrink-0" />
                    <span className="truncate">{o.label}</span>
                  </label>
                </li>
              )
            })}
            {shown.length === 0 && <li className="px-3 py-2 text-[13px] text-ink-muted">Nothing matches</li>}
          </ul>
          <div className="flex items-center justify-between gap-2 px-3 py-3 lg:py-2 border-t border-line text-[14px] lg:text-[13px]">
            <button type="button" className="font-medium text-accent hover:underline disabled:opacity-40" disabled={!picked.length} onClick={() => onChange('')}>
              Clear
            </button>
            <button type="button" className="font-medium text-accent hover:underline" onClick={() => onChange(options.map((o) => o.value).join(','))}>
              Select all
            </button>
            <button type="button" className="font-medium text-ink-secondary hover:text-ink" onClick={() => setOpen(false)}>
              Done
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * A typed filter with suggestions from the recorded values. It applies when the user picks a
 * suggestion, presses Enter or leaves the field, not on every keystroke.
 */
const FilterText: React.FC<{
  label: string
  value: string
  suggestions: string[]
  placeholder: string
  onCommit: (value: string) => void
}> = ({ label, value, suggestions, placeholder, onCommit }) => {
  const [text, setText] = useState(value)
  const [shown, setShown] = useState(value)
  // A new value from outside (e.g. Reset) replaces what is typed.
  if (shown !== value) {
    setShown(value)
    setText(value)
  }
  const listId = useId()
  const commit = (next: string) => {
    const trimmed = next.trim()
    if (trimmed !== value) onCommit(trimmed)
  }
  return (
    <label className="min-w-0">
      <span className="block text-[12.5px] font-medium text-ink-muted mb-1">{label}</span>
      <span className="relative block">
        <input
          type="search"
          value={text}
          list={listId}
          placeholder={placeholder}
          aria-label={label}
          onChange={(e) => {
            setText(e.target.value)
            // Picked from the suggestion list, or cleared with the search box's ×: apply at once.
            const native = e.nativeEvent as InputEvent
            if (!e.target.value || native.inputType === 'insertReplacementText' || !native.inputType) commit(e.target.value)
          }}
          onBlur={() => commit(text)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              commit(text)
            }
          }}
          className={`${inputClass} sm:w-[150px] lg:w-[130px] ${value ? 'border-accent bg-accent-soft/40' : ''}`}
        />
        <datalist id={listId}>
          {suggestions.map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
      </span>
    </label>
  )
}
