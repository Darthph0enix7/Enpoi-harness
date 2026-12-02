/**
 * Small shared chrome for the Enpoi Host panels (Files, Capabilities,
 * Watchtower, Live debug): one framed surface, one-line rows, a resource hook
 * that fails closed, and a windowing helper. Kept apart from the panels so a
 * new Host panel does not re-implement the loading/error/paging contract.
 */
import React from 'react'
import { Box, Text } from '../../ui.js'
import { truncateWidth } from '../../sessions/format.js'
import { listWindow } from '../listWindow.js'
import { KeyHintBar, type KeyHint } from '../keyHints.js'
import { panelStore } from './PanelStore.js'

/**
 * Declare this panel's keys ONCE. The column footer and the `?` overlay read
 * the same array from panelStore; a panel that also renders its own help row
 * passes the same array to `Frame hints`.
 */
export function usePanelHints(id: string, hints: readonly KeyHint[]): void {
  const signature = hints.map(hint => `${hint.keys}\u0000${hint.label}`).join('\u0001')
  React.useEffect(() => {
    panelStore.setKeyHints(id, hints)
    // No unmount cleanup: opening the `?` overlay unmounts the panel body, and
    // clearing here would blank the very legend being displayed. A real
    // unregistration deletes the PanelStore entry anyway.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, signature])
}

export interface ResourceState<T> {
  readonly data?: T
  readonly error?: string
  readonly loading: boolean
}

/** Load once per `key` change while visible; `reload()` refreshes. */
export function useHostResource<T>(
  load: () => Promise<T>,
  key: string,
  visible: boolean,
): ResourceState<T> & { reload(): void } {
  const loadRef = React.useRef(load)
  loadRef.current = load
  const [state, setState] = React.useState<ResourceState<T>>({ loading: true })
  const [nonce, setNonce] = React.useState(0)
  const reload = React.useCallback(() => setNonce(value => value + 1), [])
  React.useEffect(() => {
    if (!visible) return undefined
    let live = true
    setState(previous => ({ ...previous, loading: true, error: undefined }))
    loadRef.current().then(data => {
      if (live) setState({ data, loading: false })
    }).catch((error: unknown) => {
      if (live) setState({ error: errorMessage(error), loading: false })
    })
    return () => { live = false }
  }, [visible, key, nonce])
  return { ...state, reload }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Re-run `reload` on an interval while the panel is visible. */
export function useReloadInterval(reload: () => void, visible: boolean, everyMs: number): void {
  const reloadRef = React.useRef(reload)
  reloadRef.current = reload
  React.useEffect(() => {
    if (!visible) return undefined
    const timer = setInterval(() => reloadRef.current(), everyMs)
    timer.unref?.()
    return () => clearInterval(timer)
  }, [visible, everyMs])
}

export function Frame({ width, height, title, help, hints, children }: {
  width: number
  height: number
  title: string
  help?: string
  /** Structured key declaration: fitted with `… ? more` when narrow. */
  hints?: readonly import('../keyHints.js').KeyHint[]
  children: React.ReactNode
}): React.ReactNode {
  const helpText = hints === undefined ? (help ?? '') : undefined
  return (
    <Box flexDirection="column" width={width} height={height} overflow="hidden">
      <Box height={1} flexShrink={0}>
        <Text bold>{truncateWidth(title, Math.max(1, width - 1))}</Text>
      </Box>
      <Box flexDirection="column" flexGrow={1} flexShrink={1} overflow="hidden">{children}</Box>
      <Box height={1} flexShrink={0}>
        {hints === undefined
          ? <Text dimColor>{truncateWidth(helpText ?? '', Math.max(1, width - 1))}</Text>
          : <KeyHintBar hints={hints} columns={width} />}
      </Box>
    </Box>
  )
}

export function Row({ text, selected, width, tone, bold }: {
  text: string
  selected: boolean
  width: number
  tone?: 'error' | 'warning' | 'success' | 'subtle' | 'accent'
  bold?: boolean
}): React.ReactNode {
  return (
    <Box height={1} flexShrink={0} overflow="hidden">
      <Text
        color={selected ? 'suggestion' : tone}
        bold={selected || bold === true}
      >
        {selected ? '❯ ' : '  '}{truncateWidth(text, Math.max(1, width - 2))}
      </Text>
    </Box>
  )
}

export function Notice({ text, width, tone = 'warning' }: {
  text: string
  width: number
  tone?: 'warning' | 'error' | 'subtle' | 'success'
}): React.ReactNode {
  return <Row text={text} selected={false} width={width} tone={tone} />
}

/** Window rows of height 1 around `index`, bounded to `height` rows. */
export function windowSlice<T>(rows: readonly T[], index: number, height: number): { rows: readonly T[]; start: number } {
  if (rows.length === 0) return { rows, start: 0 }
  const { start, end } = listWindow(rows.map(() => 1), index, Math.max(1, height))
  return { rows: rows.slice(start, end), start }
}
