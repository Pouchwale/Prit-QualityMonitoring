import React, { useEffect, useMemo, useRef, useState } from 'react'
import { ListChecks, RotateCcw, Save, ShieldAlert } from 'lucide-react'
import { api, errorText } from '../../lib/api'
import { useAuth } from '../../lib/auth'
import { useApi } from '../../lib/useApi'
import { Button } from '../../components/common/Button'
import { DataState } from '../../components/common/DataState'
import { FormError, inputClass } from '../../components/common/Form'
import { PageHeader } from '../../components/common/PageHeader'
import { useToast } from '../../components/common/Toast'
import { Card, CardHeader, EmptyState } from '../../components/ui/Card'
import { ReasonsSection } from './ReasonsSection'

interface ConfigDepartment {
  id: string
  name: string
  code: string
  workers: number
}

interface ConfigReason {
  id: string
  label: string
  isActive: boolean
  sortOrder: number
}

interface ExceptionConfigData {
  departments: ConfigDepartment[]
  reasons: ConfigReason[]
  rules: Record<string, { hiddenReasonIds: string[]; limit: number | null } | undefined>
}

/** One department while editing. `limit` is the field's text: empty means no maximum. */
interface Draft {
  visible: string[]
  limit: string
}

const draftsFrom = (data: ExceptionConfigData) =>
  Object.fromEntries(
    data.departments.map((d) => {
      const rule = data.rules[d.id]
      const hidden = new Set(rule?.hiddenReasonIds ?? [])
      return [d.id, { visible: data.reasons.filter((r) => !hidden.has(r.id)).map((r) => r.id), limit: rule?.limit ? String(rule.limit) : '' }]
    })
  ) as Record<string, Draft>

const sameDraft = (a: Draft | undefined, b: Draft | undefined) =>
  !!a && !!b && a.limit.trim() === b.limit.trim() && a.visible.length === b.visible.length && a.visible.every((id) => b.visible.includes(id))

/**
 * Exception Configuration: the exception reasons (Check Types permission) and, for the Super Admin,
 * which of them each department's workers may pick and the most they are shown. The server applies
 * these rules to the check form and to every exception sent (backend services/exceptionConfig.ts).
 */
export const ExceptionConfigPage: React.FC = () => {
  const { isSuperAdmin } = useAuth()
  const config = useApi<ExceptionConfigData>(isSuperAdmin ? '/api/exception-config' : null)
  const notify = useToast()
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const saved = useMemo<Record<string, Draft>>(() => (config.data ? draftsFrom(config.data) : {}), [config.data])
  // Editing a reason reloads the table: ticks not saved yet stay, and a new reason arrives ticked.
  const lastSaved = useRef(saved)
  useEffect(() => {
    const before = lastSaved.current
    lastSaved.current = saved
    setDrafts((current) =>
      Object.fromEntries(
        Object.entries(saved).map(([id, next]) => {
          const draft = current[id]
          if (!draft || sameDraft(draft, before[id])) return [id, next]
          const added = next.visible.filter((reason) => !before[id]?.visible.includes(reason) && !draft.visible.includes(reason))
          return [id, { ...draft, visible: [...draft.visible, ...added] }]
        })
      )
    )
  }, [saved])

  const departments = config.data?.departments ?? []
  const activeReasons = useMemo(() => (config.data?.reasons ?? []).filter((r) => r.isActive).sort((a, b) => a.sortOrder - b.sortOrder || a.label.localeCompare(b.label)), [config.data])

  const selectedActive = (id: string) => activeReasons.filter((r) => drafts[id]?.visible.includes(r.id))
  /** Why a department's settings cannot be saved, or null. */
  const problem = (d: ConfigDepartment) => {
    const count = selectedActive(d.id).length
    if (!count) return `${d.name}: select at least one exception.`
    const text = drafts[d.id]?.limit.trim() ?? ''
    if (!text) return null
    const limit = Number(text)
    if (!Number.isInteger(limit) || limit < 1) return `${d.name}: the maximum must be a whole number of 1 or more.`
    if (limit > count) return `${d.name}: the maximum (${limit}) is more than the ${count} selected.`
    return null
  }
  const changed = departments.filter((d) => !sameDraft(drafts[d.id], saved[d.id]))
  const problems = changed.map(problem).filter((p): p is string => !!p)

  const toggle = (departmentId: string, reasonId: string) => {
    setError(null)
    setDrafts((all) => {
      const d = all[departmentId]
      const visible = d.visible.includes(reasonId) ? d.visible.filter((id) => id !== reasonId) : [...d.visible, reasonId]
      return { ...all, [departmentId]: { ...d, visible } }
    })
  }

  const save = async () => {
    if (!changed.length || problems.length || saving) return
    setSaving(true)
    setError(null)
    try {
      await api.put('/api/exception-config', {
        departments: changed.map((d) => ({
          departmentId: d.id,
          visibleReasonIds: drafts[d.id].visible,
          limit: drafts[d.id].limit.trim() ? Number(drafts[d.id].limit) : null
        }))
      })
      notify('success', 'Exception configuration saved', 'Workers get the new list the next time they open a check.')
      config.reload()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Exception Configuration"
        description={isSuperAdmin ? 'Manage exception reasons and choose which ones each department can use' : 'Manage the reasons workers can give for an exception'}
        info={
          isSuperAdmin
            ? 'Workers see only the exceptions ticked for their own department. New exceptions are on for every department until you turn them off. Workers with no department see every active exception.'
            : 'Workers pick one of these when a whole check cannot be done. The Super Admin chooses which ones each department sees.'
        }
        icon={<ListChecks className="w-5 h-5" />}
        actions={
          isSuperAdmin && (
            <>
              <Button variant="outline" icon={<RotateCcw className="w-3.5 h-3.5" />} disabled={!changed.length || saving} onClick={() => { setDrafts(saved); setError(null) }}>
                Undo
              </Button>
              <Button variant="primary" icon={<Save className="w-3.5 h-3.5" />} disabled={!changed.length || problems.length > 0} loading={saving} onClick={save}>
                Save Changes
              </Button>
            </>
          )
        }
      />

      <FormError message={error ?? problems[0] ?? null} />

      <ReasonsSection
        title="Exception reasons"
        icon={<ShieldAlert className="w-4 h-4" />}
        description="Why a whole check could not be done. The worker raises an exception with one of these, and the check is recorded as an Exception for review."
        endpoint="/api/exception-reasons"
        jobDetails
        evidence
        noun="Exception Reason"
        dialogSubtitle="Workers choose one of these when a check cannot be done at all"
        placeholder="e.g. Power cut"
        onChanged={isSuperAdmin ? config.reload : undefined}
      />

      {isSuperAdmin && <DataState loading={config.loading} error={config.error} onRetry={config.reload} empty={config.data === null ? undefined : false}>
        <Card className="overflow-hidden">
          <CardHeader
            title="Exceptions by department"
            subtitle={`${activeReasons.length} active exceptions · ${departments.length} departments`}
            info="If a maximum is set, workers see that many of the ticked exceptions, in the order set in Exception reasons above."
          />
          {!departments.length || !activeReasons.length ? (
            <EmptyState icon={<ListChecks className="w-5 h-5" />} title={departments.length ? 'No active exceptions yet' : 'No active departments yet'} compact />
          ) : (
            <div className="overflow-x-auto">
              <table className="data-table pin-first stack-sm">
                <thead>
                  <tr>
                    <th className="min-w-[200px]">Exception</th>
                    {departments.map((d) => (
                      <th key={d.id} className="text-center min-w-[130px]">
                        <span className="block">{d.name}</span>{' '}
                        <span className="block text-[11px] font-bold normal-case tracking-normal">
                          {d.workers} {d.workers === 1 ? 'worker' : 'workers'}
                        </span>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {activeReasons.map((r) => (
                    <tr key={r.id}>
                      <td className="font-semibold">{r.label}</td>
                      {departments.map((d) => {
                        const on = !!drafts[d.id]?.visible.includes(r.id)
                        const limit = Number(drafts[d.id]?.limit) || 0
                        const overLimit = on && limit > 0 && selectedActive(d.id).findIndex((x) => x.id === r.id) >= limit
                        return (
                          <td key={d.id} className="text-center">
                            <input
                              type="checkbox"
                              checked={on}
                              onChange={() => toggle(d.id, r.id)}
                              aria-label={`${r.label} for ${d.name}`}
                              className="h-5 w-5 align-middle accent-accent cursor-pointer"
                            />
                            {overLimit && <span className="block mt-0.5 text-[11px] font-bold text-exception">Over maximum</span>}
                          </td>
                        )
                      })}
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="bg-subtle">
                    <td className="font-extrabold border-t-2 border-line-strong">Maximum shown</td>
                    {departments.map((d) => (
                      <td key={d.id} className="text-center border-t-2 border-line-strong">
                        <input
                          type="number"
                          min={1}
                          max={selectedActive(d.id).length}
                          step={1}
                          value={drafts[d.id]?.limit ?? ''}
                          placeholder="No limit"
                          aria-label={`Maximum exceptions for ${d.name}`}
                          onChange={(e) => {
                            const limit = e.target.value
                            setError(null)
                            setDrafts((all) => ({ ...all, [d.id]: { ...all[d.id], limit } }))
                          }}
                          className={`${inputClass} !w-[104px] mx-auto text-center`}
                        />
                      </td>
                    ))}
                  </tr>
                  <tr className="bg-subtle">
                    <td className="font-extrabold">Workers will see</td>
                    {departments.map((d) => {
                      const count = selectedActive(d.id).length
                      const limit = Number(drafts[d.id]?.limit) || 0
                      return (
                        <td key={d.id} className="text-center font-display text-[20px] tabular-nums">
                          {limit > 0 ? Math.min(limit, count) : count}
                          <span className="font-sans text-[13px] font-bold text-ink-muted"> of {activeReasons.length}</span>
                        </td>
                      )
                    })}
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
        </Card>
      </DataState>}
    </div>
  )
}
