import React, { useContext } from 'react'
import { useLocation } from 'react-router-dom'
import { ModuleTabsSlot } from '../layout/ModuleTabs'
import { InfoTip } from '../ui/Card'
import { MODULES, tabFromPath, type ModuleId } from '../../lib/routes'

interface PageHeaderProps {
  title: string
  /** One short line under the title. Long explanations go in `info`, shown on an info icon. */
  description?: React.ReactNode
  /** Help text for the page, behind an info icon next to the title. */
  info?: string
  /** A small icon tile before the title. */
  icon?: React.ReactNode
  actions?: React.ReactNode
  /** Views of a module with more than one page, shown under the title (Quality Monitoring). */
  tabs?: React.ReactNode
  /** Controls on the same line as the module's tabs, at its right end. */
  beside?: React.ReactNode
}

/** Each module's band colour: the brand colours in turn, so moving between modules is felt. */
const BAND: Record<ModuleId, 'pink' | 'blue' | 'orange'> = {
  today: 'pink',
  todo: 'orange',
  performance: 'pink',
  rollCheck: 'orange',
  workers: 'blue',
  leave: 'pink',
  reports: 'blue',
  settings: 'orange'
}

/**
 * Page title as a PouchWale header band: a full-width brand colour field with the module's name
 * above a big ALL CAPS title, a one-line description, actions on the right and a zigzag edge below
 * (index.css .page-band). The module's view tabs, when given, follow under the band.
 * On phones the header already shows the title, so the band shrinks to one plain line: the
 * description with the actions beside it.
 */
export const PageHeader: React.FC<PageHeaderProps> = ({ title, description, info, icon, actions, tabs, beside }) => {
  const { pathname } = useLocation()
  const moduleTabs = useContext(ModuleTabsSlot)
  const tab = tabFromPath(pathname)
  const moduleId = (Object.keys(MODULES) as ModuleId[]).find((id) => tab && MODULES[id].views.includes(tab))
  const color = moduleId ? BAND[moduleId] : 'pink'
  const eyebrow = moduleId && MODULES[moduleId].label.toLowerCase() !== title.toLowerCase() ? MODULES[moduleId].label : null
  return (
    <>
      <div className="page-band" style={{ '--band': `var(--color-band-${color})` } as React.CSSProperties}>
        <div className="flex max-lg:flex-wrap items-center justify-between gap-x-3 gap-y-2 lg:gap-4">
          <div className="flex items-center gap-3.5 min-w-0 max-lg:flex-1 max-lg:basis-[150px]">
            {icon && (
              <span className="hidden lg:flex w-12 h-12 shrink-0 rounded-full border-2 border-pw-ink bg-white text-pw-ink items-center justify-center shadow-[3px_3px_0_0_#111111]" aria-hidden>
                {icon}
              </span>
            )}
            <div className="min-w-0">
              {eyebrow && <div className="hidden lg:block text-[12.5px] font-extrabold uppercase tracking-[0.08em] text-white/90 mb-1.5">{eyebrow}</div>}
              <h1 className="max-lg:sr-only flex items-center gap-2 text-[46px] leading-[0.92] text-white [&_button]:text-white">
                {title}
                {info && <InfoTip text={info} />}
              </h1>
              {description && (
                <p className="text-[14px] lg:text-[17px] font-bold text-ink-muted lg:text-white lg:mt-2 max-w-[760px] line-clamp-2">
                  {description}
                  {info && <InfoTip text={info} className="lg:hidden ml-1.5 align-middle" />}
                </p>
              )}
            </div>
          </div>
          {actions && <div className="page-band-actions flex items-center gap-2 flex-wrap">{actions}</div>}
        </div>
      </div>
      {beside ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          {moduleTabs}
          <div className="flex items-center gap-2.5 ml-auto">{beside}</div>
        </div>
      ) : (
        moduleTabs
      )}
      {tabs}
    </>
  )
}
