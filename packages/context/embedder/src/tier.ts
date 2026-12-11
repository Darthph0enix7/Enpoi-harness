/**
 * Tier policy (D3 §10.3), expressed as data so a deployment can change every
 * threshold and model binding without a code change.
 *
 * @module @deepseek-ai/dsh-embedder/tier
 */

import { selectArtifact, type ArtifactVariant, type ModelManifest } from './catalog.ts'
import { hasPrebuiltOrt, type HardwareInfo } from './hardware.ts'

/** Resolved tiers. `quality` is always an explicit opt-in. */
export type EmbeddingTier = 'off' | 'light' | 'standard' | 'quality'

/** Editable policy table. Shipped values follow the measured T4 bench, not the old estimates. */
export interface TierPolicy {
  /** Below this total RAM, embeddings are off. */
  minRamMB: number
  /** Below this free disk, embeddings are off. */
  minDiskMB: number
  /** At or below this RAM the light tier applies. */
  lightMaxRamMB: number
  /** At or below this many physical cores the light tier applies. */
  lightMaxCores: number
  /** Model ids bound to each tier. */
  tiers: {
    /** Smallest viable tier (also used for x64 without AVX2). */
    light: {
      /** Catalog id the tier runs. */
      modelId: string
      /** Optional output dimensions for this tier. */
      dims?: number
    }
    /** Default tier on a capable CPU. */
    standard: {
      /** Catalog id the tier runs. */
      modelId: string
      /** Optional output dimensions for this tier. */
      dims?: number
    }
    /** Explicit opt-in tier; never selected by `auto`. */
    quality: {
      /** Catalog id the tier runs. */
      modelId: string
      /** Optional output dimensions for this tier. */
      dims?: number
    }
  }
}

/** Shipped policy: Granite is both light and standard; EmbeddingGemma-300m is opt-in quality. */
export const DEFAULT_TIER_POLICY: TierPolicy = {
  minRamMB: 3000,
  minDiskMB: 1024,
  lightMaxRamMB: 8192,
  lightMaxCores: 4,
  tiers: {
    light: { modelId: 'granite-97m-r2' },
    standard: { modelId: 'granite-97m-r2' },
    quality: { modelId: 'embeddinggemma-300m', dims: 256 },
  },
}

/** Settings input the resolver accepts. */
export interface TierOptions {
  /** `context.embeddings.enabled`; default true. */
  enabled?: boolean
  /** `context.embeddings.tier`; `auto` resolves from hardware. */
  tier?: 'auto' | EmbeddingTier
  /** `context.embeddings.model`; `auto` follows the tier, an id pins a catalog entry, `off` disables. */
  model?: string
  /** `context.embeddings.dims`; `auto` uses the tier/model value. */
  dims?: number | 'auto'
  /** Partial policy override (`context.embeddings.tierPolicy`). */
  policy?: (Partial<TierPolicy> & { tiers?: Partial<TierPolicy['tiers']> }) | undefined
  /** Active catalog (shipped + user entries). */
  catalog: readonly ModelManifest[]
}

/** One resolved choice, written to settings and install-state. */
export interface TierDecision {
  tier: EmbeddingTier
  /** Absent when tier is off. */
  modelId?: string
  /** Output dimensions after MRL truncation. */
  dims?: number
  /** Artifact chosen for this CPU; absent when off or unresolved. */
  artifact?: ArtifactVariant
  /** Human-readable why, e.g. "standard: 64 GB RAM, 28 threads, AVX2". */
  reason: string
  /** Measured peak RSS of the model, when known. */
  expectedRssMB?: number
}

/** Merge a partial policy without losing nested tier bindings. */
export function mergeTierPolicy(override: TierOptions['policy']): TierPolicy {
  if (override === undefined) return DEFAULT_TIER_POLICY
  return {
    ...DEFAULT_TIER_POLICY,
    ...override,
    tiers: {
      light: { ...DEFAULT_TIER_POLICY.tiers.light, ...override.tiers?.light },
      standard: { ...DEFAULT_TIER_POLICY.tiers.standard, ...override.tiers?.standard },
      quality: { ...DEFAULT_TIER_POLICY.tiers.quality, ...override.tiers?.quality },
    },
  }
}

function megabytes(value: number): string {
  return `${(value / 1024).toFixed(value >= 10240 ? 0 : 1)} GB`
}

function hasSimd(hardware: HardwareInfo): boolean {
  if (hardware.arch === 'arm64' || hardware.arch === 'aarch64') return true
  return hardware.simd.includes('avx2') && hardware.simd.includes('fma')
}

/**
 * Resolve the tier. Pure: hardware and policy are inputs, nothing is probed or
 * written here.
 */
export function resolveTier(hardware: HardwareInfo, options: TierOptions): TierDecision {
  const policy = mergeTierPolicy(options.policy)
  if (options.enabled === false || options.tier === 'off' || options.model === 'off') {
    return { tier: 'off', reason: 'off: disabled in settings' }
  }
  if (!hasPrebuiltOrt(hardware.os, hardware.arch)) {
    return { tier: 'off', reason: `off: no ONNX Runtime prebuilt for ${hardware.os}-${hardware.arch}` }
  }
  if (hardware.ramTotalMB < policy.minRamMB) {
    return { tier: 'off', reason: `off: ${megabytes(hardware.ramTotalMB)} RAM < ${megabytes(policy.minRamMB)} minimum` }
  }
  if (hardware.diskFreeMB < policy.minDiskMB) {
    return { tier: 'off', reason: `off: ${megabytes(hardware.diskFreeMB)} free disk < ${megabytes(policy.minDiskMB)} minimum` }
  }

  const byId = new Map(options.catalog.map(model => [model.id, model]))
  const requested = options.tier !== undefined && options.tier !== 'auto' ? options.tier : undefined
  const pinned = options.model !== undefined && options.model !== 'auto' ? options.model : undefined

  let tier: EmbeddingTier
  if (requested === 'quality') tier = 'quality'
  else if (pinned !== undefined) {
    tier = pinned === policy.tiers.quality.modelId ? 'quality' : pinned === policy.tiers.light.modelId && (!hasSimd(hardware) || hardware.ramTotalMB <= policy.lightMaxRamMB) ? 'light' : 'standard'
  } else if (requested === 'light') tier = 'light'
  else if (requested === 'standard') tier = 'standard'
  else if (hardware.ramTotalMB <= policy.lightMaxRamMB || hardware.cores <= policy.lightMaxCores || (hardware.arch === 'x64' && !hasSimd(hardware))) tier = 'light'
  else tier = 'standard'

  const binding = policy.tiers[tier]
  const modelId = pinned ?? binding.modelId
  const manifest = byId.get(modelId)
  if (manifest === undefined) {
    return { tier: 'off', reason: `off: model "${modelId}" is not in the catalog` }
  }
  const artifact = selectArtifact(manifest, hardware)
  const wantedDims = options.dims !== undefined && options.dims !== 'auto' ? options.dims : binding.dims ?? manifest.dims
  const dims = manifest.mrl.includes(wantedDims) || wantedDims === manifest.dims ? wantedDims : manifest.dims

  let why: string
  if (tier === 'quality') why = `quality: opt-in ${manifest.label} @ ${dims}d`
  else if (tier === 'light') {
    const cause = hardware.ramTotalMB <= policy.lightMaxRamMB
      ? `${megabytes(hardware.ramTotalMB)} RAM <= ${megabytes(policy.lightMaxRamMB)}`
      : hardware.cores <= policy.lightMaxCores
        ? `${hardware.cores} cores <= ${policy.lightMaxCores}`
        : 'x64 without AVX2+FMA'
    why = `light: ${cause}; ${manifest.label}`
  } else {
    why = `standard: ${megabytes(hardware.ramTotalMB)} RAM, ${hardware.threads} threads${hasSimd(hardware) ? ', AVX2' : ''}; ${manifest.label}`
  }
  return { tier, modelId, dims, artifact, reason: why, expectedRssMB: manifest.expectedRssMB }
}

/** Resolve threads: an explicit number wins; `auto` uses 2 on >=8 logical CPUs, else 1. */
export function resolveThreads(hardware: Pick<HardwareInfo, 'cores'>, requested: number | 'auto' | undefined): number {
  if (typeof requested === 'number' && Number.isFinite(requested) && requested >= 1) return Math.floor(requested)
  return hardware.cores >= 8 ? 2 : 1
}
