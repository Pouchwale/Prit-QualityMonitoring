import { and, eq, gt, gte, inArray, isNotNull, isNull } from 'drizzle-orm'
import { db } from '../db/client'
import { activities, activityParameters, leaveRequests, leaveTypes, parameters, qualityChecks, settings, shifts, workerShiftLogins } from '../db/schema'
import { addDays, atTime, startOfDay } from '../lib/time'
import { itemCodesMatch, VISCOSITY_NA_ITEM_CODES, viscosityNaRule } from '../lib/validate'

/**
 * When White Viscosity is not needed (IPQC):
 *  - on the machines switched off in the admin panel (Shifts page → White viscosity by machine);
 *  - while the worker prints a Label or Sleeve item (FGLA, FGSL), known from the Item Code of their
 *    latest IPQC check on that machine.
 *
 * Meanwhile the worker gets no viscosity task: the waiting ones are removed, and those already Missed
 * for that same machine or item become EXCUSED, so they count nowhere. In the Printing check the
 * reading is saved as Not Applicable, without a photo. When it is needed again, the tasks start from
 * that moment and nothing is made for the time in between.
 *
 * An EXCUSED check without a breakdown and without a leave request is one of these.
 */
export const VISCOSITY_OFF_KEY = 'viscosityOffMachines'

export async function viscosityOffMachines(): Promise<Set<string>> {
  const [row] = await db.select().from(settings).where(eq(settings.key, VISCOSITY_OFF_KEY))
  return new Set((row?.value as { machineIds?: string[] } | undefined)?.machineIds ?? [])
}

export async function saveViscosityOffMachines(machineIds: string[]) {
  const value = { machineIds }
  await db.insert(settings).values({ key: VISCOSITY_OFF_KEY, value }).onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: new Date() } })
}

/** The IPQC check types that ask for viscosity and nothing else (the White Viscosity task). */
export async function viscosityCheckTypes(): Promise<Set<string>> {
  const rows = await db
    .select({ id: activities.id, name: parameters.name })
    .from(activities)
    .innerJoin(activityParameters, and(eq(activityParameters.activityId, activities.id), eq(activityParameters.isEnabled, true)))
    .innerJoin(parameters, and(eq(parameters.id, activityParameters.parameterId), eq(parameters.isActive, true)))
    .where(eq(activities.module, 'IPQC'))
  const others = new Set(rows.filter((r) => !viscosityNaRule(r.name, 'IPQC')).map((r) => r.id))
  return new Set(rows.map((r) => r.id).filter((id) => !others.has(id)))
}

export interface ViscosityState {
  /** No viscosity is needed now. */
  off: boolean
  /** While off: tasks due from this time on are not needed. */
  offSince: Date
  /** Needed again after it was off: from when. */
  neededSince: Date | null
}

interface Step {
  at: Date
  machineId?: string | null
  itemCode?: string | null
  /** The machine was chosen or changed at this time (not only seen on a check). */
  moved?: boolean
}

/** Goes through one shift in time order. Exported for the tests. */
export function viscosityState(steps: Step[], offMachines: Set<string>, start: Date): ViscosityState {
  let machineId: string | null = null
  let lightItem = false
  let lastNeeded: Date | null = null
  const state: ViscosityState = { off: false, offSince: start, neededSince: null }
  for (const step of [...steps].sort((a, b) => +a.at - +b.at)) {
    if (step.machineId && step.machineId !== machineId) {
      machineId = step.machineId
      lightItem = false
    }
    if (step.itemCode) lightItem = itemCodesMatch(step.itemCode, VISCOSITY_NA_ITEM_CODES)
    const off = (!!machineId && offMachines.has(machineId)) || lightItem
    if (off && !state.off) state.offSince = step.moved ? step.at : (lastNeeded ?? start)
    if (!off && state.off) state.neededSince = step.at
    if (!off) lastNeeded = step.at
    state.off = off
  }
  return state
}

/** The state of these workers for any shift running now or later: `at(workerId, shiftStart, shiftEnd)`. */
export async function loadViscosityStates(workerIds: string[], now = new Date()) {
  const since = addDays(startOfDay(now), -2)
  const ids = [...new Set(workerIds)]
  const none = ids.length === 0
  const [off, picks, changes, checks] = none
    ? [new Set<string>(), [], [], []]
    : await Promise.all([
        viscosityOffMachines(),
        db
          .select()
          .from(workerShiftLogins)
          .where(and(inArray(workerShiftLogins.workerId, ids), isNotNull(workerShiftLogins.machineId), gt(workerShiftLogins.shiftEnd, since))),
        db
          .select({ workerId: leaveRequests.workerId, machineId: leaveRequests.machineToId, at: leaveRequests.decidedAt })
          .from(leaveRequests)
          .innerJoin(leaveTypes, and(eq(leaveTypes.id, leaveRequests.leaveTypeId), eq(leaveTypes.kind, 'MACHINE_CHANGE')))
          .where(and(inArray(leaveRequests.workerId, ids), eq(leaveRequests.status, 'APPROVED'), gte(leaveRequests.decidedAt, since))),
        db
          .select({ workerId: qualityChecks.workerId, machineId: qualityChecks.machineId, itemCode: qualityChecks.itemCode, at: qualityChecks.submittedAt })
          .from(qualityChecks)
          .where(and(inArray(qualityChecks.workerId, ids), eq(qualityChecks.module, 'IPQC'), gte(qualityChecks.submittedAt, since)))
      ])
  return (workerId: string, start: Date, end: Date): ViscosityState => {
    // Two sign-ins can overlap (the worker changed the shift): the latest one counts.
    const pick = picks.filter((p) => p.workerId === workerId && p.shiftStart < end && p.shiftEnd > start).sort((a, b) => +(b.lastLoginAt ?? 0) - +(a.lastLoginAt ?? 0))[0]
    const inShift = (at: Date | null): at is Date => !!at && at >= start && at < end
    const steps: Step[] = [
      ...(pick ? [{ at: pick.machineSince && pick.machineSince > start ? pick.machineSince : start, machineId: pick.machineId, moved: true }] : []),
      ...changes.flatMap((c) => (c.workerId === workerId && inShift(c.at) ? [{ at: c.at, machineId: c.machineId, moved: true }] : [])),
      ...checks.flatMap((c) => (c.workerId === workerId && inShift(c.at) ? [{ at: c.at, machineId: c.machineId, itemCode: c.itemCode }] : []))
    ]
    const state = viscosityState(steps, off, start)
    // Another machine picked at a later sign-in: nothing is asked for the time before it.
    if (pick?.machineSince && !state.neededSince) state.neededSince = pick.machineSince
    return state
  }
}

/**
 * Takes away the viscosity tasks of the running shifts that are not needed: waiting ones are removed,
 * Missed ones become EXCUSED. Returns how many. Safe to repeat.
 */
export async function clearUnneededViscosity(now = new Date()): Promise<number> {
  const types = [...(await viscosityCheckTypes())]
  if (!types.length) return 0
  const rows = await db
    .select({ id: qualityChecks.id, workerId: qualityChecks.workerId, status: qualityChecks.status, scheduledAt: qualityChecks.scheduledAt, startTime: shifts.startTime, endTime: shifts.endTime })
    .from(qualityChecks)
    .innerJoin(shifts, eq(shifts.id, qualityChecks.shiftId))
    .where(
      and(
        inArray(qualityChecks.activityId, types),
        isNotNull(qualityChecks.workerId),
        isNull(qualityChecks.submittedAt),
        eq(qualityChecks.kind, 'SCHEDULED'),
        inArray(qualityChecks.status, ['PENDING', 'DUE', 'MISSED']),
        gt(qualityChecks.scheduledAt, addDays(now, -1))
      )
    )
  if (!rows.length) return 0
  const stateOf = await loadViscosityStates(rows.map((r) => r.workerId!), now)
  const unneeded = rows.filter((r) => {
    // The shift this task belongs to: a night shift's tasks after midnight started the day before.
    let start = atTime(startOfDay(r.scheduledAt), r.startTime)
    if (start > r.scheduledAt) start = addDays(start, -1)
    let end = atTime(start, r.endTime)
    if (end <= start) end = addDays(end, 1)
    if (end <= now) return false
    const state = stateOf(r.workerId!, start, end)
    // A waiting task is never needed while off; a Missed one only when it belongs to this machine or item.
    return state.off && (r.status !== 'MISSED' || r.scheduledAt >= state.offSince)
  })
  const missed = unneeded.filter((r) => r.status === 'MISSED').map((r) => r.id)
  const waiting = unneeded.filter((r) => r.status !== 'MISSED').map((r) => r.id)
  // The status is checked again: a task submitted meanwhile is left as it is.
  const done = await Promise.all([
    missed.length
      ? db.update(qualityChecks).set({ status: 'EXCUSED' }).where(and(inArray(qualityChecks.id, missed), eq(qualityChecks.status, 'MISSED'), isNull(qualityChecks.submittedAt))).returning({ code: qualityChecks.code })
      : [],
    waiting.length
      ? db.delete(qualityChecks).where(and(inArray(qualityChecks.id, waiting), inArray(qualityChecks.status, ['PENDING', 'DUE']), isNull(qualityChecks.submittedAt))).returning({ code: qualityChecks.code })
      : []
  ])
  const [excused, removed] = done.map((list) => list.map((c) => c.code))
  if (excused.length || removed.length) console.log(JSON.stringify({ event: 'unneeded_viscosity_checks', excused, removed }))
  return excused.length + removed.length
}
