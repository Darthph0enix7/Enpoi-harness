/**
 * Files: the Host workspace explorer as a side panel.
 *
 * Data is the owner Remote `sidebarFiles/tree|read|write` over the same
 * fenced `/sidebar/fsops` handlers the Web explorer uses; nothing is read
 * from the TUI's own filesystem for display. Empty workspace and a failed
 * call render different rows so the operator can tell them apart.
 *
 * Navigation contract (chosen scheme, shared by every tree panel):
 * - `←`/`→` belong to the Host panel switcher; `←` is only taken by the tree
 *   when it can collapse one level (close the preview, or go up a directory).
 *   At the workspace root with no preview `←` returns to the Host, which
 *   switches to the previous panel; `→` always switches to the next.
 * - `Enter` opens the selection (descend into a directory, preview a file).
 * - `Backspace` is the explicit "up one level" key.
 *
 * A file preview replaces the list: syntax-highlighted lines with line
 * numbers, `Esc`/`←` closing it first, `e` editing through `$EDITOR` and
 * saving back through the Host write endpoint, `c` copying the absolute
 * path, `d` saving a local copy.
 */
import React from 'react'
import { Box, Text } from '../../ui.js'
import { truncateWidth } from '../../sessions/format.js'
import { TerminalWriteContext } from '../../ink/useTerminalNotification.js'
import { setClipboard } from '../../ink/termio/osc.js'
import { SyntaxText } from '../SyntaxText.js'
import { useSidePanelChannel } from './SidePanelRuntimeContext.js'
import { usePanelInput } from './usePanelInput.js'
import { Frame, Row, Notice, useHostResource, errorMessage, usePanelHints, windowSlice } from './hostPanelKit.js'
import type { KeyHint } from '../keyHints.js'
import { joinPath, parentPath, languageOf, formatSize } from './panelHelpers.js'
import type { PanelProps } from './types.js'
import {
  listSidebarFiles,
  readSidebarFile,
  writeSidebarFile,
  type HostFileEntry,
} from '../../adapter/enpoi-admin.js'
import { editContentInExternalEditor } from '../../utils/externalEditor.js'
import { dirname, join } from 'node:path'
import { requestSave } from '../../saveLocation.js'
import { t } from '../../i18n.js'

interface FileRow {
  readonly id: string
  readonly name: string
  readonly type: HostFileEntry['type'] | 'parent'
  readonly path: string
}

interface Preview {
  readonly path: string
  readonly name: string
  readonly content: string
  readonly sha256: string
  readonly truncated: boolean
  readonly size: number
}

export function FilesPanel({ width, height, focused, visible }: PanelProps): React.ReactNode {
  const channel = useSidePanelChannel()
  const writeRaw = React.useContext(TerminalWriteContext)
  const sessionId = channel.sessionId
  const cwd = channel.workingDirectory ?? channel.cwd
  const [path, setPath] = React.useState('.')
  const [index, setIndex] = React.useState(0)
  const [preview, setPreview] = React.useState<Preview | undefined>(undefined)
  const [scroll, setScroll] = React.useState(0)
  const [busy, setBusy] = React.useState<string | undefined>(undefined)
  const [notice, setNotice] = React.useState<string | undefined>(undefined)
  const state = useHostResource(
    () => listSidebarFiles(sessionId, path, cwd),
    `files:${sessionId}:${path}`,
    visible,
  )

  const rows = React.useMemo<FileRow[]>(() => {
    const entries = state.data?.entries ?? []
    const out: FileRow[] = path === '.'
      ? []
      : [{ id: '__parent', name: '..', type: 'parent', path: parentPath(path) }]
    for (const entry of entries) {
      out.push({ id: `${entry.type}:${entry.name}`, name: entry.name, type: entry.type, path: joinPath(path, entry.name) })
    }
    return out
  }, [state.data, path])

  const clamped = Math.min(index, Math.max(0, rows.length - 1))
  const selected = rows[clamped]
  const dirAbs = state.data?.path ?? cwd
  const contentWidth = Math.max(4, width - 2)

  const notify = React.useCallback((text: string, tone: 'success' | 'warning' | 'error' = 'warning') => {
    channel.notify(text, { color: tone })
  }, [channel])

  // The footer advertises what this mode actually accepts. One declaration
  // feeds the column footer, the frame help row and the `?` overlay.
  const listHints: readonly KeyHint[] = React.useMemo(() => [
    { keys: 'Enter', label: 'open' },
    { keys: '↑/↓', label: 'move' },
    { keys: '←', label: 'up' },
    { keys: 'e', label: 'edit' },
    { keys: 'c', label: 'copy' },
    { keys: 'd', label: 'save' },
    { keys: 'r', label: 'reload' },
  ], [])
  const previewHints: readonly KeyHint[] = React.useMemo(() => [
    { keys: '↑/↓', label: 'scroll' },
    { keys: 'PgUp/PgDn', label: 'page' },
    { keys: 'e', label: 'edit' },
    { keys: 'c', label: 'copy' },
    { keys: 'd', label: 'save' },
    { keys: '←/Esc', label: 'close' },
    { keys: 'r', label: 'reload' },
  ], [])
  const hints = preview === undefined ? listHints : previewHints
  usePanelHints('files', hints)

  const loadPreview = React.useCallback(async (row: FileRow): Promise<Preview> => {
    const file = await readSidebarFile(sessionId, row.path, cwd)
    return {
      path: row.path,
      name: row.name,
      content: file.content,
      sha256: file.sha256,
      truncated: file.truncated,
      size: file.size,
    }
  }, [sessionId, cwd])

  const open = React.useCallback((row: FileRow | undefined) => {
    if (row === undefined) return
    if (row.type === 'directory' || row.type === 'parent') {
      setPath(row.path)
      setIndex(0)
      setPreview(undefined)
      setScroll(0)
      setNotice(undefined)
      return
    }
    setBusy(`opening ${row.name}…`)
    void loadPreview(row).then(next => {
      setPreview(next)
      setScroll(0)
      setNotice(undefined)
    }).catch((error: unknown) => {
      setNotice(`cannot preview ${row.name}: ${errorMessage(error)}`)
    }).finally(() => setBusy(undefined))
  }, [loadPreview])

  /** Resolve the content for an edit/download, reusing an open preview. */
  const currentFile = React.useCallback(async (): Promise<Preview | undefined> => {
    if (preview !== undefined) return preview
    if (selected === undefined || selected.type === 'directory' || selected.type === 'parent') return undefined
    return await loadPreview(selected)
  }, [preview, selected, loadPreview])

  const editSelected = React.useCallback(async () => {
    setBusy('opening editor…')
    try {
      const file = await currentFile()
      if (file === undefined) {
        notify('select a file to edit')
        return
      }
      const outcome = await editContentInExternalEditor(file.content, file.name)
      if (outcome.kind === 'unavailable') {
        notify('set $VISUAL or $EDITOR to edit files here')
        return
      }
      if (outcome.kind === 'failed') {
        notify(`editor failed: ${outcome.message}`, 'error')
        return
      }
      if (outcome.kind === 'unchanged') {
        notify('no changes to save')
        return
      }
      const ack = await writeSidebarFile(sessionId, file.path, outcome.text, file.sha256, false, cwd)
      const next = { ...file, content: outcome.text, sha256: ack.sha256, size: ack.size, truncated: false }
      setPreview(next)
      setNotice(`saved ${file.name} (${formatSize(ack.size)})`)
      notify(`saved ${file.name} via Host`, 'success')
      state.reload()
    } catch (error: unknown) {
      const detail = errorMessage(error)
      notify(/conflict|changed on disk/iu.test(detail) ? 'file changed on disk — reopen it before saving' : detail, 'error')
    } finally {
      setBusy(undefined)
    }
  }, [currentFile, notify, sessionId, cwd, state])

  const copyPath = React.useCallback(async () => {
    let abs: string | undefined
    if (preview !== undefined) abs = join(dirAbs, preview.name)
    else if (selected !== undefined) {
      abs = selected.type === 'parent' ? dirname(dirAbs) : join(dirAbs, selected.name)
    }
    if (abs === undefined) return
    const raw = await setClipboard(abs)
    if (raw) writeRaw?.(raw)
    notify(`copied ${abs}`, 'success')
  }, [preview, selected, dirAbs, writeRaw, notify])

  const download = React.useCallback(async () => {
    setBusy('saving local copy…')
    try {
      const file = await currentFile()
      if (file === undefined) {
        notify('select a file to save')
        return
      }
      requestSave({
        kind: t('save-kind-download'),
        suggestedName: file.name,
        content: file.content,
        workspacePath: channel.cwd,
        onSaved: local => notify(`saved local copy ${local}`, 'success'),
      })
    } catch (error: unknown) {
      notify(`download failed: ${errorMessage(error)}`, 'error')
    } finally {
      setBusy(undefined)
    }
  }, [currentFile, notify])

  const previewLines = preview === undefined ? [] : preview.content.split('\n')
  const viewport = Math.max(1, height - 2)
  const maxScroll = Math.max(0, previewLines.length - (viewport - 1))
  const clampedScroll = Math.min(scroll, maxScroll)
  const listSpace = Math.max(1, height - 2)
  const slice = windowSlice(rows, clamped, listSpace)

  usePanelInput((input, key) => {
    if (key.ctrl || key.meta) return false
    if (preview !== undefined) {
      if (key.escape === true || key.leftArrow === true) { setPreview(undefined); setScroll(0); return true }
      if (key.upArrow === true) { setScroll(value => Math.max(0, Math.min(maxScroll, value) - 1)); return true }
      if (key.downArrow === true) { setScroll(value => Math.min(maxScroll, Math.min(value, maxScroll) + 1)); return true }
      if (key.pageUp === true) { setScroll(value => Math.max(0, Math.min(maxScroll, value) - viewport)); return true }
      if (key.pageDown === true) { setScroll(value => Math.min(maxScroll, Math.min(value, maxScroll) + viewport)); return true }
      if (key.return_ === true) { setPreview(undefined); setScroll(0); return true }
      if (input === 'e') { void editSelected(); return true }
      if (input === 'c') { void copyPath(); return true }
      if (input === 'd') { void download(); return true }
      if (input === 'r') { state.reload(); return true }
      return false
    }
    if (key.upArrow === true) { setIndex(Math.max(0, clamped - 1)); return true }
    if (key.downArrow === true) { setIndex(Math.min(Math.max(0, rows.length - 1), clamped + 1)); return true }
    if (key.return_ === true) { open(selected); return true }
    // `←` collapses one level when it can; otherwise the Host switches panels.
    if (key.leftArrow === true) {
      if (path !== '.') { setPath(parentPath(path)); setIndex(0); setPreview(undefined); setScroll(0); return true }
      return false
    }
    // `→` always belongs to the Host panel switcher in the Files list.
    if (key.rightArrow === true) return false
    if (input === '\x7f' || input === '\b') {
      if (path !== '.') { setPath(parentPath(path)); setIndex(0); setPreview(undefined); setScroll(0); return true }
      return false
    }
    if (input === 'e') { void editSelected(); return true }
    if (input === 'c') { void copyPath(); return true }
    if (input === 'd') { void download(); return true }
    if (input === 'r') { state.reload(); return true }
    return false
  }, { active: focused && visible })

  // ── render ───────────────────────────────────────────────────────────────
  if (preview !== undefined) {
    const numberWidth = String(previewLines.length).length
    const lang = languageOf(preview.name)
    const bodyWidth = Math.max(4, contentWidth - numberWidth - 2)
    const header = `${preview.name}${preview.truncated ? ' · truncated' : ''} · ${previewLines.length} lines · ${formatSize(preview.size)}`
    return (
      <Frame width={width} height={height} title={header} hints={previewHints}>
        {busy !== undefined ? <Notice text={busy} width={width} /> : null}
        {notice !== undefined ? <Notice text={notice} width={width} tone="success" /> : null}
        {previewLines.slice(clampedScroll, clampedScroll + viewport - 1).map((line, offset) => {
          const lineNo = clampedScroll + offset + 1
          const expanded = line.replace(/\t/gu, '  ')
          return (
            <Box key={lineNo} height={1} flexShrink={0} overflow="hidden">
              <Text dimColor>{String(lineNo).padStart(numberWidth)}│</Text>
              <SyntaxText
                text={truncateWidth(expanded, bodyWidth)}
                sourceText={expanded}
                lineIndex={0}
                language={lang}
              />
            </Box>
          )
        })}
      </Frame>
    )
  }

  const branch = channel.gitBranch
  const title = `Files${path === '.' ? '' : ` / ${path}`}${branch === undefined || branch === '' ? '' : ` · ${branch}`}`
  const empty = state.data !== undefined && state.data.entries.length === 0
  return (
    <Frame width={width} height={height} title={title} hints={listHints}>
      {busy !== undefined ? <Notice text={busy} width={width} /> : null}
      {notice !== undefined ? <Notice text={notice} width={width} tone="success" /> : null}
      {state.loading && state.data === undefined ? <Notice text="Loading workspace files…" width={width} /> : null}
      {state.error !== undefined ? <Notice text={`files unavailable: ${state.error}`} width={width} tone="error" /> : null}
      {state.data?.truncated === true ? <Notice text="listing truncated by the Host" width={width} /> : null}
      {empty && state.error === undefined ? <Notice text="This directory is empty." width={width} tone="subtle" /> : null}
      {slice.rows.map(row => (
        <Row
          key={row.id}
          text={row.type === 'directory' ? `▸ ${row.name}/` : row.type === 'parent' ? '↑ ..' : `  ${row.name}`}
          selected={row.id === selected?.id}
          width={width}
          tone={row.type === 'other' ? 'subtle' : undefined}
        />
      ))}
    </Frame>
  )
}


