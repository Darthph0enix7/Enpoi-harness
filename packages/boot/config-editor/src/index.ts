/** Profile-owned configuration edits, serialized with Loader hot reload. */
import { readFileSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Context, FiberState, Service } from '@deepseek-ai/cordis'
import { parseEntryYaml, type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import type { Entry, EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-hmr'
import {
  composeEntries, loadOptionalPatches, loadOverlayPatches, loadProfileDirectory, PROFILE_PATCH_FILENAME,
  readProfilePatches, reconcileProfilePatches, type Profile,
} from '@deepseek-ai/dsh-app-boot'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { isMap, isSeq, parseDocument, Scalar, visit, type Document } from 'yaml'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Persistent edits to the active profile's plugin configuration. */
    configEditor: ConfigEditor
  }
}

function flatten(rows: EntryOptions[]): EntryOptions[] {
  return rows.flatMap(row => [row, ...row.group && Array.isArray(row.config) ? flatten(row.config as EntryOptions[]) : []])
}

/** The string `id` of one patch-document node, or undefined for other nodes. */
function nodeId(node: unknown): string | undefined {
  if (!isMap(node)) return undefined
  const id = node.get('id')
  return typeof id === 'string' ? id : undefined
}

/** Structural view of the optional `modelChains` registry the LLM runtime reads. */
export interface ModelChainRegistry {
  /**
   * Resolve one model-group id.
   * @param id - group id a config's `chain` field carries.
   * @returns the group when it is routable; `undefined` for unknown, disabled, or malformed ids.
   */
  resolve(id: string): unknown
  /**
   * Whether the id names a declared, enabled group even when it currently
   * resolves no links. A selector-only group can be declared before the
   * catalogue it matches has loaded, so its first write must not be mistaken
   * for a retired reference.
   * @param id - group id a config's `chain` field carries.
   * @returns true for a declared, enabled group; false otherwise.
   */
  declared?(id: string): boolean
}

/** Whether one value is a non-array object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Drop every `chain` reference the LLM runtime cannot route. The runtime
 * resolves a carried group through the optional `modelChains` registry and
 * fails open when that registry is absent, the id is unknown or disabled, or
 * resolution throws, so persisting such a reference would record a route that
 * never runs — and a stale reference in a live config survives a merge that
 * does not set `chain` itself, which is how a retired group id reappears.
 * @param config - candidate entry config about to be persisted.
 * @param registry - optional `modelChains` service read from the owning Context.
 * @param onDrop - diagnostic per removed reference; receives its config path and raw value.
 * @returns a detached config without unusable `chain` references.
 */
export function pruneUnusableChains(
  config: Record<string, unknown>,
  registry: ModelChainRegistry | undefined,
  onDrop: (path: string, value: string) => void,
): Record<string, unknown> {
  const usable = (value: unknown): boolean => {
    if (typeof value !== 'string' || value.trim() === '') return false
    if (registry === undefined || typeof registry.resolve !== 'function') return false
    try {
      if (registry.resolve(value.trim()) !== undefined) return true
      // A declared selector group may resolve no links until the catalogue it
      // matches has loaded. Dropping its reference at seed time would persist a
      // seat with no fallback and never re-add the group later.
      return typeof registry.declared === 'function' && registry.declared(value.trim()) === true
    } catch {
      // A throwing registry is unusable like an unknown id; the runtime fails open the same way.
      return false
    }
  }
  const walk = (value: unknown, path: string): unknown => {
    if (Array.isArray(value)) return value.map((item, index) => walk(item, `${path}[${String(index)}]`))
    if (!isRecord(value)) return value
    const result: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value)) {
      const childPath = path === '' ? key : `${path}.${key}`
      if (key === 'chain' && !usable(child)) {
        onDrop(childPath, typeof child === 'string' ? child : String(child))
        continue
      }
      result[key] = walk(child, childPath)
    }
    return result
  }
  return walk(config, '') as Record<string, unknown>
}

/**
 * Apply one entry's config to a compiled profile patch list without
 * re-serializing and re-parsing the whole file. The document edit and this
 * transform make the same single-row change, so the result equals
 * `parseEntryYaml(String(document))` while skipping Include's second full YAML
 * pass on the steady-state settings write path.
 * @param patches - patch list parsed from the file before this edit.
 * @param id - profile entry id to update.
 * @param name - entry instance name, when any.
 * @param config - next complete config.
 * @param remove - true when the config reverts to the inherited layer.
 * @returns a new list with the one row changed; untouched rows are shared.
 */
export function applyEntryConfigToPatches(
  patches: readonly PatchOptions[],
  id: string,
  name: string | undefined,
  config: Record<string, unknown>,
  remove: boolean,
): PatchOptions[] {
  if (remove) {
    const rebuilt: PatchOptions[] = []
    for (const row of patches) {
      if (row.id !== id || row.insert !== undefined) {
        rebuilt.push(row)
        continue
      }
      const { config: _config, ...rest } = row
      if (Object.keys(rest).every(key => key === 'id' || key === 'name')) continue
      rebuilt.push(rest)
    }
    return rebuilt
  }
  // Match the document edit: the last top-level row for the id, insert blocks
  // excluded, and the instance name when the entry carries one.
  let index = -1
  for (let cursor = patches.length - 1; cursor >= 0; cursor -= 1) {
    const row = patches[cursor]
    if (row !== undefined && row.id === id && row.insert === undefined
      && (name === undefined || row.name === undefined || row.name === name)) {
      index = cursor
      break
    }
  }
  const next = [...patches]
  if (index < 0) {
    next.push({ id, ...(name === undefined ? {} : { name }), config })
    return next
  }
  const target = next[index]
  next[index] = { ...(target ?? {}), config }
  return next
}

/** One top-level patch row located by its own source lines. */
interface TextRow {
  /** First line index of the row. */
  start: number
  /** One past the row's last content line (trailing blank/comment lines excluded). */
  end: number
  id: string | undefined
  name: string | undefined
  insert: boolean
}

/** Unquote one plain YAML scalar used as an id or name. */
function rowScalar(raw: string): string {
  const value = raw.trim()
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) return value.slice(1, -1).replace(/\\(.)/gu, '$1')
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'")
  return value
}

/** Locate every top-level row in patch text without parsing the whole document. */
function textRows(lines: readonly string[]): TextRow[] {
  const starts: number[] = []
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]?.startsWith('- ') === true) starts.push(index)
  }
  return starts.map((start, position) => {
    const header = /^-\s+([A-Za-z0-9_$-]+):\s*(.*)$/u.exec(lines[start] ?? '')
    let id = header?.[1] === 'id' ? rowScalar(header[2] ?? '') : undefined
    let name = header?.[1] === 'name' ? rowScalar(header[2] ?? '') : undefined
    let end = starts[position + 1] ?? lines.length
    for (let index = start + 1; index < end; index += 1) {
      // A row's own top-level keys sit at two spaces; deeper lines are config content.
      const field = /^ {2}([A-Za-z0-9_$-]+):\s*(.*)$/u.exec(lines[index] ?? '')
      if (field === null) continue
      if (field[1] === 'id' && id === undefined) id = rowScalar(field[2] ?? '')
      if (field[1] === 'name' && name === undefined) name = rowScalar(field[2] ?? '')
    }
    // Keep inter-row blank lines and comments: they are not part of the row.
    while (end > start + 1) {
      const tail = lines[end - 1]
      if (tail === undefined || (tail.trim() !== '' && !tail.trimStart().startsWith('#'))) break
      end -= 1
    }
    return { start, end, id, name, insert: header?.[1] === 'insert' }
  })
}

/** Re-tag `__jsExpr` maps as `!!js` scalars, matching the profile document's form. */
function reviveJsExpressions(document: Document): void {
  visit(document, { Map(_key, node) {
    if (node.items.length !== 1 || typeof node.get('__jsExpr') !== 'string') return
    const expression = new Scalar(node.get('__jsExpr'))
    expression.tag = 'tag:yaml.org,2002:js'
    return expression
  } })
}

/** Location of one row's `config:` block inside the row's own line span. */
interface RowConfigSpan {
  /** First line of the `config:` key. */
  start: number
  /** One past the last line of its value block. */
  end: number
}

/**
 * Locate the row's own two-space `config:` key and the block it owns. The block
 * runs to the next two-space top-level key or the end of the row; trailing
 * blank/comment lines that do not indent deeper are left in place so a row's
 * separator survives a revert.
 * @param lines - the whole patch document split by newline.
 * @param row - the row to inspect.
 * @returns the span, or undefined when the row has no config as an own field.
 */
function rowConfigSpan(lines: readonly string[], row: TextRow): RowConfigSpan | undefined {
  for (let index = row.start + 1; index < row.end; index += 1) {
    const line = lines[index] ?? ''
    if (!/^ {2}config:(?:\s|$)/u.test(line)) continue
    let end = index + 1
    for (let cursor = index + 1; cursor < row.end; cursor += 1) {
      const body = lines[cursor] ?? ''
      const trimmed = body.trim()
      if (trimmed === '' || trimmed.startsWith('#')) continue
      const indent = body.length - body.trimStart().length
      if (indent <= 2) break
      end = cursor + 1
    }
    return { start: index, end }
  }
  return undefined
}

/** The row's own two-space field names, optionally ignoring one line span. */
function rowFieldNames(lines: readonly string[], row: TextRow, skip?: RowConfigSpan): string[] {
  const fields: string[] = []
  for (let index = row.start + 1; index < row.end; index += 1) {
    if (skip !== undefined && index >= skip.start && index < skip.end) continue
    const field = /^ {2}([A-Za-z0-9_$-]+):/u.exec(lines[index] ?? '')
    if (field?.[1] !== undefined) fields.push(field[1])
  }
  return fields
}

/** Whether the id already appears as a top-level (or inline-flow) `id:` value. */
function textNamesEntry(text: string, id: string): boolean {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  // Quoted JSON keys (`"id":`) must count too, so a flow document is never
  // appended to line-wise.
  return new RegExp(`(?:^|[\\s,{"'-])["']?id["']?\\s*:\\s*["']?${escaped}["']?(?=[\\s,}#]|$)`, 'mu').test(text)
}

/** Render one top-level patch row as text, exactly like the document edit. */
function renderRowText(id: string, name: string | undefined, config: Record<string, unknown>): string {
  const document = parseDocument('[]')
  if (!isSeq(document.contents)) throw new Error('config-editor: empty patch document is not a sequence')
  document.contents.flow = false
  document.add(document.createNode(name === undefined ? { id, config } : { id, name, config }))
  reviveJsExpressions(document)
  return String(document).replace(/\n$/u, '')
}

/**
 * Apply one entry's top-level row edit to the exact patch text, leaving every
 * other byte untouched. This is the same edit {@link ConfigEditor.edit} makes
 * to the parsed document, without serializing (or re-parsing) a profile patch
 * that can be tens of thousands of lines long.
 *
 * Three shapes mirror the document edit: replace the last matching row, delete
 * the config (and an otherwise empty row) when reverting to the inherited
 * layer, and append a row when the entry has none.
 * @param text - current patch text.
 * @param id - profile entry id to update.
 * @param name - entry instance name, when any.
 * @param config - next complete config, or undefined to revert to the inherited layer.
 * @param options - `append` writes a row when no top-level row matches.
 * @returns the rewritten text, or undefined when the text cannot be edited safely.
 */
export function applyEntryConfigToText(
  text: string,
  id: string,
  name: string | undefined,
  config: Record<string, unknown> | undefined,
  options: { append?: boolean } = {},
): string | undefined {
  const lines = text.split('\n')
  const rows = textRows(lines)
  const idRows = rows.filter(row => !row.insert && row.id === id)
  const matching = idRows.filter(row => name === undefined || row.name === undefined || row.name === name)
  if (config === undefined) {
    // Revert-to-inherited: drop the config from every row of the id (the
    // document edit does not consult the instance name here), then drop rows
    // left carrying only id/name.
    if (idRows.length === 0) return undefined
    const edits: Array<{ start: number; end: number }> = []
    for (const row of idRows) {
      const span = rowConfigSpan(lines, row)
      // A row whose config is not a plain block key is left to the full path.
      if (span === undefined) return undefined
      const remaining = rowFieldNames(lines, row, span)
      if (remaining.every(field => field === 'id' || field === 'name')) edits.push({ start: row.start, end: row.end })
      else edits.push(span)
    }
    const next = [...lines]
    for (const edit of edits.sort((left, right) => right.start - left.start)) {
      next.splice(edit.start, edit.end - edit.start)
    }
    // A document whose last row was dropped is an empty patch list, not a
    // null document; the full path writes `[]` here too.
    if (!next.some(line => line.startsWith('- '))) return '[]\n'
    return next.join('\n')
  }
  if (matching.length === 0) {
    if (options.append !== true) return undefined
    // Only append when the id is not already carried by an insert block or an
    // inline-flow row this line scanner cannot address; composition must stay
    // a single row per id.
    if (textNamesEntry(text, id)) return undefined
    const rowText = renderRowText(id, name, config)
    // An empty flow sequence is the whole document: replace it with the row.
    const emptyIndex = lines.findIndex(line => /^\s*\[\]\s*$/u.test(line))
    if (emptyIndex !== -1) {
      return [...lines.slice(0, emptyIndex), ...rowText.split('\n'), ...lines.slice(emptyIndex + 1)].join('\n')
    }
    const firstContent = lines.find((line) => {
      const trimmed = line.trim()
      return trimmed !== '' && !trimmed.startsWith('#')
    })
    if (firstContent === undefined) return `${rowText}\n`
    // A flow/JSON document (or one whose first content is a flow mapping) has
    // no block row to append to line-wise; the parsed full path owns it.
    const head = firstContent.trimStart()
    if (head.startsWith('[') || head.startsWith('{')) return undefined
    const base = text.endsWith('\n') ? text : `${text}\n`
    return `${base}${rowText}\n`
  }
  // The document edit addresses the last matching row, insert blocks excluded.
  const target = matching[matching.length - 1]
  if (target === undefined) return undefined
  const rowText = renderRowText(id, target.name === undefined ? undefined : name, config)
  return [...lines.slice(0, target.start), ...rowText.split('\n'), ...lines.slice(target.end)].join('\n')
}

/** Persist complete raw configs and apply them through the normal Loader path. */
export class ConfigEditor extends Service {
  static inject = ['loader', 'profileContext']
  /**
   * One parsed composition of the profile, keyed by the exact patch text it was
   * read from. A settings write only changes one row, so re-reading (and
   * re-composing) the whole profile on every describe would repeat the most
   * expensive part of the write. The caches below move with it: a profile
   * generation owns the inherited rows and layer values derived from it.
   */
  private profileCache: {
    text: string
    loaded: Profile
    /** Stat signature of the bundle layers and manifest this composition was built from. */
    inputs: string
    overridden: Set<string>
    /** Ids a home patch or command-line overlay also targets; those writes need the full composition check. */
    blocked: Set<string>
    /** Composed rows for entries without an own config; built once per generation. */
    composed: Map<string, EntryOptions> | undefined
    values: Map<string, {
      inherited: Record<string, unknown>
      override: Record<string, unknown>
    }>
    inheritedRows: Map<string, Record<string, unknown>>
  } | undefined
  /**
   * Canonical text of the composition currently applied to the Loader. A write
   * whose file text still equals it can skip the pre-write reconciliation: the
   * only change is the row this edit persists and applies directly.
   */
  private appliedText: string | undefined
  /**
   * Last parsed patch document, keyed by the exact file text. A live profile
   * patch can be tens of thousands of lines; re-parsing it on every settings
   * write costs hundreds of milliseconds. The cached document is mutated in
   * place and re-keyed to the text that was written, so the next edit starts
   * from the document the file actually holds. Any failed write invalidates it
   * (see {@link edit}) so a rolled-back file is never edited from a stale tree.
   */
  private parsedPatch: { text: string; document: Document } | undefined
  /** Last compiled Include patch list, keyed by the text it was parsed from. */
  private compiledPatch: { text: string; patches: PatchOptions[] } | undefined

  constructor(private readonly ownerContext: Context) {
    super(ownerContext, 'configEditor')
    // Boot composed the Loader from the file on disk; record it so the first
    // live settings write can take the incremental path too. Any reload (this
    // editor's own fallback path, HMR, or an installer) re-records it.
    this.appliedText = this.readPatchText()
    ownerContext.effect(() => ownerContext.on('app-boot/config-reload', () => {
      this.appliedText = this.readPatchText()
    }))
  }

  /** The profile patch edited by this service. */
  get documentPath(): string { return this.ownerContext.profileContext.patchPath }

  /**
   * Parse the patch document, reusing the last parse when the file text is
   * unchanged. The caller owns the document until it re-keys the cache after a
   * committed write; a failed edit invalidates it.
   * @param text - current profile patch text.
   * @returns the parsed YAML document.
   */
  private parsePatch(text: string): Document {
    const cached = this.parsedPatch
    if (cached !== undefined && cached.text === text) return cached.document
    const document = parseDocument(text, {
      customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
    })
    if (document.errors[0] !== undefined) throw document.errors[0]
    this.parsedPatch = { text, document }
    return document
  }

  /**
   * Compile the patch text into Include patch options, reusing the previous
   * compile when the text is the one this editor just wrote. Include's parser
   * is a second full YAML pass; the cache removes it from the steady-state
   * settings write path while external edits still force a re-parse.
   * @param text - profile patch text to parse.
   * @returns the parsed patch list.
   */
  private compilePatch(text: string): PatchOptions[] {
    const cached = this.compiledPatch
    if (cached !== undefined && cached.text === text) return cached.patches
    const patches = parseEntryYaml(text) as PatchOptions[]
    this.compiledPatch = { text, patches }
    return patches
  }

  /** Forget both caches after a failed edit so a rolled-back file re-parses. */
  private invalidatePatchCache(): void {
    this.parsedPatch = undefined
    this.compiledPatch = undefined
  }

  /** Addressable profile rows; nested Includes have independent configuration ownership.
   * @returns Active entries with unique profile patch ids.
   */
  entries(): Entry[] {
    const candidates = [...this.ownerContext.loader.entries()].filter(entry => entry.parent.tree.ctx.fiber.entry?.id === 'include')
    const counts = new Map<string, number>()
    for (const entry of candidates) counts.set(entry.options.id, (counts.get(entry.options.id) ?? 0) + 1)
    return candidates.filter(entry => counts.get(entry.options.id) === 1)
  }

  /** Read the profile patch exactly as it is on disk; a missing file is an empty list. */
  private readPatchText(): string {
    try { return readFileSync(this.documentPath, 'utf8') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return '[]\n'
    }
  }

  /**
   * Return the parsed profile composition for one exact patch text. Every
   * settings read and write starts here; the text comparison makes a describe
   * after a write reuse the composition the write itself produced instead of
   * re-reading and re-parsing tens of thousands of lines.
   * @param text - profile patch text.
   * @returns the cache entry for that text.
   */
  private profileOf(text: string): NonNullable<ConfigEditor['profileCache']> {
    const cached = this.profileCache
    if (cached !== undefined && cached.text === text && cached.inputs === this.compositionInputs(cached.loaded)) return cached
    const profile = this.ownerContext.profileContext
    const loaded = loadProfileDirectory('dsh', profile.dir, profile.installAnchor)
    // An own config key can replace inherited config even when its value is undefined.
    const overridden = new Set(loaded.patches
      .flatMap(patch => patch.insert === undefined && Object.hasOwn(patch, 'config') && patch.id !== undefined
        ? [patch.id]
        : []))
    const overlayPatches = [
      ...(loadOptionalPatches('dsh', join(profile.home, PROFILE_PATCH_FILENAME)) ?? []),
      ...profile.overlayPaths.flatMap(path => loadOverlayPatches('dsh', path)),
    ]
    const blocked = new Set(overlayPatches.flatMap(patch =>
      patch.insert === undefined && patch.id !== undefined && patch.config !== undefined ? [patch.id] : []))
    const entry = {
      text, loaded, inputs: this.compositionInputs(loaded), overridden, blocked,
      composed: undefined, values: new Map(), inheritedRows: new Map(),
    }
    this.profileCache = entry
    return entry
  }

  /** Bundle layers and manifest this composition was read from, by mtime and size. */
  private compositionInputs(loaded: Profile): string {
    const context = this.ownerContext.profileContext
    const files = [...loaded.layers.flatMap(layer => layer.patchPaths),
      join(context.dir, 'package.json'),
      join(context.home, PROFILE_PATCH_FILENAME),
      ...context.overlayPaths]
    return files.map((file) => {
      try {
        const stat = statSync(file)
        return `${file}:${String(stat.mtimeMs)}:${String(stat.size)}`
      } catch {
        return `${file}:missing`
      }
    }).join('|')
  }

  /** Read inherited and explicit profile values for the active entries.
   * Both values depend only on the composed profile and the entry id, so each
   * id is composed once per profile generation.
   * @param options - `detach: false` shares the cached values with a read-only
   *   projection (the settings describe path), skipping two large clones per
   *   read; the default returns copies a caller may mutate.
   * @returns Layer values alongside their Loader entries.
   */
  configuration(
    options: { detach?: boolean } = {},
  ): Array<{ entry: Entry; inherited: Record<string, unknown>; override: Record<string, unknown> }> {
    const detach = options.detach !== false
    const cache = this.profileOf(this.readPatchText())
    const { loaded, overridden, values } = cache
    const entries = this.entries()
    if (cache.composed === undefined && entries.some(entry => !overridden.has(entry.options.id))) {
      const composed = new Map<string, EntryOptions>()
      for (const row of flatten(composeEntries([...loaded.layers.map(layer => layer.patches), loaded.patches]))) {
        if (!composed.has(row.id)) composed.set(row.id, row)
      }
      cache.composed = composed
    }
    const composed = cache.composed ?? new Map<string, EntryOptions>()
    // Both values depend only on the composed profile and the entry id, so each
    // id is composed once per profile generation.
    return entries.map((entry) => {
      const id = entry.options.id
      let entryValues = values.get(id)
      if (entryValues === undefined) {
        entryValues = {
          inherited: overridden.has(id)
            ? this.inherited(entry, cache)
            : structuredClone((composed.get(id)?.config ?? {}) as Record<string, unknown>),
          override: structuredClone((loaded.patches.findLast(
            row => row.id === id && row.config !== undefined,
          )?.config ?? {}) as Record<string, unknown>),
        }
        values.set(id, entryValues)
      }
      return detach
        ? { entry, inherited: structuredClone(entryValues.inherited), override: structuredClone(entryValues.override) }
        : { entry, inherited: entryValues.inherited, override: entryValues.override }
    })
  }

  private inherited(entry: Entry, cache: NonNullable<ConfigEditor['profileCache']>): Record<string, unknown> {
    const rows = this.inheritedRows(cache)
    return structuredClone(rows.get(entry.options.id) ?? {})
  }

  /** Compose one profile's inherited rows once, then serve every entry id from it. */
  private inheritedRows(cache: NonNullable<ConfigEditor['profileCache']>): Map<string, Record<string, unknown>> {
    const { loaded, inheritedRows } = cache
    if (inheritedRows.size > 0) return inheritedRows
    const patches = loaded.patches.map((patch) => {
      if (patch.config === undefined || patch.insert !== undefined) return patch
      const rest = { ...patch }
      Reflect.deleteProperty(rest, 'config')
      return rest
    })
    for (const row of flatten(composeEntries([...loaded.layers.map(layer => layer.patches), patches]))) {
      // `.find` in the per-entry composition returned the first flattened
      // occurrence, so a repeated id keeps that first row's inherited config.
      if (!inheritedRows.has(row.id)) {
        inheritedRows.set(row.id, structuredClone((row.config ?? {}) as Record<string, unknown>))
      }
    }
    return inheritedRows
  }

  /**
   * Insert a new top-level profile row and reconcile the Loader.
   *
   * The row is appended to the profile patch document (comment- and
   * form-preserving), validated by recomposition, written atomically under the
   * profile lock, and applied through the same reload path as {@link edit}.
   * @param row - unique entry id, module name, and complete raw config.
   * @returns Fulfillment after Loader reconciliation completes.
   * @throws When the id already exists as an entry or a top-level row, or the
   *   composed row does not carry exactly the supplied config.
   */
  async insert(row: { id: string; name: string; config: Record<string, unknown> }): Promise<void> {
    if (row.id.trim() === '') throw new Error('config-editor: row id must not be empty')
    const run = async (): Promise<void> => {
      await withFileLock(join(this.ownerContext.profileContext.dir, 'package.json'), async () => {
        if (this.entries().some(entry => entry.options.id === row.id)) {
          throw new Error(`config-editor: entry "${row.id}" already exists`)
        }
        const path = this.documentPath
        let before: string
        try { before = await readFile(path, 'utf8') }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          before = '[]\n'
        }
        const document = parseDocument(before, {
          customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
        })
        if (document.errors[0] !== undefined) throw document.errors[0]
        if (!isSeq(document.contents)) throw new Error('Profile patch must be a YAML sequence')
        // Rows are created through an `insert` list: a bare `{ id, name, config }`
        // row is a patch that only targets an existing entry.
        const items = document.contents.items
        const duplicate = items.some((item, index) => {
          if (!isMap(item)) return false
          if (document.getIn([index, 'id']) === row.id) return true
          const insert = item.get('insert')
          return isSeq(insert) && insert.items.some(child => nodeId(child) === row.id)
        })
        if (duplicate) throw new Error(`config-editor: profile row "${row.id}" already exists`)
        document.add(document.createNode({ insert: [{ id: row.id, name: row.name, config: row.config }] }))
        const profile = this.ownerContext.profileContext
        const loaded = loadProfileDirectory('dsh', profile.dir, profile.installAnchor)
        const patches = readProfilePatches('dsh', profile, { ...loaded, patches: parseEntryYaml(String(document)) as PatchOptions[] })
        const effective = flatten(composeEntries([patches])).find(candidate => candidate.id === row.id)
        if (effective === undefined || !isDeepStrictEqual(effective.config ?? {}, row.config)) {
          throw new Error(`config-editor: inserted row "${row.id}" did not compose as declared`)
        }
        await writeFileAtomic(path, String(document), { mode: 0o600 })
        try {
          await reconcileProfilePatches(this.ownerContext[Context.root], patches, 'dsh', [row.id])
        } catch (error) {
          await writeFileAtomic(path, before, { mode: 0o600 })
          await reconcileProfilePatches(this.ownerContext[Context.root], readProfilePatches('dsh', profile), 'dsh')
          throw error
        }
      })
    }
    const hmr = this.ownerContext.get('hmr')
    await (hmr === undefined ? run() : hmr.runExclusive(run))
  }

  /**
   * Remove every top-level profile row for an entry id and reconcile the Loader.
   *
   * Only top-level rows are removable: a row inside another layer's `insert`
   * (a shipped declaration) is not owned by this document.
   * @param id - unique composition entry id.
   * @returns Fulfillment after Loader reconciliation completes.
   * @throws When no top-level row carries the id, or the id still composes
   *   after removal (for example when a bundle inserts it).
   */
  async remove(id: string): Promise<void> {
    const run = async (): Promise<void> => {
      await withFileLock(join(this.ownerContext.profileContext.dir, 'package.json'), async () => {
        const path = this.documentPath
        let before: string
        try { before = await readFile(path, 'utf8') }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          before = '[]\n'
        }
        const document = parseDocument(before, {
          customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
        })
        if (document.errors[0] !== undefined) throw document.errors[0]
        if (!isSeq(document.contents)) throw new Error('Profile patch must be a YAML sequence')
        let found = false
        for (let index = document.contents.items.length - 1; index >= 0; index--) {
          const node = document.contents.items[index]
          if (!isMap(node)) continue
          const insert = node.get('insert')
          if (isSeq(insert)) {
            for (let child = insert.items.length - 1; child >= 0; child--) {
              if (nodeId(insert.items[child]) !== id) continue
              insert.delete(child)
              found = true
            }
            if (insert.items.length === 0) document.delete(index)
            continue
          }
          // Override/disabled rows for the same id belong to it and go with it.
          if (document.getIn([index, 'id']) === id) {
            document.delete(index)
            found = true
          }
        }
        if (!found) throw new Error(`config-editor: profile row "${id}" is not removable from this document`)
        const profile = this.ownerContext.profileContext
        const loaded = loadProfileDirectory('dsh', profile.dir, profile.installAnchor)
        const patches = readProfilePatches('dsh', profile, { ...loaded, patches: parseEntryYaml(String(document)) as PatchOptions[] })
        const remaining = flatten(composeEntries([patches])).find(candidate => candidate.id === id)
        if (remaining !== undefined) throw new Error(`config-editor: row "${id}" is still composed by another layer`)
        await writeFileAtomic(path, String(document), { mode: 0o600 })
        try {
          await reconcileProfilePatches(this.ownerContext[Context.root], patches, 'dsh')
        } catch (error) {
          await writeFileAtomic(path, before, { mode: 0o600 })
          await reconcileProfilePatches(this.ownerContext[Context.root], readProfilePatches('dsh', profile), 'dsh')
          throw error
        }
      })
    }
    const hmr = this.ownerContext.get('hmr')
    await (hmr === undefined ? run() : hmr.runExclusive(run))
  }

  /** Validate, persist, and reconcile a plugin's next config; ordinary fields keep normal lifecycle rules.
   * References to model groups the LLM runtime cannot route are dropped from the candidate with a warning.
   * A derived candidate equal to the live entry config returns before the profile reload, so a no-op
   * edit raises no reload, document write, or update notification.
   * @param entry Current Loader entry, also used to detect replacement during the write.
   * @param change Derive a raw config from the current entry and its inherited layer; it must be
   * side-effect free because a committed edit invokes it for the no-op probe and again after the reload.
   * @param options - `live` marks a settings write whose keys the plugin schema declares volatile:
   *   the committed row is spliced into the patch text and applied through the entry's own
   *   volatile update instead of a whole-profile recomposition.
   * @returns Fulfillment after Loader reconciliation completes, or immediately for a no-op candidate.
   */
  async edit(
    entry: Entry,
    change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
    options: { live?: boolean } = {},
  ): Promise<void> {
    // Every profile write re-applies this idempotent check, so a stale `chain`
    // reference a merge would otherwise carry over is repaired on the write
    // that would have resurrected it — not only at boot.
    const candidateOf = (current: Record<string, unknown>, inherited: Record<string, unknown>): Record<string, unknown> =>
      pruneUnusableChains(change(current, inherited), this.ownerContext.get('modelChains') as ModelChainRegistry | undefined, (fieldPath, value) => {
        this.ownerContext.logger.warn(`config-editor: dropped unusable chain "${value}" at ${fieldPath} of "${entry.options.id}": the model group is disabled, unknown, or unregistered`)
      })
    const run = async (): Promise<void> => {
      // A write that starts after this editor's fiber began disposing has no
      // profile context to read; it is a shutdown persist, not a profile edit.
      if (this.ownerContext.fiber.state !== FiberState.ACTIVE) return
      const path = this.documentPath
      const lockPath = join(this.ownerContext.profileContext.dir, 'package.json')
      if (!this.entries().includes(entry) || entry.fiber === undefined) throw new Error('Configuration entry is no longer available')
      // The no-op probe runs before the profile reload: a candidate equal to
      // the live config has nothing to persist, so returning here skips both
      // reconciles, the atomic patch write, the descriptor projection, and
      // the `app-boot/config-reload` / `settings/document-updated`
      // notifications that a committed write would raise.
      const probeText = this.readPatchText()
      const probeCache = this.profileOf(probeText)
      const probe = structuredClone((entry.options.config ?? {}) as Record<string, unknown>)
      const probeInherited = this.inherited(entry, probeCache)
      const probeNext = candidateOf(probe, probeInherited)
      if (isDeepStrictEqual(probeNext, probe)) return
      // A live settings write whose file still matches the composition this
      // editor applied only changes one volatile row: there is nothing external
      // to reconcile before reading the entry. A home patch or command-line
      // overlay targeting the same row still needs that pre-write reconciliation.
      const live = options.live === true && !probeCache.blocked.has(entry.options.id)
      const currentComposition = live && this.profileCache?.text === probeText && this.appliedText === probeText
      // Reconcile the pending composition BEFORE reading the entry, and do it
      // outside the writer lock. A live-profile reconcile can restart a plugin
      // whose `apply` persists settings; holding the lock across that
      // reconciliation makes the plugin's write wait on the very lock this
      // edit owns (the boot seed -> reconcile -> settings deadlock). The lock
      // protects the document read-modify-write below, not the loader update.
      let beforePatches: PatchOptions[] | undefined
      if (!currentComposition) {
        beforePatches = readProfilePatches('dsh', this.ownerContext.profileContext)
        await reconcileProfilePatches(this.ownerContext[Context.root], beforePatches, 'dsh')
        // A dispose during the reconcile (a shutdown persist) leaves no profile
        // context to read: the write is no longer wanted, so stop quietly.
        if (this.ownerContext.fiber.state !== FiberState.ACTIVE) return
        if (!this.entries().includes(entry) || entry.fiber === undefined) throw new Error('Configuration entry changed during reload')
      }
      // Captured under the lock only when this edit commits, so a failure in
      // the post-commit apply can restore the document it replaced.
      let before: string | undefined
      let patches: PatchOptions[] | undefined
      let liveConfig: Record<string, unknown> | undefined
      await withFileLock(lockPath, async () => {
        if (this.ownerContext.fiber.state !== FiberState.ACTIVE) return
        const current = structuredClone((entry.options.config ?? {}) as Record<string, unknown>)
        const inherited = currentComposition
          ? probeInherited
          : this.inherited(entry, this.profileOf(this.readPatchText()))
        const next = currentComposition && isDeepStrictEqual(current, probe)
          ? probeNext
          : candidateOf(current, inherited)
        if (isDeepStrictEqual(next, current)) return
        const fiber = entry.fiber
        if (fiber === undefined) throw new Error('Configuration entry is no longer available')
        if (fiber.state !== FiberState.ACTIVE) throw new Error('Configuration plugin is no longer active')
        fiber.resolveConfig(next)
        let previous: string
        try { previous = await readFile(path, 'utf8') }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          previous = '[]\n'
        }
        // Incremental live write: splice the one changed top-level row into the
        // exact text and apply it through the entry's volatile update. The file
        // and the parsed composition still match this editor's last write, so
        // the whole-document serialize, re-parse, and profile recomposition are
        // all redundant for a single operator value.
        const cache = live ? this.profileOf(previous) : undefined
        if (live && cache !== undefined && !cache.blocked.has(entry.options.id)
          && this.appliedText === previous) {
          // Both the override commit and the revert-to-inherited reset are one
          // row splice; a row the entry does not have yet is appended. The full
          // path stays for a row the line scanner cannot address safely.
          const reverted = isDeepStrictEqual(next, inherited)
          const serialized = applyEntryConfigToText(
            previous, entry.options.id, entry.options.name, reverted ? undefined : next, { append: true },
          )
          if (serialized !== undefined) {
            await writeFileAtomic(path, serialized, { mode: 0o600 })
            const updatedPatches = applyEntryConfigToPatches(
              cache.loaded.patches, entry.options.id, entry.options.name, reverted ? {} : next, reverted,
            )
            const values = new Map(cache.values)
            values.set(entry.options.id, {
              inherited: values.get(entry.options.id)?.inherited ?? this.inherited(entry, cache),
              override: reverted ? {} : structuredClone(next),
            })
            const overridden = new Set(cache.overridden)
            if (reverted) overridden.delete(entry.options.id)
            else overridden.add(entry.options.id)
            this.profileCache = {
              ...cache,
              text: serialized,
              loaded: { ...cache.loaded, patches: updatedPatches },
              overridden,
              values,
            }
            this.compiledPatch = { text: serialized, patches: updatedPatches }
            this.parsedPatch = undefined
            this.appliedText = serialized
            before = previous
            liveConfig = next
            return
          }
        }
        const document = this.parsePatch(previous)
        try {
          if (!isSeq(document.contents)) throw new Error('Profile patch must be a YAML sequence')
          document.contents.flow = false
          const index = document.contents.items.findLastIndex((item, index) => isMap(item)
            && document.getIn([index, 'id']) === entry.options.id && !item.has('insert')
            && (!item.has('name') || document.getIn([index, 'name']) === entry.options.name))
          if (isDeepStrictEqual(next, inherited)) {
            for (let index = document.contents.items.length - 1; index >= 0; index--) {
              const row = document.contents.items[index]
              if (!isMap(row) || document.getIn([index, 'id']) !== entry.options.id || row.has('insert')) continue
              row.delete('config')
              if (row.items.length === Number(row.has('id')) + Number(row.has('name'))) document.delete(index)
            }
          } else if (index < 0) document.add(document.createNode({ id: entry.options.id, name: entry.options.name, config: next }))
          else document.setIn([index, 'config'], document.createNode(next))
          reviveJsExpressions(document)
          const serialized = String(document)
          const profile = this.ownerContext.profileContext
          const loaded = loadProfileDirectory('dsh', profile.dir, profile.installAnchor)
          // The patch list is cached from the text this editor wrote last time,
          // so the steady-state write applies one row instead of re-parsing the
          // entire (often tens-of-thousands-of-lines) document a second time.
          const basePatches = this.compilePatch(previous)
          const updatedPatches = applyEntryConfigToPatches(
            basePatches,
            entry.options.id,
            entry.options.name,
            next,
            isDeepStrictEqual(next, inherited),
          )
          const composed = readProfilePatches('dsh', profile, { ...loaded, patches: updatedPatches })
          const effective = flatten(composeEntries([composed])).find(row => row.id === entry.options.id)
          if (!isDeepStrictEqual(effective?.config ?? {}, next)) {
            throw new Error(`Configuration for "${entry.options.id}" is overridden by a home patch or command-line overlay`)
          }
          await writeFileAtomic(path, serialized, { mode: 0o600 })
          // Re-key both caches to exactly what the file now holds, so the next
          // settings write skips both full YAML passes.
          this.parsedPatch = { text: serialized, document }
          this.compiledPatch = { text: serialized, patches: updatedPatches }
          this.profileCache = undefined
          this.appliedText = serialized
          before = previous
          patches = composed
        } catch (error) {
          // A failed edit may have mutated the cached tree; drop it so the
          // rolled-back (or unchanged) file is parsed from disk next time.
          this.invalidatePatchCache()
          throw error
        }
      })
      // Apply the committed change with the lock released. A plugin the reload
      // restarts can persist settings through its own acquisition, so the inner
      // write runs after this edit's lock section instead of nested inside it.
      if (liveConfig !== undefined) {
        try {
          await entry.update({ config: liveConfig })
        } catch (error) {
          // A rejected live update restores the row and the composition it replaced.
          this.invalidatePatchCache()
          this.profileCache = undefined
          this.appliedText = undefined
          if (before !== undefined) {
            const restore = before
            await withFileLock(lockPath, async () => { await writeFileAtomic(path, restore, { mode: 0o600 }) })
          }
          await reconcileProfilePatches(this.ownerContext[Context.root], readProfilePatches('dsh', this.ownerContext.profileContext), 'dsh')
          throw error
        }
        // The application applied this file itself; tell HMR so its watcher
        // does not re-parse and recompose the whole profile for our own write.
        this.ownerContext.get('hmr')?.noteAppliedProfileWrite()
        return
      }
      if (patches === undefined) return
      try {
        await reconcileProfilePatches(this.ownerContext[Context.root], patches, 'dsh', [entry.options.id])
        this.ownerContext.get('hmr')?.noteAppliedProfileWrite()
      } catch (error) {
        const restore = before
        this.invalidatePatchCache()
        if (restore !== undefined) {
          await withFileLock(lockPath, async () => { await writeFileAtomic(path, restore, { mode: 0o600 }) })
        }
        await reconcileProfilePatches(this.ownerContext[Context.root],
          beforePatches ?? readProfilePatches('dsh', this.ownerContext.profileContext), 'dsh')
        throw error
      }
    }
    const hmr = this.ownerContext.get('hmr')
    await (hmr === undefined ? run() : hmr.runExclusive(run))
  }
}

export default ConfigEditor
