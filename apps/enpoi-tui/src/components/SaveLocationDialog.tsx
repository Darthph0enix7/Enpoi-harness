/**
 * ONE save-location dialog for every client-side write.
 *
 * Opens for every export/download/debug save, starts at the last confirmed
 * path, and only calls the request's writer after Enter (through a folder
 * create prompt when needed and an overwrite prompt when the file exists).
 * Esc closes it and writes nothing.
 *
 * @module components/SaveLocationDialog
 */

import React from 'react'
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { Box, Text, useInput, useTerminalSize } from '../ui.js'
import { t } from '../i18n.js'
import { tailWidth, truncateWidth } from '../sessions/format.js'
import { currentAttach } from '../adapter/enpoi-admin.js'
import {
  autocompleteDirectories,
  buildSaveSuggestions,
  displaySavePath,
  expandUserPath,
  initialSaveLocation,
  finishSave,
  joinSavePath,
  processSavePathOptions,
  readSaveLocation,
  recordSaveLocation,
  useSaveRequest,
  validateSaveTarget,
  type SavePathOptions,
  type SaveRequest,
} from '../saveLocation.js'

interface SaveConfirmation {
  readonly kind: 'create-folder' | 'overwrite'
  readonly target: string
  readonly folder: string
}

/** Whether the attached Host listens on this machine (loopback attach). */
function hostIsLocal(): boolean {
  try {
    const attach = currentAttach()
    if (attach === undefined) return true
    const hostname = new URL(attach.baseUrl).hostname.toLowerCase()
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]'
  } catch {
    return false
  }
}

/** Display a path with the home prefix collapsed to `~`. */
function prettyPath(value: string, options: SavePathOptions): string {
  const home = options.home
  if (home !== '' && (value === home || value.startsWith(`${home}/`) || value.startsWith(`${home}\\`))) {
    return `~${value.slice(home.length)}`
  }
  return value
}

/**
 * The shared dialog itself. Mounted once in Chat (and in the full-screen
 * session manager, which replaces Chat).
 */
export function SaveLocationDialog(): React.ReactNode {
  const request = useSaveRequest()
  return request === undefined ? null : <SaveDialog key={request.id ?? 0} request={request} />
}

function SaveDialog({ request }: { request: SaveRequest }): React.ReactNode {
  const { columns, rows } = useTerminalSize()
  const options = React.useMemo(() => processSavePathOptions(), [])
  const memory = React.useMemo(() => readSaveLocation(), [])
  const localHost = React.useMemo(() => hostIsLocal(), [])
  const suggestions = React.useMemo(
    () => buildSaveSuggestions(options, memory, request.workspacePath, localHost),
    [options, memory, request.workspacePath, localHost],
  )
  const initial = React.useMemo(() => {
    const remembered = initialSaveLocation(memory, request.suggestedName, request.kind, options)
    return { dir: remembered.dir ?? suggestions[0] ?? options.home, name: remembered.name }
  }, [memory, options, request.kind, request.suggestedName, suggestions])

  const [dir, setDir] = React.useState(initial.dir)
  const [name, setName] = React.useState(initial.name)
  const [focus, setFocus] = React.useState<'dir' | 'name' | 'save'>('name')
  const [dirDirty, setDirDirty] = React.useState(false)
  /** Highlighted suggestion row; -1 means "nothing highlighted" (Enter saves). */
  const [index, setIndex] = React.useState(0)
  const [suggestionsOpen, setSuggestionsOpen] = React.useState(true)
  const [notice, setNotice] = React.useState<string | undefined>()
  const [confirm, setConfirm] = React.useState<SaveConfirmation | undefined>()

  const completions = React.useMemo(
    () => (focus === 'dir' && dirDirty ? autocompleteDirectories(dir, options) : []),
    [dir, dirDirty, focus, options],
  )
  const choices = focus === 'dir' && dirDirty ? completions : suggestions

  const compact = rows < 16 || columns < 60
  const cardColumns = compact ? columns : Math.min(86, columns - 2)
  const cardRows = compact ? rows : Math.min(20, rows - 2)
  const showList = suggestionsOpen && choices.length > 0 && (!compact || focus !== 'name')
  // Card content rows = cardRows - 2 borders. Six fixed rows (title, folder,
  // file, save, target, hint) plus the list heading must fit before the list
  // gets a row; a fixed 2-row list at 40×12 squeezed the Save row to zero.
  const listRows = compact
    ? Math.min(2, Math.max(0, cardRows - 9), Math.max(0, choices.length))
    : Math.min(8, Math.max(1, cardRows - 11))
  const focusedChoice = showList && choices.length > 0 && index >= 0
    ? Math.min(index, choices.length - 1)
    : -1
  const separator = options.platform === 'win32' ? '\\' : '/'

  const target = React.useMemo(() => displaySavePath(dir, name, options), [dir, name, options])

  const writeTarget = (file: string): void => {
    try {
      if (typeof request.content === 'string') writeFileSync(file, request.content, 'utf8')
      else writeFileSync(file, request.content)
      recordSaveLocation(file, options, undefined, request.kind)
      finishSave(true, file)
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error))
    }
  }

  const accept = (): void => {
    const check = validateSaveTarget(dir, name, options)
    if (check.ok !== true) {
      setNotice(check.error)
      return
    }
    if (check.missingDir) {
      setConfirm({ kind: 'create-folder', target: check.target, folder: expandUserPath(dir, options) })
      return
    }
    if (existsSync(check.target)) {
      setConfirm({ kind: 'overwrite', target: check.target, folder: expandUserPath(dir, options) })
      return
    }
    writeTarget(check.target)
  }

  const runConfirm = (state: SaveConfirmation): void => {
    setConfirm(undefined)
    if (state.kind === 'create-folder') {
      try {
        mkdirSync(state.folder, { recursive: true })
      } catch (error) {
        setNotice(error instanceof Error ? error.message : String(error))
        return
      }
      if (existsSync(state.target)) {
        setConfirm({ kind: 'overwrite', target: state.target, folder: state.folder })
        return
      }
      writeTarget(state.target)
      return
    }
    writeTarget(state.target)
  }

  /** Move the highlight only; the folder field is untouched until accept. */
  const moveHighlight = (delta: 1 | -1): void => {
    if (!suggestionsOpen || choices.length === 0) return
    setIndex(current => {
      if (current < 0) return delta > 0 ? 0 : choices.length - 1
      return (current + delta + choices.length) % choices.length
    })
  }

  /**
   * Accept the highlighted suggestion into the Folder field. The field keeps
   * completing deeper (a trailing separator shows the children); nothing is
   * written and the highlight clears so the next Enter saves.
   */
  const acceptChoice = (value: string): void => {
    const next = prettyPath(value, options)
    setDir(/[\\/]$/u.test(next) ? next : `${next}${separator}`)
    setDirDirty(true)
    setFocus('dir')
    setSuggestionsOpen(true)
    setIndex(-1)
    setNotice(undefined)
  }

  const cycleFocus = (delta: 1 | -1): void => {
    const order = ['dir', 'name', 'save'] as const
    const at = order.indexOf(focus)
    setFocus(order[(at + delta + order.length) % order.length]!)
    // An explicit field switch starts with nothing highlighted: Enter on the
    // File/Save field should commit, not silently reuse a suggestion row.
    setIndex(-1)
  }

  useInput((input, key, event) => {
    event?.stopImmediatePropagation()
    if (confirm !== undefined) {
      if (key.return) { runConfirm(confirm); return }
      if (key.escape) { setConfirm(undefined); return }
      return
    }
    if (key.escape) {
      // First Esc dismisses the suggestion list; a second Esc cancels.
      if (suggestionsOpen && choices.length > 0) {
        setSuggestionsOpen(false)
        setIndex(-1)
      } else finishSave(false)
      return
    }
    if (key.upArrow || key.downArrow) {
      moveHighlight(key.upArrow ? -1 : 1)
      return
    }
    if (key.tab) {
      if (suggestionsOpen && focusedChoice >= 0) {
        const candidate = choices[focusedChoice]
        if (candidate !== undefined) acceptChoice(candidate)
        return
      }
      cycleFocus(key.shift ? -1 : 1)
      return
    }
    if (key.rightArrow) {
      if (suggestionsOpen && focusedChoice >= 0) {
        const candidate = choices[focusedChoice]
        if (candidate !== undefined) acceptChoice(candidate)
      }
      return
    }
    if (key.leftArrow) {
      if (focus === 'name') setFocus('dir')
      else if (focus === 'save') setFocus('name')
      return
    }
    if (key.return) {
      // Enter on a highlighted suggestion accepts it into the field; Enter
      // with no highlight (or on the Save button) commits the write.
      if (suggestionsOpen && focusedChoice >= 0) {
        const candidate = choices[focusedChoice]
        if (candidate !== undefined) { acceptChoice(candidate); return }
      }
      accept()
      return
    }
    if (key.ctrl && input === 'u') {
      if (focus === 'dir') { setDir(''); setDirDirty(true) } else setName('')
      return
    }
    if (key.backspace || key.delete) {
      if (focus === 'dir') {
        setDir(current => current.slice(0, -1))
        setDirDirty(true)
        setIndex(0)
      } else if (focus === 'name') {
        setName(current => current.slice(0, -1))
      }
      if (focus !== 'dir') setIndex(-1)
      setNotice(undefined)
      return
    }
    if (!key.ctrl && !key.meta && input !== '' && !key.return) {
      const typed = input.replace(/\p{Cc}/gu, '')
      if (typed === '') return
      if (focus === 'dir') {
        setDir(current => current + typed)
        setDirDirty(true)
        setIndex(0)
      } else {
        if (focus === 'save') setFocus('name')
        setName(current => current + typed)
        setIndex(-1)
      }
      setNotice(undefined)
    }
  })

  const list = showList ? choices.slice(0, listRows) : []
  const hint = confirm !== undefined
    ? t('save-confirm-hint')
    : t(compact ? 'save-hint-compact' : 'save-hint')
  const borderColor = confirm !== undefined ? 'warning' : 'promptBorder'

  return (
    <Box position="absolute" left={0} top={0} width={columns} height={rows} backgroundColor="toolCardBackground">
      <Box
        position="absolute"
        left={Math.max(0, Math.floor((columns - cardColumns) / 2))}
        top={Math.max(0, Math.floor((rows - cardRows) / 2))}
        width={cardColumns}
        height={cardRows}
        flexDirection="column"
        borderStyle="round"
        borderColor={borderColor}
        backgroundColor="toolCardBackground"
        paddingX={compact ? 0 : 1}
        overflow="hidden"
      >
        <Text bold color="suggestion">{truncateWidth(` ${t('save-title', { kind: request.kind })}`, cardColumns - 2)}</Text>
        <Box height={1} flexShrink={0} flexDirection="row" overflow="hidden" onClick={event => { event.stopImmediatePropagation(); setFocus('dir') }}>
          <Text color={focus === 'dir' ? 'success' : 'subtle'}>{focus === 'dir' ? '❯ ' : '  '}</Text>
          <Text color="inactive">{t('save-folder')} </Text>
          <Text color="text" wrap="truncate-end">{truncateWidth(`${dir}${focus === 'dir' ? '▌' : ''}`, Math.max(4, cardColumns - 14))}</Text>
        </Box>
        <Box height={1} flexShrink={0} flexDirection="row" overflow="hidden" onClick={event => { event.stopImmediatePropagation(); setFocus('name') }}>
          <Text color={focus === 'name' ? 'success' : 'subtle'}>{focus === 'name' ? '❯ ' : '  '}</Text>
          <Text color="inactive">{t('save-filename')} </Text>
          <Text color="text" wrap="truncate-end">{truncateWidth(`${name}${focus === 'name' ? '▌' : ''}`, Math.max(4, cardColumns - 16))}</Text>
        </Box>
        <Box height={1} flexShrink={0} flexDirection="row" overflow="hidden" onClick={event => { event.stopImmediatePropagation(); accept() }}>
          <Text color={focus === 'save' ? 'success' : 'subtle'}>{focus === 'save' ? '❯ ' : '  '}</Text>
          <Text color={focus === 'save' ? 'success' : 'text'} bold>{t('save-button')}</Text>
        </Box>
        {confirm === undefined && showList && (
          <Text color="inactive" wrap="truncate-end">{` ${t(completions.length > 0 ? 'save-matches' : 'save-suggestions')}`}</Text>
        )}
        {confirm === undefined && list.map((choice, at) => (
          <Box
            key={`${choice}-${at}`}
            height={1}
            flexShrink={0}
            flexDirection="row"
            overflow="hidden"
            onClick={event => { event.stopImmediatePropagation(); acceptChoice(choice) }}
          >
            <Text color={at === focusedChoice ? 'success' : 'subtle'}>{at === focusedChoice ? '❯ ' : '  '}</Text>
            <Text color={at === focusedChoice ? 'success' : 'text'} bold={at === focusedChoice} wrap="truncate-end">
              {truncateWidth(prettyPath(choice, options), Math.max(4, cardColumns - 4))}
            </Text>
          </Box>
        ))}
        {confirm !== undefined && (
          <Box flexDirection="column" marginTop={compact ? 0 : 1}>
            <Text color="warning" wrap="wrap">
              {truncateWidth(
                confirm.kind === 'create-folder'
                  ? t('save-create-folder', { path: prettyPath(confirm.folder, options) })
                  : t('save-overwrite', { path: prettyPath(confirm.target, options) }),
                cardColumns - 4,
              )}
            </Text>
          </Box>
        )}
        <Box flexGrow={1} />
        <Box height={1} flexShrink={0} overflow="hidden"><Text color="inactive" wrap="truncate-end">{` ${t('save-target', { path: tailWidth(prettyPath(target, options), Math.max(4, cardColumns - 12)) })}`}</Text></Box>
        {notice !== undefined && <Box height={1} flexShrink={0} overflow="hidden"><Text color="error" wrap="truncate-end">{` ${notice}`}</Text></Box>}
        <Box height={1} flexShrink={0} overflow="hidden"><Text color="inactive" italic wrap="truncate-end">{` ${hint}`}</Text></Box>
      </Box>
    </Box>
  )
}
