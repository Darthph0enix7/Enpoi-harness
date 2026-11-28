/**
 * The `files` page: a file browser with no file chosen yet.
 *
 * Its header spans the page: the workspace root's path, the tree's reload,
 * the search-bar toggle, and the directory actions. The pane's navigator fills
 * the page below it and stays shown, so the page draws no navigator toggle;
 * picking a file leaves this page as it is and opens the file where the right
 * Sidebar places it by default.
 *
 * The upstream searchable navigator is the one view; the fork's row operations
 * (create, rename, delete-to-trash, download, copy path) live in its row menu,
 * so there is no separate management tree to switch to.
 */
import { selectSessionDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import { useCallback, useEffect, useLayoutEffect } from 'react'
import type { ReactNode } from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type {
  InjectFace, PropsLocale, PropsRenderFactories, PropsRenderSlots, PropsRuntime, PropsStore,
} from '@deepseek-ai/dsh-client-ui-slots'
import {
  IconPauseOutlineRegular, IconPlayOutlineRegular, IconRefreshOutlineRegular, IconSearchOutlineRegular, PathLabel, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { FilesInjected } from './face.ts'
import { operatorRootOf } from './definition.tsx'
import type {} from './FileNavigator.tsx'
import type {} from './locales.ts'
import type { createFilesStore } from './store.ts'
import css from './FilesBody.module.css'

/** The page's composed props: the tab it draws, its directory-actions seat, the pane records and the tree's face, and copy. */
export type FilesBodyProps =
  & PropsRuntime<'sidebar.right.pane.tab'>
  & PropsRenderSlots<'sidebar.right.tab.files.actions'>
  & PropsRenderFactories
  & PropsStore<ReturnType<typeof createFilesStore>>
  & InjectFace<FilesInjected>
  & PropsLocale<'sidebarFiles'>

/**
 * The `files` page body.
 * @param props - composed slot props.
 * @returns the header above the pane's navigator, or the workspace line.
 */
export function FilesBody(props: FilesBodyProps): ReactNode {
  const {
    useTabInfo, sessionId, useSessions, useStore, actions, refresh, focus, placeBeside,
    setAutoRefresh, renderSlot, renderFactorySlot, t, clearRoot, useContextMenu,
  } = props
  const { tab, panel } = useTabInfo()
  const { getTriggerProps } = useContextMenu()
  const onOpen = useCallback((address: string): void => {
    if (panel.isFloating) tab.actions.openResource(address)
    else tab.actions.openResource(address, { paneId: panel.id })
  }, [tab.actions, panel.id, panel.isFloating])
  useEffect(
    () => tab.actions.bindCommands({ refresh: () => { refresh(panel.id) } }),
    [tab.actions, panel.id, refresh],
  )
  const cwd = useSessions(sessions => selectSessionDirectory(sessions, sessionId))
  const operatorRoot = operatorRootOf(tab.navigation.params)
  const root = operatorRoot ?? cwd
  const operator = operatorRoot !== undefined
  useLayoutEffect(() => {
    if (root === undefined) clearRoot(panel.id)
  }, [root, panel.id, clearRoot])
  // The setting belongs to a listed tree, so there is nothing to set before one.
  const autoRefresh = useStore((store) => {
    const tree = store.byPane[panel.id]?.tree
    return tree?.root === root && (tree?.operator === true) === operator ? tree?.autoRefresh : undefined
  })
  const searchBarOpen = useStore(store => store.byPane[panel.id]?.searchBarOpen) === true
  useEffect(() => root === undefined ? undefined : placeBeside(tab.id), [root, placeBeside, tab.id])

  if (root === undefined) {
    return (
      <div className={css.status} data-files-state="no-workspace">
        <p className={css.statusLine}>{t('noWorkspace')}</p>
      </div>
    )
  }
  const automatic = autoRefresh ?? true
  return (
    <div className={css.page} data-files-page>
      <div className={css.header}>
        <PathLabel path={root} className={css.path} data-files-path
          {...operator ? {} : getTriggerProps({ kind: 'directory', value: { sessionId, path: root } })} />
        <span hidden>
          <button type="button" className={css.tool} aria-label={t('autoRefresh')}
            aria-pressed={automatic} disabled={autoRefresh === undefined} data-files-auto-refresh
            title={t(automatic ? 'autoRefresh.disable' : 'autoRefresh.enable')}
            onClick={() => { setAutoRefresh(panel.id, !automatic) }}>
            {automatic ? <IconPauseOutlineRegular /> : <IconPlayOutlineRegular />}
          </button>
        </span>
        <Tooltip label={t('reload')} shortcutKeys={tab.refreshShortcut?.keys} side="bottom" delayMs={500}>
          <button
            type="button"
            className={css.tool}
            aria-label={t('reload')}
            aria-keyshortcuts={tab.refreshShortcut?.aria}
            data-files-reload
            onClick={() => { refresh(panel.id) }}
          >
            <IconRefreshOutlineRegular />
          </button>
        </Tooltip>
        {!operator && <Tooltip label={t('search.placeholder')} side="bottom" delayMs={500}>
          <button
            type="button"
            className={css.tool}
            aria-label={t('search.placeholder')}
            aria-expanded={searchBarOpen}
            data-files-search-toggle
            onClick={(event) => {
              if (searchBarOpen) {
                event.currentTarget.focus()
                actions.searchBarShown(panel.id, false)
              } else focus(panel.id)
            }}
          >
            <IconSearchOutlineRegular />
          </button>
        </Tooltip>}
        {!operator && <div className={css.externalActions}>
          {renderSlot('sidebar.right.tab.files.actions', { absolutePath: root })}
        </div>}
      </div>
      <div className={css.content} data-files-content data-files-navigator-row>
        {renderFactorySlot('sidebar.files.navigator', { useTabInfo, page: true, onOpen, root: operatorRoot, operator })}
      </div>
    </div>
  )
}
