/**
 * Index identity (D3 §10.2): a fingerprint over the model, artifact, pooled
 * dimensions, prompt template and chunker version. Vectors are namespaced by
 * the fingerprint; a change re-embeds into a new namespace and swaps
 * atomically.
 *
 * @module @deepseek-ai/dsh-context-recall/manifest
 */

import { createHash } from 'node:crypto'
import type { ModelManifest, ArtifactVariant } from '@deepseek-ai/dsh-embedder'
import type { TierDecision } from '@deepseek-ai/dsh-embedder'

/** Chunker identity; bump when {@link chunkText} boundaries change. */
export const CHUNKER_VERSION = 'v1'

/** The complete, hashed index identity. */
export interface IndexFingerprint {
  readonly modelId: string
  readonly component: 'text'
  readonly revision: string
  readonly artifact: string
  readonly sha256: string
  readonly quant: string
  readonly dims: number
  readonly mrl: boolean
  readonly pooling: 'cls' | 'mean'
  readonly normalize: boolean
  readonly promptTemplate: { readonly query: string; readonly doc: string }
  readonly maxTokens: number
  readonly chunker: string
}

/** Stable JSON with lexicographically sorted object keys. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`
}

/**
 * Build the fingerprint for one resolved model + artifact selection.
 * @param model - catalog manifest.
 * @param variant - chosen artifact variant.
 * @param dims - output dimensions after MRL truncation.
 * @param chunker - chunker version; defaults to {@link CHUNKER_VERSION}.
 * @returns the complete index identity.
 */
export function fingerprintFor(
  model: ModelManifest,
  variant: ArtifactVariant,
  dims: number,
  chunker: string = CHUNKER_VERSION,
): IndexFingerprint {
  const primary = variant.files[0]
  return {
    modelId: model.id,
    component: 'text',
    revision: model.revision,
    artifact: primary?.path ?? '',
    sha256: primary?.sha256 ?? '',
    quant: variant.quant,
    dims,
    mrl: model.mrl.length > 0,
    pooling: model.pooling,
    normalize: model.normalize,
    promptTemplate: { query: model.prompts.query, doc: model.prompts.doc },
    maxTokens: model.maxTokens,
    chunker,
  }
}

/** Build a fingerprint from a resolved tier decision plus its catalog entry. */
export function fingerprintFromDecision(
  decision: TierDecision,
  catalog: readonly ModelManifest[],
  chunker: string = CHUNKER_VERSION,
): IndexFingerprint | undefined {
  if (decision.tier === 'off' || decision.modelId === undefined || decision.artifact === undefined) return undefined
  const model = catalog.find(entry => entry.id === decision.modelId)
  if (model === undefined) return undefined
  return fingerprintFor(model, decision.artifact, decision.dims ?? model.dims, chunker)
}

/**
 * SHA-256 over the canonical fingerprint. This is the vector namespace and the
 * `embedding_vectors.model_key`.
 * @param fingerprint - complete index identity.
 * @returns lower-case hex namespace.
 */
export function fingerprintHash(fingerprint: IndexFingerprint): string {
  return createHash('sha256').update(canonical(fingerprint)).digest('hex')
}
