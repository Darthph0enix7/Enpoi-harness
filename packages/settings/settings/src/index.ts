/** Config-schema projection and form edits over Cordis profile patches. */
import { existsSync } from 'node:fs'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parse } from 'yaml'
import { Context, FiberState, Service, resolveConfig, type Fiber } from '@deepseek-ai/cordis'
import type z from '@deepseek-ai/schemastery'
import { interpolate, type Entry } from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-config-editor'
import type {} from '@deepseek-ai/dsh-app-boot'
import { redactSecrets, type RedactedSecret } from './redact.ts'
import { isVolatilePath, plainConfig, projectForm, volatileForm } from './schema.ts'
import type { SettingsNamespace } from './types.ts'

export { redactSecrets } from './redact.ts'
export type { RedactedSecret, RedactedValue } from './redact.ts'
export type { SettingsNamespace } from './types.ts'

/** One Loader entry's live Config fields. */
export interface SettingsDescriptor {
  ns: SettingsNamespace
  /** Whether the UI may generate a page when no custom page exists. */
  autoGenerate: boolean
  schema: unknown
  value: unknown
  revision: number
  base?: unknown
  user?: unknown
  applies: 'live'
  secrets?: RedactedSecret[]
}

/** Wire readers always request secret redaction. */
export interface SettingsDescribeOptions {
  redactSecrets?: boolean
}

/** One derived artifact published beside the configuration document. */
export interface SettingsArtifact {
  /** Content revision: equal serialized values share one revision across host restarts. */
  revision: number
  /** The last published value, detached from the caller's copy. */
  value: unknown
}

/**
 * Stable content revision of one serialized artifact. Equal values answer the
 * same revision from any host process, so a client's held revision stays valid
 * across a restart and a moved value always answers a different revision.
 * @param serialized - the artifact's `JSON.stringify` output.
 * @returns a 52-bit FNV-1a pair as a safe integer.
 */
function artifactRevisionOf(serialized: string): number {
  let low = 0x811c9dc5
  let high = 0x811c9dc5
  for (let index = 0; index < serialized.length; index += 1) {
    const code = serialized.charCodeAt(index)
    low = Math.imul(low ^ code, 0x01000193)
    high = Math.imul(high ^ code, 0x811c9dc5)
  }
  return (high >>> 11) * 0x200000 + ((low >>> 0) & 0x1fffff)
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Schema-derived plugin configuration forms. */
    settings: SettingsForms
  }
}
/** Refusal to overwrite configuration changed since the form was read. */
export class SettingsConflictError extends Error {
  /** Stable machine code for wire layers mapping this to their own taxonomy. */
  readonly code = 'SETTINGS_CONFLICT'
  /** The revision the write expected. */
  readonly expected: number
  /** The revision the namespace actually stands at. */
  readonly actual: number

  /**
   * @param ns - the namespace whose write was refused.
   * @param expected - the revision the caller sent.
   * @param actual - the revision now stored.
   */
  constructor(ns: SettingsNamespace, expected: number, actual: number) {
    super(`settings namespace "${ns}" changed since it was read (expected revision ${String(expected)}, now ${String(actual)})`)
    this.name = 'SettingsConflictError'
    this.expected = expected
    this.actual = actual
  }
}

/** Whether a value is a plain data object (not an array, null, or class instance). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * One path-addressed edit to a namespace's user section. Path mutation exists
 * for a caller holding an INCOMPLETE view of the section — a configuration UI
 * reads the redacted descriptor, which by construction never received the
 * `role('secret')` fields. Such a caller can name the field it means without
 * restating the section: a wholesale `replace` rebuilt from a redacted
 * document silently deletes every secret the wire never returned.
 */
export type SettingsPathOp =
  | { op: 'set'; path: readonly string[]; value: unknown }
  | { op: 'unset'; path: readonly string[] }

/** Apply one path op to a detached section, returning the next section. */
function applyPathOp(section: Record<string, unknown>, op: SettingsPathOp, schema: z): Record<string, unknown> {
  const edit = (input: unknown, path: readonly string[], node?: z): unknown => {
    const [head, ...rest] = path
    if (head === undefined) return op.op === 'set' ? op.value : undefined
    const value: unknown = input === undefined ? node?.meta.default : input
    if (Array.isArray(value)) {
      if (!/^(0|[1-9][0-9]*)$/.test(head) || (Number(head) > value.length || Number(head) === value.length && (rest.length > 0 || op.op === 'unset'))) {
        throw new TypeError(`Config array index "${head}" is out of range`)
      }
      const result: unknown[] = [...value as unknown[]]
      const index = Number(head)
      if (rest.length === 0 && op.op === 'unset') result.splice(index, 1)
      else result[index] = edit(value[index], rest, node?.inner)
      return result
    }
    const result = isPlainObject(value) ? { ...value } : {}
    const child = edit(Object.hasOwn(result, head) ? result[head] : undefined, rest, node?.dict?.[head] ?? node?.inner)
    if (child === undefined) Reflect.deleteProperty(result, head)
    else Object.defineProperty(result, head, { value: child, enumerable: true, writable: true, configurable: true })
    return result
  }
  const result = edit(section, op.path, schema)
  if (!isPlainObject(result)) throw new TypeError('Config root must be a plain object')
  return result
}

/** Human label for a value that lossless JSON cannot represent (numbers reject inline). */
function describeRejected(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (typeof value === 'object' && value !== null) {
    const proto = Object.getPrototypeOf(value) as { constructor?: { name?: string } } | null
    const name = proto?.constructor?.name
    return name === undefined || name === 'Object' ? 'a non-plain object' : `a ${name}`
  }
  return `a ${typeof value}`
}

/**
 * Detach and validate one write input in a single walk before persistence:
 * only JSON data (plain objects, arrays, strings, finite numbers,
 * booleans, `null`) may reach a provider document. `structuredClone` alone
 * would admit Dates, Maps, BigInts, and cycles that YAML/JSON storage then
 * silently distorts on the reload round-trip. `undefined` entries in objects
 * are skipped — the same sparse-patch semantics as {@link mergeLayers} — while
 * an `undefined` array entry is rejected rather than coerced.
 * @param root - write input to validate before merging.
 * @returns the detached JSON-compatible clone.
 */
function cloneJsonShaped(root: object): Record<string, unknown> {
  const reject = (label: string, path: string): TypeError => new TypeError(`Config ${path} contains ${label}`)
  if (!isPlainObject(root)) throw reject('a non-plain root', '$')
  const visiting = new WeakSet<object>()
  const clone = (value: unknown, path: string): unknown => {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw reject('a non-finite number', path)
      return value
    }
    if (Array.isArray(value)) {
      if (visiting.has(value)) throw reject('a circular reference', path)
      visiting.add(value)
      const entries = value.map((entry, index) => clone(entry, `${path}[${index}]`))
      // Un-mark on exit so one object referenced twice without a cycle passes.
      visiting.delete(value)
      return entries
    }
    if (isPlainObject(value)) {
      if (visiting.has(value)) throw reject('a circular reference', path)
      visiting.add(value)
      const out: Record<string, unknown> = {}
      for (const [key, entry] of Object.entries(value)) {
        if (entry === undefined) continue
        Object.defineProperty(out, key, { value: clone(entry, `${path}.${key}`), enumerable: true, configurable: true, writable: true })
      }
      visiting.delete(value)
      return out
    }
    throw reject(describeRejected(value), path)
  }
  return clone(root, '$') as Record<string, unknown>
}

/**
 * Layer `over` onto `under`: plain objects merge recursively, every other
 * value (arrays included) replaces the lower layer wholesale. `over` never
 * carries `undefined` entries — sections come from parsed documents and write
 * snapshots pass {@link cloneJsonShaped}, which strips them so a sparse patch
 * cannot erase lower keys.
 */
function mergeLayers(under: unknown, over: unknown): unknown {
  if (!isPlainObject(under) || !isPlainObject(over)) return over
  const merged: Record<string, unknown> = { ...under }
  for (const [key, value] of Object.entries(over)) {
    Object.defineProperty(merged, key, {
      value: Object.hasOwn(merged, key) ? mergeLayers(merged[key], value) : value,
      enumerable: true, configurable: true, writable: true,
    })
  }
  return merged
}


/** Read one member of a plain object or array; `own` limits the read to own properties.
 * @param node Candidate container.
 * @param key Member name.
 * @param own Whether inherited members count as absent.
 * @returns The member, or undefined when the node is not a container or lacks the member.
 */
function member(node: unknown, key: string, own = false): unknown {
  if (!(isPlainObject(node) || Array.isArray(node)) || (own && !Object.hasOwn(node, key))) return undefined
  const value: unknown = Reflect.get(node, key)
  return value
}

/** Entry ids of the removed `settings.yaml` sections whose owning entry carries another id. */
const LEGACY_SECTION_ENTRIES: Record<string, string> = {
  'ui-developer-tools': 'ui-settings',
  'ui-onboarding': 'ui-settings-general',
  /* v8 ignore next -- the base bundle composes one shell executor per platform */
  shell: process.platform === 'win32' ? 'pwsh-sandbox' : 'bash-sandbox',
}

/** Namespaces whose top-level dict is imported one entry at a time. */
const PER_ENTRY_IMPORT: Record<string, string> = {
  'llm-pi-ai': 'providers',
}

/**
 * Rewrite legacy spellings that the current schemas no longer accept, before a
 * legacy section is validated and persisted. This is deliberately narrow: only
 * known, lossless renames are applied, so an unknown field still reaches the
 * schema and its rejection is reported per entry.
 * @param ns - destination namespace (entry id).
 * @param values - parsed legacy section.
 * @returns a detached section with legacy spellings normalized.
 */
export function normalizeImportedSection(ns: string, values: unknown): unknown {
  if (ns !== 'llm-pi-ai' || !isPlainObject(values)) return values
  const providers = values.providers
  if (!isPlainObject(providers)) return values
  const normalized: Record<string, unknown> = { ...values, providers: {} }
  const nextProviders = normalized.providers as Record<string, unknown>
  for (const [id, profile] of Object.entries(providers)) {
    if (!isPlainObject(profile) || !Array.isArray(profile.models)) {
      nextProviders[id] = profile
      continue
    }
    nextProviders[id] = {
      ...profile,
      models: profile.models.map((model) => {
        if (!isPlainObject(model) || !isPlainObject(model.reasoningEfforts)) return model
        const efforts: Record<string, unknown> = {}
        for (const [level, wire] of Object.entries(model.reasoningEfforts)) {
          // 0.1.x stored the `off` level as a YAML boolean key; the merged
          // schema spells that level `off`.
          efforts[level === 'false' ? 'off' : level] = wire
        }
        return { ...model, reasoningEfforts: efforts }
      }),
    }
  }
  return normalized
}

/**
 * Union a legacy provider's model rows into the current list by model id.
 *
 * Rows already present keep the current record (with its discovered or edited
 * fields); legacy-only rows are appended, so a user-added model from the old
 * file survives. Non-object or id-less legacy rows are appended unchanged.
 * @param legacy - one legacy provider profile.
 * @param current - the provider's current form value, when present.
 * @returns the legacy profile with a merged `models` list.
 */
function mergeModelList(legacy: unknown, current: unknown): unknown {
  if (!isPlainObject(legacy) || !Array.isArray(legacy.models)) return legacy
  const currentModels = isPlainObject(current) && Array.isArray(current.models) ? current.models : []
  if (currentModels.length === 0) return legacy
  const known = new Set(
    currentModels.flatMap(model => isPlainObject(model) && typeof model.id === 'string' ? [model.id] : []),
  )
  const missing = legacy.models.filter(model =>
    !(isPlainObject(model) && typeof model.id === 'string' && known.has(model.id)))
  return { ...legacy, models: [...currentModels, ...missing] }
}

/** One legacy entry the running composition refused. */
interface ImportRejection {
  readonly section: string
  readonly ns: string
  /** Rejected provider/entry key, absent for a whole-namespace rejection. */
  readonly entry?: string
  readonly error: string
}

/** Resolve the inherited layers alone, or keep their raw values when required fields arrive only through the profile.
 * @param runtime Plugin runtime owning the Config schema.
 * @param inherited Interpolated config beneath the profile override.
 * @returns Values the profile override sits on.
 */
function inheritedConfig(runtime: Fiber['runtime'] & object, inherited: unknown): unknown {
  try {
    return resolveConfig(runtime, inherited)
  } catch (_error) {
    // The profile override supplies fields the inherited layers lack; the form shows their raw values as the base.
    return inherited
  }
}

/** Project Config schemas into forms and own optional instance-level UI policy. */
export class SettingsForms extends Service {
  static inject = ['configEditor', 'profileContext']
  private revisions = new Map<string, { raw: string | undefined; revision: number; ns: SettingsNamespace; autoGenerate: boolean }>()
  private closed = false
  private scheduled = false
  private readonly presentations = new Map<Fiber, { auto?: boolean }>()
  /** Compact change signature per namespace; configs are compared by identity, not serialized. */
  private readonly rawInputs = new Map<string, { uid: number; schema: unknown; config: unknown; signature: string }>()
  private signatureSerial = 0
  /** Descriptor pair per namespace, reused while its raw signature and page policy are unchanged. */
  private readonly projections = new Map<string, {
    raw: string
    autoGenerate: boolean
    rawDescriptor: SettingsDescriptor
    redactedDescriptor: SettingsDescriptor
  }>()
  /** Derived editable form per Config schema identity; rebuilding it walks the whole schema. */
  private readonly forms = new WeakMap<object, z | undefined>()
  /** Serialized form schema per derived form identity. */
  private readonly formJson = new WeakMap<object, unknown>()
  /**
   * Generation of the descriptor set and the last described values per
   * redaction mode. Any composition reload, presentation change, or observed
   * entry change moves the generation, so repeat readers (every
   * `readOrchestrationDocument`, every settings page) share one projection.
   */
  private generation = 0
  /** Derived artifacts published outside the document; never described or persisted. */
  private readonly artifacts = new Map<string, { revision: number; value: unknown }>()
  private described: {
    generation: number
    /** Active-entry identities and lifecycle states the projections were built from. */
    entryKey: string
    /** Redacted projections for this generation, absent until a redacted read. */
    redacted: SettingsDescriptor[] | undefined
    /** Unredacted projections for this generation, absent until a raw read. */
    raw: SettingsDescriptor[] | undefined
  } | undefined

  constructor(private readonly ownerContext: Context) {
    super(ownerContext, 'settings')
    const ctx = ownerContext
    ctx.effect(() => () => { this.closed = true })
    ctx.on('app-boot/config-reload', () => { this.invalidate() })
    void ctx[Context.root].loader.await().then(() => this.importLegacyDocument()).catch((error: unknown) => { ctx.logger.error(error) })
  }

  /** Move the sections of the removed `settings.yaml` into the active profile once the Loader has settled every entry.
   * The document is renamed before the first write, so a partial import never repeats; a section the running
   * composition rejects is logged and remains only in the renamed file. */
  private async importLegacyDocument(): Promise<void> {
    const profile = this.ownerContext.profileContext
    const path = join(profile.home, 'settings.yaml')
    if (!existsSync(path)) return
    const imported = `${path}.imported`
    await rename(path, imported)
    const sections = parse(await readFile(imported, 'utf8')) as Record<string, unknown> | null
    const rejections: ImportRejection[] = []
    for (const [section, raw] of Object.entries(sections ?? {})) {
      const ns = LEGACY_SECTION_ENTRIES[section] ?? section
      const values = normalizeImportedSection(ns, raw)
      const field = PER_ENTRY_IMPORT[ns]
      const container = field === undefined || !isPlainObject(values) ? undefined : values[field]
      if (field !== undefined && isPlainObject(container)) {
        // Import the rest of the section first, then each dict entry on its
        // own: one rejected provider must not drop every sibling.
        const rest: Record<string, unknown> = { ...values as Record<string, unknown> }
        Reflect.deleteProperty(rest, field)
        if (Object.keys(rest).length > 0) await this.importOne(ns, section, rest, rejections)
        for (const [entry, value] of Object.entries(container)) {
          await this.importOne(ns, section, { [field]: { [entry]: value } }, rejections, entry)
        }
      } else {
        await this.importOne(ns, section, values, rejections)
      }
    }
    if (rejections.length > 0) {
      const report = `${imported}.rejected.json`
      await writeFile(report, `${JSON.stringify(rejections, null, 2)}\n`)
      this.ownerContext.logger.warn('settings: %d legacy entr(ies) were not imported; see %s', rejections.length, report)
    }
    this.ownerContext.logger.info('settings: imported %s into profile %s', imported, profile.name)
  }

  /**
   * Keep a populated provider model list and add only the legacy entries it
   * does not carry.
   *
   * `models` is a volatile array, and the generic merge replaces arrays wholesale.
   * A stale `settings.yaml` snapshot would therefore shrink a live catalogue
   * (the reported 1,516 → 1,406). The current form value already holds the
   * discovered and user-adopted rows, so the import unions by model id instead:
   * current rows keep their fields, and a legacy row the current list lacks is
   * appended. An empty current list imports the legacy list unchanged.
   */
  private preservePopulatedModels(ns: string, values: unknown): unknown {
    if (ns !== 'llm-pi-ai' || !isPlainObject(values) || !isPlainObject(values.providers)) return values
    const current = this.describe().find(row => row.ns === ns)?.value
    if (!isPlainObject(current) || !isPlainObject(current.providers)) return values
    const providers: Record<string, unknown> = {}
    for (const [id, legacy] of Object.entries(values.providers)) {
      providers[id] = mergeModelList(legacy, current.providers[id])
    }
    return { ...values, providers }
  }

  /** Apply one legacy section (or one entry of it), recording a visible rejection instead of aborting the import. */
  private async importOne(
    ns: string,
    section: string,
    values: unknown,
    rejections: ImportRejection[],
    entry?: string,
  ): Promise<void> {
    try {
      await this.update(ns, this.preservePopulatedModels(ns, values ?? {}) as object)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      rejections.push({ section, ns, ...(entry === undefined ? {} : { entry }), error: message })
      this.ownerContext.logger.warn(
        'settings: %s%s of %s was not imported into entry %s: %s',
        section,
        entry === undefined ? '' : `.${entry}`,
        'settings.yaml.imported',
        ns,
        message,
      )
    }
  }

  /** Register the calling plugin instance's page policy without changing its Config.
   * @param presentation Automatic-page policy for this instance; `auto` defaults to true.
   * @param owner Plugin instance the policy belongs to; defaults to the calling fiber.
   * @returns Disposer; register it with the calling plugin's effects.
   * @throws If this instance already has a registered policy.
   */
  configure(presentation: { auto?: boolean }, owner: Fiber = this.ctx.fiber): () => void {
    const fiber = owner.ctx.fiber
    if (this.presentations.has(fiber)) throw new Error('Settings presentation is already configured for this plugin instance')
    const policy = { ...presentation }
    this.presentations.set(fiber, policy)
    this.invalidate()
    return () => {
      if (this.presentations.get(fiber) !== policy) return
      this.presentations.delete(fiber)
      this.invalidate()
    }
  }

  /**
   * Compact change signature for one entry's raw inputs. Serializing a
   * multi-hundred-kilobyte model catalogue on every describe is pure overhead:
   * the config object identity only moves when the configuration moved, and a
   * replaced-but-equal object keeps its revision after one deep comparison.
   */
  private configSignature(entry: Entry, schema: z): string {
    const uid = entry.fiber?.uid ?? -1
    const config = entry.options.config ?? {}
    const previous = this.rawInputs.get(entry.id)
    if (previous !== undefined && previous.uid === uid && previous.schema === schema) {
      if (previous.config === config) return previous.signature
      if (isDeepStrictEqual(previous.config, config)) {
        previous.config = config
        return previous.signature
      }
    }
    const signature = String(this.signatureSerial++)
    this.rawInputs.set(entry.id, { uid, schema, config, signature })
    return signature
  }

  /** Cached editable form for a Config schema; undefined when it has no live fields. */
  private formOf(schema: z): z | undefined {
    if (this.forms.has(schema)) return this.forms.get(schema)
    const form = volatileForm(schema)
    this.forms.set(schema, form)
    return form
  }

  /** Cached serialization of a derived form schema. */
  private formJsonOf(form: z): unknown {
    const cached = this.formJson.get(form)
    if (cached !== undefined) return cached
    const json = form.toJSON()
    this.formJson.set(form, json)
    return json
  }

  private invalidate(): void {
    this.generation += 1
    if (this.scheduled || this.closed) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      if (this.closed || this.ownerContext.fiber.state !== FiberState.ACTIVE) return
      try { this.describe() } catch (error) { this.ownerContext.logger.error(error) }
    })
  }

  /** Whether the active profile accepts form edits. */
  get writable(): boolean { return true }
  /** Current profile patch shown by the native configuration editor. */
  get documentPath(): string { return this.ownerContext.configEditor.documentPath }
  /** Locate the profile patch for native editing.
   * @returns The existing profile patch path.
   */
  prepareDocument(): Promise<string> { return Promise.resolve(this.documentPath) }

  /** Read active plugin schemas and their live values.
   * @param options Redaction required for remote callers.
   * @returns Forms keyed by unique profile entry ids.
   */
  describe(options?: SettingsDescribeOptions): SettingsDescriptor[] {
    return this.describeInner(options)
  }

  private describeInner(options?: SettingsDescribeOptions): SettingsDescriptor[] {
    const withRedaction = options?.redactSecrets === true
    const entryKey = this.entrySignature()
    const cached = this.described
    if (cached !== undefined && cached.generation === this.generation && cached.entryKey === entryKey) {
      const hit = withRedaction ? cached.redacted : cached.raw
      if (hit !== undefined) return [...hit]
    }
    let changed = false
    const active = new Set<string>()
    const rawDescriptors: SettingsDescriptor[] = []
    const redactedDescriptors: SettingsDescriptor[] = []
    for (const { entry, inherited, override } of this.ownerContext.configEditor.configuration({ detach: false })) {
      const schema = this.schema(entry)
      if (schema === undefined || entry.fiber === undefined
        || entry.fiber.runtime === null || entry.fiber.state !== FiberState.ACTIVE) continue
      const form = this.formOf(schema)
      if (form === undefined) continue
      active.add(entry.id)
      const raw = this.configSignature(entry, schema)
      const autoGenerate = this.presentations.get(entry.fiber.ctx.fiber)?.auto ?? true
      const previous = this.revisions.get(entry.id)
      const revision = previous === undefined ? 0 : previous.revision + Number(previous.raw !== raw)
      this.revisions.set(entry.id, { raw, revision, ns: entry.options.id as SettingsNamespace, autoGenerate })
      if (previous?.raw !== raw || previous.autoGenerate !== autoGenerate) {
        changed = true
        this.ownerContext.emit('settings/document-updated', entry.options.id as SettingsNamespace, revision)
      }
      // Project the descriptor set once per changed namespace. A write changes
      // one namespace, and every other row's schema walk, inherited
      // interpolation, and redaction would repeat work whose inputs are
      // unchanged — including the multi-hundred-kilobyte model catalogue.
      const projected = this.projections.get(entry.id)
      let rawDescriptor: SettingsDescriptor
      let redactedDescriptor: SettingsDescriptor
      if (projected !== undefined && projected.raw === raw && projected.autoGenerate === autoGenerate) {
        rawDescriptor = { ...projected.rawDescriptor, revision }
        redactedDescriptor = { ...projected.redactedDescriptor, revision }
      } else {
        const value = projectForm(form, plainConfig(entry.fiber.effectiveConfig))
        // Inherited layers omit profile fields, so only interpolate and validate them, without the running fiber's config hooks.
        const resolved: unknown = interpolate(entry.fiber.ctx, inherited)
        const base = projectForm(form, plainConfig(inheritedConfig(entry.fiber.runtime, resolved)))
        const user = projectForm(form, override)
        const redacted = redactSecrets(form as z<never>, value)
        rawDescriptor = {
          autoGenerate,
          ns: entry.options.id as SettingsNamespace, schema: this.formJsonOf(form), revision, applies: 'live' as const,
          value, base, user,
        }
        redactedDescriptor = {
          ...rawDescriptor,
          value: redacted.value,
          base: redactSecrets(form as z<never>, base).value,
          user: redactSecrets(form as z<never>, user).value,
          secrets: redacted.secrets,
        }
        this.projections.set(entry.id, { raw, autoGenerate, rawDescriptor, redactedDescriptor })
      }
      rawDescriptors.push(rawDescriptor)
      redactedDescriptors.push(redactedDescriptor)
    }
    for (const [id, previous] of this.revisions) {
      if (active.has(id) || previous.raw === undefined) continue
      changed = true
      const revision = previous.revision + 1
      this.revisions.set(id, { ...previous, raw: undefined, revision })
      this.projections.delete(id)
      this.ownerContext.emit('settings/document-updated', previous.ns, revision)
    }
    if (changed) this.generation += 1
    this.described = {
      generation: this.generation,
      entryKey,
      redacted: redactedDescriptors,
      raw: rawDescriptors,
    }
    return [...withRedaction ? redactedDescriptors : rawDescriptors]
  }

  /**
   * Project one namespace from the same cached generation `describe()` serves.
   * Readers that consume one namespace use this instead of projecting the whole
   * set, so a narrow read stays correct while costing one row.
   * @param ns - profile entry id.
   * @param options - redaction required for remote callers.
   * @returns the namespace's descriptor, or undefined when no active entry carries it.
   */
  describeNamespace(ns: string, options?: SettingsDescribeOptions): SettingsDescriptor | undefined {
    return this.describe(options).find(row => row.ns === ns)
  }

  /**
   * Publish one derived artifact beside the configuration document. Artifacts
   * never enter `describe()`, so a publish costs no document revision, profile
   * write, Loader reload, or forwarded settings event; clients read them
   * through the Remote `describeArtifact` method. The revision is derived from
   * the serialized value, so a republish of the same value keeps it — the basis
   * for revision-aware reads — and a client's held revision stays meaningful
   * across a host restart.
   * @param key - artifact name, e.g. `catalogRules.resolved`.
   * @param value - JSON-serializable value; stored detached from the caller's copy.
   * @returns the artifact revision after the publish.
   */
  publishArtifact(key: string, value: unknown): number {
    if (key.length === 0) throw new TypeError('settings artifact key must not be empty')
    const serialized = JSON.stringify(value)
    if (serialized === undefined) throw new TypeError(`settings artifact "${key}" is not JSON-serializable`)
    const revision = artifactRevisionOf(serialized)
    this.artifacts.set(key, { revision, value: JSON.parse(serialized) as unknown })
    return revision
  }

  /**
   * Read one published artifact.
   * @param key - artifact name.
   * @returns the current value and revision, or undefined when never published.
   */
  readArtifact(key: string): SettingsArtifact | undefined {
    const artifact = this.artifacts.get(key)
    return artifact === undefined ? undefined : { revision: artifact.revision, value: artifact.value }
  }

  /** Active-entry identities and lifecycle states; a change invalidates cached projections. */
  private entrySignature(): string {
    // Sort by id: `entries()` order comes from the loader's live fibers and can
    // differ between reads while the set is unchanged. An order-sensitive
    // signature then misses the projection cache every call, so each settings
    // read re-composes and clones the whole profile (the 2.6 boot regression).
    return this.ownerContext.configEditor.entries()
      .map(entry => `${entry.options.id}:${String(entry.fiber?.uid)}:${String(entry.fiber?.state)}`)
      .sort()
      .join('|')
  }

  /** Merge editable fields into an entry's config.
   * @param ns Profile entry id.
   * @param patch Fields to merge.
   * @param expectedRevision Revision returned by describe.
   */
  async update(ns: string, patch: object, expectedRevision?: number): Promise<void> {
    const input = cloneJsonShaped(patch)
    await this.write(ns, current => mergeLayers(current, input) as Record<string, unknown>, expectedRevision)
  }

  /** Reset all live fields, then set the supplied fields; ordinary config is preserved.
   * @param ns Profile entry id.
   * @param section Complete form values.
   * @param expectedRevision Revision returned by describe.
   */
  async replace(ns: string, section: object, expectedRevision?: number): Promise<void> {
    const input = cloneJsonShaped(section)
    await this.write(ns, (_current, base) => mergeLayers(base, input) as Record<string, unknown>, expectedRevision)
  }

  /** Apply field edits without restating redacted secrets; unsetting an array index removes its element.
   * @param ns Profile entry id.
   * @param ops Ordered form edits.
   * @param expectedRevision Revision returned by describe.
   */
  async mutate(ns: string, ops: readonly SettingsPathOp[], expectedRevision?: number): Promise<void> {
    await this.write(ns, (current, base, schema) => ops.reduce((value, op) => {
      if (op.op === 'set') return applyPathOp(value, op, schema)
      const parent = op.path.slice(0, -1).reduce<unknown>((node, key) => member(node, key), value)
      if (Array.isArray(parent)) return applyPathOp(value, op, schema)
      const inherited = op.path.reduce<unknown>((node, key) => member(node, key, true), base)
      return applyPathOp(value, inherited === undefined ? op : { op: 'set', path: op.path, value: inherited }, schema)
    }, current), expectedRevision, ops.map(op => op.path))
  }

  private async write(
    ns: string,
    change: (current: Record<string, unknown>, base: Record<string, unknown>, schema: z) => Record<string, unknown>,
    expected?: number, paths: readonly (readonly string[])[] = [], settled = false,
  ): Promise<void> {
    const entry = this.ownerContext.configEditor.entries().find(row => row.options.id === ns)
    if (entry === undefined) throw new Error(`No configurable plugin entry "${ns}"`)
    // A plugin's apply may write settings for a sibling entry that is already
    // ACTIVE (for example a roles/capabilities mirror into another plugin).
    // Applying that write live reloads the profile tree while the boot Loader
    // is still waiting on the writer's own apply: a deadlock the target-entry
    // check below cannot see. Defer every boot-time write until the launcher
    // commits readiness and resolve the caller now; the retry re-reads current
    // state after boot and takes the normal active-entry path.
    if (!settled && this.afterReadiness(ns, () => {
      void this.write(ns, change, undefined, paths, true).catch((error: unknown) => {
        this.ownerContext.logger.warn(
          'settings: deferred boot write to "%s" failed: %s', ns,
          error instanceof Error ? error.message : String(error),
        )
      })
    })) return
    // A plugin may persist its own config from inside its `apply`. Its fiber is
    // not ACTIVE yet, and the live-update path below resolves through that same
    // fiber, so awaiting it here would deadlock the apply on itself. Queue the
    // write for after the apply settles and resolve the caller now (the change
    // is still applied); the idempotent row edit makes the deferred write safe.
    if (entry.fiber !== undefined && entry.fiber.state !== FiberState.ACTIVE) {
      this.queueAfterSettle(ns, change, paths)
      return
    }
    const schema = this.schema(entry)
    if (schema === undefined) throw new Error(`No configurable plugin entry "${ns}"`)
    const form = volatileForm(schema)
    if (form === undefined) throw new Error(`Plugin entry "${ns}" has no volatile fields`)
    for (const path of paths) {
      if (path.length && !isVolatilePath(schema, path)) throw new Error(`Config field "${path.join('.')}" is not volatile`)
    }
    await this.ownerContext.configEditor.edit(entry, (raw, inherited) => {
      const descriptor = this.describe().find(row => row.ns === ns)
      if (descriptor === undefined) throw new Error(`Plugin entry "${ns}" is no longer configurable`)
      if (expected !== undefined && descriptor.revision !== expected) {
        throw new SettingsConflictError(ns as SettingsNamespace, expected, descriptor.revision)
      }
      const current = projectForm(form, raw) as Record<string, unknown>
      const base = projectForm(form, inherited) as Record<string, unknown>
      const next = cloneJsonShaped(change(current, base, schema))
      const validatePaths = (value: Record<string, unknown>, node: z, path: string[] = []): void => {
        for (const [key, child] of Object.entries(value)) {
          const target = [...path, key]
          if (isVolatilePath(schema, target)) continue
          const fields = node.dict as Record<string, z>
          const field = Object.hasOwn(fields, key) ? fields[key] : undefined
          if (isPlainObject(child) && field !== undefined) validatePaths(child, field, target)
          else throw new Error(`Config field "${target.join('.')}" is not volatile`)
        }
      }
      validatePaths(next, form)
      const strip = (value: Record<string, unknown>, node: z, path: string[] = []): Record<string, unknown> => {
        if (isVolatilePath(schema, path)) return {}
        const result = { ...value }
        for (const [key, field] of Object.entries(node.dict as Record<string, z>)) {
          const target = [...path, key]
          if (isVolatilePath(schema, target)) Reflect.deleteProperty(result, key)
          else if (isPlainObject(result[key])) result[key] = strip(result[key], field, target)
        }
        return result
      }
      return mergeLayers(strip(raw, form), next) as Record<string, unknown>
    }, { live: true })
    // A live update applies the row without a profile reload, so nothing else
    // moves the descriptor generation: do it here before projecting the write.
    this.generation += 1
    this.describe()
  }

  /**
   * Defer a write while the launcher has not yet committed application
   * readiness. Returns true when the write was scheduled for later; false when
   * the host is ready already (or exposes no readiness signal).
   * @param ns - target profile entry id, for logging.
   * @param run - callback that re-issues the write once ready.
   * @returns whether the caller should return without applying the write now.
   */
  private afterReadiness(ns: string, run: () => void): boolean {
    const ready = this.ownerContext.get('appReady') as { onReady?: (listener: () => void) => () => void } | undefined
    if (ready?.onReady === undefined) return false
    let synchronous = true
    let committed = false
    const deferred: { run?: () => void } = {}
    const dispose = ready.onReady(() => {
      committed = true
      if (!synchronous) deferred.run?.()
    })
    synchronous = false
    if (committed) { dispose(); return false }
    deferred.run = () => {
      dispose()
      this.ownerContext.logger.info('settings: applying the boot-time write to "%s" after application readiness', ns)
      run()
    }
    return true
  }

  /** Run a settings write after the target plugin's activation settles. */
  private queueAfterSettle(
    ns: string,
    change: (current: Record<string, unknown>, base: Record<string, unknown>, schema: z) => Record<string, unknown>,
    paths: readonly (readonly string[])[],
  ): void {
    const deadline = Date.now() + 60_000
    const wait = (): void => {
      const entry = this.ownerContext.configEditor.entries().find(row => row.options.id === ns)
      if (entry === undefined) return
      if (entry.fiber !== undefined && entry.fiber.state !== FiberState.ACTIVE) {
        if (Date.now() >= deadline) {
          this.ownerContext.logger.warn(`settings: "${ns}" did not activate within the deferred-write window; its settings write was dropped`)
          return
        }
        const timer = setTimeout(wait, 10)
        timer.unref?.()
        return
      }
      // The caller may be a plugin's apply, so the deferred write is unawaited;
      // it re-reads the entry and applies the same row edit once the fiber is live.
      void this.write(ns, change, undefined, paths).catch((error: unknown) => {
        this.ownerContext.logger.warn(`settings: deferred write to "${ns}" failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
    wait()
  }

  private schema(entry: Entry): z | undefined {
    const schema = entry.fiber?.runtime?.Config
    return schema !== undefined && 'toJSON' in schema ? schema as z : undefined
  }
}

export default SettingsForms
