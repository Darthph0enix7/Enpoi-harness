/** Root-scoped controller for the right Sidebar's Session content. */
import { useLayoutEffect } from 'react'
import type { ReactNode } from 'react'
import type {
  HostObservable, InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SidebarSessionViewSnapshot } from '../session-views.ts'
import type {} from '../contract/slots.ts'
import type { SidebarRightRailState } from '../rail.ts'
import type { SidebarRightRailItem } from '../tab-registry.ts'
import { Rail, type RightbarSeatProps } from './SidebarRight.tsx'
import css from './SidebarRight.module.css'

/** What the root seat injects beyond the framework shares. */
export interface RightbarRootInjected {
  readonly hooks: {
    /** One entry per page kind offering a guide box; what the session-less rail draws. */
    readonly railItems: HostObservable<readonly SidebarRightRailItem[]>
    /** The global rail state: the staged kind while no session exists. */
    readonly rail: HostObservable<SidebarRightRailState>
    /** Selected and retained Session views; background ones stay mounted but hidden. */
    readonly views: HostObservable<readonly SidebarSessionViewSnapshot[]>
  }
  /**
   * Record a rail choice while no session surface exists. The first session's
   * seat applies the staged kind through its own open path.
   * @param kind - the page kind whose rail icon was clicked.
   */
  readonly stageKind: (kind: string) => void
  /**
   * Bind a committed view root, keeping a retired view's reference alive until
   * that root unmounts.
   * @param reference - the framework target this view publishes.
   * @returns releases this committed mount.
   */
  readonly mountView: (reference: SessionReference) => () => void
}

/** Root seat props: frame geometry, the session seats, and the rail's own faces. */
export type RightbarRootProps =
  & PropsRuntime<'rightbar'>
  & PropsRenderSlots<'rightbar.session'>
  & PropsLocale<'sidebarRight'>
  & InjectFace<RightbarRootInjected>

/** One retained Session subtree, hidden while it is not the selected, on-screen one. */
function SessionView({
  view, visible, SessionProvider, renderSlot, mountView, width, viewportWidth, canShow, mobile,
}: Pick<RightbarRootProps, 'SessionProvider' | 'renderSlot' | 'mountView' | 'width' | 'viewportWidth' | 'canShow' | 'mobile'>
  & { readonly view: SidebarSessionViewSnapshot; readonly visible: boolean }): ReactNode {
  useLayoutEffect(() => mountView(view.reference), [mountView, view.reference])
  const active = visible && view.selected
  return (
    <div className={css.session} hidden={!active} data-sidebar-right-session={view.sessionId}>
      <SessionProvider session={view.reference}>
        {renderSlot('rightbar.session', {
          width, viewportWidth, canShow, mobile,
          active,
          retainTab: view.retainTab,
        })}
      </SessionProvider>
    </div>
  )
}

/**
 * Render the Session-bound Sidebar for the current Session and keep retained
 * background Sessions mounted but hidden.
 *
 * The seat stays mounted while a global main panel occupies the center: a
 * global panel replaces the Conversation, not the right column. Unmounting
 * here would let the seat's leave report collapse the frame's right track and
 * the remount would open it again, so switching panels visibly collapsed and
 * restored the right bar. Keeping the seat mounted leaves its presentation
 * report — and therefore the track and the open state — untouched. A
 * background Session whose tabs are still retained likewise stays mounted
 * (hidden) across a Session switch, so switching back reveals the same body.
 * @param props - frame geometry, the rail's faces, and the authorized Session renderers.
 * @returns the retained Session Sidebars, or the session-less icon rail.
 */
export function RightbarRoot({
  usePanelInfo, useViews, SessionProvider, renderSlot, mountView,
  width, viewportWidth, canShow, mobile, useRail, useRailItems, stageKind, t,
}: RightbarRootProps): ReactNode {
  const visible = usePanelInfo(info => info.activePanelId === null)
  const views = useViews(value => value)
  // enpoi: the icon rail is chrome, not session content — it stays mounted in
  // the no-session state (the wizard tour spotlights it before any session
  // exists) and records the operator's kind so the first session opens it.
  if (views.length === 0) {
    return <SessionlessRail useRail={useRail} useRailItems={useRailItems} onSelect={stageKind} t={t} />
  }
  return (
    <>
      {views.map(view => (
        <SessionView
          key={view.sessionId}
          view={view}
          visible={visible}
          SessionProvider={SessionProvider}
          renderSlot={renderSlot}
          mountView={mountView}
          width={width}
          viewportWidth={viewportWidth}
          canShow={canShow}
          mobile={mobile}
        />
      ))}
    </>
  )
}

/** The rail in the no-session state: the page icons and terminal control, no panel. */
function SessionlessRail({ useRail, useRailItems, onSelect, t }: {
  readonly useRail: RightbarRootProps['useRail']
  readonly useRailItems: RightbarRootProps['useRailItems']
  readonly onSelect: (kind: string) => void
  readonly t: RightbarSeatProps['t']
}): ReactNode {
  const items = useRailItems(entries => entries)
  const rail = useRail(state => state)
  return (
    <Rail
      items={items}
      active={rail.kind ?? undefined}
      fullscreen={false}
      autoFullscreen={false}
      onSelect={onSelect}
      t={t}
    />
  )
}
