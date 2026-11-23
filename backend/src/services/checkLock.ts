import { HttpError } from '../lib/http'
import { MINUTE, dateKey, formatLocalDate, formatLocalTime } from '../lib/time'

/**
 * The time lock on checks: a check opens at its scheduled time, never before. Until then it cannot
 * be started, submitted or reported as an exception, and no alert is sent for it.
 */

/**
 * When a check done at `at` is next due: the interval later, at the start of that clock minute, so
 * a video sent at 10:00:40 on a 15-minute schedule makes the next check due at exactly 10:15.
 */
export const nextDueAfter = (at: Date, intervalMs: number) => new Date(Math.floor((at.getTime() + intervalMs) / MINUTE) * MINUTE)

export function checkLockedMessage(opensAt: Date, now = new Date()) {
  const day = dateKey(opensAt) === dateKey(now) ? '' : ` on ${formatLocalDate(opensAt)}`
  return `This check is locked until ${formatLocalTime(opensAt)}${day}. You will get a notification then.`
}

export const checkLocked = (opensAt: Date) => new HttpError(409, checkLockedMessage(opensAt), 'CHECK_LOCKED')
