/**
 * `ctx.embedder` — host Cordis service for the context embedding sidecar.
 *
 * The service owns tier resolution, the model download manager and one
 * long-lived child process. It never sits on a turn's critical path: callers
 * use `embedOptional` and get `undefined` when the model is off, warming,
 * downloading or in a circuit-open state.
 *
 * @module @deepseek-ai/dsh-embedder
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import {
  SHIPPED_MODELS,
  catalogIndex,
  mergeCatalog,
  modelDirectoryName,
  type ModelManifest,
} from './catalog.ts'
import { downloadModel, gcModels, modelDirectory, type DownloadResult } from './download.ts'
import { embeddingsRoot, probeHardware, type HardwareInfo } from './hardware.ts'
import type { Int8Vector } from './quantize.ts'
import { resolveThreads, resolveTier, type EmbeddingTier, type TierDecision, type TierPolicy } from './tier.ts'
import { SidecarSupervisor, type EmbedderState, type EmbedderStatus } from './supervisor.ts'
import {
  DEFAULT_PRESSURE_POLICY,
  decideBulkIndex,
  decideLoad,
  readHostPressure,
  type HostPressure,
  type PressurePolicy,
} from './pressure.ts'
import type { EmbedKind, SidecarModel } from './protocol.ts'

/** Embedding settings (`context.embeddings.*`). */
export interface Config {
  /** Master switch; false is the same as tier `off`. */
  enabled?: boolean
  /** `auto`, `off`, a tier name, or a catalog model id. */
  model?: string
  /** Output dimensions; `auto` uses the tier/model value (MRL truncation). */
  dims?: number | 'auto'
  /** ONNX intra-op threads; `auto` = 2 on >= 8 logical CPUs else 1. */
  threads?: number | 'auto'
  /** Tier override; `auto` resolves from hardware. */
  tier?: 'auto' | EmbeddingTier
  /** Kill the sidecar after this many idle seconds (0 keeps it warm). */
  idleUnloadSec?: number
  /** Per-batch request timeout in milliseconds. */
  requestTimeoutMs?: number
  /** RSS ceiling in MB; `auto` = 2x the model's measured peak plus `rssGraceMB`. */
  maxRssMB?: number | 'auto'
  /** Headroom above the ceiling that absorbs a full-length batch's transient spike. */
  rssGraceMB?: number
  /** Allow bulk indexing while a model turn streams. */
  indexDuringTurns?: boolean
  /** Available RAM must exceed `expectedRssMB * this` before a cold load. */
  ramLoadMultiplier?: number
  /** Defer bulk indexing when `load1 / cores` exceeds this ratio. */
  maxLoadRatio?: number
  /** Defer bulk indexing while the device runs on battery. */
  deferBulkOnBattery?: boolean
  /** Consecutive low-RAM watchdog ticks before an early unload (default 3). */
  pressureUnloadTicks?: number
  /** HF-compatible mirror base URL. */
  mirror?: string | null
  /** Batch size sent to the sidecar (the spec caps it at 16). */
  batchSize?: number
  /** ONNX CPU memory arena; disabled by default (W47 bulk throughput). */
  arena?: boolean
  /** Download a missing model on first use (install never downloads). */
  download?: boolean
  /** User model entries/overrides merged over the shipped catalog; null removes an entry. */
  models?: Record<string, Partial<ModelManifest> | null>
  /** Partial tier-policy override. */
  tierPolicy?: Partial<TierPolicy> & {
    /** Per-tier model bindings to override. */
    tiers?: Partial<TierPolicy['tiers']>
  }
  /** Absolute embeddings root; defaults to `$DSH_HOME/context/models/embeddings`. */
  modelRoot?: string
}

/** Resolved service settings. */
export interface EmbedderSettings {
  enabled: boolean
  model: string
  dims: number | 'auto'
  threads: number | 'auto'
  tier: 'auto' | EmbeddingTier
  idleUnloadSec: number
  requestTimeoutMs: number
  maxRssMB: number | 'auto'
  rssGraceMB: number
  indexDuringTurns: boolean
  ramLoadMultiplier: number
  maxLoadRatio: number
  deferBulkOnBattery: boolean
  pressureUnloadTicks: number
  mirror: string | null
  batchSize: number
  arena: boolean
  download: boolean
  models: Record<string, Partial<ModelManifest> | null>
  tierPolicy: (Partial<TierPolicy> & { tiers?: Partial<TierPolicy['tiers']> }) | undefined
  modelRoot: string | undefined
}

/** Service-level preparation result. */
export interface EmbedderPreparation {
  hardware: HardwareInfo
  decision: TierDecision
  catalog: ModelManifest[]
  downloaded?: DownloadResult
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Context embedding sidecar and its model catalog. */
    embedder: EmbedderService
  }
}

/** Stable Cordis plugin name. */
export const name = 'embedder'

/** Host embedding service, registered as `ctx.embedder`. */
export class EmbedderService extends Service {

  static Config: z<Config> = z.object({
    enabled: z.boolean().default(true),
    model: z.string().default('auto'),
    dims: z.union([z.number().step(1).min(1), z.const('auto')]).default('auto'),
    threads: z.union([z.number().step(1).min(1), z.const('auto')]).default('auto'),
    tier: z.union([z.const('auto'), z.const('off'), z.const('light'), z.const('standard'), z.const('quality')]).default('auto'),
    idleUnloadSec: z.number().min(0).default(300),
    requestTimeoutMs: z.number().min(1).default(15_000),
    maxRssMB: z.union([z.number().step(1).min(1), z.const('auto')]).default('auto'),
    rssGraceMB: z.number().min(0).default(512),
    indexDuringTurns: z.boolean().default(false),
    ramLoadMultiplier: z.number().min(1).default(2),
    maxLoadRatio: z.number().min(0).max(10).default(0.8),
    deferBulkOnBattery: z.boolean().default(true),
    pressureUnloadTicks: z.number().step(1).min(1).default(3),
    mirror: z.union([z.string(), z.const(null)]).default(null),
    batchSize: z.number().step(1).min(1).max(16).default(16),
    arena: z.boolean().default(false),
    download: z.boolean().default(true),
    models: z.dict(z.any()).default({}),
    tierPolicy: z.any(),
    modelRoot: z.string(),
  })

  private readonly settings: EmbedderSettings
  private readonly modelReferenceProviders: Array<() => Promise<ReadonlySet<string>>> = []
  private supervisor: SidecarSupervisor | undefined
  private preparationPromise: Promise<EmbedderPreparation> | undefined
  private prepared: EmbedderPreparation | undefined
  private lastError: string | undefined
  /** True while a model download/verify pass runs before the sidecar spawns. */
  private preparing = false

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'embedder')
    this.settings = {
      enabled: config.enabled ?? true,
      model: config.model ?? 'auto',
      dims: config.dims ?? 'auto',
      threads: config.threads ?? 'auto',
      tier: config.tier ?? 'auto',
      idleUnloadSec: config.idleUnloadSec ?? 300,
      requestTimeoutMs: config.requestTimeoutMs ?? 15_000,
      maxRssMB: config.maxRssMB ?? 'auto',
      rssGraceMB: config.rssGraceMB ?? 512,
      indexDuringTurns: config.indexDuringTurns ?? false,
      ramLoadMultiplier: config.ramLoadMultiplier ?? 2,
      maxLoadRatio: config.maxLoadRatio ?? 0.8,
      deferBulkOnBattery: config.deferBulkOnBattery ?? true,
      pressureUnloadTicks: config.pressureUnloadTicks ?? 3,
      mirror: config.mirror ?? null,
      batchSize: Math.min(16, Math.max(1, Math.floor(config.batchSize ?? 16))),
      arena: config.arena ?? false,
      download: config.download ?? true,
      models: config.models ?? {},
      tierPolicy: config.tierPolicy,
      modelRoot: config.modelRoot,
    }
    ctx.effect(() => () => { this.dispose() })
  }

  /**
   * Shipped catalog with the user's entries applied.
   * @returns the active model catalog.
   */
  catalog(): ModelManifest[] {
    return mergeCatalog(SHIPPED_MODELS, this.settings.models)
  }

  /** Effective resource-pressure policy from the resolved settings. */
  private pressurePolicy(): PressurePolicy {
    return {
      ...DEFAULT_PRESSURE_POLICY,
      ramMultiplier: this.settings.ramLoadMultiplier,
      ramMarginMB: this.settings.rssGraceMB,
      maxLoadRatio: this.settings.maxLoadRatio,
      deferOnBattery: this.settings.deferBulkOnBattery,
    }
  }

  /**
   * Read host pressure and decide whether a cold load is affordable.
   * @param expectedRssMB - the chosen model's expected peak RSS.
   * @returns the decision; a failed probe fails open.
   */
  async loadAllowed(expectedRssMB: number): Promise<{ allow: boolean; reason?: string }> {
    const pressure = await readHostPressure()
    return decideLoad(pressure, expectedRssMB, this.pressurePolicy())
  }

  /**
   * Whether a bulk indexing pass may start now (host idle-ish, not on battery,
   * no streaming turn).
   * @param streaming - whether a model turn is streaming right now.
   * @returns the decision plus the host facts that produced it.
   */
  async bulkIndexAllowed(streaming: boolean): Promise<{ allow: boolean; reason?: string; pressure: HostPressure }> {
    const pressure = await readHostPressure()
    return { ...decideBulkIndex(pressure, streaming, this.pressurePolicy()), pressure }
  }

  /**
   * Add an external keep-set provider (for example the union of project index
   * manifests) consulted before a GC pass deletes a model directory.
   * @param provider - async set of model directory names that must survive.
   * @returns a disposer.
   */
  addModelReference(provider: () => Promise<ReadonlySet<string>>): () => void {
    this.modelReferenceProviders.push(provider)
    return () => {
      const index = this.modelReferenceProviders.indexOf(provider)
      if (index >= 0) this.modelReferenceProviders.splice(index, 1)
    }
  }

  /**
   * Root directory holding model version directories.
   * @returns the absolute embeddings root.
   */
  root(): string {
    return this.settings.modelRoot ?? embeddingsRoot(process.env.DSH_HOME ?? join(homedir(), '.dsh'))
  }

  /**
   * Probe hardware and resolve the tier without downloading or spawning.
   * @returns the hardware facts, resolved decision and active catalog.
   */
  async resolve(): Promise<EmbedderPreparation> {
    if (this.prepared !== undefined) return this.prepared
    this.preparationPromise ??= this.resolveOnce().finally(() => { this.preparationPromise = undefined })
    return await this.preparationPromise
  }

  private async resolveOnce(): Promise<EmbedderPreparation> {
    const hardware = await probeHardware()
    const catalog = this.catalog()
    const decision = resolveTier(hardware, {
      enabled: this.settings.enabled,
      tier: this.settings.tier,
      model: this.settings.model,
      dims: this.settings.dims,
      policy: this.settings.tierPolicy,
      catalog,
    })
    const prepared: EmbedderPreparation = { hardware, decision, catalog }
    this.prepared = prepared
    return prepared
  }

  /**
   * Ensure the chosen model's files exist (downloading when allowed).
   * @returns the prepared decision, with the download result when one ran.
   */
  async prepare(): Promise<EmbedderPreparation> {
    const prepared = await this.resolve()
    if (prepared.decision.tier === 'off' || prepared.decision.modelId === undefined || prepared.decision.artifact === undefined) return prepared
    if (prepared.downloaded !== undefined) return prepared
    const manifest = catalogIndex(prepared.catalog).get(prepared.decision.modelId)
    if (manifest === undefined) return prepared
    if (!this.settings.download) return prepared
    this.preparing = true
    try {
      prepared.downloaded = await downloadModel({
        root: this.root(),
        manifest,
        variant: prepared.decision.artifact,
        mirror: this.settings.mirror,
      })
      const keep = new Set(prepared.catalog.flatMap(model => model.artifacts.map(artifact => modelDirectoryName(model, artifact))))
      for (const provider of this.modelReferenceProviders) {
        try {
          for (const dir of await provider()) keep.add(dir)
        } catch {
          // A failing provider must not make GC more aggressive; keep catalog entries.
        }
      }
      await gcModels(this.root(), keep)
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
    } finally {
      this.preparing = false
    }
    return prepared
  }

  private ensureSupervisor(prepared: EmbedderPreparation): SidecarSupervisor {
    if (this.supervisor !== undefined) return this.supervisor
    const decision = prepared.decision
    if (decision.tier === 'off' || decision.modelId === undefined || decision.artifact === undefined) {
      throw new Error('embeddings are off')
    }
    const manifest = catalogIndex(prepared.catalog).get(decision.modelId)
    if (manifest === undefined) throw new Error(`model ${decision.modelId} is not in the catalog`)
    const variant = decision.artifact
    const dims = decision.dims ?? manifest.dims
    const model: SidecarModel = {
      dir: modelDirectory(this.root(), manifest, variant),
      artifact: variant.files[0]?.path ?? '',
      pooling: manifest.pooling,
      normalize: manifest.normalize,
      dims,
      nativeDims: manifest.dims,
      prompts: manifest.prompts,
      maxTokens: manifest.maxTokens,
      threads: resolveThreads(prepared.hardware, this.settings.threads),
      batchSize: this.settings.batchSize,
      arena: this.settings.arena,
    }
    const maxRssMB = this.settings.maxRssMB === 'auto'
      ? Math.max(512, Math.round(manifest.expectedRssMB * 2)) + this.settings.rssGraceMB
      : this.settings.maxRssMB
    this.supervisor = new SidecarSupervisor({
      entry: fileURLToPath(new URL('./sidecar.js', import.meta.url)),
      modelId: manifest.id,
      tier: decision.tier,
      reason: decision.reason,
      model,
      idleUnloadSec: this.settings.idleUnloadSec,
      requestTimeoutMs: this.settings.requestTimeoutMs,
      maxRssMB,
      rssGraceMB: this.settings.rssGraceMB,
      expectedRssMB: manifest.expectedRssMB,
      pressureUnloadTicks: this.settings.pressureUnloadTicks,
      pressurePolicy: this.pressurePolicy(),
      readPressure: readHostPressure,
      logger: (line) => { this.ctx.logger.warn(line) },
    })
    return this.supervisor
  }

  /**
   * Optional embedding call: never throws, never waits past the request timeout.
   * @param texts - chunk texts to embed.
   * @param kind - query-side or document-side prompt template.
   * @returns quantized vectors, or `undefined` when the embedder is unavailable.
   */
  async embedOptional(texts: readonly string[], kind: EmbedKind = 'doc'): Promise<Int8Vector[] | undefined> {
    try {
      return await this.embed(texts, kind)
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      return undefined
    }
  }

  /**
   * Embedding call that surfaces failures to a caller that opted in.
   * @param texts - chunk texts to embed.
   * @param kind - query-side or document-side prompt template.
   * @returns quantized vectors in input order.
   */
  async embed(texts: readonly string[], kind: EmbedKind = 'doc'): Promise<Int8Vector[]> {
    if (texts.length === 0) return []
    const prepared = await this.prepare()
    if (prepared.decision.tier === 'off') throw new Error(prepared.decision.reason)
    if (this.supervisor?.isReady() !== true) {
      const manifest = catalogIndex(prepared.catalog).get(prepared.decision.modelId ?? '')
      const decision = await this.loadAllowed(manifest?.expectedRssMB ?? 512)
      if (!decision.allow) throw new Error(`embedder deferred: ${decision.reason}`)
    }
    const supervisor = this.ensureSupervisor(prepared)
    // Bulk requests keep the CPU watchdog quiet while legitimate load runs.
    if (texts.length > 1) supervisor.setIndexing(true)
    try {
      return await supervisor.embed(texts, kind)
    } finally {
      if (texts.length > 1) supervisor.setIndexing(false)
    }
  }

  /** Warm the sidecar without an embedding request. */
  async warmup(): Promise<void> {
    const prepared = await this.prepare()
    if (prepared.decision.tier === 'off') return
    if (this.supervisor?.isReady() !== true) {
      const manifest = catalogIndex(prepared.catalog).get(prepared.decision.modelId ?? '')
      const decision = await this.loadAllowed(manifest?.expectedRssMB ?? 512)
      if (!decision.allow) {
        this.lastError = `warmup deferred: ${decision.reason}`
        return
      }
    }
    await this.ensureSupervisor(prepared).ensureStarted()
  }

  /**
   * Mark background indexing so the CPU watchdog stays quiet.
   * @param indexing - whether a bulk indexing pass is running.
   */
  setIndexing(indexing: boolean): void {
    this.supervisor?.setIndexing(indexing)
  }

  /** Kill the child now; the next request reloads it. */
  unload(): void {
    this.supervisor?.unload()
  }

  /**
   * Status for Context Insights and diagnostics.
   * @returns the current lifecycle state and model facts.
   */
  status(): EmbedderStatus {
    if (this.supervisor !== undefined) return this.supervisor.status()
    const decision = this.prepared?.decision
    // A first-use download/verify is real progress; report it instead of `off`.
    const state: EmbedderState = this.preparing ? 'loading' : 'off'
    return {
      state,
      modelId: decision?.modelId,
      tier: decision?.tier,
      reason: decision?.reason,
      crashCount: 0,
      lastError: this.lastError,
      lastCrashReason: this.lastError,
    }
  }

  /** Drop the resolved choice and the child (settings changed). */
  reload(): void {
    this.supervisor?.dispose()
    this.supervisor = undefined
    this.prepared = undefined
  }

  /** Release the child on service disposal. */
  dispose(): void {
    this.supervisor?.dispose()
    this.supervisor = undefined
  }
}

export default EmbedderService

export { SHIPPED_MODELS, catalogIndex, mergeCatalog, modelDirectoryName, selectArtifact } from './catalog.ts'
export type { ArtifactVariant, ModelFile, ModelManifest, Pooling } from './catalog.ts'
export { DownloadError, downloadModel, gcModels, modelDirectory, renameWithRetry, sha256File, verifyModelFile } from './download.ts'
export type { DownloadOptions, DownloadResult } from './download.ts'
export {
  PREBUILT_ORT_PLATFORMS,
  WINDOWS_PROCESSOR_FEATURES,
  embeddingsRoot,
  hasPrebuiltOrt,
  parseCpuinfo,
  parseDf,
  parseMacHardware,
  parseMeminfo,
  parseSysctl,
  parseWindowsCim,
  parseWindowsSimdFeatures,
  probeHardware,
} from './hardware.ts'
export type { HardwareInfo, WindowsCimReport } from './hardware.ts'
export { DEFAULT_TIER_POLICY, mergeTierPolicy, resolveThreads, resolveTier } from './tier.ts'
export type { EmbeddingTier, TierDecision, TierOptions, TierPolicy } from './tier.ts'
export { dequantize, quantizeNormalized, quantizedCosine, truncateAndNormalize } from './quantize.ts'
export type { Int8Vector } from './quantize.ts'
export { CircuitOpenError, EmbedRequestTimeoutError, SidecarExitedError, SidecarSupervisor, createWindowsRssProbe } from './supervisor.ts'
export type { EmbedderChild, EmbedderState, EmbedderStatus, SpawnChild, SupervisorOptions, WindowsRssProbeOptions } from './supervisor.ts'
export type { EmbedKind, SidecarModel, SidecarReply, SidecarRequest } from './protocol.ts'
