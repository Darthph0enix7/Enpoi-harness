/**
 * Owner-side sharing password, try counter, and shared-model configuration.
 *
 * The password is stored as a scrypt hash with a random salt in a 0600 file and
 * is never returned by any method. The try counter is per stick and survives a
 * restart. The shared-model configuration is data-driven: the shipped default
 * matches a model family, never a provider or model id.
 *
 * @module @deepseek-ai/dsh-llm-shared/sharing
 */

import { randomBytes, scrypt as scryptCallback, timingSafeEqual, type ScryptOptions } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { promisify } from 'node:util'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { OfferableModel, SharedModelInfo } from './protocol.ts'

const scrypt = promisify(scryptCallback) as (
  password: string | Buffer, salt: string | Buffer, keylen: number, options: ScryptOptions,
) => Promise<Buffer>

/** Minimum sharing password length. */
export const MIN_SHARING_PASSWORD_LENGTH = 8

/** Maximum sharing password length. */
export const MAX_SHARING_PASSWORD_LENGTH = 1024

/** Wrong tries before sharing is locked for one stick. */
export const MAX_SHARING_TRIES = 5

/** scrypt parameters used for new hashes. */
const SCRYPT_N = 16_384
const SCRYPT_R = 8
const SCRYPT_P = 1
const SCRYPT_KEYLEN = 32
const SCRYPT_MAXMEM = 64 * 1024 * 1024

/** Optional write seam for tests. */
export type SharingWrite = (path: string, content: string) => Promise<void>

function defaultWrite(path: string, content: string): Promise<void> {
  return writeFileAtomic(path, content, { mode: 0o600, dirMode: 0o700 })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[], label: string): void {
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`${label} has unknown field ${key}`)
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) throw new Error(`${label} is missing field ${key}`)
  }
}

function base64Field(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) {
    throw new Error(`${label} is out of range`)
  }
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) throw new Error(`${label} is not base64url`)
  return value
}

function positiveIntField(value: unknown, label: string, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`${label} is out of range`)
  }
  return value
}

interface PasswordRecord {
  readonly version: 1
  readonly salt: string
  readonly hash: string
  readonly n: number
  readonly r: number
  readonly p: number
  readonly keylen: number
}

function parsePasswordRecord(value: unknown): PasswordRecord {
  if (!isRecord(value)) throw new Error('sharing password file must be an object')
  exactKeys(value, ['version', 'salt', 'hash', 'n', 'r', 'p', 'keylen'], [], 'sharing password file')
  if (value.version !== 1) throw new Error('sharing password file version must be 1')
  return {
    version: 1,
    salt: base64Field(value.salt, 'sharing password file.salt'),
    hash: base64Field(value.hash, 'sharing password file.hash'),
    n: positiveIntField(value.n, 'sharing password file.n', 1 << 20),
    r: positiveIntField(value.r, 'sharing password file.r', 64),
    p: positiveIntField(value.p, 'sharing password file.p', 16),
    keylen: positiveIntField(value.keylen, 'sharing password file.keylen', 128),
  }
}

/** Options for {@link SharingPasswordStore}. */
export interface SharingPasswordStoreOptions {
  /** Path of the password hash file. */
  readonly path: string
  /** Write seam; defaults to atomic 0600 replacement. */
  readonly write?: SharingWrite
}

/**
 * Owner-side sharing password store. The hash never leaves this object.
 */
export class SharingPasswordStore {
  private readonly path: string
  private readonly write: SharingWrite
  private record: PasswordRecord | undefined
  private loaded = false
  private generation = 0
  private damaged = false

  /**
   * @param options - file path and write seam.
   */
  constructor(options: SharingPasswordStoreOptions) {
    this.path = options.path
    this.write = options.write ?? defaultWrite
  }

  /** Whether a usable password is stored. */
  get configured(): boolean {
    this.load()
    return this.record !== undefined
  }

  /** Whether the stored file could not be read. */
  get isDamaged(): boolean {
    this.load()
    return this.damaged
  }

  /** Monotonic change counter; a password change or removal increments it. */
  get currentGeneration(): number {
    return this.generation
  }

  /** Load the stored hash; idempotent. A damaged file counts as not configured. */
  load(): void {
    if (this.loaded) return
    this.loaded = true
    try {
      const raw = readFileSync(this.path, 'utf8')
      this.record = parsePasswordRecord(JSON.parse(raw))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      this.damaged = true
      this.record = undefined
    }
  }

  /**
   * Set or replace the sharing password. Ends nothing by itself; the caller
   * ends leases after this resolves.
   * @param password - new password, at least 8 characters.
   */
  async set(password: string): Promise<void> {
    this.load()
    if (typeof password !== 'string') throw new Error('sharing password must be a string')
    if (password.length < MIN_SHARING_PASSWORD_LENGTH) {
      throw new Error(`sharing password must be at least ${String(MIN_SHARING_PASSWORD_LENGTH)} characters`)
    }
    if (password.length > MAX_SHARING_PASSWORD_LENGTH) {
      throw new Error(`sharing password must be at most ${String(MAX_SHARING_PASSWORD_LENGTH)} characters`)
    }
    const salt = randomBytes(16)
    const derived = await scrypt(password, salt, SCRYPT_KEYLEN, {
      N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM,
    })
    const record: PasswordRecord = {
      version: 1,
      salt: salt.toString('base64url'),
      hash: derived.toString('base64url'),
      n: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      keylen: SCRYPT_KEYLEN,
    }
    await this.write(this.path, `${JSON.stringify(record, undefined, 2)}\n`)
    this.record = record
    this.damaged = false
    this.generation += 1
  }

  /** Remove the sharing password; rejects when the stored hash could not be deleted. */
  async remove(): Promise<void> {
    this.load()
    await rm(this.path, { force: true })
    this.record = undefined
    this.damaged = false
    this.generation += 1
  }

  /**
   * Verify a password against the stored hash in constant time.
   * @param password - candidate password.
   * @returns true when it matches.
   */
  async verify(password: string): Promise<boolean> {
    this.load()
    const record = this.record
    if (record === undefined) return false
    if (typeof password !== 'string' || password.length === 0 || password.length > MAX_SHARING_PASSWORD_LENGTH) return false
    const salt = Buffer.from(record.salt, 'base64url')
    const expected = Buffer.from(record.hash, 'base64url')
    if (expected.byteLength !== record.keylen) return false
    let derived: Buffer
    try {
      derived = await scrypt(password, salt, record.keylen, {
        N: record.n, r: record.r, p: record.p, maxmem: SCRYPT_MAXMEM,
      })
    } catch {
      return false
    }
    if (derived.byteLength !== expected.byteLength) return false
    return timingSafeEqual(derived, expected)
  }

  /**
   * Snapshot the configuration and generation before an expensive hash.
   * @returns whether a password is set and the current generation.
   */
  snapshot(): { readonly configured: boolean; readonly generation: number } {
    this.load()
    return { configured: this.record !== undefined, generation: this.generation }
  }

  /**
   * Whether the password is still the same one that was snapshotted.
   * @param generation - generation from {@link snapshot}.
   * @returns true when the password is still set and unchanged.
   */
  isCurrent(generation: number): boolean {
    this.load()
    return this.record !== undefined && this.generation === generation
  }
}

interface TryEntry {
  readonly tries: number
  readonly locked: boolean
}

interface TriesDocument {
  readonly version: 1
  readonly sticks: Readonly<Record<string, TryEntry>>
}

/** Per-stick try state. */
export interface SharingTryState {
  readonly tries: number
  readonly locked: boolean
  readonly triesLeft: number
}

function parseTryEntry(value: unknown, label: string): TryEntry {
  if (!isRecord(value)) throw new Error(`${label} must be an object`)
  exactKeys(value, ['tries', 'locked'], [], label)
  if (typeof value.tries !== 'number' || !Number.isSafeInteger(value.tries) || value.tries < 0 || value.tries > MAX_SHARING_TRIES) {
    throw new Error(`${label}.tries is out of range`)
  }
  if (typeof value.locked !== 'boolean') throw new Error(`${label}.locked must be a boolean`)
  return { tries: value.tries, locked: value.locked }
}

/** Options for {@link SharingTriesStore}. */
export interface SharingTriesStoreOptions {
  /** Path of the try counter file. */
  readonly path: string
  /** Write seam; defaults to atomic 0600 replacement. */
  readonly write?: SharingWrite
}

/**
 * Per-stick wrong-password counter that survives a restart.
 */
export class SharingTriesStore {
  private readonly path: string
  private readonly write: SharingWrite
  private entries = new Map<string, TryEntry>()
  private loaded = false
  private damaged = false
  private queue: Promise<unknown> = Promise.resolve()
  /** Sticks refused while the file is damaged, so the owner can see and unlock them. */
  private readonly refused = new Set<string>()

  /**
   * @param options - file path and write seam.
   */
  constructor(options: SharingTriesStoreOptions) {
    this.path = options.path
    this.write = options.write ?? defaultWrite
  }

  /** Whether the stored file could not be read; a damaged file locks every stick. */
  get isDamaged(): boolean {
    this.load()
    return this.damaged
  }

  /** Load the stored counters; idempotent. */
  load(): void {
    if (this.loaded) return
    this.loaded = true
    try {
      const raw = readFileSync(this.path, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (!isRecord(parsed)) throw new Error('sharing tries file must be an object')
      exactKeys(parsed, ['version', 'sticks'], [], 'sharing tries file')
      if (parsed.version !== 1 || !isRecord(parsed.sticks)) throw new Error('sharing tries file is invalid')
      for (const [stickId, entry] of Object.entries(parsed.sticks)) {
        if (stickId.length === 0 || stickId.length > 256) throw new Error('sharing tries file has an invalid stick id')
        this.entries.set(stickId, parseTryEntry(entry, `sharing tries file.sticks.${stickId}`))
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      this.damaged = true
      this.entries.clear()
    }
  }

  /**
   * Read one stick's try state.
   * @param stickId - stick device id.
   * @returns tries, locked flag, and tries left.
   */
  get(stickId: string): SharingTryState {
    this.load()
    if (this.damaged) {
      this.refused.add(stickId)
      return { tries: MAX_SHARING_TRIES, locked: true, triesLeft: 0 }
    }
    const entry = this.entries.get(stickId)
    const tries = entry?.tries ?? 0
    const locked = entry?.locked === true || tries >= MAX_SHARING_TRIES
    return { tries, locked, triesLeft: Math.max(0, MAX_SHARING_TRIES - tries) }
  }

  /**
   * Record one wrong password for a stick and persist the new count.
   * @param stickId - stick device id.
   * @returns the new state; a failed write locks the stick.
   */
  async recordFailure(stickId: string): Promise<SharingTryState> {
    this.load()
    return await this.enqueue(async () => {
      const current = this.get(stickId)
      const tries = Math.min(MAX_SHARING_TRIES, current.tries + 1)
      const locked = current.locked || tries >= MAX_SHARING_TRIES
      const next = new Map(this.entries)
      next.set(stickId, { tries, locked })
      try {
        await this.persist(next)
        this.entries = next
      } catch {
        // Fail closed: a counter that cannot be saved locks the stick.
        next.set(stickId, { tries, locked: true })
        this.entries = next
        return { tries, locked: true, triesLeft: 0 }
      }
      return { tries, locked, triesLeft: Math.max(0, MAX_SHARING_TRIES - tries) }
    })
  }

  /**
   * Reset a stick's counter after a correct password or an owner unlock. A
   * damaged file is replaced. Rejects when the change could not be saved.
   * @param stickId - stick device id.
   */
  async reset(stickId: string): Promise<void> {
    this.load()
    await this.enqueue(async () => {
      const current = this.entries.get(stickId)
      if (!this.damaged && (current === undefined || (current.tries === 0 && !current.locked))) return
      const next = new Map(this.entries)
      next.delete(stickId)
      await this.persist(next)
      this.entries = next
      this.damaged = false
      this.refused.clear()
    })
  }

  /**
   * Every stick with a non-zero counter or a lock.
   * @returns locked and partially tried sticks.
   */
  list(): readonly { readonly stickId: string; readonly tries: number; readonly locked: boolean }[] {
    this.load()
    if (this.damaged) return [...this.refused].map(stickId => ({ stickId, tries: MAX_SHARING_TRIES, locked: true }))
    return [...this.entries.entries()]
      .filter(([, entry]) => entry.tries > 0 || entry.locked)
      .map(([stickId, entry]) => ({ stickId, tries: entry.tries, locked: entry.locked }))
      .sort((left, right) => left.stickId.localeCompare(right.stickId))
  }

  private enqueue<T>(change: () => Promise<T>): Promise<T> {
    const run = this.queue.then(change, change)
    this.queue = run.catch(() => undefined)
    return run
  }

  private async persist(entries: ReadonlyMap<string, TryEntry>): Promise<void> {
    const sticks: Record<string, TryEntry> = {}
    for (const [stickId, entry] of entries) sticks[stickId] = entry
    const document: TriesDocument = { version: 1, sticks }
    await this.write(this.path, `${JSON.stringify(document, undefined, 2)}\n`)
  }
}

/** Data-driven default selector for shared models. */
export type SharingDefaultSelector =
  | { readonly kind: 'none' }
  | { readonly kind: 'family'; readonly family: string }
  | { readonly kind: 'model'; readonly provider: string; readonly model: string }

/** One explicitly shared provider/model pair. */
export interface SharedModelRef {
  readonly provider: string
  readonly model: string
}

/** Stored sharing configuration. */
export interface SharingConfig {
  readonly default: SharingDefaultSelector
  readonly models: readonly SharedModelRef[]
}

/** Shipped default: match a model family, never a provider or model id. */
export const DEFAULT_SHARING_SELECTOR: SharingDefaultSelector = { kind: 'family', family: 'deepseek' }

function textField(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > max) throw new Error(`${label} is out of range`)
  if (/[\u0000-\u001f\u007f]/u.test(value)) throw new Error(`${label} contains control characters`)
  return value
}

/**
 * Validate a default selector.
 * @param value - candidate selector.
 * @returns the validated selector.
 */
export function validateSharingSelector(value: unknown): SharingDefaultSelector {
  if (!isRecord(value)) throw new Error('sharing default selector must be an object')
  const kind = value.kind
  if (kind === 'none') {
    exactKeys(value, ['kind'], [], 'sharing default selector')
    return { kind: 'none' }
  }
  if (kind === 'family') {
    exactKeys(value, ['kind', 'family'], [], 'sharing default selector')
    return { kind: 'family', family: textField(value.family, 'sharing default selector.family', 64) }
  }
  if (kind === 'model') {
    exactKeys(value, ['kind', 'provider', 'model'], [], 'sharing default selector')
    return {
      kind: 'model',
      provider: textField(value.provider, 'sharing default selector.provider', 256),
      model: textField(value.model, 'sharing default selector.model', 256),
    }
  }
  throw new Error('sharing default selector.kind must be none, family, or model')
}

/**
 * Validate an explicit shared-model list.
 * @param value - candidate list.
 * @returns the validated list.
 */
export function validateSharedModels(value: unknown): readonly SharedModelRef[] {
  if (!Array.isArray(value) || value.length > 64) throw new Error('shared models must be an array of at most 64 entries')
  const seen = new Set<string>()
  const models: SharedModelRef[] = []
  for (const [index, entry] of value.entries()) {
    if (!isRecord(entry)) throw new Error(`shared models[${String(index)}] must be an object`)
    exactKeys(entry, ['provider', 'model'], [], `shared models[${String(index)}]`)
    const provider = textField(entry.provider, `shared models[${String(index)}].provider`, 256)
    const model = textField(entry.model, `shared models[${String(index)}].model`, 256)
    const key = `${provider}\u0000${model}`
    if (seen.has(key)) continue
    seen.add(key)
    models.push({ provider, model })
  }
  return models
}

/** Options for {@link SharingConfigStore}. */
export interface SharingConfigStoreOptions {
  /** Path of the sharing configuration file. */
  readonly path: string
  /** Write seam; defaults to atomic 0600 replacement. */
  readonly write?: SharingWrite
}

/**
 * Owner-side shared-model configuration store.
 */
export class SharingConfigStore {
  private readonly path: string
  private readonly write: SharingWrite
  private config: SharingConfig = { default: DEFAULT_SHARING_SELECTOR, models: [] }
  private loaded = false
  private damaged = false

  /**
   * @param options - file path and write seam.
   */
  constructor(options: SharingConfigStoreOptions) {
    this.path = options.path
    this.write = options.write ?? defaultWrite
  }

  /** Whether the stored file could not be read; a damaged file falls back to the shipped default. */
  get isDamaged(): boolean {
    this.load()
    return this.damaged
  }

  /** Load the stored configuration; idempotent. */
  load(): void {
    if (this.loaded) return
    this.loaded = true
    try {
      const raw = readFileSync(this.path, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (!isRecord(parsed)) throw new Error('sharing config file must be an object')
      exactKeys(parsed, ['version', 'default', 'models'], [], 'sharing config file')
      if (parsed.version !== 1) throw new Error('sharing config file version must be 1')
      this.config = {
        default: validateSharingSelector(parsed.default),
        models: validateSharedModels(parsed.models),
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      this.damaged = true
      this.config = { default: DEFAULT_SHARING_SELECTOR, models: [] }
    }
  }

  /** Current configuration. */
  get(): SharingConfig {
    this.load()
    return { default: { ...this.config.default }, models: this.config.models.map(model => ({ ...model })) }
  }

  /**
   * Replace the default selector.
   * @param selector - data-driven selector.
   */
  async setDefault(selector: SharingDefaultSelector): Promise<void> {
    this.load()
    const validated = validateSharingSelector(selector)
    const next: SharingConfig = { default: validated, models: this.config.models }
    await this.persist(next)
    this.config = next
    this.damaged = false
  }

  /**
   * Replace the explicit shared-model list.
   * @param models - provider/model pairs.
   */
  async setModels(models: readonly SharedModelRef[]): Promise<void> {
    this.load()
    const validated = validateSharedModels(models)
    const next: SharingConfig = { default: this.config.default, models: validated }
    await this.persist(next)
    this.config = next
    this.damaged = false
  }

  private async persist(config: SharingConfig): Promise<void> {
    const document = { version: 1, default: config.default, models: config.models }
    await this.write(this.path, `${JSON.stringify(document, undefined, 2)}\n`)
  }
}

/** One model resolved for a lease, with its server-side provider route. */
export interface ResolvedLeaseModel {
  readonly provider: string
  readonly model: string
  readonly info: SharedModelInfo
}

/**
 * Build the public model info for one offerable model.
 * @param model - offerable model from the server catalogue.
 * @returns the public info without provider configuration.
 */
export function sharedModelInfoFromOfferable(model: OfferableModel): SharedModelInfo {
  return {
    id: model.model,
    name: model.name,
    ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
    ...model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens },
    ...model.reasoning === undefined ? {} : { reasoning: model.reasoning },
    ...model.images === undefined ? {} : { images: model.images },
    ...model.tools === undefined ? {} : { tools: model.tools },
    ...model.reasoningEfforts === undefined ? {} : { reasoningEfforts: model.reasoningEfforts },
    ...model.defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort: model.defaultReasoningEffort },
  }
}

/**
 * Resolve the shared models for a lease from the server's own catalogue.
 * Explicit models come first, then the data-driven default. Models that are
 * not in the catalogue are skipped. Duplicate model ids keep the first route.
 * @param config - sharing configuration.
 * @param offerable - models the server can offer.
 * @returns resolved models with their provider routes.
 */
export function resolveLeaseModels(
  config: SharingConfig,
  offerable: readonly OfferableModel[],
): readonly ResolvedLeaseModel[] {
  const byKey = new Map<string, OfferableModel>()
  for (const model of offerable) byKey.set(`${model.provider}\u0000${model.model}`, model)
  const chosen: OfferableModel[] = []
  const seenIds = new Set<string>()
  const add = (model: OfferableModel | undefined): void => {
    if (model === undefined || seenIds.has(model.model)) return
    seenIds.add(model.model)
    chosen.push(model)
  }
  for (const ref of config.models) add(byKey.get(`${ref.provider}\u0000${ref.model}`))
  const selector = config.default
  if (selector.kind === 'model') {
    add(byKey.get(`${selector.provider}\u0000${selector.model}`))
  } else if (selector.kind === 'family') {
    const family = selector.family.toLowerCase()
    const matches = offerable
      .filter(model => model.model.toLowerCase().includes(family) || model.name.toLowerCase().includes(family))
      .sort((left, right) => left.provider.localeCompare(right.provider) || left.model.localeCompare(right.model))
    add(matches[0])
  }
  return chosen
    .map(model => ({ provider: model.provider, model: model.model, info: sharedModelInfoFromOfferable(model) }))
    .sort((left, right) => left.model.localeCompare(right.model))
}
