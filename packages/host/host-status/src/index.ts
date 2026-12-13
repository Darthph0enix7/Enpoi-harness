/**
 * Plugin-registerable host status (`ctx.hostStatus`).
 *
 * A plugin contributes one status provider for its own lifetime. Providers are
 * aggregated on the `hostStatus.list` Remote and in an out-of-process snapshot
 * under `$DSH_HOME/status/host-status.json`, which `dsh doctor` reads. One
 * failing or slow provider never hides another.
 *
 * @module @deepseek-ai/dsh-host-status
 */

import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { HostStatusFields, HostStatusProvider, HostStatusRow, HostStatusSnapshot, HostStatusValue } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    hostStatus: HostStatusService
  }
}

/** Plugin configuration. */
export interface Config {
  /** Bound on one provider read (default 5000). */
  providerTimeoutMs?: number
  /** Snapshot refresh interval (default 30000); 0 disables periodic writes. */
  refreshIntervalMs?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Keep only JSON-safe values at the durable/Remote boundary. */
function jsonValue(value: unknown): HostStatusValue | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (Array.isArray(value)) return value.map(jsonValue).filter((item): item is HostStatusValue => item !== undefined)
  if (isRecord(value)) return jsonFields(value)
  return undefined
}

/** Project one provider value into a JSON-safe field map. */
function jsonFields(value: unknown): HostStatusFields {
  if (!isRecord(value)) {
    const scalar = jsonValue(value)
    return { value: scalar ?? null }
  }
  const out: Record<string, HostStatusValue> = {}
  for (const [key, item] of Object.entries(value)) {
    const safe = jsonValue(item)
    if (safe !== undefined) out[key] = safe
  }
  return out
}

/** Aggregate plugin status providers and publish the host status surfaces. */
export class HostStatusService extends TypertRemoteService {
  static Config: z<Config> = z.object({
    providerTimeoutMs: z.natural().default(5_000),
    refreshIntervalMs: z.natural().default(30_000),
  })

  private readonly providers: HostStatusProvider[] = []
  private refreshing: Promise<HostStatusRow[]> | undefined

  constructor(ctx: Context, public config: Config) {
    super(ctx, 'hostStatus')
  }

  protected async [Service.init](): Promise<void> {
    const interval = this.config.refreshIntervalMs ?? 30_000
    if (interval > 0) {
      const timer = setInterval(() => { void this.refresh() }, interval)
      timer.unref?.()
      this.ctx.effect(() => () => clearInterval(timer), 'hostStatus: refresh')
    }
    this.ctx.effect(() => () => this.writeSnapshot([]), 'hostStatus: clear snapshot')
  }

  /**
   * Contribute one provider for the caller's lifetime.
   * `ctx.effect(() => ctx.hostStatus.register(spec))` owns the disposal.
   * @param provider - the status provider.
   * @returns an idempotent disposer.
   */
  register(provider: HostStatusProvider): () => void {
    if (provider.id.trim() === '') throw new TypeError('host status provider id must not be empty')
    if (this.providers.some(existing => existing.id === provider.id && existing.source === provider.source)) {
      throw new Error(`host status provider "${provider.id}" is already registered by "${provider.source}"`)
    }
    this.providers.push(provider)
    void this.refresh()
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const index = this.providers.indexOf(provider)
      if (index >= 0) this.providers.splice(index, 1)
      void this.refresh()
    }
  }

  /**
   * Read every provider, isolating failures and timeouts.
   * @returns one row per provider in registration order.
   */
  @Remote('list')
  async list(): Promise<HostStatusRow[]> {
    return await this.collect()
  }

  private async collect(): Promise<HostStatusRow[]> {
    const timeout = this.config.providerTimeoutMs ?? 5_000
    return await Promise.all(this.providers.map(async (provider): Promise<HostStatusRow> => {
      const observedAt = new Date().toISOString()
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const status = await Promise.race([
          Promise.resolve().then(() => provider.status()),
          new Promise<Record<string, unknown>>((_resolve, reject) => {
            timer = setTimeout(() => { reject(new Error('status provider timed out')) }, timeout)
            timer.unref?.()
          }),
        ])
        return {
          id: provider.id,
          label: provider.label,
          source: provider.source,
          state: 'ok',
          observedAt,
          status: jsonFields(status),
        }
      } catch (error) {
        return {
          id: provider.id,
          label: provider.label,
          source: provider.source,
          state: 'error',
          observedAt,
          error: error instanceof Error ? error.message : String(error),
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }))
  }

  private async refresh(): Promise<HostStatusRow[]> {
    this.refreshing ??= this.collect().then((rows) => {
      this.writeSnapshot(rows)
      return rows
    }).finally(() => { this.refreshing = undefined })
    return await this.refreshing
  }

  private snapshotPath(): string {
    return process.env['DSH_HOST_STATUS_FILE'] ?? dshHomePath('status', 'host-status.json')
  }

  private writeSnapshot(providers: readonly HostStatusRow[]): void {
    const path = this.snapshotPath()
    const document: HostStatusSnapshot = {
      version: 1,
      observedAt: new Date().toISOString(),
      providers,
    }
    try {
      mkdirSync(dirname(path), { recursive: true })
      const temporary = `${path}.tmp`
      writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`)
      renameSync(temporary, path)
    } catch {
      // A snapshot write is best-effort: an unwritable home must not fail the
      // in-process status surface or the providers it aggregates.
    }
  }
}

export default HostStatusService
