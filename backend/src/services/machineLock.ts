import { and, asc, desc, eq, gt, gte, inArray, isNotNull } from 'drizzle-orm'
import { db, type Transaction } from '../db/client'
import { activities, leaveRequests, leaveTypes, machineActivities, machines, qualityChecks, users } from '../db/schema'
import { addDays, dateKey } from '../lib/time'

/**
 * The machine an IPQC worker works on this shift. The machine of their first check of the shift is
 * theirs until the shift ends; another one needs a Machine Change request a manager approves
 * (services/leave.ts, kind MACHINE_CHANGE). Every new shift starts free again.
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

/** The worker's machine this shift, or null while they may still choose. */
export async function lockedMachine(workerId: string, now = new Date(), tx: Conn = db): Promise<MachineRef | null> {
  if (!(await isIpqcWorker(workerId, tx))) return null
  const [rule] = await tx.select({ id: leaveTypes.id }).from(leaveTypes).where(and(eq(leaveTypes.kind, 'MACHINE_CHANGE'), eq(leaveTypes.isActive, true)))
  if (!rule) return null
  const { workerLeaveEnabled } = await import('./leave')
  if (!(await workerLeaveEnabled())) return null
  const block = await currentShiftBlock(workerId, now)
  if (!block) return null
  const [change] = await tx
    .select({ machineId: leaveRequests.machineToId })
    .from(leaveRequests)
    .innerJoin(leaveTypes, and(eq(leaveTypes.id, leaveRequests.leaveTypeId), eq(leaveTypes.kind, 'MACHINE_CHANGE')))
    .where(and(eq(leaveRequests.workerId, workerId), eq(leaveRequests.status, 'APPROVED'), gte(leaveRequests.affectsFrom, block.start), gt(leaveRequests.affectsTo, now)))
    .orderBy(desc(leaveRequests.decidedAt))
    .limit(1)
  let machineId = change?.machineId ?? null
  if (!machineId) {
    const [first] = await tx
      .select({ machineId: qualityChecks.machineId })
      .from(qualityChecks)
      .where(
        and(
          eq(qualityChecks.workerId, workerId),
          eq(qualityChecks.module, 'IPQC'),
          isNotNull(qualityChecks.machineId),
          isNotNull(qualityChecks.submittedAt),
          gte(qualityChecks.scheduledAt, block.start)
        )
      )
      .orderBy(asc(qualityChecks.submittedAt))
      .limit(1)
    machineId = first?.machineId ?? null
  }
  if (!machineId) return null
  const [machine] = await tx
    .select({ id: machines.id, name: machines.name, code: machines.code })
    .from(machines)
    // A machine switched off meanwhile cannot be checked: the worker chooses again.
    .where(and(eq(machines.id, machineId), eq(machines.isActive, true), eq(machines.status, 'ACTIVE')))
  return machine ?? null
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
