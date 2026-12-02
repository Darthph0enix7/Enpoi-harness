/**
 * Live debug: the Host observability surface as a side panel.
 *
 * Reads the same four owner reads the Web Watchtower's Debug card uses:
 * `session/digest` (latch, pending asks, recent tool traffic, the injection
 * index, the subagent tree), `session/requestSnapshot` (summary only, no
 * bodies), `diagnostics/list` (incident tail) and `diagnostics/systemHealth`
 * (degraded subsystems / counts / top patterns). Every section degrades on
 * its own; a failed read shows its error, never invented data. `g` copies a
 * markdown report with the same sections as `dsh-debug report`.
 */
import React from 'react'
import { TerminalWriteContext } from '../../ink/useTerminalNotification.js'
import { setClipboard } from '../../ink/termio/osc.js'
import { requestSave } from '../../saveLocation.js'
import { t } from '../../i18n.js'
import { useSidePanelChannel } from './SidePanelRuntimeContext.js'
import { usePanelInput } from './usePanelInput.js'
import { Frame, Row, Notice, useHostResource, useReloadInterval, errorMessage, usePanelHints } from './hostPanelKit.js'
import type { KeyHint } from '../keyHints.js'
import type { PanelProps } from './types.js'
import {
  readDiagnosticsHealth,
  readDiagnosticsIncidents,
  readRequestSnapshot,
  readSessionDigest,
  type HostDebugDigest,
  type HostDebugHealth,
  type HostDebugIncidentList,
  type HostDebugSnapshot,
} from '../../adapter/enpoi-admin.js'

interface DebugData {
  readonly digest?: HostDebugDigest
  readonly snapshot?: HostDebugSnapshot
  readonly incidents?: HostDebugIncidentList
  readonly health?: HostDebugHealth
  readonly errors: readonly string[]
}

interface DebugRow {
  readonly id: string
  readonly text: string
  readonly header?: boolean
  readonly tone?: 'subtle' | 'warning' | 'error' | 'accent'
}

function iso(ms: number | undefined): string {
  if (ms === undefined) return '?'
  return new Date(ms).toISOString().slice(11, 19)
}

function clip(text: string, max = 160): string {
  const flat = text.replace(/\s+/gu, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`
}

function debugRows(data: DebugData | undefined): DebugRow[] {
  const out: DebugRow[] = []
  if (data === undefined) return out
  for (const error of data.errors) out.push({ id: `err:${error}`, text: error, tone: 'error' })
  const digest = data.digest
  if (digest !== undefined) {
    const state = digest.state
    out.push({
      id: 'meta',
      text: `${state.latch} · since ${iso(state.since)} · ↓${state.activeDescendants}${state.descendantsExact ? '' : '?'}${digest.model === undefined ? '' : ` · ${digest.model.provider}/${digest.model.model}`}`,
      tone: 'accent',
    })
    out.push({
      id: 'turn',
      text: state.lastTurnEnd === undefined
        ? 'last turn: none'
        : `last turn #${state.lastTurnEnd.turn} ${state.lastTurnEnd.reason}${state.lastTurnEnd.error === undefined ? '' : ` · ${state.lastTurnEnd.error.code}`}`,
      tone: 'subtle',
    })
    out.push({ id: 'h:asks', text: `▾ Pending asks (${digest.pendingInteractions.length})`, header: true, tone: 'accent' })
    if (digest.pendingInteractions.length === 0) out.push({ id: 'asks:none', text: 'none', tone: 'subtle' })
    for (const ask of digest.pendingInteractions) {
      out.push({
        id: `ask:${ask.askId}`,
        text: ask.kind === 'approval'
          ? `approval · ${ask.toolName ?? '?'}${ask.reason === undefined ? '' : ` — ${ask.reason}`} · ${iso(ask.since)}`
          : `question · ${(ask.questions ?? []).map(question => question.question).join(' | ')}`,
        tone: 'warning',
      })
    }

    out.push({ id: 'h:inject', text: `▾ Tool injections (${digest.injectionIndex.length})`, header: true, tone: 'accent' })
    if (digest.injectionIndex.length === 0) out.push({ id: 'inject:none', text: 'none', tone: 'subtle' })
    for (const entry of digest.injectionIndex) {
      out.push({ id: `inject:${entry.seq}`, text: `[${entry.seq}] ${entry.kind}${entry.label === undefined ? '' : ` · ${entry.label}`} · ${entry.chars}c` })
    }

    out.push({ id: 'h:tools', text: `▾ Recent tool calls (${digest.recentToolCalls.length})`, header: true, tone: 'accent' })
    if (digest.recentToolCalls.length === 0) out.push({ id: 'tools:none', text: 'none', tone: 'subtle' })
    for (const [i, call] of digest.recentToolCalls.entries()) {
      const detail = call.status === 'error' && call.error !== undefined
        ? `${call.error.name}:${call.error.code}`
        : call.argumentPreview ?? call.resultPreview ?? ''
      out.push({
        id: `tool:${i}`,
        text: `${call.status === 'ok' ? '●' : call.status === 'error' ? '✗' : '○'} ${call.tool} · ${clip(detail, 90)}`,
        tone: call.status === 'error' ? 'error' : undefined,
      })
    }

    const failures = digest.recentFailures ?? []
    if (failures.length > 0) {
      out.push({ id: 'h:fail', text: `▾ Recent provider failures (${failures.length})`, header: true, tone: 'accent' })
      for (const failure of failures) {
        out.push({
          id: `fail:${failure.seq}`,
          text: `${failure.provider}/${failure.model} ${failure.code}${failure.next === undefined ? '' : ` → ${failure.next.provider}`} — ${clip(failure.message)}`,
          tone: 'error',
        })
      }
    }

    if (digest.subagentTree.length > 0) {
      out.push({ id: 'h:sub', text: `▾ Subagents (${digest.subagentTree.length})`, header: true, tone: 'accent' })
      for (const child of digest.subagentTree) {
        out.push({
          id: `sub:${child.childSessionId}`,
          text: `${child.childSessionId.slice(-12)} · ${child.mode}${child.quiet ? ' · quiet' : ''} · ${child.status}`,
          tone: 'subtle',
        })
      }
    }
  }

  if (data.snapshot !== undefined) {
    const snapshot = data.snapshot
    out.push({ id: 'h:req', text: '▾ Request', header: true, tone: 'accent' })
    out.push({
      id: 'req:model',
      text: `${snapshot.provider}/${snapshot.model} · ${snapshot.tools.length} tools · ${snapshot.messages.length} messages${snapshot.bodiesIncluded ? '' : ' · summary only'}`,
    })
    out.push({
      id: 'req:system',
      text: snapshot.system === null ? 'system: none' : `system: ${snapshot.system.chars}c · ${snapshot.system.sha256.slice(0, 12)}`,
      tone: 'subtle',
    })
  }

  if (data.health !== undefined) {
    const health = data.health
    out.push({ id: 'h:health', text: `▾ Health (${health.status})`, header: true, tone: 'accent' })
    out.push({
      id: 'health:counts',
      text: `${health.counts.incidents} incidents · ${health.counts.patterns} patterns · ${health.counts.muted} muted · ${iso(health.generatedAt)}`,
      tone: health.status === 'degraded' ? 'warning' : 'subtle',
    })
    for (const degraded of health.degraded) {
      out.push({
        id: `degraded:${degraded.subsystem}`,
        text: `⚠ ${degraded.subsystem}${degraded.reason === undefined ? '' : ` — ${degraded.reason}`}`,
        tone: 'warning',
      })
    }
    for (const pattern of health.topPatterns.slice(0, 5)) {
      out.push({
        id: `pattern:${pattern.code}`,
        text: `${pattern.code}${pattern.count === undefined ? '' : ` ×${pattern.count}`}${pattern.lastAt === undefined ? '' : ` · ${iso(pattern.lastAt)}`}`,
        tone: 'subtle',
      })
    }
  }

  if (data.incidents !== undefined) {
    out.push({ id: 'h:inc', text: `▾ Incidents (${data.incidents.items.length})`, header: true, tone: 'accent' })
    if (data.incidents.items.length === 0) out.push({ id: 'inc:none', text: 'none', tone: 'subtle' })
    for (const incident of data.incidents.items.slice(0, 20)) {
      out.push({
        id: `inc:${incident.at}:${incident.code}`,
        text: `[${incident.severity}] ${incident.code} (${incident.source}/${incident.kind}) — ${clip(incident.message)}`,
        tone: incident.severity === 'error' || incident.severity === 'fatal' ? 'error' : 'subtle',
      })
    }
  }
  return out
}

function reportMarkdown(data: DebugData, sessionId: string): string {
  const lines: string[] = ['# Session debug report', '', `- Session: \`${sessionId}\``, `- Generated: ${new Date().toISOString()}`, '- Source: TUI live-debug panel']
  const digest = data.digest
  if (digest !== undefined) {
    lines.push('', '## Execution state', '', `- Latch: ${digest.state.latch} (since ${new Date(digest.state.since).toISOString()})`, `- Descendants: ${digest.state.activeDescendants}${digest.state.descendantsExact ? '' : ' (inexact)'}`)
    if (digest.model !== undefined) lines.push(`- Model: \`${digest.model.provider}/${digest.model.model}\``)
    lines.push('', '## Pending asks', '')
    if (digest.pendingInteractions.length === 0) lines.push('- none')
    for (const ask of digest.pendingInteractions) lines.push(`- ${ask.kind} ${ask.askId}${ask.toolName === undefined ? '' : ` · ${ask.toolName}`}`)
    lines.push('', `## Tool injections (${digest.injectionIndex.length})`, '')
    for (const entry of digest.injectionIndex) lines.push(`- [${entry.seq}] ${entry.kind}${entry.label === undefined ? '' : ` (${entry.label})`} · ${entry.chars}c`)
    lines.push('', `## Recent tool calls (${digest.recentToolCalls.length})`, '')
    for (const call of digest.recentToolCalls) lines.push(`- ${call.tool} · ${call.status}${call.error === undefined ? '' : ` · ${call.error.name}:${call.error.code}`}`)
  }
  if (data.snapshot !== undefined) {
    lines.push('', '## Request snapshot', '', `- ${data.snapshot.provider}/${data.snapshot.model}`, `- Tools: ${data.snapshot.tools.length}`, `- Messages: ${data.snapshot.messages.length}`)
  }
  if (data.health !== undefined) {
    lines.push('', '## Health', '', `- Status: ${data.health.status}`, `- Incidents: ${data.health.counts.incidents} · Patterns: ${data.health.counts.patterns}`)
    for (const degraded of data.health.degraded) lines.push(`- DEGRADED ${degraded.subsystem}${degraded.reason === undefined ? '' : ` — ${degraded.reason}`}`)
  }
  if (data.incidents !== undefined) {
    lines.push('', `## Incidents (${data.incidents.items.length})`, '')
    if (data.incidents.items.length === 0) lines.push('- none')
    for (const incident of data.incidents.items) lines.push(`- [${incident.severity}] ${incident.code} (${incident.source}/${incident.kind}) — ${incident.message}`)
  }
  return `${lines.join('\n')}\n`
}

export function DebugPanel({ width, height, focused, visible }: PanelProps): React.ReactNode {
  const channel = useSidePanelChannel()
  const writeRaw = React.useContext(TerminalWriteContext)
  const sessionId = channel.sessionId
  const [offset, setOffset] = React.useState(0)
  const [notice, setNotice] = React.useState<string | undefined>(undefined)
  const state = useHostResource(async (): Promise<DebugData> => {
    const [digest, snapshot, incidents, health] = await Promise.allSettled([
      readSessionDigest(sessionId),
      readRequestSnapshot(sessionId),
      readDiagnosticsIncidents(12),
      readDiagnosticsHealth(),
    ])
    const errors: string[] = []
    if (digest.status === 'rejected') errors.push(`digest: ${errorMessage(digest.reason)}`)
    if (snapshot.status === 'rejected') errors.push(`request: ${errorMessage(snapshot.reason)}`)
    if (incidents.status === 'rejected') errors.push(`incidents: ${errorMessage(incidents.reason)}`)
    if (health.status === 'rejected') errors.push(`health: ${errorMessage(health.reason)}`)
    return {
      ...(digest.status === 'fulfilled' ? { digest: digest.value } : {}),
      ...(snapshot.status === 'fulfilled' ? { snapshot: snapshot.value } : {}),
      ...(incidents.status === 'fulfilled' ? { incidents: incidents.value } : {}),
      ...(health.status === 'fulfilled' ? { health: health.value } : {}),
      errors,
    }
  }, `debug:${sessionId}`, visible)
  useReloadInterval(state.reload, visible, 10_000)

  const rows = React.useMemo(() => debugRows(state.data), [state.data])
  const viewport = Math.max(1, height - 2)
  const maxOffset = Math.max(0, rows.length - viewport)
  const clamped = Math.min(offset, maxOffset)

  const copyReport = React.useCallback(async () => {
    if (state.data === undefined) { setNotice('nothing to report yet'); return }
    const raw = await setClipboard(reportMarkdown(state.data, sessionId))
    if (raw) writeRaw?.(raw)
    setNotice('debug report copied')
  }, [state.data, sessionId, writeRaw])

  const saveReport = React.useCallback(() => {
    if (state.data === undefined) { setNotice('nothing to report yet'); return }
    requestSave({
      kind: t('save-kind-debug'),
      suggestedName: `dsh-debug-${sessionId}.md`,
      content: reportMarkdown(state.data, sessionId),
      workspacePath: channel.cwd,
      onSaved: path => setNotice(`debug report saved ${path}`),
    })
  }, [channel.cwd, sessionId, state.data])

  const hints: readonly KeyHint[] = React.useMemo(() => [
    { keys: '↑/↓', label: 'scroll' },
    { keys: 'PgUp/PgDn', label: 'page' },
    { keys: 'g', label: 'copy report' },
    { keys: 's', label: 'save report' },
    { keys: 'G', label: 'end' },
    { keys: 'r', label: 'reload' },
  ], [])
  usePanelHints('debug', hints)

  usePanelInput((input, key) => {
    if (key.ctrl || key.meta) return false
    if (key.upArrow === true) { setOffset(Math.max(0, clamped - 1)); return true }
    if (key.downArrow === true) { setOffset(Math.min(maxOffset, clamped + 1)); return true }
    if (key.pageUp === true) { setOffset(Math.max(0, clamped - viewport)); return true }
    if (key.pageDown === true) { setOffset(Math.min(maxOffset, clamped + viewport)); return true }
    if (input === 'g') { void copyReport(); return true }
    if (input === 's') { saveReport(); return true }
    if (input === 'G') { setOffset(maxOffset); return true }
    if (input === 'r') { state.reload(); return true }
    return false
  }, { active: focused && visible })

  const slice = rows.slice(clamped, clamped + viewport)
  const status = state.data?.health?.status ?? (state.data?.digest === undefined ? 'unknown' : 'live')
  return (
    <Frame width={width} height={height} title={`Live debug · ${status}`} hints={hints}>
      {state.loading && state.data === undefined ? <Notice text="Reading Host debug surfaces…" width={width} /> : null}
      {notice !== undefined ? <Notice text={notice} width={width} tone="success" /> : null}
      {slice.map(row => (
        <Row
          key={row.id}
          text={row.text}
          selected={false}
          width={width}
          tone={row.tone}
          bold={row.header === true}
        />
      ))}
    </Frame>
  )
}
