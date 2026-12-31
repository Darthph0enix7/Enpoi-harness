/**
 * Caller-side device control tools: one list of paired devices, discovered own
 * devices, USB sticks and approved computers; pending approvals; approve,
 * refuse, revoke and block; model sharing per device/stick; and the per-device
 * Allow/Ask/Off mode.
 *
 * The tools read the Host services directly (`connectionsService`,
 * `stickAccess`, `llmShared`) and never expose a secret: the sharing password
 * is reported only as `passwordSet`, and stick keys/signatures are projected
 * away. Mutations that grant access (approve, revoke, block, widen sharing,
 * unlock, widen exec mode) require `userConfirmed: true`; without it the tool
 * returns what would happen and asks the agent to ask its user. That is an
 * instruction-level safeguard, not proof that the user answered. Every
 * mutation is appended to the bounded exec audit log with the calling session.
 *
 * @module dsh-enpoi-peer-bridge/device-tools
 */

import type { Context } from '@deepseek-ai/cordis'
import type { JsonSchemaNode, ToolDefinition } from '@deepseek-ai/dsh-tools'
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { conformToSchema } from './remote-exec-tools.js'
import { buildPeerClient, stickPairingOf, type StickCallTarget } from './call-target.js'

/** Live-editable config the bridge already resolves before calling this module. */
export interface DeviceToolConfig {
  readonly pairingsPath: string
  readonly device?: string
  readonly maxReconnects?: number
}

/** Test seams for the device tools. */
export interface DeviceToolDeps {
  readonly fetch?: typeof fetch
  readonly webSocket?: (url: string) => unknown
  /** Audit log path; defaults to `<pairings dir>/connections/exec-audit.jsonl`. */
  readonly auditPath?: string
  /** Clock override. */
  readonly now?: () => number
  /** Tailnet discovery time limit in milliseconds; defaults to 3000. */
  readonly discoverTimeoutMs?: number
}

interface ToolFailure {
  readonly ok: false
  readonly error: { readonly code: string; readonly message: string; readonly endpoint?: string; readonly hint?: string }
}

const ERROR_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    code: { type: 'string' },
    message: { type: 'string' },
    endpoint: { type: 'string' },
    hint: { type: 'string' },
  },
  required: ['code', 'message'],
}

const MODEL_REF_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: { provider: { type: 'string' }, model: { type: 'string' } },
  required: ['provider', 'model'],
}

const SHARING_SELECTOR_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string' },
    family: { type: 'string' },
    provider: { type: 'string' },
    model: { type: 'string' },
  },
  required: ['kind'],
}

const LOCKED_STICKS_SCHEMA: JsonSchemaNode = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    properties: { stickId: { type: 'string' }, tries: { type: 'number' }, locked: { type: 'boolean' } },
    required: ['stickId', 'tries', 'locked'],
  },
}

const LEASES_SCHEMA: JsonSchemaNode = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    properties: {
      leaseId: { type: 'string' },
      stickId: { type: 'string' },
      machineId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      grantId: { type: 'string' },
      runId: { type: 'string' },
      models: { type: 'array', items: { type: 'string' } },
      taskRunning: { type: 'boolean' },
      linkLost: { type: 'boolean' },
    },
    required: ['leaseId', 'stickId', 'grantId', 'runId', 'models', 'taskRunning', 'linkLost'],
  },
}

const SHARED_MODEL_INFO_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    contextWindow: { type: 'number' },
    maxOutputTokens: { type: 'number' },
    reasoning: { type: 'boolean' },
    images: { type: 'boolean' },
    tools: { type: 'boolean' },
    reasoningEfforts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { id: { type: 'string' }, name: { type: 'string' } },
        required: ['id', 'name'],
      },
    },
    defaultReasoningEffort: { type: 'string' },
  },
  required: ['id', 'name'],
}

const PROVIDER_SHARING_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    providers: { type: 'string' },
    providerKeys: { type: 'boolean' },
    grants: { type: 'boolean' },
    effectiveProviders: { type: 'string' },
    effectiveProviderKeys: { type: 'string' },
  },
  required: ['providers', 'providerKeys', 'grants'],
}

const SHARING_STATUS_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    passwordSet: { type: 'boolean' },
    passwordDamaged: { type: 'boolean' },
    configDamaged: { type: 'boolean' },
    defaultSelector: SHARING_SELECTOR_SCHEMA,
    sharedModels: { type: 'array', items: MODEL_REF_SCHEMA },
    resolvedModels: { type: 'array', items: SHARED_MODEL_INFO_SCHEMA },
    lockedSticks: LOCKED_STICKS_SCHEMA,
    leases: LEASES_SCHEMA,
  },
  required: ['passwordSet', 'defaultSelector', 'sharedModels', 'resolvedModels', 'lockedSticks', 'leases'],
}

const PERMISSION_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    grantId: { type: 'string' },
    stickId: { type: 'string' },
    stickName: { type: 'string' },
    pcName: { type: 'string' },
    provider: { type: 'string' },
    model: { type: 'string' },
    dailyTokenLimit: { oneOf: [{ type: 'number' }, { type: 'null' }] },
    createdAt: { type: 'number' },
  },
  required: ['id', 'grantId', 'stickId', 'provider', 'model', 'createdAt'],
}

const OFFERABLE_MODEL_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    provider: { type: 'string' },
    model: { type: 'string' },
    name: { type: 'string' },
    contextWindow: { type: 'number' },
    maxOutputTokens: { type: 'number' },
    reasoning: { type: 'boolean' },
    images: { type: 'boolean' },
    tools: { type: 'boolean' },
    reasoningEfforts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { id: { type: 'string' }, name: { type: 'string' } },
        required: ['id', 'name'],
      },
    },
    defaultReasoningEffort: { type: 'string' },
  },
  required: ['provider', 'model', 'name'],
}

const GRANT_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    grantId: { type: 'string' },
    stickId: { type: 'string' },
    stickName: { type: 'string' },
    pcName: { type: 'string' },
    system: { type: 'string' },
    user: { type: 'string' },
    machineId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    online: { type: 'boolean' },
    targetName: { type: 'string' },
    expiresAt: { oneOf: [{ type: 'number' }, { type: 'null' }] },
    models: { type: 'array', items: { type: 'string' } },
    devices: { type: 'array', items: { type: 'string' } },
    sharedModels: { type: 'array', items: MODEL_REF_SCHEMA },
  },
  required: ['grantId', 'stickId', 'stickName', 'online', 'targetName', 'models', 'devices'],
}

const PAIR_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    deviceId: { type: 'string' },
    name: { type: 'string' },
    alias: { type: 'string' },
    online: { type: 'boolean' },
    version: { type: 'string' },
    exposure: { type: 'string' },
    execMode: { type: 'string' },
    compat: { type: 'string' },
    lastSeen: { type: 'number' },
    lastError: { type: 'string' },
    remoteOff: { type: 'boolean' },
    stick: { type: 'boolean' },
    execModeDirection: { type: 'string' },
    providerSharing: PROVIDER_SHARING_SCHEMA,
  },
  required: ['deviceId', 'name', 'alias', 'online'],
}

const DISCOVERED_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string' },
    hostName: { type: 'string' },
    dnsName: { type: 'string' },
    address: { type: 'string' },
    port: { type: 'number' },
    endpoint: { type: 'string' },
    deviceId: { type: 'string' },
    fingerprint: { type: 'string' },
  },
  required: ['name', 'address', 'port', 'endpoint'],
}

const STICK_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    deviceId: { type: 'string' },
    name: { type: 'string' },
    fingerprint: { type: 'string' },
    addedAt: { type: 'number' },
    online: { type: 'boolean' },
    targetName: { type: 'string' },
    mode: { type: 'string' },
    modeDirection: { type: 'string' },
    sharedModels: { type: 'array', items: MODEL_REF_SCHEMA },
    grants: { type: 'array', items: GRANT_SCHEMA },
  },
  required: ['deviceId', 'name', 'fingerprint', 'addedAt', 'online', 'sharedModels', 'grants'],
}

const PENDING_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string' },
    stickId: { type: 'string' },
    stickName: { type: 'string' },
    pcName: { type: 'string' },
    system: { type: 'string' },
    user: { type: 'string' },
    machineId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    machineIdError: { type: 'string' },
    softwareVersion: { type: 'string' },
    code: { type: 'string' },
    linkId: { type: 'string' },
    requestedAt: { type: 'number' },
    requestId: { type: 'string' },
    deviceId: { type: 'string' },
    deviceName: { type: 'string' },
    fingerprint: { type: 'string' },
    remoteAlias: { type: 'string' },
    createdAt: { type: 'number' },
    expiresAt: { type: 'number' },
    summary: { type: 'string' },
  },
  required: ['kind', 'summary'],
}

// ── structural service views (no compile-time dependency on the Host packages) ──

interface StickRecordLike {
  readonly deviceId: string
  readonly name: string
  readonly fingerprint: string
  readonly addedAt: number
}

interface PendingStickLike {
  readonly stickId: string
  readonly stickName: string
  readonly pcName: string
  readonly system: string
  readonly user: string
  readonly machineId: string | null
  readonly machineIdError?: string
  readonly softwareVersion: string
  readonly code: string
  readonly requestedAt: number
  readonly linkId: string
}

interface GrantLike {
  readonly grantId: string
  readonly stickId: string
  readonly machineId: string | null
  readonly ownerDeviceId: string
  readonly scope: string
  readonly devices: readonly string[]
  readonly models: readonly string[]
  readonly issuedAt: number
  readonly expiresAt: number | null
}

interface GrantPcLike {
  readonly pcName?: string
  readonly system?: string
  readonly user?: string
}

interface StickOwnerLike {
  listSticks(): readonly StickRecordLike[]
  listPending(): readonly PendingStickLike[]
  listGrants(): readonly GrantLike[]
  listCallTargets(): readonly StickCallTarget[]
  grantPc(grantId: string): GrantPcLike | undefined
  approve(stickId: string, options: { readonly linkId: string; readonly expiresAt?: number }): Promise<GrantLike>
  refuse(stickId: string, options: { readonly linkId: string }): Promise<void>
  revoke(grantId: string): Promise<boolean>
  blockStick(stickId: string): Promise<void>
}

interface StickAccessLike {
  readonly owner?: StickOwnerLike
}

interface PairViewLike {
  readonly deviceId: string
  readonly name: string
  readonly alias: string
  readonly remoteAlias?: string
  readonly fingerprint: string
  readonly endpoints: readonly unknown[]
  readonly lastSeen?: number
  readonly online?: boolean
  readonly lastError?: string
  readonly remoteOff?: boolean
  readonly exposure?: string
  readonly debug?: boolean
  readonly execMode?: 'allow' | 'ask' | 'off'
  readonly peerRelease?: string
  readonly compat?: string
  readonly stick?: boolean
}

interface PendingJoinLike {
  readonly requestId: string
  readonly deviceId: string
  readonly deviceName: string
  readonly fingerprint: string
  readonly endpoints: readonly unknown[]
  readonly createdAt: number
  readonly expiresAt: number
  readonly remoteAlias?: string
}

interface DiscoveredDeviceLike {
  readonly name: string
  readonly hostName?: string
  readonly dnsName?: string
  readonly address: string
  readonly port: number
  readonly endpoint: string
  readonly deviceId?: string
  readonly fingerprint?: string
}

interface ConnectionsServiceLike {
  list(request?: { readonly deviceId?: string }): {
    readonly deviceId: string
    readonly deviceName: string
    readonly fingerprint: string
    readonly endpoints: readonly unknown[]
    readonly pairs: readonly PairViewLike[]
  }
  pending(request?: { readonly deviceId?: string }): readonly PendingJoinLike[]
  accept(request: { readonly requestId: string }): Promise<{ readonly pair?: PairViewLike }>
  deny(request: { readonly requestId: string }): Promise<{ readonly ok: true }>
  remove(request: { readonly deviceId: string }): Promise<{ readonly removed: boolean }>
  discover(): Promise<{ readonly available: boolean; readonly devices: readonly DiscoveredDeviceLike[] }>
  approveTailnet(request: { readonly endpoint: string; readonly name?: string }): Promise<{
    readonly status: 'accepted' | 'pending'
    readonly pair?: PairViewLike
    readonly hostName?: string
    readonly fingerprint?: string
  }>
  readonly store?: {
    setPairExecMode(deviceId: string, mode: 'allow' | 'ask' | 'off'): Promise<PairViewLike>
  }
}

interface SharedModelInfoLike {
  readonly id: string
  readonly name: string
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
  readonly reasoning?: boolean
  readonly images?: boolean
  readonly tools?: boolean
  readonly reasoningEfforts?: readonly { readonly id: string; readonly name: string }[]
  readonly defaultReasoningEffort?: string
}

interface SyncPairLike {
  readonly deviceId: string
  readonly name: string
  readonly modes: Readonly<Record<string, string>>
  readonly effective: Readonly<Record<string, string>>
  readonly withKeys: boolean
  readonly withGrants: boolean
}

interface SyncStatusLike {
  readonly pairs: readonly SyncPairLike[]
}

interface ConnectionsSyncServiceLike {
  syncStatus(): SyncStatusLike
  syncSetMode(request: { readonly deviceId: string; readonly category: string; readonly mode: string }): Promise<SyncStatusLike>
  syncSetKeys(request: { readonly deviceId: string; readonly enabled: boolean }): Promise<SyncStatusLike>
  syncSetGrants(request: { readonly deviceId: string; readonly enabled: boolean }): Promise<SyncStatusLike>
}

interface PermissionLike {
  readonly id: string
  readonly grantId: string
  readonly stickId: string
  readonly machineId: string | null
  readonly provider: string
  readonly model: string
  readonly dailyTokenLimit?: number | null
  readonly createdAt: number
}

interface OfferableModelLike {
  readonly provider: string
  readonly model: string
  readonly name: string
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
  readonly reasoning?: boolean
  readonly images?: boolean
  readonly tools?: boolean
  readonly reasoningEfforts?: readonly { readonly id: string; readonly name: string }[]
  readonly defaultReasoningEffort?: string
}

type SharingSelectorLike =
  | { readonly kind: 'none' }
  | { readonly kind: 'family'; readonly family: string }
  | { readonly kind: 'model'; readonly provider: string; readonly model: string }

interface SharingStatusLike {
  readonly passwordSet: boolean
  readonly passwordDamaged: boolean
  readonly configDamaged: boolean
  readonly defaultSelector: SharingSelectorLike
  readonly sharedModels: readonly { readonly provider: string; readonly model: string }[]
  readonly resolvedModels: readonly SharedModelInfoLike[]
  readonly lockedSticks: readonly { readonly stickId: string; readonly tries: number; readonly locked: boolean }[]
  readonly leases: readonly {
    readonly leaseId: string
    readonly stickId: string
    readonly machineId: string | null
    readonly grantId: string
    readonly runId: string
    readonly models: readonly string[]
    readonly taskRunning: boolean
    readonly linkLost: boolean
  }[]
}

interface LlmSharedLike {
  listPermissions(): readonly PermissionLike[]
  setPermission(input: {
    readonly grantId: string
    readonly stickId: string
    readonly machineId: string | null
    readonly provider: string
    readonly model: string
    readonly dailyTokenLimit?: number | null
  }): Promise<PermissionLike>
  removePermission(id: string): Promise<boolean>
  listOfferableModels(only?: string): Promise<readonly OfferableModelLike[]>
  sharingStatus(): Promise<SharingStatusLike>
  setSharingDefault(selector: SharingSelectorLike): Promise<SharingStatusLike>
  setSharedModels(models: readonly { readonly provider: string; readonly model: string }[]): Promise<SharingStatusLike>
  unlockStickSharing(stickId: string): Promise<SharingStatusLike>
}

// ── helpers ────────────────────────────────────────────────────────────────

function narrow(args: unknown): Record<string, unknown> {
  return typeof args === 'object' && args !== null && !Array.isArray(args) ? args as Record<string, unknown> : {}
}

function textField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function serviceOf<T>(ctx: Context, key: string): T | undefined {
  try {
    return (ctx as unknown as { get?: (key: string) => unknown }).get?.(key) as T | undefined
  } catch {
    return undefined
  }
}

function failure(code: string, message: string, hint?: string): ToolFailure {
  return { ok: false, error: { code, message, ...(hint === undefined ? {} : { hint }) } }
}

function badRequest(message: string): ToolFailure {
  return failure('gateway/bad-request', message)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorCode(error: unknown): string {
  const code = (error as { readonly code?: unknown } | undefined)?.code
  return typeof code === 'string' && code !== '' ? code : 'device/failed'
}

function failureFromError(error: unknown): ToolFailure {
  return failure(errorCode(error), errorMessage(error))
}

function warningOf(label: string, error: unknown): string {
  return `${label}: ${errorMessage(error)}`
}

/** Time limit for tailnet discovery so device_list cannot hang. */
const DISCOVER_TIMEOUT_MS = 3_000

function callerOf(exec: unknown): string {
  const agent = (exec as { readonly agent?: { readonly session?: { readonly id?: unknown } } } | undefined)?.agent
  const id = agent?.session?.id
  return typeof id === 'string' && id !== '' ? id : 'agent'
}

/** Rotation budget for the shared exec audit log (2 MiB per file). */
const AUDIT_MAX_BYTES = 2 * 1_048_576

function auditPathOf(config: DeviceToolConfig, deps: DeviceToolDeps): string {
  return deps.auditPath ?? join(dirname(config.pairingsPath), 'connections', 'exec-audit.jsonl')
}

function appendAudit(
  config: DeviceToolConfig,
  deps: DeviceToolDeps,
  entry: {
    readonly caller: string
    readonly alias: string
    readonly action: string
    readonly outcome: string
    readonly reason?: string
    readonly userConfirmed?: boolean
  },
): void {
  const line = `${JSON.stringify({
    at: (deps.now ?? Date.now)(),
    kind: 'admin',
    caller: entry.caller,
    alias: entry.alias,
    action: entry.action,
    outcome: entry.outcome,
    ...(entry.reason === undefined ? {} : { reason: entry.reason }),
    ...(entry.userConfirmed === undefined ? {} : { userConfirmed: entry.userConfirmed }),
  })}\n`
  try {
    const path = auditPathOf(config, deps)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    try {
      const size = statSync(path).size
      if (size > 0 && size + Buffer.byteLength(line, 'utf8') > AUDIT_MAX_BYTES) renameSync(path, `${path}.1`)
    } catch {
      // The audit file does not exist yet.
    }
    appendFileSync(path, line, { encoding: 'utf8', mode: 0o600 })
  } catch {
    // An unwritable audit sink must not turn a completed action into a failure.
  }
}

function confirmationRequired(
  tool: string,
  summary: string,
  detail: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ok: false,
    status: 'confirmation_required',
    confirmationRequired: true,
    summary,
    nextSteps: [
      `Ask your user to confirm: ${summary}`,
      `Then call ${tool} again with userConfirmed: true.`,
    ],
    error: {
      code: 'device/confirmation-required',
      message: `This action needs the user's explicit yes. ${summary}`,
    },
    ...detail,
  }
}

function projectSharedModelInfo(model: SharedModelInfoLike): Record<string, unknown> {
  return {
    id: model.id,
    name: model.name,
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    ...(model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens }),
    ...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
    ...(model.images === undefined ? {} : { images: model.images }),
    ...(model.tools === undefined ? {} : { tools: model.tools }),
    ...(model.reasoningEfforts === undefined ? {} : {
      reasoningEfforts: model.reasoningEfforts.map(effort => ({ id: effort.id, name: effort.name })),
    }),
    ...(model.defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort: model.defaultReasoningEffort }),
  }
}

function projectPair(pair: PairViewLike, providerSharing?: Record<string, unknown>): Record<string, unknown> {
  return {
    deviceId: pair.deviceId,
    name: pair.name,
    alias: pair.alias,
    online: pair.online === true,
    ...(pair.peerRelease === undefined ? {} : { version: pair.peerRelease }),
    ...(pair.exposure === undefined ? {} : { exposure: pair.exposure }),
    ...(pair.execMode === undefined ? {} : { execMode: pair.execMode }),
    ...(pair.compat === undefined ? {} : { compat: pair.compat }),
    ...(pair.lastSeen === undefined ? {} : { lastSeen: pair.lastSeen }),
    ...(pair.lastError === undefined ? {} : { lastError: pair.lastError }),
    ...(pair.remoteOff === true ? { remoteOff: true } : {}),
    ...(pair.stick === true ? { stick: true } : {}),
    execModeDirection: 'inbound',
    ...(providerSharing === undefined ? {} : { providerSharing }),
  }
}

function projectProviderSharing(sync: SyncPairLike | undefined): Record<string, unknown> {
  return {
    providers: sync?.modes.providers ?? 'off',
    providerKeys: sync?.withKeys === true,
    grants: sync?.withGrants === true,
    ...(sync?.effective.providers === undefined ? {} : { effectiveProviders: sync.effective.providers }),
    ...(sync?.effective['provider-keys'] === undefined ? {} : { effectiveProviderKeys: sync.effective['provider-keys'] }),
  }
}

function projectSharing(status: SharingStatusLike): Record<string, unknown> {
  return {
    passwordSet: status.passwordSet,
    passwordDamaged: status.passwordDamaged,
    configDamaged: status.configDamaged,
    defaultSelector: status.defaultSelector,
    sharedModels: status.sharedModels.map(model => ({ provider: model.provider, model: model.model })),
    resolvedModels: status.resolvedModels.map(projectSharedModelInfo),
    lockedSticks: status.lockedSticks.map(stick => ({ stickId: stick.stickId, tries: stick.tries, locked: stick.locked })),
    leases: status.leases.map(lease => ({
      leaseId: lease.leaseId,
      stickId: lease.stickId,
      machineId: lease.machineId,
      grantId: lease.grantId,
      runId: lease.runId,
      models: [...lease.models],
      taskRunning: lease.taskRunning,
      linkLost: lease.linkLost,
    })),
  }
}

function projectGrant(grant: GrantLike, stickName: string, pc: GrantPcLike | undefined, target: StickCallTarget | undefined): Record<string, unknown> {
  return {
    grantId: grant.grantId,
    stickId: grant.stickId,
    stickName,
    ...(pc?.pcName === undefined ? {} : { pcName: pc.pcName }),
    ...(pc?.system === undefined ? {} : { system: pc.system }),
    ...(pc?.user === undefined ? {} : { user: pc.user }),
    machineId: grant.machineId,
    online: target?.online === true,
    targetName: target?.name ?? stickName,
    expiresAt: grant.expiresAt,
    models: [...grant.models],
    devices: [...grant.devices],
  }
}

function projectPermission(permission: PermissionLike, grant: GrantLike | undefined, pc: GrantPcLike | undefined, stickName: string | undefined): Record<string, unknown> {
  return {
    id: permission.id,
    grantId: permission.grantId,
    stickId: permission.stickId,
    ...(stickName === undefined ? {} : { stickName }),
    ...(pc?.pcName === undefined ? {} : { pcName: pc.pcName }),
    provider: permission.provider,
    model: permission.model,
    ...(permission.dailyTokenLimit === undefined ? {} : { dailyTokenLimit: permission.dailyTokenLimit }),
    createdAt: permission.createdAt,
  }
}

function dedupeModels(models: readonly { readonly provider: string; readonly model: string }[]): { readonly provider: string; readonly model: string }[] {
  const seen = new Set<string>()
  const out: { readonly provider: string; readonly model: string }[] = []
  for (const model of models) {
    const key = `${model.provider}\u0000${model.model}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ provider: model.provider, model: model.model })
  }
  return out
}

function sameSelector(a: SharingSelectorLike, b: SharingSelectorLike): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'none') return true
  if (a.kind === 'family' && b.kind === 'family') return a.family === b.family
  if (a.kind === 'model' && b.kind === 'model') return a.provider === b.provider && a.model === b.model
  return false
}

function describeSelector(selector: SharingSelectorLike): string {
  if (selector.kind === 'none') return 'none'
  if (selector.kind === 'family') return `family ${selector.family}`
  return `${selector.provider}/${selector.model}`
}

function parseSelector(value: unknown): SharingSelectorLike | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record.kind === 'none') return { kind: 'none' }
  if (record.kind === 'family') {
    const family = textField(record.family)
    return family === undefined ? undefined : { kind: 'family', family }
  }
  if (record.kind === 'model') {
    const provider = textField(record.provider)
    const model = textField(record.model)
    return provider === undefined || model === undefined ? undefined : { kind: 'model', provider, model }
  }
  return undefined
}

function parseModelRefs(value: unknown): { readonly provider: string; readonly model: string }[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: { readonly provider: string; readonly model: string }[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined
    const record = entry as Record<string, unknown>
    const provider = textField(record.provider)
    const model = textField(record.model)
    if (provider === undefined || model === undefined) return undefined
    out.push({ provider, model })
  }
  return out
}

const MODE_RANK: Readonly<Record<'off' | 'ask' | 'allow', number>> = { off: 0, ask: 1, allow: 2 }

function isMode(value: unknown): value is 'allow' | 'ask' | 'off' {
  return value === 'allow' || value === 'ask' || value === 'off'
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error(`timed out after ${String(ms)}ms`)) }, ms)
    timer.unref?.()
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}

/** Best-effort read of a stick's own exec mode through its peer.exec handshake. */
async function stickModeOf(config: DeviceToolConfig, deps: DeviceToolDeps, target: StickCallTarget): Promise<'allow' | 'ask' | 'off' | undefined> {
  if (!target.online) return undefined
  try {
    const pairing = stickPairingOf(target)
    const client = buildPeerClient(pairing, {
      pairingsPath: config.pairingsPath,
      device: config.device ?? pairing.peer,
      ...(config.maxReconnects === undefined ? {} : { maxReconnects: config.maxReconnects }),
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
      ...(deps.webSocket === undefined ? {} : { webSocket: deps.webSocket as never }),
    })
    const handshake = await withTimeout(client.callNamespace<{ mode?: unknown }>('peer.exec', 'handshake', {}), 1_500)
    return isMode(handshake.mode) ? handshake.mode : undefined
  } catch {
    return undefined
  }
}

function registerTool(ctx: Context, definition: ToolDefinition): void {
  const schema = definition.output.schema
  const execute = definition.execute
  ctx.tools.register({
    ...definition,
    async execute(args, exec) {
      return conformToSchema(schema, await execute(args, exec))
    },
  })
}

// ── registration ───────────────────────────────────────────────────────────

/**
 * Register the device control tools.
 * @param ctx - context providing `tools` plus optional `connectionsService`, `stickAccess`, `llmShared`.
 * @param config - resolved bridge config (pairings path, device, reconnect cap).
 * @param deps - carrier, clock, and audit seams for tests.
 */
export function registerDeviceTools(ctx: Context, config: DeviceToolConfig, deps: DeviceToolDeps = {}): void {
  const connections = (): ConnectionsServiceLike | undefined => serviceOf<ConnectionsServiceLike>(ctx, 'connectionsService')
  const connectionsSync = (): ConnectionsSyncServiceLike | undefined => serviceOf<ConnectionsSyncServiceLike>(ctx, 'connections')
  const stickOwner = (): StickOwnerLike | undefined => serviceOf<StickAccessLike>(ctx, 'stickAccess')?.owner
  const llmShared = (): LlmSharedLike | undefined => serviceOf<LlmSharedLike>(ctx, 'llmShared')

  registerTool(ctx, {
    name: 'device_list',
    description: [
      'List every device this host knows: paired devices (online state, version, exposure, the inbound',
      'Allow/Ask/Off exec mode that device may use on THIS host, and provider sharing via connections sync),',
      'own devices discovered on the tailnet, USB sticks (online state, target name, the outbound mode this',
      'host may use on the stick, shared models), and approved computers (grant, PC name, online state,',
      'shared models). Also returns the sharing summary (whether a sharing password is set, the default',
      'selector, shared models, locked sticks and active leases) and warnings for any service that could',
      'not be read. Read-only; never returns a password, key or signature.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        includeStickMode: { type: 'boolean', description: 'Read each online stick\'s own exec mode through its handshake (default true).' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          paired: { type: 'array', items: PAIR_SCHEMA },
          discovered: { type: 'array', items: DISCOVERED_SCHEMA },
          discoveredAvailable: { type: 'boolean' },
          sticks: { type: 'array', items: STICK_SCHEMA },
          approvedComputers: { type: 'array', items: GRANT_SCHEMA },
          sharing: SHARING_STATUS_SCHEMA,
          warnings: { type: 'array', items: { type: 'string' } },
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as {
          ok: boolean; paired?: Array<Record<string, unknown>>; discovered?: Array<Record<string, unknown>>
          sticks?: Array<Record<string, unknown>>; approvedComputers?: Array<Record<string, unknown>>
          sharing?: Record<string, unknown>; warnings?: string[]; error?: ToolFailure['error']
        }
        if (!result.ok) return [{ type: 'text', text: `${result.error?.code ?? 'error'}: ${result.error?.message ?? ''}` }]
        const lines: string[] = []
        for (const pair of result.paired ?? []) {
          const sharing = pair.providerSharing as Record<string, unknown> | undefined
          lines.push(`paired ${String(pair.name)} (${String(pair.deviceId)}) ${pair.online === true ? 'online' : 'offline'}${pair.version === undefined ? '' : ` v${String(pair.version)}`}${pair.execMode === undefined ? '' : ` inbound mode=${String(pair.execMode)} (what ${String(pair.name)} may do here)`}${pair.exposure === undefined ? '' : ` exposure=${String(pair.exposure)}`}${sharing === undefined ? '' : ` providers=${String(sharing.providers)} keys=${sharing.providerKeys === true ? 'on' : 'off'}`}`)
        }
        for (const device of result.discovered ?? []) {
          lines.push(`discovered ${String(device.name)} at ${String(device.endpoint)}${device.fingerprint === undefined ? '' : ` fingerprint=${String(device.fingerprint)}`}`)
        }
        for (const stick of result.sticks ?? []) {
          lines.push(`stick ${String(stick.name)} (${String(stick.deviceId)}) ${stick.online === true ? 'online' : 'offline'}${stick.mode === undefined ? '' : ` outbound mode=${String(stick.mode)} (what this host may do there)`}${Array.isArray(stick.sharedModels) && stick.sharedModels.length > 0 ? ` shared=${stick.sharedModels.map(model => `${String((model as Record<string, unknown>).provider)}/${String((model as Record<string, unknown>).model)}`).join(',')}` : ''}`)
        }
        for (const grant of result.approvedComputers ?? []) {
          lines.push(`approved ${String(grant.pcName ?? grant.grantId)} on ${String(grant.stickName)} ${grant.online === true ? 'online' : 'offline'} target=${String(grant.targetName)}`)
        }
        if (result.sharing !== undefined) {
          lines.push(`sharing password=${result.sharing.passwordSet === true ? 'set' : 'not set'} default=${describeSelector(result.sharing.defaultSelector as SharingSelectorLike)} models=${Array.isArray(result.sharing.sharedModels) ? result.sharing.sharedModels.length : 0}`)
        }
        for (const warning of result.warnings ?? []) lines.push(`warning: ${warning}`)
        return [{ type: 'text', text: lines.length === 0 ? 'no devices' : lines.join('\n') }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow(args)
      const includeStickMode = request.includeStickMode !== false
      const conn = connections()
      const sync = connectionsSync()
      const owner = stickOwner()
      const shared = llmShared()
      const warnings: string[] = []
      let permissions: readonly PermissionLike[] = []
      if (shared !== undefined) {
        try { permissions = shared.listPermissions() } catch (error) { warnings.push(warningOf('shared model permissions', error)) }
      }
      let sharing: SharingStatusLike | undefined
      if (shared !== undefined) {
        try { sharing = await shared.sharingStatus() } catch (error) { warnings.push(warningOf('sharing status', error)) }
      }
      let syncStatus: SyncStatusLike | undefined
      if (sync !== undefined) {
        try { syncStatus = sync.syncStatus() } catch (error) { warnings.push(warningOf('connections sync', error)) }
      }
      let grants: readonly GrantLike[] = []
      if (owner !== undefined) {
        try { grants = owner.listGrants() } catch (error) { warnings.push(warningOf('stick grants', error)) }
      }
      let targets: readonly StickCallTarget[] = []
      if (owner !== undefined) {
        try { targets = owner.listCallTargets() } catch (error) { warnings.push(warningOf('stick targets', error)) }
      }
      let sticksList: readonly StickRecordLike[] = []
      if (owner !== undefined) {
        try { sticksList = owner.listSticks() } catch (error) { warnings.push(warningOf('sticks', error)) }
      }
      const targetByStick = new Map(targets.map(target => [target.deviceId, target]))
      const sharedByGrant = new Map<string, { readonly provider: string; readonly model: string }[]>()
      for (const permission of permissions) {
        const list = sharedByGrant.get(permission.grantId) ?? []
        list.push({ provider: permission.provider, model: permission.model })
        sharedByGrant.set(permission.grantId, list)
      }
      let pairs: readonly PairViewLike[] = []
      if (conn !== undefined) {
        try { pairs = conn.list().pairs } catch (error) { warnings.push(warningOf('paired devices', error)) }
      }
      const syncByDevice = new Map((syncStatus?.pairs ?? []).map(pair => [pair.deviceId, pair]))
      const paired = pairs.map(pair => projectPair(
        pair,
        syncStatus === undefined ? undefined : projectProviderSharing(syncByDevice.get(pair.deviceId)),
      ))
      let discovered: { readonly available: boolean; readonly devices: readonly DiscoveredDeviceLike[] } | undefined
      if (conn !== undefined) {
        try {
          discovered = await withTimeout(conn.discover(), deps.discoverTimeoutMs ?? DISCOVER_TIMEOUT_MS)
        } catch (error) {
          warnings.push(warningOf('tailnet discovery', error))
        }
      }
      const sticks = await Promise.all(sticksList.map(async (stick) => {
        const target = targetByStick.get(stick.deviceId)
        const stickGrants = grants.filter(grant => grant.stickId === stick.deviceId)
        const sharedModels = dedupeModels(stickGrants.flatMap(grant => sharedByGrant.get(grant.grantId) ?? []))
        const mode = includeStickMode && target !== undefined ? await stickModeOf(config, deps, target) : undefined
        return {
          deviceId: stick.deviceId,
          name: stick.name,
          fingerprint: stick.fingerprint,
          addedAt: stick.addedAt,
          online: target?.online === true,
          ...(target === undefined ? {} : { targetName: target.name }),
          ...(mode === undefined ? {} : { mode, modeDirection: 'outbound' }),
          sharedModels,
          grants: stickGrants.map(grant => projectGrant(grant, stick.name, owner?.grantPc(grant.grantId), target)),
        }
      }))
      const approvedComputers = grants.map(grant => {
        const stick = sticksList.find(entry => entry.deviceId === grant.stickId)
        const target = targetByStick.get(grant.stickId)
        return {
          ...projectGrant(grant, stick?.name ?? grant.stickId, owner?.grantPc(grant.grantId), target),
          sharedModels: dedupeModels(sharedByGrant.get(grant.grantId) ?? []),
        }
      })
      return {
        ok: true as const,
        paired,
        discovered: discovered?.devices ?? [],
        discoveredAvailable: discovered?.available === true,
        sticks,
        approvedComputers,
        ...(sharing === undefined ? {} : { sharing: projectSharing(sharing) }),
        warnings,
      }
    },
  })

  registerTool(ctx, {
    name: 'device_pending',
    description: [
      'List every approval waiting for the user: USB stick access requests (stick name, computer name,',
      'system, user, and the short code to compare) and device pairing requests (device name and',
      'fingerprint). Read-only. Use device_approve or device_refuse with the returned ids. A service',
      'that could not be read is named in warnings instead of looking like an empty list.',
    ].join(' '),
    parameters: { type: 'object', properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          pending: { type: 'array', items: PENDING_SCHEMA },
          warnings: { type: 'array', items: { type: 'string' } },
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as { ok: boolean; pending?: Array<Record<string, unknown>>; warnings?: string[]; error?: ToolFailure['error'] }
        if (!result.ok) return [{ type: 'text', text: `${result.error?.code ?? 'error'}: ${result.error?.message ?? ''}` }]
        const pending = result.pending ?? []
        const lines = pending.length === 0 ? ['no pending approvals'] : pending.map(entry => `• ${String(entry.summary)}`)
        for (const warning of result.warnings ?? []) lines.push(`warning: ${warning}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    isConcurrencySafe: () => true,
    async execute() {
      const owner = stickOwner()
      const conn = connections()
      const warnings: string[] = []
      let stickPendingList: readonly PendingStickLike[] = []
      if (owner !== undefined) {
        try { stickPendingList = owner.listPending() } catch (error) { warnings.push(warningOf('stick pending requests', error)) }
      }
      let pairPendingList: readonly PendingJoinLike[] = []
      if (conn !== undefined) {
        try { pairPendingList = conn.pending() } catch (error) { warnings.push(warningOf('pairing requests', error)) }
      }
      const stickPending = stickPendingList.map(entry => ({
        kind: 'stick',
        stickId: entry.stickId,
        stickName: entry.stickName,
        pcName: entry.pcName,
        system: entry.system,
        user: entry.user,
        machineId: entry.machineId,
        ...(entry.machineIdError === undefined ? {} : { machineIdError: entry.machineIdError }),
        softwareVersion: entry.softwareVersion,
        code: entry.code,
        linkId: entry.linkId,
        requestedAt: entry.requestedAt,
        summary: `USB stick ${entry.stickName} asks to approve computer ${entry.pcName} (${entry.system}, user ${entry.user}); compare code ${entry.code}`,
      }))
      const pairPending = pairPendingList.map(entry => ({
        kind: 'pair',
        requestId: entry.requestId,
        deviceId: entry.deviceId,
        deviceName: entry.deviceName,
        fingerprint: entry.fingerprint,
        ...(entry.remoteAlias === undefined ? {} : { remoteAlias: entry.remoteAlias }),
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
        summary: `Device ${entry.deviceName} asks to pair; compare fingerprint ${entry.fingerprint}`,
      }))
      return { ok: true as const, pending: [...stickPending, ...pairPending], warnings }
    },
  })

  registerTool(ctx, {
    name: 'device_approve',
    description: [
      'Approve one pending request: a USB stick access request (stickId + linkId, showing the short code',
      'to compare), a device pairing request (requestId, showing the fingerprint), or a discovered own',
      'device on the tailnet (endpoint, showing the discovered name and fingerprint). Requires',
      'userConfirmed: true; without it the call changes nothing and returns what would happen plus the',
      'code/fingerprint to compare, so the agent must ask its user first. For a tailnet device pass the',
      'fingerprint from the confirmation; approval is refused if discovery now reports a different one.',
      'This is an instruction-level safeguard, not proof that the user answered. Audited.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['stick', 'pair', 'tailnet'], description: 'Request kind; inferred from the ids when omitted.' },
        stickId: { type: 'string', description: 'Stick device id from device_pending.' },
        linkId: { type: 'string', description: 'Pending link id from device_pending.' },
        expiresAt: { type: 'number', description: 'Optional grant expiry (epoch ms).' },
        requestId: { type: 'string', description: 'Pending pairing request id from device_pending.' },
        endpoint: { type: 'string', description: 'Discovered device endpoint from device_list.' },
        name: { type: 'string', description: 'Optional name for a discovered device.' },
        fingerprint: { type: 'string', description: 'For a tailnet device: the fingerprint shown in the confirmation.' },
        userConfirmed: { type: 'boolean', description: 'Must be true after the user explicitly said yes.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          status: { type: 'string' },
          confirmationRequired: { type: 'boolean' },
          approved: { type: 'boolean' },
          kind: { type: 'string' },
          device: { type: 'string' },
          code: { type: 'string' },
          fingerprint: { type: 'string' },
          stickId: { type: 'string' },
          linkId: { type: 'string' },
          pcName: { type: 'string' },
          stickName: { type: 'string' },
          requestId: { type: 'string' },
          endpoint: { type: 'string' },
          summary: { type: 'string' },
          note: { type: 'string' },
          nextSteps: { type: 'array', items: { type: 'string' } },
          grant: GRANT_SCHEMA,
          pair: PAIR_SCHEMA,
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as Record<string, unknown>
        if (result.ok !== true) {
          const error = result.error as ToolFailure['error'] | undefined
          const steps = Array.isArray(result.nextSteps) ? result.nextSteps as string[] : []
          return [{ type: 'text', text: `${error?.code ?? 'error'}: ${error?.message ?? ''}${steps.length === 0 ? '' : `\n${steps.join('\n')}`}` }]
        }
        return [{ type: 'text', text: `approved ${String(result.kind ?? '')} ${String(result.device ?? '')}${result.note === undefined ? '' : ` — ${String(result.note)}`}` }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const request = narrow(args)
      const confirmed = request.userConfirmed === true
      const caller = callerOf(exec)
      const owner = stickOwner()
      const conn = connections()
      const kind = textField(request.kind)
        ?? (textField(request.requestId) !== undefined ? 'pair' : textField(request.endpoint) !== undefined ? 'tailnet' : 'stick')
      if (kind === 'stick') {
        const stickId = textField(request.stickId)
        const linkId = textField(request.linkId)
        if (stickId === undefined || linkId === undefined) return badRequest('device_approve for a stick needs stickId and linkId')
        if (owner === undefined) return failure('device/unavailable', 'the stick access service is not mounted')
        let pending: PendingStickLike | undefined
        try { pending = owner.listPending().find(entry => entry.stickId === stickId && entry.linkId === linkId) } catch (error) { return failureFromError(error) }
        if (pending === undefined) return failure('device/not-found', `no pending stick request ${stickId}/${linkId}`)
        const summary = `Approve USB stick ${pending.stickName} for computer ${pending.pcName} (${pending.system}, user ${pending.user}); compare code ${pending.code}`
        if (!confirmed) {
          return confirmationRequired('device_approve', summary, {
            kind: 'stick', stickId, linkId, code: pending.code, pcName: pending.pcName, stickName: pending.stickName,
          })
        }
        const expiresAt = numberField(request.expiresAt)
        try {
          const grant = await owner.approve(stickId, { linkId, ...(expiresAt === undefined ? {} : { expiresAt }) })
          appendAudit(config, deps, { caller, alias: pending.stickName, action: 'device-approve:stick', outcome: 'ok', reason: summary, userConfirmed: true })
          const target = owner.listCallTargets().find(entry => entry.deviceId === stickId)
          return {
            ok: true as const, approved: true, kind: 'stick', device: pending.stickName, code: pending.code,
            stickId, linkId, pcName: pending.pcName, stickName: pending.stickName, summary,
            grant: projectGrant(grant, pending.stickName, owner.grantPc(grant.grantId), target),
          }
        } catch (error) {
          appendAudit(config, deps, { caller, alias: pending.stickName, action: 'device-approve:stick', outcome: 'failed', reason: errorMessage(error), userConfirmed: true })
          return failureFromError(error)
        }
      }
      if (kind === 'pair') {
        const requestId = textField(request.requestId)
        if (requestId === undefined) return badRequest('device_approve for a pair needs requestId')
        if (conn === undefined) return failure('device/unavailable', 'the connections service is not mounted')
        let pending: PendingJoinLike | undefined
        try { pending = conn.pending().find(entry => entry.requestId === requestId) } catch (error) { return failureFromError(error) }
        if (pending === undefined) return failure('device/not-found', `no pending pairing request ${requestId}`)
        const summary = `Approve pairing with ${pending.deviceName} (fingerprint ${pending.fingerprint})`
        if (!confirmed) {
          return confirmationRequired('device_approve', summary, {
            kind: 'pair', requestId, device: pending.deviceName, fingerprint: pending.fingerprint,
          })
        }
        try {
          const result = await conn.accept({ requestId })
          appendAudit(config, deps, { caller, alias: pending.deviceName, action: 'device-approve:pair', outcome: 'ok', reason: summary, userConfirmed: true })
          return {
            ok: true as const, approved: true, kind: 'pair', device: pending.deviceName, fingerprint: pending.fingerprint,
            requestId, summary, ...(result.pair === undefined ? {} : { pair: projectPair(result.pair) }),
          }
        } catch (error) {
          appendAudit(config, deps, { caller, alias: pending.deviceName, action: 'device-approve:pair', outcome: 'failed', reason: errorMessage(error), userConfirmed: true })
          return failureFromError(error)
        }
      }
      if (kind === 'tailnet') {
        const endpoint = textField(request.endpoint)
        if (endpoint === undefined) return badRequest('device_approve for a tailnet device needs endpoint')
        if (conn === undefined) return failure('device/unavailable', 'the connections service is not mounted')
        let discovered: DiscoveredDeviceLike | undefined
        try {
          const discovery = await withTimeout(conn.discover(), deps.discoverTimeoutMs ?? DISCOVER_TIMEOUT_MS)
          discovered = discovery.devices.find(device => device.endpoint === endpoint)
        } catch (error) {
          return failureFromError(error)
        }
        if (discovered === undefined) return failure('device/not-found', `no discovered tailnet device at ${endpoint}; run device_list again`)
        const shownName = discovered.name
        const shownFingerprint = discovered.fingerprint
        const summary = `Approve discovered device ${shownName} at ${endpoint}${shownFingerprint === undefined ? '' : ` (fingerprint ${shownFingerprint})`} on your tailnet`
        if (!confirmed) {
          return confirmationRequired('device_approve', summary, {
            kind: 'tailnet', endpoint, device: shownName,
            ...(shownFingerprint === undefined ? {} : { fingerprint: shownFingerprint }),
          })
        }
        const expectedFingerprint = textField(request.fingerprint)
        if (expectedFingerprint === undefined) {
          return badRequest('tailnet approval needs the fingerprint from the confirmation so the user can compare it')
        }
        if (shownFingerprint === undefined || expectedFingerprint !== shownFingerprint) {
          return failure('peer/conflict', 'the discovered device fingerprint changed since it was shown; run device_list and confirm again')
        }
        const requestedName = textField(request.name)
        if (requestedName !== undefined && requestedName !== shownName) {
          return failure('peer/conflict', 'the discovered device name changed since it was shown; run device_list and confirm again')
        }
        try {
          const result = await conn.approveTailnet({ endpoint, name: shownName })
          appendAudit(config, deps, { caller, alias: result.hostName ?? shownName, action: 'device-approve:tailnet', outcome: result.status, reason: summary, userConfirmed: true })
          return {
            ok: true as const, approved: result.status === 'accepted', status: result.status, kind: 'tailnet',
            device: result.hostName ?? shownName, endpoint, summary,
            fingerprint: result.fingerprint ?? shownFingerprint,
            ...(result.pair === undefined ? {} : { pair: projectPair(result.pair) }),
            ...(result.status === 'pending' ? { note: 'the other device must also approve this pairing request' } : {}),
          }
        } catch (error) {
          appendAudit(config, deps, { caller, alias: shownName, action: 'device-approve:tailnet', outcome: 'failed', reason: errorMessage(error), userConfirmed: true })
          return failureFromError(error)
        }
      }
      return badRequest('device_approve kind must be stick, pair, or tailnet')
    },
  })

  registerTool(ctx, {
    name: 'device_refuse',
    description: [
      'Refuse one pending request: a USB stick access request (stickId + linkId) or a device pairing',
      'request (requestId). Refusing grants nothing, so it does not need userConfirmed. Audited.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['stick', 'pair'], description: 'Request kind; inferred from the ids when omitted.' },
        stickId: { type: 'string', description: 'Stick device id from device_pending.' },
        linkId: { type: 'string', description: 'Pending link id from device_pending.' },
        requestId: { type: 'string', description: 'Pending pairing request id from device_pending.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          refused: { type: 'boolean' },
          kind: { type: 'string' },
          device: { type: 'string' },
          stickId: { type: 'string' },
          linkId: { type: 'string' },
          requestId: { type: 'string' },
          summary: { type: 'string' },
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as Record<string, unknown>
        if (result.ok !== true) {
          const error = result.error as ToolFailure['error'] | undefined
          return [{ type: 'text', text: `${error?.code ?? 'error'}: ${error?.message ?? ''}` }]
        }
        return [{ type: 'text', text: `refused ${String(result.kind ?? '')} ${String(result.device ?? '')}` }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const request = narrow(args)
      const caller = callerOf(exec)
      const owner = stickOwner()
      const conn = connections()
      const kind = textField(request.kind) ?? (textField(request.requestId) !== undefined ? 'pair' : 'stick')
      if (kind === 'stick') {
        const stickId = textField(request.stickId)
        const linkId = textField(request.linkId)
        if (stickId === undefined || linkId === undefined) return badRequest('device_refuse for a stick needs stickId and linkId')
        if (owner === undefined) return failure('device/unavailable', 'the stick access service is not mounted')
        let pending: PendingStickLike | undefined
        try { pending = owner.listPending().find(entry => entry.stickId === stickId && entry.linkId === linkId) } catch (error) { return failureFromError(error) }
        if (pending === undefined) return failure('device/not-found', `no pending stick request ${stickId}/${linkId}`)
        const summary = `Refused USB stick ${pending.stickName} request from computer ${pending.pcName}`
        try {
          await owner.refuse(stickId, { linkId })
          appendAudit(config, deps, { caller, alias: pending.stickName, action: 'device-refuse:stick', outcome: 'ok', reason: summary })
          return { ok: true as const, refused: true, kind: 'stick', device: pending.stickName, stickId, linkId, summary }
        } catch (error) {
          appendAudit(config, deps, { caller, alias: pending.stickName, action: 'device-refuse:stick', outcome: 'failed', reason: errorMessage(error) })
          return failureFromError(error)
        }
      }
      if (kind === 'pair') {
        const requestId = textField(request.requestId)
        if (requestId === undefined) return badRequest('device_refuse for a pair needs requestId')
        if (conn === undefined) return failure('device/unavailable', 'the connections service is not mounted')
        let pending: PendingJoinLike | undefined
        try { pending = conn.pending().find(entry => entry.requestId === requestId) } catch (error) { return failureFromError(error) }
        if (pending === undefined) return failure('device/not-found', `no pending pairing request ${requestId}`)
        const summary = `Refused pairing request from ${pending.deviceName}`
        try {
          await conn.deny({ requestId })
          appendAudit(config, deps, { caller, alias: pending.deviceName, action: 'device-refuse:pair', outcome: 'ok', reason: summary })
          return { ok: true as const, refused: true, kind: 'pair', device: pending.deviceName, requestId, summary }
        } catch (error) {
          appendAudit(config, deps, { caller, alias: pending.deviceName, action: 'device-refuse:pair', outcome: 'failed', reason: errorMessage(error) })
          return failureFromError(error)
        }
      }
      return badRequest('device_refuse kind must be stick or pair')
    },
  })

  registerTool(ctx, {
    name: 'device_revoke',
    description: [
      'Revoke access: remove one approved computer from a stick (grantId), remove one paired device',
      '(deviceId), or block a USB stick and remove it from the relay (stickId). Requires userConfirmed:',
      'true; without it the call changes nothing and returns what would happen so the agent must ask its',
      'user first. This is an instruction-level safeguard, not proof that the user answered. Audited.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        grantId: { type: 'string', description: 'Approved computer grant id from device_list.' },
        deviceId: { type: 'string', description: 'Paired device id from device_list.' },
        stickId: { type: 'string', description: 'Stick device id to block.' },
        userConfirmed: { type: 'boolean', description: 'Must be true after the user explicitly said yes.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          status: { type: 'string' },
          confirmationRequired: { type: 'boolean' },
          revoked: { type: 'boolean' },
          kind: { type: 'string' },
          device: { type: 'string' },
          grantId: { type: 'string' },
          deviceId: { type: 'string' },
          stickId: { type: 'string' },
          summary: { type: 'string' },
          nextSteps: { type: 'array', items: { type: 'string' } },
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as Record<string, unknown>
        if (result.ok !== true) {
          const error = result.error as ToolFailure['error'] | undefined
          const steps = Array.isArray(result.nextSteps) ? result.nextSteps as string[] : []
          return [{ type: 'text', text: `${error?.code ?? 'error'}: ${error?.message ?? ''}${steps.length === 0 ? '' : `\n${steps.join('\n')}`}` }]
        }
        return [{ type: 'text', text: `revoked ${String(result.kind ?? '')} ${String(result.device ?? '')}` }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const request = narrow(args)
      const confirmed = request.userConfirmed === true
      const caller = callerOf(exec)
      const owner = stickOwner()
      const conn = connections()
      const grantId = textField(request.grantId)
      const deviceId = textField(request.deviceId)
      const stickId = textField(request.stickId)
      if (grantId !== undefined) {
        if (owner === undefined) return failure('device/unavailable', 'the stick access service is not mounted')
        let grant: GrantLike | undefined
        let stick: StickRecordLike | undefined
        try {
          const found = owner.listGrants().find(entry => entry.grantId === grantId)
          grant = found
          if (found !== undefined) stick = owner.listSticks().find(entry => entry.deviceId === found.stickId)
        } catch (error) { return failureFromError(error) }
        if (grant === undefined) return failure('device/not-found', `no approved computer grant ${grantId}`)
        const resolvedGrant = grant
        const pc = owner.grantPc(grantId)
        const summary = `Revoke approved computer ${pc?.pcName ?? grantId} on stick ${stick?.name ?? resolvedGrant.stickId}`
        if (!confirmed) return confirmationRequired('device_revoke', summary, { kind: 'grant', grantId, device: stick?.name ?? grant.stickId })
        try {
          const revoked = await owner.revoke(grantId)
          appendAudit(config, deps, { caller, alias: stick?.name ?? grant.stickId, action: 'device-revoke:grant', outcome: revoked ? 'ok' : 'not-found', reason: summary, userConfirmed: true })
          return { ok: true as const, revoked, kind: 'grant', device: stick?.name ?? grant.stickId, grantId, summary }
        } catch (error) {
          appendAudit(config, deps, { caller, alias: stick?.name ?? grant.stickId, action: 'device-revoke:grant', outcome: 'failed', reason: errorMessage(error), userConfirmed: true })
          return failureFromError(error)
        }
      }
      if (deviceId !== undefined) {
        if (conn === undefined) return failure('device/unavailable', 'the connections service is not mounted')
        let pair: PairViewLike | undefined
        try { pair = conn.list().pairs.find(entry => entry.deviceId === deviceId) } catch (error) { return failureFromError(error) }
        if (pair === undefined) return failure('device/not-found', `no paired device ${deviceId}`)
        const summary = `Remove paired device ${pair.name} (${pair.deviceId})`
        if (!confirmed) return confirmationRequired('device_revoke', summary, { kind: 'pair', deviceId, device: pair.name })
        try {
          const result = await conn.remove({ deviceId })
          appendAudit(config, deps, { caller, alias: pair.name, action: 'device-revoke:pair', outcome: result.removed ? 'ok' : 'not-found', reason: summary, userConfirmed: true })
          return { ok: true as const, revoked: result.removed, kind: 'pair', device: pair.name, deviceId, summary }
        } catch (error) {
          appendAudit(config, deps, { caller, alias: pair.name, action: 'device-revoke:pair', outcome: 'failed', reason: errorMessage(error), userConfirmed: true })
          return failureFromError(error)
        }
      }
      if (stickId !== undefined) {
        if (owner === undefined) return failure('device/unavailable', 'the stick access service is not mounted')
        let stick: StickRecordLike | undefined
        try { stick = owner.listSticks().find(entry => entry.deviceId === stickId) } catch (error) { return failureFromError(error) }
        if (stick === undefined) return failure('device/not-found', `no stick ${stickId}`)
        const summary = `Block USB stick ${stick.name} and remove it from the relay`
        if (!confirmed) return confirmationRequired('device_revoke', summary, { kind: 'stick', stickId, device: stick.name })
        try {
          await owner.blockStick(stickId)
          appendAudit(config, deps, { caller, alias: stick.name, action: 'device-revoke:stick', outcome: 'ok', reason: summary, userConfirmed: true })
          return { ok: true as const, revoked: true, kind: 'stick', device: stick.name, stickId, summary }
        } catch (error) {
          appendAudit(config, deps, { caller, alias: stick.name, action: 'device-revoke:stick', outcome: 'failed', reason: errorMessage(error), userConfirmed: true })
          return failureFromError(error)
        }
      }
      return badRequest('device_revoke needs grantId, deviceId, or stickId')
    },
  })

  registerTool(ctx, {
    name: 'device_sharing_get',
    description: [
      'Read model sharing: whether a sharing password is set (never the password), the default shared',
      'model selector, the shared model list, resolved models, locked sticks, active leases, and every',
      'per-grant model permission with the stick and computer it belongs to. Optionally list the models',
      'this host can offer. Read-only.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        grantId: { type: 'string', description: 'Only permissions for this approved computer grant.' },
        stickId: { type: 'string', description: 'Only permissions for this stick.' },
        includeOfferable: { type: 'boolean', description: 'Also list models this host can share.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          passwordSet: { type: 'boolean' },
          passwordDamaged: { type: 'boolean' },
          configDamaged: { type: 'boolean' },
          defaultSelector: SHARING_SELECTOR_SCHEMA,
          sharedModels: { type: 'array', items: MODEL_REF_SCHEMA },
          resolvedModels: { type: 'array', items: SHARED_MODEL_INFO_SCHEMA },
          lockedSticks: LOCKED_STICKS_SCHEMA,
          leases: LEASES_SCHEMA,
          permissions: { type: 'array', items: PERMISSION_SCHEMA },
          pairedDevices: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                deviceId: { type: 'string' },
                name: { type: 'string' },
                providerSharing: PROVIDER_SHARING_SCHEMA,
              },
              required: ['deviceId', 'name', 'providerSharing'],
            },
          },
          offerableModels: { type: 'array', items: OFFERABLE_MODEL_SCHEMA },
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as Record<string, unknown>
        if (result.ok !== true) {
          const error = result.error as ToolFailure['error'] | undefined
          return [{ type: 'text', text: `${error?.code ?? 'error'}: ${error?.message ?? ''}` }]
        }
        const permissions = Array.isArray(result.permissions) ? result.permissions as Array<Record<string, unknown>> : []
        const lines = [
          `sharing password: ${result.passwordSet === true ? 'set' : 'not set'}`,
          `default: ${describeSelector(result.defaultSelector as SharingSelectorLike)}`,
          `shared models: ${Array.isArray(result.sharedModels) && result.sharedModels.length > 0 ? (result.sharedModels as Array<Record<string, unknown>>).map(model => `${String(model.provider)}/${String(model.model)}`).join(', ') : '(none)'}`,
          ...permissions.map(permission => `permission ${String(permission.provider)}/${String(permission.model)} → ${String(permission.pcName ?? permission.grantId)} on ${String(permission.stickName ?? permission.stickId)}`),
        ]
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow(args)
      const shared = llmShared()
      if (shared === undefined) return failure('device/unavailable', 'the shared model service is not mounted')
      const owner = stickOwner()
      const conn = connections()
      const sync = connectionsSync()
      let status: SharingStatusLike
      let allPermissions: readonly PermissionLike[]
      try {
        status = await shared.sharingStatus()
        allPermissions = shared.listPermissions()
      } catch (error) {
        return failureFromError(error)
      }
      let grants: readonly GrantLike[] = []
      let sticks: readonly StickRecordLike[] = []
      if (owner !== undefined) {
        try {
          grants = owner.listGrants()
          sticks = owner.listSticks()
        } catch (error) {
          return failureFromError(error)
        }
      }
      const grantById = new Map(grants.map(grant => [grant.grantId, grant]))
      const stickName = (stickId: string): string | undefined => sticks.find(stick => stick.deviceId === stickId)?.name
      const grantIdFilter = textField(request.grantId)
      const stickIdFilter = textField(request.stickId)
      const permissions = allPermissions
        .filter(permission => grantIdFilter === undefined || permission.grantId === grantIdFilter)
        .filter(permission => stickIdFilter === undefined || permission.stickId === stickIdFilter)
        .map(permission => projectPermission(
          permission,
          grantById.get(permission.grantId),
          owner?.grantPc(permission.grantId),
          stickName(permission.stickId),
        ))
      let pairedDevices: Array<Record<string, unknown>> = []
      if (conn !== undefined) {
        try {
          const pairs = conn.list().pairs
          const syncStatus = sync === undefined ? undefined : sync.syncStatus()
          const syncByDevice = new Map((syncStatus?.pairs ?? []).map(pair => [pair.deviceId, pair]))
          pairedDevices = pairs.map(pair => ({
            deviceId: pair.deviceId,
            name: pair.name,
            providerSharing: projectProviderSharing(syncByDevice.get(pair.deviceId)),
          }))
        } catch (error) {
          return failureFromError(error)
        }
      }
      let offerable: readonly OfferableModelLike[] | undefined
      if (request.includeOfferable === true) {
        try { offerable = await shared.listOfferableModels() } catch (error) { return failureFromError(error) }
      }
      return {
        ok: true as const,
        ...projectSharing(status),
        permissions,
        pairedDevices,
        ...(offerable === undefined ? {} : { offerableModels: offerable }),
      }
    },
  })

  registerTool(ctx, {
    name: 'device_sharing_set',
    description: [
      'Change sharing. For USB sticks and approved computers: set-permission (grantId, provider, model,',
      'optional dailyTokenLimit), remove-permission (permissionId), remove-grant-sharing (grantId),',
      'set-models (explicit shared models; an empty list still falls back to the default selector, so it',
      'needs confirmation when that selector is not none), set-default (selector none|family|model),',
      'unlock (stickId after wrong password tries), or clear-sharing (removes every per-computer',
      'permission, clears shared models and the default selector, and ends running leases). For paired',
      'devices: set-paired-providers (deviceId, mode off|send|receive|both, optional withKeys/withGrants)',
      'uses connections sync for provider configuration and keys; no key is ever returned. Widening',
      'sharing (adding a permission or model, changing the default away from none, unlocking, enabling',
      'provider sync or keys) requires userConfirmed: true; without it the call changes nothing and',
      'returns what would happen so the agent must ask its user first. This is an instruction-level',
      'safeguard, not proof that the user answered. The sharing password can never be read, set or',
      'received here. Audited.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['set-permission', 'remove-permission', 'remove-grant-sharing', 'set-models', 'set-default', 'unlock', 'clear-sharing', 'set-paired-providers'],
        },
        grantId: { type: 'string', description: 'Approved computer grant id.' },
        permissionId: { type: 'string', description: 'Permission id from device_sharing_get.' },
        provider: { type: 'string', description: 'Provider id for set-permission.' },
        model: { type: 'string', description: 'Model id for set-permission.' },
        dailyTokenLimit: { type: 'number', description: 'Optional daily token limit for set-permission.' },
        models: {
          type: 'array',
          description: 'Shared model list for set-models.',
          items: { type: 'object', additionalProperties: false, properties: { provider: { type: 'string' }, model: { type: 'string' } }, required: ['provider', 'model'] },
        },
        selector: {
          type: 'object',
          description: 'Default selector for set-default.',
          additionalProperties: false,
          properties: { kind: { type: 'string', enum: ['none', 'family', 'model'] }, family: { type: 'string' }, provider: { type: 'string' }, model: { type: 'string' } },
          required: ['kind'],
        },
        stickId: { type: 'string', description: 'Stick device id for unlock.' },
        deviceId: { type: 'string', description: 'Paired device id for set-paired-providers.' },
        mode: { type: 'string', enum: ['off', 'send', 'receive', 'both'], description: 'Provider sync direction for set-paired-providers.' },
        withKeys: { type: 'boolean', description: 'Provider-key transfer toggle for set-paired-providers.' },
        withGrants: { type: 'boolean', description: 'Standing-grant transfer toggle for set-paired-providers.' },
        userConfirmed: { type: 'boolean', description: 'Must be true after the user explicitly said yes for widening actions.' },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          status: { type: 'string' },
          confirmationRequired: { type: 'boolean' },
          action: { type: 'string' },
          applied: { type: 'boolean' },
          appliedSteps: { type: 'array', items: { type: 'string' } },
          removed: { type: 'number' },
          summary: { type: 'string' },
          nextSteps: { type: 'array', items: { type: 'string' } },
          grantId: { type: 'string' },
          permissionId: { type: 'string' },
          provider: { type: 'string' },
          model: { type: 'string' },
          dailyTokenLimit: { type: 'number' },
          models: { type: 'array', items: MODEL_REF_SCHEMA },
          selector: SHARING_SELECTOR_SCHEMA,
          stickId: { type: 'string' },
          deviceId: { type: 'string' },
          mode: { type: 'string' },
          withKeys: { type: 'boolean' },
          withGrants: { type: 'boolean' },
          permission: PERMISSION_SCHEMA,
          sharing: SHARING_STATUS_SCHEMA,
          providerSharing: PROVIDER_SHARING_SCHEMA,
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as Record<string, unknown>
        if (result.ok !== true) {
          const error = result.error as ToolFailure['error'] | undefined
          const steps = Array.isArray(result.nextSteps) ? result.nextSteps as string[] : []
          return [{ type: 'text', text: `${error?.code ?? 'error'}: ${error?.message ?? ''}${steps.length === 0 ? '' : `\n${steps.join('\n')}`}` }]
        }
        return [{ type: 'text', text: `${String(result.action ?? '')}: ${result.applied === true ? 'applied' : 'not applied'}${result.summary === undefined ? '' : ` — ${String(result.summary)}`}` }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const request = narrow(args)
      const action = textField(request.action)
      const confirmed = request.userConfirmed === true
      const caller = callerOf(exec)
      const shared = llmShared()
      const owner = stickOwner()
      const conn = connections()
      const sync = connectionsSync()
      if (action === 'set-paired-providers') {
        const deviceId = textField(request.deviceId)
        const mode = textField(request.mode)
        if (deviceId === undefined) return badRequest('set-paired-providers needs deviceId')
        if (mode !== 'off' && mode !== 'send' && mode !== 'receive' && mode !== 'both') {
          return badRequest('set-paired-providers mode must be off, send, receive, or both')
        }
        if (conn === undefined || sync === undefined) return failure('device/unavailable', 'the connections sync service is not mounted')
        let pair: PairViewLike | undefined
        let current: SyncPairLike | undefined
        try {
          pair = conn.list().pairs.find(entry => entry.deviceId === deviceId)
          current = sync.syncStatus().pairs.find(entry => entry.deviceId === deviceId)
        } catch (error) { return failureFromError(error) }
        if (pair === undefined) return failure('device/not-found', `no paired device ${deviceId}`)
        const currentMode = current?.modes.providers ?? 'off'
        const currentKeys = current?.withKeys === true
        const currentGrants = current?.withGrants === true
        const withKeys = typeof request.withKeys === 'boolean' ? request.withKeys : undefined
        const withGrants = typeof request.withGrants === 'boolean' ? request.withGrants : undefined
        const widening = (mode !== 'off' && mode !== currentMode)
          || (withKeys === true && !currentKeys)
          || (withGrants === true && !currentGrants)
        const keysNote = withKeys === true ? '; withKeys copies real provider keys to that device' : ''
        const summary = `Set provider sharing for ${pair.name}: providers ${currentMode} -> ${mode}${withKeys === undefined ? '' : `, keys ${currentKeys ? 'on' : 'off'} -> ${withKeys ? 'on' : 'off'}`}${withGrants === undefined ? '' : `, grants ${currentGrants ? 'on' : 'off'} -> ${withGrants ? 'on' : 'off'}`}${keysNote}`
        if (widening && !confirmed) {
          return confirmationRequired('device_sharing_set', summary, {
            action, deviceId, mode,
            ...(withKeys === undefined ? {} : { withKeys }),
            ...(withGrants === undefined ? {} : { withGrants }),
          })
        }
        const appliedSteps: string[] = []
        let status: SyncStatusLike | undefined
        const step = async (name: string, run: () => Promise<SyncStatusLike>): Promise<void> => {
          status = await run()
          appliedSteps.push(name)
        }
        try {
          // Narrowing first: turn keys and grants off before changing the mode.
          if (withKeys === false) await step('keys:off', () => sync.syncSetKeys({ deviceId, enabled: false }))
          if (withGrants === false) await step('grants:off', () => sync.syncSetGrants({ deviceId, enabled: false }))
          await step(`providers:${mode}`, () => sync.syncSetMode({ deviceId, category: 'providers', mode }))
          // Widening last: turn keys and grants on after the mode is in place.
          if (withKeys === true) await step('keys:on', () => sync.syncSetKeys({ deviceId, enabled: true }))
          if (withGrants === true) await step('grants:on', () => sync.syncSetGrants({ deviceId, enabled: true }))
          const updated = status?.pairs.find(entry => entry.deviceId === deviceId)
          appendAudit(config, deps, { caller, alias: pair.name, action: 'device-sharing:set-paired-providers', outcome: 'ok', reason: summary, ...(widening ? { userConfirmed: true } : {}) })
          return {
            ok: true as const, action, applied: true, appliedSteps, summary, deviceId, mode,
            ...(withKeys === undefined ? {} : { withKeys }),
            ...(withGrants === undefined ? {} : { withGrants }),
            providerSharing: projectProviderSharing(updated),
          }
        } catch (error) {
          const currentAfter = status?.pairs.find(entry => entry.deviceId === deviceId) ?? current
          appendAudit(config, deps, { caller, alias: pair.name, action: 'device-sharing:set-paired-providers', outcome: 'failed', reason: errorMessage(error), ...(widening ? { userConfirmed: true } : {}) })
          return {
            ...failureFromError(error),
            appliedSteps,
            providerSharing: projectProviderSharing(currentAfter),
          }
        }
      }
      if (shared === undefined) return failure('device/unavailable', 'the shared model service is not mounted')
      if (action === 'set-permission') {
        const grantId = textField(request.grantId)
        const provider = textField(request.provider)
        const model = textField(request.model)
        if (grantId === undefined || provider === undefined || model === undefined) {
          return badRequest('set-permission needs grantId, provider, and model')
        }
        let grant: GrantLike | undefined
        let stick: StickRecordLike | undefined
        try {
          const found = owner?.listGrants().find(entry => entry.grantId === grantId)
          grant = found
          if (found !== undefined) stick = owner?.listSticks().find(entry => entry.deviceId === found.stickId)
        } catch (error) { return failureFromError(error) }
        if (grant === undefined) return failure('device/not-found', `no approved computer grant ${grantId}`)
        const resolvedGrant = grant
        const pc = owner?.grantPc(grantId)
        const summary = `Share model ${provider}/${model} with ${pc?.pcName ?? grantId} on stick ${stick?.name ?? resolvedGrant.stickId}`
        if (!confirmed) return confirmationRequired('device_sharing_set', summary, { action, grantId, provider, model })
        const dailyTokenLimit = numberField(request.dailyTokenLimit)
        try {
          const permission = await shared.setPermission({
            grantId,
            stickId: resolvedGrant.stickId,
            machineId: resolvedGrant.machineId,
            provider,
            model,
            ...(dailyTokenLimit === undefined ? {} : { dailyTokenLimit }),
          })
          appendAudit(config, deps, { caller, alias: stick?.name ?? grant.stickId, action: 'device-sharing:set-permission', outcome: 'ok', reason: summary, userConfirmed: true })
          return {
            ok: true as const, action, applied: true, summary,
            permission: projectPermission(permission, resolvedGrant, pc, stick?.name),
          }
        } catch (error) {
          appendAudit(config, deps, { caller, alias: stick?.name ?? grant.stickId, action: 'device-sharing:set-permission', outcome: 'failed', reason: errorMessage(error), userConfirmed: true })
          return failureFromError(error)
        }
      }
      if (action === 'remove-permission') {
        const permissionId = textField(request.permissionId)
        if (permissionId === undefined) return badRequest('remove-permission needs permissionId')
        const summary = `Remove model permission ${permissionId}`
        try {
          const removed = await shared.removePermission(permissionId)
          appendAudit(config, deps, { caller, alias: permissionId, action: 'device-sharing:remove-permission', outcome: removed ? 'ok' : 'not-found', reason: summary })
          return { ok: true as const, action, applied: removed, removed: removed ? 1 : 0, summary }
        } catch (error) {
          appendAudit(config, deps, { caller, alias: permissionId, action: 'device-sharing:remove-permission', outcome: 'failed', reason: errorMessage(error) })
          return failureFromError(error)
        }
      }
      if (action === 'remove-grant-sharing') {
        const grantId = textField(request.grantId)
        if (grantId === undefined) return badRequest('remove-grant-sharing needs grantId')
        try {
          const ids = shared.listPermissions().filter(permission => permission.grantId === grantId).map(permission => permission.id)
          let removed = 0
          for (const id of ids) {
            if (await shared.removePermission(id)) removed += 1
          }
          const summary = `Remove ${String(removed)} shared model permission(s) for grant ${grantId}`
          appendAudit(config, deps, { caller, alias: grantId, action: 'device-sharing:remove-grant-sharing', outcome: 'ok', reason: summary })
          return { ok: true as const, action, applied: removed > 0, removed, summary }
        } catch (error) {
          appendAudit(config, deps, { caller, alias: grantId, action: 'device-sharing:remove-grant-sharing', outcome: 'failed', reason: errorMessage(error) })
          return failureFromError(error)
        }
      }
      if (action === 'set-models') {
        const models = parseModelRefs(request.models)
        if (models === undefined) return badRequest('set-models needs a models array of {provider, model}')
        let status: SharingStatusLike
        try { status = await shared.sharingStatus() } catch (error) { return failureFromError(error) }
        const current = status.sharedModels
        const defaultSelector = status.defaultSelector
        const widening = models.some(model => !current.some(entry => entry.provider === model.provider && entry.model === model.model))
          || (models.length === 0 && defaultSelector.kind !== 'none')
        const summary = `Set explicit shared models to ${models.length === 0 ? '(none)' : models.map(model => `${model.provider}/${model.model}`).join(', ')}; default selector remains ${describeSelector(defaultSelector)}`
        if (widening && !confirmed) return confirmationRequired('device_sharing_set', summary, { action, models, selector: defaultSelector })
        try {
          const next = await shared.setSharedModels(models)
          appendAudit(config, deps, { caller, alias: 'sharing', action: 'device-sharing:set-models', outcome: 'ok', reason: summary, ...(widening ? { userConfirmed: true } : {}) })
          return { ok: true as const, action, applied: true, summary, sharing: projectSharing(next) }
        } catch (error) {
          appendAudit(config, deps, { caller, alias: 'sharing', action: 'device-sharing:set-models', outcome: 'failed', reason: errorMessage(error), ...(widening ? { userConfirmed: true } : {}) })
          return failureFromError(error)
        }
      }
      if (action === 'set-default') {
        const selector = parseSelector(request.selector)
        if (selector === undefined) return badRequest('set-default needs a selector of kind none, family, or model')
        let current: SharingSelectorLike
        try { current = (await shared.sharingStatus()).defaultSelector } catch (error) { return failureFromError(error) }
        const widening = selector.kind !== 'none' && !sameSelector(selector, current)
        const summary = `Set default shared model selector to ${describeSelector(selector)}`
        if (widening && !confirmed) return confirmationRequired('device_sharing_set', summary, { action, selector })
        try {
          const status = await shared.setSharingDefault(selector)
          appendAudit(config, deps, { caller, alias: 'sharing', action: 'device-sharing:set-default', outcome: 'ok', reason: summary, ...(widening ? { userConfirmed: true } : {}) })
          return { ok: true as const, action, applied: true, summary, sharing: projectSharing(status) }
        } catch (error) {
          appendAudit(config, deps, { caller, alias: 'sharing', action: 'device-sharing:set-default', outcome: 'failed', reason: errorMessage(error), ...(widening ? { userConfirmed: true } : {}) })
          return failureFromError(error)
        }
      }
      if (action === 'unlock') {
        const stickId = textField(request.stickId)
        if (stickId === undefined) return badRequest('unlock needs stickId')
        let stick: StickRecordLike | undefined
        try { stick = owner?.listSticks().find(entry => entry.deviceId === stickId) } catch (error) { return failureFromError(error) }
        const summary = `Unlock sharing for stick ${stick?.name ?? stickId} after wrong password tries`
        if (!confirmed) return confirmationRequired('device_sharing_set', summary, { action, stickId })
        try {
          const status = await shared.unlockStickSharing(stickId)
          appendAudit(config, deps, { caller, alias: stick?.name ?? stickId, action: 'device-sharing:unlock', outcome: 'ok', reason: summary, userConfirmed: true })
          return { ok: true as const, action, applied: true, summary, sharing: projectSharing(status) }
        } catch (error) {
          appendAudit(config, deps, { caller, alias: stick?.name ?? stickId, action: 'device-sharing:unlock', outcome: 'failed', reason: errorMessage(error), userConfirmed: true })
          return failureFromError(error)
        }
      }
      if (action === 'clear-sharing') {
        try {
          const permissions = shared.listPermissions()
          let removed = 0
          for (const permission of permissions) {
            if (await shared.removePermission(permission.id)) removed += 1
          }
          await shared.setSharedModels([])
          const status = await shared.setSharingDefault({ kind: 'none' })
          const summary = `Removed ${String(removed)} per-computer permission(s), cleared shared models and the default selector, and ended running leases`
          appendAudit(config, deps, { caller, alias: 'sharing', action: 'device-sharing:clear-sharing', outcome: 'ok', reason: summary })
          return { ok: true as const, action, applied: true, removed, summary, sharing: projectSharing(status) }
        } catch (error) {
          appendAudit(config, deps, { caller, alias: 'sharing', action: 'device-sharing:clear-sharing', outcome: 'failed', reason: errorMessage(error) })
          return failureFromError(error)
        }
      }
      return badRequest('device_sharing_set action must be set-permission, remove-permission, remove-grant-sharing, set-models, set-default, unlock, clear-sharing, or set-paired-providers')
    },
  })

  registerTool(ctx, {
    name: 'device_mode_set',
    description: [
      'Change what one paired device may do on THIS host (Allow/Ask/Off). This is the inbound policy for',
      'that device; it is not what this host may do on that device. Widening access (for example',
      'ask -> allow or off -> ask) requires userConfirmed: true; without it the call changes nothing and',
      'returns what would happen so the agent must ask its user first. When the current mode is unknown,',
      'anything except off needs confirmation. This is an instruction-level safeguard, not proof that the',
      'user answered. A USB stick\'s mode is the outbound policy for this host on the stick and belongs to',
      'the stick itself; it cannot be changed from here. Audited.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Paired device id, name, or alias from device_list.' },
        mode: { type: 'string', enum: ['allow', 'ask', 'off'], description: 'New inbound native-execution mode for that device on this host.' },
        userConfirmed: { type: 'boolean', description: 'Must be true after the user explicitly said yes when widening access.' },
      },
      required: ['device', 'mode'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          status: { type: 'string' },
          confirmationRequired: { type: 'boolean' },
          device: { type: 'string' },
          name: { type: 'string' },
          mode: { type: 'string' },
          previousMode: { type: 'string' },
          changed: { type: 'boolean' },
          summary: { type: 'string' },
          nextSteps: { type: 'array', items: { type: 'string' } },
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as Record<string, unknown>
        if (result.ok !== true) {
          const error = result.error as ToolFailure['error'] | undefined
          const steps = Array.isArray(result.nextSteps) ? result.nextSteps as string[] : []
          return [{ type: 'text', text: `${error?.code ?? 'error'}: ${error?.message ?? ''}${steps.length === 0 ? '' : `\n${steps.join('\n')}`}` }]
        }
        return [{ type: 'text', text: `${String(result.name ?? result.device ?? '')}: inbound mode ${String(result.previousMode ?? 'unknown')} → ${String(result.mode ?? '')} (what that device may do here)` }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const request = narrow(args)
      const device = textField(request.device)
      const mode = request.mode
      if (device === undefined) return badRequest('device_mode_set needs a device')
      if (!isMode(mode)) return badRequest('mode must be allow, ask, or off')
      const confirmed = request.userConfirmed === true
      const caller = callerOf(exec)
      const conn = connections()
      const owner = stickOwner()
      let pair: PairViewLike | undefined
      if (conn !== undefined) {
        try { pair = conn.list().pairs.find(entry => entry.deviceId === device || entry.name === device || entry.alias === device) } catch (error) { return failureFromError(error) }
      }
      if (pair !== undefined) {
        const previous = pair.execMode
        const widening = previous === undefined ? mode !== 'off' : MODE_RANK[mode] > MODE_RANK[previous]
        const summary = `Change what ${pair.name} may do on this host from ${previous ?? 'unknown'} to ${mode}`
        if (widening && !confirmed) {
          return confirmationRequired('device_mode_set', summary, { device: pair.deviceId, name: pair.name, mode, ...(previous === undefined ? {} : { previousMode: previous }) })
        }
        const store = conn?.store
        if (store === undefined) return failure('device/unavailable', 'the connections pair store is not available')
        try {
          await store.setPairExecMode(pair.deviceId, mode)
          try { (ctx as unknown as { emit?: (event: string, data: unknown) => void }).emit?.('connections/pair-exec-mode', { deviceId: pair.deviceId, mode }) } catch { /* no observer mounted */ }
          appendAudit(config, deps, { caller, alias: pair.name, action: 'device-mode:set', outcome: 'ok', reason: summary, ...(widening ? { userConfirmed: true } : {}) })
          return {
            ok: true as const, device: pair.deviceId, name: pair.name, mode,
            ...(previous === undefined ? {} : { previousMode: previous }),
            changed: previous !== mode, summary,
          }
        } catch (error) {
          appendAudit(config, deps, { caller, alias: pair.name, action: 'device-mode:set', outcome: 'failed', reason: errorMessage(error), ...(widening ? { userConfirmed: true } : {}) })
          return failureFromError(error)
        }
      }
      let stick: StickRecordLike | undefined
      let target: StickCallTarget | undefined
      try {
        stick = owner?.listSticks().find(entry => entry.deviceId === device || entry.name === device)
        target = owner?.listCallTargets().find(entry => entry.name === device || entry.deviceId === device || entry.stickName === device)
      } catch (error) { return failureFromError(error) }
      if (stick !== undefined || target !== undefined) {
        return failure(
          'peer/unsupported',
          'a USB stick\'s Allow/Ask/Off mode is the outbound policy for this host on the stick and belongs to the stick itself; it cannot be changed from the server. Ask the user to change it on the stick (or on the stick\'s page)',
          'Change the mode on the stick itself.',
        )
      }
      return failure('device/not-found', `no paired device or stick named ${device}`)
    },
  })
}
