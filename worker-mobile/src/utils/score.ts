import { dateKey } from './dates'

/**
 * Today only: the Today screen's score badge and the Score tab's "My performance" card both use this,
 * so the two always show the same score.
 */
export const TODAY_RANGE = () => {
  const today = dateKey(new Date())
  return { from: today, to: today }
}
