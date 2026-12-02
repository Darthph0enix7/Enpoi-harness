/**
 * Watchtower: the context keeper's living brief as a side panel.
 *
 * Reads the session's `livingBrief` projection through `session/projections`
 * (the same value the Web Watchtower renders) and shows the keeper brief in
 * its three useful shapes: the structured sections of the prose brief (goal,
 * documentation, decisions/invariants, rejected edges, blockers), the
 * durable decision/constraint/thread entries, and the touched files. This is
 * observability only — nothing here writes.
 *
 * The panel re-reads every 10s while visible (the Web card's cadence) and on
 * `r`; the projection is event-folded, so an idle session is cheap to read.
 */
import React from 'react'
import { useSidePanelChannel } from './SidePanelRuntimeContext.js'
import { usePanelInput } from './usePanelInput.js'
import { Frame, Row, Notice, useHostResource, useReloadInterval, usePanelHints } from './hostPanelKit.js'
import type { KeyHint } from '../keyHints.js'
import { parseBriefSections, type BriefSections } from './panelHelpers.js'
import type { PanelProps } from './types.js'
import { readSessionProjections } from '../../adapter/enpoi-admin.js'

interface BriefEntry { readonly text: string; readonly seq?: number; readonly tool?: string }
interface LivingBrief {
  readonly goal?: string
  readonly decisions?: readonly BriefEntry[]
  readonly constraints?: readonly BriefEntry[]
  readonly openThreads?: readonly BriefEntry[]
  readonly filesTouched?: readonly string[]
  readonly blockers?: readonly BriefEntry[]
  readonly phase?: string
  readonly prose?: { readonly text?: string; readonly updatedAt?: number; readonly model?: string } | null
  readonly asOfSeq?: number
  readonly freshness?: string
}

interface BriefRow {
  readonly id: string
  readonly text: string
  readonly header?: boolean
  readonly tone?: 'subtle' | 'warning' | 'accent'
}

function section(out: BriefRow[], key: string, title: string, lines: readonly string[] | undefined): void {
  if (lines === undefined || lines.length === 0) return
  out.push({ id: `h:${key}`, text: `▾ ${title} (${lines.length})`, header: true, tone: 'accent' })
  for (let i = 0; i < lines.length; i += 1) out.push({ id: `${key}:${i}`, text: lines[i]! })
}

function briefRows(brief: LivingBrief | undefined): BriefRow[] {
  const out: BriefRow[] = []
  if (brief === undefined) return out
  const freshness = brief.freshness ?? 'idle'
  const phase = brief.phase ?? ''
  out.push({
    id: 'meta',
    text: `keeper ${freshness}${brief.asOfSeq === undefined ? '' : ` · seq ${brief.asOfSeq}`}${phase === '' ? '' : ` · ${phase}`}`,
    tone: freshness === 'stale' ? 'warning' : 'subtle',
  })
  const prose = brief.prose?.text ?? ''
  const sections = prose === '' ? undefined : parseBriefSections(prose)
  if (brief.goal !== undefined && brief.goal !== '') {
    section(out, 'goal', 'Goal', sections?.goal ?? [brief.goal])
  } else if (sections?.goal !== undefined) {
    section(out, 'goal', 'Goal', sections.goal)
  }
  section(out, 'docs', 'Documentation', sections?.docs)
  const decisions = sections?.invariants
    ?? brief.decisions?.map(entry => entry.text)
  section(out, 'decisions', 'Decisions', decisions)
  section(out, 'constraints', 'Constraints', brief.constraints?.map(entry => entry.text))
  section(out, 'threads', 'Open threads', brief.openThreads?.map(entry => entry.text))
  section(out, 'rejected', 'Rejected / edges', sections?.rejected)
  const blockers = sections?.blockers ?? brief.blockers?.map(entry => entry.text)
  section(out, 'blockers', 'Blockers', blockers)
  if (brief.filesTouched !== undefined && brief.filesTouched.length > 0) {
    out.push({ id: 'h:files', text: `▾ Files touched (${brief.filesTouched.length})`, header: true, tone: 'accent' })
    for (let i = 0; i < brief.filesTouched.length; i += 1) {
      out.push({ id: `file:${i}`, text: brief.filesTouched[i]!, tone: 'subtle' })
    }
  }
  if (prose === '' && out.length === 1) {
    out.push({ id: 'empty', text: 'No keeper brief yet — it is written as the session progresses.', tone: 'subtle' })
  }
  return out
}

export function WatchtowerPanel({ width, height, focused, visible }: PanelProps): React.ReactNode {
  const channel = useSidePanelChannel()
  const sessionId = channel.sessionId
  const [offset, setOffset] = React.useState(0)
  const state = useHostResource(async () => {
    const values = await readSessionProjections(sessionId)
    return values['livingBrief'] as LivingBrief | undefined
  }, `watchtower:${sessionId}`, visible)
  useReloadInterval(state.reload, visible, 10_000)

  const rows = React.useMemo(() => briefRows(state.data), [state.data])
  const viewport = Math.max(1, height - 2)
  const maxOffset = Math.max(0, rows.length - viewport)
  const clamped = Math.min(offset, maxOffset)

  const hints: readonly KeyHint[] = React.useMemo(() => [
    { keys: '↑/↓', label: 'scroll' },
    { keys: 'PgUp/PgDn', label: 'page' },
    { keys: 'g/G', label: 'top/end' },
    { keys: 'r', label: 'reload' },
  ], [])
  usePanelHints('watchtower', hints)

  usePanelInput((input, key) => {
    if (key.ctrl || key.meta) return false
    if (key.upArrow === true) { setOffset(Math.max(0, clamped - 1)); return true }
    if (key.downArrow === true) { setOffset(Math.min(maxOffset, clamped + 1)); return true }
    if (key.pageUp === true) { setOffset(Math.max(0, clamped - viewport)); return true }
    if (key.pageDown === true) { setOffset(Math.min(maxOffset, clamped + viewport)); return true }
    if (input === 'g') { setOffset(0); return true }
    if (input === 'G') { setOffset(maxOffset); return true }
    if (input === 'r') { state.reload(); return true }
    return false
  }, { active: focused && visible })

  const slice = rows.slice(clamped, clamped + viewport)
  const freshness = state.data?.freshness ?? 'idle'
  return (
    <Frame width={width} height={height} title={`Watchtower · keeper ${freshness}`} hints={hints}>
      {state.loading && state.data === undefined ? <Notice text="Reading the keeper brief…" width={width} /> : null}
      {state.error !== undefined ? <Notice text={`not available from this Host: ${state.error}`} width={width} tone="error" /> : null}
      {state.data === undefined && !state.loading && state.error === undefined
        ? <Notice text="This session has no livingBrief projection yet." width={width} tone="subtle" />
        : null}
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
