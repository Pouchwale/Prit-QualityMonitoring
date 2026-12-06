import React, { useCallback, useEffect, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { Camera, Play, X } from 'lucide-react'
import { mediaUrl } from '../../lib/api'
import { formatDateTime } from '../../lib/format'
import { PhotosContext, useCanSeePhotos, useOpenPhotos, usePhotos, type PhotoItem, type PhotoRequest } from '../../lib/photos'
import { useDialogFocus } from '../../lib/useDialogFocus'
import { Button, type ButtonProps } from './Button'
import { MediaViewer } from './EvidenceViewer'

const placeOf = (p: PhotoItem) => p.machineName ?? p.activityName
const isException = (p: PhotoItem) => p.result === 'EXCEPTION'

const ResultChip: React.FC<{ photo: PhotoItem }> = ({ photo }) =>
  photo.result === 'COMPLETED' || isException(photo) ? (
    <span
      className={`inline-flex items-center h-6 px-2 rounded-full ring-2 ring-inset text-[13px] font-extrabold ${
        isException(photo) ? 'bg-exception-bg text-exception ring-exception-line' : 'bg-success-bg text-success ring-success-line'
      }`}
    >
      {isException(photo) ? 'Exception' : 'Done'}
    </span>
  ) : null

/**
 * Big photos with where, who and when. Click one to open it large; Next and Back go through all of
 * them, loading more on the way.
 */
export const PhotoWall: React.FC<{ photos: ReturnType<typeof usePhotos> }> = ({ photos }) => {
  const { items, total, error, loading, hasMore, loadMore, reload } = photos
  const [open, setOpen] = useState<number | null>(null)

  if (total === null) {
    return error ? (
      <div className="card px-4 py-10 text-center" role="alert">
        <p className="mb-4 text-[17px] font-bold text-missed">{error}</p>
        <Button size="lg" variant="primary" onClick={reload}>
          Try again
        </Button>
      </div>
    ) : (
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-6 gap-3" role="status" aria-label="Loading photos">
        {Array.from({ length: 8 }, (_, i) => (
          <div key={i} className="aspect-[3/4] rounded-lg bg-line animate-pulse" />
        ))}
      </div>
    )
  }
  if (total === 0) {
    return (
      <div className="card px-4 py-14 flex flex-col items-center gap-3 text-center">
        <Camera className="w-10 h-10 text-ink-faint" aria-hidden />
        <p className="text-[19px] font-bold text-ink">No photos here yet</p>
      </div>
    )
  }

  return (
    <div className="space-y-5">
      <ul className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-6 gap-3">
        {items.map((p, i) => (
          <li key={p.id} className="min-w-0">
            <button
              type="button"
              onClick={() => setOpen(i)}
              aria-label={`Open ${p.kind === 'PHOTO' ? 'photo' : 'video'}: ${[placeOf(p), p.workerName, formatDateTime(p.takenAt)].filter(Boolean).join(', ')}`}
              className="card card-lift w-full h-full flex flex-col overflow-hidden text-left focus-visible:outline-3"
            >
              <span className="relative block w-full aspect-square shrink-0 overflow-hidden bg-media">
                {p.kind === 'PHOTO' ? (
                  <img src={`${mediaUrl(p.url)}&thumb=1`} alt="" loading="lazy" decoding="async" className="absolute inset-0 w-full h-full object-cover" />
                ) : (
                  <span className="w-full h-full grid place-content-center justify-items-center gap-2 text-white">
                    <Play className="w-12 h-12" aria-hidden />
                    <span className="text-[15px] font-bold">Video</span>
                  </span>
                )}
              </span>
              <span className="block w-full min-w-0 p-2.5 space-y-1">
                <span className="block text-[16px] font-extrabold text-ink truncate">{placeOf(p)}</span>
                {p.workerName && <span className="block text-[14.5px] text-ink-secondary truncate">{p.workerName}</span>}
                <span className="block text-[13.5px] text-ink-muted tabular-nums">{formatDateTime(p.takenAt)}</span>
                <ResultChip photo={p} />
              </span>
            </button>
          </li>
        ))}
      </ul>

      <div className="flex flex-col items-center gap-2 pb-2">
        <p className="text-[15px] text-ink-muted tabular-nums" aria-live="polite">
          {items.length.toLocaleString('en-IN')} of {total.toLocaleString('en-IN')}
        </p>
        {error && (
          <p className="text-[15px] font-bold text-missed" role="alert">
            {error}
          </p>
        )}
        {hasMore && (
          <Button size="lg" variant="primary" onClick={loadMore} loading={loading}>
            Show more photos
          </Button>
        )}
      </div>

      {open !== null && items[open] && (
        <MediaViewer
          files={items}
          start={open}
          total={total}
          onNearEnd={loadMore}
          onClose={() => setOpen(null)}
          caption={(p) => (
            <div className="text-center text-white">
              <div className="text-[18px] font-extrabold">{[p.machineName, p.activityName].filter(Boolean).join(' · ')}</div>
              <div className="text-[15px]">{[p.workerName, formatDateTime(p.takenAt)].filter(Boolean).join(' · ')}</div>
              {isException(p) && <div className="text-[15px] font-bold text-pw-yellow">Exception{p.reason ? `: ${p.reason}` : ''}</div>}
            </div>
          )}
        />
      )}
    </div>
  )
}

/** Holds the photo window that PhotosButton opens over any page; going to another page closes it. */
export const PhotosProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { pathname } = useLocation()
  const [shown, setShown] = useState<{ request: PhotoRequest; pathname: string } | null>(null)
  const open = useCallback((request: PhotoRequest) => setShown({ request, pathname }), [pathname])
  const close = useCallback(() => setShown(null), [])
  return (
    <PhotosContext.Provider value={open}>
      {children}
      {shown && shown.pathname === pathname && <PhotosWindow request={shown.request} onClose={close} />}
    </PhotosContext.Provider>
  )
}

const PhotosWindow: React.FC<{ request: PhotoRequest; onClose: () => void }> = ({ request, onClose }) => {
  const dialogRef = useDialogFocus<HTMLDivElement>(true, onClose)
  const photos = usePhotos(request.query)
  // The page behind stays where it was.
  useEffect(() => {
    const main = document.querySelector<HTMLElement>('main')
    if (!main) return
    const before = main.style.overflowY
    main.style.overflowY = 'hidden'
    return () => {
      main.style.overflowY = before
    }
  }, [])
  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-canvas outline-none no-print" role="dialog" aria-modal="true" aria-label={`Photos: ${request.title}`} ref={dialogRef} tabIndex={-1}>
      <div className="flex items-center justify-between gap-3 px-3 sm:px-5 py-3 border-b border-line-strong bg-surface">
        <div className="min-w-0">
          <h2 className="text-[24px] leading-tight text-ink truncate">{request.title}</h2>
          {request.detail && <p className="text-[14.5px] text-ink-muted truncate">{request.detail}</p>}
        </div>
        <Button size="lg" variant="outline" onClick={onClose} icon={<X className="w-5 h-5" />} data-autofocus>
          Close
        </Button>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto p-3 sm:p-5">
        <div className="mx-auto w-full max-w-[1680px]">
          <PhotoWall photos={photos} />
        </div>
      </div>
    </div>
  )
}

/** Opens the photos of a worker, a report or a period over the page. Hidden from accounts that may not see photos. */
export const PhotosButton: React.FC<PhotoRequest & { label?: string; /** Icon only, in tight rows. */ compact?: boolean } & Pick<ButtonProps, 'size' | 'variant' | 'className'>> = ({
  title,
  detail,
  query,
  label = 'See photos',
  compact = false,
  size = 'sm',
  variant = 'outline',
  className
}) => {
  const allowed = useCanSeePhotos()
  const open = useOpenPhotos()
  if (!allowed) return null
  const name = `See photos: ${title}`
  return (
    <Button size={size} variant={variant} className={className} onClick={() => open({ title, detail, query })} icon={<Camera className="w-4 h-4" />} aria-label={name} title={name}>
      {compact ? null : label}
    </Button>
  )
}
