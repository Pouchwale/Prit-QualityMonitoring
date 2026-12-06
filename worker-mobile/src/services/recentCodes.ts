import { draftStorage } from './storage'

/**
 * The Item Codes and PO Nos. the signed-in worker sent this shift, kept on the phone (or browser) so
 * the next check offers them with one tap instead of typing them again. Only for this worker and
 * this shift: wiped at sign out (api.ts, clearTokens) and ignored once the shift is over or another
 * worker signs in on the phone. Nothing is sent anywhere; nothing here ever stops a check.
 */
export interface RecentCode {
  itemCode: string
  jobNo: string
}

interface Stored {
  userId: string
  /** When the shift ends (ms): the list is dropped from then on. */
  endsAt: number
  items: RecentCode[]
}

const KEY = '__recent-codes__'
const MAX = 12
let owner: { userId: string; endsAt: number } | null = null

/** At sign-in and when a session is restored: whose list it is, and when their shift ends. */
export function setRecentOwner(profile: { id: string; sessionEndsAt?: string | null } | null) {
  if (!profile) {
    owner = null
    return
  }
  const ends = profile.sessionEndsAt ? Date.parse(profile.sessionEndsAt) : NaN
  // A sign-in not tied to a shift keeps the list until midnight.
  const midnight = new Date()
  midnight.setHours(24, 0, 0, 0)
  owner = { userId: profile.id, endsAt: Number.isFinite(ends) ? ends : midnight.getTime() }
}

async function read(): Promise<Stored | null> {
  const raw = await draftStorage.get(KEY)
  if (!raw) return null
  try {
    const stored = JSON.parse(raw) as Stored
    return stored && Array.isArray(stored.items) ? stored : null
  } catch {
    return null
  }
}

/** This worker's codes of this shift, the newest first; [] after the shift or for someone else. */
export async function loadRecentCodes(): Promise<RecentCode[]> {
  const stored = await read()
  if (!stored) return []
  if (!owner || stored.userId !== owner.userId || Date.now() >= stored.endsAt) {
    await draftStorage.remove(KEY)
    return []
  }
  return stored.items
}

/** After a check or exception was sent with these codes: they go to the top of the list. */
export async function rememberRecentCode(itemCode: string, jobNo: string): Promise<RecentCode[]> {
  const entry = { itemCode: itemCode.trim().toUpperCase(), jobNo: jobNo.trim() }
  if (!owner || (!entry.itemCode && !entry.jobNo)) return loadRecentCodes()
  const same = (a: RecentCode) => a.itemCode === entry.itemCode && a.jobNo.toLowerCase() === entry.jobNo.toLowerCase()
  const items = [entry, ...(await loadRecentCodes()).filter((a) => !same(a))].slice(0, MAX)
  await draftStorage.set(KEY, JSON.stringify({ userId: owner.userId, endsAt: owner.endsAt, items } satisfies Stored))
  return items
}

/** At sign out: the next person on this phone starts with an empty list. */
export const clearRecentCodes = () => draftStorage.remove(KEY)
