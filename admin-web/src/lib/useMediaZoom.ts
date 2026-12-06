import { useCallback, useEffect, useRef, useState } from 'react'

export const MAX_ZOOM = 6
const STEP = 0.5
const DOUBLE_CLICK_ZOOM = 2.5
/** How far an arrow key moves the zoomed picture, in pixels. */
const PAN_STEP = 80

interface View {
  /** 1 = the whole picture fits. */
  zoom: number
  x: number
  y: number
}
const FIT: View = { zoom: 1, x: 0, y: 0 }

/**
 * Zoom and pan of one photo or video inside a fixed "stage": buttons, mouse wheel (at the pointer),
 * pinch, double click (photos), drag, and the keys + - 0 and the arrows. The media fills the stage with
 * object-contain; its own edges, not the empty bands beside it, limit how far it moves.
 */
export function useMediaZoom(mediaRef: React.RefObject<HTMLImageElement | HTMLVideoElement | null>) {
  const stageRef = useRef<HTMLDivElement>(null)
  const [view, setView] = useState<View>(FIT)
  const [dragging, setDragging] = useState(false)
  const pointers = useRef(new Map<number, { x: number; y: number }>())

  const limit = useCallback(({ zoom, x, y }: View): View => {
    const stage = stageRef.current
    const media = mediaRef.current
    const z = Math.min(MAX_ZOOM, Math.max(1, zoom))
    if (!stage || z === 1) return z === 1 ? FIT : { zoom: z, x, y }
    const { clientWidth: w, clientHeight: h } = stage
    const natural = media instanceof HTMLVideoElement ? [media.videoWidth, media.videoHeight] : [media?.naturalWidth, media?.naturalHeight]
    const ratio = natural[0] && natural[1] ? natural[0] / natural[1] : w / h
    const maxX = Math.max(0, (Math.min(w, h * ratio) * z - w) / 2)
    const maxY = Math.max(0, (Math.min(h, w / ratio) * z - h) / 2)
    return { zoom: z, x: Math.min(maxX, Math.max(-maxX, x)), y: Math.min(maxY, Math.max(-maxY, y)) }
  }, [mediaRef])

  /** Changes the zoom, keeping what is under the point (screen coordinates; the middle if none) in place. */
  const zoomTo = useCallback(
    (next: (zoom: number) => number, clientX?: number, clientY?: number) => {
      const box = stageRef.current?.getBoundingClientRect()
      const px = box && clientX !== undefined ? clientX - box.left - box.width / 2 : 0
      const py = box && clientY !== undefined ? clientY - box.top - box.height / 2 : 0
      setView((v) => {
        const zoom = Math.min(MAX_ZOOM, Math.max(1, next(v.zoom)))
        const k = zoom / v.zoom
        return limit({ zoom, x: px - (px - v.x) * k, y: py - (py - v.y) * k })
      })
    },
    [limit]
  )
  const pan = useCallback((dx: number, dy: number) => setView((v) => limit({ ...v, x: v.x + dx, y: v.y + dy })), [limit])

  const zoomIn = () => zoomTo((z) => z + STEP)
  const zoomOut = () => zoomTo((z) => z - STEP)
  const reset = () => setView(FIT)

  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    // Added by hand: React's wheel listener is passive, so the page behind would scroll too.
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      zoomTo((z) => z * Math.exp(-Math.max(-100, Math.min(100, e.deltaY)) * 0.002), e.clientX, e.clientY)
    }
    const onResize = () => setView(limit)
    stage.addEventListener('wheel', onWheel, { passive: false })
    window.addEventListener('resize', onResize)
    return () => {
      stage.removeEventListener('wheel', onWheel)
      window.removeEventListener('resize', onResize)
    }
  }, [limit, zoomTo])

  const release = (e: React.PointerEvent) => {
    pointers.current.delete(e.pointerId)
    if (!pointers.current.size) setDragging(false)
  }

  const stageProps = {
    ref: stageRef,
    onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return
      pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
      // Not zoomed: one finger or the mouse is left to the video's own controls.
      if (view.zoom === 1 && pointers.current.size < 2) return
      for (const id of pointers.current.keys()) e.currentTarget.setPointerCapture(id)
      setDragging(true)
    },
    onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => {
      const last = pointers.current.get(e.pointerId)
      if (!last) return
      const now = { x: e.clientX, y: e.clientY }
      const other = [...pointers.current].find(([id]) => id !== e.pointerId)?.[1]
      pointers.current.set(e.pointerId, now)
      if (other) {
        const before = Math.hypot(last.x - other.x, last.y - other.y)
        const after = Math.hypot(now.x - other.x, now.y - other.y)
        if (before > 0) zoomTo((z) => (z * after) / before, (now.x + other.x) / 2, (now.y + other.y) / 2)
        pan((now.x - last.x) / 2, (now.y - last.y) / 2)
      } else if (dragging) {
        pan(now.x - last.x, now.y - last.y)
      }
    },
    onPointerUp: release,
    onPointerCancel: release,
    onPointerLeave: release
  }

  const onDoubleClick = (e: React.MouseEvent) => (view.zoom > 1 ? reset() : zoomTo(() => DOUBLE_CLICK_ZOOM, e.clientX, e.clientY))

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return
    if (e.key === '+' || e.key === '=') zoomIn()
    else if (e.key === '-') zoomOut()
    else if (e.key === '0') reset()
    else if (view.zoom > 1 && !(e.target instanceof HTMLInputElement) && e.key.startsWith('Arrow')) {
      pan(e.key === 'ArrowLeft' ? PAN_STEP : e.key === 'ArrowRight' ? -PAN_STEP : 0, e.key === 'ArrowUp' ? PAN_STEP : e.key === 'ArrowDown' ? -PAN_STEP : 0)
    } else return
    e.preventDefault()
  }

  return {
    zoom: view.zoom,
    dragging,
    zoomIn,
    zoomOut,
    reset,
    stageProps,
    mediaStyle: {
      transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`,
      cursor: dragging ? 'grabbing' : view.zoom > 1 ? 'grab' : undefined
    } satisfies React.CSSProperties,
    onDoubleClick,
    onKeyDown
  }
}
