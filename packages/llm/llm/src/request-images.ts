/** Retained request-image references and per-occurrence transport budgets. */

import type { AttachmentId, ImageAttachmentRef, RequestImageAttachment } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock, ImageBlock, LlmFailure, LlmImageRequestBudget, RequestMessage } from './types.ts'
import { IMAGE_OFFLOAD_REQUIRED_CODE } from './error.ts'

/** Failure class of one historical image the store can no longer project. */
export type UnavailableRequestImageReason = 'missing' | 'corrupt' | 'unreadable'

/** One retained image reference the store cannot materialise for this request. */
export interface UnavailableRequestImage {
  /** Durable reference whose bytes are unavailable. */
  readonly ref: ImageAttachmentRef
  /** Why the store could not project the reference. */
  readonly reason: UnavailableRequestImageReason
}

/** Stable read-failure codes and the degradation class each maps onto. */
const UNAVAILABLE_ATTACHMENT_CODES: Readonly<Record<string, UnavailableRequestImageReason>> = {
  ATTACHMENT_NOT_FOUND: 'missing',
  ATTACHMENT_CORRUPT: 'corrupt',
  ATTACHMENT_READ_FAILED: 'unreadable',
}

/**
 * Map one attachment read failure onto the degradation reason. Cancellation,
 * a missing attachment service, and an unsupported projection are NOT
 * degraded: they are retried or reported instead of silently replacing bytes.
 * @param error - value thrown by `readImageRequest`.
 * @returns the unavailable reason, or undefined when the failure must propagate.
 */
export function unavailableAttachmentReason(error: unknown): UnavailableRequestImageReason | undefined {
  // Match the stable code by shape instead of importing the attachment
  // package: `@deepseek-ai/dsh-llm` must stay value-free of it so client
  // bundles that inline this package do not inherit a cross-plugin runtime
  // edge (and the duplicate-install code matching still works).
  if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string') return undefined
  return UNAVAILABLE_ATTACHMENT_CODES[error.code]
}

/**
 * Model-visible placeholder replacing one unavailable historical image.
 * Keeping it deterministic means replay and every later request agree.
 * @param ref - durable reference whose bytes are unavailable.
 * @returns one short text block body naming the reference.
 */
export function unavailableAttachmentText(ref: ImageAttachmentRef): string {
  const name = ref.name === undefined ? '' : ` (${ref.name})`
  return `[attachment ${ref.attachmentId}${name} unavailable]`
}

/**
 * Replace every retained image occurrence of an unavailable reference with
 * its placeholder text. Surface-offloaded occurrences already carry their own
 * placeholder and are preserved verbatim.
 * @param messages - request history; never mutated.
 * @param unavailable - references the store could not project.
 * @returns the history with unavailable image blocks degraded to text.
 */
export function projectUnavailableRequestImages(
  messages: readonly RequestMessage[],
  unavailable: readonly UnavailableRequestImage[],
): readonly RequestMessage[] {
  if (unavailable.length === 0) return messages
  const byId = new Map(unavailable.map(entry => [entry.ref.attachmentId, entry]))
  return messages.map((message) => {
    let changed = false
    const content = message.content.map((block): ContentBlock => {
      if (block.type !== 'image' || block.offloaded === true) return block
      if (!byId.has(block.attachment.attachmentId)) return block
      changed = true
      return { type: 'text', text: unavailableAttachmentText(block.attachment) }
    })
    return changed ? { ...message, content } : message
  })
}

/**
 * Materialise one request version per retained attachment, degrading a
 * reference whose durable object is missing, corrupt, or unreadable instead of
 * failing the whole request. `ATTACHMENT_READ_FAILED` gets one
 * cancellation-aware retry; cancellation and unclassified failures propagate.
 * @param messages - request history whose retained images are prepared.
 * @param read - adapter-specific request-version reader.
 * @returns materialised versions keyed by attachment id plus degraded references.
 */
export async function readRequestImageVersions(
  messages: readonly RequestMessage[],
  read: (ref: ImageAttachmentRef) => Promise<RequestImageAttachment>,
): Promise<{
  readonly versions: Map<AttachmentId, RequestImageAttachment>
  readonly unavailable: readonly UnavailableRequestImage[]
}> {
  const versions = new Map<AttachmentId, RequestImageAttachment>()
  const unavailable = new Map<AttachmentId, UnavailableRequestImage>()
  const unique = uniqueRequestImageRefs(messages)
  // Read in order so an unclassified failure (cancellation, missing service)
  // still stops before the next candidate starts; a degraded reference does
  // not stop the remaining images from being prepared.
  for (const ref of unique) {
    const first = await read(ref).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    )
    if (first.ok) {
      versions.set(ref.attachmentId, first.value)
      continue
    }
    const reason = unavailableAttachmentReason(first.error)
    if (reason === undefined) throw first.error
    if (reason === 'unreadable') {
      // A transient read fault is retried once; cancellation still propagates
      // because an AbortError is not an attachment failure.
      const retry = await read(ref).then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error }),
      )
      if (retry.ok) {
        versions.set(ref.attachmentId, retry.value)
        continue
      }
      const retryReason = unavailableAttachmentReason(retry.error)
      if (retryReason === undefined) throw retry.error
      unavailable.set(ref.attachmentId, { ref, reason: retryReason })
      continue
    }
    unavailable.set(ref.attachmentId, { ref, reason })
  }
  return { versions, unavailable: [...unavailable.values()] }
}

/** Base64 length of raw image bytes, including padding. */
function base64Length(bytes: number): number {
  return Math.ceil(bytes / 3) * 4
}

/** Retained image occurrences in wire order, including repeated references. */
function* retainedImageBlocks(messages: readonly RequestMessage[]): Generator<ImageBlock> {
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === 'image' && block.offloaded !== true) yield block
    }
  }
}

/**
 * Collect one reference per retained attachment for request encoding.
 * @param messages - request history with its logged offload decisions.
 * @returns the first retained reference for each attachment id, in message order.
 */
export function uniqueRequestImageRefs(messages: readonly RequestMessage[]): ImageAttachmentRef[] {
  const refs = new Map<ImageAttachmentRef['attachmentId'], ImageAttachmentRef>()
  for (const { attachment } of retainedImageBlocks(messages)) {
    if (!refs.has(attachment.attachmentId)) refs.set(attachment.attachmentId, attachment)
  }
  return [...refs.values()]
}

/**
 * Number of oldest retained image occurrences one route budget removes, in
 * whole count and byte quanta, once the budget is exceeded. The result depends
 * only on the represented lengths, so every route names the count the same
 * way.
 * @param lengths - represented byte length of every retained occurrence, oldest first.
 * @param budget - count/byte budgets and removal quanta; unbounded when absent.
 * @returns how many leading occurrences to offload.
 */
function offloadedImagePrefixCount(
  lengths: readonly number[],
  budget: Pick<LlmImageRequestBudget, 'maxImages' | 'maxBytes' | 'countQuantum' | 'byteQuantum'>,
): number {
  const total = lengths.reduce((sum, bytes) => sum + bytes, 0)
  const excessCount = budget.maxImages === undefined ? 0 : Math.max(0, lengths.length - budget.maxImages)
  const excessBytes = budget.maxBytes === undefined ? 0 : Math.max(0, total - budget.maxBytes)
  if (excessCount === 0 && excessBytes === 0) return 0
  const countQuantum = budget.countQuantum ?? 1
  const byteQuantum = budget.byteQuantum ?? 1
  const removeCount = excessCount === 0 ? 0 : Math.ceil(excessCount / countQuantum) * countQuantum
  const removeBytes = excessBytes === 0 ? 0 : Math.ceil(excessBytes / byteQuantum) * byteQuantum
  let count = 0
  let removedBytes = 0
  for (const imageBytes of lengths) {
    const byteTargetMet = removeBytes === 0
      || (byteQuantum === 1 ? removedBytes >= removeBytes : removedBytes > removeBytes)
    if (count >= removeCount && byteTargetMet) break
    removedBytes += imageBytes
    count += 1
  }
  return count
}

/**
 * Number of oldest retained occurrences a route must still offload before a
 * derived request fits its budget at the exact byte length the route sends;
 * zero when the request fits. A route fails with `IMAGE_OFFLOAD_REQUIRED`
 * carrying this count instead of offloading on its own.
 * @param messages - derived request history carrying the surface's `offloaded` marks.
 * @param budget - route representation, budgets, and removal quanta.
 * @param versionBytes - exact request-version byte length of one retained occurrence.
 * @returns how many more leading retained occurrences to offload.
 */
export function requiredImageOffload(
  messages: readonly RequestMessage[],
  budget: Pick<LlmImageRequestBudget, 'representation' | 'maxBytes' | 'maxImages' | 'byteQuantum' | 'countQuantum'>,
  versionBytes: (block: ImageBlock) => number,
): number {
  const lengths: number[] = []
  for (const block of retainedImageBlocks(messages)) {
    const bytes = versionBytes(block)
    lengths.push(budget.representation === 'base64' ? base64Length(bytes) : bytes)
  }
  return offloadedImagePrefixCount(lengths, budget)
}

/**
 * Check every retained occurrence against the budget of the selected wire representation.
 * @param messages - request history, including any repeated or offloaded images.
 * @param versions - encoded request version for each retained attachment id.
 * @param budget - route limits for this transport attempt.
 * @param overflowMessage - adapter diagnostic identifying the exceeded budget.
 * @returns the structured offload failure, or undefined when the retained images fit.
 */
export function requestImageBudgetFailure(
  messages: readonly RequestMessage[],
  versions: ReadonlyMap<ImageAttachmentRef['attachmentId'], RequestImageAttachment>,
  budget: LlmImageRequestBudget,
  overflowMessage: string,
): LlmFailure | undefined {
  const offloadImages = requiredImageOffload(messages, budget,
    block => (versions.get(block.attachment.attachmentId) as RequestImageAttachment).bytes)
  if (offloadImages === 0) return undefined
  return {
    code: IMAGE_OFFLOAD_REQUIRED_CODE,
    message: `${overflowMessage}; ${offloadImages} more oldest occurrence(s) must be offloaded.`,
    offloadImages,
  }
}
