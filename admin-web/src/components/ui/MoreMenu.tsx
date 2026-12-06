import React, { useEffect, useId, useRef, useState } from 'react'
import { MoreHorizontal } from 'lucide-react'

export interface MoreMenuItem {
  label: string
  icon?: React.ReactNode
  onClick: () => void
  /** Red text for destructive actions. */
  tone?: 'neutral' | 'danger'
  disabled?: boolean
}

/**
 * A "..." button with a small popover of actions. Closes on an outside click, Escape or choosing
 * an item; arrow keys, Home and End move between items. Falsy entries in `items` are skipped, so
 * permission checks can be written inline: `canEdit && { ... }`.
 */
export const MoreMenu: React.FC<{
  items: (MoreMenuItem | false | null | undefined)[]
  /** Accessible name and tooltip of the button. */
  label?: string
  align?: 'left' | 'right'
  className?: string
}> = ({ items, label = 'More actions', align = 'right', className = '' }) => {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const menuId = useId()
  const list = items.filter((i): i is MoreMenuItem => !!i)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false)
        button.current?.focus()
      }
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  // Focus the first item when the menu opens.
  useEffect(() => {
    if (open) box.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus()
  }, [open])

  if (list.length === 0) return null

  const onMenuKey = (e: React.KeyboardEvent) => {
    const els = Array.from(box.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])
    const i = els.indexOf(document.activeElement as HTMLButtonElement)
    const go = (n: number) => {
      e.preventDefault()
      els[(n + els.length) % els.length]?.focus()
    }
    if (e.key === 'ArrowDown') go(i + 1)
    else if (e.key === 'ArrowUp') go(i - 1)
    else if (e.key === 'Home') go(0)
    else if (e.key === 'End') go(els.length - 1)
    else if (e.key === 'Tab') setOpen(false)
  }

  return (
    <div className={`relative inline-block ${className}`} ref={box}>
      <button
        ref={button}
        type="button"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={(e) => {
          e.stopPropagation()
          setOpen((o) => !o)
        }}
        className="inline-flex items-center justify-center w-10 h-10 lg:w-8 lg:h-8 rounded-full border border-line-strong bg-surface text-ink hover:bg-pw-pink focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-pw-pink focus-visible:ring-offset-2 transition-colors"
      >
        <MoreHorizontal className="w-4 h-4" aria-hidden />
      </button>
      {open && (
        <div
          id={menuId}
          role="menu"
          aria-label={label}
          onKeyDown={onMenuKey}
          onClick={(e) => e.stopPropagation()}
          className={`absolute z-40 mt-1 min-w-[190px] py-1 rounded-lg border border-line-strong bg-surface shadow-[3px_3px_0_0_var(--color-line-strong)] ${align === 'right' ? 'right-0' : 'left-0'}`}
        >
          {list.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              disabled={item.disabled}
              onClick={() => {
                setOpen(false)
                button.current?.focus()
                item.onClick()
              }}
              className={`w-full flex items-center gap-2 px-3 py-2 text-left text-[13.5px] font-medium focus-visible:outline-none focus-visible:bg-subtle hover:bg-subtle disabled:opacity-40 disabled:cursor-not-allowed ${
                item.tone === 'danger' ? 'text-missed' : 'text-ink'
              }`}
            >
              {item.icon && <span className="shrink-0 [&>svg]:w-4 [&>svg]:h-4" aria-hidden>{item.icon}</span>}
              <span>{item.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
