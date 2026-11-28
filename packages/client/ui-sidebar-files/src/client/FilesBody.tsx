/**
 * The `files` page: a file browser with no file chosen yet.
 *
 * Its header spans the page: the workspace root's path, the tree's reload,
 * the search-bar toggle, and the directory actions. The pane's navigator fills the page below it and
 * stays shown, so the page draws no navigator toggle; picking a file leaves this page as
 * it is and opens the file where the right Sidebar places it by default
 * (`FileNavigator`).
 */
import { selectSessionDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'
import type { MouseEvent, ReactNode } from 'react'
import clsx from 'clsx'
import type { WorkspaceDirectoryEntry } from '@deepseek-ai/dsh-api-workspace-files/types'
import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type {
  InjectFace, PropsLocale, PropsRenderFactories, PropsRenderSlots, PropsRuntime, PropsStore, TranslateNS,
} from '@deepseek-ai/dsh-client-ui-slots'
import {
  FileTypeIcon, IconEllipsisOutlineMedium, IconFolderCloseRegular, IconFolderOpenRegular, IconPlusOutlineRegular, classifyFileType,
  IconPauseOutlineRegular, IconPlayOutlineRegular, IconRefreshOutlineRegular, IconSearchOutlineRegular, PathLabel, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { FilesInjected } from './face.ts'
import { parentPath } from './face.ts'
import { fileAddressFor, pathPartsOf, relativizeToCwd } from '@deepseek-ai/dsh-util-workspace-path'
import { operatorRootOf } from './definition.tsx'
import { createFsOps, failureMessage, saveDownload } from './fsops.ts'
import { childPath, type FilesTreeState } from './store.ts'
import { failureLine } from './workspace-tree.ts'
import { MENU_LABEL_KEYS, menuItemsOf, menuReducer } from './menu.ts'
import type { MenuActionId, MenuState, MenuTarget, RowTarget } from './menu.ts'
import { RowMenu, type RowMenuItem } from './RowMenu.tsx'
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
    setAutoRefresh, renderSlot, renderFactorySlot, t, useContextMenu, clearRoot,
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
  const [manage, setManage] = useState(false)
  const managing = operator || manage
  useLayoutEffect(() => {
    if (root === undefined) clearRoot(panel.id)
  }, [root, panel.id, clearRoot])
  // The setting belongs to a listed tree, so there is nothing to set before one.
  const autoRefresh = useStore((store) => {
    const tree = store.byPane[panel.id]?.tree
    return tree?.root === root && (tree?.operator === true) === operator ? tree?.autoRefresh : undefined
  })
  const searchBarOpen = useStore(store => store.byPane[panel.id]?.searchBarOpen) === true
  useEffect(() => root === undefined || managing ? undefined : placeBeside(tab.id), [root, managing, placeBeside, tab.id])

  if (root === undefined) {
    return (
      <div className={css.status} data-files-state="no-workspace">
        <p className={css.statusLine}>{t('noWorkspace')}</p>
      </div>
    )
  }
  const automatic = autoRefresh ?? true
  const navigator = managing
    ? <ManagedTree key={JSON.stringify([root, operator])} {...props} root={root} operator={operator} />
    : renderFactorySlot('sidebar.files.navigator', { useTabInfo, page: true, onOpen })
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
        {!managing && <Tooltip label={t('search.placeholder')} side="bottom" delayMs={500}>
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
        {!operator && <Tooltip label={t('menu.manage')} side="bottom" delayMs={500}>
          <button type="button" className={css.tool} aria-label={t('menu.manage')} aria-pressed={manage}
            data-files-manage onClick={() => { setManage(value => !value) }}>
            <IconEllipsisOutlineMedium />
          </button>
        </Tooltip>}
        {!operator && <div className={css.externalActions}>
          {renderSlot('sidebar.right.tab.files.actions', { absolutePath: root })}
        </div>}
      </div>
      <div className={css.content} data-files-content data-files-navigator-row>{navigator}</div>
    </div>
  )
}

/** Natural, case-insensitive name order, so `file2` precedes `file10`. */
const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/** How long one copy item shows its "copied" label, in ms. */
const COPIED_MS = 1200

/**
 * Order one level's entries for display: directories first, then everything
 * else, each group by name. The endpoint's order is a listing fact; this is the
 * reader's.
 * @param entries - the listing as the endpoint returned it.
 * @returns a new array, directories first, then by name within each group.
 */
function orderEntries(entries: readonly WorkspaceDirectoryEntry[]): WorkspaceDirectoryEntry[] {
  return [...entries].sort((left, right) => {
    const group = Number(right.type === 'directory') - Number(left.type === 'directory')
    return group !== 0 ? group : byName.compare(left.name, right.name)
  })
}

/** The row name being renamed in place. */
interface RenameState {
  /** Absolute path of the row being renamed. */
  readonly path: string
  /** The edited basename, as typed. */
  readonly value: string
  /** The host failure to show inline, if any. */
  readonly error: string | null
}

/** The inline new-entry row inside one directory's listing. */
interface CreateState {
  /** Absolute path of the directory the entry is created in. */
  readonly parent: string
  /** Whether the inline row creates a file or a directory. */
  readonly kind: 'file' | 'directory'
  /** The typed basename. */
  readonly value: string
  /** The host failure to show inline, if any. */
  readonly error: string | null
}

/** What every level shares: the tab's tree, the gestures, and the inline editors. */
interface TreeContext {
  readonly state: FilesTreeState
  readonly onToggle: (parent: string, path: string) => void
  readonly onOpen: (path: string) => void
  readonly t: TranslateNS<'sidebarFiles'>
  /** The open row menu, so a trigger can mark itself expanded. */
  readonly menu: MenuState | null
  /** The row being renamed in place, if any. */
  readonly editing: RenameState | null
  /** The inline new-entry row, if any. */
  readonly creating: CreateState | null
  /** Right-click on a row: suppress the browser menu and open that row's menu. */
  readonly onRowMenu: (event: MouseEvent<HTMLElement>, target: RowTarget) => void
  /** The row's 3-dots: open the same menu without opening the row. */
  readonly onDotsMenu: (event: MouseEvent<HTMLButtonElement>, target: RowTarget) => void
  readonly onRenameChange: (pending: RenameState, value: string) => void
  readonly onRenameCommit: (pending: RenameState) => void
  readonly onRenameCancel: () => void
  readonly onCreateChange: (pending: CreateState, value: string) => void
  readonly onCreateCommit: (pending: CreateState) => void
  readonly onCreateCancel: () => void
}

/** The row's inline rename input, pre-filled and selected. */
function RenameInput({ editing, tree }: { editing: RenameState; tree: TreeContext }): ReactNode {
  return (
    <>
      <input
        className={css.editInput}
        value={editing.value}
        autoFocus
        aria-label={tree.t('menu.rename')}
        data-files-rename
        onFocus={(event) => { event.currentTarget.select() }}
        onChange={(event) => { tree.onRenameChange(editing, event.currentTarget.value) }}
        onClick={(event) => { event.stopPropagation() }}
        onKeyDown={(event) => {
          event.stopPropagation()
          if (event.key === 'Enter') {
            event.preventDefault()
            tree.onRenameCommit(editing)
          } else if (event.key === 'Escape') {
            event.preventDefault()
            tree.onRenameCancel()
          }
        }}
      />
      {editing.error !== null && <span className={css.editError} data-files-error>{editing.error}</span>}
    </>
  )
}

/** The inline new-file / new-folder row, drawn first under its directory. */
function CreateRow({ creating, tree }: { creating: CreateState; tree: TreeContext }): ReactNode {
  return (
    <li className={css.item} data-files-row="create">
      <div className={clsx(css.row, css.rowEditing)}>
        <span className={css.icon}>{creating.kind === 'directory' ? <IconFolderCloseRegular /> : <IconPlusOutlineRegular />}</span>
        <input
          className={css.editInput}
          value={creating.value}
          autoFocus
          aria-label={creating.kind === 'directory' ? tree.t('menu.newFolder') : tree.t('menu.newFile')}
          placeholder={creating.kind === 'directory' ? tree.t('create.folderPlaceholder') : tree.t('create.filePlaceholder')}
          data-files-create
          onChange={(event) => { tree.onCreateChange(creating, event.currentTarget.value) }}
          onKeyDown={(event) => {
            event.stopPropagation()
            if (event.key === 'Enter') {
              event.preventDefault()
              tree.onCreateCommit(creating)
            } else if (event.key === 'Escape') {
              event.preventDefault()
              tree.onCreateCancel()
            }
          }}
        />
        {creating.error !== null && <span className={css.editError} data-files-error>{creating.error}</span>}
      </div>
    </li>
  )
}

/** The row's 3-dots trigger, hidden until the row is hovered or keyboard-focused. */
function RowActionButton({ path, target, tree }: { path: string; target: RowTarget; tree: TreeContext }): ReactNode {
  const open = tree.menu !== null && tree.menu.target.kind !== 'root' && tree.menu.target.path === path
  return (
    <button
      type="button"
      className={css.rowAction}
      aria-label={tree.t('menu.trigger')}
      title={tree.t('menu.trigger')}
      aria-haspopup="menu"
      aria-expanded={open}
      data-files-actions
      onClick={(event) => { tree.onDotsMenu(event, target) }}
    >
      <IconEllipsisOutlineMedium />
    </button>
  )
}

/** One entry's row, its actions, and its children when it is an expanded directory. */
function Entry({ parent, entry, tree }: { parent: string; entry: WorkspaceDirectoryEntry; tree: TreeContext }): ReactNode {
  const path = childPath(parent, entry.name)
  const editing = tree.editing !== null && tree.editing.path === path ? tree.editing : null
  if (entry.type === 'directory') {
    const target: RowTarget = { kind: 'directory', path }
    const expanded = tree.state.expanded.includes(path)
    return (
      <li
        className={css.item}
        data-files-entry="directory"
        data-files-path={path}
        onContextMenu={(event) => { tree.onRowMenu(event, target) }}
      >
        {editing !== null
          ? (
            <div className={clsx(css.row, css.rowEditing)}>
              {expanded ? <IconFolderOpenRegular className={css.icon} /> : <IconFolderCloseRegular className={css.icon} />}
              <RenameInput editing={editing} tree={tree} />
            </div>
          )
          : (
            <button type="button" className={css.row} aria-expanded={expanded} onClick={() => { tree.onToggle(parent, path) }}>
              {expanded ? <IconFolderOpenRegular className={css.icon} /> : <IconFolderCloseRegular className={css.icon} />}
              <span className={css.name}>{entry.name}</span>
            </button>
          )}
        <RowActionButton path={path} target={target} tree={tree} />
        {expanded && <ul className={css.level}><Level path={path} tree={tree} /></ul>}
      </li>
    )
  }
  if (entry.type === 'file') {
    const target: RowTarget = { kind: 'file', path }
    return (
      <li
        className={css.item}
        data-files-entry="file"
        data-files-path={path}
        onContextMenu={(event) => { tree.onRowMenu(event, target) }}
      >
        {editing !== null
          ? (
            <div className={clsx(css.row, css.rowEditing)}>
              <FileTypeIcon kind={classifyFileType(entry.name)} size={16} className={css.fileIcon} />
              <RenameInput editing={editing} tree={tree} />
            </div>
          )
          : (
            <button type="button" className={css.row} onClick={() => { tree.onOpen(path) }}>
              <FileTypeIcon kind={classifyFileType(entry.name)} size={16} className={css.fileIcon} />
              <span className={css.name}>{entry.name}</span>
            </button>
          )}
        <RowActionButton path={path} target={target} tree={tree} />
      </li>
    )
  }
  return (
    <li
      className={css.item}
      data-files-entry="other"
      data-files-path={path}
      // Neither a file nor a directory: no row menu, and the browser's own
      // menu stays suppressed like every other row's.
      onContextMenu={(event) => { event.preventDefault(); event.stopPropagation() }}
    >
      <span className={clsx(css.row, css.other)} aria-disabled="true" title={tree.t('entry.other')}>
        <span className={css.name}>{entry.name}</span>
      </span>
    </li>
  )
}

/** One directory's rows: its state while listing, its entries once listed. */
function Level({ path, tree }: { path: string; tree: TreeContext }): ReactNode {
  const { state, t } = tree
  const creating = tree.creating?.parent === path ? tree.creating : null
  const createRow = creating === null ? null : <CreateRow creating={creating} tree={tree} />
  const level = state.levels[path]
  if (level === undefined || level.kind === 'loading') {
    return (
      <>
        {createRow}
        <li className={css.note} data-files-row="loading">{t('loading')}</li>
      </>
    )
  }
  if (level.kind === 'failed') {
    return (
      <>
        {createRow}
        <li className={css.note} data-files-row="failed" data-files-code={level.failure.code}>
          {failureLine(t, level.failure)}
        </li>
      </>
    )
  }
  const entries = orderEntries(level.level.entries)
  return (
    <>
      {createRow}
      {/* A failed reread keeps what the level already showed and says why under it. */}
      {level.failure !== undefined && (
        <li className={css.note} data-files-row="failed" data-files-code={level.failure.code}>
          {failureLine(t, level.failure)}
        </li>
      )}
      {entries.length === 0 && <li className={css.note} data-files-row="empty">{t('empty')}</li>}
      {entries.map(entry => <Entry key={entry.name} parent={path} entry={entry} tree={tree} />)}
      {level.level.truncated && <li className={css.note} data-files-row="truncated">{t('truncated')}</li>}
    </>
  )
}

/** The fork's fenced file operations, using the same pane and watch ownership as the navigator. */
function ManagedTree({ useTabInfo, sessionId, root, operator, useStore, attach, hold, reloadLevel,
  toggle, refresh, scrolled, bodyDrawn, t }: FilesBodyProps & { root: string; operator: boolean }): ReactNode {
  const { tab, panel } = useTabInfo()
  const { signal, actions: tabActions } = tab
  const state = useStore(store => {
    const tree = store.byPane[panel.id]?.tree
    return tree?.root === root && (tree.operator === true) === operator ? tree : undefined
  })
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const drawBody = useCallback((body: HTMLDivElement | null) => {
    bodyRef.current = body
    bodyDrawn(panel.id, tab.contentId, body)
  }, [bodyDrawn, panel.id, tab.contentId])
  useLayoutEffect(() => attach(panel.id, tab.id, signal), [attach, panel.id, tab.id, signal])
  useLayoutEffect(() => hold(panel.id, root, operator), [hold, panel.id, root, operator])
  const [menu, dispatchMenu] = useReducer(menuReducer, null)
  const [editing, setEditing] = useState<RenameState | null>(null)
  const [creating, setCreating] = useState<CreateState | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const fsops = useMemo(createFsOps, [])
  // The element Escape/outside-click hands focus back to: the row (or the
  // empty area) whose gesture opened the menu. Not render state.
  const returnFocusRef = useRef<HTMLElement | null>(null)

  const copied = menu?.copied ?? null
  useEffect(() => {
    if (copied === null) return undefined
    const timer = setTimeout(() => { dispatchMenu({ type: 'copied-clear' }) }, COPIED_MS)
    return () => { clearTimeout(timer) }
  }, [copied])

  const closeMenu = useCallback((): void => {
    dispatchMenu({ type: 'close' })
    returnFocusRef.current?.focus()
  }, [])

  if (state === undefined) return null

  // Mutation reload: re-list exactly the affected directory. `load` is the
  // face's invalidation entry point — it marks the level loading and retires
  // any listing still in flight, so the tree shows the change when it settles.
  const reread = (path: string): void => { reloadLevel(panel.id, root, operator, path) }
  const reportFailure = (error: unknown): void => {
    setNotice(t('error.opFailed', { message: failureMessage(error) }))
  }

  const commitRename = (pending: RenameState): void => {
    const name = pending.value.trim()
    if (name === '') {
      setEditing({ ...pending, error: t('error.emptyName') })
      return
    }
    const path = pending.path
    const parent = parentPath(path)
    if (name === pathPartsOf(path).name) {
      setEditing(null)
      return
    }
    setNotice(null)
    void fsops.rename(sessionId, path, childPath(parent, name)).then(() => {
      setEditing(null)
      reread(parent)
    }).catch((error: unknown) => {
      // Keep the input with what was typed, and say why inline.
      setEditing({ ...pending, error: failureMessage(error) })
    })
  }

  const commitCreate = (pending: CreateState): void => {
    const name = pending.value.trim()
    if (name === '') {
      setCreating({ ...pending, error: t('error.emptyName') })
      return
    }
    const parent = pending.parent
    setNotice(null)
    const operation = pending.kind === 'file'
      ? fsops.create(sessionId, parent, name)
      : fsops.mkdir(sessionId, parent, name)
    void operation.then(() => {
      setCreating(null)
      reread(parent)
    }).catch((error: unknown) => {
      setCreating({ ...pending, error: failureMessage(error) })
    })
  }

  const removeRow = (path: string): void => {
    setNotice(null)
    void fsops.delete(sessionId, path).then(() => { reread(parentPath(path)) }).catch(reportFailure)
  }

  const downloadFile = (path: string): void => {
    setNotice(null)
    void fsops.download(sessionId, path).then((payload) => { saveDownload(payload) }).catch(reportFailure)
  }

  const copyText = (action: 'copy-path' | 'copy-relative', target: MenuTarget): void => {
    setNotice(null)
    const relative = relativizeToCwd(target.path, state.root)
    // The tree's paths are the Host's absolute ones; the relative spelling is
    // what the tree's own root calls the same entry.
    const text = action === 'copy-path' ? childPath(state.root, relative) : relative
    void navigator.clipboard.writeText(text).then(() => {
      dispatchMenu({ type: 'copied', action })
    }).catch(reportFailure)
  }

  const openRowMenu = (event: MouseEvent<HTMLElement>, target: RowTarget): void => {
    event.preventDefault()
    event.stopPropagation()
    returnFocusRef.current = event.currentTarget.querySelector<HTMLElement>('button')
    dispatchMenu({ type: 'open', target, x: event.clientX, y: event.clientY, align: 'start' })
  }

  const openDotsMenu = (event: MouseEvent<HTMLButtonElement>, target: RowTarget): void => {
    // The trigger sits beside the row's own button, but keep the promise the
    // gesture makes explicit: the dots never open or toggle the row.
    event.stopPropagation()
    const rect = event.currentTarget.getBoundingClientRect()
    // The trigger renders inside the row's li, whose first button is the row.
    returnFocusRef.current = (event.currentTarget.closest('li') as HTMLElement).querySelector('button')
    dispatchMenu({ type: 'open', target, x: rect.right, y: rect.bottom + 2, align: 'end' })
  }

  const openAreaMenu = (event: MouseEvent<HTMLDivElement>): void => {
    event.preventDefault()
    returnFocusRef.current = bodyRef.current
    dispatchMenu({ type: 'open', target: { kind: 'root', path: state.root }, x: event.clientX, y: event.clientY, align: 'start' })
  }

  const beginCreate = (target: MenuTarget, kind: 'file' | 'directory'): void => {
    setNotice(null)
    const parent = target.path
    // The inline row lives at the top of the directory's listing: open the
    // directory first when it was collapsed.
    if (!state.expanded.includes(parent)) toggle(panel.id, parentPath(parent), parent, state.expanded)
    setCreating({ parent, kind, value: '', error: null })
  }

  const handleMenuSelect = (id: MenuActionId, open: MenuState): void => {
    // The item table (`menuItemsOf`) is the authority on which actions each
    // target kind gets; the cases below rely on the target their items imply.
    const target = open.target
    switch (id) {
      case 'delete':
        dispatchMenu({ type: 'ask-delete' })
        return
      case 'delete-confirm':
        closeMenu()
        removeRow(target.path)
        return
      case 'open':
        // An operator tree's root is not the session workspace, so its paths
        // must stay absolute in the address; a workspace tree relativizes.
        tabActions.openResource(fileAddressFor(sessionId, state.operator ? undefined : state.root, target.path))
        closeMenu()
        return
      case 'download':
        downloadFile(target.path)
        closeMenu()
        return
      case 'rename':
        setEditing({ path: target.path, value: pathPartsOf(target.path).name, error: null })
        closeMenu()
        return
      case 'copy-path':
      case 'copy-relative':
        copyText(id, target)
        return
      case 'new-file':
      case 'new-folder':
        beginCreate(target, id === 'new-file' ? 'file' : 'directory')
        closeMenu()
        return
      case 'refresh':
        closeMenu()
        refresh(panel.id)
        return
    }
  }

  const menuItems: readonly RowMenuItem[] = menu === null ? [] : menuItemsOf(menu).map(id => ({
    id,
    label: menu.copied === id ? t('copied') : t(MENU_LABEL_KEYS[id]),
    danger: id === 'delete' || id === 'delete-confirm',
  }))

  const tree: TreeContext = {
    state,
    onToggle: (parent, path) => { toggle(panel.id, parent, path, state.expanded) },
    // A workspace row is under the tree's root, so its address is
    // session-relative; an operator row must keep its absolute path, because
    // the root is not the session workspace.
    onOpen: (path) => { tabActions.openResource(fileAddressFor(sessionId, state.operator ? undefined : state.root, path)) },
    t,
    menu,
    editing,
    creating,
    onRowMenu: openRowMenu,
    onDotsMenu: openDotsMenu,
    onRenameChange: (pending, value) => { setEditing({ ...pending, value, error: null }) },
    onRenameCommit: commitRename,
    onRenameCancel: () => { setEditing(null) },
    onCreateChange: (pending, value) => { setCreating({ ...pending, value, error: null }) },
    onCreateCommit: commitCreate,
    onCreateCancel: () => { setCreating(null) },
  }

  return (
    <div className={css.managedTree} data-files-state="tree" data-files-root={state.root}>
      <div
        ref={drawBody}
        className={css.body}
        tabIndex={-1}
        data-files-area
        data-files-body
        onContextMenu={openAreaMenu}
        onScroll={(event) => { scrolled(panel.id, event.currentTarget.scrollTop) }}
      >
        {notice !== null && <div className={css.notice} role="alert" data-files-notice>{notice}</div>}
        <ul className={css.level}><Level path={state.root} tree={tree} /></ul>
      </div>
      {menu !== null && (
        <RowMenu
          menu={menu}
          items={menuItems}
          onSelect={(id) => { handleMenuSelect(id, menu) }}
          onClose={closeMenu}
        />
      )}
    </div>
  )
}
