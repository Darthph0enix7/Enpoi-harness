/**
 * Jarvis preset-scoped runtime.
 *
 * Mounted inside the `jarvis` agent preset (the same package row, detected by
 * its scoped Cordis context), so everything registered here lands in the
 * preset's scope layer: Jarvis sessions and their sub-agents inherit it while
 * coding sessions never see it.
 *
 * Responsibilities:
 * - the Jarvis-owned memory tools (`memory_*`) backed by the Jarvis store;
 * - assistant-authored script tools from the Jarvis tools directory manifest;
 * - a `jarvis_skill_write` helper that writes a skill and invalidates the
 *   skill catalog so the next job sees it without a restart.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, watch, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, posix, resolve, win32 } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { JarvisMemory, searchOtherMemoryStore, JARVIS_MEMORY_FACT_MAX_CHARS } from './memory.ts'
import { getJarvisSelfAdminService, registerJarvisAdminTools } from './admin-tools.ts'

interface ToolExecLike {
  agent?: { id?: string; session?: { id?: string; header?: { id?: string; cwd?: string } } }
  signal?: AbortSignal
}

interface ShellRunResultLike {
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  stdout: { text: string }
  stderr: { text: string }
}

interface ShellExecutorLike {
  sandboxMode?: string
  resolve(request: Record<string, unknown>): unknown
  execute(spec: unknown): Promise<{ result(): Promise<ShellRunResultLike> }>
}

interface ShellEnvLike {
  collect(execution: unknown): Record<string, string>
}

interface SandboxPolicyLike {
  resolve(request?: { session?: unknown }): Record<string, unknown>
}

/** Settings slice the preset-scoped runtime needs. */
export interface PresetScopeConfig {
  readonly workdir: string
  readonly toolsDir: string
  readonly skillsDir: string
  readonly memoryPath: string
  readonly searchOtherStores: boolean
}

export function expandHomePath(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

/** Shell dialect a Jarvis tool command line targets. */
export type JarvisShellDialect = 'bash' | 'pwsh'

/** Quote one template value for the target dialect (`''` for PowerShell single quotes). */
export function quoteShellValue(value: string, dialect: JarvisShellDialect): string {
  return dialect === 'pwsh'
    ? `'${value.replaceAll("'", "''")}'`
    : `'${value.replaceAll("'", "'\\''")}'`
}

/** Quote a file path only when the dialect would otherwise split or expand it. */
export function quoteShellPath(path: string, dialect: JarvisShellDialect): string {
  const plain = dialect === 'pwsh' ? /^[A-Za-z0-9_.:/\\-]+$/u : /^[A-Za-z0-9_.:/-]+$/u
  return plain.test(path) ? path : quoteShellValue(path, dialect)
}

/** Parameter names that are safe as a command-line flag. */
export function isJarvisParamName(name: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9_-]*$/u.test(name)
}

/** JSON schema type of one script-tool parameter; unknown types read as string. */
export function jarvisParamType(type: unknown): 'string' | 'number' | 'integer' | 'boolean' {
  return type === 'number' || type === 'integer' || type === 'boolean' ? type : 'string'
}

/**
 * Full command line of one script tool call. Every given parameter reaches the
 * script: `{name}` placeholders are filled in place, the others are appended as
 * `--name 'value'` (`-name 'value'` for PowerShell scripts). Quoting follows the
 * shell that runs the command line (PowerShell on Windows, bash elsewhere), not
 * the program it names; an explicit manifest `dialect` wins.
 */
export function renderJarvisToolCommand(
  tool: { readonly command: string; readonly args?: readonly string[]; readonly params?: Readonly<Record<string, unknown>>; readonly dialect?: JarvisShellDialect },
  args: Record<string, unknown>,
  platform: NodeJS.Platform = process.platform,
): string {
  const dialect = tool.dialect ?? defaultJarvisToolCommand(platform)
  const parts = [tool.command, ...(tool.args ?? [])]
  const template = parts.join(' ')
  const powershellScript = /^(?:\S*[\\/])?(?:pwsh|powershell)(?:\.exe)?(?:\s|$)/iu.test(tool.command) || /\.ps1(?=['"\s]|$)/iu.test(template)
  const flag = powershellScript ? '-' : '--'
  const appended = Object.keys(tool.params ?? {})
    .filter(key => args[key] !== undefined && args[key] !== null && !template.includes(`{${key}}`))
    .map(key => `${flag}${key} ${quoteShellValue(String(args[key]), dialect)}`)
  return [...parts.map(part => renderJarvisTemplate(part, args, dialect)), ...appended].join(' ')
}

/** Render `{name}` placeholders as dialect-quoted shell words. */
export function renderJarvisTemplate(
  template: string,
  args: Record<string, unknown>,
  dialect: JarvisShellDialect = process.platform === 'win32' ? 'pwsh' : 'bash',
): string {
  return template.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/gu, (match, key: string) => {
    if (!(key in args)) return match
    return quoteShellValue(String(args[key] ?? ''), dialect)
  })
}

/** Case-aware (on win32) containment test: candidate must be strictly inside root. */
export function isPathWithin(root: string, candidate: string, platform: NodeJS.Platform = process.platform): boolean {
  const api = platform === 'win32' ? win32 : posix
  const normalizedRoot = platform === 'win32' ? root.toLowerCase() : root
  const normalizedCandidate = platform === 'win32' ? candidate.toLowerCase() : candidate
  const rel = api.relative(normalizedRoot, normalizedCandidate)
  if (rel === '' || api.isAbsolute(rel)) return false
  return rel !== '..' && !rel.startsWith(`..${api.sep}`)
}

/** Shell that runs Jarvis tool commands, also the default command of a script tool (pwsh on win32, bash elsewhere). */
export function defaultJarvisToolCommand(platform: NodeJS.Platform = process.platform): 'bash' | 'pwsh' {
  return platform === 'win32' ? 'pwsh' : 'bash'
}

export function dshHomePath(): string {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

/** Coding memory store path (separate file, read-only when searching other stores). */
export function codingMemoryPath(): string {
  return process.env.DSH_MEMORY_DB ?? join(dshHomePath(), 'memory.db')
}

/** Resolve the Jarvis memory database path from settings. */
export function resolveJarvisMemoryPath(configured: string): string {
  const trimmed = configured.trim()
  return trimmed === '' ? JarvisMemory.defaultPath(dshHomePath()) : expandHomePath(trimmed)
}

const CATEGORIES = ['RULES', 'ARCHITECTURE', 'CONSTRAINTS', 'CONFIG_VALUES', 'NAMING', 'PROJECT'] as const

/** Search excerpt budget aligned with the coding memory store (W124): 20 000 chars total. */
export const JARVIS_MEMORY_SEARCH_BUDGET = 20_000
/** Per-fact excerpt cap before truncation with a jarvis_memory_get marker. */
export const JARVIS_MEMORY_SEARCH_ITEM_CHARS = 4_000
/** Maximum ids accepted by one jarvis_memory_get batch call. */
export const JARVIS_MEMORY_GET_MAX_IDS = 100

function jarvisTruncationMarker(id: string): string {
  return `\n[truncated, expand with jarvis_memory_get id=${id}]`
}

function truncateJarvisExcerpt(fact: string, id: string, maxChars: number): string {
  if (!Number.isFinite(maxChars) || fact.length <= maxChars) return fact
  const marker = jarvisTruncationMarker(id)
  const limit = Math.floor(maxChars)
  if (limit <= marker.length) return marker.trimStart()
  return `${fact.slice(0, limit - marker.length).trimEnd()}${marker}`
}

/** Fit ranked Jarvis hits to the shared excerpt budget, marking truncated facts for expansion. */
function fitJarvisHits<T extends { readonly id: string; readonly fact: string }>(
  hits: readonly T[],
  budget = JARVIS_MEMORY_SEARCH_BUDGET,
  itemChars = JARVIS_MEMORY_SEARCH_ITEM_CHARS,
): { hits: T[]; omitted: number } {
  if (hits.length === 0) return { hits: [], omitted: 0 }
  const limit = Number.isFinite(budget) && budget > 0 ? Math.floor(budget) : 0
  const itemLimit = Number.isFinite(itemChars) && itemChars > 0 ? Math.floor(itemChars) : Number.POSITIVE_INFINITY
  const kept: T[] = []
  let used = 0
  for (const hit of hits) {
    const cap = kept.length === 0 && limit > 0 ? Math.min(itemLimit, limit) : itemLimit
    const fact = truncateJarvisExcerpt(hit.fact, hit.id, cap)
    const cost = fact.length
    if (kept.length > 0 && used + cost > limit) break
    kept.push({ ...hit, fact })
    used += cost
  }
  return { hits: kept, omitted: hits.length - kept.length }
}

/** Register the Jarvis-scoped memory tools over the Jarvis store. */
export function registerPresetMemoryTools(ctx: Context, memory: JarvisMemory, _options: { searchOtherStores: boolean } = { searchOtherStores: false }): void {
  const factsSchema = {
    type: 'object', additionalProperties: false,
    properties: {
      facts: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            id: { type: 'string' }, category: { type: 'string' }, origin: { type: 'string' },
            savedAt: { type: 'string' }, state: { type: 'string' }, trust: { type: 'string' }, fact: { type: 'string' },
          },
          required: ['id', 'fact'],
        },
      },
      note: { type: 'string' },
      omitted: { type: 'integer' },
    },
    required: ['facts'],
  } as const

  ctx.tools.register({
    name: 'jarvis_memory_save',
    description: `Save one durable fact or decision to the Jarvis memory store (separate from coding memory). Write rich, self-contained entries — the decision or fact, its rationale, the context that shaped it, and concrete evidence (paths, ids, commands); up to ${JARVIS_MEMORY_FACT_MAX_CHARS} chars, multi-paragraph allowed, no secrets.`,
    parameters: {
      type: 'object',
      properties: {
        fact: { type: 'string', description: `The durable fact (up to ${JARVIS_MEMORY_FACT_MAX_CHARS} chars; self-contained; multi-paragraph Markdown encouraged)` },
        category: { type: 'string', enum: [...CATEGORIES], description: 'RULES | ARCHITECTURE | CONSTRAINTS | CONFIG_VALUES | NAMING | PROJECT' },
        tags: { type: 'string', description: 'Optional space-separated keywords' },
      },
      required: ['fact', 'category'],
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { saved: { type: 'boolean' }, id: { type: 'string' }, state: { type: 'string' }, note: { type: 'string' } },
        required: ['saved'],
      },
      render: (_args: unknown, raw: unknown) => {
        const v = raw as { saved?: boolean; id?: string; state?: string; note?: string }
        return [{ type: 'text', text: v.saved ? `Memory saved: ${String(v.id)} (${String(v.state)})` : `Memory NOT saved — ${String(v.note ?? '')}` }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args: Record<string, unknown>, exec?: ToolExecLike) {
      const fact = String(args.fact ?? '').trim().slice(0, JARVIS_MEMORY_FACT_MAX_CHARS)
      if (fact.length === 0) return { saved: false, note: 'empty fact' }
      const category = String(args.category ?? 'PROJECT')
      const tags = String(args.tags ?? '')
      try {
        const result = memory.add({
          fact, category, tags,
          trust: 'jarvis-session', origin: 'jarvis-session',
        })
        // Doc 113 §4: worker memory stops being a separate silo. The hub has no
        // plugin→hub memory write event yet (protocol memory.* is hub→plugin),
        // and no memory MCP write tool in its current worker tools, so the fact
        // travels as a `fact` learning suggestion in job.result alongside the
        // local cache write; the hub will adopt suggestions[] verbatim.
        try {
          const sessionId = exec?.agent?.session?.id ?? exec?.agent?.session?.header?.id
          getJarvisSelfAdminService()?.recordSuggestion(sessionId, {
            kind: 'fact',
            summary: fact,
            title: fact.slice(0, 200),
            body: fact,
            trigger: category,
            evidence: 'jarvis_memory_save in Jarvis session (local Jarvis memory cache)',
            confidence: 0.9,
            payload: { fact, category, ...tags === '' ? {} : { tags } },
          })
        } catch { /* suggestion capture is best-effort; local save stands */ }
        return result.duplicate
          ? { saved: false, id: result.factId, state: 'committed', note: 'Duplicate fact already stored' }
          : { saved: true, id: result.factId, state: 'committed', note: `Saved as ${result.factId}` }
      } catch (error) {
        return { saved: false, note: error instanceof Error ? error.message : String(error) }
      }
    },
  } as never)

  ctx.tools.register({
    name: 'jarvis_memory_search',
    description: 'Search the Jarvis memory store (separate from coding memory). Returns a large ranked batch (default 20 hits, up to 50) of saved facts with id, category, origin, date, state and trust. Use coding_memory_search for the coding sessions\' shared memory store.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What you are looking for — natural language or keywords' },
        limit: { type: 'integer', description: 'Max results' },
      },
      required: ['query'],
    },
    output: {
      schema: factsSchema,
      render: (_args: unknown, raw: unknown) => {
        const v = raw as { facts?: { id: string; category: string; origin: string; savedAt: string; state: string; trust: string; fact: string }[] }
        const rows = Array.isArray(v.facts) ? v.facts.map(f => `• ${f.id} ${f.category} [${f.origin} ${f.savedAt}] state=${f.state} trust=${f.trust} — ${f.fact}`) : []
        return [{ type: 'text', text: rows.join('\n') || 'No matching memory.' }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args: Record<string, unknown>) {
      const query = String(args.query ?? '')
      const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.trunc(args.limit) : 20
      const limit = Math.max(1, Math.min(50, rawLimit))
      const rows: { id: string; category: string; origin: string; savedAt: string; state: string; trust: string; fact: string }[] = memory.search(query, limit).map(fact => ({
        id: fact.id, category: fact.category, origin: fact.origin,
        savedAt: new Date(fact.createdAt).toISOString(), state: String(fact.state), trust: fact.trust, fact: fact.fact,
      }))
      const fit = fitJarvisHits(rows)
      return {
        facts: fit.hits,
        ...fit.omitted > 0 ? { omitted: fit.omitted } : {},
        note: fit.omitted > 0
          ? `${fit.hits.length} fact(s); ${fit.omitted} omitted by the character budget`
          : `${fit.hits.length} fact(s)`,
      }
    },
  } as never)

  ctx.tools.register({
    name: 'jarvis_memory_get',
    description: [
      'Expand one or more Jarvis memory facts by id in a single call. Pass the ids returned by jarvis_memory_search or',
      'jarvis_memory_save (including ids named in a "[truncated, expand with jarvis_memory_get id=…]" marker) to read their',
      'full text with category, origin, saved date, state and trust. Ids are returned in the order given; ids with no stored',
      'fact are listed in missing. Use it to expand truncated excerpts or pull a whole batch of known facts at once.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'Fact ids from jarvis_memory_search or jarvis_memory_save (batch many ids per call)',
        },
      },
      required: ['ids'],
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          facts: factsSchema.properties.facts,
          missing: { type: 'array', items: { type: 'string' } },
          omitted: { type: 'integer' },
          note: { type: 'string' },
        },
        required: ['facts'],
      },
      render: (_a: unknown, raw: unknown) => {
        const v = raw as { facts?: { id: string; category: string; origin: string; savedAt: string; state: string; trust: string; fact: string }[]; missing?: string[]; note?: string }
        const rows = Array.isArray(v.facts) ? v.facts.map(f => `• ${f.id} ${f.category} [${f.origin} ${f.savedAt}] state=${f.state} trust=${f.trust} — ${f.fact}`) : []
        let text = rows.join('\n') || 'No matching memory.'
        if (v.note !== undefined && (v.facts?.length ?? 0) > 0) text = `${text}\n${v.note}`
        if (Array.isArray(v.missing) && v.missing.length > 0) text = `${text}\nMissing: ${v.missing.join(', ')}`
        return [{ type: 'text', text }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args: Record<string, unknown>) {
      const rawIds = Array.isArray(args.ids) ? args.ids : typeof args.ids === 'string' ? [args.ids] : []
      const ids: string[] = []
      const seen = new Set<string>()
      for (const raw of rawIds) {
        if (typeof raw !== 'string') continue
        const id = raw.trim()
        if (id === '' || seen.has(id)) continue
        seen.add(id)
        ids.push(id)
      }
      if (ids.length === 0) return { facts: [], note: 'Pass one or more fact ids in ids[].' }
      const omitted = Math.max(0, ids.length - JARVIS_MEMORY_GET_MAX_IDS)
      const facts: { id: string; category: string; origin: string; savedAt: string; state: string; trust: string; fact: string }[] = []
      const missing: string[] = []
      for (const id of ids.slice(0, JARVIS_MEMORY_GET_MAX_IDS)) {
        const fact = memory.get(id)
        if (fact === undefined) {
          missing.push(id)
          continue
        }
        facts.push({
          id: fact.id, category: fact.category, origin: fact.origin,
          savedAt: new Date(fact.createdAt).toISOString(), state: String(fact.state), trust: fact.trust, fact: fact.fact,
        })
      }
      return {
        facts,
        ...missing.length > 0 ? { missing } : {},
        ...omitted > 0 ? { omitted } : {},
        note: omitted > 0
          ? `${facts.length} fact(s); ${omitted} id(s) omitted by the get cap (${JARVIS_MEMORY_GET_MAX_IDS})`
          : `${facts.length} fact(s)`,
      }
    },
  } as never)

  ctx.tools.register({
    name: 'jarvis_memory_confirm',
    description: 'Confirm (commit) a Jarvis memory fact by id.',
    parameters: { type: 'object', properties: { id: { type: 'string', description: 'Fact id' } }, required: ['id'] },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { confirmed: { type: 'boolean' }, id: { type: 'string' }, note: { type: 'string' } }, required: ['confirmed'] },
      render: (_a: unknown, raw: unknown) => {
        const v = raw as { confirmed?: boolean; id?: string; note?: string }
        return [{ type: 'text', text: v.confirmed ? `Memory confirmed: ${String(v.id)}` : String(v.note ?? 'Not confirmed.') }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args: Record<string, unknown>) {
      const id = String(args.id ?? '')
      return memory.confirm(id) ? { confirmed: true, id } : { confirmed: false, note: `Unknown or rescinded fact "${id}"` }
    },
  } as never)

  ctx.tools.register({
    name: 'jarvis_memory_rescind',
    description: 'Rescind (tombstone) a Jarvis memory fact by id or content hash.',
    parameters: { type: 'object', properties: { id: { type: 'string', description: 'Fact id' }, reason: { type: 'string', description: 'Optional reason' } }, required: ['id'] },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { rescinded: { type: 'boolean' }, note: { type: 'string' } }, required: ['rescinded'] },
      render: (_a: unknown, raw: unknown) => {
        const v = raw as { rescinded?: boolean; note?: string }
        return [{ type: 'text', text: v.rescinded ? 'Memory fact rescinded.' : String(v.note ?? 'Not rescinded.') }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args: Record<string, unknown>) {
      const id = String(args.id ?? '')
      const ok = memory.rescind(id, String(args.reason ?? ''))
      return ok ? { rescinded: true } : { rescinded: false, note: `No active fact with id ${id}` }
    },
  } as never)

  // One read-only pointer into the coding sessions' shared memory (owner
  // decision, doc 117 §5.5 rec 3): Jarvis never registers the coding memory_*
  // tools; this single search surface is the only coding-memory access.
  ctx.tools.register({
    name: 'coding_memory_search',
    description: 'Read-only search of the coding sessions\' shared memory store (separate from Jarvis memory). Returns matching facts labelled with origin; it never writes, confirms or rescinds.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What you are looking for — natural language or keywords' },
        limit: { type: 'integer', description: 'Max results' },
      },
      required: ['query'],
    },
    output: {
      schema: factsSchema,
      render: (_args: unknown, raw: unknown) => {
        const v = raw as { facts?: { id: string; category: string; origin: string; savedAt: string; state: string; trust: string; fact: string }[] }
        const rows = Array.isArray(v.facts) ? v.facts.map(f => `• ${f.id} ${f.category} [${f.origin} ${f.savedAt}] state=${f.state} trust=${f.trust} — ${f.fact}`) : []
        return [{ type: 'text', text: rows.join('\n') || 'No matching coding memory.' }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args: Record<string, unknown>) {
      const query = String(args.query ?? '')
      const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.trunc(args.limit) : 20
      const limit = Math.max(1, Math.min(50, rawLimit))
      const facts = searchOtherMemoryStore(codingMemoryPath(), query, limit).map(fact => ({
        id: fact.id, category: fact.category, origin: `coding:${fact.origin}`,
        savedAt: new Date(fact.createdAt).toISOString(), state: fact.state, trust: fact.trust, fact: fact.fact,
      }))
      return { facts, note: `${facts.length} fact(s)` }
    },
  } as never)
}

/** Register the assistant skill-write helper (writes a skill + invalidates catalog). */
export function registerPresetSkillTool(ctx: Context, skillsDir: string): void {
  mkdirSync(skillsDir, { recursive: true })
  ctx.tools.register({
    name: 'jarvis_skill_write',
    description: 'Write (or replace) a Jarvis skill directory under the Jarvis skills root as <name>/SKILL.md. Available in the next job/step without a restart.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Kebab-case skill name ([a-z0-9-]+)' },
        description: { type: 'string', description: 'Short routing description' },
        content: { type: 'string', description: 'Markdown instruction body' },
      },
      required: ['name', 'description', 'content'],
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { path: { type: 'string' }, name: { type: 'string' } }, required: ['path', 'name'] },
      render: (_a: unknown, raw: unknown) => {
        const v = raw as { path?: string; name?: string }
        return [{ type: 'text', text: `Skill ${String(v.name)} written: ${String(v.path)}` }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args: Record<string, unknown>) {
      const name = String(args.name ?? '').trim()
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name)) throw new Error('skill name must be kebab-case ([a-z0-9-]+)')
      const description = String(args.description ?? '').trim()
      if (description.length === 0) throw new Error('skill description must not be empty')
      const raw = String(args.content ?? '')
      const dir = resolve(skillsDir, name)
      if (!isPathWithin(resolve(skillsDir), dir)) throw new Error('skill path escapes the skills directory')
      mkdirSync(dir, { recursive: true })
      const body = raw.trimStart().startsWith('---\n') ? raw : `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${raw}`
      const file = join(dir, 'SKILL.md')
      const temp = `${file}.tmp-${String(process.pid)}`
      writeFileSync(temp, body)
      renameSync(temp, file)
      // The filesystem skill provider watches its roots; the fs/observed
      // mutation event invalidates immediately for a next-step catalog.
      try {
        const emit = ctx.emit.bind(ctx) as (event: string, ...args: unknown[]) => void
        emit('fs/observed', { displayPath: file, path: file }, { kind: 'present' }, { name: 'write' })
      } catch { /* watch fallback still notices */ }
      return { path: file, name }
    },
  } as never)
}

interface ManifestParam {
  readonly type: 'string' | 'number' | 'integer' | 'boolean'
  readonly description?: string
  readonly required?: boolean
}

interface ManifestTool {
  readonly id: string
  readonly name?: string
  readonly description: string
  readonly command: string
  readonly args?: readonly string[]
  readonly params?: Readonly<Record<string, ManifestParam>>
  readonly timeoutMs?: number
  /** Explicit read-only declaration; absent means write-class for effects. */
  readonly readOnly?: boolean
  /** Optional shell dialect for template quoting. */
  readonly dialect?: JarvisShellDialect
}

/** Read and validate the Jarvis tools manifest (missing/invalid → empty list + errors). */
export function readToolManifest(toolsDir: string): { tools: ManifestTool[]; errors: string[] } {
  const file = join(toolsDir, 'manifest.json')
  if (!existsSync(file)) return { tools: [], errors: [] }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    const rows = Array.isArray(parsed) ? parsed : (parsed as { tools?: unknown })?.tools
    if (!Array.isArray(rows)) return { tools: [], errors: ['manifest.json must be an array or { tools: [...] }'] }
    const tools: ManifestTool[] = []
    const errors: string[] = []
    const seen = new Set<string>()
    for (const [index, row] of rows.entries()) {
      if (typeof row !== 'object' || row === null) { errors.push(`entry ${String(index)} is not an object`); continue }
      const r = row as Record<string, unknown>
      const id = typeof r.id === 'string' ? r.id.trim() : ''
      const description = typeof r.description === 'string' ? r.description.trim() : ''
      const command = typeof r.command === 'string' ? r.command.trim() : ''
      if (!/^[a-z0-9_]+$/u.test(id)) { errors.push(`entry ${String(index)}: invalid id`); continue }
      if (description === '') { errors.push(`${id}: description required`); continue }
      if (command === '') { errors.push(`${id}: command required`); continue }
      const explicitName = typeof r.name === 'string' && r.name.trim() !== '' ? r.name.trim() : ''
      // Canonical `jarvis_user_*` naming keeps every self-built script tool in
      // the Jarvis seat's `jarvis` group; older `jarvis_<id>` manifests migrate.
      const toolName = canonicalJarvisToolName(id, explicitName)
      if (seen.has(toolName)) { errors.push(`${id}: duplicate tool name ${toolName}`); continue }
      seen.add(toolName)
      const args = Array.isArray(r.args) ? r.args.map(String) : []
      const rawDialect = typeof r.dialect === 'string' ? r.dialect.trim().toLowerCase() : ''
      if (rawDialect !== '' && rawDialect !== 'bash' && rawDialect !== 'pwsh') {
        errors.push(`${id}: unsupported dialect ${String(r.dialect)}`)
        continue
      }
      const params: Record<string, ManifestParam> = {}
      const badParam = typeof r.params === 'object' && r.params !== null && !Array.isArray(r.params)
        ? Object.keys(r.params).find(key => !isJarvisParamName(key)) : undefined
      if (badParam !== undefined) { errors.push(`${id}: invalid parameter name ${JSON.stringify(badParam)}`); continue }
      if (typeof r.params === 'object' && r.params !== null && !Array.isArray(r.params)) {
        for (const [key, value] of Object.entries(r.params as Record<string, unknown>)) {
          if (typeof value !== 'object' || value === null) continue
          const v = value as Record<string, unknown>
          params[key] = {
            type: jarvisParamType(v.type),
            ...typeof v.description === 'string' ? { description: v.description } : {},
            ...v.required === true ? { required: true } : {},
          }
        }
      }
      const timeoutMs = typeof r.timeoutMs === 'number' && Number.isFinite(r.timeoutMs) && r.timeoutMs > 0 ? Math.min(r.timeoutMs, 600_000) : 60_000
      tools.push({
        id, name: toolName, description, command, args, params, timeoutMs, readOnly: r.readOnly === true,
        ...rawDialect === '' ? {} : { dialect: rawDialect },
      })
    }
    return { tools, errors }
  } catch (error) {
    return { tools: [], errors: [error instanceof Error ? error.message : String(error)] }
  }
}

/**
 * Canonical wire name for one Jarvis assistant-authored script tool (doc 117
 * / W104 regroup): every self-built tool lives under `jarvis_user_*` so it is
 * a member of the Jarvis seat's `jarvis` tool group. An older manifest that
 * named a tool `jarvis_<id>` migrates to `jarvis_user_<id>`; an explicit
 * `jarvis_user_*` passes through. Reserved admin/memory prefixes pass through
 * verbatim (they are not script tools and collide at registration).
 * @param id - manifest row id.
 * @param explicitName - optional authored name.
 */
export function canonicalJarvisToolName(id: string, explicitName?: string): string {
  const explicit = typeof explicitName === 'string' ? explicitName.trim() : ''
  if (explicit === '') return `jarvis_user_${id}`
  if (/^jarvis_(?:memory_|settings_|mcp_|skill_|tool_|role_|seat_groups_|learning_)/u.test(explicit)) return explicit
  if (explicit.startsWith('jarvis_user_')) return explicit
  if (explicit.startsWith('jarvis_')) return `jarvis_user_${explicit.slice('jarvis_'.length)}`
  return `jarvis_user_${explicit}`
}

/** Load, register and live-reload assistant-authored script tools from the tools dir. */
export function registerPresetToolsDir(
  ctx: Context,
  toolsDir: string,
  log?: (message: string) => void,
): { reload: () => void; list: () => { name: string; description: string; command: string }[]; dispose: () => void } {
  mkdirSync(toolsDir, { recursive: true })
  // Tool name -> its registration and the manifest row it was built from.
  const registered = new Map<string, { readonly dispose: () => void; readonly row: string }>()
  let current: ManifestTool[] = []
  const shell = (): ShellExecutorLike | undefined => ctx.get('shell') as ShellExecutorLike | undefined

  const clear = (): void => {
    for (const { dispose } of registered.values()) {
      try { dispose() } catch { /* already gone */ }
    }
    registered.clear()
  }

  const register = (tool: ManifestTool): void => {
    const toolName = tool.name ?? `jarvis_user_${tool.id}`
    const properties: Record<string, unknown> = {}
    const required: string[] = []
    for (const [key, param] of Object.entries(tool.params ?? {})) {
      properties[key] = { type: param.type, ...param.description === undefined ? {} : { description: param.description } }
      if (param.required === true) required.push(key)
    }
    const definition = {
      name: toolName,
      description: tool.description,
      ...tool.readOnly === true ? { annotations: { readOnlyHint: true } } : {},
      parameters: { type: 'object', properties, ...required.length > 0 ? { required } : {}, additionalProperties: false },
      timeoutMs: tool.timeoutMs ?? 60_000,
      output: {
        schema: {
          type: 'object', additionalProperties: false,
          properties: {
            command: { type: 'string' }, exitCode: { oneOf: [{ type: 'number' }, { type: 'null' }] },
            signal: { oneOf: [{ type: 'string' }, { type: 'null' }] }, timedOut: { type: 'boolean' },
            stdout: { type: 'string' }, stderr: { type: 'string' }, error: { type: 'string' },
          },
          required: ['command', 'timedOut', 'stdout', 'stderr', 'error'],
        },
        render: (_args: unknown, raw: unknown) => {
          const v = raw as { command: string; exitCode: number | null; signal: string | null; timedOut: boolean; stdout: string; stderr: string; error: string }
          const lines = [`custom tool: ${v.command}`]
          if (v.error !== '') lines.push(v.error)
          if (v.stdout !== '') lines.push(v.stdout.trimEnd())
          if (v.stderr !== '') lines.push(`[stderr]\n${v.stderr.trimEnd()}`)
          if (v.error === '' && v.stdout.trim() === '' && v.stderr.trim() === '') lines.push('[no output]')
          if (v.timedOut) lines.push('[timed out]')
          if (v.exitCode !== null) lines.push(`[exit code: ${String(v.exitCode)}]`)
          else if (v.signal !== null) lines.push(`[killed by signal: ${v.signal}]`)
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      isConcurrencySafe: () => true,
      async execute(args: Record<string, unknown>, exec?: ToolExecLike) {
        const command = renderJarvisToolCommand(tool, args)
        const value = { command, exitCode: null as number | null, signal: null as string | null, timedOut: false, stdout: '', stderr: '', error: '' }
        const executor = shell()
        if (executor === undefined) {
          value.error = `jarvis tool ${tool.id}: the shell service is unavailable`
          return value
        }
        try {
          const policy = executor.sandboxMode === undefined ? undefined
            : (ctx.get('sandboxPolicy') as SandboxPolicyLike | undefined)?.resolve(exec === undefined ? {} : { session: exec.agent?.session })
          const dshEnv = (ctx.get('shellEnv') as ShellEnvLike | undefined)?.collect(exec)
          const spec = executor.resolve({
            command, description: tool.description, timeoutMs: tool.timeoutMs ?? 60_000,
            ...exec?.signal === undefined ? {} : { signal: exec.signal },
            ...policy === undefined ? {} : { sandboxPolicy: policy },
            ...dshEnv === undefined ? {} : { dshEnv },
          })
          const execution = await executor.execute(spec)
          const result = await execution.result()
          value.exitCode = result.exitCode
          value.signal = result.signal
          value.timedOut = result.timedOut
          value.stdout = result.stdout.text
          value.stderr = result.stderr.text
        } catch (error) {
          value.error = `jarvis tool ${tool.id} could not execute: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`
        }
        return value
      },
    }
    const dispose = ctx.tools.register(definition as never)
    registered.set(toolName, { dispose, row: JSON.stringify(tool) })
  }

  const reload = (): void => {
    const { tools, errors } = readToolManifest(toolsDir)
    if (errors.length > 0) log?.(`[enpoi-jarvis] jarvis tools manifest errors: ${errors.join('; ')}`)
    const next = new Map(tools.map(tool => [tool.name ?? `jarvis_user_${tool.id}`, tool]))
    for (const [name, { dispose, row }] of [...registered]) {
      const wanted = next.get(name)
      if (wanted !== undefined && JSON.stringify(wanted) === row) continue
      try { dispose() } catch { /* already gone */ }
      registered.delete(name)
    }
    for (const tool of tools) {
      const name = tool.name ?? `jarvis_user_${tool.id}`
      if (registered.has(name)) continue
      try { register(tool) } catch (error) {
        log?.(`[enpoi-jarvis] could not register jarvis tool ${tool.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    current = tools
  }

  reload()
  let timer: ReturnType<typeof setTimeout> | undefined
  const schedule = (): void => {
    if (timer !== undefined) return
    timer = setTimeout(() => { timer = undefined; reload() }, 100)
    timer.unref?.()
  }
  let watcher: ReturnType<typeof watch> | undefined
  try { watcher = watch(toolsDir, { persistent: false }, () => schedule()) } catch { /* polling/events fallback */ }
  const on = ctx.on.bind(ctx) as (event: string, listener: (...args: unknown[]) => unknown) => (() => void) | undefined
  const offObserved = on('fs/observed', (target: unknown) => {
    const displayPath = (target as { displayPath?: unknown } | undefined)?.displayPath
    if (typeof displayPath === 'string' && resolve(displayPath).startsWith(resolve(toolsDir))) schedule()
  })

  return {
    reload,
    list: () => current.map(tool => ({ name: tool.name ?? `jarvis_user_${tool.id}`, description: tool.description, command: tool.command })),
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer)
      watcher?.close()
      offObserved?.()
      clear()
    },
  }
}

/** Shipped Jarvis skill: how to use the harness creator docs and the jarvis-admin tools. */
export const HARNESS_AUTHORING_SKILL = `---
name: harness-authoring
description: How Jarvis safely authors its own harness scope with the jarvis-admin tools and the creator docs.
---

# Harness authoring (Jarvis scope)

You are Jarvis. Your changes stay inside the Jarvis-owned scope: the Jarvis
settings namespace, Jarvis MCP servers, the Jarvis skills directory, the Jarvis
script-tool manifest, Jarvis-owned roles, and the Jarvis seat's tool groups.
Never read or write credential/token values, and never change another seat or
the shared \`enpoi-orchestration\` document outside your seat switches.

## Read the harness docs before changing an unfamiliar surface

Start with \`docs/creator/00-index.md\` in the harness checkout (\`$REPO\`, the
tree holding \`apps/\` and \`packages/\`), then read only the deep file for the
job:
- \`04-permissions-and-approvals.md\` — policies, seats, approvals;
- \`05-tools-and-groups.md\` — tools, tool groups, \`tool_groups\`;
- \`06-skills-and-mcp.md\` — skills and MCP mounts;
- \`07-models-and-chains.md\` — routes, model catalog, chains;
- \`19-automation-and-remote-connection.md\` — automation and remotes;
- \`21-jarvis-worker-plugin.md\` — the Jarvis worker plugin itself.
The matching subsystem pages live under \`docs/subsystems/\` (tools, subagent,
skills, mcp, settings); the implementation of your admin tools is
\`profile/web/packages/enpoi-jarvis/src/admin-tools.ts\` and \`admin.ts\`.
Do not copy docs into a skill: point at them and cite \`path:line\`.

## jarvis-admin tools

Reads: \`jarvis_settings_get\`, \`jarvis_mcp_list\`, \`jarvis_skill_list\`,
\`jarvis_skill_read\`, \`jarvis_tool_list\`, \`jarvis_tool_read\`,
\`jarvis_role_list\`, \`jarvis_seat_groups_get\`.

You may create or change anything in your own scope without asking and report
it afterwards in the job result: \`jarvis_settings_set\` (allowlisted paths,
never the hub credential), \`jarvis_mcp_save\`/\`jarvis_mcp_enable\`,
\`jarvis_skill_write\`, \`jarvis_tool_create\`, \`jarvis_role_save\`,
\`jarvis_seat_groups_set\` (Jarvis seat only). Every mutation is recorded in
the job's \`changes[]\` automatically. Use \`jarvis_learning_suggest\` for
proposed notes/skills/tools/automations/facts with evidence (kind, title,
body, trigger, evidence, confidence; returned in \`suggestions[]\`). Record a
learning whenever the job taught a reusable login sequence, procedure,
correction or preference; \`jarvis_memory_save\` facts are also sent as \`fact\`
suggestions and stay in the local Jarvis memory cache. Use \`coding_memory_search\` for
read-only lookups in the coding sessions' shared memory.

Deletions need the operator's explicit request: \`jarvis_mcp_remove\`,
\`jarvis_skill_delete\`, \`jarvis_tool_remove\` and \`jarvis_role_remove\`
refuse unless the call passes \`operatorRequested: true\`, which you set only
when the job brief itself asks for that deletion. Otherwise ask the operator
first.

Roles you save under \`roles[]\` are registered with source \`jarvis\` and
re-registered live: each child of a role gets its persona, tool allowlist,
route (validated against allowedRoutes/model catalog), Jarvis-owned MCP
servers and skill list. On a \`subagent\` call you may narrow a child further
with the optional \`tools\`, \`skills\` and \`mcp\` arguments — narrowing never
widens the role's surface.
`

/**
 * Write the shipped harness-authoring skill into the Jarvis skills directory
 * when it is absent (an existing operator or model-authored copy always wins).
 */
export function seedShippedSkills(skillsDir: string): void {
  const dir = join(skillsDir, 'harness-authoring')
  const file = join(dir, 'SKILL.md')
  try {
    if (existsSync(file)) {
      // Live reference migration: an older seeded copy cited the pre-rename
      // `memory_save`; rewrite only the shipped skill file, never an
      // operator-authored one outside this exact path.
      const current = readFileSync(file, 'utf8')
      const rewritten = current.replace(/(?<!jarvis_)\bmemory_(save|search|confirm|rescind)\b/gu, 'jarvis_memory_$1')
      if (rewritten !== current) writeFileSync(file, rewritten)
      return
    }
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, HARNESS_AUTHORING_SKILL)
  } catch { /* best effort; the skills directory may be unwritable in a probe */ }
}

/** Entry point when the same plugin module is mounted inside the jarvis preset scope. */
export async function applyPresetScope(ctx: Context, config: PresetScopeConfig): Promise<void> {
  seedShippedSkills(config.skillsDir)
  const memory = new JarvisMemory(resolveJarvisMemoryPath(config.memoryPath))
  ctx.effect(() => () => { memory.close() }, 'enpoi-jarvis.preset-memory')
  registerPresetMemoryTools(ctx, memory, { searchOtherStores: config.searchOtherStores })
  // When the root plugin provided its self-admin service, the full model-facing
  // jarvis-admin tool surface (including jarvis_skill_write) replaces the bare
  // skill helper. Bare preset-scope mounts without the service keep the helper.
  if (ctx.get('jarvisSelfAdmin') !== undefined || getJarvisSelfAdminService() !== undefined) registerJarvisAdminTools(ctx)
  else registerPresetSkillTool(ctx, config.skillsDir)
  const tools = registerPresetToolsDir(ctx, config.toolsDir, message => { ctx.logger?.info(message) })
  ctx.effect(() => () => { tools.dispose() }, 'enpoi-jarvis.preset-tools')
  const on = ctx.on.bind(ctx) as (event: string, listener: (...args: unknown[]) => unknown) => (() => void) | undefined
  const offSkills = on('fs/observed', (target: unknown) => {
    const displayPath = (target as { displayPath?: unknown } | undefined)?.displayPath
    if (typeof displayPath === 'string' && resolve(displayPath).startsWith(resolve(config.skillsDir))) {
      try { ctx.emit('skills/change') } catch { /* watcher also invalidates */ }
    }
  })
  ctx.effect(() => () => { offSkills?.() }, 'enpoi-jarvis.preset-skills')
}
