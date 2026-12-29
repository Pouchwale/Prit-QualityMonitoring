import { useSyncExternalStore } from 'react'

/** Phones and tablets: every width below the desktop (`lg`) breakpoint, where the bottom menu shows. */
const query = window.matchMedia('(max-width: 1023.98px)')
const subscribe = (onChange: () => void) => {
  query.addEventListener('change', onChange)
  return () => query.removeEventListener('change', onChange)
}

/** Whether the phone layout is showing. For markup that differs; use `lg:` classes for plain styling. */
export const usePhone = () => useSyncExternalStore(subscribe, () => query.matches)
