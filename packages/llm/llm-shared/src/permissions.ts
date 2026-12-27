/**
 * Owner-side model permission store.
 *
 * Permissions are bound to one stick and one machine id and name exact
 * provider and model pairs. The file is written atomically with mode 0600.
 * A damaged file fails closed: every read and write throws and the file is
 * never overwritten.
 *
 * @module @deepseek-ai/dsh-llm-shared/permissions
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { ModelPermission, SetModelPermissionInput } from './protocol.ts'

/** Maximum length of a permission id, stick id, machine id, provider, or model. */
const MAX_ID_LENGTH = 256

/** Options for {@link ModelPermissionStore}. */
export interface ModelPermissionStoreOptions {
  /** Path of the permissions JSON file. */
  readonly path: string
  /** Clock; default `Date.now`. */
  readonly now?: () => number
}

interface PermissionDocument {
  readonly version: 1
  readonly permissions: readonly ModelPermission[]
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
  exactKeys(value, ['id', 'stickId', 'machineId', 'provider', 'model', 'createdAt'], ['dailyTokenLimit'], label)
  if (typeof value.createdAt !== 'number' || !Number.isSafeInteger(value.createdAt) || value.createdAt < 0) {
    throw new Error(`${label}.createdAt is out of range`)
  }
  const dailyTokenLimit = dailyLimitField(value.dailyTokenLimit, `${label}.dailyTokenLimit`)
  return {
    id: idField(value.id, `${label}.id`),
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
    stickId: idField(input.stickId, 'permission.stickId'),
    machineId: machineIdField(input.machineId, 'permission.machineId'),
    provider: idField(input.provider, 'permission.provider'),
    model: idField(input.model, 'permission.model'),
    ...dailyTokenLimit === undefined ? {} : { dailyTokenLimit },
  }
}

/**
 * Owner-side model permission store.
 */
export class ModelPermissionStore {
  private readonly path: string
  private readonly now: () => number
  private permissions: ModelPermission[] = []
  private writeChain: Promise<void> = Promise.resolve()
  private loaded = false
  private loadError: Error | undefined

  /**
   * @param options - file path and clock.
   */
  constructor(options: ModelPermissionStoreOptions) {
    this.path = options.path
    this.now = options.now ?? Date.now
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
      for (const [index, entry] of parsed.permissions.entries()) {
        const permission = parsePermission(entry, `model permission store.permissions[${String(index)}]`)
        if (ids.has(permission.id)) throw new Error('model permission store has a duplicate permission id')
        ids.add(permission.id)
        permissions.push(permission)
      }
      this.permissions = permissions
      this.loaded = true
    } catch (error) {
      this.loadError = error instanceof Error ? error : new Error(String(error))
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
   * Create or update one permission for an exact stick, machine, provider, and model.
   * @param input - permission fields.
   * @returns the stored permission.
   */
  async set(input: SetModelPermissionInput): Promise<ModelPermission> {
    this.load()
    const validated = validatePermissionInput(input)
    const existing = this.permissions.find(permission =>
      permission.stickId === validated.stickId
      && permission.machineId === validated.machineId
      && permission.provider === validated.provider
      && permission.model === validated.model)
    const next: ModelPermission = existing === undefined
      ? {
        id: randomUUID(),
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
    this.permissions = existing === undefined
      ? [...this.permissions, next]
      : this.permissions.map(permission => permission.id === existing.id ? next : permission)
    await this.persist()
    return { ...next }
  }

  /**
   * Remove one permission by id.
   * @param id - permission id.
   * @returns true when a permission was removed.
   */
  async remove(id: string): Promise<boolean> {
    this.load()
    const existing = this.permissions.find(permission => permission.id === id)
    if (existing === undefined) return false
    this.permissions = this.permissions.filter(permission => permission.id !== id)
    await this.persist()
    return true
  }

  /**
   * Remove several permissions in one write.
   * @param ids - permission ids.
   * @returns the removed permissions.
   */
  async removeMany(ids: readonly string[]): Promise<readonly ModelPermission[]> {
    this.load()
    const wanted = new Set(ids)
    const removed = this.permissions.filter(permission => wanted.has(permission.id))
    if (removed.length === 0) return []
    this.permissions = this.permissions.filter(permission => !wanted.has(permission.id))
    await this.persist()
    return removed.map(permission => ({ ...permission }))
  }

  private persist(): Promise<void> {
    const document: PermissionDocument = { version: 1, permissions: this.permissions }
    const content = `${JSON.stringify(document, undefined, 2)}\n`
    const run = async (): Promise<void> => {
      await writeFileAtomic(this.path, content, { mode: 0o600, dirMode: 0o700 })
    }
    const chained = this.writeChain.then(run, run)
    this.writeChain = chained.catch(() => undefined)
    return chained
  }
}
