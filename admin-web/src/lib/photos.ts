import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import type { CheckResult, MediaFile } from '../types'
import { api, errorText } from './api'
import { useAuth } from './auth'

/** A photo or video of a check or its exception (GET /api/photos, backend listPhotos). */
export interface PhotoItem extends MediaFile {
  checkId: string
  result: CheckResult | null
  machineName: string | null
  activityName: string
  workerName: string | null
  /** When the check was sent (or was due, when it was not). */
  takenAt: string
  /** The exception's reason. */
  reason: string | null
  /** The check's PO No. (or its job's); missing on older servers. */
  jobNo?: string | null
}

/** The period and filters of the photos; lists are "a,b,c", empty means all. */
export interface PhotoQuery {
  from: string
  to: string
  workerId?: string
  machineId?: string
  shiftId?: string
  activityId?: string
  departmentId?: string
  itemCode?: string
  jobNo?: string
  result?: string
  /** Photos only or videos only; nothing: both. */
  kind?: 'PHOTO' | 'VIDEO'
}

/** What the photo window shows; PhotosButton opens it from any page. */
export interface PhotoRequest {
  title: string
  detail?: string
  query: PhotoQuery
}

export const PhotosContext = createContext<(request: PhotoRequest) => void>(() => undefined)
export const useOpenPhotos = () => useContext(PhotosContext)

/** The same permissions as the checks list and its photos; the server checks them too. */
export function useCanSeePhotos() {
  const { can } = useAuth()
  return can('checks') || can('dashboard') || can('reports')
}

const PAGE = 48

interface State {
  key: string
  items: PhotoItem[]
  total: number | null
  /** Rows asked for so far: the next page starts here. */
  next: number
  error: string | null
  loading: boolean
}

/** The matching photos, newest first, a page at a time. Null skips loading. */
export function usePhotos(query: PhotoQuery | null) {
  const key = query ? JSON.stringify(query) : ''
  const empty = (k: string): State => ({ key: k, items: [], total: null, next: 0, error: null, loading: k !== '' })
  const [stored, setState] = useState<State>(() => empty(key))
  // Other filters: the old photos are never shown under them, not even for a moment.
  const state = stored.key === key ? stored : empty(key)
  const request = useRef(0)

  const load = useCallback(
    async (offset: number) => {
      if (!key) return
      const id = ++request.current
      setState((s) => ({ ...(s.key === key ? s : { key, items: [], total: null, next: 0 }), error: null, loading: true }))
      try {
        const page = await api.getPage<PhotoItem>('/api/photos', { ...(JSON.parse(key) as PhotoQuery), limit: PAGE, offset })
        if (id !== request.current) return
        setState((s) => {
          const before = offset && s.key === key ? s.items : []
          // New photos move the older ones down a place, so a page can repeat some: each is kept once.
          const seen = new Set(before.map((p) => p.id))
          return {
            key,
            items: [...before, ...page.rows.filter((p) => !seen.has(p.id))],
            total: page.total,
            next: page.rows.length ? offset + page.rows.length : page.total,
            error: null,
            loading: false
          }
        })
      } catch (err) {
        if (id === request.current) setState((s) => ({ ...s, error: errorText(err), loading: false }))
      }
    },
    [key]
  )

  useEffect(() => {
    load(0)
    return () => {
      // Nothing that is still on its way may replace what comes next.
      request.current++
    }
  }, [load])

  const hasMore = state.total !== null && state.next < state.total
  const { loading, next } = state
  const loadMore = useCallback(() => {
    if (hasMore && !loading) load(next)
  }, [hasMore, loading, next, load])
  const reload = useCallback(() => load(0), [load])
  return { items: state.items, total: state.total, error: state.error, loading, hasMore, loadMore, reload }
}
