import { and, eq, gt, gte, inArray, isNull, lt, ne, sql, type SQL } from 'drizzle-orm'
import { db, type Transaction } from '../db/client'
import { machineBreakdowns, qualityChecks } from '../db/schema'
import { MINUTE } from '../lib/time'

/**
 * Which checks a machine report covers (services/breakdowns.ts). Kept in its own module so
 * notifications.ts, leave.ts and checkGenerator.ts can use it without importing the report service
 * (which uses all three).
 *
 *  Breakdown (QC):     the worker's checks on that machine, from the report until the shift end.
 *  Maintenance (IPQC): the worker's IPQC checks in the period. They have no machine until they are
 *                      submitted.
 * The one still open when the worker reported it counts too.
 */
export const reportCoversCheck: SQL = sql`(
  ${machineBreakdowns.workerId} = ${qualityChecks.workerId}
  and ${qualityChecks.scheduledAt} < ${machineBreakdowns.endsAt}
  and ${qualityChecks.windowEndsAt} > ${machineBreakdowns.startedAt}
  and case when ${machineBreakdowns.kind} = 'MAINTENANCE'
    then ${qualityChecks.module} = 'IPQC'
      and (${qualityChecks.machineId} is null or ${qualityChecks.machineId} = ${machineBreakdowns.machineId})
    else ${qualityChecks.machineId} = ${machineBreakdowns.machineId}
    end
)`

/** The report is still waiting for a decision, or was approved. */
export const inReportedBreakdown = sql`exists (
  select 1 from ${machineBreakdowns}
  where ${machineBreakdowns.status} in ('PENDING', 'APPROVED') and ${reportCoversCheck}
)`

/** "Check due" alerts are paused for these checks from the moment the report is sent. */
export const notInReportedBreakdown = sql`not ${inReportedBreakdown}`

/**
 * Every minute (checkGenerator.refreshStatuses): checks created in an approved period after the
 * approval (the scheduler makes them one at a time) are excused as they appear, before they could
 * become Due or Missed. Returns how many were excused.
 */
export async function applyApprovedBreakdowns() {
  const rows = await db
    .update(qualityChecks)
    .set({ status: 'EXCUSED', breakdownId: sql`${machineBreakdowns.id}` })
    .from(machineBreakdowns)
    .where(
      and(
        eq(machineBreakdowns.status, 'APPROVED'),
        sql`${machineBreakdowns.endsAt} > now() - interval '1 day'`,
        reportCoversCheck,
        isNull(qualityChecks.submittedAt),
        inArray(qualityChecks.status, ['PENDING', 'DUE', 'IN_PROGRESS', 'MISSED'])
      )
    )
    .returning({ id: qualityChecks.id })
  return rows.length
}

/** Approved maintenance per worker, overlapping [from, to): the scheduler makes no IPQC check in it. */
export async function maintenanceCuts(from: Date, to: Date) {
  const rows = await db
    .select({ workerId: machineBreakdowns.workerId, from: machineBreakdowns.startedAt, to: machineBreakdowns.endsAt })
    .from(machineBreakdowns)
    .where(and(eq(machineBreakdowns.kind, 'MAINTENANCE'), eq(machineBreakdowns.status, 'APPROVED'), lt(machineBreakdowns.startedAt, to), gt(machineBreakdowns.endsAt, from)))
  const cuts = new Map<string, { from: Date; to: Date }[]>()
  for (const r of rows) cuts.set(r.workerId, [...(cuts.get(r.workerId) ?? []), { from: r.from, to: r.to }])
  return cuts
}

export const floorMinute = (at: Date) => new Date(Math.floor(at.getTime() / MINUTE) * MINUTE)

/**
 * Ends a worker's maintenance now: the machine runs again (`id`), or they moved to another machine
 * (`exceptMachineId`: maintenance of every other one). A report still waiting keeps the time so far
 * for the manager to decide. Waiting checks planned for later go, so the scheduler makes the next ones
 * from now. Returns the ended reports; the caller runs the scheduler when there are any.
 */
export async function endMaintenance(
  workerId: string,
  which: { id: string } | { exceptMachineId: string },
  at = new Date(),
  tx: Transaction | typeof db = db
) {
  const end = floorMinute(at)
  const ended = await tx
    .update(machineBreakdowns)
    .set({ endsAt: sql`greatest(${machineBreakdowns.startedAt}, ${end.toISOString()}::timestamptz)`, finishedAt: at })
    .where(
      and(
        eq(machineBreakdowns.workerId, workerId),
        'id' in which ? eq(machineBreakdowns.id, which.id) : ne(machineBreakdowns.machineId, which.exceptMachineId),
        eq(machineBreakdowns.kind, 'MAINTENANCE'),
        inArray(machineBreakdowns.status, ['PENDING', 'APPROVED']),
        gt(machineBreakdowns.endsAt, at)
      )
    )
    .returning()
  if (!ended.some((b) => b.status === 'APPROVED')) return ended
  await tx
    .delete(qualityChecks)
    .where(
      and(
        eq(qualityChecks.workerId, workerId),
        eq(qualityChecks.module, 'IPQC'),
        eq(qualityChecks.kind, 'SCHEDULED'),
        isNull(qualityChecks.submittedAt),
        gte(qualityChecks.scheduledAt, end),
        sql`(${qualityChecks.status} = 'PENDING' or (${qualityChecks.status} = 'EXCUSED' and ${inArray(qualityChecks.breakdownId, ended.map((b) => b.id))}))`
      )
    )
  return ended
}
