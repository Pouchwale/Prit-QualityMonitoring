import React, { useState } from 'react'
import { Check, Copy, Download, KeyRound, Pencil, Plus, Power, Trash2 } from 'lucide-react'
import { API_URL, api, errorText } from '../../lib/api'
import { useApi } from '../../lib/useApi'
import { formatDateTime } from '../../lib/format'
import { Button } from '../../components/common/Button'
import { ConfirmModal } from '../../components/common/ConfirmModal'
import { DataState } from '../../components/common/DataState'
import { Field, FormError, TextInput, Toggle } from '../../components/common/Form'
import { Modal } from '../../components/common/Modal'
import { PageHeader } from '../../components/common/PageHeader'
import { StatusBadge } from '../../components/common/StatusBadge'
import { useToast } from '../../components/common/Toast'
import { Card, CardHeader, EmptyState } from '../../components/ui/Card'
import { CodeChip } from '../../components/ui/Chips'
import { IconButton } from '../../components/ui/Toolbar'
import scoreKit from '../../../../docs/score-api-kit/SCORE-API-KIT.md?raw'

interface ApiKeyRow {
  id: string
  name: string
  keyPrefix: string
  modules: string[]
  canExport: boolean
  isActive: boolean
  lastUsedAt: string | null
  lastUsedIp: string | null
  createdAt: string
  createdByName: string | null
}

interface ModuleOption {
  id: string
  label: string
  description: string
  canExport: boolean
}

interface FormState {
  name: string
  modules: string[]
  canExport: boolean
}

const emptyForm: FormState = { name: '', modules: ['performance'], canExport: false }

/** Endpoints worth knowing per module, for the How to use box. */
const EXAMPLES: { module: string; path: string; what: string }[] = [
  { module: 'performance', path: '/api/performance/overall', what: 'Every worker’s score since the start' },
  { module: 'performance', path: '/api/performance/workers?from=2026-12-01&to=2026-12-07', what: 'Each worker’s score for the dates' },
  { module: 'performance', path: '/api/performance/weekly?week=2026-12-07', what: 'Weekly scores (the week of that date)' },
  { module: 'checks', path: '/api/quality-checks?from=2026-12-07&to=2026-12-07', what: 'All checks of the dates, with their values' },
  { module: 'exceptions', path: '/api/exceptions?from=2026-12-01&to=2026-12-07', what: 'Exceptions raised by workers' },
  { module: 'dashboard', path: '/api/dashboard', what: 'Today’s figures for the plant' },
  { module: 'reports', path: '/api/reports/score-summary?from=2026-12-01&to=2026-12-07', what: 'Score summary report' },
  { module: 'machines', path: '/api/machines', what: 'Machines' },
  { module: 'workers', path: '/api/users', what: 'Workers and staff' }
]

/** Saves the score API guide for the developer (or AI agent) of the other app. It holds no key. */
function downloadScoreKit() {
  const url = URL.createObjectURL(new Blob([scoreKit], { type: 'text/markdown;charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url
  a.download = 'SCORE-API-KIT.md'
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/**
 * API Keys (Super Admin only): keys for the company's other apps to read data from here. Each key
 * reads only the modules ticked on it; it can never change anything.
 */
export const ApiKeysPage: React.FC = () => {
  const notify = useToast()
  const { data, error, loading, reload } = useApi<ApiKeyRow[]>('/api/api-keys')
  const modulesApi = useApi<ModuleOption[]>('/api/api-keys/modules')
  const options = modulesApi.data ?? []
  const labelOf = (id: string) => options.find((o) => o.id === id)?.label ?? id

  const [editing, setEditing] = useState<ApiKeyRow | 'new' | null>(null)
  const [form, setForm] = useState<FormState>(emptyForm)
  const [formError, setFormError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [newKey, setNewKey] = useState<{ name: string; key: string } | null>(null)
  const [copied, setCopied] = useState(false)
  const [deleting, setDeleting] = useState<ApiKeyRow | null>(null)

  const openNew = () => {
    setForm(emptyForm)
    setFormError(null)
    setEditing('new')
  }
  const openEdit = (k: ApiKeyRow) => {
    setForm({ name: k.name, modules: k.modules, canExport: k.canExport })
    setFormError(null)
    setEditing(k)
  }
  const toggleModule = (id: string) =>
    setForm((f) => ({ ...f, modules: f.modules.includes(id) ? f.modules.filter((m) => m !== id) : [...f.modules, id] }))
  const allTicked = options.length > 0 && options.every((o) => form.modules.includes(o.id))

  const submit = async (e: React.SyntheticEvent) => {
    e.preventDefault()
    if (!form.name.trim()) return setFormError('Give the key a name, e.g. the app that will use it')
    if (form.modules.length === 0) return setFormError('Tick at least one module')
    setSaving(true)
    setFormError(null)
    try {
      const body = { name: form.name.trim(), modules: form.modules, canExport: form.canExport }
      if (editing === 'new') {
        const { key } = await api.post<{ id: string; key: string }>('/api/api-keys', body)
        setCopied(false)
        setNewKey({ name: body.name, key })
      } else if (editing) {
        await api.patch(`/api/api-keys/${editing.id}`, body)
        notify('success', 'API key updated', body.name)
      }
      setEditing(null)
      reload()
    } catch (err) {
      setFormError(errorText(err))
    } finally {
      setSaving(false)
    }
  }

  const setActive = async (k: ApiKeyRow, isActive: boolean) => {
    try {
      await api.patch(`/api/api-keys/${k.id}`, { isActive })
      notify('success', isActive ? 'API key switched on' : 'API key switched off', k.name)
      reload()
    } catch (err) {
      notify('error', 'Could not change the key', errorText(err))
    }
  }

  const remove = async () => {
    if (!deleting) return
    try {
      await api.del(`/api/api-keys/${deleting.id}`)
      notify('success', 'API key deleted', deleting.name)
      reload()
    } catch (err) {
      notify('error', 'Could not delete the key', errorText(err))
    }
  }

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
    } catch {
      notify('error', 'Could not copy', 'Select the key and copy it by hand.')
    }
  }

  const keys = data ?? []

  return (
    <div className="space-y-5">
      <PageHeader
        icon={<KeyRound className="w-4.5 h-4.5" />}
        title="API Keys"
        description="Let the company’s other apps read data from here"
        info="Each key can only read (never change) the modules ticked on it, for the whole plant. Downloads (Excel / PDF) need Allow downloads as well. Only the Super Admin sees this page."
        actions={
          <>
            <Button size="sm" variant="outline" onClick={downloadScoreKit} icon={<Download className="w-3.5 h-3.5" />}>
              Developer Kit
            </Button>
            <Button size="sm" variant="primary" onClick={openNew} icon={<Plus className="w-3.5 h-3.5" />}>
              New API Key
            </Button>
          </>
        }
      />

      <Card className="overflow-hidden">
        <CardHeader icon={<KeyRound className="w-4 h-4" />} title="Keys" subtitle={data ? `${keys.length} ${keys.length === 1 ? 'key' : 'keys'}` : undefined} />
        <DataState flush loading={loading} error={error} onRetry={reload} empty={data ? false : undefined}>
          {keys.length === 0 ? (
            <EmptyState
              icon={<KeyRound className="w-5 h-5" />}
              title="No API keys yet"
              action={
                <Button size="sm" variant="outline" onClick={openNew} icon={<Plus className="w-3.5 h-3.5" />}>
                  New API Key
                </Button>
              }
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="data-table stack-sm">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Key</th>
                    <th>Modules it can read</th>
                    <th>Downloads</th>
                    <th>Last used</th>
                    <th>Status</th>
                    <th className="text-right">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {keys.map((k) => (
                    <tr key={k.id}>
                      <td className="whitespace-nowrap">
                        <div className="font-semibold text-ink">{k.name}</div>
                        <div className="text-[13px] text-ink-muted">
                          {formatDateTime(k.createdAt)}
                          {k.createdByName ? ` · ${k.createdByName}` : ''}
                        </div>
                      </td>
                      <td className="whitespace-nowrap">
                        <CodeChip>{k.keyPrefix}…</CodeChip>
                      </td>
                      <td>
                        <div className="flex flex-wrap gap-1">
                          {k.modules.map((m) => (
                            <CodeChip key={m} tone="accent" className="!font-sans">
                              {labelOf(m)}
                            </CodeChip>
                          ))}
                        </div>
                      </td>
                      <td className="whitespace-nowrap text-ink-secondary">{k.canExport ? 'Allowed' : 'No'}</td>
                      <td className="whitespace-nowrap">
                        {k.lastUsedAt ? (
                          <>
                            <div className="text-ink-secondary tabular-nums">{formatDateTime(k.lastUsedAt)}</div>
                            {k.lastUsedIp && <div className="text-[13px] text-ink-muted">{k.lastUsedIp}</div>}
                          </>
                        ) : (
                          <span className="text-ink-faint">Never</span>
                        )}
                      </td>
                      <td className="whitespace-nowrap">
                        <StatusBadge status={k.isActive ? 'ACTIVE' : 'INACTIVE'} size="sm" />
                      </td>
                      <td className="text-right whitespace-nowrap" data-label="">
                        <div className="inline-flex items-center gap-0.5">
                          <IconButton label={`Edit ${k.name}`} onClick={() => openEdit(k)}>
                            <Pencil className="w-3.5 h-3.5" />
                          </IconButton>
                          <IconButton label={k.isActive ? `Switch off ${k.name}` : `Switch on ${k.name}`} tone={k.isActive ? 'danger' : 'neutral'} onClick={() => setActive(k, !k.isActive)}>
                            <Power className={`w-3.5 h-3.5 ${k.isActive ? '' : 'text-success'}`} />
                          </IconButton>
                          <IconButton label={`Delete ${k.name}`} tone="danger" onClick={() => setDeleting(k)}>
                            <Trash2 className="w-3.5 h-3.5" />
                          </IconButton>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </DataState>
      </Card>

      <Card className="p-4 space-y-3">
        <div className="font-display text-[18px] uppercase">How to use</div>
        <p className="text-[14px] text-ink-secondary max-w-prose">
          The other app sends the key in the <CodeChip>X-API-Key</CodeChip> header with every request. Dates are <CodeChip>YYYY-MM-DD</CodeChip>. Answers are
          JSON.
        </p>
        <pre className="bg-subtle rounded-lg p-3 text-[13px] font-mono overflow-x-auto whitespace-pre">{`curl -H "X-API-Key: qm_your_key" "${API_URL}/api/performance/overall"`}</pre>
        <div className="overflow-x-auto">
          <table className="data-table stack-sm">
            <thead>
              <tr>
                <th>Module</th>
                <th>Address</th>
                <th>What it gives</th>
              </tr>
            </thead>
            <tbody>
              {EXAMPLES.map((x) => (
                <tr key={x.path}>
                  <td className="whitespace-nowrap">{labelOf(x.module)}</td>
                  <td className="font-mono text-[13px] whitespace-nowrap">GET {x.path}</td>
                  <td className="text-ink-secondary">{x.what}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-[13.5px] text-ink-muted max-w-prose">
          This server runs on the plant network. An app on the internet can only reach it if the server is opened to the internet (for example a
          port forward or a secure tunnel), or if a program inside the plant fetches the data and sends it on.
        </p>
      </Card>

      <Modal
        isOpen={editing !== null}
        onClose={() => setEditing(null)}
        title={editing === 'new' ? 'New API Key' : 'Edit API Key'}
        maxWidth="md"
        footer={
          <>
            <Button size="sm" variant="outline" onClick={() => setEditing(null)} disabled={saving}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" type="submit" form="api-key-form" loading={saving}>
              {editing === 'new' ? 'Make Key' : 'Save Changes'}
            </Button>
          </>
        }
      >
        <form id="api-key-form" onSubmit={submit} className="space-y-4">
          <FormError message={formError} />
          <Field label="Name" required hint="Which app will use it, e.g. HR Portal.">
            <TextInput value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. HR Portal" maxLength={80} autoFocus />
          </Field>
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-[13px] font-semibold text-ink">Modules it can read</span>
              <button
                type="button"
                className="text-[13px] font-semibold text-accent-strong hover:underline"
                onClick={() => setForm({ ...form, modules: allTicked ? [] : options.map((o) => o.id) })}
              >
                {allTicked ? 'Clear all' : 'Tick all'}
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-72 overflow-y-auto pr-1">
              {options.map((o) => (
                <label key={o.id} className={`flex items-start gap-2 p-2 rounded-lg border cursor-pointer ${form.modules.includes(o.id) ? 'border-line-strong bg-accent-soft' : 'border-line'}`}>
                  <input type="checkbox" className="mt-0.5" checked={form.modules.includes(o.id)} onChange={() => toggleModule(o.id)} />
                  <span className="min-w-0">
                    <span className="block text-[14px] font-semibold text-ink">{o.label}</span>
                    <span className="block text-[12.5px] text-ink-muted leading-snug">{o.description}</span>
                  </span>
                </label>
              ))}
            </div>
          </div>
          <Toggle
            checked={form.canExport}
            onChange={(canExport) => setForm({ ...form, canExport })}
            label="Allow downloads"
            description="Excel and PDF files of the ticked modules that have them."
          />
        </form>
      </Modal>

      <Modal
        isOpen={newKey !== null}
        onClose={() => setNewKey(null)}
        title="Copy the key now"
        subtitle={newKey ? `${newKey.name}: it is shown only this once. If it is lost, make a new key.` : undefined}
        maxWidth="md"
        footer={
          <Button size="sm" variant="primary" onClick={() => setNewKey(null)}>
            Done
          </Button>
        }
      >
        {newKey && (
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <code className="flex-1 min-w-0 break-all bg-subtle rounded-lg p-3 text-[13.5px] font-mono select-all">{newKey.key}</code>
              <Button size="sm" variant="outline" onClick={() => copy(newKey.key)} icon={copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}>
                {copied ? 'Copied' : 'Copy'}
              </Button>
            </div>
            <p className="text-[13.5px] text-ink-muted">Give it only to the app that needs it. Anyone with this key can read the ticked modules.</p>
          </div>
        )}
      </Modal>

      <ConfirmModal
        isOpen={deleting !== null}
        title="Delete API key"
        danger
        confirmLabel="Delete"
        message={
          <>
            Delete <span className="font-semibold text-ink">{deleting?.name}</span>? The app using it stops getting data at once. To pause it instead, switch it off.
          </>
        }
        onConfirm={remove}
        onClose={() => setDeleting(null)}
      />
    </div>
  )
}
