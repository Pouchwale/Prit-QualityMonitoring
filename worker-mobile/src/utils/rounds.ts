import type { CheckSummary } from '../types'

/**
 * Rounds: the Pouch (and Lamination) checks of one time over all their machines are ONE task. Done
 * when every machine is done or an exception, missed when any machine is missed (the same rule as the
 * score, backend services/rounds.ts). The server marks each check with its round.
 */

export type PartState = 'DONE' | 'EXCEPTION' | 'MISSED' | 'EXCUSED' | 'OPEN'

export interface RoundMachine {
  name: string
  state: PartState
  checks: CheckSummary[]
}

export interface Round {
  key: string
  /** "Pouch" */
  name: string
  startsAt: string
  endsAt: string
  /** UPCOMING: not open yet; its machines are still being added, so they are not counted. */
  state: 'UPCOMING' | 'DUE' | 'DONE' | 'MISSED'
  machines: RoundMachine[]
  /** Machines done, exceptions included. */
  done: number
  /** The check to do next, machine by machine; null when nothing is open. */
  next: CheckSummary | null
}

export function partState(c: CheckSummary, now = Date.now()): PartState {
  if (c.status === 'EXCEPTION' || c.result === 'EXCEPTION') return 'EXCEPTION'
  if (c.status === 'EXCUSED' || c.result === 'EXCUSED') return 'EXCUSED'
  if (c.status === 'COMPLETED' || c.result === 'COMPLETED') return 'DONE'
  if (c.status === 'MISSED' || c.result === 'MISSED' || new Date(c.windowEndsAt).getTime() < now) return 'MISSED'
  return 'OPEN'
}

/** Several checks as one: one missed makes it missed, one open keeps it open. */
function join(all: PartState[]): PartState {
  const states = all.filter((s) => s !== 'EXCUSED')
  if (!states.length) return 'EXCUSED'
  if (states.includes('MISSED')) return 'MISSED'
  if (states.includes('OPEN')) return 'OPEN'
  return states.includes('EXCEPTION') ? 'EXCEPTION' : 'DONE'
}

const isOpenNow = (c: CheckSummary) => c.canSubmit || c.status === 'DUE' || c.status === 'IN_PROGRESS'

/** The rounds among these checks, earliest first. */
export function roundsOf(checks: CheckSummary[], now = Date.now()): Round[] {
  const byKey = new Map<string, CheckSummary[]>()
  for (const c of checks) if (c.round) byKey.set(c.round.key, [...(byKey.get(c.round.key) ?? []), c])
  return [...byKey]
    .map(([key, list]): Round => {
      const byMachine = new Map<string, CheckSummary[]>()
      for (const c of list) byMachine.set(c.machineName ?? '-', [...(byMachine.get(c.machineName ?? '-') ?? []), c])
      const machines = [...byMachine]
        .map(([name, own]) => ({
          name,
          state: join(own.map((c) => partState(c, now))),
          checks: own.sort((a, b) => a.activityName.localeCompare(b.activityName))
        }))
        .sort((a, b) => a.name.localeCompare(b.name))
      const state = join(machines.map((m) => m.state))
      const open = machines.flatMap((m) => m.checks).filter((c) => partState(c, now) === 'OPEN')
      const next = open.find(isOpenNow) ?? null
      return {
        key,
        name: list[0].round!.name,
        startsAt: list.reduce((a, c) => (c.scheduledAt < a ? c.scheduledAt : a), list[0].scheduledAt),
        endsAt: list.reduce((a, c) => (c.windowEndsAt > a ? c.windowEndsAt : a), list[0].windowEndsAt),
        state: state === 'MISSED' ? 'MISSED' : state !== 'OPEN' ? 'DONE' : next ? 'DUE' : 'UPCOMING',
        machines,
        done: machines.filter((m) => m.state === 'DONE' || m.state === 'EXCEPTION').length,
        next
      }
    })
    .sort((a, b) => a.startsAt.localeCompare(b.startsAt))
}

/** "Lamination GSM" in a Lamination round is just "GSM". */
export const shortCheckName = (round: Round, c: CheckSummary) =>
  c.activityName.toLowerCase().startsWith(`${round.name.toLowerCase()} `) ? c.activityName.slice(round.name.length + 1) : c.activityName

/** Several check types in this round (Lamination): each machine shows them. */
export const hasCheckTypes = (round: Round) => new Set(round.machines.flatMap((m) => m.checks.map((c) => c.activityName))).size > 1

export const minutesLeft = (round: Round, now = Date.now()) => Math.max(1, Math.ceil((new Date(round.endsAt).getTime() - now) / 60_000))
