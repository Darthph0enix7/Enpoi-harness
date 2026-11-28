/** Portaled child menu presentation; interaction state belongs to useMenuSubmenu. */
import type { CSSProperties, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import { menuHoverAllowed, type useMenuSubmenu } from './useMenuSubmenu.ts'
import { menuIconColumns, MenuRow, renderMenuDecoration } from './MenuRow.tsx'
import { IconChevronLeftOutlineRegular } from './icons/index.tsx'
import { MenuSurface } from './MenuSurface.tsx'
import { supportsCssAnchorPositioning } from './css-anchors.ts'
import { overlayTopMargin } from './overlay-top-margin.ts'
import css from './Menu.module.css'

/** Name the parent card anchor, and hide the child card until its layout is known. */
function anchors(submenu: ReturnType<typeof useMenuSubmenu>, hidden: boolean): CSSProperties & Record<`--dsh-submenu-${string}`, string> {
  return { '--dsh-submenu-parent': submenu.parentAnchor, ...hidden ? { visibility: 'hidden' } : {} }
}

/**
 * Measured fixed placement for engines without CSS anchor positioning. The
 * side card sits beside the parent card on the row's top edge, flipped left
 * when it cannot fit right; the page layout takes the parent card's place.
 * @param submenu - measured parent/trigger geometry and the active layout.
 * @returns the overriding inline style, or undefined when anchors are supported.
 */
function fixedPlacement(submenu: ReturnType<typeof useMenuSubmenu>): CSSProperties | undefined {
  if (supportsCssAnchorPositioning()) return undefined
  const measurement = submenu.measurement
  if (measurement === null) return undefined
  const margin = 12
  const vw = window.innerWidth
  const vh = window.innerHeight
  if (submenu.page) {
    const width = Math.min(measurement.parentWidth, Math.max(0, vw - margin * 2))
    const left = Math.min(Math.max(measurement.parentLeft, margin), Math.max(margin, vw - margin - width))
    const top = Math.max(overlayTopMargin(margin), Math.min(measurement.parentTop, vh - margin))
    return { position: 'fixed', left, top, right: 'auto', bottom: 'auto', margin: 0, justifySelf: 'auto', alignSelf: 'auto', minWidth: width }
  }
  let left = measurement.parentRight + 4
  if (left + measurement.width > vw - margin) left = measurement.parentLeft - 4 - measurement.width
  left = Math.min(Math.max(left, margin), Math.max(margin, vw - margin - measurement.width))
  const top = Math.min(Math.max(measurement.triggerTop, overlayTopMargin(margin)), Math.max(margin, vh - margin - measurement.height))
  return { position: 'fixed', left, top, right: 'auto', bottom: 'auto', margin: 0, justifySelf: 'auto', alignSelf: 'auto' }
}

/** Render one child list with a non-selecting back row in single-page placement.
 * @param props - active entry, submenu operations, and shared row presentation options.
 * @returns a body portal that preserves child DOM identity across placement changes.
 */
export function SubmenuPanel({ entry, submenu, compact, dense, contextual, backLabel, onSelect, onClose, afterSelection }: {
  entry: NonNullable<ReturnType<typeof useMenuSubmenu>['entry']>
  submenu: ReturnType<typeof useMenuSubmenu>
  compact: boolean
  dense: boolean
  contextual: boolean
  backLabel: ReactNode
  onSelect: ((id: string) => void) | undefined
  onClose: () => void
  afterSelection: () => void
}) {
  const columns = menuIconColumns(entry.submenu, contextual)
  return createPortal(<MenuSurface ref={submenu.panelRef} compact={compact}
    className={clsx(css.submenu, css.scrollable, dense && css.denseList, compact && css.compactList)}
    style={{ ...anchors(submenu, submenu.hidden), ...fixedPlacement(submenu) }}
    data-submenu-layout={submenu.measured ? submenu.page ? 'page' : 'side' : undefined}
    data-contextual={contextual ? '' : undefined} role="menu" onPointerEnter={submenu.cancelClose}
    onPointerLeave={(event) => { if (menuHoverAllowed(event)) submenu.leave() }}
    onContextMenu={contextual ? (event) => { event.preventDefault(); event.stopPropagation(); onClose() } : undefined}
    onClick={(event) => { event.stopPropagation(); afterSelection() }}>
    {submenu.page && <>
      <MenuRow data-menu-back="" icon={<IconChevronLeftOutlineRegular className={css.check} />}
        onClick={submenu.returnToParent}>{backLabel}</MenuRow>
      <div className={css.separator} role="separator" />
    </>}
    <div className={css.viewport} role="presentation">
      {entry.submenu.map(sub => 'type' in sub ? renderMenuDecoration(sub)
        : <MenuRow key={sub.id} icon={sub.icon} reserveIcon={columns.has(sub)} disabled={sub.disabled}
          danger={sub.danger} shortcut={sub.shortcut} onClick={() => { onSelect?.(sub.id) }}>{sub.label}</MenuRow>)}
    </div>
  </MenuSurface>, document.body)
}
