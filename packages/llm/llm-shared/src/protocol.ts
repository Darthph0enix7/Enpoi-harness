/**
 * Wire protocol for the `model` link stream.
 *
 * One stream carries the permitted model list (kept open for pushes), one
 * model request and its answer, or one image upload. Messages are
 * newline-delimited JSON. The link already splits large payloads into 64 KiB
 * frames and applies credit back-pressure, so a message larger than one frame
 * is reassembled here with fixed upper bounds.
 *
 * @module @deepseek-ai/dsh-llm-shared/protocol
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { AttachmentId, ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type {
  ContentBlock,
  LlmFailure,
  LlmPoolFailureCategory,
  LlmPoolFailureScope,
  MessageId,
  MessageSource,
  RequestMessage,
  StreamChunk,
  ToolCallId,
  ToolSchema,
} from '@deepseek-ai/dsh-llm'
import { isBase64Url, type JsonObject } from '@deepseek-ai/dsh-api-relay/protocol'

/** Stream kind used for model sharing. */
export const MODEL_STREAM_KIND = 'model'

/** Protocol version carried in the stream header. */
export const MODEL_PROTOCOL_VERSION = 1

/** Maximum serialized size of one model request, in bytes. */
export const MAX_MODEL_REQUEST_BYTES = 16 * 1024 * 1024

/** Maximum serialized size of one wire message, in bytes. */
export const MAX_MODEL_MESSAGE_BYTES = 16 * 1024 * 1024

/** Maximum serialized size of one model list message, in bytes. */
export const MAX_MODEL_LIST_BYTES = 256 * 1024

/** Maximum encoded image bytes accepted over the link. */
export const MAX_MODEL_IMAGE_BYTES = 8 * 1024 * 1024

/** Maximum serialized size of one image upload message, in bytes. */
export const MAX_MODEL_IMAGE_MESSAGE_BYTES = 12 * 1024 * 1024

/** Maximum bytes buffered for model streams on one link. */
export const MAX_MODEL_LINK_BUFFER_BYTES = 32 * 1024 * 1024

/** Maximum model request streams running at once on one link. */
export const MAX_MODEL_RUNNING_REQUESTS = 32

/** Time allowed to receive one request or image message, in milliseconds. */
export const MODEL_REQUEST_DEADLINE_MS = 30_000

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

/** Maximum length of one search query. */
export const MAX_SEARCH_QUERY_LENGTH = 4096

/** Maximum number of results a stick may ask for in one search. */
export const MAX_SEARCH_MAX_RESULTS = 50

/** Maximum number of sources accepted in one search result. */
export const MAX_SEARCH_SOURCES = 50

/** Maximum length of a source URL. */
export const MAX_SEARCH_URL_LENGTH = 2048

/** Maximum length of a source title. */
export const MAX_SEARCH_TITLE_LENGTH = 1024

/** Maximum length of a source snippet. */
export const MAX_SEARCH_SNIPPET_LENGTH = 4096

/** Maximum length of a source summary. */
export const MAX_SEARCH_SUMMARY_LENGTH = 8192

/** Maximum length of a source publication timestamp. */
export const MAX_SEARCH_PUBLISHED_AT_LENGTH = 128

/** Maximum length of provider answer text in one search result. */
export const MAX_SEARCH_CONTENT_LENGTH = 64 * 1024

/** Maximum serialized size of one search message, in bytes. */
export const MAX_SEARCH_MESSAGE_BYTES = 256 * 1024

/** Maximum searches running at once for one stick. */
export const MAX_SEARCH_RUNNING_PER_STICK = 4

/** Maximum searches accepted for one stick in one rate window. */
export const MAX_SEARCHES_PER_MINUTE = 30

/** Rate-limit window for searches per stick, in milliseconds. */
export const SEARCH_RATE_WINDOW_MS = 60_000

/** Time allowed for one server-side search, in milliseconds. */
export const SEARCH_TIMEOUT_MS = 30_000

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
  readonly op: 'list' | 'request' | 'image' | 'lease' | 'search'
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
  readonly grantId: string
  readonly stickId: string
  readonly machineId: string | null
  readonly provider: string
  readonly model: string
  readonly dailyTokenLimit?: number | null
  readonly createdAt: number
}

/** Input for creating or updating one model permission. */
export interface SetModelPermissionInput {
  readonly grantId: string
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
  readonly system?: string
  readonly tools?: readonly ToolSchema[]
  readonly reasoningEffort?: string
  readonly temperature?: number
  readonly maxTokens?: number
  readonly stop?: readonly string[]
}

/** One image upload sent by the stick. */
export interface ModelImageUpload {
  readonly mediaType: ImageMediaType
  readonly name?: string
  /** Canonical base64url encoded image bytes. */
  readonly data: string
}

/** One search request sent by the stick. The stick's model route is never forwarded. */
export interface SharedSearchRequest {
  readonly query: string
  readonly maxResults?: number
  readonly runId: string
}

/** One citeable source in a shared search result. */
export interface SharedSearchSource {
  readonly url: string
  readonly title?: string
  readonly snippet?: string
  readonly summary?: string
  readonly publishedAt?: string
}

/** One search result sent by the owner device. */
export interface SharedSearchResult {
  readonly content?: string
  readonly sources: readonly SharedSearchSource[]
  readonly truncated: boolean
}

/** Messages exchanged on a `model` stream. */
export type ModelWireMessage =
  | { readonly type: 'list'; readonly models: readonly SharedModelInfo[] }
  | { readonly type: 'request'; readonly request: SharedModelRequest }
  | { readonly type: 'chunk'; readonly chunk: StreamChunk }
  | { readonly type: 'error'; readonly failure: LlmFailure }
  | { readonly type: 'image'; readonly image: ModelImageUpload }
  | { readonly type: 'image-ref'; readonly ref: ImageAttachmentRef }
  | { readonly type: 'search-result'; readonly result: SharedSearchResult }

/** Maximum length of a sharing password accepted over the link. */
export const MAX_LEASE_PASSWORD_LENGTH = 1024

/** Maximum length of a stick run id. */
export const MAX_LEASE_RUN_ID_LENGTH = 128

/** Maximum length of a resume key. */
export const MAX_LEASE_RESUME_KEY_LENGTH = 256

/** Maximum length of a lease end reason. */
export const MAX_LEASE_REASON_LENGTH = 64

/** Why a sharing lease ended. */
export type LeaseEndReason =
  | 'finish'
  | 'unplug'
  | 'revoked'
  | 'sharing-removed'
  | 'password-changed'
  | 'link-lost'
  | 'idle'
  | 'replaced'
  | 'ended'
  | 'server-restart'
  | 'grant-changed'
  | 'shutdown'

const LEASE_END_REASONS: readonly LeaseEndReason[] = [
  'finish', 'unplug', 'revoked', 'sharing-removed', 'password-changed',
  'link-lost', 'idle', 'replaced', 'ended', 'server-restart', 'grant-changed', 'shutdown',
]

/**
 * Map an arbitrary reason string to a known lease end reason.
 * @param value - reason text.
 * @returns a known reason, or `ended`.
 */
export function normalizeLeaseEndReason(value: string): LeaseEndReason {
  return LEASE_END_REASONS.includes(value as LeaseEndReason) ? value as LeaseEndReason : 'ended'
}

/** Stable failure codes for a lease stream. */
export type LeaseErrorCode =
  | 'not-configured'
  | 'wrong-password'
  | 'locked'
  | 'not-approved'
  | 'resume-failed'
  | 'invalid-request'
  | 'no-link'
  | 'failed'

const LEASE_ERROR_CODES: readonly LeaseErrorCode[] = [
  'not-configured', 'wrong-password', 'locked', 'not-approved',
  'resume-failed', 'invalid-request', 'no-link', 'failed',
]

/** Safe lease state shown to the stick. */
export interface LeaseStateInfo {
  readonly configured: boolean
  readonly locked: boolean
  readonly triesLeft: number
  readonly active: boolean
  readonly models: readonly SharedModelInfo[]
  readonly endedReason?: LeaseEndReason
  /** Whether the owner device can run web searches for this lease. */
  readonly search?: boolean
}

/** Messages sent by the stick on a `lease` stream. */
export type LeaseClientMessage =
  | { readonly type: 'lease-status' }
  | { readonly type: 'lease-capabilities'; readonly search: boolean }
  | { readonly type: 'lease-signin'; readonly password: string; readonly runId: string }
  | { readonly type: 'lease-resume'; readonly runId: string; readonly resumeKey: string }
  | { readonly type: 'lease-end'; readonly reason: LeaseEndReason }
  | { readonly type: 'lease-task'; readonly running: boolean }

/** Messages sent by the owner device on a `lease` stream. */
export type LeaseServerMessage =
  | { readonly type: 'lease-state'; readonly state: LeaseStateInfo }
  | { readonly type: 'lease-granted'; readonly leaseId: string; readonly resumeKey: string; readonly runId: string; readonly models: readonly SharedModelInfo[]; readonly search?: boolean }
  | { readonly type: 'lease-ended'; readonly reason: LeaseEndReason }
  | { readonly type: 'lease-error'; readonly code: LeaseErrorCode; readonly message: string; readonly triesLeft?: number; readonly locked?: boolean }
  | { readonly type: 'error'; readonly failure: LlmFailure }

function leaseEndReasonField(value: unknown, label: string): LeaseEndReason {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_LEASE_REASON_LENGTH) {
    fail('invalid-value', `${label} is out of range`)
  }
  return LEASE_END_REASONS.includes(value as LeaseEndReason) ? value as LeaseEndReason : 'ended'
}

function leaseErrorCodeField(value: unknown, label: string): LeaseErrorCode {
  if (typeof value !== 'string' || !LEASE_ERROR_CODES.includes(value as LeaseErrorCode)) {
    fail('invalid-value', `${label} is invalid`)
  }
  return value as LeaseErrorCode
}

function leaseRunIdField(value: unknown, label: string): string {
  const runId = textField(value, label, MAX_LEASE_RUN_ID_LENGTH)
  if (!/^[A-Za-z0-9._-]+$/u.test(runId)) fail('invalid-value', `${label} has forbidden characters`)
  return runId
}

function leaseResumeKeyField(value: unknown, label: string): string {
  const key = textField(value, label, MAX_LEASE_RESUME_KEY_LENGTH)
  if (!/^[A-Za-z0-9_-]+$/u.test(key)) fail('invalid-value', `${label} has forbidden characters`)
  return key
}

function leasePasswordField(value: unknown, label: string): string {
  if (typeof value !== 'string') fail('malformed', `${label} must be a string`)
  if (value.length < 1 || value.length > MAX_LEASE_PASSWORD_LENGTH) fail('invalid-value', `${label} length is out of range`)
  return value
}

function parseLeaseStateInfo(value: unknown, label: string): LeaseStateInfo {
  if (!isRecord(value)) fail('malformed', `${label} must be an object`)
  exactKeys(value, ['configured', 'locked', 'triesLeft', 'active', 'models'], ['endedReason', 'search'], label)
  if (typeof value.configured !== 'boolean') fail('malformed', `${label}.configured must be a boolean`)
  if (typeof value.locked !== 'boolean') fail('malformed', `${label}.locked must be a boolean`)
  if (typeof value.triesLeft !== 'number' || !Number.isSafeInteger(value.triesLeft) || value.triesLeft < 0 || value.triesLeft > 5) {
    fail('invalid-value', `${label}.triesLeft is out of range`)
  }
  if (typeof value.active !== 'boolean') fail('malformed', `${label}.active must be a boolean`)
  if (!Array.isArray(value.models) || value.models.length > 1024) fail('invalid-value', `${label}.models is out of range`)
  const models = value.models.map((entry, index) => parseSharedModelInfo(entry, `${label}.models[${String(index)}]`))
  const endedReason = value.endedReason === undefined ? undefined : leaseEndReasonField(value.endedReason, `${label}.endedReason`)
  const search = value.search === undefined ? undefined : booleanField(value.search, `${label}.search`)
  return {
    configured: value.configured,
    locked: value.locked,
    triesLeft: value.triesLeft,
    active: value.active,
    models,
    ...endedReason === undefined ? {} : { endedReason },
    ...search === undefined ? {} : { search },
  }
}

/**
 * Parse one lease message sent by the stick.
 * @param line - one JSON line without the trailing newline.
 * @returns the validated message.
 */
export function parseLeaseClientMessage(line: string): LeaseClientMessage {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    fail('malformed', 'lease message is not valid JSON')
  }
  if (!isRecord(parsed)) fail('malformed', 'lease message must be an object')
  const type = parsed.type
  if (typeof type !== 'string') fail('malformed', 'lease message.type must be a string')
  switch (type) {
    case 'lease-status':
      exactKeys(parsed, ['type'], [], 'lease status message')
      return { type: 'lease-status' }
    case 'lease-capabilities':
      exactKeys(parsed, ['type', 'search'], [], 'lease capabilities message')
      if (typeof parsed.search !== 'boolean') fail('malformed', 'lease capabilities message.search must be a boolean')
      return { type: 'lease-capabilities', search: parsed.search }
    case 'lease-signin':
      exactKeys(parsed, ['type', 'password', 'runId'], [], 'lease sign-in message')
      return {
        type: 'lease-signin',
        password: leasePasswordField(parsed.password, 'lease sign-in message.password'),
        runId: leaseRunIdField(parsed.runId, 'lease sign-in message.runId'),
      }
    case 'lease-resume':
      exactKeys(parsed, ['type', 'runId', 'resumeKey'], [], 'lease resume message')
      return {
        type: 'lease-resume',
        runId: leaseRunIdField(parsed.runId, 'lease resume message.runId'),
        resumeKey: leaseResumeKeyField(parsed.resumeKey, 'lease resume message.resumeKey'),
      }
    case 'lease-end':
      exactKeys(parsed, ['type', 'reason'], [], 'lease end message')
      return { type: 'lease-end', reason: leaseEndReasonField(parsed.reason, 'lease end message.reason') }
    case 'lease-task':
      exactKeys(parsed, ['type', 'running'], [], 'lease task message')
      if (typeof parsed.running !== 'boolean') fail('malformed', 'lease task message.running must be a boolean')
      return { type: 'lease-task', running: parsed.running }
    default:
      fail('invalid-value', `unknown lease message type ${type}`)
  }
}

/**
 * Parse one lease message sent by the owner device.
 * @param line - one JSON line without the trailing newline.
 * @returns the validated message.
 */
export function parseLeaseServerMessage(line: string): LeaseServerMessage {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    fail('malformed', 'lease message is not valid JSON')
  }
  if (!isRecord(parsed)) fail('malformed', 'lease message must be an object')
  const type = parsed.type
  if (typeof type !== 'string') fail('malformed', 'lease message.type must be a string')
  switch (type) {
    case 'lease-state':
      exactKeys(parsed, ['type', 'state'], [], 'lease state message')
      return { type: 'lease-state', state: parseLeaseStateInfo(parsed.state, 'lease state message.state') }
    case 'lease-granted': {
      exactKeys(parsed, ['type', 'leaseId', 'resumeKey', 'runId', 'models'], ['search'], 'lease granted message')
      if (!Array.isArray(parsed.models) || parsed.models.length > 1024) fail('invalid-value', 'lease granted message.models is out of range')
      const search = parsed.search === undefined ? undefined : booleanField(parsed.search, 'lease granted message.search')
      return {
        type: 'lease-granted',
        leaseId: textField(parsed.leaseId, 'lease granted message.leaseId', MAX_MODEL_TEXT_LENGTH),
        resumeKey: leaseResumeKeyField(parsed.resumeKey, 'lease granted message.resumeKey'),
        runId: leaseRunIdField(parsed.runId, 'lease granted message.runId'),
        models: parsed.models.map((entry, index) => parseSharedModelInfo(entry, `lease granted message.models[${String(index)}]`)),
        ...search === undefined ? {} : { search },
      }
    }
    case 'lease-ended':
      exactKeys(parsed, ['type', 'reason'], [], 'lease ended message')
      return { type: 'lease-ended', reason: leaseEndReasonField(parsed.reason, 'lease ended message.reason') }
    case 'lease-error': {
      exactKeys(parsed, ['type', 'code', 'message'], ['triesLeft', 'locked'], 'lease error message')
      const triesLeft = parsed.triesLeft
      if (triesLeft !== undefined && (typeof triesLeft !== 'number' || !Number.isSafeInteger(triesLeft) || triesLeft < 0 || triesLeft > 5)) {
        fail('invalid-value', 'lease error message.triesLeft is out of range')
      }
      const locked = parsed.locked
      if (locked !== undefined && typeof locked !== 'boolean') fail('malformed', 'lease error message.locked must be a boolean')
      return {
        type: 'lease-error',
        code: leaseErrorCodeField(parsed.code, 'lease error message.code'),
        message: typeof parsed.message === 'string' ? parsed.message.slice(0, 512) : 'lease error',
        ...triesLeft === undefined ? {} : { triesLeft },
        ...locked === undefined ? {} : { locked },
      }
    }
    case 'error':
      exactKeys(parsed, ['type', 'failure'], [], 'lease error message')
      return { type: 'error', failure: parseFailure(parsed.failure) }
    default:
      fail('invalid-value', `unknown lease message type ${type}`)
  }
}

/**
 * Serialize one lease message sent by the stick.
 * @param message - validated message.
 * @returns the encoded bytes.
 */
export function encodeLeaseClientMessage(message: LeaseClientMessage): Uint8Array {
  return new Uint8Array(Buffer.from(`${JSON.stringify(message)}\n`, 'utf8'))
}

/**
 * Serialize one lease message sent by the owner device.
 * @param message - validated message.
 * @returns the encoded bytes.
 */
export function encodeLeaseServerMessage(message: LeaseServerMessage): Uint8Array {
  return new Uint8Array(Buffer.from(`${JSON.stringify(message)}\n`, 'utf8'))
}

/** Structured model protocol failure. */
export class ModelProtocolError extends Error {
  /** Stable machine-readable failure code. */
  readonly code: 'malformed' | 'unknown-field' | 'missing-field' | 'too-large' | 'invalid-value' | 'timeout'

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
  const contextWindow = optionalPositiveInteger(value.contextWindow, `${label}.contextWindow`)
  const maxOutputTokens = optionalPositiveInteger(value.maxOutputTokens, `${label}.maxOutputTokens`)
  const reasoning = booleanField(value.reasoning, `${label}.reasoning`)
  const images = booleanField(value.images, `${label}.images`)
  const tools = booleanField(value.tools, `${label}.tools`)
  const reasoningEfforts = parseReasoningEfforts(value.reasoningEfforts, `${label}.reasoningEfforts`)
  const defaultReasoningEffort = optionalText(value.defaultReasoningEffort, `${label}.defaultReasoningEffort`, MAX_MODEL_TEXT_LENGTH)
  return {
    id: textField(value.id, `${label}.id`, MAX_MODEL_TEXT_LENGTH),
    name: textField(value.name, `${label}.name`, MAX_MODEL_TEXT_LENGTH),
    ...contextWindow === undefined ? {} : { contextWindow },
    ...maxOutputTokens === undefined ? {} : { maxOutputTokens },
    ...reasoning === undefined ? {} : { reasoning },
    ...images === undefined ? {} : { images },
    ...tools === undefined ? {} : { tools },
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
  if (value.op !== 'list' && value.op !== 'request' && value.op !== 'image' && value.op !== 'lease' && value.op !== 'search') {
    fail('invalid-value', 'model header.op must be list, request, image, lease, or search')
  }
  return { v: 1, requestId, op: value.op }
}

const IMAGE_MEDIA_TYPES: readonly ImageMediaType[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

function imageMediaTypeField(value: unknown, label: string): ImageMediaType {
  if (typeof value !== 'string' || !IMAGE_MEDIA_TYPES.includes(value as ImageMediaType)) {
    fail('invalid-value', `${label} must be a supported image media type`)
  }
  return value as ImageMediaType
}

function parseImageAttachmentRef(value: unknown, label: string): ImageAttachmentRef {
  if (!isRecord(value)) fail('malformed', `${label} must be an object`)
  exactKeys(value, ['attachmentId', 'mediaType', 'bytes', 'width', 'height'], ['name', 'originalDimensions'], label)
  const attachmentId = textField(value.attachmentId, `${label}.attachmentId`, MAX_MODEL_TEXT_LENGTH)
  const mediaType = imageMediaTypeField(value.mediaType, `${label}.mediaType`)
  const bytes = positiveInteger(value.bytes, `${label}.bytes`)
  const width = positiveInteger(value.width, `${label}.width`)
  const height = positiveInteger(value.height, `${label}.height`)
  const name = optionalText(value.name, `${label}.name`, MAX_MODEL_TEXT_LENGTH)
  let originalDimensions: { readonly width: number; readonly height: number } | undefined
  if (value.originalDimensions !== undefined) {
    if (!isRecord(value.originalDimensions)) fail('malformed', `${label}.originalDimensions must be an object`)
    exactKeys(value.originalDimensions, ['width', 'height'], [], `${label}.originalDimensions`)
    originalDimensions = {
      width: positiveInteger(value.originalDimensions.width, `${label}.originalDimensions.width`),
      height: positiveInteger(value.originalDimensions.height, `${label}.originalDimensions.height`),
    }
  }
  return {
    attachmentId: brandString<AttachmentId>(attachmentId),
    mediaType,
    bytes,
    width,
    height,
    ...name === undefined ? {} : { name },
    ...originalDimensions === undefined ? {} : { originalDimensions },
  }
}

function parseImageUpload(value: unknown): ModelImageUpload {
  if (!isRecord(value)) fail('malformed', 'model image must be an object')
  exactKeys(value, ['mediaType', 'data'], ['name'], 'model image')
  const mediaType = imageMediaTypeField(value.mediaType, 'model image.mediaType')
  const data = textField(value.data, 'model image.data', MAX_MODEL_IMAGE_MESSAGE_BYTES)
  if (!isBase64Url(data)) fail('malformed', 'model image.data must be canonical base64url')
  const decoded = Buffer.from(data, 'base64url')
  if (decoded.byteLength === 0 || decoded.byteLength > MAX_MODEL_IMAGE_BYTES) {
    fail('too-large', `model image exceeds ${String(MAX_MODEL_IMAGE_BYTES)} bytes`)
  }
  const name = optionalText(value.name, 'model image.name', MAX_MODEL_TEXT_LENGTH)
  return { mediaType, data, ...name === undefined ? {} : { name } }
}

/**
 * Validate a message source. The wire carries only the four sources a provider
 * route can use; the stick reduces every producer-specific source to one of them.
 */
function parseSource(value: unknown, label: string): MessageSource {
  if (!isRecord(value)) fail('malformed', `${label} must be an object`)
  switch (value.kind) {
    case 'user':
      exactKeys(value, ['kind'], [], label)
      return { kind: 'user' }
    case 'system-prompt':
      exactKeys(value, ['kind'], [], label)
      return { kind: 'system-prompt' }
    case 'model':
      exactKeys(value, ['kind', 'provider', 'model'], [], label)
      return {
        kind: 'model',
        provider: textField(value.provider, `${label}.provider`, MAX_MODEL_TEXT_LENGTH),
        model: textField(value.model, `${label}.model`, MAX_MODEL_TEXT_LENGTH),
      }
    case 'tool':
      exactKeys(value, ['kind', 'callId'], [], label)
      return { kind: 'tool', callId: brandString<ToolCallId>(textField(value.callId, `${label}.callId`, MAX_MODEL_TEXT_LENGTH)) }
    default:
      fail('invalid-value', `${label}.kind is invalid`)
  }
}

function parseContentBlock(value: unknown, label: string): ContentBlock {
  if (!isRecord(value)) fail('malformed', `${label} must be an object`)
  const type = value.type
  if (typeof type !== 'string') fail('malformed', `${label}.type must be a string`)
  switch (type) {
    case 'text': {
      exactKeys(value, ['type', 'text'], [], label)
      if (typeof value.text !== 'string') fail('malformed', `${label}.text must be a string`)
      return { type: 'text', text: value.text }
    }
    case 'reasoning': {
      exactKeys(value, ['type', 'text'], [], label)
      if (typeof value.text !== 'string') fail('malformed', `${label}.text must be a string`)
      return { type: 'reasoning', text: value.text }
    }
    case 'image': {
      exactKeys(value, ['type', 'attachment'], ['offloaded'], label)
      const attachment = parseImageAttachmentRef(value.attachment, `${label}.attachment`)
      if (value.offloaded !== undefined && value.offloaded !== true) fail('invalid-value', `${label}.offloaded must be true`)
      return {
        type: 'image',
        attachment,
        ...value.offloaded === true ? { offloaded: true as const } : {},
      }
    }
    case 'file':
      fail('invalid-value', `${label}: file blocks are not accepted; convert files to text before sending`)
    case 'tool-call': {
      exactKeys(value, ['type', 'id', 'name', 'arguments'], [], label)
      const id = textField(value.id, `${label}.id`, MAX_MODEL_TEXT_LENGTH)
      const name = textField(value.name, `${label}.name`, MAX_MODEL_TEXT_LENGTH)
      if (typeof value.arguments !== 'string') fail('malformed', `${label}.arguments must be a string`)
      return { type: 'tool-call', id: brandString<ToolCallId>(id), name, arguments: value.arguments }
    }
    case 'tool-addition': {
      exactKeys(value, ['type', 'toolName'], [], label)
      return { type: 'tool-addition', toolName: textField(value.toolName, `${label}.toolName`, MAX_MODEL_TEXT_LENGTH) }
    }
    case 'tool-removal': {
      exactKeys(value, ['type', 'toolName'], [], label)
      return { type: 'tool-removal', toolName: textField(value.toolName, `${label}.toolName`, MAX_MODEL_TEXT_LENGTH) }
    }
    default:
      fail('invalid-value', `${label} has unknown block type ${type}`)
  }
}

function parseMessage(value: unknown, index: number): RequestMessage {
  const label = `request.messages[${String(index)}]`
  if (!isRecord(value)) fail('malformed', `${label} must be an object`)
  const role = value.role
  if (typeof role !== 'string' || !['system', 'developer', 'user', 'assistant', 'tool'].includes(role)) {
    fail('invalid-value', `${label}.role is invalid`)
  }
  const optional = role === 'tool' ? ['id', 'source', 'toolCallId', 'isError'] : ['id', 'source']
  exactKeys(value, ['role', 'content'], optional, label)
  if (!Array.isArray(value.content)) fail('malformed', `${label}.content must be an array`)
  const content = value.content.map((block, blockIndex) => parseContentBlock(block, `${label}.content[${String(blockIndex)}]`))
  const id = optionalText(value.id, `${label}.id`, MAX_MODEL_TEXT_LENGTH)
  const source = value.source === undefined ? undefined : parseSource(value.source, `${label}.source`)
  if (role === 'user') {
    if ((id === undefined) !== (source === undefined)) {
      fail('invalid-value', `${label} must carry both id and source or neither`)
    }
  } else if (id === undefined || source === undefined) {
    fail('missing-field', `${label} must carry id and source`)
  }
  if (role === 'system' && source?.kind !== 'system-prompt') {
    fail('invalid-value', `${label}.source must be a system-prompt source`)
  }
  if (role === 'assistant' && source?.kind !== 'model') {
    fail('invalid-value', `${label}.source must be a model source`)
  }
  if (role === 'tool') {
    if (source?.kind !== 'tool') fail('invalid-value', `${label}.source must be a tool source`)
    const toolCallId = textField(value.toolCallId, `${label}.toolCallId`, MAX_MODEL_TEXT_LENGTH)
    if (source.callId !== toolCallId) fail('invalid-value', `${label}.toolCallId must match source.callId`)
    if (value.isError !== undefined && typeof value.isError !== 'boolean') fail('malformed', `${label}.isError must be a boolean`)
    return {
      role: 'tool',
      id: brandString<MessageId>(id ?? ''),
      content,
      source,
      toolCallId: brandString<ToolCallId>(toolCallId),
      ...value.isError === undefined ? {} : { isError: value.isError },
    }
  }
  return {
    role: role as 'system' | 'developer' | 'user' | 'assistant',
    content,
    ...id === undefined ? {} : { id: brandString<MessageId>(id) },
    ...source === undefined ? {} : { source },
  } as RequestMessage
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
    'system', 'tools', 'reasoningEffort', 'temperature', 'maxTokens', 'stop',
  ], 'model request')
  const model = textField(value.model, 'model request.model', MAX_MODEL_TEXT_LENGTH)
  if (!Array.isArray(value.messages) || value.messages.length > MAX_MODEL_MESSAGES) {
    fail('invalid-value', 'model request.messages is out of range')
  }
  const messages = value.messages.map((entry, index) => parseMessage(entry, index))
  let system: string | undefined
  if (value.system !== undefined) {
    if (typeof value.system !== 'string') fail('malformed', 'model request.system must be a string')
    system = value.system
  }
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
    ...system === undefined ? {} : { system },
    ...tools === undefined ? {} : { tools },
    ...reasoningEffort === undefined ? {} : { reasoningEffort },
    ...temperature === undefined ? {} : { temperature },
    ...maxTokens === undefined ? {} : { maxTokens },
    ...stop === undefined ? {} : { stop },
  }
}

function parsePool(value: unknown): LlmFailure['pool'] {
  if (value === undefined) return undefined
  if (!isRecord(value)) fail('malformed', 'model error failure.pool must be an object')
  exactKeys(value, ['category', 'scope', 'attempts'], ['resetAt'], 'model error failure.pool')
  const category = textField(value.category, 'model error failure.pool.category', 64)
  const scope = textField(value.scope, 'model error failure.pool.scope', 64)
  if (!Array.isArray(value.attempts)) fail('malformed', 'model error failure.pool.attempts must be an array')
  const resetAt = value.resetAt
  if (resetAt !== undefined && (typeof resetAt !== 'number' || !Number.isFinite(resetAt))) {
    fail('invalid-value', 'model error failure.pool.resetAt is invalid')
  }
  return {
    category: category as LlmPoolFailureCategory,
    scope: scope as LlmPoolFailureScope,
    ...resetAt === undefined ? {} : { resetAt },
    attempts: [],
  }
}

function parseFailure(value: unknown): LlmFailure {
  if (!isRecord(value)) fail('malformed', 'model error failure must be an object')
  exactKeys(value, ['message', 'code'], ['status', 'providerRetryAfterMs', 'offloadImages', 'pool'], 'model error failure')
  const message = typeof value.message === 'string' && value.message.length > 0
    ? value.message.slice(0, 4096)
    : 'provider error'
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
  const offloadImages = value.offloadImages
  if (offloadImages !== undefined && (typeof offloadImages !== 'number' || !Number.isSafeInteger(offloadImages) || offloadImages <= 0)) {
    fail('invalid-value', 'model error failure.offloadImages is invalid')
  }
  const pool = parsePool(value.pool)
  return {
    message,
    code,
    ...status === undefined ? {} : { status },
    ...providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs },
    ...offloadImages === undefined ? {} : { offloadImages },
    ...pool === undefined ? {} : { pool },
  }
}

function parseChunk(value: unknown): StreamChunk {
  if (!isRecord(value)) fail('malformed', 'model chunk must be an object')
  if (typeof value.type !== 'string') fail('malformed', 'model chunk.type must be a string')
  return value as unknown as StreamChunk
}

function searchTextField(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string') fail('malformed', `${label} must be a string`)
  if (value.length < 1 || value.length > max) fail('invalid-value', `${label} length is out of range`)
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) fail('invalid-value', `${label} contains control characters`)
  return value
}

function optionalSearchText(value: unknown, label: string, max: number): string | undefined {
  if (value === undefined) return undefined
  return searchTextField(value, label, max)
}

function searchUrlField(value: unknown, label: string): string {
  const url = searchTextField(value, label, MAX_SEARCH_URL_LENGTH)
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    fail('invalid-value', `${label} must be an http or https URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    fail('invalid-value', `${label} must be an http or https URL`)
  }
  return url
}

function parseSearchRequest(value: unknown, label: string): SharedSearchRequest {
  if (!isRecord(value)) fail('malformed', `${label} must be an object`)
  exactKeys(value, ['query', 'runId'], ['maxResults'], label)
  const query = searchTextField(value.query, `${label}.query`, MAX_SEARCH_QUERY_LENGTH)
  const runId = leaseRunIdField(value.runId, `${label}.runId`)
  let maxResults: number | undefined
  if (value.maxResults !== undefined) {
    maxResults = positiveInteger(value.maxResults, `${label}.maxResults`)
    if (maxResults > MAX_SEARCH_MAX_RESULTS) fail('invalid-value', `${label}.maxResults is out of range`)
  }
  return {
    query,
    runId,
    ...maxResults === undefined ? {} : { maxResults },
  }
}

function parseSearchSource(value: unknown, label: string): SharedSearchSource {
  if (!isRecord(value)) fail('malformed', `${label} must be an object`)
  exactKeys(value, ['url'], ['title', 'snippet', 'summary', 'publishedAt'], label)
  const url = searchUrlField(value.url, `${label}.url`)
  const title = optionalSearchText(value.title, `${label}.title`, MAX_SEARCH_TITLE_LENGTH)
  const snippet = optionalSearchText(value.snippet, `${label}.snippet`, MAX_SEARCH_SNIPPET_LENGTH)
  const summary = optionalSearchText(value.summary, `${label}.summary`, MAX_SEARCH_SUMMARY_LENGTH)
  const publishedAt = optionalSearchText(value.publishedAt, `${label}.publishedAt`, MAX_SEARCH_PUBLISHED_AT_LENGTH)
  return {
    url,
    ...title === undefined ? {} : { title },
    ...snippet === undefined ? {} : { snippet },
    ...summary === undefined ? {} : { summary },
    ...publishedAt === undefined ? {} : { publishedAt },
  }
}

function parseSearchResult(value: unknown, label: string): SharedSearchResult {
  if (!isRecord(value)) fail('malformed', `${label} must be an object`)
  exactKeys(value, ['sources', 'truncated'], ['content'], label)
  const content = optionalSearchText(value.content, `${label}.content`, MAX_SEARCH_CONTENT_LENGTH)
  if (!Array.isArray(value.sources) || value.sources.length > MAX_SEARCH_SOURCES) {
    fail('invalid-value', `${label}.sources is out of range`)
  }
  if (typeof value.truncated !== 'boolean') fail('malformed', `${label}.truncated must be a boolean`)
  return {
    ...content === undefined ? {} : { content },
    sources: value.sources.map((entry, index) => parseSearchSource(entry, `${label}.sources[${String(index)}]`)),
    truncated: value.truncated,
  }
}

/**
 * Parse one search request message sent by the stick.
 * @param line - one JSON line without the trailing newline.
 * @returns the validated search request.
 */
export function parseModelSearchMessage(line: string): SharedSearchRequest {
  if (Buffer.byteLength(line, 'utf8') > MAX_SEARCH_MESSAGE_BYTES) {
    fail('too-large', `model search message exceeds ${String(MAX_SEARCH_MESSAGE_BYTES)} bytes`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    fail('malformed', 'model search message is not valid JSON')
  }
  if (!isRecord(parsed)) fail('malformed', 'model search message must be an object')
  exactKeys(parsed, ['type', 'search'], [], 'model search message')
  if (parsed.type !== 'search') fail('invalid-value', 'model search message.type must be search')
  return parseSearchRequest(parsed.search, 'model search message.search')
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
    case 'image-ref': {
      exactKeys(parsed, ['type', 'ref'], [], 'model image-ref message')
      return { type: 'image-ref', ref: parseImageAttachmentRef(parsed.ref, 'model image-ref message.ref') }
    }
    case 'search-result': {
      if (Buffer.byteLength(line, 'utf8') > MAX_SEARCH_MESSAGE_BYTES) {
        fail('too-large', `model search message exceeds ${String(MAX_SEARCH_MESSAGE_BYTES)} bytes`)
      }
      exactKeys(parsed, ['type', 'result'], [], 'model search-result message')
      return { type: 'search-result', result: parseSearchResult(parsed.result, 'model search-result message.result') }
    }
    case 'request':
    case 'image':
    case 'search':
      fail('invalid-value', 'the owner device does not accept a client message')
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
 * Parse one image upload message sent by the stick.
 * @param line - one JSON line without the trailing newline.
 * @returns the validated image upload.
 */
export function parseModelImageMessage(line: string): ModelImageUpload {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    fail('malformed', 'model image message is not valid JSON')
  }
  if (!isRecord(parsed)) fail('malformed', 'model image message must be an object')
  exactKeys(parsed, ['type', 'image'], [], 'model image message')
  if (parsed.type !== 'image') fail('invalid-value', 'model image message.type must be image')
  return parseImageUpload(parsed.image)
}

/**
 * Serialize one wire message as a newline-terminated UTF-8 line.
 * @param message - validated message.
 * @returns the encoded bytes.
 */
export function encodeModelWireMessage(message: ModelWireMessage): Uint8Array {
  if (message.type === 'search-result') parseSearchResult(message.result, 'model search-result message.result')
  const body = JSON.stringify(message)
  if (message.type === 'search-result' && Buffer.byteLength(body, 'utf8') > MAX_SEARCH_MESSAGE_BYTES) {
    fail('too-large', `model search message exceeds ${String(MAX_SEARCH_MESSAGE_BYTES)} bytes`)
  }
  return new Uint8Array(Buffer.from(`${body}\n`, 'utf8'))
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
 * Serialize one image upload message and enforce the image message limit.
 * @param image - validated image upload.
 * @returns the encoded bytes.
 */
export function encodeModelImageMessage(image: ModelImageUpload): Uint8Array {
  const message: ModelWireMessage = { type: 'image', image }
  const body = JSON.stringify(message)
  if (Buffer.byteLength(body, 'utf8') > MAX_MODEL_IMAGE_MESSAGE_BYTES) {
    fail('too-large', `model image message exceeds ${String(MAX_MODEL_IMAGE_MESSAGE_BYTES)} bytes`)
  }
  return new Uint8Array(Buffer.from(`${body}\n`, 'utf8'))
}

/**
 * Serialize one search request message and enforce the search message limit.
 * @param request - validated search request.
 * @returns the encoded bytes.
 */
export function encodeModelSearchMessage(request: SharedSearchRequest): Uint8Array {
  const message = { type: 'search', search: parseSearchRequest(request, 'model search request') }
  const body = JSON.stringify(message)
  if (Buffer.byteLength(body, 'utf8') > MAX_SEARCH_MESSAGE_BYTES) {
    fail('too-large', `model search message exceeds ${String(MAX_SEARCH_MESSAGE_BYTES)} bytes`)
  }
  return new Uint8Array(Buffer.from(`${body}\n`, 'utf8'))
}

/** Byte budget shared by model streams on one link. */
export interface WireBufferBudget {
  /** Reserve bytes for buffered input. */
  add(bytes: number): void
  /** Release bytes consumed from the buffer. */
  remove(bytes: number): void
}

/**
 * Read newline-delimited lines from a link stream with fixed bounds. The
 * reader never calls the stream iterator's `return`, so a caller that stops
 * early can still send an answer on the same stream. It scans only the newly
 * arrived chunk, so tiny chunks stay linear.
 */
export class WireLineReader {
  private readonly iterator: AsyncIterator<Uint8Array>
  private chunks: Buffer[] = []
  private buffered = 0
  private done = false
  private total = 0
  private released = false

  /**
   * @param stream - byte stream to read.
   * @param maxLineBytes - maximum bytes in one line.
   * @param maxTotalBytes - optional maximum bytes across all lines.
   * @param budget - optional shared buffer budget.
   */
  constructor(
    stream: AsyncIterable<Uint8Array>,
    private readonly maxLineBytes: number,
    private readonly maxTotalBytes?: number,
    private readonly budget?: WireBufferBudget,
  ) {
    this.iterator = stream[Symbol.asyncIterator]()
  }

  /** Read through a call, because release() can run while a read is waiting. */
  private isReleased(): boolean {
    return this.released
  }

  /**
   * Read the next line.
   * @returns the line without its newline, or undefined at the end of the stream.
   */
  async nextLine(): Promise<string | undefined> {
    if (this.released) throw new ModelProtocolError('timeout', 'model reader was released')
    for (;;) {
      const last = this.chunks[this.chunks.length - 1]
      if (last !== undefined) {
        const newline = last.indexOf(0x0a)
        if (newline >= 0) {
          const before = this.chunks.slice(0, -1)
          const line = Buffer.concat([...before, last.subarray(0, newline)])
          const rest = last.subarray(newline + 1)
          const consumed = this.buffered - last.byteLength + newline + 1
          this.chunks = rest.byteLength > 0 ? [rest] : []
          this.buffered = rest.byteLength
          this.budget?.remove(consumed)
          return this.accept(line)
        }
      }
      if (this.buffered > this.maxLineBytes) {
        fail('too-large', `model message exceeds ${String(this.maxLineBytes)} bytes`)
      }
      if (this.done) {
        if (this.buffered === 0) return undefined
        const line = Buffer.concat(this.chunks)
        const consumed = this.buffered
        this.chunks = []
        this.buffered = 0
        this.budget?.remove(consumed)
        return this.accept(line)
      }
      const result = await this.iterator.next()
      if (this.isReleased()) throw new ModelProtocolError('timeout', 'model reader was released')
      if (result.done === true) {
        this.done = true
        continue
      }
      const value = result.value
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      if (chunk.byteLength === 0) continue
      const newline = chunk.indexOf(0x0a)
      if (newline < 0 && this.buffered + chunk.byteLength > this.maxLineBytes) {
        fail('too-large', `model message exceeds ${String(this.maxLineBytes)} bytes`)
      }
      if (newline >= 0 && this.buffered + newline > this.maxLineBytes) {
        fail('too-large', `model message exceeds ${String(this.maxLineBytes)} bytes`)
      }
      this.budget?.add(chunk.byteLength)
      this.chunks.push(chunk)
      this.buffered += chunk.byteLength
    }
  }

  /** Release any bytes still buffered in the shared budget and stop reading. */
  release(): void {
    this.released = true
    if (this.buffered > 0) {
      this.budget?.remove(this.buffered)
      this.chunks = []
      this.buffered = 0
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

const FAILURE_TEXTS: Readonly<Record<string, string>> = {
  ABORTED: 'request aborted',
  ACCOUNT_QUOTA: 'account quota exceeded',
  ACCOUNT_SIGN_IN_REQUIRED: 'account sign-in required',
  ACCOUNT_TOKEN_INVALID: 'account token invalid',
  AUTH: 'authentication failed',
  CLIENT_UPGRADE_REQUIRED: 'client upgrade required',
  CONTENT_REFUSED: 'content refused',
  CONTEXT_WINDOW_EXCEEDED: 'context window exceeded',
  EMPTY_RESPONSE: 'empty response',
  ENTITLEMENT_GATED: 'entitlement gated',
  FREE_TIER_GATED: 'free tier gated',
  IDLE_TIMEOUT: 'provider idle timeout',
  IMAGE_OFFLOAD_REQUIRED: 'image offload required',
  INVALID_CONFIG: 'invalid configuration',
  INVALID_CREDENTIAL: 'invalid credential',
  INVALID_REQUEST: 'invalid request',
  INVALID_RESPONSE: 'invalid response',
  MALFORMED_RESPONSE: 'malformed response',
  MISSING_CREDENTIAL: 'missing credential',
  MODEL_CHAIN_EXHAUSTED: 'model chain exhausted',
  LEASE_ENDED: 'sharing lease ended',
  MODEL_NOT_PERMITTED: 'model not permitted',
  MODEL_UNSUPPORTED: 'model unavailable',
  NO_ADAPTER: 'no adapter',
  POLICY_REFUSAL: 'policy refusal',
  PROVIDER_MODEL_OUTAGE: 'provider model outage',
  PROVIDER_POOL_EXHAUSTED: 'provider pool exhausted',
  QUOTA: 'quota exceeded',
  RATE_LIMIT: 'rate limited',
  RATE_LIMIT_REFUSED: 'rate limit refused without reset',
  SEARCH_FAILED: 'web search failed',
  SEARCH_UNAVAILABLE: 'web search is not available',
  SERVER: 'provider server error',
  STREAM_CLOSED: 'stream closed',
  STREAM_CUT: 'stream cut',
  TIMEOUT: 'provider timeout',
  TRANSPORT: 'provider transport error',
  UNKNOWN_MODEL: 'unknown model',
  UNSUPPORTED_CONTENT: 'unsupported content',
  UNSUPPORTED_OPTION: 'unsupported option',
  UNSUPPORTED_REASONING_EFFORT: 'unsupported reasoning effort',
}

/**
 * Fixed short text for one failure code. Provider text never crosses the link.
 * @param code - provider-neutral failure code.
 * @returns a short non-empty text.
 */
export function failureTextForCode(code: string): string {
  return FAILURE_TEXTS[code] ?? 'provider error'
}

/**
 * Build the public failure sent to the stick: a fixed short text chosen by
 * code, plus status, retry-after, offload count, and the pool summary without
 * attempts. Provider text, request id, provider, and model are dropped.
 * @param failure - provider failure.
 * @returns the public failure.
 */
export function publicFailure(failure: LlmFailure): LlmFailure {
  const pool = failure.pool === undefined
    ? undefined
    : {
      category: failure.pool.category,
      scope: failure.pool.scope,
      ...failure.pool.resetAt === undefined ? {} : { resetAt: failure.pool.resetAt },
      attempts: [],
    }
  return {
    message: failureTextForCode(failure.code),
    code: failure.code,
    ...failure.status === undefined ? {} : { status: failure.status },
    ...failure.providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs: failure.providerRetryAfterMs },
    ...failure.offloadImages === undefined ? {} : { offloadImages: failure.offloadImages },
    ...pool === undefined ? {} : { pool },
  }
}

/**
 * Make one stream chunk public before sending it to the stick. Content chunks
 * pass through unchanged; terminal metadata that names the owner's provider or
 * carries adapter-private replay state is removed, and failure text is replaced
 * with the fixed public text.
 * @param chunk - provider chunk.
 * @returns the chunk to send.
 */
export function publicChunk(chunk: StreamChunk): StreamChunk {
  if (chunk.type !== 'finish') return chunk
  const { replayState: _replayState, answeringLink: _answeringLink, ...rest } = chunk
  if (rest.reason.kind === 'error' || rest.reason.kind === 'aborted') {
    return {
      ...rest,
      reason: { ...rest.reason, failure: publicFailure(rest.reason.failure) },
    }
  }
  return rest
}
