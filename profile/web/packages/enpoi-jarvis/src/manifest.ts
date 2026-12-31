/**
 * Effective Jarvis worker capability manifest (doc 123 §1/§3, lane w116).
 *
 * Derived at read time from the live runtime sources (the provisioned config,
 * effective tool registry/session surface, tool-groups catalog, MCP mount
 * status, skills directory, tool manifest and protocol switches) — never a
 * hardcoded tool or MCP catalog. The manifest is read-only, bounded and
 * revisioned: `revision` is the SHA-256 of the canonical effective snapshot
 * (excluding `generatedAt` and depth-only detail fields).
 *
 * Depth: 1 (default) is the compact summary (group names, mounted/available
 * MCP names, skill names, persistent/session tool names with read-only sets,
 * policy, host identity, route/group and protocol switches; summary text is
 * capped at ~800 tokens). Depth 2..5 adds detail rows/entries/refs.
 *
 * @module dsh-enpoi-jarvis/manifest
 */
import { createHash } from 'node:crypto'
import { hostname as osHostname } from 'node:os'
import type {
  CapabilityExtensionState, CapabilityGroupRow, CapabilityLimits, CapabilityManifest, CapabilityMcpServer,
  CapabilityPeerSummary, CapabilitySkillDetail, CapabilityToolEntry, TraceCompleteness,
} from './protocol/types.ts'

/** Manifest schema version (bump on incompatible shape changes). */
export const CAPABILITY_SCHEMA_VERSION = 1 as const
/** Default and maximum `depth` values for `capabilities.get` / `jarvis_capabilities`. */
export const CAPABILITY_DEPTH_DEFAULT = 1
export const CAPABILITY_DEPTH_MAX = 5
/** Summary text token budget (approximate: chars / 4). */
export const CAPABILITY_SUMMARY_TOKEN_BUDGET = 800
const SUMMARY_MAX_CHARS = CAPABILITY_SUMMARY_TOKEN_BUDGET * 4
/** Current notes-injection capability generation (W113 item-parse fix = 2). */
export const NOTES_INJECTION_VERSION = 2

/** Every protocol extension switch the plugin knows, in stable order. */
export const PROTOCOL_EXTENSION_NAMES = [
  'resultLearning', 'resultSuggestionDetail', 'resultSuggestionContext', 'resultTrace', 'resultUsageDetail', 'statusNotes',
  'quotaActivity', 'resultEffectsDetail', 'resultOutcome', 'sessionChanged',
  'statusCapabilities', 'resultTraceCompleteness',
] as const

/** Effective tool-group row input (already resolved for the Jarvis seat). */
export interface CapabilityGroupInput {
  readonly id: string
  readonly label?: string
  readonly purpose?: string
  readonly mode: string
  readonly enabled: boolean
  readonly attached: boolean
  readonly members: readonly string[]
}

/** Effective persistent/session tool input before ref/revision computation. */
export interface CapabilityToolInput {
  readonly name: string
  readonly readOnly: boolean
  readonly description?: string
  readonly parameters?: unknown
  readonly source?: string
}

/** Complete input for {@link buildCapabilityManifest}. */
export interface CapabilityManifestInput {
  readonly generatedAt: string
  readonly seat: string
  readonly preset: string
  readonly role: string
  readonly host: CapabilityManifest['host']
  readonly model: CapabilityManifest['model']
  readonly workspace: CapabilityManifest['workspace']
  readonly permissions: CapabilityManifest['permissions']
  readonly budgets: {
    readonly goalMaxChars: number
    readonly limits: CapabilityLimits
  }
  readonly groups: {
    readonly seat: string
    readonly attached: readonly string[]
    readonly rows: readonly CapabilityGroupInput[]
  }
  readonly mcp: {
    readonly servers: readonly CapabilityMcpServer[]
    readonly mounted: readonly string[]
    readonly available: readonly string[]
    readonly notes: 'available' | 'unavailable' | 'disabled'
    readonly sessionTools: readonly string[]
  }
  readonly skills: readonly CapabilitySkillDetail[]
  readonly persistentTools: readonly CapabilityToolInput[]
  readonly sessionTools: readonly CapabilityToolInput[]
  readonly sessionToolsAvailable: boolean
  readonly extensionEnabled: Readonly<Record<string, boolean>>
  readonly notesInjection: {
    readonly enabled: boolean
    readonly availability: 'available' | 'unavailable' | 'disabled'
  }
}

/** Clamp a requested depth into 1..5 (non-numeric/invalid falls back to 1). */
export function normalizeCapabilityDepth(value: unknown, fallback = CAPABILITY_DEPTH_DEFAULT): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(1, Math.min(CAPABILITY_DEPTH_MAX, Math.trunc(value)))
}

/** Current worker execution host identity (process-local facts, never the requested peer). */
export function hostIdentity(runtime: string = process.version): CapabilityManifest['host'] {
  let hostname: string | null = null
  try {
    const value = osHostname()
    hostname = typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, 253) : null
  } catch {
    hostname = null
  }
  return {
    hostname,
    role: 'worker-host',
    platform: process.platform,
    arch: process.arch,
    runtime: runtime.slice(0, 64),
    source: 'process',
  }
}

/** Stable reference digest for one tool definition (name/description/schema/readOnly). */
export function toolDefinitionRef(name: string, description: string, parameters: unknown, readOnly: boolean): string {
  const material = canonicalJson({ name, description, parameters: parameters ?? null, readOnly })
  return createHash('sha256').update(material).digest('hex').slice(0, 16)
}

function canonicalJson(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null || value === undefined) return 'null'
  const kind = typeof value
  if (kind === 'number') return Number.isFinite(value as number) ? String(value) : 'null'
  if (kind === 'boolean') return value === true ? 'true' : 'false'
  if (kind === 'string') return JSON.stringify(value)
  if (kind === 'bigint') return JSON.stringify(String(value))
  if (typeof value !== 'object') return 'null'
  const object = value as object
  if (seen.has(object)) return '"[cycle]"'
  seen.add(object)
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item, seen)).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).filter(key => record[key] !== undefined).sort()
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(record[key], seen)}`).join(',')}}`
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values.map(value => value.trim()).filter(value => value !== ''))].sort()
}

function globMatch(pattern: string, name: string): boolean {
  if (pattern === name) return true
  if (!pattern.includes('*')) return false
  const escaped = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('.*')
  try { return new RegExp(`^${escaped}$`, 'u').test(name) } catch { return false }
}

function peerSummary(rows: readonly CapabilityGroupInput[], attached: readonly string[], liveNames: readonly string[]): CapabilityPeerSummary {
  const peerRows = rows.filter(row => row.enabled && (row.id === 'sessions' || row.id === 'devices' || row.id.startsWith('peer')))
  if (peerRows.length === 0) return { supported: false, attached: false, tools: [] }
  const attachedSet = new Set(attached)
  const tools = new Set<string>()
  for (const row of peerRows) {
    for (const member of row.members) {
      if (!member.includes('*')) {
        tools.add(member)
        continue
      }
      for (const name of liveNames) if (globMatch(member, name)) tools.add(name)
    }
  }
  return {
    supported: true,
    attached: peerRows.some(row => attachedSet.has(row.id)),
    tools: uniqueSorted([...tools]),
  }
}

function toolEntries(input: readonly CapabilityToolInput[], lifetime: 'persistent' | 'session'): CapabilityToolEntry[] {
  const out: CapabilityToolEntry[] = []
  const seen = new Set<string>()
  for (const tool of input) {
    const name = tool.name.trim()
    if (name === '' || seen.has(name)) continue
    seen.add(name)
    out.push({
      name,
      readOnly: tool.readOnly === true,
      lifetime,
      source: (tool.source ?? (lifetime === 'persistent' ? 'jarvis-manifest' : 'session')).slice(0, 64),
      ref: toolDefinitionRef(name, tool.description ?? '', tool.parameters, tool.readOnly === true),
    })
  }
  return out.sort((left, right) => left.name.localeCompare(right.name))
}

/**
 * Build the effective capability manifest at `depth` from live runtime inputs.
 * @param input - snapshot of the effective runtime state.
 * @param depth - 1 summary (default) or 2..5 details.
 * @returns the bounded, revisioned manifest.
 */
export function buildCapabilityManifest(input: CapabilityManifestInput, depth: number = CAPABILITY_DEPTH_DEFAULT): CapabilityManifest {
  const level = normalizeCapabilityDepth(depth)
  const persistent = toolEntries(input.persistentTools, 'persistent')
  const session = toolEntries(input.sessionTools, 'session')
  const persistentNames = persistent.map(entry => entry.name)
  const sessionNames = session.map(entry => entry.name)
  const persistentReadOnly = persistent.filter(entry => entry.readOnly).map(entry => entry.name)
  const sessionReadOnly = session.filter(entry => entry.readOnly).map(entry => entry.name)
  const rows: CapabilityGroupRow[] = input.groups.rows
    .map(row => ({
      id: row.id,
      label: (row.label ?? row.id).slice(0, 120),
      purpose: (row.purpose ?? '').slice(0, 240),
      mode: row.mode,
      enabled: row.enabled,
      attached: row.attached,
      members: uniqueSorted(row.members),
    }))
  const activeGroups = uniqueSorted(rows.filter(row => row.enabled && (row.mode === 'static' || row.attached)).map(row => row.id))
  const availableGroups = uniqueSorted(rows.filter(row => row.enabled).map(row => row.id))
  const attachedGroups = uniqueSorted([
    ...input.groups.attached,
    ...rows.filter(row => row.attached).map(row => row.id),
  ])
  const extensions: Record<string, CapabilityExtensionState> = {}
  for (const name of PROTOCOL_EXTENSION_NAMES) {
    extensions[name] = { supported: true, enabled: input.extensionEnabled[name] === true }
  }
  for (const [name, enabled] of Object.entries(input.extensionEnabled)) {
    if (!(name in extensions)) extensions[name] = { supported: true, enabled: enabled === true }
  }
  const mcpServers: CapabilityMcpServer[] = input.mcp.servers.map(server => ({
    name: server.name,
    enabled: server.enabled,
    state: server.state,
    ...server.toolCount === undefined ? {} : { toolCount: server.toolCount },
  }))
  const skills = input.skills.map(skill => ({ ...skill }))
  const skillNames = uniqueSorted(skills.map(skill => skill.name))
  const readOnlyUniverse = uniqueSorted([...persistentNames, ...sessionNames])
  const baseForRevision = {
    schemaVersion: CAPABILITY_SCHEMA_VERSION,
    seat: input.seat,
    preset: input.preset,
    role: input.role,
    host: input.host,
    model: input.model,
    workspace: input.workspace,
    permissions: input.permissions,
    budgets: { goalMaxChars: input.budgets.goalMaxChars, goalMaxUnits: 'characters' as const, limits: input.budgets.limits },
    groups: { seat: input.groups.seat, attached: attachedGroups, active: activeGroups, available: availableGroups, rows },
    mcp: {
      mounted: uniqueSorted(input.mcp.mounted),
      available: uniqueSorted(input.mcp.available),
      servers: mcpServers,
      notes: input.mcp.notes,
      sessionTools: uniqueSorted(input.mcp.sessionTools),
    },
    skills,
    tools: {
      persistent,
      session,
      total: persistent.length + session.length,
      sessionAvailable: input.sessionToolsAvailable,
      readOnlyUniverse,
    },
    protocol: {
      version: '1' as const,
      targets: ['harness'] as const,
      extensions,
      notesInjection: {
        version: NOTES_INJECTION_VERSION,
        enabled: input.notesInjection.enabled,
        availability: input.notesInjection.availability,
      },
      readMetadata: true,
      traceCompleteness: true,
      peer: peerSummary(rows, attachedGroups, [...new Set([...sessionNames, ...persistentNames, ...readOnlyUniverse])]),
    },
    extensionEnabled: Object.fromEntries(Object.entries(input.extensionEnabled).sort(([a], [b]) => a.localeCompare(b))),
  }
  const revision = createHash('sha256').update(canonicalJson(baseForRevision)).digest('hex')
  const manifest: CapabilityManifest = {
    schemaVersion: CAPABILITY_SCHEMA_VERSION,
    revision,
    generatedAt: input.generatedAt,
    seat: input.seat,
    preset: input.preset,
    role: input.role,
    host: input.host,
    model: {
      ...input.model,
      allowedRoutes: [...input.model.allowedRoutes],
    },
    workspace: { cwd: input.workspace.cwd, allowedRoots: [...input.workspace.allowedRoots] },
    permissions: {
      mode: input.permissions.mode,
      writableWorkspaces: [...input.permissions.writableWorkspaces],
      restrictedActions: [...input.permissions.restrictedActions],
      peer: {
        allowedDevices: [...input.permissions.peer.allowedDevices],
        allowedWorkspaces: [...input.permissions.peer.allowedWorkspaces],
        allowDestructive: input.permissions.peer.allowDestructive,
      },
    },
    budgets: {
      goalMaxChars: input.budgets.goalMaxChars,
      goalMaxUnits: 'characters',
      limits: { ...input.budgets.limits },
    },
    groups: {
      seat: input.groups.seat,
      attached: attachedGroups,
      active: activeGroups,
      available: availableGroups,
      ...level >= 2 ? { rows } : {},
    },
    mcp: {
      mounted: uniqueSorted(input.mcp.mounted),
      available: uniqueSorted(input.mcp.available),
      servers: mcpServers,
      notes: input.mcp.notes,
      ...level >= 2 ? { sessionTools: uniqueSorted(input.mcp.sessionTools) } : {},
    },
    skills: skillNames,
    ...level >= 2 ? { skillDetails: skills.sort((left, right) => left.name.localeCompare(right.name)) } : {},
    tools: {
      persistent: persistentNames,
      persistentReadOnly,
      session: sessionNames,
      sessionReadOnly,
      total: persistent.length + session.length,
      sessionAvailable: input.sessionToolsAvailable,
      ...level >= 2 ? { entries: [...persistent, ...session] } : {},
    },
    protocol: {
      version: '1',
      targets: ['harness'],
      extensions,
      notesInjection: {
        version: NOTES_INJECTION_VERSION,
        enabled: input.notesInjection.enabled,
        availability: input.notesInjection.availability,
      },
      readMetadata: true,
      traceCompleteness: true,
      peer: peerSummary(rows, attachedGroups, [...new Set([...sessionNames, ...persistentNames, ...readOnlyUniverse])]),
    },
  }
  return manifest
}

function boundedList(values: readonly string[], maxItems = 24, maxChars = 420): string {
  if (values.length === 0) return '[]'
  const shown: string[] = []
  let used = 0
  for (const value of values.slice(0, maxItems)) {
    const cost = value.length + 2
    if (used + cost > maxChars) break
    shown.push(value)
    used += cost
  }
  const rest = values.length - shown.length
  return `[${shown.join(', ')}${rest > 0 ? `${shown.length > 0 ? ', ' : ''}+${String(rest)} more` : ''}]`
}

/**
 * Compact text rendering of a manifest for the worker tool / logs. Always
 * includes the summary dimensions (groups, MCP, skills, persistent+session
 * tools with read-only sets, permissions, host, route/group, revision) and is
 * clipped to about 800 tokens.
 * @param manifest - manifest from {@link buildCapabilityManifest}.
 * @returns bounded summary text.
 */
export function summarizeCapabilityManifest(manifest: CapabilityManifest): string {
  const extOn = Object.entries(manifest.protocol.extensions).filter(([, state]) => state.enabled).map(([name]) => name)
  const lines = [
    `Jarvis capabilities rev=${manifest.revision.slice(0, 16)} at ${manifest.generatedAt}`,
    `seat=${manifest.seat} preset=${manifest.preset} role=${manifest.role} host=${manifest.host.hostname ?? 'unknown'} (${manifest.host.role}; ${manifest.host.platform}/${manifest.host.arch}; ${manifest.host.runtime})`,
    `model: route=${manifest.model.route} group=${manifest.model.group ?? 'none'} subagents=${manifest.model.subagents}${manifest.model.allowedRoutes.length > 0 ? ` allowed=${boundedList(manifest.model.allowedRoutes, 12, 200)}` : ''}`,
    `workspace: cwd=${manifest.workspace.cwd} roots=${boundedList(manifest.workspace.allowedRoots, 8, 240)}`,
    `permissions: mode=${manifest.permissions.mode} writable=${boundedList(manifest.permissions.writableWorkspaces, 8, 240)} restricted=${boundedList(manifest.permissions.restrictedActions, 12, 260)}`,
    `budgets: goalMaxChars=${String(manifest.budgets.goalMaxChars)} ${manifest.budgets.goalMaxUnits} tokens=${String(manifest.budgets.limits.defaultTokens)}/${String(manifest.budgets.limits.maxTokens)} wallMs=${String(manifest.budgets.limits.defaultWallMs)}/${String(manifest.budgets.limits.maxWallMs)} toolCalls=${String(manifest.budgets.limits.defaultToolCalls)}/${String(manifest.budgets.limits.maxToolCalls)}`,
    `groups: active=${boundedList(manifest.groups.active)} attached=${boundedList(manifest.groups.attached, 12, 180)} available=${boundedList(manifest.groups.available)}`,
    `mcp: mounted=${boundedList(manifest.mcp.mounted)} available=${boundedList(manifest.mcp.available)} servers=${boundedList(manifest.mcp.servers.map(server => `${server.name}:${server.state}${server.enabled ? '' : '(disabled)'}`), 12, 260)} notes=${manifest.mcp.notes}`,
    `skills (${String(manifest.skills.length)}): ${boundedList(manifest.skills, 24, 300)}`,
    `tools: persistent (${String(manifest.tools.persistent.length)}): ${boundedList(manifest.tools.persistent, 16, 280)} readOnly=${boundedList(manifest.tools.persistentReadOnly, 16, 220)}; session (${manifest.tools.sessionAvailable ? String(manifest.tools.session.length) : 'unavailable'}): ${manifest.tools.sessionAvailable ? boundedList(manifest.tools.session, 24, 420) : 'unknown'} readOnly=${manifest.tools.sessionAvailable ? boundedList(manifest.tools.sessionReadOnly, 20, 280) : 'unknown'}`,
    `protocol: v${manifest.protocol.version} targets=${boundedList(manifest.protocol.targets, 4, 40)} enabledExtensions=${boundedList(extOn, 16, 220)} notes=v${String(manifest.protocol.notesInjection.version)}/${manifest.protocol.notesInjection.availability} peer=${manifest.protocol.peer.supported ? (manifest.protocol.peer.attached ? 'attached' : 'available') : 'unsupported'}(${String(manifest.protocol.peer.tools.length)} tools) readMetadata=${String(manifest.protocol.readMetadata)} traceCompleteness=${String(manifest.protocol.traceCompleteness)}`,
  ]
  const joined = lines.join('\n')
  return joined.length <= SUMMARY_MAX_CHARS ? joined : `${joined.slice(0, SUMMARY_MAX_CHARS - 1)}…`
}

/** One tool result value returned by `jarvis_capabilities`. */
export interface CapabilityToolResult {
  readonly ok: true
  readonly depth: number
  readonly revision: string
  readonly summary: string
  readonly manifest: CapabilityManifest
}

/**
 * JSON Schema for one manifest value (used by the model-facing tool output
 * contract). Uses only the tool-output schema subset supported by the shipped
 * validator (type/oneOf/properties/required/additionalProperties/items/enum +
 * annotations), so nullable fields are `oneOf` and no numeric/length keywords
 * are emitted. Open maps (`protocol.extensions`) stay `additionalProperties:
 * true` — their keys come from the live protocol switch set.
 */
export function capabilityManifestJsonSchema(): Record<string, unknown> {
  const stringArray = { type: 'array', items: { type: 'string' } }
  const int = { type: 'integer' }
  return {
    type: 'object', additionalProperties: false,
    properties: {
      schemaVersion: { type: 'integer', enum: [1] },
      revision: { type: 'string' },
      generatedAt: { type: 'string' },
      seat: { type: 'string' },
      preset: { type: 'string' },
      role: { type: 'string' },
      host: {
        type: 'object', additionalProperties: false,
        properties: {
          hostname: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          role: { type: 'string', enum: ['worker-host'] },
          platform: { type: 'string' },
          arch: { type: 'string' },
          runtime: { type: 'string' },
          source: { type: 'string', enum: ['process'] },
        },
        required: ['hostname', 'role', 'platform', 'arch', 'runtime', 'source'],
      },
      model: {
        type: 'object', additionalProperties: false,
        properties: {
          route: { type: 'string' },
          group: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          subagents: { type: 'string' },
          allowedRoutes: stringArray,
          hubRouteOverride: { type: 'boolean' },
        },
        required: ['route', 'group', 'subagents', 'allowedRoutes', 'hubRouteOverride'],
      },
      workspace: {
        type: 'object', additionalProperties: false,
        properties: { cwd: { type: 'string' }, allowedRoots: stringArray },
        required: ['cwd', 'allowedRoots'],
      },
      permissions: {
        type: 'object', additionalProperties: false,
        properties: {
          mode: { type: 'string', enum: ['full-access', 'approval'] },
          writableWorkspaces: stringArray,
          restrictedActions: stringArray,
          peer: {
            type: 'object', additionalProperties: false,
            properties: {
              allowedDevices: stringArray,
              allowedWorkspaces: stringArray,
              allowDestructive: { type: 'boolean' },
            },
            required: ['allowedDevices', 'allowedWorkspaces', 'allowDestructive'],
          },
        },
        required: ['mode', 'writableWorkspaces', 'restrictedActions', 'peer'],
      },
      budgets: {
        type: 'object', additionalProperties: false,
        properties: {
          goalMaxChars: { type: 'integer' },
          goalMaxUnits: { type: 'string', enum: ['characters'] },
          limits: {
            type: 'object', additionalProperties: false,
            properties: {
              defaultTokens: int, defaultWallMs: int, defaultToolCalls: int,
              maxTokens: int, maxWallMs: int, maxToolCalls: int,
            },
            required: ['defaultTokens', 'defaultWallMs', 'defaultToolCalls', 'maxTokens', 'maxWallMs', 'maxToolCalls'],
          },
        },
        required: ['goalMaxChars', 'goalMaxUnits', 'limits'],
      },
      groups: {
        type: 'object', additionalProperties: false,
        properties: {
          seat: { type: 'string' },
          attached: stringArray,
          active: stringArray,
          available: stringArray,
          rows: {
            type: 'array',
            items: {
              type: 'object', additionalProperties: false,
              properties: {
                id: { type: 'string' }, label: { type: 'string' }, purpose: { type: 'string' },
                mode: { type: 'string' }, enabled: { type: 'boolean' }, attached: { type: 'boolean' },
                members: stringArray,
              },
              required: ['id', 'label', 'purpose', 'mode', 'enabled', 'attached', 'members'],
            },
          },
        },
        required: ['seat', 'attached', 'active', 'available'],
      },
      mcp: {
        type: 'object', additionalProperties: false,
        properties: {
          mounted: stringArray,
          available: stringArray,
          servers: {
            type: 'array',
            items: {
              type: 'object', additionalProperties: false,
              properties: {
                name: { type: 'string' }, enabled: { type: 'boolean' }, state: { type: 'string' },
                toolCount: { type: 'integer' },
              },
              required: ['name', 'enabled', 'state'],
            },
          },
          notes: { type: 'string', enum: ['available', 'unavailable', 'disabled'] },
          sessionTools: stringArray,
        },
        required: ['mounted', 'available', 'servers', 'notes'],
      },
      skills: stringArray,
      skillDetails: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false,
          properties: { name: { type: 'string' }, description: { type: 'string' }, path: { type: 'string' } },
          required: ['name', 'description', 'path'],
        },
      },
      tools: {
        type: 'object', additionalProperties: false,
        properties: {
          persistent: stringArray,
          persistentReadOnly: stringArray,
          session: stringArray,
          sessionReadOnly: stringArray,
          total: { type: 'integer' },
          sessionAvailable: { type: 'boolean' },
          entries: {
            type: 'array',
            items: {
              type: 'object', additionalProperties: false,
              properties: {
                name: { type: 'string' }, readOnly: { type: 'boolean' },
                lifetime: { type: 'string', enum: ['persistent', 'session'] },
                source: { type: 'string' }, ref: { type: 'string' },
              },
              required: ['name', 'readOnly', 'lifetime', 'source', 'ref'],
            },
          },
        },
        required: ['persistent', 'persistentReadOnly', 'session', 'sessionReadOnly', 'total', 'sessionAvailable'],
      },
      protocol: {
        type: 'object', additionalProperties: false,
        properties: {
          version: { type: 'string', enum: ['1'] },
          targets: stringArray,
          extensions: { type: 'object', additionalProperties: true },
          notesInjection: {
            type: 'object', additionalProperties: false,
            properties: {
              version: { type: 'integer' },
              enabled: { type: 'boolean' },
              availability: { type: 'string', enum: ['available', 'unavailable', 'disabled'] },
            },
            required: ['version', 'enabled', 'availability'],
          },
          readMetadata: { type: 'boolean' },
          traceCompleteness: { type: 'boolean' },
          peer: {
            type: 'object', additionalProperties: false,
            properties: { supported: { type: 'boolean' }, attached: { type: 'boolean' }, tools: stringArray },
            required: ['supported', 'attached', 'tools'],
          },
        },
        required: ['version', 'targets', 'extensions', 'notesInjection', 'readMetadata', 'traceCompleteness', 'peer'],
      },
    },
    required: [
      'schemaVersion', 'revision', 'generatedAt', 'seat', 'preset', 'role', 'host', 'model', 'workspace',
      'permissions', 'budgets', 'groups', 'mcp', 'skills', 'tools', 'protocol',
    ],
  }
}

/** JSON Schema for the `jarvis_capabilities` tool output. */
export function capabilityToolOutputSchema(): Record<string, unknown> {
  return {
    type: 'object', additionalProperties: false,
    properties: {
      ok: { type: 'boolean' },
      depth: { type: 'integer' },
      revision: { type: 'string' },
      summary: { type: 'string' },
      manifest: capabilityManifestJsonSchema(),
    },
    required: ['ok', 'depth', 'revision', 'summary', 'manifest'],
  }
}

/** Live provider published by the root plugin for `capabilities.get` and the worker tool. */
export interface JarvisCapabilityService {
  manifest(options?: { readonly depth?: number; readonly sessionId?: string; readonly agent?: unknown }): CapabilityManifest
}

const CAPABILITY_SERVICE_KEY = Symbol.for('dsh.enpoi.jarvis.capabilityService')

/** Publish (or clear) the active capability service for the preset-scope tool realm. */
export function setJarvisCapabilityService(service: JarvisCapabilityService | undefined): void {
  const store = globalThis as unknown as Record<symbol, JarvisCapabilityService | undefined>
  if (service === undefined) delete store[CAPABILITY_SERVICE_KEY]
  else store[CAPABILITY_SERVICE_KEY] = service
}

/** Read the active capability service published by the owning plugin. */
export function getJarvisCapabilityService(): JarvisCapabilityService | undefined {
  return (globalThis as unknown as Record<symbol, JarvisCapabilityService | undefined>)[CAPABILITY_SERVICE_KEY]
}

/** Narrow Cordis-context face the tool registration needs (tests pass a fake). */
export interface CapabilityToolContext {
  get?(name: string): unknown
  tools?: { register?: (definition: unknown) => unknown }
  effect?: (callback: () => unknown, label?: string) => unknown
}

/**
 * Register the read-only `jarvis_capabilities` worker tool in the Jarvis
 * preset scope. `depth` defaults to 1 (compact summary, ~<=800 tokens);
 * 2..5 returns details on demand. It reads the live manifest provider — never
 * a static catalog — and declares no side effects.
 */
export function registerJarvisCapabilitiesTool(ctx: CapabilityToolContext): (() => void) | undefined {
  const register = ctx.tools?.register
  if (typeof register !== 'function') return undefined
  const serviceOf = (): JarvisCapabilityService | undefined => {
    try {
      return (ctx.get?.('jarvisCapabilityService') as JarvisCapabilityService | undefined) ?? getJarvisCapabilityService()
    } catch {
      return getJarvisCapabilityService()
    }
  }
  const definition = {
    name: 'jarvis_capabilities',
    description: 'Read-only effective Capability manifest for this Jarvis worker seat: tool groups, MCP servers, skills, persistent/session tools with readOnly, permissions, host identity, model route and capability revision. depth=1 (default) returns the compact summary; depth 2..5 returns structured details. Per-tool JSON schemas stay in tools.list.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        depth: {
          type: 'integer', minimum: 1, maximum: CAPABILITY_DEPTH_MAX,
          description: `Detail depth: 1 = compact summary (default, ~<=${String(CAPABILITY_SUMMARY_TOKEN_BUDGET)} tokens); 2..${String(CAPABILITY_DEPTH_MAX)} = details (group rows, skill details, per-tool refs, MCP session tools).`,
        },
      },
    },
    annotations: { readOnlyHint: true },
    output: {
      schema: capabilityToolOutputSchema(),
      render: (_args: unknown, raw: unknown) => {
        const value = raw as Partial<CapabilityToolResult>
        if (value.depth !== undefined && value.depth > 1) {
          const details = JSON.stringify(value.manifest ?? {})
          const bounded = details.length > 262_144 ? `${details.slice(0, 262_143)}…` : details
          return [{ type: 'text', text: `${String(value.summary ?? '')}\n\nDetails (JSON):\n${bounded}` }]
        }
        return [{ type: 'text', text: String(value.summary ?? '') }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args: Record<string, unknown>, exec?: unknown) {
      const service = serviceOf()
      if (service === undefined) throw new Error('the Jarvis capability manifest service is unavailable')
      const depth = normalizeCapabilityDepth(args?.depth)
      const agent = (exec as { agent?: { session?: { id?: string } } } | undefined)?.agent
      const sessionId = typeof agent?.session?.id === 'string' ? agent.session.id : undefined
      const manifest = service.manifest({ depth, ...sessionId === undefined ? {} : { sessionId }, ...agent === undefined ? {} : { agent } })
      const result: CapabilityToolResult = {
        ok: true,
        depth,
        revision: manifest.revision,
        summary: summarizeCapabilityManifest(manifest),
        manifest,
      }
      return result
    },
  }
  const dispose = register.call(ctx.tools, definition)
  if (typeof dispose === 'function') {
    try { ctx.effect?.(() => dispose, 'enpoi-jarvis capabilities tool') } catch { /* ambient effects unavailable */ }
    return dispose as () => void
  }
  return undefined
}

/** Re-exported for tests that check the trace completeness typing alongside the manifest. */
export type { TraceCompleteness }
