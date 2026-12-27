import React from 'react'
import { useNavigate } from 'react-router-dom'
import { CheckCircle2, ListTodo, RefreshCw } from 'lucide-react'
import type { LeaveRequest, MachineBreakdown, ShiftChangeRequest } from '../../types'
import { dateRange, isTimeRequest } from './leave/shared'
import { useApi } from '../../lib/useApi'
import { formatDateTime } from '../../lib/format'
import { NAV_PATH } from '../../lib/routes'
import { useCanOpen } from '../../components/layout/Sidebar'
import { PageHeader } from '../../components/common/PageHeader'
import { Button } from '../../components/common/Button'
import { Card, EmptyState } from '../../components/ui/Card'
import { IconButton } from '../../components/ui/Toolbar'

interface Item {
  key: string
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
 * requests to decide, and today's exceptions to review. Each row opens the page that decides it.
 */
export const TodoPage: React.FC = () => {
  const canOpen = useCanOpen()
  const navigate = useNavigate()
  const breakdowns = useApi<MachineBreakdown[]>(canOpen('breakdowns') ? '/api/breakdowns' : null, { status: 'PENDING' })
  const leave = useApi<LeaveRequest[]>(canOpen('leave-approval') ? '/api/leave/requests' : null, { status: 'PENDING' })
  const shifts = useApi<ShiftChangeRequest[]>(canOpen('leave-approval') ? '/api/leave/shift-changes' : null, { status: 'PENDING' })

  const reload = () => [breakdowns, leave, shifts].forEach((a) => a.reload())
  const loading = [breakdowns, leave, shifts].some((a) => a.loading)

  const items: Item[] = [
    ...(breakdowns.data ?? []).map((b) => ({
      key: `b${b.id}`,
      tag: 'Breakdown',
      tagClass: 'bg-pw-orange text-white',
      text: `${b.machineName} · ${b.reason}`,
      sub: `${b.workerName} · ${formatDateTime(b.startedAt)}`,
      action: 'Review',
      to: NAV_PATH.breakdowns,
      at: b.createdAt
    })),
    ...(leave.data ?? []).map((r) => ({
      key: `l${r.id}`,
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

  return (
    <div className="space-y-5">
      <PageHeader
        icon={<ListTodo className="w-4.5 h-4.5" />}
        title="To do"
        description={total ? `${total} waiting on you` : 'Nothing waiting on you'}
        info="Breakdowns and leave or shift change requests to decide. Each row opens the page where you decide it."
        actions={
          <IconButton label="Refresh" size="md" onClick={reload} className="border border-line-strong bg-surface">
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </IconButton>
        }
      />

      <Card className="overflow-hidden">
        {total === 0 ? (
          <EmptyState icon={<CheckCircle2 className="w-5 h-5" />} title={loading ? 'Loading…' : 'All done.'} hint={loading ? undefined : 'New breakdowns and leave requests appear here.'} />
        ) : (
          <ul className="divide-y-2 divide-line-strong">
            {items.map((i) => (
              <Row key={i.key} tag={i.tag} tagClass={i.tagClass} text={i.text} sub={i.sub} action={i.action} onOpen={() => navigate(i.to)} />
            ))}
          </ul>
        )}
      </Card>
    </div>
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
