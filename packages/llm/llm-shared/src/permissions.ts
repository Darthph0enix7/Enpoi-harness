/**
 * Owner-side model permission and daily usage stores.
 *
 * Permissions are bound to one grant, stick, and machine id and name exact
 * provider and model pairs. The files are written atomically with mode 0600.
 * A damaged file fails closed: every read and write throws and the file is
 * never overwritten. Mutations commit memory only after the write succeeds.
 *
 * @module @deepseek-ai/dsh-llm-shared/permissions
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { ModelPermission, SetModelPermissionInput } from './protocol.ts'

/** Maximum length of a permission id, grant id, stick id, machine id, provider, or model. */
const MAX_ID_LENGTH = 256

/** Optional write seam for tests. */
export type StoreWrite = (path: string, content: string) => Promise<void>

/** The permission file could not be read or validated. */
export class ModelPermissionStoreError extends Error {
  /**
   * @param message - why the file could not be used.
   * @param options - optional cause.
   */
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ModelPermissionStoreError'
  }
}

/** Options for {@link ModelPermissionStore}. */
export interface ModelPermissionStoreOptions {
  /** Path of the permissions JSON file. */
  readonly path: string
  /** Clock; default `Date.now`. */
  readonly now?: () => number
  /** Write seam; defaults to atomic 0600 replacement. */
  readonly write?: StoreWrite
}

/** Options for {@link ModelUsageStore}. */
export interface ModelUsageStoreOptions {
  /** Path of the daily usage JSON file. */
  readonly path: string
  /** Write seam; defaults to atomic 0600 replacement. */
  readonly write?: StoreWrite
}

interface PermissionDocument {
  readonly version: 1
  readonly permissions: readonly ModelPermission[]
}

interface UsageEntry {
  readonly permissionId: string
  readonly day: string
  readonly tokens: number
}

interface UsageDocument {
  readonly version: 1
  readonly usage: readonly UsageEntry[]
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

function idField(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_ID_LENGTH) {
    throw new Error(`${label} is out of range`)
  }
  if (/[\u0000-\u001f\u007f]/u.test(value)) throw new Error(`${label} contains control characters`)
  return value
}

function machineIdField(value: unknown, label: string): string | null {
  if (value === null) return null
  return idField(value, label)
}

function dailyLimitField(value: unknown, label: string): number | null | undefined {
  if (value === undefined || value === null) return value
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer or null`)
  }
  return value
}

function parsePermission(value: unknown, label: string): ModelPermission {
  if (!isRecord(value)) throw new Error(`${label} must be an object`)
  exactKeys(value, ['id', 'grantId', 'stickId', 'machineId', 'provider', 'model', 'createdAt'], ['dailyTokenLimit'], label)
  if (typeof value.createdAt !== 'number' || !Number.isSafeInteger(value.createdAt) || value.createdAt < 0) {
    throw new Error(`${label}.createdAt is out of range`)
  }
  const dailyTokenLimit = dailyLimitField(value.dailyTokenLimit, `${label}.dailyTokenLimit`)
  return {
    id: idField(value.id, `${label}.id`),
    grantId: idField(value.grantId, `${label}.grantId`),
    stickId: idField(value.stickId, `${label}.stickId`),
    machineId: machineIdField(value.machineId, `${label}.machineId`),
    provider: idField(value.provider, `${label}.provider`),
    model: idField(value.model, `${label}.model`),
    ...dailyTokenLimit === undefined ? {} : { dailyTokenLimit },
    createdAt: value.createdAt,
  }
}

/**
 * Validate one permission input.
 * @param input - candidate input.
 * @returns the validated input.
 */
export function validatePermissionInput(input: SetModelPermissionInput): SetModelPermissionInput {
  if (!isRecord(input)) throw new Error('permission input must be an object')
  const dailyTokenLimit = dailyLimitField(input.dailyTokenLimit, 'permission.dailyTokenLimit')
  return {
    grantId: idField(input.grantId, 'permission.grantId'),
    stickId: idField(input.stickId, 'permission.stickId'),
    machineId: machineIdField(input.machineId, 'permission.machineId'),
    provider: idField(input.provider, 'permission.provider'),
    model: idField(input.model, 'permission.model'),
    ...dailyTokenLimit === undefined ? {} : { dailyTokenLimit },
  }
}

function defaultWrite(path: string, content: string): Promise<void> {
  return writeFileAtomic(path, content, { mode: 0o600, dirMode: 0o700 })
}

/** Runs changes one after another; a failed change does not stop the next. */
function serialQueue(): <T>(change: () => Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve()
  return (change) => {
    const run = last.then(change, change)
    last = run.catch(() => undefined)
    return run
  }
}

function permissionKey(grantId: string, model: string): string {
  return `${grantId}\u0000${model}`
}

/**
 * Owner-side model permission store.
 */
export class ModelPermissionStore {
  private readonly path: string
  private readonly now: () => number
  private readonly write: StoreWrite
  private permissions: ModelPermission[] = []
  private readonly enqueue = serialQueue()
  private loaded = false
  private loadError: Error | undefined

  /**
   * @param options - file path, clock, and write seam.
   */
  constructor(options: ModelPermissionStoreOptions) {
    this.path = options.path
    this.now = options.now ?? Date.now
    this.write = options.write ?? defaultWrite
  }

  /** Load and validate the persisted permissions; idempotent. A failed load stays failed. */
  load(): void {
    if (this.loadError !== undefined) throw this.loadError
    if (this.loaded) return
    try {
      let raw: string
      try {
        raw = readFileSync(this.path, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          this.loaded = true
          return
        }
        throw error
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        throw new Error(`model permission store ${this.path} is not valid JSON`)
      }
      if (!isRecord(parsed)) throw new Error(`model permission store ${this.path} must be an object`)
      exactKeys(parsed, ['version', 'permissions'], [], 'model permission store')
      if (parsed.version !== 1 || !Array.isArray(parsed.permissions)) {
        throw new Error(`model permission store ${this.path} must be {version: 1, permissions: [...]}`)
      }
      const permissions: ModelPermission[] = []
      const ids = new Set<string>()
      const models = new Map<string, string>()
      for (const [index, entry] of parsed.permissions.entries()) {
        const permission = parsePermission(entry, `model permission store.permissions[${String(index)}]`)
        if (ids.has(permission.id)) throw new Error('model permission store has a duplicate permission id')
        ids.add(permission.id)
        const key = permissionKey(permission.grantId, permission.model)
        const provider = models.get(key)
        if (provider !== undefined) {
          throw new Error(`model permission store has two permissions for grant ${permission.grantId} and model ${permission.model}`)
        }
        models.set(key, permission.provider)
        permissions.push(permission)
      }
      this.permissions = permissions
      this.loaded = true
    } catch (error) {
      this.loadError = error instanceof ModelPermissionStoreError
        ? error
        : new ModelPermissionStoreError(error instanceof Error ? error.message : String(error), { cause: error })
      throw this.loadError
    }
  }

  /**
   * Every stored permission.
   * @returns detached permissions.
   */
  list(): readonly ModelPermission[] {
    this.load()
    return this.permissions.map(permission => ({ ...permission }))
  }

  /**
   * Create or update one permission for an exact grant, stick, machine, provider, and model.
   * @param input - permission fields.
   * @returns the stored permission.
   */
  async set(input: SetModelPermissionInput): Promise<ModelPermission> {
    this.load()
    const validated = validatePermissionInput(input)
    return await this.enqueue(async () => {
      const existing = this.permissions.find(permission =>
        permission.grantId === validated.grantId
        && permission.stickId === validated.stickId
        && permission.machineId === validated.machineId
        && permission.provider === validated.provider
        && permission.model === validated.model)
      const conflict = this.permissions.find(permission =>
        permission.grantId === validated.grantId
        && permission.model === validated.model
        && permission.provider !== validated.provider)
      if (conflict !== undefined) {
        throw new Error(`model ${validated.model} is already permitted for grant ${validated.grantId} through provider ${conflict.provider}`)
      }
      const next: ModelPermission = existing === undefined
        ? {
          id: randomUUID(),
          grantId: validated.grantId,
          stickId: validated.stickId,
          machineId: validated.machineId,
          provider: validated.provider,
          model: validated.model,
          ...validated.dailyTokenLimit === undefined ? {} : { dailyTokenLimit: validated.dailyTokenLimit },
          createdAt: this.now(),
        }
        : {
          ...existing,
          ...validated.dailyTokenLimit === undefined ? {} : { dailyTokenLimit: validated.dailyTokenLimit },
        }
      const nextPermissions = existing === undefined
        ? [...this.permissions, next]
        : this.permissions.map(permission => permission.id === existing.id ? next : permission)
      await this.persist(nextPermissions)
      this.permissions = nextPermissions
      return { ...next }
    })
  }

  /**
   * Remove one permission by id.
   * @param id - permission id.
   * @returns true when a permission was removed.
   */
  async remove(id: string): Promise<boolean> {
    this.load()
    return await this.enqueue(async () => {
      const existing = this.permissions.find(permission => permission.id === id)
      if (existing === undefined) return false
      const nextPermissions = this.permissions.filter(permission => permission.id !== id)
      await this.persist(nextPermissions)
      this.permissions = nextPermissions
      return true
    })
  }

  /**
   * Remove several permissions in one write.
   * @param ids - permission ids.
   * @returns the removed permissions.
   */
  async removeMany(ids: readonly string[]): Promise<readonly ModelPermission[]> {
    this.load()
    return await this.enqueue(async () => {
      const wanted = new Set(ids)
      const removed = this.permissions.filter(permission => wanted.has(permission.id))
      if (removed.length === 0) return []
      const nextPermissions = this.permissions.filter(permission => !wanted.has(permission.id))
      await this.persist(nextPermissions)
      this.permissions = nextPermissions
      return removed.map(permission => ({ ...permission }))
    })
  }

  private async persist(permissions: readonly ModelPermission[]): Promise<void> {
    const document: PermissionDocument = { version: 1, permissions }
    await this.write(this.path, `${JSON.stringify(document, undefined, 2)}\n`)
  }
}

function parseUsageEntry(value: unknown, label: string): UsageEntry {
  if (!isRecord(value)) throw new Error(`${label} must be an object`)
  exactKeys(value, ['permissionId', 'day', 'tokens'], [], label)
  const permissionId = idField(value.permissionId, `${label}.permissionId`)
  if (typeof value.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value.day)) {
    throw new Error(`${label}.day is invalid`)
  }
  if (typeof value.tokens !== 'number' || !Number.isSafeInteger(value.tokens) || value.tokens < 0) {
    throw new Error(`${label}.tokens is out of range`)
  }
  return { permissionId, day: value.day, tokens: value.tokens }
}

/**
 * Owner-side daily token usage store. A damaged file fails closed and is never
 * overwritten.
 */
export class ModelUsageStore {
  private readonly path: string
  private readonly write: StoreWrite
  private entries: UsageEntry[] = []
  private readonly enqueue = serialQueue()
  private loaded = false
  private loadError: Error | undefined

  /**
   * @param options - file path and write seam.
   */
  constructor(options: ModelUsageStoreOptions) {
    this.path = options.path
    this.write = options.write ?? defaultWrite
  }

  /** Load and validate the persisted usage; idempotent. A failed load stays failed. */
  load(): void {
    if (this.loadError !== undefined) throw this.loadError
    if (this.loaded) return
    try {
      let raw: string
      try {
        raw = readFileSync(this.path, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          this.loaded = true
          return
        }
        throw error
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        throw new Error(`model usage store ${this.path} is not valid JSON`)
      }
      if (!isRecord(parsed)) throw new Error(`model usage store ${this.path} must be an object`)
      exactKeys(parsed, ['version', 'usage'], [], 'model usage store')
      if (parsed.version !== 1 || !Array.isArray(parsed.usage)) {
        throw new Error(`model usage store ${this.path} must be {version: 1, usage: [...]}`)
      }
      const entries: UsageEntry[] = []
      const ids = new Set<string>()
      for (const [index, entry] of parsed.usage.entries()) {
        const parsedEntry = parseUsageEntry(entry, `model usage store.usage[${String(index)}]`)
        if (ids.has(parsedEntry.permissionId)) throw new Error('model usage store has a duplicate permission id')
        ids.add(parsedEntry.permissionId)
        entries.push(parsedEntry)
      }
      this.entries = entries
      this.loaded = true
    } catch (error) {
      this.loadError = error instanceof Error ? error : new Error(String(error))
      throw this.loadError
    }
  }

  /**
   * Tokens counted for one permission on one day.
   * @param permissionId - permission id.
   * @param day - UTC day key.
   * @returns counted tokens, or 0 when the day differs or no entry exists.
   */
  get(permissionId: string, day: string): number {
    this.load()
    const entry = this.entries.find(item => item.permissionId === permissionId)
    return entry?.day === day ? entry.tokens : 0
  }

  /**
   * Add tokens for one permission on one day and persist the new count.
   * @param permissionId - permission id.
   * @param day - UTC day key.
   * @param tokens - tokens to add.
   * @returns the new count for that permission and day.
   */
  async add(permissionId: string, day: string, tokens: number): Promise<number> {
    this.load()
    if (!Number.isSafeInteger(tokens) || tokens < 0) throw new Error('usage tokens must be a non-negative safe integer')
    return await this.enqueue(async () => {
      const existing = this.entries.find(item => item.permissionId === permissionId)
      const total = (existing?.day === day ? existing.tokens : 0) + tokens
      const nextEntries = [
        ...this.entries.filter(item => item.permissionId !== permissionId && item.day === day),
        { permissionId, day, tokens: total },
      ]
      await this.persist(nextEntries)
      this.entries = nextEntries
      return total
    })
  }

  /**
   * Remove one permission's usage.
   * @param permissionId - permission id.
   */
  async remove(permissionId: string): Promise<void> {
    this.load()
    await this.enqueue(async () => {
      const nextEntries = this.entries.filter(item => item.permissionId !== permissionId)
      if (nextEntries.length === this.entries.length) return
      await this.persist(nextEntries)
      this.entries = nextEntries
    })
  }

  private async persist(entries: readonly UsageEntry[]): Promise<void> {
    const document: UsageDocument = { version: 1, usage: entries }
    await this.write(this.path, `${JSON.stringify(document, undefined, 2)}\n`)
  }
}
