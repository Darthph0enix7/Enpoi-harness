/**
 * Model-facing Jarvis administration tools (`jarvis-admin` group, Jarvis seat
 * only). They wrap the same JarvisAdmin methods as the operator Remote, with
 * three guards the model cannot bypass:
 *
 * - settings paths are restricted to the Jarvis settings allowlist and never
 *   expose the hub credential path;
 * - every mutation is recorded against the current job so `job.result` carries
 *   the `changes[]` the operator hears about afterwards;
 * - deletion operations refuse unless the hub marked the call with
 *   `operatorRequested: true`, which it sets only from explicit operator intent.
 *
 * Read tools and non-deletion mutations never require approval (operator
 * decision 2026-12-18): Jarvis may create/change anything in its own scope.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { JarvisAdmin } from './admin.ts'
import type { JarvisOwnedRole } from './roles.ts'
import type { JobChange, JobSuggestion } from './protocol/types.ts'
import { normalizeContextRefs, type SourcedContextRef } from './context-extract.ts'
import { deliveryContextForSession } from './notes-injection.ts'
import { redactSecrets } from './trace.ts'

/** The self-admin service the root plugin provides to its preset scope. */
export interface JarvisSelfAdminService {
  /** The plugin's admin instance (undefined while the plugin is still starting). */
  admin(): JarvisAdmin | undefined
  /** Record one created/changed/deleted thing for the current job. */
  recordChange(sessionId: string | undefined, change: JobChange): void
  /** Record one proposed learning suggestion with its evidence. */
  recordSuggestion(sessionId: string | undefined, suggestion: JobSuggestion): void
  /** Refresh the settings status artifact (recent changes). */
  publishStatus?(): void
}

/**
 * Process-wide access point for the active self-admin service. The preset
 * scope mounts the same package in a separate Cordis realm, so a root-provided
 * Cordis service is not guaranteed to resolve there; this singleton keeps the
 * model-facing admin tools wired to the owning plugin instance. It is cleared
 * on plugin disposal.
 */
const SELF_ADMIN_KEY = Symbol.for('dsh.enpoi-jarvis.selfAdminService')

/** Publish (or clear) the active self-admin service for preset-scope tools. */
export function setJarvisSelfAdminService(service: JarvisSelfAdminService | undefined): void {
  const store = globalThis as unknown as Record<symbol, JarvisSelfAdminService | undefined>
  if (service === undefined) delete store[SELF_ADMIN_KEY]
  else store[SELF_ADMIN_KEY] = service
}

/** Read the active self-admin service published by the owning plugin. */
export function getJarvisSelfAdminService(): JarvisSelfAdminService | undefined {
  return (globalThis as unknown as Record<symbol, JarvisSelfAdminService | undefined>)[SELF_ADMIN_KEY]
}

/** Top-level Jarvis settings keys the model-side settings tools may read/write. */
export const JARVIS_SETTINGS_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'enabled', 'workdir', 'hub', 'listen', 'browser', 'orchestrator', 'subagents',
  'hubRouteOverride', 'allowedRoutes', 'prompt', 'visibility', 'debug', 'memory',
  'jobs', 'limits', 'asks', 'fullAccess', 'roles', 'effects', 'guard', 'resume',
  'mcpServers', 'skills', 'tools', 'notes', 'trace', 'usage',
])

const UNSAFE_SEGMENTS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype', '.', '..'])

/**
 * Validate one settings path for the model-facing tools.
 * @param raw - model-supplied path array.
 * @throws Error with a model-facing reason when the path is not allowed.
 */
export function assertJarvisSettingsPath(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('settings path must be a non-empty array of strings')
  const path: string[] = []
  for (const part of raw) {
    if (typeof part !== 'string' || part.trim() === '') throw new Error('settings path segments must be non-empty strings')
    const segment = part.trim()
    if (UNSAFE_SEGMENTS.has(segment) || segment.includes('\0')) throw new Error(`settings path segment "${segment}" is not allowed`)
    path.push(segment)
  }
  if (!JARVIS_SETTINGS_ALLOWED_KEYS.has(path[0]!)) {
    throw new Error(`settings path "${path.join('.')}" is outside the Jarvis settings allowlist`)
  }
  if (path[0] === 'hub' && path[1] === 'credential') {
    throw new Error('the hub credential path is not readable or writable from Jarvis tools')
  }
  return path
}

/** Return a copy of a settings value without the hub credential reference. */
export function redactJarvisSettings(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  const clone = structuredClone(value) as Record<string, unknown>
  if (clone.hub !== null && typeof clone.hub === 'object' && !Array.isArray(clone.hub)) {
    const hub = { ...(clone.hub as Record<string, unknown>) }
    delete hub.credential
    clone.hub = hub
  }
  return clone
}

/** Read one nested value from a settings object. */
function valueAtPath(value: Record<string, unknown>, path: readonly string[]): unknown {
  let current: unknown = value
  for (const segment of path) {
    if (current === null || typeof current !== 'object' || Array.isArray(current)) return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

/**
 * Refuse a delete operation unless the hub marked it as an explicit operator
 * request. Returns the model-facing refusal message, or undefined when allowed.
 */
export function deletionRefusal(action: string, operatorRequested: unknown): string | undefined {
  if (operatorRequested === true) return undefined
  return `Deleting ${action} needs the operator's explicit request. Ask the operator to confirm the deletion; only when the job brief explicitly requests it may the call pass operatorRequested: true.`
}

function sessionOf(exec: unknown): string | undefined {
  const agent = (exec as { agent?: { session?: { id?: string } } } | undefined)?.agent
  return typeof agent?.session?.id === 'string' ? agent.session.id : undefined
}

function output(render: (raw: Record<string, unknown>) => string) {
  return {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        reason: { type: 'string' },
      },
      required: ['ok'],
    },
    render: (_args: unknown, raw: unknown) => [{ type: 'text', text: render(raw as Record<string, unknown>) }],
  }
}

const defaultRender = (raw: Record<string, unknown>): string => {
  if (raw.ok === false) return String(raw.reason ?? 'Refused.')
  if (typeof raw.message === 'string' && raw.message !== '') return raw.message
  return JSON.stringify(raw)
}

function nowIso(): string {
  return new Date().toISOString()
}

async function requireAdmin(ctx: Context): Promise<{ service: JarvisSelfAdminService; admin: JarvisAdmin }> {
  const service = (ctx.get('jarvisSelfAdmin') as JarvisSelfAdminService | undefined) ?? getJarvisSelfAdminService()
  const admin = service?.admin?.()
  if (service === undefined || admin === undefined) throw new Error('the Jarvis admin service is unavailable')
  return { service, admin }
}

function recordMutation(
  service: JarvisSelfAdminService,
  sessionId: string | undefined,
  kind: string,
  action: JobChange['action'],
  target: string,
  summary: string,
): void {
  service.recordChange(sessionId, { kind, action, target, summary, at: nowIso() })
  service.publishStatus?.()
}

/** Preferred observed-context kinds for deriving a trigger when the model omitted one. */
const TRIGGER_KIND_ORDER = ['url', 'domain', 'path', 'app', 'mcp_server', 'automation', 'workflow', 'device', 'project', 'workspace'] as const

/**
 * Merge model-supplied and session-observed context refs (bounded, redacted,
 * deduplicated). The original trigger string/kind supplied by the caller is
 * never overwritten; this only adds typed provenance-bearing context.
 */
export function suggestionObservedContext(
  sessionId: string | undefined,
  supplied: unknown,
): SourcedContextRef[] {
  const out: SourcedContextRef[] = []
  const seen = new Set<string>()
  const add = (entry: SourcedContextRef): void => {
    if (out.length >= 24) return
    const kind = entry.kind.trim().slice(0, 64)
    const value = redactSecrets(entry.value).trim().slice(0, 1000)
    if (kind === '' || value === '') return
    const key = `${kind}\u0000${value}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ kind, value, source: entry.source })
  }
  for (const entry of normalizeContextRefs(supplied, 'session', 24)) add(entry)
  if (sessionId !== undefined) {
    for (const entry of deliveryContextForSession(sessionId, 16)) add(entry)
  }
  return out
}

/** Pick one stable trigger value from observed context refs, if any. */
export function triggerFromContext(context: readonly SourcedContextRef[]): string | undefined {
  for (const kind of TRIGGER_KIND_ORDER) {
    const hit = context.find(entry => entry.kind === kind)
    if (hit !== undefined) return hit.value.slice(0, 500)
  }
  const first = context[0]
  return first === undefined ? undefined : first.value.slice(0, 500)
}

/** Register the model-facing Jarvis admin tools in the Jarvis preset scope. */
export function registerJarvisAdminTools(ctx: Context): void {
  const register = (definition: Record<string, unknown>): void => {
    ctx.tools.register(definition as never)
  }

  // ── settings ────────────────────────────────────────────────────────────
  register({
    name: 'jarvis_settings_get',
    description: 'Read the Jarvis-owned settings namespace (never the hub credential). Optional path selects one value under an allowlisted key.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        path: { type: 'array', items: { type: 'string' }, description: 'Optional settings path, e.g. ["subagents","route"]' },
      },
    },
    output: output(defaultRender),
    isConcurrencySafe: () => true,
    async execute(args: Record<string, unknown>) {
      const { admin } = await requireAdmin(ctx)
      const path = args.path === undefined ? undefined : assertJarvisSettingsPath(args.path)
      const described = admin.describe()
      if (!described.ok) return { ok: false, reason: described.reason }
      const value = redactJarvisSettings(described.view.value) as Record<string, unknown>
      if (path === undefined) return { ok: true, revision: described.view.revision, value }
      const resolved = valueAtPath(value, path)
      // Tool outputs are lossless JSON: an unset path omits `value` instead of
      // emitting `undefined` (which the runtime output gate rejects).
      return { ok: true, revision: described.view.revision, path, ...resolved === undefined ? {} : { value: resolved } }
    },
  })

  register({
    name: 'jarvis_settings_set',
    description: 'Set one Jarvis-owned setting path (path allowlist enforced; hub credential and other namespaces are refused). Records the change for job.result. Does not require approval.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        path: { type: 'array', items: { type: 'string' }, description: 'Settings path under the Jarvis namespace, e.g. ["jobs","maxConcurrent"]' },
        value: { description: 'New JSON value for the path' },
        expectedRevision: { type: 'number', description: 'Optional settings revision fence' },
      },
      required: ['path', 'value'],
    },
    output: output(defaultRaw => rawResult(defaultRaw)),
    isConcurrencySafe: () => false,
    async execute(args: Record<string, unknown>, exec?: unknown) {
      const { service, admin } = await requireAdmin(ctx)
      const path = assertJarvisSettingsPath(args.path)
      const result = await admin.mutate([{ op: 'set', path, value: args.value }], typeof args.expectedRevision === 'number' ? args.expectedRevision : undefined)
      if (!result.ok) return { ok: false, reason: result.reason, conflict: result.conflict }
      recordMutation(service, sessionOf(exec), 'settings', 'update', path.join('.'), `Updated Jarvis setting ${path.join('.')}.`)
      return { ok: true, revision: result.view.revision }
    },
  })

  // ── MCP servers ─────────────────────────────────────────────────────────
  register({
    name: 'jarvis_mcp_list',
    description: 'List Jarvis-owned MCP servers with stored config and live mount status.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: output(defaultRender),
    isConcurrencySafe: () => true,
    async execute() {
      const { admin } = await requireAdmin(ctx)
      return admin.mcpServersList()
    },
  })

  register({
    name: 'jarvis_mcp_save',
    description: 'Create or update one Jarvis-owned MCP server. Headers use credential references, never literals. The preset re-registers without a restart.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        server: {
          type: 'object', additionalProperties: false,
          properties: {
            name: { type: 'string', description: 'Server name' },
            url: { type: 'string', description: 'Streamable HTTP URL (or empty for stdio)' },
            command: { type: 'string', description: 'Stdio command (or empty for HTTP)' },
            args: { type: 'array', items: { type: 'string' } },
            headers: { type: 'object', description: 'Header name -> credential reference' },
            enabled: { type: 'boolean' },
          },
          required: ['name'],
        },
        originalName: { type: 'string', description: 'Rename an existing server when set' },
      },
      required: ['server'],
    },
    output: output(defaultRender),
    isConcurrencySafe: () => false,
    async execute(args: Record<string, unknown>, exec?: unknown) {
      const { service, admin } = await requireAdmin(ctx)
      const server = (args.server ?? {}) as Record<string, unknown>
      const request = {
        server: {
          name: typeof server.name === 'string' ? server.name : '',
          url: typeof server.url === 'string' ? server.url : '',
          command: typeof server.command === 'string' ? server.command : '',
          args: Array.isArray(server.args) ? server.args.map(String) : [],
          headers: server.headers !== null && typeof server.headers === 'object' && !Array.isArray(server.headers)
            ? Object.fromEntries(Object.entries(server.headers as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
            : {},
          enabled: server.enabled !== false,
        },
        ...typeof args.originalName === 'string' && args.originalName.trim() !== '' ? { originalName: args.originalName.trim() } : {},
      }
      const result = await admin.mcpServersSave(request)
      if (!result.ok) return { ok: false, reason: result.reason, conflict: result.conflict }
      recordMutation(service, sessionOf(exec), 'mcp', request.originalName === undefined ? 'create' : 'update', request.server.name,
        `${request.originalName === undefined ? 'Added' : 'Updated'} Jarvis MCP server ${request.server.name}.`)
      return { ok: true, revision: result.revision, servers: result.servers }
    },
  })

  register({
    name: 'jarvis_mcp_enable',
    description: 'Enable or disable one Jarvis-owned MCP server.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: { name: { type: 'string' }, enabled: { type: 'boolean' } },
      required: ['name', 'enabled'],
    },
    output: output(defaultRender),
    isConcurrencySafe: () => false,
    async execute(args: Record<string, unknown>, exec?: unknown) {
      const { service, admin } = await requireAdmin(ctx)
      const name = String(args.name ?? '').trim()
      const enabled = args.enabled === true
      const result = await admin.mcpServersSetEnabled({ name, enabled })
      if (!result.ok) return { ok: false, reason: result.reason, conflict: result.conflict }
      recordMutation(service, sessionOf(exec), 'mcp', enabled ? 'enable' : 'disable', name,
        `${enabled ? 'Enabled' : 'Disabled'} Jarvis MCP server ${name}.`)
      return { ok: true, revision: result.revision, servers: result.servers }
    },
  })

  register({
    name: 'jarvis_mcp_remove',
    description: 'Remove one Jarvis-owned MCP server. Only allowed when the job brief explicitly requests the deletion and the call passes operatorRequested: true.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        name: { type: 'string' },
        operatorRequested: { type: 'boolean', description: 'True only when the operator explicitly requested this deletion' },
      },
      required: ['name'],
    },
    output: output(defaultRender),
    isConcurrencySafe: () => false,
    async execute(args: Record<string, unknown>, exec?: unknown) {
      const refusal = deletionRefusal('an MCP server', args.operatorRequested)
      if (refusal !== undefined) throw new Error(refusal)
      const { service, admin } = await requireAdmin(ctx)
      const name = String(args.name ?? '').trim()
      const result = await admin.mcpServersRemove({ name })
      if (!result.ok) return { ok: false, reason: result.reason, conflict: result.conflict }
      recordMutation(service, sessionOf(exec), 'mcp', 'delete', name, `Removed Jarvis MCP server ${name}.`)
      return { ok: true, revision: result.revision, servers: result.servers }
    },
  })

  // ── skills ──────────────────────────────────────────────────────────────
  register({
    name: 'jarvis_skill_list',
    description: 'List Jarvis-owned skills in the Jarvis skills directory.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: output(defaultRender),
    isConcurrencySafe: () => true,
    async execute() {
      const { admin } = await requireAdmin(ctx)
      return admin.skillsList()
    },
  })

  register({
    name: 'jarvis_skill_read',
    description: 'Read one Jarvis-owned skill markdown body and path.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: { name: { type: 'string' } },
      required: ['name'],
    },
    output: output(defaultRender),
    isConcurrencySafe: () => true,
    async execute(args: Record<string, unknown>) {
      const { admin } = await requireAdmin(ctx)
      return admin.skillsRead(String(args.name ?? ''))
    },
  })

  register({
    name: 'jarvis_skill_write',
    description: 'Write (or replace) a Jarvis skill directory under the Jarvis skills root as <name>/SKILL.md. Available in the next job/step without a restart. Records the change for job.result.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        name: { type: 'string', description: 'Kebab-case skill name ([a-z0-9-]+)' },
        description: { type: 'string', description: 'Short routing description' },
        content: { type: 'string', description: 'Markdown instruction body' },
      },
      required: ['name', 'description', 'content'],
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean' }, path: { type: 'string' }, name: { type: 'string' }, reason: { type: 'string' } },
        required: ['ok'],
      },
      render: (_a: unknown, raw: unknown) => {
        const v = raw as { ok?: boolean; path?: string; name?: string; reason?: string }
        return [{ type: 'text', text: v.ok === false ? String(v.reason ?? 'Skill not written.') : `Skill ${String(v.name)} written: ${String(v.path)}` }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args: Record<string, unknown>, exec?: unknown) {
      const { service, admin } = await requireAdmin(ctx)
      const name = String(args.name ?? '').trim()
      const description = String(args.description ?? '').trim()
      const content = String(args.content ?? '')
      const result = admin.skillsCreate({ name, description, content, replace: true })
      if (!result.ok) return { ok: false, reason: result.reason }
      recordMutation(service, sessionOf(exec), 'skill', 'create', name, `Wrote Jarvis skill ${name}.`)
      return { ok: true, name: result.skill.name, path: result.skill.path }
    },
  })

  register({
    name: 'jarvis_skill_delete',
    description: 'Delete one Jarvis-owned skill. Only allowed when the job brief explicitly requests the deletion and the call passes operatorRequested: true.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        name: { type: 'string' },
        operatorRequested: { type: 'boolean', description: 'True only when the operator explicitly requested this deletion' },
      },
      required: ['name'],
    },
    output: output(defaultRender),
    isConcurrencySafe: () => false,
    async execute(args: Record<string, unknown>, exec?: unknown) {
      const refusal = deletionRefusal('a skill', args.operatorRequested)
      if (refusal !== undefined) throw new Error(refusal)
      const { service, admin } = await requireAdmin(ctx)
      const name = String(args.name ?? '').trim()
      const result = admin.skillsDelete(name)
      if (!result.ok) return { ok: false, reason: result.reason }
      recordMutation(service, sessionOf(exec), 'skill', 'delete', name, `Deleted Jarvis skill ${name}.`)
      return { ok: true, name: result.name }
    },
  })

  // ── script tools ────────────────────────────────────────────────────────
  register({
    name: 'jarvis_tool_list',
    description: 'List Jarvis-owned assistant-authored script tools from the tools manifest.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: output(defaultRender),
    isConcurrencySafe: () => true,
    async execute() {
      const { admin } = await requireAdmin(ctx)
      return admin.toolsList()
    },
  })

  register({
    name: 'jarvis_tool_read',
    description: 'Read one Jarvis-owned script tool manifest row and its directory files.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
    output: output(defaultRender),
    isConcurrencySafe: () => true,
    async execute(args: Record<string, unknown>) {
      const { admin } = await requireAdmin(ctx)
      return admin.toolsRead(String(args.id ?? ''))
    },
  })

  register({
    name: 'jarvis_tool_create',
    description: 'Create one Jarvis-owned script tool in the Jarvis tools manifest (optional script file). The script is called by absolute path; each given parameter fills its {name} placeholder in args, or is appended as --name "value" (-name "value" for PowerShell scripts). Test the script with that calling form, then call the new tool once. Hot-reloads without a restart; records the change for job.result.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Tool id ([a-z0-9_]+)' },
        name: { type: 'string' },
        description: { type: 'string' },
        command: { type: 'string' },
        args: { type: 'array', items: { type: 'string' } },
        params: { type: 'object' },
        timeoutMs: { type: 'number' },
        readOnly: { type: 'boolean', description: 'Declare the script read-only for job effects classification' },
        scriptName: { type: 'string' },
        script: { type: 'string' },
      },
      required: ['id', 'description'],
    },
    output: output(defaultRender),
    isConcurrencySafe: () => false,
    async execute(args: Record<string, unknown>, exec?: unknown) {
      const { service, admin } = await requireAdmin(ctx)
      const request = {
        id: String(args.id ?? ''),
        description: String(args.description ?? ''),
        ...typeof args.name === 'string' && args.name !== '' ? { name: args.name } : {},
        ...typeof args.command === 'string' && args.command !== '' ? { command: args.command } : {},
        ...Array.isArray(args.args) ? { args: args.args.map(String) } : {},
        ...args.params !== null && typeof args.params === 'object' && !Array.isArray(args.params)
          ? { params: args.params as Record<string, { type?: string; description?: string; required?: boolean }> }
          : {},
        ...typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {},
        ...args.readOnly === true ? { readOnly: true } : {},
        ...typeof args.scriptName === 'string' && args.scriptName !== '' ? { scriptName: args.scriptName } : {},
        ...typeof args.script === 'string' ? { script: args.script } : {},
      }
      const result = admin.toolsCreate(request)
      if (!result.ok) return { ok: false, reason: result.reason }
      recordMutation(service, sessionOf(exec), 'tool', 'create', result.tool.id, `Created Jarvis script tool ${result.tool.name}.`)
      return { ok: true, tool: result.tool }
    },
  })

  register({
    name: 'jarvis_tool_remove',
    description: 'Remove one Jarvis-owned script tool from the manifest. Only allowed when the job brief explicitly requests the deletion and the call passes operatorRequested: true.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        id: { type: 'string' },
        operatorRequested: { type: 'boolean', description: 'True only when the operator explicitly requested this deletion' },
      },
      required: ['id'],
    },
    output: output(defaultRender),
    isConcurrencySafe: () => false,
    async execute(args: Record<string, unknown>, exec?: unknown) {
      const refusal = deletionRefusal('a script tool', args.operatorRequested)
      if (refusal !== undefined) throw new Error(refusal)
      const { service, admin } = await requireAdmin(ctx)
      const id = String(args.id ?? '').trim()
      const result = admin.toolsRemove(id)
      if (!result.ok) return { ok: false, reason: result.reason }
      recordMutation(service, sessionOf(exec), 'tool', 'delete', id, `Removed Jarvis script tool ${id}.`)
      return { ok: true, id: result.id }
    },
  })

  // ── owned roles ─────────────────────────────────────────────────────────
  register({
    name: 'jarvis_role_list',
    description: 'List Jarvis-owned subagent roles (id, label, persona, route, tools, mcp, skills, groups).',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: output(defaultRender),
    isConcurrencySafe: () => true,
    async execute() {
      const { admin } = await requireAdmin(ctx)
      return admin.rolesList()
    },
  })

  register({
    name: 'jarvis_role_save',
    description: 'Create or update one Jarvis-owned subagent role. Route must be inherit or a provider/model allowed by allowedRoutes/model catalog; mcp entries must be Jarvis-owned server ids. Hot re-registers roles; records the change for job.result.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        role: {
          type: 'object', additionalProperties: false,
          properties: {
            id: { type: 'string' },
            label: { type: 'string' },
            persona: { type: 'string' },
            route: { type: 'string' },
            tools: { type: 'array', items: { type: 'string' } },
            mcp: { type: 'array', items: { type: 'string' } },
            skills: { type: 'array', items: { type: 'string' } },
            groups: { type: 'array', items: { type: 'string' } },
            spawnable: { type: 'boolean' },
          },
          required: ['id'],
        },
        originalId: { type: 'string' },
      },
      required: ['role'],
    },
    output: output(defaultRender),
    isConcurrencySafe: () => false,
    async execute(args: Record<string, unknown>, exec?: unknown) {
      const { service, admin } = await requireAdmin(ctx)
      const role = (args.role ?? {}) as Record<string, unknown>
      const request = {
        role: {
          id: String(role.id ?? ''),
          ...typeof role.label === 'string' ? { label: role.label } : {},
          ...typeof role.persona === 'string' ? { persona: role.persona } : {},
          ...typeof role.route === 'string' ? { route: role.route } : {},
          ...Array.isArray(role.tools) ? { tools: role.tools.map(String) } : {},
          ...Array.isArray(role.mcp) ? { mcp: role.mcp.map(String) } : {},
          ...Array.isArray(role.skills) ? { skills: role.skills.map(String) } : {},
          ...Array.isArray(role.groups) ? { groups: role.groups.map(String) } : {},
          ...typeof role.spawnable === 'boolean' ? { spawnable: role.spawnable } : {},
        },
        ...typeof args.originalId === 'string' && args.originalId.trim() !== '' ? { originalId: args.originalId.trim() } : {},
      }
      const result = await admin.roleSave(request)
      if (!result.ok || result.role === undefined) return { ok: false, reason: result.reason ?? 'role save failed', conflict: result.conflict }
      recordMutation(service, sessionOf(exec), 'role', request.originalId === undefined ? 'create' : 'update', result.role.id,
        `${request.originalId === undefined ? 'Created' : 'Updated'} Jarvis role ${result.role.id}.`)
      return { ok: true, role: result.role, roles: result.roles }
    },
  })

  register({
    name: 'jarvis_role_remove',
    description: 'Remove one Jarvis-owned subagent role. Only allowed when the job brief explicitly requests the deletion and the call passes operatorRequested: true.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        id: { type: 'string' },
        operatorRequested: { type: 'boolean', description: 'True only when the operator explicitly requested this deletion' },
      },
      required: ['id'],
    },
    output: output(defaultRender),
    isConcurrencySafe: () => false,
    async execute(args: Record<string, unknown>, exec?: unknown) {
      const refusal = deletionRefusal('a role', args.operatorRequested)
      if (refusal !== undefined) throw new Error(refusal)
      const { service, admin } = await requireAdmin(ctx)
      const id = String(args.id ?? '').trim()
      const result = await admin.roleRemove({ id })
      if (!result.ok) return { ok: false, reason: result.reason, conflict: result.conflict }
      recordMutation(service, sessionOf(exec), 'role', 'delete', id, `Removed Jarvis role ${id}.`)
      return { ok: true, id, roles: result.roles }
    },
  })

  // ── seat tool groups ────────────────────────────────────────────────────
  register({
    name: 'jarvis_seat_groups_get',
    description: 'List tool groups available to the Jarvis seat with their on/off state.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: output(defaultRender),
    isConcurrencySafe: () => true,
    async execute() {
      const { admin } = await requireAdmin(ctx)
      return admin.seatGroups()
    },
  })

  register({
    name: 'jarvis_seat_groups_set',
    description: 'Turn one tool group on or off for the Jarvis seat only. Reversible; records the change for job.result.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: { group: { type: 'string' }, enabled: { type: 'boolean' } },
      required: ['group', 'enabled'],
    },
    output: output(defaultRender),
    isConcurrencySafe: () => false,
    async execute(args: Record<string, unknown>, exec?: unknown) {
      const { service, admin } = await requireAdmin(ctx)
      const group = String(args.group ?? '').trim()
      const enabled = args.enabled === true
      const result = await admin.seatGroupSet({ group, enabled })
      if (!result.ok) return { ok: false, reason: result.reason, conflict: result.conflict }
      recordMutation(service, sessionOf(exec), 'seat-group', enabled ? 'enable' : 'disable', group,
        `${enabled ? 'Enabled' : 'Disabled'} Jarvis seat tool group ${group}.`)
      return { ok: true, view: result.view }
    },
  })

  // ── learning suggestions ────────────────────────────────────────────────
  register({
    name: 'jarvis_learning_suggest',
    description: 'Record one proposed learning suggestion (note, skill, tool, automation or fact) with evidence for the hub to review after the job. Pass title, reusable body, optional trigger (URL, domain, command, app) and confidence 0-1. Returned in job.result suggestions[].',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        kind: { type: 'string', enum: ['note', 'skill', 'tool', 'automation', 'fact', 'memory'] },
        title: { type: 'string', description: 'Short learning title' },
        body: { type: 'string', description: 'Reusable learning body or procedure' },
        trigger: { type: 'string', description: 'When it applies: URL, domain, command, app or topic' },
        summary: { type: 'string', description: 'One-sentence proposal (defaults to title)' },
        evidence: { type: 'string', description: 'What verified this: job, URL, tool result or observation' },
        confidence: { type: 'number', description: '0..1 confidence' },
        observedContext: {
          type: 'array', description: 'Optional typed triggering context refs [{kind, value, source?}] from observed tools (URL/domain/path/app/mcp_server/automation/workflow/device/workspace)',
          items: {
            type: 'object', additionalProperties: false,
            properties: { kind: { type: 'string' }, value: { type: 'string' }, source: { type: 'string' } },
            required: ['kind', 'value'],
          },
        },
        context: {
          type: 'array', description: 'Alias for observedContext: typed trigger context refs [{kind, value, source?}]',
          items: {
            type: 'object', additionalProperties: false,
            properties: { kind: { type: 'string' }, value: { type: 'string' }, source: { type: 'string' } },
            required: ['kind', 'value'],
          },
        },
        payload: { type: 'object', description: 'Optional structured draft payload' },
      },
      required: ['kind', 'evidence'],
    },
    output: output(defaultRender),
    isConcurrencySafe: () => true,
    async execute(args: Record<string, unknown>, exec?: unknown) {
      const { service } = await requireAdmin(ctx)
      const kind = String(args.kind ?? '')
      if (!['note', 'skill', 'tool', 'automation', 'fact', 'memory'].includes(kind)) throw new Error('suggestion kind must be note, skill, tool, automation, fact or memory')
      const rawTitle = String(args.title ?? '').trim()
      const rawBody = String(args.body ?? '').trim()
      const evidence = String(args.evidence ?? '').trim()
      const summary = (String(args.summary ?? '').trim() || rawTitle || rawBody.split(/\r?\n/u)[0]?.slice(0, 200) || '').slice(0, 1000)
      if (summary === '' || evidence === '') throw new Error('a suggestion needs a summary (or title/body) and evidence')
      const title = rawTitle === '' ? undefined : rawTitle.slice(0, 200)
      const sessionId = sessionOf(exec)
      const basePayload = args.payload !== null && typeof args.payload === 'object' && !Array.isArray(args.payload)
        ? args.payload as Record<string, unknown>
        : undefined
      const observedContext = suggestionObservedContext(
        sessionId,
        args.observedContext ?? args.context ?? args.triggerContext ?? basePayload?.observedContext,
      )
      // Keep the caller's original trigger and kind; only derive a trigger
      // from observed context when the caller omitted one, so trigger-bearing
      // worker note suggestions keep their contextual scope.
      const explicitTrigger = String(args.trigger ?? '').trim()
      const trigger = explicitTrigger !== '' ? explicitTrigger : triggerFromContext(observedContext) ?? ''
      const confidence = typeof args.confidence === 'number' && Number.isFinite(args.confidence)
        ? Math.max(0, Math.min(1, args.confidence))
        : undefined
      const payload = observedContext.length === 0 && basePayload === undefined
        ? undefined
        : {
            ...basePayload ?? {},
            ...observedContext.length === 0 ? {} : { observedContext },
          }
      const suggestion: JobSuggestion = {
        kind: kind as JobSuggestion['kind'],
        summary,
        ...title === undefined ? {} : { title },
        ...rawBody === '' ? {} : { body: rawBody.slice(0, 4000) },
        ...trigger === '' ? {} : { trigger: trigger.slice(0, 500) },
        evidence: evidence.slice(0, 2000),
        ...confidence === undefined ? {} : { confidence },
        ...payload === undefined ? {} : { payload },
      }
      service.recordSuggestion(sessionId, suggestion)
      service.publishStatus?.()
      return { ok: true, recorded: true, message: `Suggestion recorded (${kind}).` }
    },
  })
}

function defaultRaw(raw: Record<string, unknown>): string {
  if (raw.ok === false) return String(raw.reason ?? 'Refused.')
  return JSON.stringify(raw)
}

function rawResult(raw: Record<string, unknown>): string {
  return defaultRaw(raw)
}

/** Export the role request type used by tests and admin wiring. */
export type JarvisRoleSaveRequest = { role: Partial<JarvisOwnedRole> & { id: string }; originalId?: string; expectedRevision?: number }
