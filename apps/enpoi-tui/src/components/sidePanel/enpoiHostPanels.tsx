/**
 * Enpoi Host side panels: model fleet, tool groups and whiteboard.
 *
 * Each panel is an ordinary built-in panel over the existing PanelStore; the
 * data comes from `src/adapter/enpoi-admin.ts`, which calls the same owner
 * Remote APIs the Web uses. A Host that lacks an endpoint (or is not attached)
 * gets one visible fail-closed line — the panel never invents local state.
 */
import React from 'react'
import { Box, Text } from '../../ui.js'
import { truncateWidth } from '../../sessions/format.js'
import { listWindow } from '../listWindow.js'
import { useSidePanelChannel, useSidePanelOpenFleet } from './SidePanelRuntimeContext.js'
import { buildFleetCategories, fleetRouteLabel, readFleetData, type FleetData } from '../../adapter/enpoi-fleet.js'
import { usePanelInput } from './usePanelInput.js'
import type { PanelProps } from './types.js'
import {
  HostUnavailableError,
  listToolGroups,
  mutateFenced,
  ORCH_NAMESPACE,
  orchestrationValue,
  readWhiteboard,
  setToolGroups,
  type HostToolGroupRow,
  type HostWhiteboard,
} from '../../adapter/enpoi-admin.js'

interface ResourceState<T> {
  readonly data?: T
  readonly error?: string
  readonly loading: boolean
}

/** Load once per `key` change while the panel is visible; `r` refreshes. */
function useHostResource<T>(load: () => Promise<T>, key: string, visible: boolean): ResourceState<T> & { reload(): void } {
  const loadRef = React.useRef(load)
  loadRef.current = load
  const [state, setState] = React.useState<ResourceState<T>>({ loading: true })
  const [nonce, setNonce] = React.useState(0)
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
  return { ...state, reload: () => setNonce(value => value + 1) }
}

function errorMessage(error: unknown): string {
  if (error instanceof HostUnavailableError) return error.message
  return error instanceof Error ? error.message : String(error)
}

function Frame({ width, height, title, help, children }: {
  width: number
  height: number
  title: string
  help: string
  children: React.ReactNode
}): React.ReactNode {
  return (
    <Box flexDirection="column" width={width} height={height} overflow="hidden">
      <Box height={1} flexShrink={0}>
        <Text bold>{truncateWidth(title, Math.max(1, width - 1))}</Text>
      </Box>
      <Box flexDirection="column" flexGrow={1} flexShrink={1} overflow="hidden">{children}</Box>
      <Box height={1} flexShrink={0}>
        <Text dimColor>{truncateWidth(help, Math.max(1, width - 1))}</Text>
      </Box>
    </Box>
  )
}

function Row({ text, selected, width, tone }: {
  text: string
  selected: boolean
  width: number
  tone?: 'error' | 'warning' | 'success' | 'subtle'
}): React.ReactNode {
  return (
    <Box height={1} flexShrink={0} overflow="hidden">
      <Text color={selected ? 'suggestion' : tone} bold={selected}>
        {selected ? '❯ ' : '  '}{truncateWidth(text, Math.max(1, width - 2))}
      </Text>
    </Box>
  )
}

function Notice({ text, width, tone = 'warning' }: { text: string; width: number; tone?: 'warning' | 'error' }): React.ReactNode {
  return <Row text={text} selected={false} width={width} tone={tone} />
}

function windowSlice<T>(rows: readonly T[], index: number, height: number): { rows: readonly T[]; start: number } {
  if (rows.length === 0) return { rows, start: 0 }
  const max = Math.max(1, height)
  const { start, end } = listWindow(rows.map(() => 1), index, max)
  return { rows: rows.slice(start, end), start }
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

// ── fleet roles ──────────────────────────────────────────────────────────
//
// The old "Model fleet" panel listed every provider and model, which is just
// the picker again in a narrower box. This panel answers the one question the
// sidebar is good at — which route does each role actually run — and hands
// editing to the full-screen /settings fleet page (Enter/o).

interface FleetRoleRow {
  readonly id: string
  readonly kind: 'header' | 'seat'
  readonly label: string
  readonly detail: string
}

function seatRoute(data: FleetData, seatId: string): string {
  const selection = data.personas[seatId]
  if (selection === undefined || selection === null) return 'inherit'
  if (selection.chain !== undefined) {
    const chain = data.chains.find(entry => entry.id === selection.chain)
    if (selection.provider === '' && selection.model === '') return `group ${chain?.label ?? selection.chain}`
    return `group ${chain?.label ?? selection.chain} · ${selection.provider}/${selection.model}`
  }
  return fleetRouteLabel(selection)
}

export function FleetPanel({ width, height, focused, visible }: PanelProps): React.ReactNode {
  const channel = useSidePanelChannel()
  const openFleet = useSidePanelOpenFleet()
  const [index, setIndex] = React.useState(0)
  const state = useHostResource(() => readFleetData(), `fleet:${channel.sessionId}`, visible)

  const rows = React.useMemo<FleetRoleRow[]>(() => {
    const data = state.data
    if (data === undefined) return []
    const out: FleetRoleRow[] = []
    for (const category of buildFleetCategories(data)) {
      out.push({ id: `header:${category.key}`, kind: 'header', label: category.title, detail: `${category.seats.length} roles` })
      for (const seat of category.seats) {
        out.push({
          id: `seat:${seat.id}`,
          kind: 'seat',
          label: seat.name,
          detail: seatRoute(data, seat.id),
        })
      }
    }
    return out
  }, [state.data])

  const selectable = rows.filter(row => row.kind !== 'header')
  const clamped = Math.min(index, Math.max(0, selectable.length - 1))
  const selected = selectable[clamped]

  usePanelInput((input, key) => {
    if (key.ctrl || key.meta) return false
    if (key.upArrow) { setIndex(Math.max(0, clamped - 1)); return true }
    if (key.downArrow) { setIndex(Math.min(Math.max(0, selectable.length - 1), clamped + 1)); return true }
    if (input === 'r') { state.reload(); return true }
    if (key.return_ === true || input === 'o') {
      if (openFleet === undefined) {
        channel.notify('Open /settings fleet to edit role routes.')
      } else openFleet()
      return true
    }
    return false
  }, { active: focused && visible })

  const slice = windowSlice(rows, Math.max(0, rows.findIndex(row => row.id === selected?.id)), Math.max(1, height - 2))
  return (
    <Frame width={width} height={height} title="Fleet roles" help="↑/↓ · Enter/o open /fleet · r reload">
      {state.loading && state.data === undefined ? <Notice text="Loading fleet roles…" width={width} tone="warning" /> : null}
      {state.error !== undefined ? <Notice text={`not available from this Host: ${state.error}`} width={width} tone="error" /> : null}
      {state.data !== undefined && rows.length === 0 ? <Notice text="No roles declared by this Host." width={width} tone="warning" /> : null}
      {slice.rows.map(row => (
        <Row
          key={row.id}
          text={row.kind === 'header' ? row.label : `${row.label} — ${row.detail}`}
          selected={row.kind !== 'header' && row.id === selected?.id}
          width={width}
          tone={row.kind === 'header' ? 'subtle' : undefined}
        />
      ))}
    </Frame>
  )
}

// ── tool groups ──────────────────────────────────────────────────────────

interface ToolGroupRow {
  readonly id: string
  readonly label: string
  readonly attached: boolean
  readonly enabled: boolean
  readonly mode: string
  readonly purpose: string
  readonly attachable: boolean
  readonly tone?: 'subtle'
}

export function ToolGroupsPanel({ width, height, focused, visible }: PanelProps): React.ReactNode {
  const channel = useSidePanelChannel()
  const sessionId = channel.sessionId
  const [index, setIndex] = React.useState(0)
  const [notice, setNotice] = React.useState<string | undefined>(undefined)
  const state = useHostResource(() => listToolGroups(sessionId), `toolgroups:${sessionId}`, visible)

  const rows = React.useMemo<ToolGroupRow[]>(() => {
    const data = state.data
    if (data === undefined) return []
    return data.groups.map((group: HostToolGroupRow) => {
      const attachable = group.mode === 'on-demand' && group.enabled
      return {
        id: group.id,
        label: group.label,
        attached: group.attached,
        enabled: group.enabled,
        mode: group.mode,
        purpose: group.purpose,
        attachable,
        ...(group.enabled ? {} : { tone: 'subtle' as const }),
      }
    })
  }, [state.data])

  const clamped = Math.min(index, Math.max(0, rows.length - 1))
  const selected = rows[clamped]
  /** A session composed without a preset has no seat, so the Host returns no rows. */
  const noPreset = state.data !== undefined && rows.length === 0 && (channel.agentPreset ?? '') === ''

  const apply = React.useCallback(() => {
    if (selected === undefined) return
    if (!selected.attachable) {
      setNotice(selected.mode === 'static'
        ? `${selected.label} is a static group; it is always on and cannot be attached or detached.`
        : `${selected.label} is disabled in Host settings; enable it before attaching.`)
      return
    }
    setNotice('saving tool group…')
    const attach = selected.attached ? [] : [selected.id]
    const detach = selected.attached ? [selected.id] : []
    void setToolGroups(sessionId, attach, detach).then(result => {
      setNotice(`attached: ${result.attached.join(', ') || '(none)'}`)
      state.reload()
    }).catch((error: unknown) => setNotice(errorMessage(error)))
  }, [selected, sessionId, state])

  const toggleEnabled = React.useCallback(() => {
    if (selected === undefined) return
    const id = selected.id
    setNotice('saving group setting…')
    void mutateFenced(ORCH_NAMESPACE, view => {
      const groups = record(record(orchestrationValue(view)['toolGroups'])['groups'])
      const current = record(groups[id])
      return [{ op: 'set', path: ['toolGroups', 'groups', id], value: { ...current, enabled: current['enabled'] === false } }]
    }).then(() => { setNotice('group setting updated'); state.reload() })
      .catch((error: unknown) => setNotice(`refused: ${errorMessage(error)}`))
  }, [selected, state])

  usePanelInput((input, key) => {
    if (key.ctrl || key.meta) return false
    if (key.upArrow) { setIndex(Math.max(0, clamped - 1)); return true }
    if (key.downArrow) { setIndex(Math.min(Math.max(0, rows.length - 1), clamped + 1)); return true }
    if (input === 'r') { state.reload(); return true }
    if (input === ' ' || key.return_) { apply(); return true }
    if (input === 'e') { toggleEnabled(); return true }
    return false
  }, { active: focused && visible })

  const slice = windowSlice(rows, clamped, Math.max(1, height - 2))
  return (
    <Frame width={width} height={height} title="Tool groups" help="↑/↓ · space attach/detach · e enable/disable · r reload">
      {state.loading && state.data === undefined ? <Notice text="Loading session tool groups…" width={width} tone="warning" /> : null}
      {state.error !== undefined ? <Notice text={`not available from this Host: ${state.error}`} width={width} tone="error" /> : null}
      {notice !== undefined ? <Notice text={notice} width={width} tone="warning" /> : null}
      {noPreset ? <Notice text="This session has no agent preset, so the Host exposes no seat tool groups." width={width} /> : null}
      {state.data !== undefined && rows.length === 0 && !noPreset
        ? <Notice text="No enabled on-demand tool groups are visible to this session's seat." width={width} />
        : null}
      {slice.rows.map(row => (
        <Row
          key={row.id}
          text={`${row.attached ? '●' : '○'} ${row.label} — ${row.enabled ? (row.mode === 'static' ? 'static' : 'enabled') : 'disabled'} · ${row.mode}${row.purpose === '' ? '' : ` · ${row.purpose}`}`}
          selected={row.id === selected?.id}
          width={width}
          tone={row.tone}
        />
      ))}
    </Frame>
  )
}

// ── whiteboard ───────────────────────────────────────────────────────────

interface WhiteboardRow {
  readonly id: string
  readonly text: string
  readonly tone?: 'subtle'
}

/**
 * Read-only resolved whiteboard (`enpoiWhiteboard/read`). The model tools own
 * every mutation; this panel shows global → project → parent → session exactly
 * as the injected block renders it. Scrolls with ↑/↓ and reloads with `r`.
 */
export function WhiteboardPanel({ width, height, focused, visible }: PanelProps): React.ReactNode {
  const channel = useSidePanelChannel()
  const sessionId = channel.sessionId
  const [offset, setOffset] = React.useState(0)
  const state = useHostResource(() => readWhiteboard(sessionId), `whiteboard:${sessionId}`, visible)

  const rows = React.useMemo<WhiteboardRow[]>(() => {
    const board = state.data as HostWhiteboard | undefined
    if (board === undefined) return []
    const out: WhiteboardRow[] = [
      { id: '__meta', text: `${board.scope} · v${board.version} · ${board.tokens}/${board.budget} tokens`, tone: 'subtle' },
    ]
    if (board.entries.length === 0) {
      out.push({ id: '__empty', text: 'The board is empty.', tone: 'subtle' })
    }
    for (const entry of board.entries) {
      out.push({
        id: `entry:${entry.id}`,
        text: `${entry.pinned ? '★ ' : ''}${entry.kind}: ${entry.text}${entry.stale === true ? ' · stale' : ''}`,
      })
    }
    if (board.stale.length > 0) out.push({ id: '__stale', text: `stale paths: ${board.stale.join(', ')}${board.staleTotal > board.stale.length ? ` (+${board.staleTotal - board.stale.length})` : ''}`, tone: 'subtle' })
    if (board.unknown.length > 0) out.push({ id: '__unknown', text: `unknown ids: ${board.unknown.join(', ')}`, tone: 'subtle' })
    if (board.versionLine !== '') out.push({ id: '__version', text: board.versionLine, tone: 'subtle' })
    return out
  }, [state.data])

  const maxOffset = Math.max(0, rows.length - Math.max(1, height - 2))
  const clamped = Math.min(offset, maxOffset)

  usePanelInput((input, key) => {
    if (key.ctrl || key.meta) return false
    if (key.upArrow) { setOffset(Math.max(0, clamped - 1)); return true }
    if (key.downArrow) { setOffset(Math.min(maxOffset, clamped + 1)); return true }
    if (key.pageUp) { setOffset(Math.max(0, clamped - Math.max(1, height - 2))); return true }
    if (key.pageDown) { setOffset(Math.min(maxOffset, clamped + Math.max(1, height - 2))); return true }
    if (input === 'r') { state.reload(); return true }
    return false
  }, { active: focused && visible })

  const slice = rows.slice(clamped, clamped + Math.max(1, height - 2))
  return (
    <Frame width={width} height={height} title="Whiteboard" help="↑/↓ scroll · PgUp/PgDn page · r reload">
      {state.loading && state.data === undefined ? <Notice text="Loading the Host whiteboard…" width={width} tone="warning" /> : null}
      {state.error !== undefined ? <Notice text={`not available from this Host: ${state.error}`} width={width} tone="error" /> : null}
      {slice.map(row => (
        <Row key={row.id} text={row.text} selected={false} width={width} tone={row.tone} />
      ))}
    </Frame>
  )
}
