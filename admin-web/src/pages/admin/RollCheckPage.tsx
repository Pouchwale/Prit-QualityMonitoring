import React, { useState } from 'react'
import { ChevronLeft, ChevronRight, Copy, Link2, RefreshCw, Repeat } from 'lucide-react'
import { api, errorText } from '../../lib/api'
import { useAuth } from '../../lib/auth'
import { useApi } from '../../lib/useApi'
import { addDaysKey, dateKey, formatDateKey, formatDateTime } from '../../lib/format'
import { Button } from '../../components/common/Button'
import { DataState } from '../../components/common/DataState'
import { DateInput } from '../../components/common/DateTimeInputs'
import { TextInput } from '../../components/common/Form'
import { PageHeader } from '../../components/common/PageHeader'
import { useToast } from '../../components/common/Toast'
import { usePhone } from '../../lib/usePhone'
import { Card, CardHeader } from '../../components/ui/Card'
import { Chips, IconButton } from '../../components/ui/Toolbar'

type State = 'OK' | 'SHORT' | 'NO_ROLL'
interface Row {
  po: string
  itemCode: string
  machines: string[]
  operators: string[]
  firstDate: string
  lastDate: string
  runMetres: number
  rollChanges: number
  completed: number
  exceptions: number
  state: State
}
interface Report {
  date: string
  /** The newest day in the sheet; null before the first reading. */
  upTo: string | null
  connected: boolean
  lastSyncAt: string | null
  lastError: string | null
  rows: Row[]
}

const INFO =
  'For each PO: the Roll Change figure (column V of the production sheet) against how many times its Printing check was completed in the app. Both are totals over all days of that PO. The sheet is read every hour.'

const STATE: Record<State, { text: string; cls: string }> = {
  OK: { text: 'Matched', cls: 'bg-success-bg text-success' },
  SHORT: { text: 'Short', cls: 'bg-missed-bg text-missed' },
  NO_ROLL: { text: 'No roll change', cls: 'bg-line text-ink-muted' }
}

const PhoneFigure: React.FC<{ label: string; value: number; note?: string }> = ({ label, value, note }) => (
  <div>
    <dt className="text-[12.5px] font-semibold text-ink-muted">{label}</dt>
    <dd className="font-display text-[20px] leading-tight tabular-nums text-ink">
      {value}
      {note && <span className="ml-1.5 font-sans text-[12.5px] font-semibold text-ink-muted">{note}</span>}
    </dd>
  </div>
)

const FILTERS: { id: State | 'ALL'; label: string }[] = [
  { id: 'ALL', label: 'All' },
  { id: 'SHORT', label: 'Short' },
  { id: 'OK', label: 'Matched' },
  { id: 'NO_ROLL', label: 'No roll change' }
]

const percent = (completed: number, rolls: number) => (rolls ? `${Math.round((completed / rolls) * 100)}%` : '—')
const filterLabel = 'block text-[12.5px] font-medium text-ink-muted mb-1'

/** The Super Admin's setup: the script to put in Apps Script, and the address it gets. */
const SheetConnection: React.FC<{ onDone: () => void }> = ({ onDone }) => {
  const notify = useToast()
  const { data, error, loading, reload } = useApi<{ url: string | null; script: string }>('/api/roll-check/connection')
  const [url, setUrl] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(data!.script)
      notify('success', 'Script copied')
    } catch {
      notify('error', 'Could not copy', 'Select the script below and copy it by hand.')
    }
  }
  const save = async (e: React.FormEvent) => {
    e.preventDefault()
    setSaving(true)
    try {
      const { rows } = await api.put<{ rows: number }>('/api/roll-check/connection', { url: url ?? data?.url ?? '' })
      notify('success', 'Sheet connected', `${rows.toLocaleString('en-IN')} rows read`)
      onDone()
    } catch (err) {
      notify('error', 'Could not read the sheet', errorText(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card>
      <CardHeader icon={<Link2 className="w-4 h-4" />} title="Sheet connection" subtitle="The sheet stays private: this script only reads it" />
      <DataState flush loading={loading && !data} error={error} onRetry={reload}>
        {data && (
          <form onSubmit={save} className="p-4 space-y-3 text-[14px] text-ink">
            <ol className="list-decimal pl-5 space-y-1">
              <li>
                Open{' '}
                <a href="https://script.google.com/home/projects/create" target="_blank" rel="noreferrer" className="font-bold text-accent underline">
                  a new Apps Script project
                </a>{' '}
                with a Google account that can open the sheet. Clear the empty function and paste this script.
              </li>
              <li>Deploy &gt; New deployment &gt; Web app. Execute as: Me. Who has access: Anyone. Then Deploy and allow it.</li>
              <li>Copy the Web app URL and paste it below.</li>
            </ol>
            <div className="space-y-2">
              <Button type="button" size="sm" variant="outline" icon={<Copy className="w-3.5 h-3.5" />} onClick={copy}>
                Copy script
              </Button>
              <textarea
                readOnly
                value={data.script}
                rows={6}
                aria-label="Apps Script"
                onFocus={(e) => e.target.select()}
                className="w-full rounded-lg border border-line-strong bg-subtle p-2.5 font-mono text-[12.5px]"
              />
            </div>
            <div className="flex flex-wrap items-end gap-2.5">
              <label className="flex-1 min-w-[240px]">
                <span className={filterLabel}>Web app URL</span>
                <TextInput value={url ?? data.url ?? ''} onChange={(e) => setUrl(e.target.value)} placeholder="https://script.google.com/macros/s/.../exec" />
              </label>
              <Button type="submit" size="field" variant="primary" loading={saving}>
                Save and test
              </Button>
            </div>
          </form>
        )}
      </DataState>
    </Card>
  )
}

/** Roll Check: for a day's POs, the sheet's roll changes against the completed Printing checks. */
export const RollCheckPage: React.FC = () => {
  const { isSuperAdmin } = useAuth()
  const notify = useToast()
  const [day, setDay] = useState('')
  const [po, setPo] = useState('')
  const [state, setState] = useState<State | 'ALL'>('ALL')
  const phone = usePhone()
  const [setup, setSetup] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const { data, error, loading, reload } = useApi<Report>('/api/roll-check', { date: day, po: po.trim() })

  const shownDay = day || data?.date || dateKey()
  const searching = !!po.trim()
  const all = data?.rows ?? []
  const rows = state === 'ALL' ? all : all.filter((r) => r.state === state)
  const count = (s: State) => all.filter((r) => r.state === s).length
  const withRolls = all.filter((r) => r.rollChanges)
  const rolls = withRolls.reduce((n, r) => n + r.rollChanges, 0)
  const completed = withRolls.reduce((n, r) => n + r.completed, 0)

  const sync = async () => {
    setSyncing(true)
    try {
      const { rows: read } = await api.post<{ rows: number }>('/api/roll-check/sync')
      notify('success', 'Sheet read', `${read.toLocaleString('en-IN')} rows`)
    } catch (err) {
      notify('error', 'Could not read the sheet', errorText(err))
    } finally {
      setSyncing(false)
      reload()
    }
  }

  return (
    <div className="space-y-4">
      <PageHeader
        icon={<Repeat className="w-4.5 h-4.5" />}
        title="Roll Check"
        description="Roll changes in the production sheet against completed Printing checks"
        info={INFO}
        actions={
          isSuperAdmin && (
            <>
              {data?.connected && (
                <Button size={phone ? 'sm' : 'md'} variant="outline" icon={<RefreshCw className="w-3.5 h-3.5" />} loading={syncing} onClick={sync}>
                  {phone ? 'Read sheet' : 'Read sheet now'}
                </Button>
              )}
              <Button size={phone ? 'sm' : 'md'} variant="outline" icon={<Link2 className="w-3.5 h-3.5" />} aria-expanded={setup} onClick={() => setSetup((v) => !v)}>
                {phone ? 'Connection' : 'Sheet connection'}
              </Button>
            </>
          )
        }
      />

      {setup && isSuperAdmin && (
        <SheetConnection
          onDone={() => {
            setSetup(false)
            reload()
          }}
        />
      )}

      <div className="card phone-plain lg:px-3 lg:py-2.5 flex flex-wrap items-end gap-2.5">
        <div>
          <span className={filterLabel}>Date</span>
          <div className="flex items-center gap-1.5">
            <IconButton label="Previous day" onClick={() => setDay(addDaysKey(shownDay, -1))} disabled={searching} className="border border-line-strong bg-surface">
              <ChevronLeft className="w-4 h-4" />
            </IconButton>
            <DateInput value={shownDay} max={dateKey()} disabled={searching} onChange={(e) => e.target.value && setDay(e.target.value)} className="sm:w-[150px]" />
            <IconButton label="Next day" onClick={() => setDay(addDaysKey(shownDay, 1))} disabled={searching || shownDay >= dateKey()} className="border border-line-strong bg-surface">
              <ChevronRight className="w-4 h-4" />
            </IconButton>
          </div>
        </div>
        <label className="max-lg:flex-1 max-lg:min-w-[120px]">
          <span className={filterLabel}>PO (any date)</span>
          <TextInput value={po} onChange={(e) => setPo(e.target.value)} placeholder="e.g. 92765" inputMode="numeric" maxLength={30} />
        </label>
        <p className="lg:ml-auto text-[13px] font-semibold text-ink-muted">
          {data?.upTo ? `Sheet data up to ${formatDateKey(data.upTo)}` : 'No sheet data yet'}
          {data?.lastSyncAt ? ` · read ${formatDateTime(data.lastSyncAt)}` : ''}
        </p>
      </div>

      {data?.lastError && (
        <div className="card px-4 py-3 text-[14px] font-semibold text-missed" role="alert">
          The last reading of the sheet failed, so older data is shown. {data.lastError}
        </div>
      )}

      <Chips
        label="Filter by result"
        value={state}
        onChange={setState}
        options={FILTERS.map((f) => ({ value: f.id, label: f.label, count: f.id === 'ALL' ? all.length : count(f.id) }))}
      />

      <Card className="overflow-hidden">
        <CardHeader
          icon={<Repeat className="w-4 h-4" />}
          title={searching ? `PO ${po.trim()}` : formatDateKey(shownDay)}
          subtitle={data ? `${completed} of ${rolls} roll changes checked (${percent(completed, rolls)}) · ${count('OK')} matched, ${count('SHORT')} short` : undefined}
        />
        <div className="hidden lg:flex flex-wrap gap-1.5 px-4 py-2.5 border-b border-line">
          {FILTERS.map((f) => (
            <Button key={f.id} size="sm" variant={state === f.id ? 'primary' : 'outline'} aria-pressed={state === f.id} onClick={() => setState(f.id)}>
              {f.label} {f.id === 'ALL' ? all.length : count(f.id)}
            </Button>
          ))}
        </div>
        <DataState
          flush
          loading={loading && !data}
          error={error}
          onRetry={reload}
          empty={!!data && rows.length === 0}
          emptyText={data && !data.upTo ? 'Connect the Google Sheet to see its POs here.' : 'No POs here.'}
        >
          {/* Phones: a card per PO, the three figures side by side. */}
          <ul className="md:hidden divide-y-2 divide-line">
            {rows.map((r) => (
              <li key={r.po} className="px-3.5 py-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-[16px] font-extrabold text-ink">PO {r.po}</div>
                    <div className="text-[13.5px] text-ink-muted break-words">{[r.itemCode, r.machines.join(', ')].filter(Boolean).join(' · ')}</div>
                    <div className="text-[13.5px] text-ink-muted break-words">
                      {[formatDateKey(r.firstDate) + (r.lastDate !== r.firstDate ? ` to ${formatDateKey(r.lastDate)}` : ''), r.operators.join(', ')].filter(Boolean).join(' · ')}
                    </div>
                  </div>
                  <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-[13px] font-bold ${STATE[r.state].cls}`}>{STATE[r.state].text}</span>
                </div>
                <dl className="mt-2.5 grid grid-cols-3 gap-3">
                  <PhoneFigure label="Roll changes" value={r.rollChanges} />
                  <PhoneFigure label="Print checks" value={r.completed} note={r.exceptions ? `+ ${r.exceptions} exc.` : undefined} />
                  <PhoneFigure label="Short by" value={Math.max(0, r.rollChanges - r.completed)} />
                </dl>
              </li>
            ))}
          </ul>
          <div className="hidden md:block overflow-x-auto">
            <table className="w-full min-w-[720px] text-[14px]">
              <thead>
                <tr className="text-[12px] font-extrabold uppercase tracking-[0.04em] text-ink-muted border-b-2 border-line">
                  <th className="px-4 py-2 text-left">PO</th>
                  <th className="px-3 py-2 text-left">Machine</th>
                  <th className="px-3 py-2 text-left">Ran on</th>
                  <th className="px-3 py-2 text-right">Roll change</th>
                  <th className="px-3 py-2 text-right">Print check done</th>
                  <th className="px-3 py-2 text-right">Ratio</th>
                  <th className="px-4 py-2 text-left">Result</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.po} className="border-b border-line last:border-b-0">
                    <td className="px-4 py-2">
                      <div className="font-semibold text-ink">{r.po}</div>
                      <div className="text-[12.5px] text-ink-muted">{r.itemCode}</div>
                    </td>
                    <td className="px-3 py-2">
                      <div>{r.machines.join(', ')}</div>
                      <div className="text-[12.5px] text-ink-muted">{r.operators.join(', ')}</div>
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      {formatDateKey(r.firstDate)}
                      {r.lastDate !== r.firstDate && <div className="text-[12.5px] text-ink-muted">to {formatDateKey(r.lastDate)}</div>}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums font-bold text-ink">{r.rollChanges}</td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      <span className="font-bold text-ink">{r.completed}</span>
                      {r.exceptions > 0 && <div className="text-[12.5px] text-ink-muted">+ {r.exceptions} exception{r.exceptions === 1 ? '' : 's'}</div>}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums font-bold text-ink">{percent(r.completed, r.rollChanges)}</td>
                    <td className="px-4 py-2">
                      <span className={`inline-block rounded-full px-2.5 py-0.5 text-[12.5px] font-bold ${STATE[r.state].cls}`}>{STATE[r.state].text}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </DataState>
      </Card>
    </div>
  )
}
