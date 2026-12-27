/**
 * Wire protocol for the `model` link stream.
 *
 * One stream carries either the permitted model list (kept open for pushes) or
 * one model request and its answer. Messages are newline-delimited JSON. The
 * link already splits large payloads into 64 KiB frames and applies credit
 * back-pressure, so a message larger than one frame is reassembled here with a
 * fixed upper bound.
 *
 * @module @deepseek-ai/dsh-llm-shared/protocol
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { LlmFailure, ProviderRequestId, RequestMessage, StreamChunk, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { JsonObject } from '@deepseek-ai/dsh-api-relay/protocol'

/** Stream kind used for model sharing. */
export const MODEL_STREAM_KIND = 'model'

/** Protocol version carried in the stream header. */
export const MODEL_PROTOCOL_VERSION = 1

/** Maximum serialized size of one model request, in bytes. */
export const MAX_MODEL_REQUEST_BYTES = 4 * 1024 * 1024

/** Maximum serialized size of one wire message, in bytes. */
export const MAX_MODEL_MESSAGE_BYTES = 4 * 1024 * 1024

/** Maximum serialized size of one model list message, in bytes. */
export const MAX_MODEL_LIST_BYTES = 256 * 1024

/** Maximum length of a model id or display name. */
export const MAX_MODEL_TEXT_LENGTH = 256

/** Maximum number of messages accepted in one request. */
export const MAX_MODEL_MESSAGES = 4096

/** Maximum number of tools accepted in one request. */
export const MAX_MODEL_TOOLS = 256

/** Maximum number of stop texts accepted in one request. */
export const MAX_MODEL_STOP_TEXTS = 64

/** Maximum length of one stop text. */
export const MAX_MODEL_STOP_LENGTH = 1024

/** Maximum length of a request id. */
export const MAX_REQUEST_ID_LENGTH = 128

/** Prefix of the provider id registered for a shared owner device. */
export const SHARED_PROVIDER_PREFIX = 'shared-'

/**
 * Provider id used for models received from one owner device.
 * @param deviceId - owner device id.
 * @returns the provider id.
 */
export function sharedProviderId(deviceId: string): string {
  return `${SHARED_PROVIDER_PREFIX}${deviceId}`
}

/**
 * Whether a provider id names models received from another device.
 * @param provider - provider route id.
 * @returns true for a shared provider.
 */
export function isSharedProviderId(provider: string): boolean {
  return provider.startsWith(SHARED_PROVIDER_PREFIX)
}

/** Header of one `model` stream. */
export interface ModelStreamHeader {
  readonly v: 1
  readonly requestId: string
  readonly op: 'list' | 'request'
}

/** One reasoning effort offered by a shared model. */
export interface SharedReasoningEffort {
  readonly id: string
  readonly name: string
}

/** One model the owner device offers to a stick. */
export interface SharedModelInfo {
  readonly id: string
  readonly name: string
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
  readonly reasoning?: boolean
  readonly images?: boolean
  readonly tools?: boolean
  readonly reasoningEfforts?: readonly SharedReasoningEffort[]
  readonly defaultReasoningEffort?: string
}

/** One model the owner device can offer to a screen. */
export interface OfferableModel {
  readonly provider: string
  readonly model: string
  readonly name: string
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
  readonly reasoning?: boolean
  readonly images?: boolean
  readonly tools?: boolean
  readonly reasoningEfforts?: readonly SharedReasoningEffort[]
  readonly defaultReasoningEffort?: string
}

/** One model permission stored on the owner device. */
export interface ModelPermission {
  readonly id: string
  readonly stickId: string
  readonly machineId: string | null
  readonly provider: string
  readonly model: string
  readonly dailyTokenLimit?: number | null
  readonly createdAt: number
}

/** Input for creating or updating one model permission. */
export interface SetModelPermissionInput {
  readonly stickId: string
  readonly machineId: string | null
  readonly provider: string
  readonly model: string
  readonly dailyTokenLimit?: number | null
}

/** One model request sent by the stick. */
export interface SharedModelRequest {
  readonly model: string
  readonly messages: readonly RequestMessage[]
  readonly tools?: readonly ToolSchema[]
  readonly reasoningEffort?: string
  readonly temperature?: number
  readonly maxTokens?: number
  readonly stop?: readonly string[]
}

/** Messages exchanged on a `model` stream. */
export type ModelWireMessage =
  | { readonly type: 'list'; readonly models: readonly SharedModelInfo[] }
  | { readonly type: 'request'; readonly request: SharedModelRequest }
  | { readonly type: 'chunk'; readonly chunk: StreamChunk }
  | { readonly type: 'error'; readonly failure: LlmFailure }

/** Structured model protocol failure. */
export class ModelProtocolError extends Error {
  /** Stable machine-readable failure code. */
  readonly code: 'malformed' | 'unknown-field' | 'missing-field' | 'too-large' | 'invalid-value'

  /**
   * @param code - stable failure code.
   * @param message - human-readable detail.
   */
  constructor(code: ModelProtocolError['code'], message: string) {
    super(message)
    this.name = 'ModelProtocolError'
    this.code = code
  }
}

function fail(code: ModelProtocolError['code'], message: string): never {
  throw new ModelProtocolError(code, message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[], label: string): void {
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail('unknown-field', `${label} has unknown field ${key}`)
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) fail('missing-field', `${label} is missing field ${key}`)
  }
}

function textField(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string') fail('malformed', `${label} must be a string`)
  if (value.length < 1 || value.length > max) fail('invalid-value', `${label} length is out of range`)
  if (/[\u0000-\u001f\u007f]/u.test(value)) fail('invalid-value', `${label} contains control characters`)
  return value
}

function optionalText(value: unknown, label: string, max: number): string | undefined {
  if (value === undefined) return undefined
  return textField(value, label, max)
}

function positiveInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    fail('invalid-value', `${label} must be a positive safe integer`)
  }
  return value
}

function optionalPositiveInteger(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined
  return positiveInteger(value, label)
}

function booleanField(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') fail('malformed', `${label} must be a boolean`)
  return value
}

function parseReasoningEfforts(value: unknown, label: string): readonly SharedReasoningEffort[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > 64) fail('invalid-value', `${label} is out of range`)
  return value.map((entry, index) => {
    if (!isRecord(entry)) fail('malformed', `${label}[${String(index)}] must be an object`)
    exactKeys(entry, ['id', 'name'], [], `${label}[${String(index)}]`)
    return {
      id: textField(entry.id, `${label}[${String(index)}].id`, MAX_MODEL_TEXT_LENGTH),
      name: textField(entry.name, `${label}[${String(index)}].name`, MAX_MODEL_TEXT_LENGTH),
    }
  })
}

function parseSharedModelInfo(value: unknown, label: string): SharedModelInfo {
  if (!isRecord(value)) fail('malformed', `${label} must be an object`)
  exactKeys(value, ['id', 'name'], [
    'contextWindow', 'maxOutputTokens', 'reasoning', 'images', 'tools',
    'reasoningEfforts', 'defaultReasoningEffort',
  ], label)
  const reasoningEfforts = parseReasoningEfforts(value.reasoningEfforts, `${label}.reasoningEfforts`)
  const defaultReasoningEffort = optionalText(value.defaultReasoningEffort, `${label}.defaultReasoningEffort`, MAX_MODEL_TEXT_LENGTH)
  return {
    id: textField(value.id, `${label}.id`, MAX_MODEL_TEXT_LENGTH),
    name: textField(value.name, `${label}.name`, MAX_MODEL_TEXT_LENGTH),
    ...optionalPositiveInteger(value.contextWindow, `${label}.contextWindow`) === undefined
      ? {}
      : { contextWindow: value.contextWindow as number },
    ...optionalPositiveInteger(value.maxOutputTokens, `${label}.maxOutputTokens`) === undefined
      ? {}
      : { maxOutputTokens: value.maxOutputTokens as number },
    ...booleanField(value.reasoning, `${label}.reasoning`) === undefined
      ? {}
      : { reasoning: value.reasoning as boolean },
    ...booleanField(value.images, `${label}.images`) === undefined
      ? {}
      : { images: value.images as boolean },
    ...booleanField(value.tools, `${label}.tools`) === undefined
      ? {}
      : { tools: value.tools as boolean },
    ...reasoningEfforts === undefined ? {} : { reasoningEfforts },
    ...defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort },
  }
}

/**
 * Validate a `model` stream header.
 * @param value - candidate header object.
 * @returns the validated header.
 */
export function parseModelHeader(value: JsonObject): ModelStreamHeader {
  if (!isRecord(value)) fail('malformed', 'model header must be an object')
  exactKeys(value, ['v', 'requestId', 'op'], [], 'model header')
  if (value.v !== MODEL_PROTOCOL_VERSION) fail('invalid-value', 'model header version must be 1')
  const requestId = textField(value.requestId, 'model header.requestId', MAX_REQUEST_ID_LENGTH)
  if (!/^[A-Za-z0-9._-]+$/u.test(requestId)) fail('invalid-value', 'model header.requestId has forbidden characters')
  if (value.op !== 'list' && value.op !== 'request') fail('invalid-value', 'model header.op must be list or request')
  return { v: 1, requestId, op: value.op }
}

function parseMessage(value: unknown, index: number): RequestMessage {
  if (!isRecord(value)) fail('malformed', `request.messages[${String(index)}] must be an object`)
  if (typeof value.role !== 'string' || !['system', 'developer', 'user', 'assistant', 'tool'].includes(value.role)) {
    fail('invalid-value', `request.messages[${String(index)}].role is invalid`)
  }
  if (!Array.isArray(value.content)) fail('malformed', `request.messages[${String(index)}].content must be an array`)
  return value as unknown as RequestMessage
}

function parseTool(value: unknown, index: number): ToolSchema {
  if (!isRecord(value)) fail('malformed', `request.tools[${String(index)}] must be an object`)
  exactKeys(value, ['name', 'description', 'parameters'], ['deferLoading'], `request.tools[${String(index)}]`)
  const name = textField(value.name, `request.tools[${String(index)}].name`, MAX_MODEL_TEXT_LENGTH)
  if (typeof value.description !== 'string') fail('malformed', `request.tools[${String(index)}].description must be a string`)
  if (!isRecord(value.parameters)) fail('malformed', `request.tools[${String(index)}].parameters must be an object`)
  if (value.deferLoading !== undefined && value.deferLoading !== true) {
    fail('invalid-value', `request.tools[${String(index)}].deferLoading must be true`)
  }
  return {
    name,
    description: value.description,
    parameters: value.parameters,
    ...value.deferLoading === true ? { deferLoading: true as const } : {},
  }
}

/**
 * Validate one model request from the stick. Only the allowed fields are
 * accepted; any other field is refused.
 * @param value - candidate request object.
 * @returns the validated request.
 */
export function parseModelRequest(value: unknown): SharedModelRequest {
  if (!isRecord(value)) fail('malformed', 'model request must be an object')
  exactKeys(value, ['model', 'messages'], [
    'tools', 'reasoningEffort', 'temperature', 'maxTokens', 'stop',
  ], 'model request')
  const model = textField(value.model, 'model request.model', MAX_MODEL_TEXT_LENGTH)
  if (!Array.isArray(value.messages) || value.messages.length > MAX_MODEL_MESSAGES) {
    fail('invalid-value', 'model request.messages is out of range')
  }
  const messages = value.messages.map((entry, index) => parseMessage(entry, index))
  let tools: readonly ToolSchema[] | undefined
  if (value.tools !== undefined) {
    if (!Array.isArray(value.tools) || value.tools.length > MAX_MODEL_TOOLS) {
      fail('invalid-value', 'model request.tools is out of range')
    }
    tools = value.tools.map((entry, index) => parseTool(entry, index))
  }
  const reasoningEffort = optionalText(value.reasoningEffort, 'model request.reasoningEffort', MAX_MODEL_TEXT_LENGTH)
  let temperature: number | undefined
  if (value.temperature !== undefined) {
    if (typeof value.temperature !== 'number' || !Number.isFinite(value.temperature)) {
      fail('invalid-value', 'model request.temperature must be a finite number')
    }
    temperature = value.temperature
  }
  const maxTokens = optionalPositiveInteger(value.maxTokens, 'model request.maxTokens')
  let stop: readonly string[] | undefined
  if (value.stop !== undefined) {
    if (!Array.isArray(value.stop) || value.stop.length > MAX_MODEL_STOP_TEXTS) {
      fail('invalid-value', 'model request.stop is out of range')
    }
    stop = value.stop.map((entry, index) => {
      if (typeof entry !== 'string' || entry.length > MAX_MODEL_STOP_LENGTH) {
        fail('invalid-value', `model request.stop[${String(index)}] is invalid`)
      }
      return entry
    })
  }
  return {
    model,
    messages,
    ...tools === undefined ? {} : { tools },
    ...reasoningEffort === undefined ? {} : { reasoningEffort },
    ...temperature === undefined ? {} : { temperature },
    ...maxTokens === undefined ? {} : { maxTokens },
    ...stop === undefined ? {} : { stop },
  }
}

function parseFailure(value: unknown): LlmFailure {
  if (!isRecord(value)) fail('malformed', 'model error failure must be an object')
  const message = textField(value.message, 'model error failure.message', 4096)
  const code = textField(value.code, 'model error failure.code', 128)
  const status = value.status
  if (status !== undefined && (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599)) {
    fail('invalid-value', 'model error failure.status is invalid')
  }
  const providerRetryAfterMs = value.providerRetryAfterMs
  if (providerRetryAfterMs !== undefined
    && (typeof providerRetryAfterMs !== 'number' || !Number.isFinite(providerRetryAfterMs) || providerRetryAfterMs <= 0)) {
    fail('invalid-value', 'model error failure.providerRetryAfterMs is invalid')
  }
  const providerRetryAfterSource = optionalText(value.providerRetryAfterSource, 'model error failure.providerRetryAfterSource', 128)
  const requestId = optionalText(value.requestId, 'model error failure.requestId', 256)
  const offloadImages = value.offloadImages
  if (offloadImages !== undefined && (typeof offloadImages !== 'number' || !Number.isSafeInteger(offloadImages) || offloadImages <= 0)) {
    fail('invalid-value', 'model error failure.offloadImages is invalid')
  }
  return {
    message,
    code,
    ...status === undefined ? {} : { status },
    ...providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs },
    ...providerRetryAfterSource === undefined ? {} : { providerRetryAfterSource },
    ...requestId === undefined ? {} : { requestId: brandString<ProviderRequestId>(requestId) },
    ...offloadImages === undefined ? {} : { offloadImages },
  }
}

function parseChunk(value: unknown): StreamChunk {
  if (!isRecord(value)) fail('malformed', 'model chunk must be an object')
  if (typeof value.type !== 'string') fail('malformed', 'model chunk.type must be a string')
  return value as unknown as StreamChunk
}

/**
 * Parse one wire message received from the owner device.
 * @param line - one JSON line without the trailing newline.
 * @returns the validated message.
 */
export function parseModelWireMessage(line: string): ModelWireMessage {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    fail('malformed', 'model message is not valid JSON')
  }
  if (!isRecord(parsed)) fail('malformed', 'model message must be an object')
  const type = parsed.type
  if (typeof type !== 'string') fail('malformed', 'model message.type must be a string')
  switch (type) {
    case 'list': {
      exactKeys(parsed, ['type', 'models'], [], 'model list message')
      if (!Array.isArray(parsed.models) || parsed.models.length > 1024) {
        fail('invalid-value', 'model list message.models is out of range')
      }
      return {
        type: 'list',
        models: parsed.models.map((entry, index) => parseSharedModelInfo(entry, `model list message.models[${String(index)}]`)),
      }
    }
    case 'chunk': {
      exactKeys(parsed, ['type', 'chunk'], [], 'model chunk message')
      return { type: 'chunk', chunk: parseChunk(parsed.chunk) }
    }
    case 'error': {
      exactKeys(parsed, ['type', 'failure'], [], 'model error message')
      return { type: 'error', failure: parseFailure(parsed.failure) }
    }
    case 'request':
      fail('invalid-value', 'the owner device does not accept a request message')
    default:
      fail('invalid-value', `unknown model message type ${type}`)
  }
}

/**
 * Parse one request message sent by the stick.
 * @param line - one JSON line without the trailing newline.
 * @returns the validated request.
 */
export function parseModelRequestMessage(line: string): SharedModelRequest {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    fail('malformed', 'model request message is not valid JSON')
  }
  if (!isRecord(parsed)) fail('malformed', 'model request message must be an object')
  exactKeys(parsed, ['type', 'request'], [], 'model request message')
  if (parsed.type !== 'request') fail('invalid-value', 'model request message.type must be request')
  return parseModelRequest(parsed.request)
}

/**
 * Serialize one wire message as a newline-terminated UTF-8 line.
 * @param message - validated message.
 * @returns the encoded bytes.
 */
export function encodeModelWireMessage(message: ModelWireMessage): Uint8Array {
  return new Uint8Array(Buffer.from(`${JSON.stringify(message)}\n`, 'utf8'))
}

/**
 * Serialize one request message and enforce the total request size limit.
 * @param request - validated request.
 * @returns the encoded bytes.
 */
export function encodeModelRequestMessage(request: SharedModelRequest): Uint8Array {
  const message: ModelWireMessage = { type: 'request', request }
  const body = JSON.stringify(message)
  if (Buffer.byteLength(body, 'utf8') > MAX_MODEL_REQUEST_BYTES) {
    fail('too-large', `model request exceeds ${String(MAX_MODEL_REQUEST_BYTES)} bytes`)
  }
  return new Uint8Array(Buffer.from(`${body}\n`, 'utf8'))
}

/**
 * Read newline-delimited lines from a link stream with fixed bounds. The
 * reader never calls the stream iterator's `return`, so a caller that stops
 * early can still send an answer on the same stream.
 */
export class WireLineReader {
  private readonly iterator: AsyncIterator<Uint8Array>
  private chunks: Buffer[] = []
  private buffered = 0
  private done = false
  private total = 0

  /**
   * @param stream - byte stream to read.
   * @param maxLineBytes - maximum bytes in one line.
   * @param maxTotalBytes - optional maximum bytes across all lines.
   */
  constructor(
    stream: AsyncIterable<Uint8Array>,
    private readonly maxLineBytes: number,
    private readonly maxTotalBytes?: number,
  ) {
    this.iterator = stream[Symbol.asyncIterator]()
  }

  /**
   * Read the next line.
   * @returns the line without its newline, or undefined at the end of the stream.
   */
  async nextLine(): Promise<string | undefined> {
    for (;;) {
      for (let index = 0; index < this.chunks.length; index += 1) {
        const chunk = this.chunks[index]
        if (chunk === undefined) continue
        const newline = chunk.indexOf(0x0a)
        if (newline < 0) continue
        const parts = [...this.chunks.slice(0, index), chunk.subarray(0, newline)]
        const line = Buffer.concat(parts)
        const rest = chunk.subarray(newline + 1)
        this.chunks = rest.byteLength > 0 ? [rest] : []
        this.buffered = this.chunks.reduce((sum, entry) => sum + entry.byteLength, 0)
        return this.accept(line)
      }
      if (this.buffered > this.maxLineBytes) {
        fail('too-large', `model message exceeds ${String(this.maxLineBytes)} bytes`)
      }
      if (this.done) {
        if (this.buffered === 0) return undefined
        const line = Buffer.concat(this.chunks)
        this.chunks = []
        this.buffered = 0
        return this.accept(line)
      }
      const result = await this.iterator.next()
      if (result.done === true) {
        this.done = true
        continue
      }
      const value = result.value
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      if (chunk.byteLength === 0) continue
      this.chunks.push(chunk)
      this.buffered += chunk.byteLength
      if (this.buffered > this.maxLineBytes && !this.chunks.some(entry => entry.indexOf(0x0a) >= 0)) {
        fail('too-large', `model message exceeds ${String(this.maxLineBytes)} bytes`)
      }
    }
  }

  private accept(line: Buffer): string {
    if (line.byteLength > this.maxLineBytes) {
      fail('too-large', `model message exceeds ${String(this.maxLineBytes)} bytes`)
    }
    this.total += line.byteLength
    if (this.maxTotalBytes !== undefined && this.total > this.maxTotalBytes) {
      fail('too-large', `model request exceeds ${String(this.maxTotalBytes)} bytes`)
    }
    return line.toString('utf8')
  }
}

const URL_PATTERN = /\b(?:https?|wss?|ftp|file):\/\/[^\s"'<>]+/giu
const PATH_PATTERN = /\/(?:home|Users|etc|var|tmp|opt|srv|root)\/[^\s"'<>]+/gu
const BEARER_PATTERN = /\bBearer\s+[a-z0-9._~+/=]+/giu
const KEY_PREFIX_PATTERN = /\b(?:sk|pk|rk|ak)-[A-Za-z0-9_-]{6,}\b/gu
const GOOGLE_KEY_PATTERN = /\bAIza[0-9A-Za-z_-]{20,}\b/gu
const GITHUB_KEY_PATTERN = /\bgh[pousr]_[A-Za-z0-9]{20,}\b/gu
const SLACK_KEY_PATTERN = /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gu
const ASSIGN_PATTERN = /\b(api[_-]?key|apikey|access[_-]?token|auth[_-]?token|secret|password|authorization)\b\s*[:=]\s*["']?[^\s"',;]+/giu
const LONG_TOKEN_PATTERN = /\b(?=[A-Za-z0-9_-]{24,}\b)(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{24,}\b/gu
const IPV4_PATTERN = /\b(?:\d{1,3}\.){3}\d{1,3}\b/gu
const IPV6_PATTERN = /\b(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}\b/giu
const HOST_PATTERN = /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}\b/giu
const LOCALHOST_PATTERN = /\blocalhost\b/giu

/**
 * Remove keys, URLs, hosts, and local paths from text sent to the stick.
 * @param text - raw provider or protocol text.
 * @param secrets - extra literal secrets to remove.
 * @returns cleaned text.
 */
export function sanitizeSharedText(text: string, secrets: readonly string[] = []): string {
  let cleaned = text
  for (const secret of secrets) {
    if (secret.length > 0) cleaned = cleaned.split(secret).join('[key]')
  }
  return cleaned
    .replace(URL_PATTERN, '[url]')
    .replace(PATH_PATTERN, '[path]')
    .replace(BEARER_PATTERN, 'Bearer [key]')
    .replace(KEY_PREFIX_PATTERN, '[key]')
    .replace(GOOGLE_KEY_PATTERN, '[key]')
    .replace(GITHUB_KEY_PATTERN, '[key]')
    .replace(SLACK_KEY_PATTERN, '[key]')
    .replace(ASSIGN_PATTERN, (_match, name: string) => `${name}=[key]`)
    .replace(LONG_TOKEN_PATTERN, '[key]')
    .replace(IPV4_PATTERN, '[host]')
    .replace(IPV6_PATTERN, '[host]')
    .replace(HOST_PATTERN, '[host]')
    .replace(LOCALHOST_PATTERN, '[host]')
}

/**
 * Keep only the failure facts the stick needs and clean their text.
 * @param failure - provider failure.
 * @param secrets - extra literal secrets to remove.
 * @returns a detached, cleaned failure.
 */
export function sanitizeFailure(failure: LlmFailure, secrets: readonly string[] = []): LlmFailure {
  return {
    message: sanitizeSharedText(failure.message, secrets),
    code: failure.code,
    ...failure.status === undefined ? {} : { status: failure.status },
    ...failure.providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs: failure.providerRetryAfterMs },
    ...failure.providerRetryAfterSource === undefined
      ? {}
      : { providerRetryAfterSource: sanitizeSharedText(failure.providerRetryAfterSource, secrets) },
    ...failure.requestId === undefined
      ? {}
      : { requestId: brandString<ProviderRequestId>(sanitizeSharedText(failure.requestId, secrets)) },
    ...failure.offloadImages === undefined ? {} : { offloadImages: failure.offloadImages },
  }
}

/**
 * Clean one stream chunk before sending it to the stick. Content chunks pass
 * through unchanged; terminal metadata that names the owner's provider or
 * carries adapter-private replay state is removed, and failure text is cleaned.
 * @param chunk - provider chunk.
 * @param secrets - extra literal secrets to remove.
 * @returns the chunk to send.
 */
export function sanitizeChunk(chunk: StreamChunk, secrets: readonly string[] = []): StreamChunk {
  if (chunk.type !== 'finish') return chunk
  const { replayState: _replayState, answeringLink: _answeringLink, ...rest } = chunk
  if (rest.reason.kind === 'error' || rest.reason.kind === 'aborted') {
    return {
      ...rest,
      reason: { ...rest.reason, failure: sanitizeFailure(rest.reason.failure, secrets) },
    }
  }
  return rest
}
