/**
 * IPC protocol between the host `ctx.embedder` service and the long-lived
 * sidecar process. Requests carry the complete model descriptor so the child
 * needs no configuration; replies carry quantized vectors.
 *
 * @module @deepseek-ai/dsh-embedder/protocol
 */

import { fileURLToPath } from 'node:url'
import type { Int8Vector } from './quantize.ts'
import type { Pooling } from './catalog.ts'

/** Query-side or document-side prompt template. */
export type EmbedKind = 'query' | 'doc'

/** Everything the sidecar needs to load one artifact. */
export interface SidecarModel {
  /** Resolved model directory on disk. */
  dir: string
  /** ONNX artifact path relative to `dir`. */
  artifact: string
  pooling: Pooling
  normalize: boolean
  /** Output dimensions after MRL truncation. */
  dims: number
  /** Native output dimensions of the graph. */
  nativeDims: number
  prompts: { query: string; doc: string }
  maxTokens: number
  threads: number
  batchSize: number
  /** `enableCpuMemArena` / `enableMemPattern`; measured in the T4 bench. */
  arena: boolean
}

/** Host → sidecar messages. */
export type SidecarRequest =
  | { id: number; type: 'init'; model: SidecarModel }
  | { id: number; type: 'embed'; texts: string[]; kind: EmbedKind }
  | { id: number; type: 'ping' }
  | { id: number; type: 'shutdown' }

/** Sidecar → host messages. */
export type SidecarReply =
  | { id: number; type: 'ready'; coldLoadMs: number; modelDir: string }
  | { id: number; type: 'vectors'; vectors: Int8Vector[] }
  | { id: number; type: 'pong' }
  | { id: number; type: 'error'; message: string; code: string }

/** Narrow unknown IPC input to a request envelope. */
export function isSidecarRequest(value: unknown): value is SidecarRequest {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record.id === 'number' && typeof record.type === 'string'
}

/** The sidecar's stable main-module path beside the host entry. */
export function sidecarEntryPath(hostModuleUrl: string): string {
  return fileURLToPath(new URL('./sidecar.js', hostModuleUrl))
}
