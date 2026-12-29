import React, { useId } from 'react'
import { createPortal } from 'react-dom'
import { SlidersHorizontal, X } from 'lucide-react'
import { useDialogFocus } from '../../lib/useDialogFocus'
import { Button } from './Button'

/** The square filter button beside a phone page's search or dates, with how many filters are on. */
export const FilterSheetButton: React.FC<{ active: number; onClick: () => void }> = ({ active, onClick }) => (
  <button
    type="button"
    onClick={onClick}
    aria-haspopup="dialog"
    aria-label={active ? `Filters, ${active} on` : 'Filters'}
    className={`relative w-12 h-12 shrink-0 rounded-xl border-2 border-line-strong inline-flex items-center justify-center text-ink active:bg-pw-yellow ${active ? 'bg-pw-yellow' : 'bg-surface'}`}
  >
    <SlidersHorizontal className="w-5 h-5" aria-hidden />
    {active > 0 && (
      <span className="absolute -top-2 -right-1.5 min-w-[22px] h-[22px] px-1 rounded-full border-2 border-pw-ink bg-accent-fill text-white text-[12px] leading-none font-extrabold tabular-nums inline-flex items-center justify-center" aria-hidden>
        {active}
      </span>
    )}
  </button>
)

/**
 * A page's filters on a phone: a panel that rises from the bottom. Filters apply as they are chosen;
 * the main button only closes the panel, and says how much is left. `data-sheet` makes a dropdown
 * inside open in place instead of floating (FilterBar.tsx MultiSelect). With a `footer` of its own the
 * panel has no buttons below, and closes with the X beside its title.
 */
export const FilterSheet: React.FC<{ isOpen: boolean; onClose: () => void; onClear?: () => void; doneLabel?: string; title?: string; footer?: React.ReactNode; children: React.ReactNode }> = ({
  isOpen,
  onClose,
  onClear,
  doneLabel = 'Show',
  title = 'Filter',
  footer,
  children
}) => {
  const ref = useDialogFocus<HTMLDivElement>(isOpen, onClose)
  const titleId = useId()
  if (!isOpen) return null
  return createPortal(
    <div className="fixed inset-0 z-50 flex flex-col justify-end bg-scrim/60 animate-fade-in no-print" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-sheet
        className="animate-sheet-up outline-none bg-surface border-t-2 border-line-strong rounded-t-[24px] flex flex-col max-h-[88dvh]"
      >
        <div className="pt-2.5 px-4 shrink-0">
          <span className="block w-12 h-1.5 mx-auto rounded-full bg-line-strong" aria-hidden />
          <div className="mt-3 flex items-center justify-between gap-3">
            <h2 id={titleId} className="text-[24px] text-ink">{title}</h2>
            {footer && (
              <button type="button" onClick={onClose} aria-label="Close" className="w-11 h-11 -my-2 shrink-0 rounded-full border-2 border-line-strong bg-surface inline-flex items-center justify-center text-ink active:bg-pw-yellow">
                <X className="w-5 h-5" aria-hidden />
              </button>
            )}
          </div>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3 flex flex-col gap-3.5 [&>*]:shrink-0">{children}</div>
        <div className={`shrink-0 px-4 pt-3 pb-[max(16px,env(safe-area-inset-bottom))] border-t-2 border-line ${footer ? '' : 'grid grid-cols-2 gap-3'}`}>
          {footer ?? (
            <>
              <Button size="lg" variant="outline" onClick={onClear ?? onClose}>
                {onClear ? 'Clear' : 'Close'}
              </Button>
              <Button size="lg" variant="danger" className="!bg-accent-fill" onClick={onClose}>
                {doneLabel}
              </Button>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body
  )
}
