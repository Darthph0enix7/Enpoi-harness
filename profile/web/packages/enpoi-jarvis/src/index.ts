/**
 * enpoi-jarvis — the Jarvis worker as a normal harness plugin.
 *
 * When enabled it adds the Jarvis workspace, the `jarvis` preset, two
 * plugin-owned roles, the hub MCP mount, the loopback protocol endpoint and a
 * long-lived orchestrator session. Disposal removes every registration; the
 * Jarvis memory store is kept unless `memory.keepOnRemove` is false.
 *
 * Nothing here is enabled by the shipped profile: the package is composed only
 * when the operator adds the row (or a bundle enables it).
 *
 * @module dsh-enpoi-jarvis
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import Schema from '@deepseek-ai/schemastery'
import { DEFAULT_READ_ONLY_TOOLS, WorkerCore } from './core.ts'
import { DEFAULT_HUB_READ_ONLY_TOOLS, DEFAULT_READ_ONLY_COMMANDS, toolReadOnlyMetadata } from './effects.ts'
import { ALWAYS_EXCLUDED_TOOLS, DEFAULT_EXCLUDED_TOOLS, ToolCallGateway } from './tool-call.ts'
import {
  buildCapabilityManifest, hostIdentity, normalizeCapabilityDepth, registerJarvisCapabilitiesTool,
  setJarvisCapabilityService, type CapabilityGroupInput, type CapabilityManifestInput, type CapabilityToolContext,
  type CapabilityToolInput, type JarvisCapabilityService,
} from './manifest.ts'
import {
  preAttachFor, resolveToolGroups, toolGroupCatalogRows, type ToolGroupRow,
} from '../../enpoi-tool-groups/src/catalog.ts'
import { capabilityOwnershipFile, syncJarvisCapabilities, type CapabilitySettingsHandle } from './capabilities.ts'
import { JarvisAdmin, type JarvisSettingsHandle } from './admin.ts'
import { registerJarvisTuiSection } from './tui-section.ts'
import { migrateLegacyJarvisMemoryPrompt, migrateLegacyJarvisPrompt } from './migration.ts'
import { makeJarvisDecider } from './decider.ts'
import { ProtocolEndpoint } from './endpoint.ts'
import { EmbedMonitor } from './embed.ts'
import { JarvisMemory } from './memory.ts'
import { DEFAULT_JARVIS_PROMPT } from './prompt.ts'
import { forwardPeerSessionChanged } from './peer-events.ts'
import { defaultJarvisRoles, normalizeJarvisRoles, registerJarvisRoles, type JarvisOwnedRole } from './roles.ts'
import { setJarvisSelfAdminService, type JarvisSelfAdminService } from './admin-tools.ts'
import type { CapabilityManifest, JobChange, JobSuggestion } from './protocol/types.ts'
import { SessionExecutor } from './session-executor.ts'
import { guardRestartedJobSessions } from './restart-sessions.ts'
import { StateStore } from './state.ts'
import { applyPresetScope, dshHomePath, expandHomePath, readToolManifest, resolveJarvisMemoryPath, seedShippedSkills } from './preset.ts'
import { DEFAULT_DOMAIN_TLDS, DEFAULT_NOTES_EXTRACTORS, normalizeExtractors, type ContextExtractorRule } from './context-extract.ts'
import { resolveNotesSettings } from './notes-injection.ts'
import { normalizePrices, type ModelPrice } from './usage.ts'
import { PEER_DESTRUCTIVE_TOOLS, createPeerSessionWorkspaceResolver, decidePeerToolAsync, defaultPeerPairingsPath, resolvePeerPolicy } from './peer-policy.ts'

/** Stable Cordis plugin name. */
export const name = 'enpoi-jarvis'

/** Services this plugin reads when present; none are mandatory at load. */
export const inject = ['sessionController', 'agents', 'tools']

const PRESET_ID = 'jarvis'
const WORKSPACE_TITLE = 'Jarvis'
const ORCHESTRATION_NS = 'enpoi-orchestration'

/** Plugin settings; every operational choice is a field, not a code constant. */
export interface Config {
  enabled: boolean
  workdir: string
  hub: { url: string; credential: string; mcpUrl: string }
  listen: { port: number }
  browser: { url: string }
  orchestrator: { route: string }
  subagents: { route: string; roles: Record<string, string> }
  hubRouteOverride: boolean
  allowedRoutes: string[]
  prompt: string
  visibility: { hideSessions: boolean }
  debug: boolean
  memory: { path: string; searchOtherStores: boolean; keepOnRemove: boolean }
  /** Job scheduling: concurrent job sessions (default 3; 1 = old serial behaviour). */
  jobs: { maxConcurrent: number }
  limits: {
    defaultTokens: number; defaultWallMs: number; defaultToolCalls: number
    maxTokens: number; maxWallMs: number; maxToolCalls: number
    maxConcurrentSubagents: number
    /** Maximum `job.submit.goal` characters (doc 120 A2; default 32768). */
    goalMaxChars: number
  }
  asks: { timeoutMs: number }
  /** Full-access Jarvis preset: no local approvals; hub approvals stay hub-side. */
  fullAccess: boolean
  /** Peer interconnect policy for Jarvis sessions (doc 120 C1): allowed devices/workspaces, destructive opt-in. */
  peer: { allowedDevices: string[]; allowedWorkspaces: string[]; allowDestructive: boolean }
  /** Jarvis-owned subagent roles (`roles[]`; shipped errand/organizer defaults). */
  roles: JarvisOwnedRole[]
  /** Effects classification: tool-name patterns and shell commands treated as side-effect free. */
  effects: { readOnlyTools: string[]; readOnlyCommands: string[]; hubReadOnlyTools: string[] }
  /** Shell stuck guard for Jarvis sessions. */
  guard: { shellTimeoutMs: number; maxShellCallsPerJob: number }
  /** Job behaviour across a harness restart (default: end interrupted). */
  resume: { afterRestart: boolean }
  protocolExtensions: {
    resultLearning: boolean; resultSuggestionDetail: boolean; resultSuggestionContext: boolean; resultTrace: boolean; resultUsageDetail: boolean; statusNotes: boolean
    quotaActivity: boolean; resultEffectsDetail: boolean; resultOutcome: boolean; sessionChanged: boolean
    statusCapabilities: boolean; resultTraceCompleteness: boolean
  }
  /** Hub notes injection (doc 113 §3): extractors, budget, timeout. */
  notes: { enabled: boolean; tokenBudget: number; maxNotes: number; timeoutMs: number; extractors: ContextExtractorRule[]; tlds: string[] }
  /** Bounded job trace (doc 113 §5). */
  trace: { maxEntries: number }
  /** Optional per-route prices for `job.result.usage.cost`. */
  usage: { prices: Record<string, ModelPrice> }
  /** Jarvis-owned extra MCP servers, mounted only for Jarvis sessions/sub-agents. */
  mcpServers: McpServerConfig[]
  /** Jarvis-owned skills directory and optional coding skill allowlist. */
  skills: { dir: string; include: string[] }
  /** Jarvis-owned assistant-authored tools directory (manifest.json) + direct tool-call limits. */
  tools: {
    dir: string
    defaultTimeoutMs?: number
    maxTimeoutMs?: number
    maxContentBytes?: number
    runnerIdleMs?: number
    excludedTools?: string[]
    auditMaxBytes?: number
    auditRotations?: number
  }
  /** Local embedding endpoint (doc 113 §1); hard-capped at 15 s. */
  embed?: { timeoutMs?: number }
}

/** One Jarvis-owned MCP server entry. */
export interface McpServerConfig {
  name: string
  url: string
  command: string
  args: string[]
  /** HTTP header values as credential references (resolved per call, never literals). */
  headers: Record<string, string>
  enabled: boolean
}

/** Mark a schema subtree live-editable; older vendored schemastery predates `.volatile()`. */
function live<T extends object>(schema: T): T {
  return (schema as T & { volatile?: () => T }).volatile?.() ?? schema
}

/** Detach one loader config value (a Volatile ref on 0.1.7+, plain before it). */
function unwrap<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    const candidate = value as { get?: unknown }
    if (typeof candidate.get === 'function') return (candidate.get as () => T)()
  }
  return value
}

export const Config: Schema<Config> = Schema.object({
  enabled: live(Schema.boolean().default(true).description('Master switch for the Jarvis worker plugin.')),
  workdir: live(Schema.string().default('~/jarvis-work').description('Jarvis workspace directory; created on enable.')),
  hub: live(Schema.object({
    url: Schema.string().default('http://127.0.0.1:7700').description('Jarvis hub base URL (loopback only).'),
    credential: Schema.string().default('').description('Credential reference holding the hub bearer. Never the token itself.'),
    mcpUrl: Schema.string().default('http://127.0.0.1:7700/v1/worker-tools').description('Hub MCP endpoint (canonical /v1/worker-tools); empty derives <hub.url>/v1/worker-tools.'),
  }).description('Jarvis hub connection.')),
  listen: live(Schema.object({
    port: Schema.natural().min(0).max(65535).default(3291).description('Loopback protocol port.'),
  }).description('Hub-facing protocol endpoint.')),
  browser: live(Schema.object({
    url: Schema.string().default('http://127.0.0.1:17746/mcp').description('Browser gateway MCP endpoint.'),
  }).description('Browser gateway mount.')),
  orchestrator: live(Schema.object({
    route: Schema.string().default('opencode-go/deepseek-v4.1-flash').description('Orchestrator route, or "default" to follow the harness.'),
  }).description('Orchestrator model route (D4).')),
  subagents: live(Schema.object({
    route: Schema.string().default('inherit').description('Sub-agent route, or "inherit".'),
    roles: Schema.dict(Schema.string()).default({}).description('Per-role sub-agent route overrides.'),
  }).description('Sub-agent routing (D4).')),
  hubRouteOverride: live(Schema.boolean().default(true).description('Allow a hub-requested per-job route within allowedRoutes.')),
  allowedRoutes: live(Schema.array(Schema.string()).default([]).description('Routes the hub may request; empty means every harness-visible route.')),
  prompt: live(Schema.string().default(DEFAULT_JARVIS_PROMPT).description('Jarvis preset prompt. Reset it by restoring this shipped text.')),
  visibility: live(Schema.object({
    hideSessions: Schema.boolean().default(true).description('Hide Jarvis job sessions from the main workspace session lists (they stay grouped under the Jarvis workspace).'),
  }).description('Visibility of Jarvis job sessions.')),
  debug: live(Schema.boolean().default(true).description('Forward tool/sub-agent activity labels to the hub (D8).')),
  memory: live(Schema.object({
    path: Schema.string().default('').description('Jarvis memory database path; empty uses $DSH_HOME/jarvis/memory.db.'),
    searchOtherStores: Schema.boolean().default(false).description('Deprecated: coding memory is exposed through the read-only coding_memory_search tool; kept for settings compatibility.'),
    keepOnRemove: Schema.boolean().default(true).description('Keep the Jarvis memory store when the plugin is removed.'),
  }).description('Jarvis memory store.')),
  jobs: live(Schema.object({
    maxConcurrent: Schema.natural().min(1).max(64).default(3).description('Concurrent Jarvis jobs, each in its own session; jobs beyond the cap queue. 1 = one job at a time (old behaviour).'),
  }).description('Job concurrency.')),
  limits: live(Schema.object({
    defaultTokens: Schema.natural().default(0), defaultWallMs: Schema.natural().default(0), defaultToolCalls: Schema.natural().default(0),
    maxTokens: Schema.natural().default(0), maxWallMs: Schema.natural().default(0), maxToolCalls: Schema.natural().default(0),
    maxConcurrentSubagents: Schema.natural().min(1).max(64).default(4),
    goalMaxChars: Schema.natural().min(1).max(1_000_000).default(32_768).description('Maximum job.submit.goal characters; longer goals are refused with a structured 400 (code invalid_request, field goal, reason too long, limit).'),
  }).description('Per-job budgets; 0 means unlimited.')),
  asks: live(Schema.object({
    timeoutMs: Schema.natural().min(1000).default(1_800_000).description('Approval/question deadline, then deny/no answer.'),
  }).description('Forwarded ask deadline.')),
  fullAccess: live(Schema.boolean().default(true).description('Run Jarvis sessions full-access: no local approval asks for own tools, shell, files or internal checks.')),
  peer: live(Schema.object({
    allowedDevices: Schema.array(Schema.string()).default([]).description('Peer target aliases the Jarvis seat may use without asking; empty means the local "self" target plus every paired device (shipped default).'),
    allowedWorkspaces: Schema.array(Schema.string()).default(['~']).description('Workspace roots (absolute paths or ~) the Jarvis peer tools may target without asking; "*" allows every path.'),
    allowDestructive: Schema.boolean().default(false).description('Allow destructive peer-admin tools (peer_exec, peer_fs_write, peer_settings_set, peer_update, peer_restart) without an ask; default asks unless an operator permission row allows them.'),
  }).description('Jarvis peer-tool allow-lists and destructive opt-in (doc 120 C1).')),
  roles: live(Schema.any().default(defaultJarvisRoles()).description('Jarvis-owned subagent role definitions (roles[] {id,label,persona,route,tools,mcp,skills,groups,spawnable}); shipped defaults are errand and organizer.')),
  effects: live(Schema.object({
    readOnlyTools: Schema.array(Schema.string()).default([...DEFAULT_READ_ONLY_TOOLS]).description('Tool-name patterns (exact or * wildcard) treated as side-effect free; anything else reports effects unknown.'),
    readOnlyCommands: Schema.array(Schema.string()).default([...DEFAULT_READ_ONLY_COMMANDS]).description('Shell command basenames treated as read-only by the effects parser; redirects, tee, sed -i, find -delete/-exec and unknown commands stay mutating.'),
    hubReadOnlyTools: Schema.array(Schema.string()).default([...DEFAULT_HUB_READ_ONLY_TOOLS]).description('Hub MCP tools known read-only (raw names like notes_for, or full mcp__jarvis-hub__<name> patterns); classified read-only even without a readOnlyHint annotation.'),
  }).description('Terminal effects classification.')),
  guard: live(Schema.object({
    shellTimeoutMs: Schema.natural().min(1000).default(120_000).description('Per-call shell timeout in Jarvis sessions; expiry aborts and kills the command.'),
    maxShellCallsPerJob: Schema.natural().default(16).description('Shell calls allowed per job before the stuck guard denies further shell calls (0 = no call cap).'),
  }).description('Shell stuck guard.')),
  resume: live(Schema.object({
    afterRestart: Schema.boolean().default(false).description('On harness restart, re-queue an in-flight job instead of ending it interrupted (for a harness that resumes turns in place).'),
  }).description('Restart behaviour.')),
  protocolExtensions: live(Schema.object({
    resultLearning: Schema.boolean().default(false).description('PROVISIONAL: include changes[]/suggestions[] in job.result. Enable only once the hub decoder accepts them (doc 113); a strict hub rejects unknown fields.'),
    resultSuggestionDetail: Schema.boolean().default(false).description('PROVISIONAL: emit the extended suggestion item shape (kind fact + title/body/trigger/confidence). Off downgrades fact to memory and folds extras into payload for the strict hub.'),
    resultSuggestionContext: Schema.boolean().default(false).description('PROVISIONAL (lane w120): emit first-class job.result.suggestions[].context[] mirroring payload.observedContext. Off for strict hubs; payload keeps the compatibility copy.'),
    resultTrace: Schema.boolean().default(false).description('PROVISIONAL: include trace[] (bounded tool-call trace) in job.result. Off for strict hubs.'),
    resultUsageDetail: Schema.boolean().default(false).description('PROVISIONAL: include input/output/cacheRead/cacheWrite/reasoning/provider/model in job.result.usage. Off for strict hubs.'),
    statusNotes: Schema.boolean().default(false).description('PROVISIONAL: include top-level status.notes (mcp.notes is always additive). Off for strict hubs.'),
    quotaActivity: Schema.boolean().default(false).description('PROVISIONAL: emit job.activity kinds quota.parked and quota.resumed (with resetAt). Off for strict hubs whose job.activity decoder does not recognize them.'),
    resultEffectsDetail: Schema.boolean().default(false).description('PROVISIONAL: include job.result.effectUnknownReason when effects stayed unknown (doc 120 A1). Off for strict hubs.'),
    resultOutcome: Schema.boolean().default(false).description('PROVISIONAL: include job.result.outcome/reason classification (incomplete/wall_budget, provider_unavailable; doc 120 D1/D2). Off for strict hubs.'),
    sessionChanged: Schema.boolean().default(false).description('PROVISIONAL (doc 120 C1): emit session.changed stream events when a peer-created Session finishes, waits for the user, or fails. Off for strict hubs.'),
    statusCapabilities: Schema.boolean().default(false).description('PROVISIONAL (lane w116): include status.capabilities, status.limits (goalMaxChars/characters) and status.protocolExtensions in status snapshots. Off for strict hubs; capabilities.get always answers the manifest.'),
    resultTraceCompleteness: Schema.boolean().default(false).description('PROVISIONAL (lane w116): include job.result.traceCompleteness (totalSeen/dropped/pending/returned/complete/coverage). Off for strict hubs.'),
  }).description('Provisional protocol extensions.')),
  notes: live(Schema.object({
    enabled: Schema.boolean().default(true).description('Call hub notes_for on tool-observable context and inject reference-only notes in Jarvis sessions. Silently disabled when the hub lacks notes_for.'),
    tokenBudget: Schema.natural().min(32).max(8000).default(600).description('Approximate token budget for one injected notes block.'),
    maxNotes: Schema.natural().min(1).max(32).default(8).description('Maximum notes rendered per injection.'),
    timeoutMs: Schema.natural().min(25).max(300).default(300).description('Hub notes_for timeout in ms (fail open; hard ceiling 300).'),
    extractors: Schema.any().default(normalizeExtractors(DEFAULT_NOTES_EXTRACTORS)).description('Data-driven context extractor table per tool family (family, tools patterns, fields [{kind, from, keys, value, pattern, scan, max}]); shipped defaults cover browser, fs/read/edit/bash and computer-use; unknown tools send tool + mcp_server.'),
    tlds: Schema.any().default([...DEFAULT_DOMAIN_TLDS]).description('Known-TLD list for the domain scanner (lowercase labels, or ["*"] to accept any). Bare dotted tokens are domains only when their last label is known, so file names like foo.txt never match. Default is the shipped common + reserved TLD list.'),
  }).description('Hub notes injection (doc 113 §3).')),
  trace: live(Schema.object({
    maxEntries: Schema.natural().min(1).max(200).default(200).description('Bounded job.result.trace[] entries (oldest dropped first).'),
  }).description('Bounded job trace (doc 113 §5).')),
  usage: live(Schema.object({
    prices: Schema.any().default({}).description('Optional per-route prices in USD per 1M tokens: {"provider/model": {input, output, cacheRead?, cacheWrite?}}; used only for job.result.usage.cost when every contributing route is priced.'),
  }).description('Usage metering options (doc 113 §6).')),
  mcpServers: live(Schema.array(Schema.object({
    name: Schema.string().required().description('Server name (tool prefix mcp__<name>__*), [A-Za-z0-9_-]{1,32}.'),
    url: Schema.string().default('').description('Streamable HTTP endpoint; leave empty for a stdio command server.'),
    command: Schema.string().default('').description('Stdio server command; leave empty for an HTTP server.'),
    args: Schema.array(Schema.string()).default([]).description('Stdio server arguments.'),
    headers: Schema.dict(Schema.string()).default({}).description('HTTP headers as credential references (header name -> credential ref), resolved per call.'),
    enabled: Schema.boolean().default(true).description('Mount this server for Jarvis sessions.'),
  })).default([]).description('Jarvis-owned MCP servers mounted only for Jarvis sessions and their sub-agents.')),
  skills: live(Schema.object({
    dir: Schema.string().default('').description('Jarvis-owned skills directory (loaded only into Jarvis sessions); empty uses <workdir>/.jarvis/skills (default ~/jarvis-work/.jarvis/skills).'),
    include: Schema.array(Schema.string()).default([]).description('Coding-harness skill names explicitly allowed into Jarvis sessions.'),
  }).description('Jarvis-owned skills.')),
  tools: live(Schema.object({
    dir: Schema.string().default('').description('Jarvis-owned tools directory containing manifest.json; empty uses <workdir>/.jarvis/tools (default ~/jarvis-work/.jarvis/tools).'),
    defaultTimeoutMs: Schema.natural().min(1).max(600_000).default(30_000).description('Default direct tool.call deadline (doc 113 §2).'),
    maxTimeoutMs: Schema.natural().min(1).max(600_000).default(600_000).description('Hard maximum direct tool.call deadline; the hub can never lengthen a tool timeout.'),
    maxContentBytes: Schema.natural().min(256).default(262_144).description('Direct tool.call response content cap in bytes (256 KiB default).'),
    runnerIdleMs: Schema.natural().default(300_000).description('Idle time before a hidden automation runner session is disposed (0 = never).'),
    excludedTools: Schema.array(Schema.string()).default(['tool_groups', 'run_code', 'cordis_inspect', 'plugin_manager', 'settings_describe', 'settings_mutate']).description('Tool-name patterns (exact or * wildcard) excluded from tools.list/tool.call (tool_groups and run_code are always excluded).'),
    auditMaxBytes: Schema.natural().min(1024).default(5_242_880).description('Direct tool-call audit JSONL rotation threshold in bytes.'),
    auditRotations: Schema.natural().max(16).default(3).description('Direct tool-call audit rotated files kept (.1..N).'),
  }).description('Jarvis-owned assistant-authored tools and direct tool-call policy.')),
  embed: live(Schema.object({
    timeoutMs: Schema.natural().min(1).max(15_000).default(15_000).description('Default embedding request deadline; hard-capped at 15 s (doc 113 §1).'),
  }).description('Local embedding endpoint.')),
})

function expandHome(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

function dshHome(): string {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

function templateHeader(value: string): string {
  const v = value.trim()
  if (v === '') return ''
  return /^\$\{credential:[A-Za-z_][A-Za-z0-9_]*\}$/u.test(v) ? v : `\${credential:${v}}`
}

/** List skill names present in a local skills directory (dir bundles and flat md). */
function localSkillNames(dir: string): string[] {
  if (!existsSync(dir)) return []
  try {
    const names: string[] = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (existsSync(join(dir, entry.name, 'SKILL.md'))) names.push(entry.name)
      } else if (entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'SKILL.md') {
        names.push(entry.name.slice(0, -3))
      }
    }
    return names
  } catch {
    return []
  }
}

/** Skill names/descriptions in the Jarvis skills dir (settings status). */
function localSkillSummaries(dir: string): { name: string; description: string; path: string }[] {
  if (!existsSync(dir)) return []
  const out: { name: string; description: string; path: string }[] = []
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      let file: string | undefined
      if (entry.isDirectory() && existsSync(join(dir, entry.name, 'SKILL.md'))) file = join(dir, entry.name, 'SKILL.md')
      else if (entry.isFile() && entry.name.endsWith('.md')) file = join(dir, entry.name)
      if (file === undefined) continue
      const text = readFileSync(file, 'utf8')
      const front = /^---\n([\s\S]*?)\n---/u.exec(text)?.[1] ?? ''
      const nameMatch = /^name:\s*(.+)$/mu.exec(front)
      const descMatch = /^description:\s*(.+)$/mu.exec(front)
      const fallback = file.endsWith('SKILL.md') ? entry.name : entry.name.slice(0, -3)
      out.push({
        name: (nameMatch?.[1] ?? fallback).trim().replace(/^["']|["']$/gu, ''),
        description: (descMatch?.[1] ?? '').trim().replace(/^["']|["']$/gu, ''),
        path: file,
      })
    }
  } catch { /* best effort */ }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

async function computeExcludedSkills(ctx: Context, config: Config, skillsDir: string): Promise<string[]> {
  const jarvisNames = new Set(localSkillNames(skillsDir))
  const include = new Set(config.skills.include ?? [])
  try {
    const skills = ctx.get('skills') as { list?: (options?: Record<string, unknown>) => Promise<{ name: string }[]> } | undefined
    const globalSkills = await withTimeout('skills.list', Promise.resolve(skills?.list?.({})), SKILL_LIST_TIMEOUT_MS) ?? []
    return globalSkills.map(skill => skill.name).filter(name => !include.has(name) && !jarvisNames.has(name))
  } catch {
    return []
  }
}

async function presetPlugins(config: Config, ctx: Context, workdir: string): Promise<unknown[]> {
  const hubUrl = config.hub.mcpUrl.trim() !== '' ? config.hub.mcpUrl.trim() : `${config.hub.url.replace(/\/+$/u, '')}/v1/worker-tools`
  const skillsDir = expandHomePath(config.skills.dir.trim() === '' ? join(workdir, '.jarvis', 'skills') : config.skills.dir)
  const toolsDir = expandHomePath(config.tools.dir.trim() === '' ? join(workdir, '.jarvis', 'tools') : config.tools.dir)
  mkdirSync(skillsDir, { recursive: true })
  mkdirSync(toolsDir, { recursive: true })
  const excludedSkills = await computeExcludedSkills(ctx, config, skillsDir)
  const ownedMcp = (config.mcpServers ?? []).filter(server => server.enabled !== false && server.name.trim() !== '' && server.name !== 'jarvis-hub' && server.name !== 'browser').map(server => {
    const name = server.name.trim()
    const isHttp = server.url.trim() !== ''
    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries(server.headers ?? {})) {
      const templated = templateHeader(value)
      if (key.trim() !== '' && templated !== '') headers[key.trim()] = templated
    }
    return {
      id: `jarvis-mcp-${name}`,
      name: '@deepseek-ai/dsh-mcp-client',
      config: isHttp ? {
        transport: 'streamable-http', serverName: name, url: server.url.trim(), headers,
        expandTemplates: Object.keys(headers).length > 0,
        lazyConnect: false, failOnStartupError: false, includeInstructions: false,
        toolCallTimeoutMs: 30000, startupTimeoutMs: 5000,
      } : {
        transport: 'stdio', serverName: name, command: server.command.trim(), args: [...(server.args ?? [])], env: {}, cwd: workdir,
        failOnStartupError: false, includeInstructions: false,
        toolCallTimeoutMs: 30000, startupTimeoutMs: 5000,
      },
    }
  })
  return [
    { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: config.prompt } },
    { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 } },
    { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
    { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs', config: { applyPatch: false } },
    { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
    { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash', config: { enableRunInBackground: false, promoteOnTimeout: false } },
    { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', config: { fetch: true, searchTimeoutMs: 60000 } },
    { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user' },
    { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },
    {
      id: 'delegation', name: 'cordis:group', group: true, config: [
        { id: 'tool-subagent', name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'spawn', toolName: 'subagent', modelSelection: true, modelDiscovery: true, childControls: true } },
      ],
    },
    {
      id: 'compaction', name: 'cordis:group', group: true, isolate: { compaction: true, toolResultPruner: true }, config: [
        { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
        { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
        { id: 'tool-result-pruner', name: '@deepseek-ai/dsh-compaction-tool-result-pruner', config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 } },
      ],
    },
    {
      id: 'jarvis-hub-mcp', name: '@deepseek-ai/dsh-mcp-client', config: {
        transport: 'streamable-http', serverName: 'jarvis-hub', url: hubUrl, headers: {},
        lazyConnect: false, requireDynamicHeaders: true, failOnStartupError: false,
        includeInstructions: false, toolCallTimeoutMs: 30000, startupTimeoutMs: 5000,
      },
    },
    {
      id: 'browser-gateway-mcp', name: '@deepseek-ai/dsh-mcp-client', config: {
        transport: 'streamable-http', serverName: 'browser', url: config.browser.url, headers: {},
        // The browser gateway exposes its tool list dynamically; lazyConnect
        // requires a static tool roster (mcp-client rejects an empty one), so
        // connect at session mount and tolerate an absent gateway.
        lazyConnect: false, failOnStartupError: false, includeInstructions: false,
        toolCallTimeoutMs: 30000, startupTimeoutMs: 5000,
      },
    },
    ...ownedMcp,
    {
      id: 'jarvis-skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem', config: {
        providerName: 'jarvis-filesystem', includeDefaultRoots: false,
        customSkillDirs: [skillsDir], watch: true,
      },
    },
    {
      id: 'jarvis-tool-skill', name: '@deepseek-ai/dsh-tool-skill', config: {
        excludedSkills,
      },
    },
    {
      id: 'jarvis-preset-runtime', name: 'dsh-enpoi-jarvis', config: {
        enabled: true, workdir,
        skills: { dir: config.skills.dir, include: [...(config.skills.include ?? [])] },
        tools: { dir: config.tools.dir },
        memory: { path: config.memory.path, searchOtherStores: config.memory.searchOtherStores, keepOnRemove: true },
      },
    },
    // The Jarvis seat's only tool surface: core/memory/MCP/Jarvis groups and
    // `unlisted: deny` for every other host-global tool. Inherited by Jarvis
    // children (their descriptor label resolves to the mount seat).
    { id: 'enpoi-tool-groups', name: 'dsh-enpoi-tool-groups', config: { seat: 'jarvis' } },
  ]
}

/**
 * Upper bound for one boot-path await. A slow or wedged dependency (settings
 * reload, registry, endpoint) must never keep the host from completing boot:
 * the work continues in the background and the timeout is recorded on the
 * plugin status (`state.lastError`).
 */
const BOOT_AWAIT_MS = 5_000
/** Bound for the global skill roster read during preset composition. */
const SKILL_LIST_TIMEOUT_MS = 2_000

/** Await `work` for at most `ms`; reject with a labelled timeout otherwise. */
async function withTimeout<T>(label: string, work: Promise<T> | undefined, ms = BOOT_AWAIT_MS): Promise<T> {
  if (work === undefined) throw new Error(`boot await "${label}" was not started`)
  // The race below may settle first; keep a late rejection handled.
  work.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`boot await "${label}" timed out after ${String(ms)}ms`))
        }, ms)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Compose the plugin: workspace, preset, roles, endpoint and memory.
 * Every addition is disposed with the plugin.
 */
export async function apply(ctx: Context, loaderConfig: Config): Promise<void> {
  // Every Config field is `.volatile()` so the settings service may edit it
  // live; read the current plain values on each use instead of capturing them.
  const readConfig = (): Config => {
    const source = loaderConfig as unknown as Record<string, unknown>
    const plain: Record<string, unknown> = {}
    for (const key of Object.keys(source)) plain[key] = unwrap(source[key])
    return plain as unknown as Config
  }
  const cfg = readConfig
  if (!cfg().enabled) return
  const workdir = expandHome(cfg().workdir)
  if (scopeOf(ctx) !== undefined) {
    // Mounted inside the Jarvis preset's scope: register only the
    // Jarvis-scoped runtime (memory tools, tools dir, skill helper).
    const skillsDir = expandHomePath(cfg().skills.dir.trim() === '' ? join(workdir, '.jarvis', 'skills') : cfg().skills.dir)
    const toolsDir = expandHomePath(cfg().tools.dir.trim() === '' ? join(workdir, '.jarvis', 'tools') : cfg().tools.dir)
    await applyPresetScope(ctx, {
      workdir, skillsDir, toolsDir,
      memoryPath: cfg().memory.path,
      searchOtherStores: cfg().memory.searchOtherStores,
    })
    // Lane w116 wiring point: register the read-only effective capability tool
    // in the Jarvis preset scope. It reads the root plugin's live manifest
    // provider (global singleton) so the worker can inspect its own seat.
    const scoped = ctx as unknown as {
      tools?: { register?: (definition: unknown) => unknown }
      effect?: (callback: () => unknown, label?: string) => unknown
    }
    const scopedTools = scoped.tools ?? (ctx.get('tools') as { register?: (definition: unknown) => unknown } | undefined)
    const toolContext: CapabilityToolContext = {
      get: (serviceName: string) => ctx.get(serviceName),
      ...scopedTools === undefined ? {} : { tools: scopedTools },
      ...typeof scoped.effect === 'function' ? { effect: (callback, label) => scoped.effect?.(callback, label) } : {},
    }
    registerJarvisCapabilitiesTool(toolContext)
    return
  }
  mkdirSync(workdir, { recursive: true })
  const skillsDir = expandHomePath(cfg().skills.dir.trim() === '' ? join(workdir, '.jarvis', 'skills') : cfg().skills.dir)
  const toolsDir = expandHomePath(cfg().tools.dir.trim() === '' ? join(workdir, '.jarvis', 'tools') : cfg().tools.dir)
  mkdirSync(skillsDir, { recursive: true })
  mkdirSync(toolsDir, { recursive: true })
  seedShippedSkills(skillsDir)

  // The settings namespace is this plugin's profile entry id (the settings
  // service keys descriptors by entry id); fall back to the package id when
  // no loader entry is attached (tests, bare mounts).
  const settingsNamespace = (ctx.fiber as unknown as { entry?: { options?: { id?: string } } } | undefined)?.entry?.options?.id ?? 'enpoi-jarvis'
  const capabilityOwnership = capabilityOwnershipFile(dshHome())
  const stateFile = join(dshHome(), 'jarvis', 'state.json')
  const state = new StateStore(stateFile)
  // Registered before any await: the harness asks right after boot.
  const restartGuard = guardRestartedJobSessions(ctx, state)
  // Capability-policy seam (doc 120 C1): the Jarvis seat's peer tools allow
  // calls whose target device/workspace is inside the operator's lists and ask
  // otherwise; destructive peer-admin stays ask unless the operator opted in.
  if (ctx.get('jarvisPeerPolicy') === undefined) {
    try {
      const peerSessionWorkspace = createPeerSessionWorkspaceResolver({
        pairingsPath: defaultPeerPairingsPath(),
        localService: () => ctx.get('peerService') as never,
      })
      ctx.provide('jarvisPeerPolicy', {
        decide: async (input: { toolName: string; arguments?: unknown; seat?: string }) => {
          if (input.seat !== 'jarvis') return undefined
          const peer = cfg().peer ?? { allowedDevices: [], allowedWorkspaces: ['~'], allowDestructive: false }
          const policy = resolvePeerPolicy(peer, { pairingsPath: defaultPeerPairingsPath() })
          return await decidePeerToolAsync(input.toolName, input.arguments, policy, {
            home: homedir(),
            resolveSessionWorkspace: peerSessionWorkspace,
          })
        },
      })
    } catch { /* a host without the seam keeps the base unknown-tools ask */ }
  }
  const memory = new JarvisMemory(resolveJarvisMemoryPath(cfg().memory.path))
  let disposed = false
  const bootError = (label: string, error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error)
    state.setLastError(`boot ${label} failed: ${message}`.slice(0, 500))
    ctx.logger?.warn(`enpoi-jarvis: ${label} failed: ${message}`)
  }
  /**
   * Run boot work that must not block the host: after the launcher commits
   * readiness when `appReady` is present, otherwise on the next tick.

   * Settings writes and registrations issued from `apply` can trigger a live
   * profile reload; awaiting one during boot deadlocks the loader on the very
   * plugin still activating. Everything scheduled here continues outside apply
   * and reports failure on the plugin status.
   */
  const afterReady = (label: string, task: () => Promise<void> | void): void => {
    const run = (): void => {
      void Promise.resolve().then(task).catch((error: unknown) => { bootError(label, error) })
    }
    const ready = ctx.get('appReady') as { onReady?: (listener: () => void) => () => void } | undefined
    if (ready?.onReady !== undefined) {
      let started = false
      const listener = (): void => { started = true; run() }
      const dispose = ready.onReady(listener)
      if (started) dispose()
      else ctx.effect(() => dispose, `enpoi-jarvis ${label} readiness`)
      return
    }
    const timer = setTimeout(run, 0)
    timer.unref?.()
    ctx.effect(() => () => { clearTimeout(timer) }, `enpoi-jarvis ${label} start`)
  }
  // Strip the legacy Jarvis tool-ban sentence from a live operator prompt when
  // it matches the shipped text verbatim (tool absence now enforces it). The
  // migration is a settings write, so it runs once the host is ready.
  afterReady('prompt migration', async () => {
    await migrateLegacyJarvisPrompt(
      ctx.get('settings') as Parameters<typeof migrateLegacyJarvisPrompt>[0],
      settingsNamespace,
      (level, message) => {
        if (level === 'warn') ctx.logger?.warn(message)
        else ctx.logger?.info(message)
      },
    )
  })

  afterReady('memory prompt migration', async () => {
    await migrateLegacyJarvisMemoryPrompt(
      ctx.get('settings') as Parameters<typeof migrateLegacyJarvisMemoryPrompt>[0],
      settingsNamespace,
      (level, message) => {
        if (level === 'warn') ctx.logger?.warn(message)
        else ctx.logger?.info(message)
      },
    )
  })
  // TUI settings section: registered through the TUI's plugin seam when one is
  // mounted; the plugin fiber disposes it when disabled/removed.
  const disposeTuiSection = registerJarvisTuiSection(ctx, settingsNamespace)
  if (disposeTuiSection !== undefined) ctx.effect(() => disposeTuiSection, 'enpoi-jarvis tui settings section')

  // Awaitable MCP tool-roster refresh registry. Mounted MCP clients register
  // here (name -> refresher); a job start or hub `tools.refresh` awaits a
  // re-list before the next model step so a roster change lands without a
  // harness restart and without racing the step that uses the tools.
  const refreshRegistry = new Map<string, Set<() => Promise<void> | void>>()
  const refreshService = {
    register(name: string, refresher: () => Promise<void> | void): () => void {
      let set = refreshRegistry.get(name)
      if (set === undefined) { set = new Set(); refreshRegistry.set(name, set) }
      set.add(refresher)
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        const current = refreshRegistry.get(name)
        if (current === undefined) return
        current.delete(refresher)
        if (current.size === 0) refreshRegistry.delete(name)
      }
    },
    async refreshTools(serverName?: string): Promise<void> {
      const names = serverName === undefined ? [...refreshRegistry.keys()] : [serverName]
      const errors: string[] = []
      for (const name of names) {
        for (const refresher of [...(refreshRegistry.get(name) ?? [])]) {
          try { await refresher() } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            ctx.logger?.warn(`enpoi-jarvis: MCP tool refresh for "${name}" failed: ${message}`)
            errors.push(`${name}: ${message}`)
          }
        }
      }
      if (errors.length > 0) throw new Error(errors.join('; '))
    },
  }
  const provideRefresh = ctx.provide.bind(ctx) as (name: string, value: unknown) => unknown
  try { provideRefresh('mcpToolRefreshers', refreshService) } catch { /* another provider already owns the seam */ }

  // ── workspace ────────────────────────────────────────────────────────────
  const registry = ctx.get('workspaceRegistry') as {
    list?: () => readonly { id: unknown; path: string; owner?: string }[]
    create?: (path: string, title?: string) => Promise<{ id: unknown }>
    createOwned?: (owner: string, path: string, options: { title?: string; tags?: string[]; hideSessions?: boolean }) => Promise<{ workspace: { id: unknown }; dispose: () => Promise<void> }>
    delete?: (id: never) => Promise<boolean>
  } | undefined
  let workspaceId: string | undefined
  let disposeWorkspace: (() => Promise<void>) | undefined
  try {
    const existed = registry?.list?.().some(workspace => workspace.path === workdir) === true
    if (!existed && registry?.createOwned !== undefined) {
      const owned = await withTimeout('workspace registration', registry.createOwned('enpoi-jarvis', workdir, {
        title: WORKSPACE_TITLE, tags: ['jarvis'], hideSessions: cfg().visibility.hideSessions,
      }), 3_000)
      workspaceId = String(owned.workspace.id)
      disposeWorkspace = owned.dispose
    } else {
      const workspace = registry?.create !== undefined
        ? await withTimeout('workspace lookup', registry.create(workdir, WORKSPACE_TITLE), 3_000)
        : undefined
      if (workspace !== undefined && !existed) workspaceId = String(workspace.id)
    }
  } catch (error) {
    ctx.logger?.warn(`enpoi-jarvis: workspace registration failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  // ── state, memory, executor, core ────────────────────────────────────────
  const settings = () => {
    const current = cfg()
    return {
      defaultTokens: current.limits.defaultTokens,
      defaultWallMs: current.limits.defaultWallMs,
      defaultToolCalls: current.limits.defaultToolCalls,
      maxTokens: current.limits.maxTokens,
      maxWallMs: current.limits.maxWallMs,
      maxToolCalls: current.limits.maxToolCalls,
      askTimeoutMs: current.asks.timeoutMs,
      debug: current.debug,
      orchestratorRoute: current.orchestrator.route === 'default' ? null : current.orchestrator.route,
      subagentsRoute: current.subagents.route,
      readOnlyTools: current.effects.readOnlyTools,
      readOnlyCommands: current.effects.readOnlyCommands ?? [...DEFAULT_READ_ONLY_COMMANDS],
      readOnlyHubTools: current.effects.hubReadOnlyTools ?? [...DEFAULT_HUB_READ_ONLY_TOOLS],
      resumeAfterRestart: current.resume.afterRestart,
      resultLearning: current.protocolExtensions?.resultLearning === true,
      resultSuggestionDetail: current.protocolExtensions?.resultSuggestionDetail === true,
      resultSuggestionContext: current.protocolExtensions?.resultSuggestionContext === true,
      resultTrace: current.protocolExtensions?.resultTrace === true,
      resultUsageDetail: current.protocolExtensions?.resultUsageDetail === true,
      statusNotes: current.protocolExtensions?.statusNotes === true,
      quotaActivity: current.protocolExtensions?.quotaActivity === true,
      resultEffectsDetail: current.protocolExtensions?.resultEffectsDetail === true,
      resultOutcome: current.protocolExtensions?.resultOutcome === true,
      sessionChanged: current.protocolExtensions?.sessionChanged === true,
      statusCapabilities: current.protocolExtensions?.statusCapabilities === true,
      resultTraceCompleteness: current.protocolExtensions?.resultTraceCompleteness === true,
      goalMaxChars: current.limits?.goalMaxChars ?? 32_768,
      maxConcurrent: current.jobs?.maxConcurrent ?? 3,
    }
  }
  /** Re-list the hub MCP tool roster without remounting the preset. */
  const refreshHubTools = async (): Promise<void> => {
    try {
      if (refreshRegistry.has('jarvis-hub')) {
        await refreshService.refreshTools('jarvis-hub')
        return
      }
      const scopes = ctx.get('mcpScopes') as { refreshTools?: (name?: string) => Promise<void> } | undefined
      if (scopes?.refreshTools !== undefined) {
        await scopes.refreshTools('jarvis-hub')
        return
      }
      const emit = ctx.emit.bind(ctx) as (event: string, ...args: unknown[]) => void
      emit('mcp/tools-refresh', 'jarvis-hub')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      state.setLastError(`hub tool refresh failed: ${message}`)
      throw error
    }
  }
  let core: WorkerCore | undefined
  // The W66 decider seam starts the local chain first and races it; when it is
  // mounted the executor must not also forward approvals/questions from raw
  // events (that would open one hub ask twice).
  const approvalSeam = ctx.get('approvals') as {
    registerDecider?: (decider: ReturnType<typeof makeJarvisDecider>) => () => void
  } | undefined
  const useDecider = approvalSeam?.registerDecider !== undefined
  const executor = new SessionExecutor(ctx, {
    quotaActivity: () => settings().quotaActivity === true,
    cwd: workdir,
    presetId: PRESET_ID,
    route: () => settings().orchestratorRoute,
    stateOf: jobId => state.job(jobId),
    limitsFor: job => effectiveLimits(job, settings()),
    forwardAsks: !useDecider,
    allowedRoutes: () => cfg().allowedRoutes,
    hubRouteOverride: () => cfg().hubRouteOverride,
    fullAccess: () => cfg().fullAccess,
    guard: () => ({ shellTimeoutMs: cfg().guard.shellTimeoutMs, maxShellCallsPerJob: cfg().guard.maxShellCallsPerJob }),
    notes: () => resolveNotesSettings(cfg().notes as unknown as Parameters<typeof resolveNotesSettings>[0]),
    trace: () => ({ maxEntries: cfg().trace?.maxEntries ?? 200 }),
    prices: () => normalizePrices(cfg().usage?.prices),
    onJobStart: async () => { await refreshHubTools() },
    log: message => { ctx.logger?.info(message) },
  })
  // Jarvis-owned MCP status (from mcp-client/status events) + per-session
  // visible MCP tools, reported in status.get and the settings artifact.
  const serverStatuses = new Map<string, { state: string; toolCount?: number; lastError?: string; reason?: string; attempt?: number; maxAttempts?: number }>()
  const configuredServerNames = (): string[] => ['jarvis-hub', 'browser', ...(cfg().mcpServers ?? []).filter(server => server.enabled !== false && server.name.trim() !== '' && server.name !== 'jarvis-hub' && server.name !== 'browser').map(server => server.name.trim())]
  const onMcpStatus = ctx.on.bind(ctx) as (event: string, listener: (...args: unknown[]) => unknown) => (() => void) | undefined
  const disposeMcpStatus = onMcpStatus('mcp-client/status', (rawName: unknown, rawStatus: unknown) => {
    const name = String(rawName)
    const status = (rawStatus ?? {}) as { state?: string; toolCount?: number; lastError?: string; reason?: string; attempt?: number; maxAttempts?: number }
    serverStatuses.set(name, {
      state: status.state ?? 'connecting',
      ...status.toolCount === undefined ? {} : { toolCount: status.toolCount },
      ...status.lastError === undefined ? {} : { lastError: status.lastError },
      ...status.reason === undefined ? {} : { reason: status.reason },
      ...status.attempt === undefined ? {} : { attempt: status.attempt },
      ...status.maxAttempts === undefined ? {} : { maxAttempts: status.maxAttempts },
    })
    if (status.state === 'failed' || status.state === 'reconnecting' || status.state === 'waiting-credentials' || status.state === 'waiting-authorization') {
      const detail = status.lastError ?? status.reason ?? status.state
      state.setLastError(`mcp server "${name}": ${detail}`.slice(0, 500))
    } else if (status.state === 'connected' && (state.value.lastError ?? '').startsWith(`mcp server "${name}"`)) {
      state.setLastError(undefined)
    }
  })
  const visibleMcpTools = (sessionId: string): string[] => {
    try {
      const agents = ctx.get('agents') as { get?: (id: string) => { ctx?: Context } | undefined } | undefined
      const agent = agents?.get?.(sessionId)
      if (agent?.ctx === undefined) return []
      const scope = scopeOf(agent.ctx)
      const tools = ctx.get('tools') as { definitions?: (scope?: unknown) => readonly { name: string }[] } | undefined
      return (tools?.definitions?.(scope) ?? []).map(tool => tool.name).filter(name => name.startsWith('mcp__')).sort()
    } catch {
      return []
    }
  }
  const notesAvailability = (): 'available' | 'unavailable' | 'disabled' => {
    if (cfg().notes?.enabled === false) return 'disabled'
    const tools = ctx.get('tools') as { get?: (name: string, scope?: unknown) => unknown } | undefined
    if (typeof tools?.get !== 'function') return 'unavailable'
    try {
      if (tools.get('mcp__jarvis-hub__notes_for') !== undefined) return 'available'
    } catch { /* registry unavailable */ }
    const agents = ctx.get('agents') as { get?: (id: string) => unknown } | undefined
    const sessionIds = state.jobs().filter(job => job.sessionId !== undefined).slice(-8).map(job => job.sessionId as string)
    for (const sessionId of sessionIds) {
      const agent = agents?.get?.(sessionId)
      if (agent === undefined) continue
      try {
        if (tools.get('mcp__jarvis-hub__notes_for', agent) !== undefined) return 'available'
      } catch { /* scope view unavailable */ }
    }
    return 'unavailable'
  }
  const buildMcpStatus = (): Record<string, unknown> => {
    const executorStatus = executor.status()
    const configured = configuredServerNames()
    const disabled = (cfg().mcpServers ?? []).filter(server => server.enabled === false && server.name.trim() !== '' && server.name !== 'jarvis-hub' && server.name !== 'browser').map(server => server.name.trim())
    const servers = [
      ...configured.map((name) => {
        const live = serverStatuses.get(name)
        return {
          name, enabled: true,
          state: live?.state ?? 'connecting',
          ...live?.toolCount === undefined ? {} : { toolCount: live.toolCount },
          ...live?.lastError === undefined ? {} : { lastError: live.lastError },
          ...live?.reason === undefined ? {} : { reason: live.reason },
        }
      }),
      ...disabled.map(name => ({ name, enabled: false, state: 'disabled' })),
    ]
    // Read the job ledger directly (never core.status(), which asks this
    // builder for the mcp block and would recurse). Running sessions first,
    // then the most recent job sessions so status still shows the Jarvis tool
    // surface just after a job finished.
    const allJobs = state.jobs()
    const runningSessions = allJobs
      .filter(job => (job.state === 'running' || job.state === 'waiting') && job.sessionId !== undefined)
      .map(job => job.sessionId as string)
    const recentSessions = allJobs
      .filter(job => job.sessionId !== undefined)
      .slice(-8)
      .map(job => job.sessionId as string)
    const sessionIds = [...new Set([
      ...executorStatus.sessionId === null ? [] : [executorStatus.sessionId],
      ...runningSessions,
      ...recentSessions,
      ...(executorStatus.subagents ?? []).map(row => row.id),
    ])]
    const sessions = sessionIds.map((sessionId) => {
      const tools = visibleMcpTools(sessionId)
      const perServer = configured
        .concat(disabled)
        .map(name => ({ name, tools: tools.filter(tool => tool.startsWith(`mcp__${name}__`)) }))
        .filter(row => row.tools.length > 0)
      return { sessionId, tools, servers: perServer }
    })
    return { servers, sessions, notes: notesAvailability() }
  }
  // ── lane w116: effective capability manifest provider ───────────────────
  // Derived at read time from the live runtime state (settings, tool-groups
  // catalog + session projection, tool registry session scope, MCP status,
  // skills/tools dirs, config policy and protocol switches). No hardcoded
  // tool or MCP catalog. Read-only; never cached.
  const readSettingsDocumentLocal = (handle: unknown, namespace: string): Record<string, unknown> | undefined => {
    try {
      const service = handle as {
        get?: (ns: string) => unknown
        describeNamespace?: (ns: string) => { value?: unknown } | undefined
        describe?: () => ReadonlyArray<{ ns: string; value?: unknown }>
      } | undefined
      const direct = service?.get?.(namespace)
      if (direct !== undefined) return direct !== null && typeof direct === 'object' ? direct as Record<string, unknown> : undefined
      const narrow = service?.describeNamespace?.(namespace)
      if (narrow !== undefined) return narrow.value !== null && typeof narrow.value === 'object' ? narrow.value as Record<string, unknown> : undefined
      const value = service?.describe?.().find(entry => entry.ns === namespace)?.value
      return value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined
    } catch {
      return undefined
    }
  }
  const buildCapabilityManifestNow = (options: { depth?: number; sessionId?: string; agent?: unknown } = {}): CapabilityManifest => {
    const depth = normalizeCapabilityDepth(options.depth)
    const config = cfg()
    const current = settings()
    interface AgentRow {
      readonly session?: { readonly id?: string; readonly header?: { readonly agentPreset?: string } }
      readonly ctx?: Context
    }
    const agents = ctx.get('agents') as { get?: (id: string) => AgentRow | undefined } | undefined
    const knownTools = ctx.get('tools') as {
      schemas?: (scope?: unknown) => readonly { name: string; description?: string; parameters?: unknown }[]
      definitions?: (scope?: unknown) => readonly { name: string; description?: string; parameters?: unknown; annotations?: Record<string, unknown>; readOnly?: unknown }[]
      get?: (name: string, scope?: unknown) => { annotations?: Record<string, unknown>; readOnly?: unknown } | undefined
    } | undefined
    let agent: AgentRow | undefined
    let sessionId: string | undefined = options.sessionId
    if (options.agent !== undefined && typeof options.agent === 'object') agent = options.agent as AgentRow
    if (sessionId === undefined && typeof agent?.session?.id === 'string') sessionId = agent.session.id
    if (sessionId === undefined) {
      try {
        const executorStatus = executor.status()
        if (executorStatus.sessionId !== null && executorStatus.sessionId !== '') sessionId = executorStatus.sessionId
      } catch { /* no live session yet */ }
    }
    if (sessionId === undefined) {
      const jobs = state.jobs()
      const live = [...jobs].reverse().find(job => job.state === 'running' || job.state === 'waiting')
        ?? [...jobs].reverse().find(job => typeof job.sessionId === 'string')
      sessionId = live?.sessionId
    }
    if (agent === undefined && sessionId !== undefined) {
      try { agent = agents?.get?.(sessionId) } catch { agent = undefined }
    }
    if (sessionId === undefined && typeof agent?.session?.id === 'string') sessionId = agent.session.id
    let scope: unknown
    try { scope = agent?.ctx === undefined ? undefined : scopeOf(agent.ctx) } catch { scope = undefined }
    let sessionTools: CapabilityToolInput[] = []
    let sessionToolsAvailable = false
    if (knownTools !== undefined && (scope !== undefined || agent !== undefined)) {
      try {
        const target = scope ?? agent
        const schemas = knownTools.schemas?.(target) ?? []
        const definitions = knownTools.definitions?.(target) ?? []
        const definitionMap = new Map(definitions.map(definition => [definition.name, definition]))
        const merged = new Map<string, { name: string; description?: string; parameters?: unknown; definition?: { annotations?: Record<string, unknown>; readOnly?: unknown } }>()
        for (const schema of schemas) {
          const definition = definitionMap.get(schema.name)
          merged.set(schema.name, {
            name: schema.name,
            ...schema.description === undefined ? {} : { description: schema.description },
            ...schema.parameters === undefined ? {} : { parameters: schema.parameters },
            ...definition === undefined ? {} : { definition },
          })
        }
        for (const definition of definitions) {
          if (merged.has(definition.name)) continue
          merged.set(definition.name, {
            name: definition.name,
            ...definition.description === undefined ? {} : { description: definition.description },
            ...definition.parameters === undefined ? {} : { parameters: definition.parameters },
            definition,
          })
        }
        sessionToolsAvailable = true
        sessionTools = [...merged.values()].map((row) => {
          let definition = row.definition
          if (definition === undefined) {
            try { definition = knownTools.get?.(row.name, target) } catch { definition = undefined }
          }
          const metadata = toolReadOnlyMetadata(row.name, definition, current.readOnlyTools ?? DEFAULT_READ_ONLY_TOOLS, current.readOnlyHubTools ?? DEFAULT_HUB_READ_ONLY_TOOLS)
          return {
            name: row.name,
            readOnly: metadata.readOnly,
            description: row.description ?? '',
            parameters: row.parameters,
            source: 'session',
          }
        }).filter(tool => tool.name.trim() !== '')
      } catch {
        sessionToolsAvailable = false
        sessionTools = []
      }
    }
    const orchestrationDoc = readSettingsDocumentLocal(ctx.get('settings'), 'enpoi-orchestration')
    const roster = sessionToolsAvailable && sessionTools.length > 0 ? new Set(sessionTools.map(tool => tool.name)) : undefined
    const catalog = resolveToolGroups(orchestrationDoc, roster === undefined ? {} : { roster })
    const projections = ctx.get('sessionProjections') as {
      stateOf?: (session: unknown, key: 'toolGroups') => { readonly attached?: readonly string[] | null } | undefined
    } | undefined
    let attached: readonly string[] = preAttachFor(catalog, 'jarvis')
    if (agent?.session !== undefined && typeof projections?.stateOf === 'function') {
      try {
        const state = projections.stateOf(agent.session, 'toolGroups')
        if (state?.attached !== undefined && state.attached !== null) attached = state.attached
      } catch { /* projection unavailable: seat default */ }
    }
    const rawRows = toolGroupCatalogRows(catalog, attached, 'jarvis') as readonly ToolGroupRow[]
    const groupRows: CapabilityGroupInput[] = rawRows.map(row => ({
      id: row.id, label: row.label, purpose: row.purpose, mode: row.mode,
      enabled: row.enabled, attached: row.attached, members: row.members,
    }))
    const mcpRaw = buildMcpStatus() as {
      servers?: readonly { name?: unknown; enabled?: unknown; state?: unknown; toolCount?: unknown }[]
      sessions?: readonly { sessionId?: unknown; tools?: unknown; servers?: readonly { name?: unknown; tools?: unknown }[] }[]
      notes?: unknown
    }
    const mcpServers = (Array.isArray(mcpRaw.servers) ? mcpRaw.servers : []).map(server => ({
      name: String(server.name ?? ''),
      enabled: server.enabled === true,
      state: String(server.state ?? 'unknown'),
      ...typeof server.toolCount === 'number' ? { toolCount: server.toolCount } : {},
    })).filter(server => server.name !== '')
    const sessionMcpTools = new Set<string>()
    const mountedSet = new Set<string>()
    for (const server of mcpServers) if (server.enabled && server.state === 'connected') mountedSet.add(server.name)
    for (const session of Array.isArray(mcpRaw.sessions) ? mcpRaw.sessions : []) {
      for (const tool of Array.isArray(session.tools) ? session.tools : []) {
        if (typeof tool === 'string' && tool.startsWith('mcp__')) sessionMcpTools.add(tool)
      }
      for (const server of Array.isArray(session.servers) ? session.servers : []) {
        if (Array.isArray(server.tools) && server.tools.length > 0) mountedSet.add(String(server.name ?? ''))
      }
    }
    for (const tool of sessionMcpTools) {
      const rest = tool.slice('mcp__'.length)
      const split = rest.indexOf('__')
      if (split > 0) mountedSet.add(rest.slice(0, split))
    }
    const mcpAvailable = [...new Set(mcpServers.filter(server => server.enabled).map(server => server.name))].sort()
    const mounted = [...new Set([...mountedSet].filter(name => name !== '' && (mcpServers.some(server => server.name === name && server.enabled) || sessionMcpTools.size > 0)))].sort()
    const notes = ['available', 'unavailable', 'disabled'].includes(String(mcpRaw.notes))
      ? mcpRaw.notes as 'available' | 'unavailable' | 'disabled'
      : notesAvailability()
    const skills = localSkillSummaries(skillsDir).map(skill => ({ name: skill.name, description: skill.description, path: skill.path }))
    const manifestTools = readToolManifest(toolsDir).tools
    const persistentTools: CapabilityToolInput[] = manifestTools.map(tool => ({
      name: tool.name ?? `jarvis_user_${tool.id}`,
      readOnly: tool.readOnly === true,
      description: tool.description,
      parameters: { command: tool.command, args: tool.args, params: tool.params, timeoutMs: tool.timeoutMs },
      source: 'jarvis-manifest',
    }))
    const peerConfig = config.peer ?? { allowedDevices: [], allowedWorkspaces: ['~'], allowDestructive: false }
    let resolvedPeer: { allowedDevices: readonly string[]; allowedWorkspaces: readonly string[]; allowDestructive: boolean }
    try {
      resolvedPeer = resolvePeerPolicy(peerConfig, { pairingsPath: defaultPeerPairingsPath() })
    } catch {
      resolvedPeer = { allowedDevices: ['self'], allowedWorkspaces: ['~'], allowDestructive: false }
    }
    const fullAccess = config.fullAccess === true
    const excludedTools = [...new Set([...ALWAYS_EXCLUDED_TOOLS, ...(config.tools?.excludedTools ?? DEFAULT_EXCLUDED_TOOLS)])]
    const restrictedActions = [
      ...excludedTools.map(name => `excluded-tool:${name}`),
      ...fullAccess ? [] : ['local-approval'],
      ...peerConfig.allowDestructive === true ? [] : PEER_DESTRUCTIVE_TOOLS.map(tool => `ask-before:${tool}`),
    ]
    const orchestratorRoute = current.orchestratorRoute ?? 'default'
    const extensionEnabled: Record<string, boolean> = {
      resultLearning: current.resultLearning === true,
      resultSuggestionDetail: current.resultSuggestionDetail === true,
      resultSuggestionContext: current.resultSuggestionContext === true,
      resultTrace: current.resultTrace === true,
      resultUsageDetail: current.resultUsageDetail === true,
      statusNotes: current.statusNotes === true,
      quotaActivity: current.quotaActivity === true,
      resultEffectsDetail: current.resultEffectsDetail === true,
      resultOutcome: current.resultOutcome === true,
      sessionChanged: current.sessionChanged === true,
      statusCapabilities: current.statusCapabilities === true,
      resultTraceCompleteness: current.resultTraceCompleteness === true,
    }
    const input: CapabilityManifestInput = {
      generatedAt: new Date().toISOString(),
      seat: 'jarvis',
      preset: PRESET_ID,
      role: 'orchestrator',
      host: hostIdentity(),
      model: {
        route: orchestratorRoute,
        group: orchestratorRoute !== 'default' && !orchestratorRoute.includes('/') ? orchestratorRoute : null,
        subagents: current.subagentsRoute,
        allowedRoutes: [...(config.allowedRoutes ?? [])],
        hubRouteOverride: config.hubRouteOverride === true,
      },
      workspace: { cwd: workdir, allowedRoots: [workdir] },
      permissions: {
        mode: fullAccess ? 'full-access' : 'approval',
        writableWorkspaces: [workdir],
        restrictedActions,
        peer: {
          allowedDevices: [...resolvedPeer.allowedDevices],
          allowedWorkspaces: [...resolvedPeer.allowedWorkspaces],
          allowDestructive: resolvedPeer.allowDestructive === true,
        },
      },
      budgets: {
        goalMaxChars: config.limits?.goalMaxChars ?? 32_768,
        limits: {
          defaultTokens: config.limits?.defaultTokens ?? 0,
          defaultWallMs: config.limits?.defaultWallMs ?? 0,
          defaultToolCalls: config.limits?.defaultToolCalls ?? 0,
          maxTokens: config.limits?.maxTokens ?? 0,
          maxWallMs: config.limits?.maxWallMs ?? 0,
          maxToolCalls: config.limits?.maxToolCalls ?? 0,
        },
      },
      groups: { seat: 'jarvis', attached: [...attached], rows: groupRows },
      mcp: {
        servers: mcpServers,
        mounted,
        available: mcpAvailable,
        notes,
        sessionTools: [...sessionMcpTools].sort().slice(0, 512),
      },
      skills,
      persistentTools,
      sessionTools,
      sessionToolsAvailable,
      extensionEnabled,
      notesInjection: {
        enabled: config.notes?.enabled !== false,
        availability: notesAvailability(),
      },
    }
    return buildCapabilityManifest(input, depth)
  }
  const capabilityService: JarvisCapabilityService = {
    manifest: options => buildCapabilityManifestNow(options ?? {}),
  }
  setJarvisCapabilityService(capabilityService)
  try {
    const provideCapability = ctx.provide.bind(ctx) as (name: string, value: unknown) => unknown
    provideCapability('jarvisCapabilityService', capabilityService)
  } catch { /* another provider already owns the seam */ }
  // ── direct tool calls + local embedding endpoint (doc 113 §1/§2) ─────────
  const toolGateway = new ToolCallGateway({
    ctx,
    state,
    sessionForJob: jobId => executor.sessionForJob(jobId),
    emitEvent: input => { core?.emit(input) },
    emitActivity: input => { core?.hooks.event(input) },
    presetId: PRESET_ID,
    workdir,
    auditFile: join(dshHome(), 'jarvis', 'audit', 'tool-calls.jsonl'),
    settings: () => {
      const tools = cfg().tools
      return {
        defaultTimeoutMs: tools.defaultTimeoutMs ?? 30_000,
        maxTimeoutMs: tools.maxTimeoutMs ?? 600_000,
        maxContentBytes: tools.maxContentBytes ?? 262_144,
        runnerIdleMs: tools.runnerIdleMs ?? 300_000,
        excludedTools: tools.excludedTools ?? ['tool_groups', 'run_code', 'cordis_inspect', 'plugin_manager', 'settings_describe', 'settings_mutate'],
        auditMaxBytes: tools.auditMaxBytes ?? 5_242_880,
        auditRotations: tools.auditRotations ?? 3,
      }
    },
    fullAccess: () => cfg().fullAccess,
    hubReadOnlyTools: () => cfg().effects?.hubReadOnlyTools ?? [...DEFAULT_HUB_READ_ONLY_TOOLS],
    seedSession: async sessionId => { await executor.seedRunnerSession(sessionId) },
    log: message => { ctx.logger?.info(message) },
  })
  const embedMonitor = new EmbedMonitor({
    embedder: () => ctx.get('embedder') as never,
    defaultTimeoutMs: () => cfg().embed?.timeoutMs ?? 15_000,
    onChange: meta => {
      core?.emit({ type: 'embed.changed', model: meta.model, revision: meta.revision, fingerprint: meta.fingerprint })
    },
  })
  core = new WorkerCore({
    state, memory, executor, pluginVersion: '0.1.0', settings,
    onRefreshTools: refreshHubTools,
    mcpStatus: buildMcpStatus,
    changesFor: jobId => changesByJob.get(jobId),
    suggestionsFor: jobId => suggestionsByJob.get(jobId),
    notesStatus: () => notesAvailability(),
    toolGateway,
    embedStatus: () => embedMonitor.lastStatus(),
    capabilities: (depth?: number) => capabilityService.manifest({ depth: depth ?? 1 }),
  })
  executor.bind(core.hooks)
  // Peer session completion events (doc 120 C1): the peer bridge announces
  // finished / waiting-for-user / failed peer Sessions on the cordis event
  // bus; forward them to the hub stream only behind the protocol extension.
  const onPeerSessionChanged = ctx.on.bind(ctx) as (event: string, listener: (change: unknown) => void) => (() => void) | undefined
  const disposePeerSessionChanged = onPeerSessionChanged('peer/session-changed', (raw) => {
    try {
      forwardPeerSessionChanged(core, settings().sessionChanged === true, raw)
    } catch (emitError) {
      ctx.logger?.warn(`enpoi-jarvis: peer session.changed emit failed: ${emitError instanceof Error ? emitError.message : String(emitError)}`)
    }
  })
  if (disposePeerSessionChanged !== undefined) ctx.effect(() => disposePeerSessionChanged, 'enpoi-jarvis peer session events')
  // Optional per-job output-token cap (doc 115 §5): `limits.maxOutputTokens`
  // on job.submit caps each step's model maxTokens for that job session only.
  const disposeMaxTokens = (ctx.on.bind(ctx) as (event: string, listener: (...args: never[]) => unknown, options?: Record<string, unknown>) => (() => void) | undefined)(
    'agent/request',
    async (payload: { agent?: { session?: { id?: string } } }, next: () => Promise<Record<string, unknown>>) => {
      const config = await next()
      const job = executor.jobForSession(payload.agent?.session?.id)
      const cap = job?.limits?.maxOutputTokens
      if (cap === undefined || !Number.isFinite(cap) || cap <= 0) return config
      const current = typeof config.maxTokens === 'number' && Number.isFinite(config.maxTokens) ? config.maxTokens : undefined
      return { ...config, maxTokens: current === undefined ? Math.floor(cap) : Math.min(current, Math.floor(cap)) }
    },
    { prepend: true },
  )
  if (disposeMaxTokens !== undefined) ctx.effect(() => disposeMaxTokens, 'enpoi-jarvis maxOutputTokens cap')

  // Install the per-session MCP header provider BEFORE the preset registers:
  // the preset's hub MCP client connects immediately, and a header provider
  // installed afterwards made the first probes fail with 401 and burn the
  // retry budget (D1).
  // ── per-session MCP headers ──────────────────────────────────────────────
  const hubHeaders = (sessionId: string | undefined): Record<string, unknown> => {
    const job = executor.jobForSession(sessionId)
    const automationRun = toolGateway.automationRunForSession(sessionId)
    const credential = cfg().hub.credential.trim()
    return {
      ...(job === undefined ? {} : { 'X-Jarvis-Job-ID': job.jobId, 'X-Jarvis-Job-Fence': String(job.fence) }),
      ...(automationRun === undefined ? {} : { 'X-Jarvis-Automation-Run': automationRun }),
      ...(credential !== '' ? { authorization: { credential } }
        : process.env.DSH_JARVIS_HUB_BEARER === undefined ? {}
          : { authorization: `Bearer ${process.env.DSH_JARVIS_HUB_BEARER}` }),
    }
  }
  const mcpScopes = ctx.get('mcpScopes') as {
    registerHeaders?: (spec: {
      id: string; server: string
      match?: (session: { id: string; preset?: string | null; tags: readonly string[]; cwd?: string }) => boolean
      headers: (session: { id: string } | undefined) => Record<string, unknown>
    }) => () => void
  } | undefined
  let disposeHeaders: (() => void) | undefined
  const jarvisHeadersFor = async (sessionId: string | undefined, serverId: string): Promise<Record<string, string> | undefined> => {
    if (serverId !== 'jarvis-hub') return undefined
    const job = executor.jobForSession(sessionId)
    const automationRun = toolGateway.automationRunForSession(sessionId)
    const out: Record<string, string> = {}
    if (job !== undefined) {
      out['X-Jarvis-Job-ID'] = job.jobId
      out['X-Jarvis-Job-Fence'] = String(job.fence)
    }
    if (automationRun !== undefined) out['X-Jarvis-Automation-Run'] = automationRun
    const bearer = await resolveBearer(ctx, cfg)
    if (bearer !== undefined && bearer !== '') out.authorization = `Bearer ${bearer}`
    return Object.keys(out).length === 0 ? undefined : out
  }
  if (mcpScopes?.registerHeaders !== undefined) {
    disposeHeaders = mcpScopes.registerHeaders({
      id: 'jarvis-hub-job', server: 'jarvis-hub',
      match: session => session.preset === 'jarvis' || session.tags.includes('jarvis') || executor.tracks(session.id) || session.cwd === workdir,
      headers: session => hubHeaders(session?.id),
    })
  } else {
    const existing = ctx.get('mcpHeaderProvider') as
      { headersFor: (sessionId: string | undefined, serverId: string) => Promise<Record<string, string> | undefined> } | undefined
    if (existing === undefined) {
      const provide = ctx.provide.bind(ctx) as (name: string, value: unknown) => unknown
      provide('mcpHeaderProvider', { headersFor: jarvisHeadersFor })
    } else {
      // Another worker plugin (enpoi-worker-credentials) owns the root
      // provider for its own MCP server. Delegate jarvis-hub to this plugin
      // and forward every other server unchanged; restore on disposal.
      const original = existing.headersFor.bind(existing)
      const wrapper = async (sessionId: string | undefined, serverId: string) => {
        if (serverId === 'jarvis-hub') return await jarvisHeadersFor(sessionId, serverId)
        return await original(sessionId, serverId)
      }
      existing.headersFor = wrapper
      disposeHeaders = () => {
        if (existing.headersFor === wrapper) existing.headersFor = original
      }
    }
  }


  // ── self-admin change ledger + root-provided service ─────────────────────
  // Jarvis's model-facing admin tools run inside the preset scope; they reach
  // the operator admin through this root-provided service and record every
  // mutation against the job currently running in that session. The entries
  // travel in job.result `changes[]` and the settings/status artifact.
  const changesByJob = new Map<string, JobChange[]>()
  const suggestionsByJob = new Map<string, JobSuggestion[]>()
  const recentChanges: JobChange[] = []
  let adminRef: JarvisAdmin | undefined
  const pushChange = (sessionId: string | undefined, change: JobChange): void => {
    const job = executor.jobForSession(sessionId)
    if (job === undefined) return
    const list = changesByJob.get(job.jobId) ?? []
    list.push(change)
    changesByJob.set(job.jobId, list)
    recentChanges.unshift(change)
    if (recentChanges.length > 50) recentChanges.length = 50
  }
  const pushSuggestion = (sessionId: string | undefined, suggestion: JobSuggestion): void => {
    const job = executor.jobForSession(sessionId)
    if (job === undefined) return
    const list = suggestionsByJob.get(job.jobId) ?? []
    list.push(suggestion)
    suggestionsByJob.set(job.jobId, list)
  }
  const selfAdminService: JarvisSelfAdminService = {
    admin: () => adminRef,
    recordChange: pushChange,
    recordSuggestion: pushSuggestion,
    publishStatus: () => { try { publishStatusArtifactRef?.() } catch { /* before status init */ } },
  }
  let publishStatusArtifactRef: (() => void) | undefined
  const provideSelfAdmin = ctx.provide.bind(ctx) as (name: string, value: unknown) => unknown
  try { provideSelfAdmin('jarvisSelfAdmin', selfAdminService) } catch { /* another provider already owns the seam */ }
  setJarvisSelfAdminService(selfAdminService)

  // ── preset ───────────────────────────────────────────────────────────────
  // Registered before core.start(): a job queued at boot creates its session
  // with `agentPreset: 'jarvis'`, so the preset must resolve by then. The
  // registry may activate after this row (the B1 timing failure), so a missing
  // service is bridged by `ctx.inject` rather than silently skipped. A failed
  // registration is loud (journal + host status) and never silently absent.
  const pluginHealth: { preset: { ok: boolean; error?: string } } = { preset: { ok: true } }
  let resolvePresetReady: () => void = () => {}
  const presetReady = new Promise<void>(resolve => { resolvePresetReady = resolve })
  let disposePreset: (() => Promise<void>) | undefined
  const presetDefinitionFor = async (current: Config) => ({
    id: PRESET_ID,
    name: 'Jarvis',
    description: 'The operator’s personal assistant: hub tools, browser, errands and organization.',
    order: 90,
    plugins: await presetPlugins(current, ctx, workdir),
  })
  const registerPreset = async (presets: {
    register?: (definition: unknown) => Promise<() => Promise<void>>
    list?: () => Promise<readonly { id: string }[]>
  } | undefined): Promise<void> => {
    try {
      if (presets?.register === undefined) throw new Error('agentPresets registry is unavailable')
      disposePreset = await presets.register(await presetDefinitionFor(cfg()))
      pluginHealth.preset = { ok: true }
      state.setLastError(undefined)
      ctx.logger?.info(`[enpoi-jarvis] agent preset "${PRESET_ID}" registered`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // A duplicate of our own id means a previous generation already declared
      // it (a reload raced disposal); adopt it instead of failing the plugin.
      let adopted = false
      try { adopted = (await presets?.list?.())?.some(row => row.id === PRESET_ID) === true } catch { /* real error */ }
      if (adopted) {
        pluginHealth.preset = { ok: true }
        ctx.logger?.warn(`enpoi-jarvis: preset "${PRESET_ID}" was already registered; reusing it`)
      } else {
        pluginHealth.preset = { ok: false, error: message }
        state.setLastError(`preset registration failed: ${message}`)
        ctx.logger?.error(`enpoi-jarvis: preset registration failed: ${message}`)
      }
    } finally {
      resolvePresetReady()
    }
  }
  const existingPresets = ctx.get('agentPresets') as Parameters<typeof registerPreset>[0]
  if (existingPresets?.register !== undefined) {
    try {
      await withTimeout('preset registration', registerPreset(existingPresets), 4_000)
    } catch (error) {
      bootError('preset registration', error)
    }
  } else {
    const injectService = ctx.inject.bind(ctx) as (services: string[], callback: (child: Context) => void) => unknown
    injectService(['agentPresets'], child => {
      void registerPreset(child.get('agentPresets') as Parameters<typeof registerPreset>[0])
    })
    // Bound the wait so a profile without the registry still serves jobs; a
    // later registration still completes through the inject callback above.
    await Promise.race([presetReady, new Promise<void>(resolve => { const timer = setTimeout(resolve, 3000); timer.unref?.() })])
  }

  try {
    await withTimeout('core.start', core.start(), 4_000)
  } catch (error) {
    bootError('core.start', error)
  }
  restartGuard.stopLive()

  // ── asks through the W66 decider seam ────────────────────────────────────
  let disposeDecider: (() => void) | undefined
  if (useDecider && core !== undefined) {
    disposeDecider = approvalSeam?.registerDecider?.(makeJarvisDecider({
      executor,
      core,
      workdir,
      timeoutMs: cfg().asks.timeoutMs,
    }))
  }

  // ── roles ────────────────────────────────────────────────────────────────
  const ownedRoles = (): JarvisOwnedRole[] => normalizeJarvisRoles(cfg().roles)
  // Role registration mirrors owned roles into enpoi-orchestration settings,
  // which is a live profile write. Run it after readiness so the write never
  // reloads the profile while this plugin's apply is still settling.
  let disposeRoles: () => Promise<void> = async () => {}
  afterReady('role registration', async () => {
    const dispose = await registerJarvisRoles(ctx, ownedRoles(), cfg().subagents.roles ?? {})
    if (disposed) { await dispose(); return }
    disposeRoles = dispose
  })
  // The capabilities guard gates every mcp__* tool on its operator toggle.
  // Declare this plugin's owned servers once (never override an explicit
  // operator value); best-effort when the settings service is unavailable.
  const capabilityNames = (): string[] => ['jarvis-hub', ...(cfg().mcpServers ?? []).filter(server => server.enabled !== false && server.name.trim() !== '' && server.name !== 'browser').map(server => server.name.trim())]
  const syncCapabilities = async (names?: readonly string[]): Promise<void> => {
    const handle = ctx.get('settings') as CapabilitySettingsHandle | undefined
    await syncJarvisCapabilities(handle, names ?? capabilityNames(), capabilityOwnership)
  }
  afterReady('capability sync', async () => { await syncCapabilities() })

  // ── protocol endpoint ────────────────────────────────────────────────────
  const endpoint = new ProtocolEndpoint({
    port: cfg().listen.port,
    core,
    bearer: () => resolveBearer(ctx, cfg),
    log: message => { ctx.logger?.info(message) },
    goalMaxChars: () => cfg().limits?.goalMaxChars ?? 32_768,
    embed: {
      embed: input => embedMonitor.embed(input),
      status: warm => embedMonitor.status(warm),
    },
  })
  let actualPort: number | undefined
  try {
    actualPort = await withTimeout('endpoint.listen', endpoint.listen(), 3_000)
  } catch (error) {
    ctx.logger?.error(`enpoi-jarvis: protocol endpoint failed to bind port ${String(cfg().listen.port)}: ${error instanceof Error ? error.message : String(error)}`)
  }

  // ── scoped context v2 + host status (W66 seams) ──────────────────────────
  const contextScopes = ctx.get('contextScopes') as {
    register?: (scope: { id: string; engine: 'v2'; priority?: number; match: (session: { id: string; preset?: string | null; tags: readonly string[]; cwd?: string }) => boolean }) => () => void
  } | undefined
  const disposeContext = contextScopes?.register?.({
    id: 'jarvis', engine: 'v2',
    match: session => session.preset === 'jarvis' || session.tags.includes('jarvis') || session.cwd === workdir,
  })
  const hostStatus = ctx.get('hostStatus') as {
    register?: (provider: { id: string; label: string; source: string; status: () => unknown }) => () => void
  } | undefined
  const statusArtifact = () => {
    const manifest = readToolManifest(toolsDir)
    let memoryStats: { path: string; sizeBytes: number; facts: number } = { path: memory.filePath, sizeBytes: 0, facts: 0 }
    try { memoryStats = memory.stats() } catch { /* closed */ }
    const skills = localSkillSummaries(skillsDir)
    const jarvisTools = manifest.tools.map(tool => ({ name: tool.name ?? `jarvis_user_${tool.id}`, description: tool.description, command: tool.command }))
    return {
      mcp: buildMcpStatus(),
      notes: notesAvailability(),
      skills,
      tools: jarvisTools,
      toolManifestErrors: manifest.errors,
      skillsDir, toolsDir,
      changes: recentChanges.slice(0, 20),
      memory: { ...memoryStats, codingStore: process.env.DSH_MEMORY_DB ?? join(dshHomePath(), 'memory.db'), searchOtherStores: cfg().memory.searchOtherStores },
    }
  }
  const settingsService = ctx.get('settings') as { publishArtifact?: (key: string, value: unknown) => number } | undefined
  const publishStatusArtifact = (): void => {
    try { settingsService?.publishArtifact?.('jarvis.status', statusArtifact()) } catch { /* best effort */ }
  }
  publishStatusArtifactRef = publishStatusArtifact
  publishStatusArtifact()
  const statusTimer = setInterval(publishStatusArtifact, 5000)
  statusTimer.unref?.()
  void embedMonitor.check()
  const embedTimer = setInterval(() => { void embedMonitor.check() }, 5000)
  embedTimer.unref?.()
  const onToolsChange = ctx.on.bind(ctx) as (event: string, listener: (...args: unknown[]) => unknown) => (() => void) | undefined
  const disposeToolsChange = onToolsChange('tools/change', () => publishStatusArtifact())
  const disposeStatus = hostStatus?.register?.({
    id: 'jarvis', label: 'Jarvis worker', source: 'plugin:jarvis',
    status: () => ({ enabled: true, port: actualPort ?? null, presetRegistration: pluginHealth.preset, ...core?.status(), settingsStatus: statusArtifact() }),
  })

  // ── operator admin Remote (`enpoiJarvis.*`) ──────────────────────────────
  // Every action the Web/TUI settings surface offers is a backend method here
  // so agents and the CLI can perform the same edits.
  const admin = new JarvisAdmin({
    ctx,
    namespace: settingsNamespace,
    settings: () => ctx.get('settings') as JarvisSettingsHandle | undefined,
    config: cfg,
    workdir,
    skillsDir,
    toolsDir,
    ownershipFile: capabilityOwnership,
    memory,
    core: () => core,
    statusArtifact,
    pluginHealth,
    port: () => actualPort,
    hubConfigured: async () => {
      const token = await resolveBearer(ctx, cfg)
      return token !== undefined && token !== ''
    },
    publishStatus: publishStatusArtifact,
    syncCapabilities: async (names) => { await syncCapabilities(names) },
    refreshRoles: async () => {
      const previous = disposeRoles
      await previous()
      disposeRoles = await registerJarvisRoles(ctx, ownedRoles(), cfg().subagents.roles ?? {})
    },
    recentChanges: () => recentChanges.slice(0, 20),
  })
  adminRef = admin
  ctx.effect(() => {
    let disposed = false
    void import('./remote.ts').then(({ mountJarvisRemote }) => {
      if (disposed) return
      try {
        mountJarvisRemote(ctx, admin)
      } catch (error) {
        ctx.logger?.warn(`enpoi-jarvis: remote mount failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }).catch((error: unknown) => {
      ctx.logger?.warn(`enpoi-jarvis: remote import failed: ${error instanceof Error ? error.message : String(error)}`)
    })
    return () => { disposed = true }
  }, 'enpoi-jarvis remote namespace')

  // ── live settings (§5.4): volatile fields arrive here without restart ───
  // Dynamic fields (limits, asks, debug, routes, allowedRoutes, guard,
  // effects, hub.credential, resume) are read on every use from `cfg()`.
  // Structural preset/role text is re-registered in place; endpoint/workspace
  // changes reload just this plugin's Cordis fiber (never the harness).
  const onVolatileUpdate = ctx.on.bind(ctx) as (event: string, listener: (paths?: readonly (readonly string[])[]) => void) => (() => void) | undefined
  onVolatileUpdate('loader/volatile-update', (paths) => {
    const changed = new Set((paths ?? []).map(path => String(path[0])))
    const touched = (...keys: string[]): boolean => (paths ?? []).length === 0 || keys.some(key => changed.has(key))
    if (touched('enabled', 'workdir', 'listen', 'visibility', 'memory')) {
      // Structural teardown/rebuild is the plugin fiber's own reload.
      queueMicrotask(() => { void ctx.fiber.restart() })
      return
    }
    if (touched('jobs')) core?.reschedule()
    if (!touched('prompt', 'roles', 'hub', 'browser', 'fullAccess', 'mcpServers', 'skills', 'tools')) return
    void (async () => {
      try {
        if (touched('prompt', 'hub', 'browser', 'mcpServers', 'skills', 'tools')) {
          const previous = disposePreset
          disposePreset = undefined
          await previous?.()
          const svc = ctx.get('agentPresets') as Parameters<typeof registerPreset>[0]
          await registerPreset(svc)
          await syncCapabilities()
        }
        if (touched('roles')) {
          const previous = disposeRoles
          await previous()
          disposeRoles = await registerJarvisRoles(ctx, ownedRoles(), cfg().subagents.roles ?? {})
        }
        executor.resetOrchestratorIfIdle()
      } catch (error) {
        ctx.logger?.warn(`enpoi-jarvis: live preset/roles reload failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    })()
  })

  // Global skill catalog changes can add/remove coding skills; re-register
  // the preset only when the Jarvis exclusion list actually changes.
  let lastSkillSignature = ''
  const refreshSkillFilter = async (): Promise<void> => {
    try {
      const excluded = await computeExcludedSkills(ctx, cfg(), skillsDir)
      const signature = excluded.join('\n')
      if (signature === lastSkillSignature) return
      lastSkillSignature = signature
      const previous = disposePreset
      disposePreset = undefined
      await previous?.()
      const svc = ctx.get('agentPresets') as Parameters<typeof registerPreset>[0]
      await registerPreset(svc)
    } catch (error) {
      ctx.logger?.warn(`enpoi-jarvis: skill filter reload failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  afterReady('skill filter', async () => {
    lastSkillSignature = (await computeExcludedSkills(ctx, cfg(), skillsDir)).join('\n')
  })
  let skillRefreshTimer: ReturnType<typeof setTimeout> | undefined
  const disposeSkillsChange = onToolsChange('skills/change', () => {
    if (skillRefreshTimer !== undefined) return
    skillRefreshTimer = setTimeout(() => { skillRefreshTimer = undefined; void refreshSkillFilter() }, 250)
    skillRefreshTimer.unref?.()
  })

  // ── disposal: remove registrations, keep the memory store by default ─────
  ctx.effect(() => () => {
    disposed = true
    void (async () => {
      setJarvisSelfAdminService(undefined)
      setJarvisCapabilityService(undefined)
      clearInterval(embedTimer)
      embedMonitor.dispose()
      await endpoint.close()
      await core?.shutdown()
      await toolGateway.dispose()
      await executor.dispose()
      disposeDecider?.()
      await disposeRoles()
      await disposePreset?.()
      disposeHeaders?.()
      disposeContext?.()
      disposeStatus?.()
      disposeMcpStatus?.()
      disposeToolsChange?.()
      disposeSkillsChange?.()
      clearInterval(statusTimer)
      if (skillRefreshTimer !== undefined) clearTimeout(skillRefreshTimer)
      if (disposeWorkspace !== undefined) {
        try { await disposeWorkspace() } catch { /* operator edits win */ }
      } else if (workspaceId !== undefined && registry?.delete !== undefined) {
        try { await registry.delete(workspaceId as never) } catch { /* already gone */ }
      }
      memory.close()
      if (!cfg().memory.keepOnRemove) {
        try {
          const memoryFile = resolveJarvisMemoryPath(cfg().memory.path)
          for (const file of [memoryFile, `${memoryFile}-wal`, `${memoryFile}-shm`]) rmSync(file, { force: true })
        } catch { /* best effort */ }
      }
    })()
  }, 'enpoi-jarvis.dispose')

  ctx.logger?.info(`[enpoi-jarvis] enabled on ${workdir}${actualPort === undefined ? '' : `; protocol on 127.0.0.1:${String(actualPort)}`}`)
}

/** Effective hard limits: the request wins, otherwise the default, clamped by max. */
function effectiveLimits(job: { limits?: { tokens?: number; wallMs?: number; toolCalls?: number } }, settings: ReturnType<typeof settingsShape>): { tokens: number; wallMs: number; toolCalls: number } {
  const pick = (requested: number | undefined, fallback: number, ceiling: number): number => {
    const base = requested !== undefined && requested > 0 ? requested : fallback
    if (ceiling > 0 && base > 0) return Math.min(base, ceiling)
    return ceiling > 0 && base === 0 ? ceiling : base
  }
  return {
    tokens: pick(job.limits?.tokens, settings.defaultTokens, settings.maxTokens),
    wallMs: pick(job.limits?.wallMs, settings.defaultWallMs, settings.maxWallMs),
    toolCalls: pick(job.limits?.toolCalls, settings.defaultToolCalls, settings.maxToolCalls),
  }
}

/** The settings shape shared by the core and the executor (type helper). */
function settingsShape(): {
  defaultTokens: number; defaultWallMs: number; defaultToolCalls: number
  maxTokens: number; maxWallMs: number; maxToolCalls: number
  askTimeoutMs: number; debug: boolean; orchestratorRoute: string | null; subagentsRoute: string
} {
  return {
    defaultTokens: 0, defaultWallMs: 0, defaultToolCalls: 0, maxTokens: 0, maxWallMs: 0, maxToolCalls: 0,
    askTimeoutMs: 0, debug: false, orchestratorRoute: null, subagentsRoute: 'inherit',
  }
}

/** Resolve the hub bearer from the configured credential reference, then env. */
async function resolveBearer(ctx: Context, config: () => Config): Promise<string | undefined> {
  const ref = config().hub.credential.trim()
  if (ref !== '') {
    const credentials = ctx.get('credentials') as { resolve?: (ref: string) => Promise<{ value: string } | undefined> } | undefined
    try {
      const resolved = await credentials?.resolve?.(ref)
      if (resolved?.value !== undefined && resolved.value !== '') return resolved.value
    } catch {
      // Fall through to the environment reference.
    }
  }
  const env = process.env.DSH_JARVIS_HUB_BEARER
  return env === undefined || env === '' ? undefined : env
}

/** Whether the plugin has already created its state directory (diagnostic). */
export function isInstalled(home = dshHome()): boolean {
  return existsSync(join(home, 'jarvis'))
}

/** The orchestration namespace this plugin reads for global role registration. */
export const ORCHESTRATION_NAMESPACE = ORCHESTRATION_NS
