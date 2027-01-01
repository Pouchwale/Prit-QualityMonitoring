import React, { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Check, CheckCircle2, ListTodo, RefreshCw, X } from 'lucide-react'
import type { LeaveRequest, MachineBreakdown, ShiftChangeRequest } from '../../types'
import { DecisionModal, dateRange, isTimeRequest, type AnyRequest, type RequestKind } from './leave/shared'
import { DecisionModal as BreakdownDecisionModal } from './BreakdownsPage'
import { useAuth } from '../../lib/auth'
import { usePhone } from '../../lib/usePhone'
import { useApi } from '../../lib/useApi'
import { formatDateTime } from '../../lib/format'
import { NAV_PATH } from '../../lib/routes'
import { useCanOpen } from '../../components/layout/Sidebar'
import { PageHeader } from '../../components/common/PageHeader'
import { Button } from '../../components/common/Button'
import { Card, EmptyState } from '../../components/ui/Card'
import { IconButton } from '../../components/ui/Toolbar'

/** What a decision is about, for the dialog that asks for the reason. */
type Subject = { breakdown: MachineBreakdown } | { kind: RequestKind; request: AnyRequest }

interface Item {
  key: string
  subject: Subject
  /** Phone cards: who or which machine, the details and the worker's own reason. */
  title: string
  details: string
  reason: string
  tag: string
  tagClass: string
  text: string
  sub: string
  action: string
  to: string
  at: string
}

/**
 * Everything waiting on the admin in one list: machine breakdowns and leave / shift change
 * requests to decide, and today's exceptions to review. Each row opens the page that decides it; on
 * phones each is a card with Reject and Approve on it.
 */
export const TodoPage: React.FC<{ onCountsChange: () => void }> = ({ onCountsChange }) => {
  const canOpen = useCanOpen()
  const navigate = useNavigate()
  const phone = usePhone()
  const { can } = useAuth()
  const [deciding, setDeciding] = useState<{ subject: Subject; approve: boolean } | null>(null)
  const breakdowns = useApi<MachineBreakdown[]>(canOpen('breakdowns') ? '/api/breakdowns' : null, { status: 'PENDING' })
  const leave = useApi<LeaveRequest[]>(canOpen('leave-approval') ? '/api/leave/requests' : null, { status: 'PENDING' })
  const shifts = useApi<ShiftChangeRequest[]>(canOpen('leave-approval') ? '/api/leave/shift-changes' : null, { status: 'PENDING' })

  const reload = () => [breakdowns, leave, shifts].forEach((a) => a.reload())
  const loading = [breakdowns, leave, shifts].some((a) => a.loading)

  const items: Item[] = [
    ...(breakdowns.data ?? []).map((b) => ({
      key: `b${b.id}`,
      subject: { breakdown: b },
      title: b.machineName,
      details: `${b.workerName} · since ${formatDateTime(b.startedAt)}`,
      reason: b.reason,
      tag: b.kind === 'MAINTENANCE' ? 'Maintenance' : 'Breakdown',
      tagClass: 'bg-pw-orange text-white',
      text: `${b.machineName} · ${b.reason}`,
      sub: `${b.workerName} · ${formatDateTime(b.startedAt)}`,
      action: 'Review',
      to: NAV_PATH.breakdowns,
      at: b.createdAt
    })),
    ...(leave.data ?? []).map((r) => ({
      key: `l${r.id}`,
      subject: { kind: 'leave' as const, request: r },
      title: r.workerName,
      details: [r.leaveTypeName, isTimeRequest(r) ? r.dayPartLabel : null, dateRange(r.startDate, r.endDate)].filter(Boolean).join(' · '),
      reason: r.reason,
      tag: 'Leave',
      tagClass: 'bg-pw-blue text-white',
      text: `${r.workerName} · ${r.leaveTypeName}${isTimeRequest(r) ? ` · ${r.dayPartLabel}` : ''}`,
      sub: dateRange(r.startDate, r.endDate),
      action: 'Decide',
      to: NAV_PATH['leave-approval'],
      at: r.createdAt
    })),
    ...(shifts.data ?? []).map((r) => ({
      key: `s${r.id}`,
      subject: { kind: 'shift' as const, request: r },
      title: r.workerName,
      details: `To ${r.requestedShiftName} · ${dateRange(r.startDate, r.endDate)}`,
      reason: r.reason,
      tag: 'Shift change',
      tagClass: 'bg-pw-blue text-white',
      text: `${r.workerName} · to ${r.requestedShiftName}`,
      sub: dateRange(r.startDate, r.endDate),
      action: 'Decide',
      to: NAV_PATH['leave-approval'],
      at: r.createdAt
    }))
  ].sort((a, b) => a.at.localeCompare(b.at))

  const total = items.length
  const decided = () => {
    setDeciding(null)
    reload()
    onCountsChange()
  }

  return (
    <div className="space-y-5">
      <PageHeader
        icon={<ListTodo className="w-4.5 h-4.5" />}
        title="To do"
        description={total ? `${total} waiting on you` : 'Nothing waiting on you'}
        info="Machine maintenance and leave or shift change requests to decide. Each row opens the page where you decide it."
        actions={
          <IconButton label="Refresh" size="md" onClick={reload} className="border border-line-strong bg-surface">
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </IconButton>
        }
      />

      <Card className={`overflow-hidden ${total ? 'phone-plain' : ''}`}>
        {total === 0 ? (
          <EmptyState icon={<CheckCircle2 className="w-5 h-5" />} title={loading ? 'Loading…' : 'All done.'} hint={loading ? undefined : 'New maintenance and leave requests appear here.'} />
        ) : phone ? (
          <ul className="space-y-3">
            {items.map((i) => (
              <PhoneCard
                key={i.key}
                item={i}
                canDecide={'breakdown' in i.subject ? can('breakdowns', 'approve') : can('leave', 'approve')}
                onOpen={() => navigate(i.to)}
                onDecide={(approve) => setDeciding({ subject: i.subject, approve })}
              />
            ))}
          </ul>
        ) : (
          <ul className="divide-y-2 divide-line-strong">
            {items.map((i) => (
              <Row key={i.key} tag={i.tag} tagClass={i.tagClass} text={i.text} sub={i.sub} action={i.action} onOpen={() => navigate(i.to)} />
            ))}
          </ul>
        )}
      </Card>

      {deciding &&
        ('breakdown' in deciding.subject ? (
          <BreakdownDecisionModal breakdown={deciding.subject.breakdown} approve={deciding.approve} onClose={() => setDeciding(null)} onDone={decided} />
        ) : (
          <DecisionModal kind={deciding.subject.kind} request={deciding.subject.request} approve={deciding.approve} onClose={() => setDeciding(null)} onDone={decided} />
        ))}
    </div>
  )
}

const PHONE_TAG: Record<string, string> = { Breakdown: 'bg-pw-orange-tint', Maintenance: 'bg-pw-orange-tint', 'Shift change': 'bg-pw-yellow-tint', Leave: 'bg-pw-blue-tint' }

/** One thing to decide on a phone: tapping the text opens its page, the buttons decide it here. */
const PhoneCard: React.FC<{ item: Item; canDecide: boolean; onOpen: () => void; onDecide: (approve: boolean) => void }> = ({ item: i, canDecide, onOpen, onDecide }) => {
  const machineChange = 'kind' in i.subject && 'kind' in i.subject.request && i.subject.request.kind === 'MACHINE_CHANGE'
  const button = 'h-12 rounded-full border-2 border-line-strong inline-flex items-center justify-center gap-2 text-[15.5px] font-extrabold'
  return (
    <li className="card p-3.5">
      <button type="button" onClick={onOpen} className="block w-full text-left">
        <span className={`inline-block px-2.5 py-0.5 rounded-full border-2 border-line-strong text-[13px] font-extrabold text-ink ${machineChange ? 'bg-pw-yellow-tint' : PHONE_TAG[i.tag]}`}>{machineChange ? 'Machine change' : i.tag}</span>
        <span className="block mt-2 text-[17px] font-extrabold text-ink break-words">{i.title}</span>
        <span className="block text-[14px] font-semibold text-ink-muted break-words">{i.details}</span>
        {i.reason && <span className="mt-0.5 text-[14.5px] text-ink break-words line-clamp-3">{i.reason}</span>}
      </button>
      {canDecide ? (
        <div className="grid grid-cols-2 gap-2.5 mt-3">
          <button type="button" onClick={() => onDecide(false)} className={`${button} bg-surface text-ink active:bg-subtle`}>
            <X className="w-5 h-5" aria-hidden />
            Reject
          </button>
          <button type="button" onClick={() => onDecide(true)} className={`${button} bg-accent-fill text-white active:bg-accent-fill-hover`}>
            <Check className="w-5 h-5" aria-hidden />
            Approve
          </button>
        </div>
      ) : (
        <button type="button" onClick={onOpen} className={`${button} w-full mt-3 bg-surface text-ink active:bg-subtle`}>
          Open
        </button>
      )}
    </li>
  )
}

const Row: React.FC<{ tag: string; tagClass: string; text: string; sub: string; action: string; onOpen: () => void }> = ({ tag, tagClass, text, sub, action, onOpen }) => (
  <li className="flex items-center gap-3 sm:gap-4 p-3 sm:p-4 cursor-pointer hover:bg-subtle/60" onClick={onOpen}>
    <span className={`shrink-0 w-[118px] text-center px-2.5 py-1 rounded-full border-2 border-pw-ink text-[12px] font-extrabold uppercase tracking-[0.04em] ${tagClass}`}>{tag}</span>
    <div className="min-w-0 flex-1">
      <div className="text-[15.5px] font-bold text-ink truncate">{text}</div>
      {sub && <div className="text-[13px] text-ink-muted truncate">{sub}</div>}
    </div>
    <Button
      variant="outline"
      onClick={(ev) => {
        ev.stopPropagation()
        onOpen()
      }}
    >
      {action}
    </Button>
  </li>
)
