import { sql } from 'drizzle-orm'
import { qualityChecks } from '../db/schema'

/**
 * Rounds: Pouch (7 machines, every 30 minutes) and Lamination (3 machines, every hour) are checked
 * machine by machine, but one round over all the machines is ONE task: one alert, one line in the
 * lists and one point in the score.
 *
 *   done    every check of the round is completed or an exception
 *   missed  any check of the round is missed: the whole round is missed
 *
 * Excused checks (approved breakdown or late entry) are left out: the round is judged on the rest.
 *
 * Which check types make a round is activities.round_group; each check records its round in
 * quality_checks.round_key when it is created. Checks from before rounds have none and stay tasks of
 * their own, so old scores, streaks and awards do not change.
 */

export const roundKeyOf = (group: string, at: Date) => `${group}|${at.toISOString()}`

/** "Pouch|2026-..." -> "Pouch"; null for a check that is not part of a round. */
export const roundNameOf = (key: string | null) => (key ? key.slice(0, key.lastIndexOf('|')) : null)

/** The first round time at or after `at`: one per interval, counted from the shift start. */
export const roundSlot = (start: Date, intervalMs: number, at: number) =>
  new Date(start.getTime() + Math.max(0, Math.ceil((at - start.getTime()) / intervalMs)) * intervalMs)

/** The round after this check: the first one once its window is over. */
export function nextRoundAt(start: Date, intervalMs: number, check: { scheduledAt: Date; windowEndsAt: Date }) {
  return roundSlot(start, intervalMs, Math.max(check.windowEndsAt.getTime(), check.scheduledAt.getTime() + 1))
}

/** What counts as one task: the round, or the check itself. Group by the worker and this. */
export const taskKey = sql<string>`coalesce(${qualityChecks.roundKey}, ${qualityChecks.id}::text)`

const missed = sql`(${qualityChecks.status} = 'MISSED' or (${qualityChecks.status} in ('PENDING', 'DUE', 'IN_PROGRESS') and ${qualityChecks.windowEndsAt} < now()))`

export type TaskState = 'COMPLETED' | 'EXCEPTION' | 'MISSED' | 'OPEN'

/**
 * The state of one task, for a query grouped by worker and taskKey (EXCUSED checks left out before).
 * A round is an exception only when every machine was one; a check past its window counts as missed.
 */
export const taskState = sql<TaskState>`case
  when bool_or(${missed}) then 'MISSED'
  when bool_or(${qualityChecks.status} in ('PENDING', 'DUE', 'IN_PROGRESS')) then 'OPEN'
  when bool_and(${qualityChecks.status} = 'EXCEPTION') then 'EXCEPTION'
  else 'COMPLETED' end`

/** A machine's checks of one round, as one state: Lamination has up to three per machine. */
export type MachineState = TaskState | 'EXCUSED'

interface RoundCheck {
  roundKey: string | null
  workerId: string | null
  machineName: string | null
  status: typeof qualityChecks.$inferSelect.status
  scheduledAt: Date
  windowEndsAt: Date
}

const stateOf = (c: RoundCheck, now: Date): MachineState =>
  c.status === 'COMPLETED' || c.status === 'EXCEPTION' || c.status === 'MISSED' || c.status === 'EXCUSED' ? c.status : c.windowEndsAt < now ? 'MISSED' : 'OPEN'

/** The state of several checks together, the same rule as taskState; EXCUSED only when all are. */
export function joinStates(all: MachineState[]): MachineState {
  const states = all.filter((s) => s !== 'EXCUSED')
  if (!states.length) return 'EXCUSED'
  if (states.includes('MISSED')) return 'MISSED'
  if (states.includes('OPEN')) return 'OPEN'
  return states.every((s) => s === 'EXCEPTION') ? 'EXCEPTION' : 'COMPLETED'
}

/**
 * One entry per task, in the order of the first check of each: a check on its own (round null), or
 * all the checks of a worker's round with its machines and what became of each.
 */
export function groupTasks<T extends RoundCheck>(checks: T[], now = new Date()) {
  const byKey = new Map<string, T[]>()
  for (const [i, c] of checks.entries()) {
    const key = c.roundKey ? `${c.workerId}|${c.roundKey}` : `#${i}`
    const list = byKey.get(key)
    if (list) list.push(c)
    else byKey.set(key, [c])
  }
  return [...byKey.values()].map((list) => {
    const name = roundNameOf(list[0].roundKey)
    const machines = new Map<string, MachineState[]>()
    for (const c of list) machines.set(c.machineName ?? '-', [...(machines.get(c.machineName ?? '-') ?? []), stateOf(c, now)])
    return {
      checks: list,
      state: joinStates(list.map((c) => stateOf(c, now))),
      round: name === null ? null : { name, machines: [...machines].map(([n, s]) => ({ name: n, state: joinStates(s) })).sort((a, b) => a.name.localeCompare(b.name)) }
    }
  })
}

/** What a report prints as the machine of a round: the ones missed, or how many were done. */
export const roundMachines = (r: { machines: { name: string; state: MachineState }[] }) => {
  const missed = r.machines.filter((m) => m.state === 'MISSED').map((m) => m.name)
  return missed.length ? missed.join(', ') : `${r.machines.length} machines`
}
