import React, { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Camera, ChevronLeft, ChevronRight, Pause, Play, RotateCcw, ShieldCheck, Video, Volume2, VolumeX, X, ZoomIn, ZoomOut } from 'lucide-react'
import type { MediaFile } from '../../types'
import { mediaUrl } from '../../lib/api'
import { formatBytes, formatDateTime } from '../../lib/format'
import { useDialogFocus } from '../../lib/useDialogFocus'
import { MAX_ZOOM, useMediaZoom } from '../../lib/useMediaZoom'

interface EvidenceViewerProps {
  media: MediaFile[]
  /** Context shown in the metadata strip. */
  workerName?: string | null
  deviceInfo?: string | null
  compact?: boolean
  /** With compact: a tile for every file instead of the first photo, the first video and "+N". */
  all?: boolean
  /**
   * Heading of this group of evidence, e.g. a parameter name or "Overall evidence".
   * Defaults to "Live camera evidence".
   */
  label?: string
  className?: string
}

/** Shows live-captured photo and video evidence with capture metadata. */
export const EvidenceViewer: React.FC<EvidenceViewerProps> = ({ media, workerName, deviceInfo, compact = false, all = false, label, className = '' }) => {
  const [preview, setPreview] = useState<MediaFile | null>(null)
  // Next and Back go through all of them, in the order they are shown.
  const photos = media.filter((m) => m.kind === 'PHOTO')
  const videos = media.filter((m) => m.kind === 'VIDEO')
  const files = [...photos, ...videos]
  const viewer = preview && <MediaViewer files={files} start={Math.max(0, files.findIndex((f) => f.id === preview.id))} onClose={() => setPreview(null)} />

  if (media.length === 0) {
    return (
      <div className={`flex items-center justify-center gap-2 px-4 py-5 rounded-lg border border-dashed border-line-strong bg-subtle text-[13.5px] text-ink-muted ${className}`}>
        <Camera className="w-4 h-4 text-ink-faint" aria-hidden />
        No photo or video attached{label ? ` for ${label}` : ''}
      </div>
    )
  }

  if (compact) {
    // Table cells: the first photo and a play tile for video, with a "+N" when there is more.
    const shownPhotos = all ? photos : photos.slice(0, 1)
    const shownVideos = all ? videos : videos.slice(0, 1)
    const more = media.length - shownPhotos.length - shownVideos.length
    return (
      <div className={`flex items-center gap-1.5 ${all ? 'flex-wrap' : ''} ${className}`}>
        {shownPhotos.map((p) => (
          <button
            key={p.id}
            type="button"
            onClick={() => setPreview(p)}
            className="w-[44px] h-[44px] lg:w-9 lg:h-9 shrink-0 rounded-md overflow-hidden ring-2 ring-line-strong hover:ring-accent transition-shadow"
            aria-label={`Open evidence photo${p.capturedAt ? ` captured ${formatDateTime(p.capturedAt)}` : ''}`}
            title="Open photo"
          >
            {/* A long list gets the server's small copy; the photo opens at full size. */}
            <img src={`${mediaUrl(p.url)}${all ? '&thumb=1' : ''}`} alt="" loading="lazy" decoding="async" className="w-full h-full object-cover" />
          </button>
        ))}
        {shownVideos.map((v) => (
          <button
            key={v.id}
            type="button"
            onClick={() => setPreview(v)}
            className="w-[44px] h-[44px] lg:w-9 lg:h-9 shrink-0 rounded-md ring-2 ring-line-strong bg-media text-white grid place-items-center hover:ring-accent"
            title="Play video"
            aria-label="Play evidence video"
          >
            <Video className="w-4 h-4" aria-hidden />
          </button>
        ))}
        {more > 0 && (
          <button
            type="button"
            onClick={() => setPreview(files.find((f) => !shownPhotos.includes(f) && !shownVideos.includes(f)) ?? null)}
            className="h-[44px] lg:h-9 px-2 shrink-0 rounded-md text-[14px] font-bold text-ink tabular-nums ring-2 ring-line-strong hover:ring-accent"
            title={`See all ${media.length}`}
            aria-label={`See ${more} more of ${media.length} photos and videos`}
          >
            +{more}
          </button>
        )}
        {viewer}
      </div>
    )
  }

  return (
    <div className={`rounded-lg border border-line bg-surface overflow-hidden ${className}`}>
      <div className="flex items-center gap-2 px-3 py-2 border-b border-line text-[14px] font-semibold text-ink">
        <ShieldCheck className="w-4 h-4 text-success shrink-0" aria-hidden />
        <span className="truncate">{label ?? 'Live camera evidence'}</span>
        {label && <span className="text-[13px] font-normal text-ink-muted whitespace-nowrap">· live camera</span>}
        <span className="ml-auto text-[13px] font-normal text-ink-muted tabular-nums whitespace-nowrap">
          {[photos.length ? `${photos.length} photo${photos.length === 1 ? '' : 's'}` : null, videos.length ? `${videos.length} video${videos.length === 1 ? '' : 's'}` : null]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </div>

      {/* Gallery: one tile per file, the picture on a dark mat and its capture details below. */}
      <div className="grid gap-3 p-3 sm:grid-cols-2 xl:grid-cols-3">
        {files.map((file) => (
          <figure key={file.id} className="min-w-0 rounded-md border border-line overflow-hidden">
            <div className="relative bg-media flex items-center justify-center h-56">
              {file.kind === 'PHOTO' ? (
                <button
                  type="button"
                  onClick={() => setPreview(file)}
                  className="group w-full h-full flex items-center justify-center cursor-zoom-in"
                  aria-label={`Enlarge evidence photo${file.capturedAt ? ` captured ${formatDateTime(file.capturedAt)}` : ''}`}
                >
                  <img src={mediaUrl(file.url)} alt="" loading="lazy" decoding="async" className="max-h-56 w-full object-contain" />
                  <span className="absolute top-2 right-2 w-7 h-7 rounded-md bg-surface/90 text-ink flex items-center justify-center group-hover:bg-surface" aria-hidden>
                    <ZoomIn className="w-4 h-4" />
                  </span>
                </button>
              ) : (
                <>
                  <video src={mediaUrl(file.url)} controls preload="metadata" className="max-h-56 w-full" aria-label="Evidence video" />
                  <button
                    type="button"
                    onClick={(e) => {
                      // The large one plays instead.
                      e.currentTarget.parentElement?.querySelector('video')?.pause()
                      setPreview(file)
                    }}
                    className="absolute top-2 right-2 w-9 h-9 lg:w-7 lg:h-7 rounded-md bg-surface/90 hover:bg-surface text-ink flex items-center justify-center"
                    title="Open large, with zoom"
                    aria-label={`Open evidence video large, with zoom${file.capturedAt ? `, captured ${formatDateTime(file.capturedAt)}` : ''}`}
                  >
                    <ZoomIn className="w-4 h-4" aria-hidden />
                  </button>
                </>
              )}
            </div>
            <figcaption className="px-3 py-2.5 grid grid-cols-2 gap-x-3 gap-y-2">
              <Meta label={file.kind === 'PHOTO' ? 'Photo captured' : 'Video captured'} value={formatDateTime(file.capturedAt)} />
              <Meta label="Size" value={sizeText(file)} title={storageNote(file)} />
              <Meta label="SHA-256" value={`${file.sha256.slice(0, 16)}…`} mono title={file.sha256} />
              <Meta label="Uploaded" value={formatDateTime(file.createdAt)} />
            </figcaption>
          </figure>
        ))}
      </div>

      {(workerName || deviceInfo) && (
        <div className="px-3 py-2 border-t border-line grid grid-cols-2 gap-3 bg-subtle/60">
          {workerName && <Meta label="Captured by" value={workerName} />}
          {deviceInfo && <Meta label="Device" value={deviceInfo} />}
        </div>
      )}

      {viewer}
    </div>
  )
}

/** "420 KB · 1420×3072 · 12 s" */
function sizeText(file: MediaFile) {
  return [
    formatBytes(file.sizeBytes),
    file.width && file.height ? `${file.width}×${file.height}` : null,
    file.durationSeconds != null ? `${Math.round(file.durationSeconds)} s` : null
  ]
    .filter(Boolean)
    .join(' · ')
}

/** How the file was stored, shown on hover: "Compressed from 2.0 MB". */
function storageNote(file: MediaFile) {
  if (file.processing === 'PENDING') return 'Being compressed; the uploaded video is shown until then.'
  if (file.processing === 'COMPRESSED' && file.originalSizeBytes) return `Compressed for storage from ${formatBytes(file.originalSizeBytes)}`
  if (file.processing === 'FAILED') return 'Stored as uploaded (it could not be compressed).'
  return 'Stored as uploaded.'
}

const Meta: React.FC<{ label: string; value: string; mono?: boolean; title?: string }> = ({ label, value, mono, title }) => (
  <div className="min-w-0">
    <div className="text-[12.5px] text-ink-muted">{label}</div>
    <div className={`text-[13.5px] font-medium text-ink truncate ${mono ? 'font-mono' : ''}`} title={title ?? value}>
      {value}
    </div>
  </div>
)

const viewerButton = 'w-10 h-10 shrink-0 flex items-center justify-center rounded-md text-white/80 hover:text-white hover:bg-white/10'

/** Zooming keeps the button focused at its limit (aria-disabled), so the keyboard still works there. */
const ZoomButton: React.FC<{ label: string; off: boolean; onClick: () => void; children: React.ReactNode }> = ({ label, off, onClick, children }) => (
  <button type="button" onClick={onClick} aria-disabled={off} aria-label={label} title={label} className={`w-10 h-10 shrink-0 flex items-center justify-center rounded-full ${off ? 'opacity-40 cursor-not-allowed' : 'hover:bg-subtle'}`}>
    {children}
  </button>
)

/**
 * The photo or video at full size, with zoom (lib/useMediaZoom.ts). Escape, the backdrop or Close
 * shuts it; focus returns to the thumbnail. A zoomed video's own controls would leave the screen
 * with the picture, so a fixed bar replaces them until it fits again. The big side buttons and the
 * left and right arrow keys go to the next and the previous file (the keys move a zoomed picture instead).
 *
 * `total` and `onNearEnd`: more files than are loaded; they are asked for before the last one is reached.
 */
export function MediaViewer<T extends MediaFile>({
  files,
  start,
  total = files.length,
  caption,
  onNearEnd,
  onClose
}: {
  files: T[]
  start: number
  total?: number
  /** Shown under the picture instead of when it was captured and its SHA-256. */
  caption?: (file: T) => React.ReactNode
  onNearEnd?: () => void
  onClose: () => void
}) {
  // By id, so a file stays open when others arrive before it.
  const [openId, setOpenId] = useState(files[start].id)
  const index = Math.max(0, files.findIndex((f) => f.id === openId))
  const file = files[index]
  const nearEnd = index >= files.length - 4
  useEffect(() => {
    if (nearEnd) onNearEnd?.()
  }, [nearEnd, onNearEnd])
  const dialogRef = useDialogFocus<HTMLDivElement>(true, onClose)
  const isPhoto = file.kind === 'PHOTO'
  const photoRef = useRef<HTMLImageElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const z = useMediaZoom(isPhoto ? photoRef : videoRef)
  const what = isPhoto ? 'Evidence photo' : 'Evidence video'
  const zoomed = z.zoom > 1
  const go = (step: number) => {
    const next = files[index + step]
    if (!next) return
    z.reset()
    setOpenId(next.id)
  }
  const onKeyDown = (e: React.KeyboardEvent) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
    // A focused video or its position bar uses the arrows itself.
    const ownArrows = e.target instanceof HTMLVideoElement || e.target instanceof HTMLInputElement
    if (step && !zoomed && !ownArrows && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      go(step)
    } else z.onKeyDown(e)
  }
  // On the page's root, so a dialog this was opened from does not close with it.
  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-media/90 p-2 sm:p-4"
      onClick={(e) => {
        e.stopPropagation()
        onClose()
      }}
    >
      <div
        className="max-w-6xl w-full h-full flex flex-col outline-none"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
        role="dialog"
        aria-modal="true"
        aria-label={`${what} captured ${formatDateTime(file.capturedAt)}`}
        ref={dialogRef}
        tabIndex={-1}
      >
        <div className="relative mb-2 flex justify-center">
          {total > 1 && (
            <span className="absolute left-1 top-0 h-10 flex items-center text-[15px] font-bold text-white tabular-nums" aria-live="polite">
              {index + 1} / {Math.max(total, files.length)}
            </span>
          )}
          <div className="flex items-center gap-1 px-1 rounded-full border border-line-strong bg-surface text-ink" role="group" aria-label="Zoom">
            <ZoomButton label="Zoom out" off={!zoomed} onClick={z.zoomOut}>
              <ZoomOut className="w-5 h-5" aria-hidden />
            </ZoomButton>
            <span className="w-12 text-center text-[14px] font-semibold tabular-nums" aria-live="polite">
              {Math.round(z.zoom * 100)}%
            </span>
            <ZoomButton label="Zoom in" off={z.zoom >= MAX_ZOOM} onClick={z.zoomIn}>
              <ZoomIn className="w-5 h-5" aria-hidden />
            </ZoomButton>
            <ZoomButton label="Reset zoom" off={!zoomed} onClick={z.reset}>
              <RotateCcw className="w-4.5 h-4.5" aria-hidden />
            </ZoomButton>
          </div>
          <button type="button" onClick={onClose} className={`${viewerButton} absolute right-0 top-0`} aria-label={`Close ${what.toLowerCase()}`} title="Close" data-autofocus>
            <X className="w-5 h-5" />
          </button>
        </div>
        <div className="relative flex-1 min-h-0">
        <div {...z.stageProps} className="relative w-full h-full overflow-hidden rounded-md touch-none select-none">
          {isPhoto ? (
            <img
              key={file.id}
              ref={photoRef}
              src={mediaUrl(file.url)}
              alt={`${what} captured ${formatDateTime(file.capturedAt)}`}
              draggable={false}
              onDoubleClick={z.onDoubleClick}
              style={z.mediaStyle}
              className="w-full h-full object-contain"
            />
          ) : (
            <video
              key={file.id}
              ref={videoRef}
              src={mediaUrl(file.url)}
              controls={!zoomed}
              autoPlay
              playsInline
              style={z.mediaStyle}
              className="w-full h-full object-contain"
              aria-label={what}
            />
          )}
        </div>
        {files.length > 1 && (
          <>
            <StepButton label="Back" side="left-1" off={index === 0} onClick={() => go(-1)}>
              <ChevronLeft className="w-8 h-8" aria-hidden />
            </StepButton>
            <StepButton label="Next" side="right-1" off={index === files.length - 1} onClick={() => go(1)}>
              <ChevronRight className="w-8 h-8" aria-hidden />
            </StepButton>
          </>
        )}
        </div>
        {/* Its space is kept, so the zoom buttons do not move when it appears. */}
        {!isPhoto && <div className="mt-1 h-10">{zoomed && <VideoBar key={file.id} videoRef={videoRef} />}</div>}
        {caption ? (
          <div className="mt-2">{caption(file)}</div>
        ) : (
          <div className="mt-2 flex items-center gap-1.5 text-[13px] text-white/80 font-mono break-all">
            {file.kind === 'VIDEO' && <Play className="w-3 h-3 shrink-0" aria-hidden />}
            Captured {formatDateTime(file.capturedAt)} · SHA-256 {file.sha256}
          </div>
        )}
      </div>
    </div>,
    document.body
  )
}

/** Next or Back, over the side of the picture. It keeps the focus on the last file (aria-disabled). */
const StepButton: React.FC<{ label: string; side: string; off: boolean; onClick: () => void; children: React.ReactNode }> = ({ label, side, off, onClick, children }) => (
  <button
    type="button"
    onClick={onClick}
    aria-disabled={off}
    aria-label={label}
    title={label}
    className={`absolute ${side} top-1/2 -translate-y-1/2 w-14 h-14 rounded-full border-2 border-pw-ink bg-white text-pw-ink flex items-center justify-center ${off ? 'opacity-30 cursor-not-allowed' : 'hover:bg-pw-pink'}`}
  >
    {children}
  </button>
)

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`

/** Play, position and sound of the zoomed video. */
const VideoBar: React.FC<{ videoRef: React.RefObject<HTMLVideoElement | null> }> = ({ videoRef }) => {
  const [state, setState] = useState({ paused: true, muted: false, time: 0, length: 0 })
  useEffect(() => {
    const v = videoRef.current
    if (!v) return
    const read = () => setState({ paused: v.paused, muted: v.muted, time: v.currentTime, length: Number.isFinite(v.duration) ? v.duration : 0 })
    const events = ['play', 'pause', 'ended', 'timeupdate', 'seeked', 'volumechange', 'durationchange']
    read()
    for (const e of events) v.addEventListener(e, read)
    return () => {
      for (const e of events) v.removeEventListener(e, read)
    }
  }, [videoRef])

  const toggle = () => {
    const v = videoRef.current
    if (!v) return
    if (v.paused) void v.play().catch(() => undefined)
    else v.pause()
  }
  return (
    <div className="flex items-center gap-2 text-white">
      <button type="button" onClick={toggle} className={viewerButton} aria-label={state.paused ? 'Play' : 'Pause'} title={state.paused ? 'Play' : 'Pause'}>
        {state.paused ? <Play className="w-5 h-5" aria-hidden /> : <Pause className="w-5 h-5" aria-hidden />}
      </button>
      <input
        type="range"
        min={0}
        max={state.length || 1}
        step={0.1}
        value={state.time}
        disabled={!state.length}
        onChange={(e) => {
          if (videoRef.current) videoRef.current.currentTime = Number(e.target.value)
        }}
        className="flex-1 min-w-0 h-10 accent-pw-pink"
        aria-label="Position in the video"
        aria-valuetext={`${clock(state.time)} of ${clock(state.length)}`}
      />
      <span className="text-[13px] tabular-nums whitespace-nowrap">
        {clock(state.time)} / {clock(state.length)}
      </span>
      <button
        type="button"
        onClick={() => {
          if (videoRef.current) videoRef.current.muted = !videoRef.current.muted
        }}
        className={viewerButton}
        aria-label={state.muted ? 'Sound on' : 'Sound off'}
        title={state.muted ? 'Sound on' : 'Sound off'}
      >
        {state.muted ? <VolumeX className="w-5 h-5" aria-hidden /> : <Volume2 className="w-5 h-5" aria-hidden />}
      </button>
    </div>
  )
}
