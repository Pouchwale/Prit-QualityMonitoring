import React, { useCallback, useMemo, useState } from 'react'
import { Clock3, FileDown, HardHat, Info, KeyRound, Pencil, Plus, ShieldCheck, Smartphone, Trash2, UserCheck, UserCog, Users, UserX } from 'lucide-react'
import type { Department, Role, Shift, User, WorkerQualityRole } from '../../types'
import { api, errorText } from '../../lib/api'
import { useApi } from '../../lib/useApi'
import { ROLE_LABEL, useAuth, useCanActivate, ACTIVATION_HINT } from '../../lib/auth'
import { formatClockRange, formatDateTime } from '../../lib/format'
import { Button } from '../../components/common/Button'
import { ConfirmModal } from '../../components/common/ConfirmModal'
import { DataState } from '../../components/common/DataState'
import { Field, FormError, Select, TextInput, Toggle } from '../../components/common/Form'
import { Modal } from '../../components/common/Modal'
import { PageHeader } from '../../components/common/PageHeader'
import { StatusBadge } from '../../components/common/StatusBadge'
import { useToast } from '../../components/common/Toast'
import { RevealPasswordModal } from './RevealPasswordModal'
import { ExportPasswordsModal } from './ExportPasswordsModal'
import { DeleteRecordsModal } from '../../components/common/DeleteRecordsModal'
import { BulkDeleteBar, RowCheckbox, useSelection } from '../../components/common/BulkSelection'
import { useDeletePermissions } from '../../lib/deletePermissions'
import { RoleChangeModal } from './RoleChangeModal'
import { Gp3EmployeePicker, type Gp3Employee } from './Gp3EmployeePicker'
import { Pill, RoleBadge, UserAvatar } from '../../components/ui/Chips'
import { Card, EmptyState } from '../../components/ui/Card'
import { StatCard } from '../../components/ui/StatCard'
import { IconButton, ResultCount, SearchInput, Segmented, Toolbar, ToolbarSpacer } from '../../components/ui/Toolbar'
import { Pagination, usePagination } from '../../components/ui/Pagination'
import { ShiftSignInStatusCard } from './ShiftSignIn'

type RoleTab = 'ALL' | Role

const TABS: { value: RoleTab; label: string }[] = [
  { value: 'ALL', label: 'All' },
  { value: 'WORKER', label: 'Workers' },
  { value: 'MANAGER', label: 'Managers' },
  { value: 'HOD', label: 'HODs' },
  { value: 'ADMIN', label: 'Admins' },
  { value: 'SUPER_ADMIN', label: 'Super Admins' }
]

const QUALITY_ROLE_LABEL: Record<WorkerQualityRole, string> = {
  IPQC: 'IPQC',
  QC: 'QC',
  BOTH: 'IPQC + QC'
}

/**
 * Whose accounts the signed-in user may edit or disable (with Employee Management edit / delete).
 * The backend enforces the same rule: Super Admin → any; Admin → Managers and Workers; Manager → Workers.
 */
function manageableRoles(role: Role | undefined): Role[] {
  if (role === 'SUPER_ADMIN') return ['WORKER', 'MANAGER', 'HOD', 'ADMIN', 'SUPER_ADMIN']
  if (role === 'ADMIN') return ['WORKER', 'MANAGER']
  return ['WORKER']
}

const ROLE_HINT: Record<Role, string> = {
  WORKER: 'Uses the worker app on Android, iPhone or PC',
  MANAGER: 'Admin panel with the Manager role’s permissions (Roles & Permissions)',
  HOD: 'Web admin panel, read-only by default. More can be granted in Roles & Permissions',
  ADMIN: 'Admin panel with the Admin role’s permissions (Roles & Permissions)',
  SUPER_ADMIN: 'Everything, including roles, permissions and passwords'
}

/** IPQC / QC / both: a neutral outline chip, the text carries the meaning. */
const QualityRoleBadge: React.FC<{ role: WorkerQualityRole }> = ({ role }) => (
  <Pill className="bg-surface text-ink ring-line-strong font-semibold tracking-wide" title="Quality role">
    {QUALITY_ROLE_LABEL[role]}
  </Pill>
)

/** Open tasks removed when an account's access is turned off; nothing when there were none. */
const tasksRemovedText = (n = 0) => (n ? `${n} open task${n === 1 ? '' : 's'} removed.` : '')

/** Mobile app sign-in: allowed or blocked, with an icon so it does not rely on colour. */
const AppAccessBadge: React.FC<{ allowed: boolean }> = ({ allowed }) => (
  <Pill className={allowed ? 'bg-surface text-ink-secondary ring-line-strong' : 'bg-subtle text-ink-muted ring-line'} title={allowed ? 'Can sign in to the mobile app' : 'Mobile app blocked'}>
    <Smartphone className="w-3 h-3" aria-hidden />
    <span className="sr-only">Mobile app: </span>
    {allowed ? 'App' : 'No app'}
  </Pill>
)

interface FormState {
  employeeId: string
  name: string
  role: Role
  workerQualityRole: WorkerQualityRole
  designation: string
  departmentId: string
  shiftId: string
  password: string
  isActive: boolean
  appAccess: boolean
  /** Filled when the account is picked from the GP3 employee list (new accounts only). */
  phone: string
  email: string
  gp3Username: string
  /** Managers: the only workers they see; null: their whole department. */
  visibleWorkerIds: string[] | null
}

const emptyForm: FormState = {
  employeeId: '',
  name: '',
  role: 'WORKER',
  workerQualityRole: 'IPQC',
  designation: '',
  departmentId: '',
  shiftId: '',
  password: '',
  isActive: true,
  appAccess: true,
  phone: '',
  email: '',
  gp3Username: '',
  visibleWorkerIds: null,
}

/**
 * A worker's department as one choice that sets both the department and the quality role. Each
 * points at an existing department (matched by name or code), so no department is added or renamed.
 */
const WORK_AREAS: { key: string; label: string; role: WorkerQualityRole; department: string }[] = [
  // One IPQC department for printing on every product (it covers Pouch, Label and Sleeve).
  { key: 'IPQC_PRINT', label: 'IPQC (Print)', role: 'IPQC', department: 'ipqc-print' },
  { key: 'QC_POUCH', label: 'QC (Pouch)', role: 'QC', department: 'pouch' },
  { key: 'QC_LABEL', label: 'QC (Label)', role: 'QC', department: 'label' },
  { key: 'QC_SLEEVE', label: 'QC (Sleeve)', role: 'QC', department: 'sleeve' },
  { key: 'QC_LAMINATION', label: 'QC (Lamination)', role: 'QC', department: 'lamination' }
]
const QUALITY_ROLE_TEXT: Record<WorkerQualityRole, string> = { IPQC: 'IPQC', QC: 'QC', BOTH: 'IPQC + QC' }

/**
 * The department as the list shows it: for workers and managers the choice it stands for (e.g.
 * "IPQC (Printing)" for an IPQC account in Pouch), otherwise the department's own name.
 */
function departmentLabel(u: User, departments: Department[]): string | null {
  if (!u.departmentName) return null
  if (u.role === 'WORKER' || u.role === 'MANAGER') {
    const dept = departments.find((d) => d.id === u.departmentId)
    const key = dept ? [dept.name.trim().toLowerCase(), dept.code.trim().toLowerCase()] : []
    const area = WORK_AREAS.find((a) => a.role === (u.workerQualityRole ?? 'IPQC') && key.includes(a.department))
    if (area) return area.label
  }
  return u.departmentName
}

export const WorkersPage: React.FC = () => {
  const canActivate = useCanActivate()
  const { user: me, can } = useAuth()
  // Employee Management in Roles & Permissions: add, edit and disable accounts.
  const canCreate = can('workers', 'create')
  const canEditAccounts = can('workers', 'edit')
  // Disabling an account is deactivating it: the Super Admin only (lib/activation.ts on the server).
  const canDisable = canActivate
  const allowedRoles = manageableRoles(me?.role)
  const canEditUser = (u: User) => canEditAccounts && allowedRoles.includes(u.role)
  // Promoting and demoting: the Super Admin only, never their own role (the server checks the same).
  const isSuperAdmin = me?.role === 'SUPER_ADMIN'
  const [changingRole, setChangingRole] = useState<User | null>(null)
  const notify = useToast()
  const usersApi = useApi<User[]>('/api/users')
  const departmentsApi = useApi<Department[]>('/api/departments')
  const shiftsApi = useApi<Shift[]>('/api/shifts')

  const [tab, setTab] = useState<RoleTab>('ALL')
  const [search, setSearch] = useState('')
  const [editing, setEditing] = useState<User | 'new' | null>(null)
  const [form, setForm] = useState<FormState>(emptyForm)
  const [formError, setFormError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [disabling, setDisabling] = useState<User | null>(null)
  const [revealing, setRevealing] = useState<User | null>(null)
  const [exportingPasswords, setExportingPasswords] = useState(false)
  // Only the Super Admin can view passwords.
  const canViewPasswords = me?.role === 'SUPER_ADMIN'
  // Permanent delete of an account and its history: the Super Admin only (Delete Users is never
  // granted to anyone else, and the server checks it again on every request).
  const canDeleteUsers = useDeletePermissions().DELETE_USERS
  const myId = me?.id
  const canDeleteUser = useCallback((u: User) => canDeleteUsers && u.id !== myId, [canDeleteUsers, myId])
  const [deleting, setDeleting] = useState<{ ids: string[]; bulk: boolean; user?: User } | null>(null)

  const users = useMemo(() => usersApi.data ?? [], [usersApi.data])
  const departments = departmentsApi.data ?? []
  const shifts = shiftsApi.data ?? []

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setForm((f) => ({ ...f, [key]: value }))

  const counts = useMemo(() => {
    const c: Record<RoleTab, number> = { ALL: users.length, WORKER: 0, MANAGER: 0, HOD: 0, ADMIN: 0, SUPER_ADMIN: 0 }
    for (const u of users) c[u.role]++
    return c
  }, [users])

  // The KPI strip, worked out from the list already loaded.
  const kpi = useMemo(() => {
    const k = { active: 0, noApp: 0, ipqc: 0, qc: 0, both: 0 }
    for (const u of users) {
      if (u.isActive) k.active++
      if (!u.appAccess) k.noApp++
      if (u.role === 'WORKER') {
        const q = u.workerQualityRole ?? 'IPQC'
        if (q === 'IPQC') k.ipqc++
        else if (q === 'QC') k.qc++
        else k.both++
      }
    }
    return k
  }, [users])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return users.filter((u) => {
      if (tab !== 'ALL' && u.role !== tab) return false
      if (!q) return true
      return [u.name, u.employeeId, u.designation, u.departmentName, departmentLabel(u, departments), u.shiftName, u.phone, u.email].some((v) => v?.toLowerCase().includes(q))
    })
  }, [users, tab, search, departments])

  const paging = usePagination(filtered, 25, `${tab}|${search}`)
  // Only the rows on this page can be selected, so nothing out of sight is ever deleted.
  const selection = useSelection(useMemo(() => paging.visible.filter(canDeleteUser).map((u) => u.id), [paging.visible, canDeleteUser]))

  const isSelf = editing !== null && editing !== 'new' && editing.id === me?.id
  // Only the Super Admin manages passwords: other users' here, their own in My Account.
  const canResetPassword = me?.role === 'SUPER_ADMIN' && !isSelf

  // Add User → Pick from GP3: the employee picked; it fills the form (the role is still chosen here).
  const [gp3Picked, setGp3Picked] = useState<Gp3Employee | null>(null)
  const pickGp3 = (e: Gp3Employee | null) => {
    setGp3Picked(e)
    setForm((f) =>
      e
        ? { ...f, employeeId: e.employeeCode, name: e.fullName, designation: e.designation ?? f.designation, phone: e.phone ?? '', email: e.email ?? '', gp3Username: e.username ?? '' }
        : { ...f, phone: '', email: '', gp3Username: '' }
    )
  }

  const openNew = () => {
    // Only the Super Admin creates staff accounts; everyone else adds Workers.
    setForm({ ...emptyForm, role: isSuperAdmin && tab !== 'ALL' ? tab : 'WORKER', workerQualityRole: 'IPQC' })
    setGp3Picked(null)
    setFormError(null)
    setEditing('new')
  }

  const openEdit = (u: User) => {
    setForm({
      employeeId: u.employeeId,
      name: u.name,
      role: u.role,
      workerQualityRole: u.workerQualityRole ?? 'IPQC',
      designation: u.designation ?? '',
      departmentId: u.departmentId ?? '',
      shiftId: u.shiftId ?? '',
      password: '',
      isActive: u.isActive,
      appAccess: u.appAccess,
      phone: '',
      email: '',
      gp3Username: '',
      visibleWorkerIds: u.visibleWorkerIds ?? null,
    })
    setFormError(null)
    setEditing(u)
  }

  const close = () => setEditing(null)

  const submit = async (e: React.SyntheticEvent) => {
    e.preventDefault()
    const creating = editing === 'new'
    if (!form.employeeId.trim() || !form.name.trim()) return setFormError('Employee ID and name are required')
    if (creating && usesWorkArea && !currentArea) return setFormError('Choose the department (IPQC (Print), QC (Pouch), QC (Label), QC (Sleeve) or QC (Lamination))')
    // An account picked from GP3 may leave the password empty: it signs in with its GP3 Home password.
    if (creating && (form.password || !form.gp3Username) && form.password.length < 6) return setFormError('Password must be at least 6 characters')
    if (!creating && form.password && form.password.length < 6) return setFormError('New password must be at least 6 characters')

    if (form.role === 'MANAGER' && form.visibleWorkerIds && !form.visibleWorkerIds.length) return setFormError('Choose at least one worker this manager can see')

    setSaving(true)
    setFormError(null)
    try {
      const body = {
        employeeId: form.employeeId.trim(),
        name: form.name.trim(),
        role: form.role,
        workerQualityRole: form.workerQualityRole,
        designation: form.designation.trim() || null,
        departmentId: form.departmentId || null,
        shiftId: form.shiftId || null,
        ...(form.role === 'MANAGER' ? { visibleWorkerIds: form.visibleWorkerIds } : {}),
        // Phone and email are not sent: the server keeps whatever an account already has.
        isActive: form.isActive,
        // Only meaningful for workers; keep the stored value for others (turning it off would sign them out).
        appAccess: form.appAccess,
        ...(form.password ? { password: form.password } : {}),
        // Picked from GP3: their contact details and GP3 Home username (new accounts only).
        ...(creating && form.gp3Username ? { gp3Username: form.gp3Username, phone: form.phone || null, email: form.email || null } : {})
      }
      if (creating) {
        await api.post('/api/users', body)
        notify('success', 'User created', `${body.name} can sign in with employee ID ${body.employeeId}.`)
      } else if (editing) {
        const saved = await api.put<
          User & {
            scheduleSync?: { schedules: number; removedUpcomingChecks: number }
            removedTasks?: number
            departmentSchedules?: { noTemplate: boolean; copiedFrom: string | null; copied: number; skipped: number; switchedOff: number } | null
          }
        >(`/api/users/${editing.id}`, body)
        // A new department: the worker gets that department's Check Schedules, copied from a worker there.
        const ds = saved.departmentSchedules
        const deptName = departments.find((d) => d.id === body.departmentId)?.name ?? 'the new department'
        const deptText = !ds
          ? null
          : ds.noTemplate
            ? `No worker in ${deptName} has check schedules to copy, so their schedules did not change. Set them up in Check Types (Edit, step 3).`
            : !ds.copied
              ? `${ds.copiedFrom}'s check schedules in ${deptName} are not for their IPQC / QC role, so their schedules did not change. Set them up in Check Types (Edit, step 3).`
              : [
                `${ds.copied} check schedule${ds.copied === 1 ? '' : 's'} of ${deptName} copied from ${ds.copiedFrom}.`,
                ds.switchedOff ? `${ds.switchedOff} old schedule${ds.switchedOff === 1 ? '' : 's'} switched off (kept).` : null,
                ds.skipped ? `${ds.skipped} left out: not their IPQC / QC role.` : null
              ]
                .filter(Boolean)
                .join(' ')
        // A new shift moves the worker's Check Schedules with it (saved together on the server).
        const moved = saved.scheduleSync?.schedules ?? 0
        const shiftName = shifts.find((s) => s.id === body.shiftId)?.name
        // Tasks follow the account's access: active, and allowed in the mobile app.
        const hadAccess = editing.isActive && editing.appAccess
        const nowAccess = body.isActive && body.appAccess
        notify(
          'success',
          'User updated',
          [
            body.name,
            form.password ? 'Password changed; they have been signed out.' : null,
            hadAccess && !nowAccess ? `${tasksRemovedText(saved.removedTasks)} No tasks until access is back on.` : null,
            !hadAccess && nowAccess && editing.role === 'WORKER' ? 'Their tasks start again from now, during their shift.' : null,
            moved ? `${moved} check schedule${moved === 1 ? '' : 's'} moved to ${shiftName ?? 'the new shift'}.` : null,
            deptText
          ]
            .filter(Boolean)
            .join(' ')
        )
      }
      setEditing(null)
      usersApi.reload()
    } catch (err) {
      setFormError(errorText(err))
    } finally {
      setSaving(false)
    }
  }

  const disable = async () => {
    if (!disabling) return
    try {
      const { removedTasks } = await api.del<{ removedTasks?: number }>(`/api/users/${disabling.id}`)
      notify('success', 'User disabled', `${disabling.name} can no longer sign in. ${tasksRemovedText(removedTasks)} Their check history is kept.`)
      usersApi.reload()
    } catch (err) {
      notify('error', 'Could not disable user', errorText(err))
    }
  }

  const departmentOptions = departments.filter((d) => d.isActive || d.id === form.departmentId)
  // Workers: the department choices, each with its department's id (none when it is missing).
  const departmentOf = (name: string) => departments.find((d) => d.name.trim().toLowerCase() === name || d.code.trim().toLowerCase() === name)
  const workAreas = WORK_AREAS.map((a) => ({ ...a, departmentId: departmentOf(a.department)?.id ?? null }))
  const currentArea = workAreas.find((a) => a.departmentId && a.departmentId === form.departmentId && a.role === form.workerQualityRole)
  const currentText = `Current: ${QUALITY_ROLE_TEXT[form.workerQualityRole]} · ${departments.find((d) => d.id === form.departmentId)?.name ?? 'No department'}`
  // Workers and Managers (e.g. the IPQC Manager) choose one of the four; Admins keep the plain list.
  const usesWorkArea = form.role === 'WORKER' || form.role === 'MANAGER'
  const chooseArea = (key: string) => {
    const area = workAreas.find((a) => a.key === key)
    if (area?.departmentId) setForm((f) => ({ ...f, workerQualityRole: area.role, departmentId: area.departmentId! }))
  }
  const shiftOptions = shifts.filter((s) => s.isActive || s.id === form.shiftId)
  const pickerError = departmentsApi.error || shiftsApi.error

  return (
    <div className="space-y-5">
      <PageHeader
        icon={<Users className="w-4.5 h-4.5" />}
        title="Workers & Users"
        description={usersApi.data ? `${users.length} ${users.length === 1 ? 'account' : 'accounts'} · ${kpi.active} active` : 'Shop-floor workers, managers and administrators'}
        info="Accounts for shop-floor workers, managers and administrators. Workers sign in to the mobile app with their employee ID; managers and admins use this web console."
        actions={
          <>
            {isSuperAdmin && (
              <Button size="sm" variant="outline" onClick={() => setExportingPasswords(true)} icon={<FileDown className="w-3.5 h-3.5" />}>
                Credentials PDF
              </Button>
            )}
            {canCreate && (
              <Button size="sm" variant="primary" onClick={openNew} icon={<Plus className="w-3.5 h-3.5" />}>
                Add User
              </Button>
            )}
          </>
        }
      />

      <DataState
        loading={usersApi.loading}
        error={usersApi.error}
        onRetry={usersApi.reload}
        // Once loaded, the table stays on screen while it reloads (e.g. after a save).
        empty={usersApi.data ? false : undefined}
      >
        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3">
          <StatCard
            label="Accounts"
            value={users.length}
            icon={<Users className="w-4 h-4" />}
            meta={`${counts.WORKER} ${counts.WORKER === 1 ? 'worker' : 'workers'} · ${users.length - counts.WORKER} staff`}
          />
          <StatCard
            label="Active"
            value={kpi.active}
            icon={<UserCheck className="w-4 h-4" />}
            tone="success"
            meta={users.length - kpi.active > 0 ? `${users.length - kpi.active} disabled` : 'None disabled'}
          />
          <StatCard label="Workers" value={counts.WORKER} icon={<HardHat className="w-4 h-4" />} tone="accent" meta={`${kpi.ipqc} IPQC · ${kpi.qc} QC · ${kpi.both} both`} />
          <StatCard
            label="Managers & admins"
            value={counts.MANAGER + counts.HOD + counts.ADMIN + counts.SUPER_ADMIN}
            icon={<ShieldCheck className="w-4 h-4" />}
            meta={`${counts.MANAGER} ${counts.MANAGER === 1 ? 'manager' : 'managers'} · ${counts.HOD} ${counts.HOD === 1 ? 'HOD' : 'HODs'} · ${counts.ADMIN + counts.SUPER_ADMIN} ${counts.ADMIN + counts.SUPER_ADMIN === 1 ? 'admin' : 'admins'}`}
          />
          <StatCard
            label="No app access"
            value={kpi.noApp}
            icon={<Smartphone className="w-4 h-4" />}
            tone={kpi.noApp > 0 ? 'exception' : 'neutral'}
            meta="Blocked from the mobile app"
          />
        </div>

        <Card className="overflow-hidden">
          <Toolbar>
            <SearchInput value={search} onChange={setSearch} label="Search workers and users" placeholder="Name, ID, department…" />
            <Segmented<RoleTab>
              label="Filter by role"
              value={tab}
              onChange={setTab}
              options={TABS.filter((t) => t.value === 'ALL' || counts[t.value] > 0 || allowedRoles.includes(t.value as Role)).map((t) => ({
                value: t.value,
                label: t.label,
                count: counts[t.value]
              }))}
            />
            <ToolbarSpacer />
            <ResultCount shown={filtered.length} total={users.length} noun={users.length === 1 ? 'user' : 'users'} />
          </Toolbar>

          {canDeleteUsers && selection.selected.length > 0 && (
            <div className="px-3 py-2.5 border-b border-line">
              <BulkDeleteBar
                count={selection.selected.length}
                noun={selection.selected.length === 1 ? 'user' : 'users'}
                onClear={selection.clear}
                onDelete={() => setDeleting({ ids: selection.selected, bulk: true })}
              />
            </div>
          )}

          {filtered.length === 0 ? (
            <EmptyState
              icon={<Users className="w-5 h-5" />}
              title={users.length === 0 ? 'No users yet' : 'No users match the filters'}
              hint={users.length === 0 ? undefined : 'Try another role or search term'}
              action={
                users.length > 0 ? (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setSearch('')
                      setTab('ALL')
                    }}
                  >
                    Clear filters
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="data-table stack-sm">
                <thead>
                  <tr>
                    {canDeleteUsers && (
                      <th className="w-8 !pr-0">
                        <RowCheckbox checked={selection.allChecked} indeterminate={selection.partial} onChange={selection.toggleAll} label="Select all users shown" />
                      </th>
                    )}
                    <th>User</th>
                    <th>Role</th>
                    <th className="hidden xl:table-cell">Department</th>
                    <th>Access</th>
                    <th className="hidden xl:table-cell">Last login</th>
                    {(canEditAccounts || canDisable || canViewPasswords || canDeleteUsers) && (
                      <th className="text-right">
                        <span className="sr-only">Actions</span>
                      </th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {paging.visible.map((u) => {
                    const self = u.id === me?.id
                    return (
                      <tr key={u.id}>
                        {canDeleteUsers && (
                          <td className="w-8 !pr-0" data-label="Select">
                            {canDeleteUser(u) && <RowCheckbox checked={selection.isSelected(u.id)} onChange={() => selection.toggle(u.id)} label={`Select ${u.name}`} />}
                          </td>
                        )}
                        <td>
                          <div className="flex flex-nowrap items-center gap-2.5 min-w-0">
                            <UserAvatar name={u.name} muted={!u.isActive} />
                            <div className="min-w-0 text-left">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className={`font-semibold truncate ${u.isActive ? 'text-ink' : 'text-ink-muted'}`}>{u.name}</span>
                                {self && <Pill className="bg-accent-soft text-accent-strong ring-accent-line">You</Pill>}
                              </div>
                              <div className="text-[13px] text-ink-muted truncate">
                                <span className="font-mono">{u.employeeId}</span>
                                {u.designation ? ` · ${u.designation}` : ''}
                              </div>
                              {/* Tablets and small laptops: the Department column is folded in here. */}
                              {(u.departmentName || u.shiftName) && (
                                <div className="hidden md:block xl:hidden text-[13px] text-ink-muted truncate">
                                  {[departmentLabel(u, departments), u.shiftName].filter(Boolean).join(' · ')}
                                </div>
                              )}
                            </div>
                          </div>
                        </td>
                        <td className="whitespace-nowrap">
                          {/* Stacked on tablets so the row actions stay in view. */}
                          <div className="inline-flex flex-col items-end md:items-start lg:flex-row lg:items-center gap-1 lg:gap-1.5">
                            <RoleBadge role={u.role} />
                            {u.role === 'WORKER' && <QualityRoleBadge role={u.workerQualityRole ?? 'IPQC'} />}
                          </div>
                        </td>
                        <td className="hidden xl:table-cell whitespace-nowrap" data-empty={!u.departmentName && !u.shiftName ? '' : undefined}>
                          <div className={u.departmentName ? 'text-ink' : 'text-ink-faint'}>{departmentLabel(u, departments) ?? '—'}</div>
                          {u.shiftName && (
                            <div className="flex items-center gap-1 text-[13px] text-ink-muted">
                              <Clock3 className="w-3 h-3 shrink-0" aria-hidden />
                              {u.shiftName}
                            </div>
                          )}
                        </td>
                        <td className="whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <StatusBadge status={u.isActive ? 'ACTIVE' : 'DISABLED'} size="sm" />
                            <AppAccessBadge allowed={u.appAccess && u.role !== 'HOD'} />
                          </div>
                          {/* Tablets and small laptops: the Last login column is folded in here. */}
                          <div className="hidden md:block xl:hidden mt-0.5 text-[13px] text-ink-muted tabular-nums">
                            Last login {u.lastLoginAt ? formatDateTime(u.lastLoginAt) : 'never'}
                          </div>
                        </td>
                        <td className="hidden xl:table-cell whitespace-nowrap text-ink-secondary tabular-nums">
                          {u.lastLoginAt ? formatDateTime(u.lastLoginAt) : <span className="text-ink-faint">Never</span>}
                        </td>
                        {(canEditAccounts || canDisable || canViewPasswords || canDeleteUsers) && (
                          <td className="text-right whitespace-nowrap" data-label="">
                            <div className="inline-flex items-center gap-0.5">
                              {canEditUser(u) && (
                                <IconButton label={`Edit ${u.name}`} onClick={() => openEdit(u)}>
                                  <Pencil className="w-3.5 h-3.5" />
                                </IconButton>
                              )}
                              {isSuperAdmin && !self && (
                                <IconButton label={`Change role of ${u.name}`} onClick={() => setChangingRole(u)}>
                                  <UserCog className="w-3.5 h-3.5" />
                                </IconButton>
                              )}
                              {canViewPasswords && (
                                <IconButton label={`View password of ${u.name}`} onClick={() => setRevealing(u)}>
                                  <KeyRound className="w-3.5 h-3.5" />
                                </IconButton>
                              )}
                              {u.isActive && !self && canDisable && (
                                <IconButton label={`Disable ${u.name}`} tone="danger" onClick={() => setDisabling(u)}>
                                  <UserX className="w-3.5 h-3.5" />
                                </IconButton>
                              )}
                              {canDeleteUser(u) && (
                                <IconButton label={`Delete ${u.name} permanently`} tone="danger" onClick={() => setDeleting({ ids: [u.id], bulk: false, user: u })}>
                                  <Trash2 className="w-3.5 h-3.5" />
                                </IconButton>
                              )}
                            </div>
                          </td>
                        )}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
          <Pagination page={paging.page} pages={paging.pages} total={paging.total} pageSize={paging.pageSize} onPage={paging.setPage} noun="users" />
        </Card>
      </DataState>

      {can('shift_signin') && <ShiftSignInStatusCard />}

      <RoleChangeModal key={changingRole?.id ?? 'none'} user={changingRole} onClose={() => setChangingRole(null)} onChanged={usersApi.reload} />

      <Modal
        isOpen={editing !== null}
        onClose={close}
        title={editing === 'new' ? 'Add User' : 'Edit User'}
        subtitle="Workers sign in to the mobile app with their employee ID; managers and admins use this web console"
        maxWidth="xl"
        footer={
          <>
            <Button size="sm" variant="outline" onClick={close} disabled={saving}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" type="submit" form="user-form" loading={saving}>
              {editing === 'new' ? 'Create User' : 'Save Changes'}
            </Button>
          </>
        }
      >
        <form id="user-form" onSubmit={submit} className="space-y-3" autoComplete="off">
          <FormError message={formError} />
          {pickerError && <FormError message={`Could not load lists: ${pickerError}`} />}
          {editing === 'new' && <Gp3EmployeePicker picked={gp3Picked} onPick={pickGp3} />}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label="Employee ID" required hint="Used to sign in">
              <TextInput value={form.employeeId} onChange={(e) => set('employeeId', e.target.value)} placeholder="e.g. EMP-104" maxLength={40} className="font-mono" autoFocus />
            </Field>
            <Field label="Full name" required>
              <TextInput value={form.name} onChange={(e) => set('name', e.target.value)} placeholder="e.g. Ravi Patel" maxLength={120} />
            </Field>
            <Field
              label="Role"
              required
              hint={
                isSelf
                  ? 'You cannot change your own role'
                  : editing !== 'new'
                    ? isSuperAdmin
                      ? 'Change the role with the Change role button in the list'
                      : 'Only the Super Admin can change roles'
                    : ROLE_HINT[form.role]
              }
            >
              {/* A new account's role: any for the Super Admin, Worker for everyone else. An existing
                  account's role is changed with "Change role" (confirmed, audited), not here. */}
              <Select value={form.role} onChange={(e) => set('role', e.target.value as Role)} disabled={editing !== 'new' || !isSuperAdmin}>
                {(editing !== 'new' ? [form.role] : isSuperAdmin ? allowedRoles : (['WORKER'] as Role[])).map((r) => (
                  <option key={r} value={r}>
                    {ROLE_LABEL[r]}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Designation" hint="Shown as “Role” on the worker's mobile profile">
              <TextInput value={form.designation} onChange={(e) => set('designation', e.target.value)} placeholder="e.g. Quality Inspector" maxLength={100} />
            </Field>
            {usesWorkArea ? (
              <Field
                label="Department"
                required
                hint={form.role === 'WORKER' ? "Also sets the worker's quality role (IPQC or QC): their checks, parameters and notifications" : 'The area this manager leads (IPQC or QC). Their access is set in Roles & Permissions.'}
              >
                <Select value={currentArea?.key ?? ''} onChange={(e) => chooseArea(e.target.value)}>
                  {/* An account set up before these choices keeps its setting until one is chosen. */}
                  {!currentArea && <option value="">{editing === 'new' ? 'Choose a department' : currentText}</option>}
                  {workAreas.map((a) => (
                    <option key={a.key} value={a.key} disabled={!a.departmentId}>
                      {a.departmentId ? a.label : `${a.label} (department missing)`}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : (
              <Field label="Department">
                <Select value={form.departmentId} onChange={(e) => set('departmentId', e.target.value)}>
                  <option value="">No department</option>
                  {departmentOptions.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.isActive ? d.name : `${d.name} (inactive)`}
                    </option>
                  ))}
                </Select>
              </Field>
            )}
            <Field
              label="Shift"
              hint={(() => {
                const s = shifts.find((x) => x.id === form.shiftId)
                if (!s) return undefined
                return s.breakStartTime && s.breakEndTime ? `Break ${formatClockRange(s.breakStartTime, s.breakEndTime)}, from the shift` : 'This shift has no break'
              })()}
            >
              <Select value={form.shiftId} onChange={(e) => set('shiftId', e.target.value)}>
                <option value="">No shift</option>
                {shiftOptions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {`${s.name} (${formatClockRange(s.startTime, s.endTime)})${s.isActive ? '' : ' (inactive)'}`}
                  </option>
                ))}
              </Select>
            </Field>
            {(editing === 'new' || canResetPassword) && (
              <Field
                label={editing === 'new' ? 'Password' : 'New password'}
                required={editing === 'new' && !form.gp3Username}
                hint={
                  editing !== 'new'
                    ? 'Leave blank to keep the current password'
                    : form.gp3Username
                      ? 'Optional: they sign in with their GP3 Home password. Set one only for a separate password here.'
                      : 'At least 6 characters'
                }
              >
                <TextInput type="password" value={form.password} onChange={(e) => set('password', e.target.value)} autoComplete="new-password" minLength={editing === 'new' ? 6 : undefined} />
              </Field>
            )}
          </div>

          {form.role === 'MANAGER' && (
            <div className="space-y-2">
              <Toggle
                checked={form.visibleWorkerIds !== null}
                onChange={(v) => set('visibleWorkerIds', v ? [] : null)}
                label="Only selected workers"
                description="Off: this manager sees every worker of the department. On: only the workers ticked below, and only their work."
              />
              {form.visibleWorkerIds !== null && (
                <fieldset className="max-h-52 overflow-y-auto rounded-xl border-2 border-ink p-2 grid grid-cols-1 sm:grid-cols-2 gap-x-3">
                  <legend className="px-1 text-[12.5px] font-bold text-ink">{`Workers this manager can see (${form.visibleWorkerIds.length})`}</legend>
                  {users
                    .filter((u) => u.role === 'WORKER' && (u.isActive || form.visibleWorkerIds!.includes(u.id)))
                    .map((u) => (
                      <label key={u.id} className="flex items-center gap-2 px-1 py-1.5 text-[13px] text-ink cursor-pointer">
                        <input
                          type="checkbox"
                          className="w-4 h-4 shrink-0"
                          checked={form.visibleWorkerIds!.includes(u.id)}
                          onChange={(e) => set('visibleWorkerIds', e.target.checked ? [...form.visibleWorkerIds!, u.id] : form.visibleWorkerIds!.filter((id) => id !== u.id))}
                        />
                        <span className="truncate">{`${u.name} (${u.employeeId})`}</span>
                      </label>
                    ))}
                </fieldset>
              )}
            </div>
          )}

          {editing !== 'new' && !canResetPassword && (
            <p className="text-[12.5px] text-ink-muted">
              {isSelf && me?.role === 'SUPER_ADMIN' ? 'To change your own password, use My Account.' : 'Only the Super Admin can change passwords.'}
            </p>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
            <Toggle
              checked={form.isActive}
              onChange={(v) => set('isActive', v)}
              disabled={isSelf || !canActivate}
              label="Active"
              description={!canActivate ? ACTIVATION_HINT : isSelf ? 'You cannot disable your own account' : 'Disabled users cannot sign in and get no tasks'}
            />
            {form.role !== 'HOD' && (
              <Toggle
                checked={form.appAccess}
                onChange={(v) => set('appAccess', v)}
                label="Mobile app access"
                description={form.role === 'WORKER' ? 'Can sign in to the mobile app to do quality checks' : 'Can sign in to the mobile app, with the same access as on the web'}
              />
            )}
          </div>

          {form.role === 'WORKER' && (
            <div className="flex items-start gap-1.5 text-[12.5px] text-ink-muted">
              <Info className="w-3.5 h-3.5 shrink-0 mt-px" />
              <span>
                Workers receive schedule-based quality check notifications and perform checks for IPQC, QC, or both according to their assigned Quality Role.
              </span>
            </div>
          )}
        </form>
      </Modal>

      <ConfirmModal
        isOpen={disabling !== null}
        title="Disable user"
        danger
        confirmLabel="Disable"
        message={
          <>
            Disable <span className="font-semibold text-ink">{disabling?.name}</span> ({disabling?.employeeId})? They are signed out and can no
            longer sign in. Their open tasks are removed and no new ones are made, so nothing becomes Missed. Their check history and name
            stay on every record. Re-enable them later from Edit and their tasks start again.
          </>
        }
        onConfirm={disable}
        onClose={() => setDisabling(null)}
      />
      <RevealPasswordModal user={revealing} onClose={() => setRevealing(null)} />
      <ExportPasswordsModal isOpen={exportingPasswords} onClose={() => setExportingPasswords(false)} />
      <DeleteRecordsModal
        type={deleting ? 'users' : null}
        ids={deleting?.ids ?? []}
        bulk={deleting?.bulk}
        onClose={() => setDeleting(null)}
        onDeleted={(r) => {
          notify('success', r.deleted === 1 ? 'User deleted' : `${r.deleted} users deleted`, 'The deletion is recorded in the audit log.')
          selection.clear()
          usersApi.reload()
        }}
      />
    </div>
  )
}
