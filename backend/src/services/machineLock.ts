import { and, asc, desc, eq, gt, gte, inArray, isNotNull, lte, sql } from 'drizzle-orm'
import { db, type Transaction } from '../db/client'
import { activities, leaveRequests, leaveTypes, machineActivities, machines, qualityChecks, users, workerShiftLogins } from '../db/schema'
import { addDays, dateKey } from '../lib/time'

/**
 * The machine an IPQC worker works on this shift. The machine they pick at sign-in, or else that of
 * their first check of the shift, is theirs until the shift ends; another one needs a Machine Change
 * request a manager approves (services/leave.ts, kind MACHINE_CHANGE). Every new shift starts free
 * again, and until the first check of the shift is submitted a new sign-in may pick another machine.
 *
 * IPQC only: QC (Pouch, Lamination) checks come with their machine. Worked out from the checks and
 * requests each time, so nothing has to be reset. Switching the Machine Change type off in Leave
 * Settings, or Leave in the worker app, switches this rule off too: nobody could ask for another machine any more.
 */

type Conn = Transaction | typeof db
export interface MachineRef {
  id: string
  name: string
  code: string
}

/** Machine Change is for these workers only. */
export async function isIpqcWorker(workerId: string, tx: Conn = db) {
  const [user] = await tx.select({ role: users.workerQualityRole }).from(users).where(eq(users.id, workerId))
  return !!user && user.role !== 'QC'
}

/** The shift the worker is on at `now`; null between shifts or without one. */
export async function currentShiftBlock(workerId: string, now = new Date()) {
  const [{ workerShiftList, shiftBlocksAt }, { workerDayPlans }] = await Promise.all([import('./workerShifts'), import('./leave')])
  const list = await workerShiftList(workerId)
  if (!list.length) return null
  const plans = await workerDayPlans([workerId], dateKey(addDays(now, -2)), dateKey(addDays(now, 2)))
  return shiftBlocksAt(list, now, plans.get(workerId)).current
}

/** Whether machines are fixed for the shift at all: only while a worker can ask for another one. */
async function ruleOn(tx: Conn) {
  const [rule] = await tx.select({ id: leaveTypes.id }).from(leaveTypes).where(and(eq(leaveTypes.kind, 'MACHINE_CHANGE'), eq(leaveTypes.isActive, true)))
  if (!rule) return false
  const { workerLeaveEnabled } = await import('./leave')
  return workerLeaveEnabled()
}

/** The machine picked at the latest sign-in of a shift that has not ended (`started`: and has begun). */
export async function pickedMachineId(workerId: string, now = new Date(), tx: Conn = db, started = true) {
  const [pick] = await tx
    .select({ machineId: workerShiftLogins.machineId })
    .from(workerShiftLogins)
    .where(and(eq(workerShiftLogins.workerId, workerId), gt(workerShiftLogins.shiftEnd, now), started ? lte(workerShiftLogins.shiftStart, now) : undefined, isNotNull(workerShiftLogins.lastLoginAt)))
    .orderBy(desc(workerShiftLogins.lastLoginAt))
    .limit(1)
  return pick?.machineId ?? null
}

/** The worker's machine this shift, or null while they may still choose. */
export async function lockedMachine(workerId: string, now = new Date(), tx: Conn = db): Promise<MachineRef | null> {
  if (!(await isIpqcWorker(workerId, tx))) return null
  if (!(await ruleOn(tx))) return null
  const block = await currentShiftBlock(workerId, now)
  if (!block) return null
  const machineId = (await fixedMachineId(workerId, block.start, now, tx, true)) ?? null
  return machineId ? runningMachine(machineId, tx) : null
}

async function runningMachine(machineId: string, tx: Conn): Promise<MachineRef | null> {
  const [machine] = await tx
    .select({ id: machines.id, name: machines.name, code: machines.code })
    .from(machines)
    // A machine switched off meanwhile cannot be checked: the worker chooses again.
    .where(and(eq(machines.id, machineId), eq(machines.isActive, true), eq(machines.status, 'ACTIVE')))
  return machine ?? null
}

/** An approved Machine Change, else (`withPick`) the pick at sign-in, else the first submitted check's machine. */
async function fixedMachineId(workerId: string, shiftStart: Date, now: Date, tx: Conn, withPick: boolean) {
  const [change] = await tx
    .select({ machineId: leaveRequests.machineToId })
    .from(leaveRequests)
    .innerJoin(leaveTypes, and(eq(leaveTypes.id, leaveRequests.leaveTypeId), eq(leaveTypes.kind, 'MACHINE_CHANGE')))
    .where(and(eq(leaveRequests.workerId, workerId), eq(leaveRequests.status, 'APPROVED'), gte(leaveRequests.affectsFrom, shiftStart), gt(leaveRequests.affectsTo, now)))
    .orderBy(desc(leaveRequests.decidedAt))
    .limit(1)
  if (change?.machineId) return change.machineId
  const picked = withPick ? await pickedMachineId(workerId, now, tx) : null
  if (picked) return picked
  const [first] = await tx
    .select({ machineId: qualityChecks.machineId })
    .from(qualityChecks)
    .where(
      and(
        eq(qualityChecks.workerId, workerId),
        eq(qualityChecks.module, 'IPQC'),
        isNotNull(qualityChecks.machineId),
        isNotNull(qualityChecks.submittedAt),
        gte(qualityChecks.scheduledAt, shiftStart)
      )
    )
    .orderBy(asc(qualityChecks.submittedAt))
    .limit(1)
  return first?.machineId ?? null
}

export interface MachinePrompt {
  machines: { id: string; name: string; noViscosity: boolean }[]
  /** Already chosen in the app's list: this shift's pick, else the machine of the last check. */
  lastMachineId: string | null
}

/**
 * What an IPQC worker chooses from at sign-in, for the shift starting at `shiftStart`; null when there
 * is nothing to choose: not an IPQC worker, or the machine is already fixed for that shift (a check
 * submitted, or a Machine Change approved).
 */
export async function machinePrompt(workerId: string, shiftStart: Date, now = new Date()): Promise<MachinePrompt | null> {
  const [user] = await db.select({ role: users.workerQualityRole }).from(users).where(eq(users.id, workerId))
  if (user?.role !== 'IPQC' || !(await ruleOn(db))) return null
  const fixed = await fixedMachineId(workerId, shiftStart, now, db, false)
  if (fixed && (await runningMachine(fixed, db))) return null
  const { viscosityOffMachines } = await import('./viscosityRule')
  const [choices, off, picked, [last]] = await Promise.all([
    ipqcMachines(),
    viscosityOffMachines(),
    pickedMachineId(workerId, now, db, false),
    db
      .select({ machineId: qualityChecks.machineId })
      .from(qualityChecks)
      .where(and(eq(qualityChecks.workerId, workerId), eq(qualityChecks.module, 'IPQC'), isNotNull(qualityChecks.machineId), isNotNull(qualityChecks.submittedAt)))
      .orderBy(desc(qualityChecks.submittedAt))
      .limit(1)
  ])
  if (!choices.length) return null
  return { machines: choices.map((m) => ({ id: m.id, name: m.name, noViscosity: off.has(m.id) })), lastMachineId: picked ?? last?.machineId ?? null }
}

/** Saves the machine picked at sign-in on that shift's sign-in record (recordShiftLogin made it). */
export async function saveMachinePick(workerId: string, shiftStart: Date, machineId: string, at = new Date()) {
  await db
    .update(workerShiftLogins)
    .set({
      machineId,
      machineSince: sql`case when ${workerShiftLogins.machineId} <> ${machineId} then ${at.toISOString()}::timestamptz else ${workerShiftLogins.machineSince} end`
    })
    .where(and(eq(workerShiftLogins.workerId, workerId), eq(workerShiftLogins.shiftStart, shiftStart)))
}

/** The running machines with an IPQC check: what a Machine Change can ask for. */
export async function ipqcMachines(tx: Conn = db): Promise<MachineRef[]> {
  const linked = tx
    .select({ id: machineActivities.machineId })
    .from(machineActivities)
    .innerJoin(activities, and(eq(activities.id, machineActivities.activityId), eq(activities.isActive, true), eq(activities.module, 'IPQC')))
  return tx
    .select({ id: machines.id, name: machines.name, code: machines.code })
    .from(machines)
    .where(and(inArray(machines.id, linked), eq(machines.isActive, true), eq(machines.status, 'ACTIVE')))
    .orderBy(asc(machines.name))
}
