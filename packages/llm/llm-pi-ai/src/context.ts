/**
 * Harness request-history conversion into pi-ai's Context vocabulary.
 *
 * @module dsh-llm-pi-ai/context
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import { contentHasFile, contentHasImage, IMAGE_OFFLOAD_REQUIRED_CODE, LlmError, offloadedImageText, projectOffloadedImages, projectUnavailableRequestImages, requestImageHandleText, requiredImageOffload, unavailableAttachmentReason } from '@deepseek-ai/dsh-llm'
import type { UnavailableRequestImage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { ContentBlock, GenerateOptions, ImageAttachmentAccessResolver, Message, RequestMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type {
  AttachmentId,
  AttachmentStore,
  ImageAttachmentRef,
  ImageRequestTarget,
  RequestImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import type { Context as PiContext, ImageContent, Message as PiMessage, SystemMessage, TextContent, Tool as PiTool } from '@earendil-works/pi-ai'
import { toPiAssistant } from './replay.ts'
import type { PrefixDigests } from './prefix-binding.ts'
import type { PiReplayTarget } from './replay.ts'
import { requestImageDimensions } from '@deepseek-ai/dsh-attachment'
import { DEFAULT_REQUEST_IMAGE_MAX_BYTES, DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET } from './config.ts'

/** The non-empty text blocks of a harness message, in order. */
function textBlocks(content: readonly ContentBlock[]): TextContent[] {
  return content.filter((block): block is TextContent => block.type === 'text' && block.text.length > 0)
}

/** Join a tool result's text blocks, matching the single string the harness persists. */
function flattenText(message: RequestMessage): string {
  return message.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
}

/** Pre-join system text with blank lines because pi-ai joins separate blocks with single newlines. */
function systemText(content: readonly ContentBlock[]): string {
  return extractTextContent(content, { separator: '\n\n', trim: true })
}


/** Recover the pi-ai toolResult message for one harness tool-role message. */
function toolResultOf(
  message: Extract<Message, { role: 'tool' }>,
  toolNames: Map<ToolCallId, string>,
  content: string | (TextContent | ImageContent)[],
): PiMessage {
  return {
    role: 'toolResult',
    toolCallId: message.toolCallId,
    toolName: toolNames.get(message.toolCallId) ?? 'unknown',
    content: typeof content === 'string'
      ? [{ type: 'text', text: content || '(no output)' }]
      : content.length > 0 ? content : [{ type: 'text', text: '(no output)' }],
    isError: message.isError ?? false,
    timestamp: 0,
  }
}

/** Reject misplaced tool-change blocks and unsupported attachment roles before replay or image offloading. */
function assertSupportedHistory(messages: readonly RequestMessage[]): void {
  for (const message of messages) {
    if (message.role !== 'developer' && message.content.some(block => block.type === 'tool-addition' || block.type === 'tool-removal')) {
      throw new LlmError('Tool-change blocks require developer role', 'UNSUPPORTED_CONTENT')
    }
    if (message.role !== 'user' && message.role !== 'tool' && contentHasImage(message.content)) {
      throw new LlmError(
        `pi-ai cannot represent an image in an in-history ${message.role} message`,
        'UNSUPPORTED_CONTENT',
      )
    }
    if (message.role === 'system' && message.content.some(block => block.type !== 'text')) {
      throw new LlmError('pi-ai cannot represent non-text system messages', 'UNSUPPORTED_CONTENT')
    }
    // A FileBlock is valid only in user content, and only a planned occurrence
    // survives runtime projection there; reaching this converter in any other
    // role means a caller bypassed request assembly and would lose the file.
    if (message.role !== 'user' && contentHasFile(message.content)) {
      throw new LlmError(
        `pi-ai cannot represent a file in an in-history ${message.role} message`,
        'UNSUPPORTED_CONTENT',
      )
    }
  }
}

function userContent(
  blocks: readonly ContentBlock[],
  requestImages: ReadonlyMap<AttachmentId, RequestImageAttachment>,
  resolveImageAccess: ImageAttachmentAccessResolver,
): (TextContent | ImageContent)[] {
  const content: (TextContent | ImageContent)[] = []
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
        if (block.text.length > 0) content.push({ type: 'text', text: block.text })
        break
      case 'file':
        // Runtime projection keeps only planned user files; one that reaches
        // here was never planned, so fail instead of silently dropping it.
        throw new LlmError('pi-ai received a file block without a native-media plan', 'UNSUPPORTED_CONTENT')
      case 'image': {
        const version = requestImages.get(block.attachment.attachmentId) as RequestImageAttachment
        content.push({
          type: 'text',
          text: requestImageHandleText(block.attachment, version, resolveImageAccess(block.attachment)),
        })
        content.push({
          type: 'image',
          data: Buffer.from(version.data).toString('base64'),
          mimeType: version.mediaType,
        })
        break
      }
      default:
        // Other merge-extensible blocks are not user-input vocabulary for pi-ai.
        break
    }
  }
  return content
}

/** Oldest-first retained image occurrences; one shared attachment repeats per occurrence. */
function retainedImageRefs(messages: readonly RequestMessage[]): ImageAttachmentRef[] {
  const refs: ImageAttachmentRef[] = []
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === 'image' && block.offloaded !== true) refs.push(block.attachment)
    }
  }
  return refs
}

/** Request payload length of one encoded version at the route's `base64` representation. */
function requestPayloadBytes(bytes: number): number {
  return Math.ceil(bytes / 3) * 4
}

/** Materialise one ref per unique attachment id into `versions`, leaving present entries untouched. */
async function readRequestVersions(
  refs: readonly ImageAttachmentRef[],
  attachments: AttachmentStore,
  budget: PiImageRequestBudget,
  versions: Map<AttachmentId, RequestImageAttachment>,
  unavailable: Map<AttachmentId, UnavailableRequestImage>,
  signal?: AbortSignal,
): Promise<void> {
  const missing: ImageAttachmentRef[] = []
  for (const ref of refs) {
    if (!versions.has(ref.attachmentId) && !unavailable.has(ref.attachmentId)) missing.push(ref)
  }
  const unique = [...new Map(missing.map(ref => [ref.attachmentId, ref])).values()]
  await Promise.all(unique.map(async (ref) => {
    const first = await attachments.readImageRequest(ref, requestImageTarget(ref, budget), signal).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    )
    if (first.ok) {
      versions.set(ref.attachmentId, first.value)
      return
    }
    const reason = unavailableAttachmentReason(first.error)
    if (reason === undefined) throw first.error
    if (reason === 'unreadable') {
      const retry = await attachments.readImageRequest(ref, requestImageTarget(ref, budget), signal).then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error }),
      )
      if (retry.ok) {
        versions.set(ref.attachmentId, retry.value)
        return
      }
      const retryReason = unavailableAttachmentReason(retry.error)
      if (retryReason === undefined) throw retry.error
      unavailable.set(ref.attachmentId, { ref, reason: retryReason })
      return
    }
    unavailable.set(ref.attachmentId, { ref, reason })
  }))
}

/** Request versions plus the oldest-first occurrences an over-budget request must still offload. */
interface PreparedRequestImages {
  /** Request versions for every retained attachment; empty when `offloadImages` is nonzero. */
  versions: Map<AttachmentId, RequestImageAttachment>
  /** Additional oldest retained occurrences to offload; zero when the request fits. */
  offloadImages: number
  /** Retained references the store could not project for this request. */
  unavailable: readonly UnavailableRequestImage[]
}

/**
 * Prepare request versions without materialising occurrences the request cannot
 * keep. Stored reference sizes (already known, no I/O) size the first parallel
 * batch to every occurrence that could still fit; the newest-first walk then
 * stops at the first occurrence whose exact request payload would exceed the
 * bound, so the oldest occurrences named for offload are never read,
 * normalised, or encoded. Without a bound every retained occurrence is
 * materialised.
 */
async function prepareRequestImages(
  messages: readonly RequestMessage[],
  attachments: AttachmentStore,
  budget: PiImageRequestBudget,
  maxRequestImageBytes: number | undefined,
  signal?: AbortSignal,
): Promise<PreparedRequestImages> {
  const occurrences = retainedImageRefs(messages)
  const unavailable = new Map<AttachmentId, UnavailableRequestImage>()
  if (maxRequestImageBytes === undefined) {
    const versions = new Map<AttachmentId, RequestImageAttachment>()
    await readRequestVersions(occurrences, attachments, budget, versions, unavailable, signal)
    return { versions, offloadImages: 0, unavailable: [...unavailable.values()] }
  }
  // Stored bytes are an upper estimate for transformed versions, so the stored
  // offload prefix cannot be materialised speculatively without dropping an
  // image that would have fit; it only bounds how many occurrences a first
  // batch may still retain.
  const storedOffload = requiredImageOffload(
    messages,
    { representation: 'base64', maxBytes: maxRequestImageBytes },
    block => block.attachment.bytes,
  )
  const total = occurrences.length
  const firstBatch = Math.min(total, total - storedOffload + 1)
  const versions = new Map<AttachmentId, RequestImageAttachment>()
  await readRequestVersions(occurrences.slice(total - firstBatch), attachments, budget, versions, unavailable, signal)
  let payloadBytes = 0
  for (let index = total - 1; index >= 0; index -= 1) {
    const ref = occurrences[index] as ImageAttachmentRef
    let version = versions.get(ref.attachmentId)
    if (version === undefined && !unavailable.has(ref.attachmentId)) {
      // The exact walk crossed the stored-estimate batch; the remaining older
      // occurrences are read together before the walk continues deliberately.
      await readRequestVersions(occurrences.slice(0, index + 1), attachments, budget, versions, unavailable, signal)
      version = versions.get(ref.attachmentId)
    }
    // An unavailable occurrence is replaced by placeholder text later, so it
    // contributes no image payload to this request.
    if (version === undefined) continue
    if (payloadBytes + requestPayloadBytes(version.bytes) > maxRequestImageBytes) {
      return { versions: new Map(), offloadImages: index + 1, unavailable: [...unavailable.values()] }
    }
    payloadBytes += requestPayloadBytes(version.bytes)
  }
  return { versions, offloadImages: 0, unavailable: [...unavailable.values()] }
}

function toolsOf(options: GenerateOptions): PiTool[] | undefined {
  // Deferred declarations travel in developer tool updates; only the initially
  // active set belongs in the leading tool list pi-ai sends.
  return options.tools?.filter(tool => !tool.deferLoading).map(tool => ({
    name: tool.name,
    description: tool.description,
    // ToolSchema.parameters is a JSON Schema object; pi-ai's TSchema
    // (TypeBox) is structurally JSON Schema, so it assigns directly.
    parameters: tool.parameters,
  }))
}

/** The request split into pi-ai's single `systemPrompt` slot and the history that converts to `messages`. */
interface SystemPromptSplit {
  /** Text for pi-ai's `systemPrompt`; `undefined` sends no system prompt. */
  systemPrompt: string | undefined
  /** History messages that convert to pi-ai `messages`. */
  messages: readonly RequestMessage[]
}

/** Combine request-level text and leading system history into the initial prompt. */
function splitSystemPrompt(options: GenerateOptions): SystemPromptSplit {
  const text = [options.system]
  let end = 0
  for (const message of options.messages) {
    if (message.role !== 'system') break
    text.push(systemText(message.content))
    end++
  }
  const systemPrompt = text.filter(Boolean).join('\n\n')
  return { systemPrompt: systemPrompt || undefined, messages: options.messages.slice(end) }
}

/** Assemble the request-level pi-ai context envelope shared by both conversion paths. */
function piContext(systemPrompt: string | undefined, options: GenerateOptions, messages: PiMessage[]): PiContext {
  const tools = toolsOf(options)
  return {
    ...systemPrompt !== undefined ? { systemPrompt } : {},
    messages,
    ...tools !== undefined && tools.length > 0 ? { tools } : {},
  }
}

function appendAssistant(
  message: Extract<Message, { role: 'assistant' }>,
  messages: PiMessage[],
  toolNames: Map<ToolCallId, string>,
  target: PiReplayTarget,
  onReplayDegrade?: (reason: string) => void,
  prefixDigests?: PrefixDigests,
): void {
  const assistant = toPiAssistant(message, target, onReplayDegrade, prefixDigests)
  for (const block of assistant.content) {
    if (block.type === 'toolCall') toolNames.set(brandString<ToolCallId>(block.id), block.name)
  }
  messages.push(assistant)
}

/** Keep one developer event in one system update, resolving its projected tool declarations. */
function appendDeveloper(message: Extract<Message, { role: 'developer' }>, options: GenerateOptions, messages: PiMessage[]): void {
  const content = systemText(message.content)
  const toolsAdded: PiTool[] = []
  const toolsRemoved: NonNullable<SystemMessage['toolsRemoved']> = []
  for (const block of message.content) {
    switch (block.type) {
      case 'text':
        break
      case 'tool-addition': {
        const tool = options.tools?.find(candidate => candidate.name === block.toolName)
        if (tool === undefined) throw new LlmError(`pi-ai tool update references undeclared tool "${block.toolName}"`, 'INVALID_REQUEST')
        toolsAdded.push({ name: tool.name, description: tool.description, parameters: tool.parameters })
        break
      }
      case 'tool-removal':
        toolsRemoved.push({ name: block.toolName })
        break
      default:
        throw new LlmError(`pi-ai cannot represent developer content ${block.type}`, 'UNSUPPORTED_CONTENT')
    }
  }
  if (content.length === 0 && toolsAdded.length === 0 && toolsRemoved.length === 0) return
  messages.push({
    role: 'system',
    content,
    timestamp: 0,
    ...toolsAdded.length === 0 ? {} : { toolsAdded },
    ...toolsRemoved.length === 0 ? {} : { toolsRemoved },
  })
}

/** Append shared developer, system, and assistant roles; true when consumed. */
function appendSharedHistory(
  message: RequestMessage,
  options: GenerateOptions,
  messages: PiMessage[],
  toolNames: Map<ToolCallId, string>,
  target: PiReplayTarget,
  supportsMidConvoSystemMessages: boolean,
  onReplayDegrade?: (reason: string) => void,
  prefixDigests?: PrefixDigests,
): boolean {
  if (message.role === 'developer') {
    appendDeveloper(message, options, messages)
    return true
  }
  if (message.role === 'system') {
    const content = systemText(message.content)
    if (content.length > 0) {
      if (supportsMidConvoSystemMessages) {
        messages.push({ role: 'system', content, timestamp: 0 })
      } else {
        const reminder = content.replaceAll('</system-reminder>', '<\\/system-reminder>')
        messages.push({ role: 'user', content: `<system-reminder>\n${reminder}\n</system-reminder>`, timestamp: 0 })
      }
    }
    return true
  }
  if (message.role === 'assistant') {
    appendAssistant(message, messages, toolNames, target, onReplayDegrade, prefixDigests)
    return true
  }
  return false
}

function textOnlyContext(
  options: GenerateOptions,
  target: PiReplayTarget,
  supportsMidConvoSystemMessages: boolean,
  onReplayDegrade?: (reason: string) => void,
  prefixDigests?: PrefixDigests,
): PiContext {
  assertSupportedHistory(options.messages)
  const split = splitSystemPrompt(options)
  const toolNames = new Map<ToolCallId, string>()
  const messages: PiMessage[] = []
  for (const message of split.messages) {
    if (contentHasImage(message.content)) {
      throw new LlmError('pi-ai image conversion requires the durable attachment service', 'UNSUPPORTED_CONTENT')
    }
    if (contentHasFile(message.content)) {
      throw new LlmError('pi-ai file conversion requires the durable attachment service', 'UNSUPPORTED_CONTENT')
    }
    if (appendSharedHistory(message, options, messages, toolNames, target, supportsMidConvoSystemMessages, onReplayDegrade, prefixDigests)) continue
    if (message.role === 'tool') {
      messages.push(toolResultOf(message, toolNames, flattenText(message)))
      continue
    }
    messages.push({ role: 'user', content: textBlocks(message.content), timestamp: 0 })
  }
  return piContext(split.systemPrompt, options, messages)
}

/** Inputs that bind deterministic request images to one current tool execution world. */
export interface PiImageRequestContext {
  /** Durable provider that resolves request-image bytes and provider-owned host objects. */
  attachments: AttachmentStore
  /** Resolve current tool access separately from deterministic request-image versions. */
  resolveImageAccess: ImageAttachmentAccessResolver
  /** Request-level bound on the base64-encoded payload of retained images; omission leaves the bound unchecked. */
  maxRequestImageBytes?: number
  /** Request-level bound on retained image occurrences; omission leaves the count unchecked. */
  maxRequestImages?: number
  /** Oldest occurrences offloaded per count overflow; omission offloads the minimum. */
  imageOffloadCountQuantum?: number
  /** Route pixel and raw encoded-byte budgets. */
  requestImagePolicy?: PiImageRequestBudget
  /** Observe one retained image degraded to a placeholder because its object is unavailable. */
  onUnavailable?: (entry: UnavailableRequestImage) => void
}

/** Per-route budgets from which each request image's target is derived. */
export interface PiImageRequestBudget {
  /** Total-pixel budget; larger sources are downscaled proportionally. */
  maxPixels: number
  /** Maximum width inherited from the model or explicitly overridden by the route. */
  maxWidth?: number
  /** Maximum height inherited from the model or explicitly overridden by the route. */
  maxHeight?: number
  /** Hard encoded-byte limit for one request image; pi also uses it as the preferred target. */
  maxImageBytes: number
}

/** Deterministic request target for one source under the route budgets. */
export function requestImageTarget(ref: ImageAttachmentRef, budget: PiImageRequestBudget): ImageRequestTarget {
  return {
    ...requestImageDimensions(ref.width, ref.height, budget.maxPixels, budget.maxWidth, budget.maxHeight),
    maxImageBytes: budget.maxImageBytes,
    imageTargetBytes: budget.maxImageBytes,
  }
}

/**
 * Convert text-only harness history to a synchronous pi-ai Context. Tool
 * result names are recovered from preceding assistant tool calls.
 * @param options - the harness request; `options.system`, else a leading `system` message, maps to pi-ai's single `systemPrompt` slot.
 * @param target - exact provider/API/model the SDK will receive.
 * @param images - absent; selects the synchronous conversion.
 * @param onReplayDegrade - forwarded to {@link toPiAssistant} for each assistant message.
 * @param supportsMidConvoSystemMessages - native model capability; otherwise later system text becomes a user-role system-reminder.
 * @param prefixDigests - receives the recorded request-prefix digest of each replayed assistant message that has one.
 * @returns the pi-ai context; `tools` is omitted when the request declares none.
 * @throws {LlmError} `UNSUPPORTED_CONTENT` for images in any history role, including a leading system message.
 */
export function toPiContext(
  options: GenerateOptions,
  target: PiReplayTarget,
  images?: undefined,
  onReplayDegrade?: (reason: string) => void,
  supportsMidConvoSystemMessages?: boolean,
  prefixDigests?: PrefixDigests,
): PiContext
/**
 * Convert harness history to a pi-ai Context while resolving durable images.
 * Tool result names are recovered from preceding assistant tool calls. Image
 * occurrences the surface marks offloaded become text placeholders; when the
 * retained occurrences' exact base64 payload still exceeds
 * `maxRequestImageBytes`, the call fails with `IMAGE_OFFLOAD_REQUIRED` naming
 * how many more oldest occurrences must be offloaded.
 * @param options - the harness request; `options.system`, else a leading `system` message, maps to pi-ai's single `systemPrompt` slot.
 * @param target - exact provider/API/model the SDK will receive.
 * @param images - attachment provider, current path resolver, and request limits.
 * @param onReplayDegrade - forwarded to {@link toPiAssistant} for each assistant message.
 * @param supportsMidConvoSystemMessages - native model capability; otherwise later system text becomes a user-role system-reminder.
 * @param prefixDigests - receives the recorded request-prefix digest of each replayed assistant message that has one.
 * @returns the asynchronously resolved pi-ai context.
 */
export function toPiContext(
  options: GenerateOptions,
  target: PiReplayTarget,
  images: PiImageRequestContext,
  onReplayDegrade?: (reason: string) => void,
  supportsMidConvoSystemMessages?: boolean,
  prefixDigests?: PrefixDigests,
): Promise<PiContext>
export function toPiContext(
  options: GenerateOptions,
  target: PiReplayTarget,
  images?: PiImageRequestContext,
  onReplayDegrade?: (reason: string) => void,
  supportsMidConvoSystemMessages = false,
  prefixDigests?: PrefixDigests,
): PiContext | Promise<PiContext> {
  return images === undefined
    ? textOnlyContext(options, target, supportsMidConvoSystemMessages, onReplayDegrade, prefixDigests)
    : toPiContextWithImages(options, images, target, supportsMidConvoSystemMessages, onReplayDegrade, prefixDigests)
}

async function toPiContextWithImages(
  options: GenerateOptions,
  images: PiImageRequestContext,
  target: PiReplayTarget,
  supportsMidConvoSystemMessages: boolean,
  onReplayDegrade?: (reason: string) => void,
  prefixDigests?: PrefixDigests,
): Promise<PiContext> {
  const { attachments, resolveImageAccess, maxRequestImageBytes, maxRequestImages, imageOffloadCountQuantum } = images
  const requestImagePolicy = images.requestImagePolicy ?? {
    maxPixels: DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET,
    maxImageBytes: DEFAULT_REQUEST_IMAGE_MAX_BYTES,
  }
  assertSupportedHistory(options.messages)
  const split = splitSystemPrompt(options)
  const bound = maxRequestImageBytes
  // A count overflow removes whole oldest occurrences before any image is
  // materialised; the byte bound stays exact through prepareRequestImages.
  const retained = retainedImageRefs(split.messages)
  if (maxRequestImages !== undefined && retained.length > maxRequestImages) {
    const quantum = imageOffloadCountQuantum ?? 1
    const excess = retained.length - maxRequestImages
    throw new LlmError(
      `pi-ai request images exceed the ${maxRequestImages}-image bound; ${Math.ceil(excess / quantum) * quantum} more oldest occurrence(s) must be offloaded.`,
      IMAGE_OFFLOAD_REQUIRED_CODE,
      { offloadImages: Math.ceil(excess / quantum) * quantum },
    )
  }
  const prepared = await prepareRequestImages(
    split.messages,
    attachments,
    requestImagePolicy,
    bound,
    options.signal,
  )
  if (prepared.offloadImages > 0 && bound !== undefined) {
    throw new LlmError(
      `pi-ai request images exceed the ${bound}-byte base64 bound; ${prepared.offloadImages} more oldest occurrence(s) must be offloaded.`,
      IMAGE_OFFLOAD_REQUIRED_CODE,
      { offloadImages: prepared.offloadImages },
    )
  }
  const requestImages = prepared.versions
  // A retained image whose durable object cannot be read is replaced with a
  // deterministic placeholder for this request instead of failing the turn.
  // The original image block stays in append-only history, so a repaired
  // object restores the real bytes on the next request.
  for (const entry of prepared.unavailable) images.onUnavailable?.(entry)
  const projectedMessages = projectUnavailableRequestImages(split.messages, prepared.unavailable)
  const exactMessages = projectOffloadedImages(
    projectedMessages,
    ref => offloadedImageText(ref, resolveImageAccess(ref)),
  )
  const toolNames = new Map<ToolCallId, string>()
  const messages: PiMessage[] = []

  for (const message of exactMessages) {
    if (appendSharedHistory(message, options, messages, toolNames, target, supportsMidConvoSystemMessages, onReplayDegrade, prefixDigests)) continue
    if (message.role === 'tool') {
      messages.push(toolResultOf(message, toolNames, userContent(message.content, requestImages, resolveImageAccess)))
      continue
    }
    const content = userContent(message.content, requestImages, resolveImageAccess)
    messages.push({ role: 'user', content, timestamp: 0 })
  }

  return piContext(split.systemPrompt, options, messages)
}
