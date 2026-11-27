import { useEffect, useState } from 'react'

/**
 * useState that survives leaving the page within this browser tab (sessionStorage): filters stay
 * as they were after opening a check's photo or video and coming back. Only the page's own Clear
 * Filters button (setting the default again) clears them. A saved value that cannot be read, or
 * that lacks a field the default has, falls back to the default for that field.
 */
export function usePersistentState<T extends object>(key: string, initial: () => T) {
  const storageKey = `quality.admin.${key}`
  const [value, setValue] = useState<T>(() => {
    const fallback = initial()
    try {
      const raw = sessionStorage.getItem(storageKey)
      if (!raw) return fallback
      const saved = JSON.parse(raw) as Partial<T>
      return saved && typeof saved === 'object' ? { ...fallback, ...saved } : fallback
    } catch {
      return fallback
    }
  })
  useEffect(() => {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(value))
    } catch {
      // Storage full or blocked: the filters still work, they are just not kept.
    }
  }, [storageKey, value])
  return [value, setValue] as const
}

/** The same for a single string (e.g. a search box). */
export function usePersistentString(key: string, initial = '') {
  const [box, setBox] = usePersistentState<{ v: string }>(key, () => ({ v: initial }))
  return [box.v, (v: string) => setBox({ v })] as const
}

/** "a,b,c" → ["a", "b", "c"]; "" → []. Multi-select filters keep their values this way. */
export const splitList = (v: string | undefined | null) => (v ? v.split(',').filter(Boolean) : [])
