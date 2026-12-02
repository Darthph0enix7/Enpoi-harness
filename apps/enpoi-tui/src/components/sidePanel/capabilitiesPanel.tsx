/**
 * Capabilities: a grouped control surface over the Host's capability maps.
 *
 * Two explicit scopes, matching the Web Control Center:
 * - **this session** — durable session overrides (`setCapabilityOverride`);
 *   `s` resets one row to the profile default.
 * - **defaults for new sessions** — the global `enpoi-orchestration`
 *   capability maps (`setCapabilityToggle`, revision-fenced).
 *
 * Rows are grouped by the Web catalog's categories (core tools, supervision,
 * council, workers, MCP, skills) with live counts, the state of each row, a
 * description where the Host/catalog has one, and a marker for a row this
 * session overrides. Protected infrastructure cannot be disabled in either
 * scope; the Host would refuse the write anyway (fail closed).
 */
import React from 'react'
import { useSidePanelChannel } from './SidePanelRuntimeContext.js'
import { usePanelInput } from './usePanelInput.js'
import { Frame, Row, Notice, useHostResource, errorMessage, windowSlice } from './hostPanelKit.js'
import type { PanelProps } from './types.js'
import {
  listSkills,
  readCapabilities,
  readCapabilityToggles,
  setCapabilityOverride,
  setCapabilityToggle,
  type HostCapabilityToggles,
  type HostCapabilitiesSnapshot,
  type HostSkillRow,
} from '../../adapter/enpoi-admin.js'

type Kind = 'tools' | 'skills' | 'mcp'
type Scope = 'session' | 'defaults'
type Category = 'core-tools' | 'supervision' | 'council' | 'workers' | 'mcp' | 'skills'

const CATEGORY_ORDER: readonly Category[] = ['core-tools', 'supervision', 'council', 'workers', 'mcp', 'skills']
const CATEGORY_LABEL: Record<Category, string> = {
  'core-tools': 'Core tools', supervision: 'Supervision', council: 'Council',
  workers: 'Workers', mcp: 'MCP tools', skills: 'Skills',
}

/** Display + grouping metadata, mirroring the Web capability catalog. */
const DESCRIPTORS: Record<string, { category: Category; label?: string; description: string }> = {
  'tier1-workflow': { category: 'skills', label: 'Tier 1 Guided Workflow', description: 'Guided planning with Oracle supervision' },
  'tier2-workflow': { category: 'skills', label: 'Tier 2 Ideation Workflow', description: 'Ideation and Roundtable debate planning' },
  'tier3-workflow': { category: 'skills', label: 'Tier 3 Full Workflow', description: 'Complex implementation with continuous supervision' },
  oracle_review: { category: 'supervision', label: 'The Oracle (Supervisor)', description: 'Senior supervisor for architecture and plan review' },
  roundtable: { category: 'council', label: 'Roundtable Debate', description: 'Three-way Skeptic / Architect / Pragmatist debate' },
  chorus: { category: 'council', label: 'Chorus Brainstorm', description: 'Visionary / Experiencer / Integrator brainstorming' },
  fixer: { category: 'workers', label: 'Fixer Worker', description: 'Bounded implementation and localized bug detection' },
  explorer: { category: 'workers', label: 'Explorer Worker', description: 'Codebase mapping and structural discovery' },
  librarian: { category: 'workers', label: 'Librarian Worker', description: 'External docs research and web fetching' },
  designer: { category: 'workers', label: 'Designer Worker', description: 'UI/UX design systems and visual polish' },
  edit: { category: 'core-tools', label: 'File Editor', description: 'Direct filesystem edits and string replacements' },
  write: { category: 'core-tools', label: 'File Writer', description: 'File creation and overwrite' },
  read: { category: 'core-tools', label: 'File Reader', description: 'Read files in the workspace' },
  bash: { category: 'core-tools', label: 'Bash Terminal', description: 'Persistent shell command execution' },
  memory_save: { category: 'core-tools', label: 'Memory Save', description: 'Store durable facts in memory.db' },
  memory_search: { category: 'core-tools', label: 'Memory Search', description: 'Semantic recall across memory.db' },
}

/** I15 infrastructure + the shell: the Host refuses these in a global toggle. */
const PROTECTED = new Set([
  'enpoi-contracts', 'enpoi-context-keeper', 'enpoi-cascade', 'enpoi-living-brief',
  'read', 'glob', 'grep', 'bash',
])

interface CapRow {
  readonly key: string
  readonly kind: Kind
  readonly id: string
  readonly label: string
  readonly description: string
  readonly category: Category
  readonly enabled: boolean
  readonly overridden: boolean
  readonly protected: boolean
}

type RowOrHeader =
  | { readonly header: true; readonly category: Category; readonly enabled: number; readonly total: number }
  | { readonly header: false; readonly row: CapRow }

interface CapData {
  readonly caps: HostCapabilitiesSnapshot
  readonly global: HostCapabilityToggles
  readonly skills: readonly HostSkillRow[]
}

function effectiveOf(kind: Kind, id: string, scope: Scope, data: CapData): { enabled: boolean; overridden: boolean } {
  const override = data.caps.overrides[kind][id]
  const global = data.global[kind][id]
  if (scope === 'defaults') return { enabled: global !== false, overridden: false }
  return {
    enabled: override ?? (global !== false),
    overridden: override !== undefined,
  }
}

function catalogueRows(data: CapData, scope: Scope): RowOrHeader[] {
  const byCategory = new Map<Category, CapRow[]>()
  const push = (row: CapRow): void => {
    const bucket = byCategory.get(row.category) ?? []
    bucket.push(row)
    byCategory.set(row.category, bucket)
  }
  const mcpNames = new Set(data.caps.mcpTools)
  const seenTools = new Set<string>()
  const addTool = (id: string): void => {
    if (seenTools.has(id) || mcpNames.has(id)) return
    seenTools.add(id)
    const descriptor = DESCRIPTORS[id]
    const state = effectiveOf('tools', id, scope, data)
    push({
      key: `tool:${id}`,
      kind: 'tools',
      id,
      label: descriptor?.label ?? id,
      description: descriptor?.description ?? '',
      category: descriptor?.category ?? 'core-tools',
      enabled: state.enabled,
      overridden: state.overridden,
      protected: PROTECTED.has(id),
    })
  }
  for (const id of data.caps.registeredTools) addTool(id)
  for (const id of Object.keys(data.global.tools)) addTool(id)
  for (const id of Object.keys(data.caps.overrides.tools)) addTool(id)

  const seenMcp = new Set<string>()
  for (const id of [...data.caps.mcpTools, ...Object.keys(data.global.mcp), ...Object.keys(data.caps.overrides.mcp)]) {
    if (seenMcp.has(id)) continue
    seenMcp.add(id)
    const state = effectiveOf('mcp', id, scope, data)
    push({
      key: `mcp:${id}`,
      kind: 'mcp',
      id,
      label: id.replace(/^mcp__/u, '').replace(/__/gu, ' · '),
      description: 'MCP tool',
      category: 'mcp',
      enabled: state.enabled,
      overridden: state.overridden,
      protected: PROTECTED.has(id),
    })
  }

  const skillLabels = new Map(data.skills.map(skill => [skill.name, skill]))
  const seenSkills = new Set<string>()
  const addSkill = (id: string): void => {
    if (seenSkills.has(id)) return
    seenSkills.add(id)
    const live = skillLabels.get(id)
    const descriptor = DESCRIPTORS[id]
    const state = effectiveOf('skills', id, scope, data)
    push({
      key: `skill:${id}`,
      kind: 'skills',
      id,
      label: live?.name ?? descriptor?.label ?? id,
      description: live?.description ?? descriptor?.description ?? '',
      category: 'skills',
      enabled: state.enabled,
      overridden: state.overridden,
      protected: PROTECTED.has(id),
    })
  }
  for (const skill of data.skills) addSkill(skill.name)
  for (const id of Object.keys(data.global.skills)) addSkill(id)
  for (const id of Object.keys(data.caps.overrides.skills)) addSkill(id)

  const out: RowOrHeader[] = []
  for (const category of CATEGORY_ORDER) {
    const rows = (byCategory.get(category) ?? []).sort((a, b) => a.label.localeCompare(b.label))
    if (rows.length === 0) continue
    out.push({ header: true, category, enabled: rows.filter(row => row.enabled).length, total: rows.length })
    for (const row of rows) out.push({ header: false, row })
  }
  return out
}

export function CapabilitiesPanel({ width, height, focused, visible }: PanelProps): React.ReactNode {
  const channel = useSidePanelChannel()
  const sessionId = channel.sessionId
  const [scope, setScope] = React.useState<Scope>('session')
  const [index, setIndex] = React.useState(0)
  const [notice, setNotice] = React.useState<string | undefined>(undefined)
  const state = useHostResource(async (): Promise<CapData> => {
    const [caps, global, skills] = await Promise.all([
      readCapabilities(sessionId),
      readCapabilityToggles().catch((): HostCapabilityToggles => ({ tools: {}, skills: {}, mcp: {} })),
      listSkills(sessionId).catch((): readonly HostSkillRow[] => []),
    ])
    return { caps, global, skills }
  }, `capabilities:${sessionId}`, visible)

  const rows = React.useMemo<RowOrHeader[]>(
    () => state.data === undefined ? [] : catalogueRows(state.data, scope),
    [state.data, scope],
  )
  const selectable = rows.flatMap(entry => entry.header ? [] : [entry.row])
  const clamped = Math.min(index, Math.max(0, selectable.length - 1))
  const selected = selectable[clamped]

  const toggle = React.useCallback((reset: boolean) => {
    if (selected === undefined || state.data === undefined) return
    if (!reset && selected.enabled && selected.protected) {
      setNotice(`${selected.label} is protected and cannot be disabled`)
      return
    }
    if (scope === 'session') {
      const next = reset ? null : !selected.enabled
      setNotice(`saving ${selected.label}…`)
      void setCapabilityOverride(sessionId, selected.kind, selected.id, next).then(result => {
        setNotice(result.ok
          ? `${selected.label} → ${next === null ? 'profile default' : next ? 'on' : 'off'} for this session`
          : `refused: ${result.reason}`)
        if (result.ok) state.reload()
      }).catch((error: unknown) => setNotice(`refused: ${errorMessage(error)}`))
      return
    }
    if (reset) {
      setNotice('defaults have no reset; toggle the row instead')
      return
    }
    const next = !selected.enabled
    setNotice(`saving default ${selected.label}…`)
    void setCapabilityToggle(selected.kind, selected.id, next, state.data.global.revision).then(result => {
      setNotice(result.ok ? `${selected.label} default → ${next ? 'on' : 'off'}` : `refused: ${result.reason ?? 'write rejected'}`)
      if (result.ok) state.reload()
    }).catch((error: unknown) => setNotice(`refused: ${errorMessage(error)}`))
  }, [selected, state, scope, sessionId])

  usePanelInput((input, key) => {
    if (key.ctrl || key.meta) return false
    if (key.upArrow === true) { setIndex(Math.max(0, clamped - 1)); return true }
    if (key.downArrow === true) { setIndex(Math.min(Math.max(0, selectable.length - 1), clamped + 1)); return true }
    if (key.pageUp === true) { setIndex(Math.max(0, clamped - Math.max(1, height - 3))); return true }
    if (key.pageDown === true) { setIndex(Math.min(Math.max(0, selectable.length - 1), clamped + Math.max(1, height - 3))); return true }
    // `Tab` is the Chat preset cycle upstream; `t` is this panel's scope key.
    if (input === 't' || input === '\t') { setScope(value => value === 'session' ? 'defaults' : 'session'); setNotice(undefined); return true }
    if (input === ' ') { toggle(false); return true }
    if (key.return_ === true) { toggle(false); return true }
    if (input === 's') { toggle(true); return true }
    if (input === 'r') { state.reload(); return true }
    return false
  }, { active: focused && visible })

  const scopeLine = scope === 'session'
    ? 'Scope: this session · durable overrides (t: defaults)'
    : 'Scope: defaults for new sessions · global (t: session)'
  const mark = (row: CapRow): string => `${row.enabled ? '●' : '○'} ${row.label}${row.overridden ? ' ▲' : ''}${row.protected ? ' ⌁' : ''}`
  const text = (entry: RowOrHeader): string => entry.header
    ? `▾ ${CATEGORY_LABEL[entry.category]}  ${entry.enabled}/${entry.total}`
    : entry.row.description === '' ? mark(entry.row) : `${mark(entry.row)} — ${entry.row.description}`
  const focusRowIndex = Math.max(0, rows.findIndex(entry => !entry.header && entry.row.key === selected?.key))
  const slice = windowSlice(rows, focusRowIndex, Math.max(1, height - 3))

  return (
    <Frame
      width={width}
      height={height}
      title={`Capabilities · ${scope === 'session' ? 'session' : 'defaults'}`}
      help="↑/↓ · space toggle · s reset · t scope · r reload"
    >
      <Row text={scopeLine} selected={false} width={width} tone="accent" />
      {state.loading && state.data === undefined ? <Notice text="Loading Host capabilities…" width={width} /> : null}
      {state.error !== undefined ? <Notice text={`not available from this Host: ${state.error}`} width={width} tone="error" /> : null}
      {notice !== undefined ? <Notice text={notice} width={width} tone="success" /> : null}
      {slice.rows.map(entry => entry.header ? (
        <Row
          key={`h:${entry.category}`}
          text={text(entry)}
          selected={false}
          width={width}
          tone="subtle"
          bold
        />
      ) : (
        <Row
          key={entry.row.key}
          text={text(entry)}
          selected={entry.row.key === selected?.key}
          width={width}
          tone={entry.row.enabled ? undefined : 'subtle'}
        />
      ))}
    </Frame>
  )
}
