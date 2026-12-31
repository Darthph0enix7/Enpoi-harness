/**
 * enpoi-peer-bridge — caller-side remote device administration tools
 * (`peer_device_info`, `peer_update`, `peer_restart`).
 *
 * These are the model-facing half of the Tailscale-style device dashboard:
 * from any paired device, read every other paired device's build/update state,
 * drive the target's own two-phase updater (`check` → `prepare` → `apply`),
 * and request its graceful after-turn restart. `self` (or an omitted device)
 * targets this device through the local updater/restart marker instead of the
 * network, so one tool surface manages both the list and the host itself.
 *
 * The target enforces the admin gate (`debug` exposure) and audits every call
 * under `peer.admin.*`. A target that predates remote administration answers
 * the peer handshake without the `device-admin` capability; that surfaces as a
 * clear `peer/device-too-old` failure telling the operator to update it once
 * locally, never as an opaque transport error.
 *
 * @module dsh-enpoi-peer-bridge/admin-tools
 */

import type { Context } from '@deepseek-ai/cordis'
import type { JsonSchemaNode, ToolDefinition } from '@deepseek-ai/dsh-tools'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  PeerService,
  describePeerAdminError,
  hintFor,
  localSleepMode,
  localUpdateService,
  readLocalDeviceInfo,
  writeRestartMarker,
  type PeerAdminInfoValue,
  type PeerAdminRestartValue,
  type PeerAdminUpdateAction,
  type PeerAdminUpdateRun,
  type PeerAdminUpdateService,
  type PeerAdminUpdateState,
  type PeerAdminUpdateValue,
  type PeerDeviceIdentitySnapshot,
  type PeerDeviceSnapshotValue,
} from '@deepseek-ai/dsh-api-peer'
import { PeerBridgeError, PeerClient, type PeerHandshakeValue } from './peer-client.js'
import type { DialablePairing } from './pairings.js'
import { dialAlias, readPairingDocument } from './pairings.js'
import { buildPeerClient, isStickPairing, registerStickTargetResolver, resolveCallerTarget } from './call-target.js'
import { conformToSchema } from './remote-exec-tools.js'

/** Live-editable config the bridge already resolves before calling this module. */
export interface PeerAdminToolConfig {
  readonly pairingsPath: string
  readonly device?: string
  readonly maxReconnects?: number
}

/** Carrier + local-service seams for tests. */
export interface PeerAdminToolDeps {
  readonly fetch?: typeof fetch
  readonly webSocket?: (url: string) => unknown
  /** Local update service override (defaults to the mounted `updateCheck` service). */
  readonly update?: () => PeerAdminUpdateService | undefined
  /** Local sleep-mode override. */
  readonly sleepMode?: () => 'awake' | 'sleeping' | 'unknown'
  /** Harness home override for local info / restart marker. */
  readonly home?: string
  /** Clock override. */
  readonly now?: () => number
  /** Reconnect poll interval override (ms). */
  readonly pollIntervalMs?: number
  /** Sleep seam for reconnect polling (tests). */
  readonly sleep?: (ms: number) => Promise<void>
}

/** Failure value the tools return instead of throwing into the model turn. */
interface ToolFailure {
  readonly ok: false
  readonly error: { readonly code: string; readonly message: string; readonly endpoint?: string; readonly hint?: string }
}

const ACTIONS: readonly PeerAdminUpdateAction[] = ['check', 'prepare', 'apply']
const SELF_NAMES = new Set(['self', 'local', 'this-device', 'this_device'])
/** Default reconnect wait after `apply`, in seconds. */
const DEFAULT_APPLY_WAIT_SEC = 180
/** Delay between reconnect probes. */
const DEFAULT_POLL_INTERVAL_MS = 2_000
/** One reconnect probe's deadline: a restarting host may accept and drop. */
const PROBE_TIMEOUT_MS = 5_000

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

function narrow(args: unknown): Record<string, unknown> {
  return typeof args === 'object' && args !== null && !Array.isArray(args) ? args as Record<string, unknown> : {}
}

/** Register one tool whose result is projected onto its declared output schema. */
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

function textField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Output schema for the identity block shared by peer_device_info and peer_status. */
export function deviceIdentitySchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      role: { type: 'string' },
      workerHost: { type: 'string' },
      targetAlias: { type: 'string' },
      targetDevice: { type: 'string' },
      targetIsSelf: { type: 'boolean' },
      source: { type: 'string' },
      hubOwner: { type: 'string' },
      operatorOwner: { type: 'string' },
    },
    required: ['role', 'workerHost', 'targetAlias', 'targetDevice', 'targetIsSelf', 'source', 'hubOwner', 'operatorOwner'],
  }
}

/** Output schema for the redacted device snapshot shared by peer_device_info and peer_status. */
export function deviceSnapshotSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      identity: deviceIdentitySchema(),
      stable: {
        type: 'object',
        additionalProperties: false,
        properties: {
          os: { type: 'string' },
          platform: { type: 'string' },
          arch: { type: 'string' },
          release: { type: 'string' },
          cpuModel: { type: 'string' },
          cpuCount: { type: 'number' },
          memoryBytes: { type: 'number' },
          gpu: {
            type: 'object',
            additionalProperties: false,
            properties: {
              availability: { type: 'string' },
              name: { type: 'string' },
              vramBytes: { type: 'number' },
              driver: { type: 'string' },
              source: { type: 'string' },
            },
            required: ['availability', 'source'],
          },
          storage: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: { type: 'string' },
              totalBytes: { type: 'number' },
              freeBytes: { type: 'number' },
              source: { type: 'string' },
            },
            required: ['source'],
          },
          runtimes: { type: 'array', items: { type: 'string' } },
          harnessVersion: { type: 'string' },
          harnessChannel: { type: 'string' },
          harnessCommit: { type: 'string' },
          capabilities: { type: 'array', items: { type: 'string' } },
          workspaces: { type: 'array', items: { type: 'string' } },
        },
      },
      dynamic: {
        type: 'object',
        additionalProperties: false,
        properties: {
          online: { type: 'boolean' },
          observedAt: { type: 'string' },
          uptimeSec: { type: 'number' },
          loadAverage: { type: 'array', items: { type: 'number' } },
          freeMemoryBytes: { type: 'number' },
          freeVramBytes: { type: 'number' },
          storagePressure: { type: 'string' },
          power: {
            type: 'object',
            additionalProperties: false,
            properties: {
              state: { type: 'string' },
              batteryPercent: { type: 'number' },
              charging: { type: 'boolean' },
            },
            required: ['state'],
          },
          activeSessions: { type: 'number' },
          sessionLatch: { type: 'string' },
          sleepMode: { type: 'string' },
        },
        required: ['online', 'observedAt'],
      },
      freshness: {
        type: 'object',
        additionalProperties: false,
        properties: {
          observedAt: { type: 'string' },
          ageMs: { type: 'number' },
          source: { type: 'array', items: { type: 'string' } },
          stale: { type: 'boolean' },
          unknown: { type: 'array', items: { type: 'string' } },
        },
        required: ['observedAt', 'ageMs', 'source', 'stale', 'unknown'],
      },
      redaction: {
        type: 'object',
        additionalProperties: false,
        properties: {
          homeAlias: { type: 'string' },
          secretsIncluded: { type: 'boolean' },
          envIncluded: { type: 'boolean' },
        },
        required: ['homeAlias', 'secretsIncluded', 'envIncluded'],
      },
    },
    required: ['identity', 'stable', 'dynamic', 'freshness', 'redaction'],
  }
}

/** Count live harness sessions when the context exposes the sessions service. */
export function countActiveSessions(ctx: Context): number | undefined {
  try {
    const host = ctx as unknown as {
      readonly get?: (key: string) => unknown
      readonly sessions?: { readonly list?: () => readonly unknown[] }
      readonly agents?: { readonly list?: () => readonly unknown[] }
    }
    const sessions = host.sessions ?? host.get?.('sessions') as { readonly list?: () => readonly unknown[] } | undefined
    if (typeof sessions?.list === 'function') {
      const list = sessions.list()
      if (Array.isArray(list)) return list.length
    }
    const agents = host.agents ?? host.get?.('agents') as { readonly list?: () => readonly unknown[] } | undefined
    if (typeof agents?.list === 'function') {
      const list = agents.list()
      if (Array.isArray(list)) return list.length
    }
  } catch { /* count stays unknown */ }
  return undefined
}

/** Local harness device name for worker identity, falling back to pairing doc or self. */
export function localDeviceName(ctx: Context, configuredDevice: string | undefined, fallback?: string): string {
  if (configuredDevice !== undefined && configuredDevice !== '') return configuredDevice
  try {
    const host = ctx as unknown as { readonly get?: (key: string) => unknown }
    const service = host.get?.('peerService') as { readonly pairings?: { readonly device?: () => string } } | undefined
    const named = service?.pairings?.device?.()
    if (typeof named === 'string' && named !== '') return named
  } catch { /* fall back */ }
  return fallback !== undefined && fallback !== '' ? fallback : 'self'
}

/** Identity block for this worker host addressing itself. */
export function localDeviceIdentity(workerHost: string, targetAlias = 'self'): PeerDeviceIdentitySnapshot {
  return {
    role: 'worker',
    workerHost,
    targetAlias,
    targetDevice: workerHost,
    targetIsSelf: true,
    source: 'local',
    hubOwner: 'hub',
    operatorOwner: 'hub',
  }
}

/** Identity block for this worker host addressing a paired target. */
export function remoteDeviceIdentity(input: {
  readonly workerHost: string
  readonly targetAlias: string
  readonly targetDevice: string
  readonly source: 'peer.handshake' | 'peer.admin'
}): PeerDeviceIdentitySnapshot {
  return {
    role: 'worker',
    workerHost: input.workerHost,
    targetAlias: input.targetAlias,
    targetDevice: input.targetDevice,
    // A remote alias is a paired target, never inferred to be this host;
    // `self`/`local` always take the local-target path instead.
    targetIsSelf: false,
    source: input.source,
    hubOwner: 'hub',
    operatorOwner: 'hub',
  }
}

/** Build a redacted local snapshot for peer_device_info / peer_status. */
export function localPeerDeviceSnapshot(
  ctx: Context,
  deps: PeerAdminToolDeps,
  identity: PeerDeviceIdentitySnapshot,
  options: {
    readonly capabilities?: readonly string[]
    readonly sessionLatch?: string
    readonly harnessVersion?: string
    readonly harnessChannel?: string
    readonly harnessCommit?: string
  } = {},
): PeerDeviceSnapshotValue {
  return PeerService.deviceSnapshot({
    identity,
    ...(deps.home === undefined ? {} : { home: deps.home }),
    ...(deps.now === undefined ? {} : { now: deps.now, observedAt: deps.now() }),
    ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
    ...(options.sessionLatch === undefined ? {} : { sessionLatch: options.sessionLatch }),
    ...(options.harnessVersion === undefined ? {} : { harnessVersion: options.harnessVersion }),
    ...(options.harnessChannel === undefined ? {} : { harnessChannel: options.harnessChannel }),
    ...(options.harnessCommit === undefined ? {} : { harnessCommit: options.harnessCommit }),
    workspaces: ['~'],
    ...(() => {
      const active = countActiveSessions(ctx)
      return active === undefined ? {} : { activeSessions: active }
    })(),
  })
}

function safeToolMap(value: unknown): Readonly<Record<string, string | false>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const out: Record<string, string | false> = {}
  for (const [name, present] of Object.entries(value as Record<string, unknown>)) {
    if (out[name] !== undefined) continue
    out[name] = present === false ? false : typeof present === 'string' ? present : String(present)
  }
  return out
}

interface RemoteSysinfoFacts {
  readonly os?: string
  readonly platform?: string
  readonly release?: string
  readonly arch?: string
  readonly cpus?: number
  readonly memoryBytes?: number
  readonly harnessVersion?: string
  readonly nodeVersion?: string
  readonly pathTools?: Readonly<Record<string, string | false>>
  readonly packageManagers?: Readonly<Record<string, string | false>>
  readonly home?: string
}

function normalizeRemoteSysinfo(raw: unknown): RemoteSysinfoFacts | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  if (Object.keys(record).length === 0) return undefined
  const text = (key: string): string | undefined => typeof record[key] === 'string' && (record[key] as string) !== '' ? record[key] as string : undefined
  const num = (key: string): number | undefined => typeof record[key] === 'number' && Number.isFinite(record[key]) ? record[key] as number : undefined
  const pathTools = safeToolMap(record.pathTools)
  const packageManagers = safeToolMap(record.packageManagers)
  const os = text('os')
  const platform = text('platform')
  const release = text('release')
  const arch = text('arch')
  const cpus = num('cpus')
  const memoryBytes = num('memoryBytes')
  const harnessVersion = text('harnessVersion')
  const nodeVersion = text('nodeVersion')
  const home = text('home')
  return {
    ...(os === undefined ? {} : { os }),
    ...(platform === undefined ? {} : { platform }),
    ...(release === undefined ? {} : { release }),
    ...(arch === undefined ? {} : { arch }),
    ...(cpus === undefined ? {} : { cpus }),
    ...(memoryBytes === undefined ? {} : { memoryBytes }),
    ...(harnessVersion === undefined ? {} : { harnessVersion }),
    ...(nodeVersion === undefined ? {} : { nodeVersion }),
    ...(pathTools === undefined ? {} : { pathTools }),
    ...(packageManagers === undefined ? {} : { packageManagers }),
    ...(home === undefined ? {} : { home }),
  }
}

/** Build a redacted remote snapshot from admin info, handshake, and best-effort sysinfo facts. */
export function remotePeerDeviceSnapshot(input: {
  readonly identity: PeerDeviceIdentitySnapshot
  readonly online: boolean
  readonly admin?: {
    readonly version?: string
    readonly channel?: string
    readonly commit?: string
    readonly os?: { readonly platform?: string; readonly type?: string; readonly release?: string; readonly arch?: string }
    readonly uptimeSec?: number
    readonly sleepMode?: string
  }
  readonly sysinfoRaw?: unknown
  readonly sysinfoUnavailable?: 'denied' | 'unsupported' | 'unreachable'
  readonly capabilities?: readonly string[]
  readonly workspaces?: readonly string[]
  readonly sessionLatch?: string
  readonly activeSessions?: number
  readonly observedAt?: number
}): PeerDeviceSnapshotValue {
  const sysinfo = normalizeRemoteSysinfo(input.sysinfoRaw)
  const sysinfoHome = sysinfo?.home
  const sysinfoSafe: Omit<RemoteSysinfoFacts, 'home'> | undefined = sysinfo === undefined
    ? undefined
    : {
      ...(sysinfo.os === undefined ? {} : { os: sysinfo.os }),
      ...(sysinfo.platform === undefined ? {} : { platform: sysinfo.platform }),
      ...(sysinfo.release === undefined ? {} : { release: sysinfo.release }),
      ...(sysinfo.arch === undefined ? {} : { arch: sysinfo.arch }),
      ...(sysinfo.cpus === undefined ? {} : { cpus: sysinfo.cpus }),
      ...(sysinfo.memoryBytes === undefined ? {} : { memoryBytes: sysinfo.memoryBytes }),
      ...(sysinfo.harnessVersion === undefined ? {} : { harnessVersion: sysinfo.harnessVersion }),
      ...(sysinfo.nodeVersion === undefined ? {} : { nodeVersion: sysinfo.nodeVersion }),
      ...(sysinfo.pathTools === undefined ? {} : { pathTools: sysinfo.pathTools }),
      ...(sysinfo.packageManagers === undefined ? {} : { packageManagers: sysinfo.packageManagers }),
    }
  const safeWorkspaces = input.workspaces?.map(root => root)
  return PeerService.remoteDeviceSnapshot({
    identity: input.identity,
    online: input.online,
    ...(input.observedAt === undefined ? {} : { observedAt: input.observedAt }),
    ...(input.admin === undefined ? {} : { admin: input.admin }),
    ...(sysinfoSafe === undefined ? {} : { sysinfo: sysinfoSafe }),
    ...(input.sysinfoUnavailable === undefined ? {} : { sysinfoUnavailable: input.sysinfoUnavailable }),
    ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
    ...(safeWorkspaces === undefined ? {} : { workspaces: safeWorkspaces }),
    ...(input.sessionLatch === undefined ? {} : { sessionLatch: input.sessionLatch }),
    ...(input.activeSessions === undefined ? {} : { activeSessions: input.activeSessions }),
    ...(sysinfoHome === undefined ? {} : { userHome: sysinfoHome }),
  })
}

/** Whether the device argument targets this device. */
export function isSelfDevice(device: string | undefined): boolean {
  return device === undefined || device === '' || SELF_NAMES.has(device.toLowerCase())
}

/** Structured failure with the re-pair/update guidance attached. */
function failureOf(error: unknown, endpoint?: string): ToolFailure {
  if (error instanceof PeerBridgeError) {
    const reason = typeof error.details.reason === 'string' ? error.details.reason : undefined
    const hint = hintFor(error.code, reason, error.details).hint
    return {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        ...(error.endpoint === '' ? {} : { endpoint: error.endpoint }),
        ...(hint === undefined ? {} : { hint }),
      },
    }
  }
  const described = describePeerAdminError(error)
  return {
    ok: false,
    error: {
      code: described.code,
      message: described.message,
      ...(endpoint === undefined ? {} : { endpoint }),
      ...(described.hint === undefined ? {} : { hint: described.hint }),
    },
  }
}

function tooOldError(endpoint: string, capability: string): PeerBridgeError {
  return new PeerBridgeError(
    'peer/device-too-old',
    `device too old for remote device management — update it once locally (missing ${capability} capability)`,
    endpoint,
    { reason: 'admin-unsupported', capability },
  )
}

/** Build the caller client for one alias using the pairing document. */
function makeClient(config: PeerAdminToolConfig, pairing: DialablePairing, deps: PeerAdminToolDeps): PeerClient {
  return buildPeerClient(pairing, {
    pairingsPath: config.pairingsPath,
    device: config.device ?? pairing.peer,
    ...(config.maxReconnects === undefined ? {} : { maxReconnects: config.maxReconnects }),
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    ...(deps.webSocket === undefined ? {} : { webSocket: deps.webSocket as never }),
  })
}

/** Negotiate the peer handshake and require the admin capability. */
async function requireAdmin(client: PeerClient, endpoint: string): Promise<PeerHandshakeValue> {
  const handshake = await client.handshake()
  if (!handshake.capabilities.includes('device-admin')) throw tooOldError(endpoint, 'device-admin')
  return handshake
}

/** Translate an admin-namespace call, naming an absent admin surface clearly. */
async function callAdmin<T>(client: PeerClient, endpoint: string, method: string, request: unknown): Promise<T> {
  try {
    return await client.callNamespace<T>('peer.admin', method, request)
  } catch (error) {
    if (error instanceof PeerBridgeError) {
      const code = error.code
      if (code === 'peer/device-too-old') throw error
      // A build whose handshake advertised the capability but serves no such
      // method is still too old to update remotely; name it that way instead
      // of a transport failure.
      if (code === 'gateway/not-found' || code === 'gateway/unknown-method' || code === 'gateway/bad-request') {
        const lower = error.message.toLowerCase()
        if (lower.includes('not found') || lower.includes('unknown') || lower.includes('http 404')) {
          throw tooOldError(endpoint, 'peer.admin')
        }
      }
    }
    throw error
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

interface ReconnectSnapshot {
  readonly instanceId?: string
  readonly version?: string
}

/**
 * Poll the target's handshake until the service instance changes (a restart) or
 * the deadline expires; then read its info for the reported version.
 * @param client - admin client for the target.
 * @param endpoint - target endpoint for failures.
 * @param before - instance/version observed before the action.
 * @param waitMs - deadline in milliseconds; zero probes once and returns.
 * @param deps - test seams.
 * @returns whether the device came back on a new instance and its version.
 */
export async function waitForReconnect(
  client: PeerClient,
  endpoint: string,
  before: ReconnectSnapshot,
  waitMs: number,
  deps: PeerAdminToolDeps = {},
): Promise<{ readonly reconnected: boolean; readonly version?: string; readonly instanceId?: string; readonly waitedMs: number }> {
  const pollMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const sleep = deps.sleep ?? defaultSleep
  const startedAt = Date.now()
  const deadline = startedAt + Math.max(0, waitMs)
  let lastInstance: string | undefined
  let reachable = false
  let version: string | undefined
  while (true) {
    try {
      const handshake = await withTimeout(client.handshake(), PROBE_TIMEOUT_MS)
      reachable = true
      lastInstance = handshake.instanceId
      version = handshake.harnessVersion
      if (before.instanceId === undefined || handshake.instanceId !== before.instanceId) {
        return { reconnected: true, ...(version === undefined ? {} : { version }), ...(handshake.instanceId === undefined ? {} : { instanceId: handshake.instanceId }), waitedMs: Date.now() - startedAt }
      }
    } catch {
      reachable = false
    }
    if (Date.now() >= deadline) {
      return {
        reconnected: false,
        ...(version === undefined ? {} : { version }),
        ...(lastInstance === undefined ? {} : { instanceId: lastInstance }),
        waitedMs: Date.now() - startedAt,
      }
    }
    await sleep(pollMs)
    if (Date.now() >= deadline && !reachable) break
  }
  return { reconnected: false, waitedMs: Date.now() - startedAt }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error(`probe timed out after ${String(ms)}ms`)) }, ms)
    timer.unref?.()
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}

/** One flattened info result the tools and renderer share. */
interface InfoResult {
  readonly ok: true
  readonly device: string
  readonly self: boolean
  readonly alias?: string
  readonly version: string
  readonly channel: string
  readonly commit: string
  readonly os?: string
  readonly arch?: string
  readonly uptimeSec: number
  readonly lastRestartAt: number
  readonly sleepMode: string
  readonly updateState: string
  readonly latestVersion?: string
  readonly prepared: boolean
  readonly preparedVersion?: string
  readonly runPhase?: string
  readonly updateCurrent?: string
}

function renderInfo(value: InfoResult & { readonly identity?: unknown; readonly snapshot?: unknown }): string {
  const lines = [
    `${value.device}${value.self ? ' (this device)' : ''} — harness ${value.version} (${value.channel}${value.commit === '' ? '' : ` @ ${value.commit.slice(0, 7)}`})`,
    `OS ${value.os ?? ''} ${value.arch ?? ''} · uptime ${String(Math.floor(value.uptimeSec / 60))}m · sleep ${value.sleepMode}`,
    `update: ${value.updateState}${value.latestVersion === undefined ? '' : ` → ${value.latestVersion}`}${value.prepared ? ` (prepared ${value.preparedVersion ?? ''})` : ''}${value.runPhase === undefined ? '' : ` · run ${value.runPhase}`}`,
  ]
  if (value.identity !== undefined) {
    const identity = narrow(value.identity)
    lines.push(`worker=${String(identity.workerHost ?? '')} → target=${String(identity.targetAlias ?? '')} (${String(identity.targetDevice ?? '')})${identity.targetIsSelf === true ? ' [this worker host]' : ''}`)
  }
  if (value.snapshot !== undefined) {
    const snapshot = narrow(value.snapshot)
    const stable = narrow(snapshot.stable)
    const dynamic = narrow(snapshot.dynamic)
    const gpu = narrow(stable.gpu)
    const freshness = narrow(snapshot.freshness)
    const unknown = Array.isArray(freshness.unknown) ? freshness.unknown as unknown[] : []
    const os = [stable.os, stable.arch].filter(part => typeof part === 'string' && part !== '').join('/') || 'unknown'
    const gpuLabel = gpu.availability === 'present'
      ? `present${typeof gpu.name === 'string' ? ` (${gpu.name})` : ''}`
      : String(gpu.availability ?? 'unknown')
    lines.push(`snapshot ${os} cpu=${String(stable.cpuCount ?? 'unknown')} mem=${String(stable.memoryBytes ?? 'unknown')} gpu=${gpuLabel} online=${String(dynamic.online === true)}${unknown.length === 0 ? '' : ` unknown=${unknown.join(',')}`}`)
  }
  return lines.join('\n')
}

function renderFailure(error: ToolFailure['error'] | undefined): string {
  if (error === undefined) return 'peer admin call failed'
  const head = `${error.code}: ${error.message}`
  return error.hint === undefined ? head : `${head}\nHint: ${error.hint}`
}

/** Flatten one `peer.admin.info` value into the tool result shape. */
function flattenInfo(device: string, self: boolean, alias: string | undefined, info: PeerAdminInfoValue): InfoResult {
  return {
    ok: true,
    device,
    self,
    ...(alias === undefined ? {} : { alias }),
    version: info.version,
    channel: info.channel,
    commit: info.commit,
    os: info.os.platform,
    arch: info.os.arch,
    uptimeSec: info.uptimeSec,
    lastRestartAt: info.lastRestartAt,
    sleepMode: info.sleepMode,
    updateState: info.update.state,
    ...(info.update.latestVersion === undefined ? {} : { latestVersion: info.update.latestVersion }),
    prepared: info.update.prepared,
    ...(info.update.preparedVersion === undefined ? {} : { preparedVersion: info.update.preparedVersion }),
    ...(info.update.phase === undefined ? {} : { runPhase: info.update.phase }),
    ...(info.update.currentVersion === '' ? {} : { updateCurrent: info.update.currentVersion }),
  }
}

/** Local `self` info built from the same helpers `peer.admin.info` uses. */
function localInfo(ctx: Context, deps: PeerAdminToolDeps): { version: string; channel: string; commit: string; os: string; arch: string; uptimeSec: number; lastRestartAt: number; sleepMode: string; update: PeerAdminUpdateState } {
  const update = deps.update !== undefined ? deps.update() : localUpdateService(ctx)
  const sleepMode = deps.sleepMode !== undefined ? deps.sleepMode() : localSleepMode(ctx)
  const facts = readLocalDeviceInfo({
    ...(deps.home === undefined ? {} : { home: deps.home }),
    ...(update === undefined ? {} : { update }),
    sleepMode,
    ...(deps.now === undefined ? {} : { now: deps.now }),
  })
  return {
    version: facts.version,
    channel: facts.channel,
    commit: facts.commit,
    os: facts.os.platform,
    arch: facts.os.arch,
    uptimeSec: facts.uptimeSec,
    lastRestartAt: facts.lastRestartAt,
    sleepMode: facts.sleepMode,
    update: facts.update,
  }
}

/**
 * Register the remote device administration tools.
 * @param ctx - context providing `tools` plus optional `updateCheck`/`power` services.
 * @param config - resolved bridge config (pairings path, device, reconnect cap).
 * @param deps - carrier and local-service seams for tests.
 */
export function registerPeerAdminTools(ctx: Context, config: PeerAdminToolConfig, deps: PeerAdminToolDeps = {}): void {
  registerStickTargetResolver(config.pairingsPath, ctx)
  registerTool(ctx, {
    name: 'peer_device_info',
    description: [
      'Read a paired device\'s build and update state: harness version, channel, commit, OS, uptime,',
      'last restart, light-sleep mode, and whether an update is available or prepared. `device` is a',
      'pairing alias (or a paired device name); omit it or pass "self" to read THIS device. Requires',
      'full-control (debug) exposure on the target; the target audits the read. A device too old to',
      'expose device administration fails with peer/device-too-old (update it once locally).',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Pairing alias/device name, or "self" (default) for this device.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          device: { type: 'string' },
          self: { type: 'boolean' },
          alias: { type: 'string' },
          version: { type: 'string' },
          channel: { type: 'string' },
          commit: { type: 'string' },
          os: { type: 'string' },
          arch: { type: 'string' },
          uptimeSec: { type: 'number' },
          lastRestartAt: { type: 'number' },
          sleepMode: { type: 'string' },
          updateState: { type: 'string' },
          latestVersion: { type: 'string' },
          prepared: { type: 'boolean' },
          preparedVersion: { type: 'string' },
          runPhase: { type: 'string' },
          updateCurrent: { type: 'string' },
          identity: deviceIdentitySchema(),
          snapshot: deviceSnapshotSchema(),
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as unknown as InfoResult | ToolFailure
        if (!result.ok) return [{ type: 'text', text: renderFailure(result.error) }]
        return [{ type: 'text', text: renderInfo(result) }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow(args)
      const device = textField(request.device)
      if (isSelfDevice(device)) {
        const local = localInfo(ctx, deps)
        let fallbackDevice = config.device
        if (fallbackDevice === undefined) {
          try { fallbackDevice = readPairingDocument(config.pairingsPath).device } catch { fallbackDevice = undefined }
        }
        const workerHost = localDeviceName(ctx, fallbackDevice)
        const identity = localDeviceIdentity(workerHost)
        const snapshot = localPeerDeviceSnapshot(ctx, deps, identity, {
          harnessVersion: local.version,
          harnessChannel: local.channel,
          harnessCommit: local.commit,
        })
        return {
          ...flattenInfo('self', true, undefined, {
            ok: true,
            device: 'self',
            alias: 'self',
            version: local.version,
            channel: local.channel,
            commit: local.commit,
            os: { platform: local.os, type: '', release: '', version: '', arch: local.arch, hostname: '' },
            uptimeSec: local.uptimeSec,
            lastRestartAt: local.lastRestartAt,
            sleepMode: local.sleepMode as PeerAdminInfoValue['sleepMode'],
            update: local.update,
          }),
          identity,
          snapshot,
        }
      }
      let endpoint = ''
      let stick = false
      try {
        const { pairing, document } = resolveCallerTarget(config.pairingsPath, device!)
        endpoint = pairing.endpoint
        stick = isStickPairing(pairing)
        const client = makeClient(config, pairing, deps)
        const handshake = await requireAdmin(client, endpoint)
        const info = await callAdmin<PeerAdminInfoValue>(client, endpoint, 'info', { alias: dialAlias(pairing) })
        let sysinfoRaw: unknown
        let sysinfoUnavailable: 'denied' | 'unsupported' | undefined
        try {
          sysinfoRaw = await client.callNamespace<unknown>('peer.exec', 'sysinfo', undefined)
        } catch (error) {
          sysinfoUnavailable = error instanceof PeerBridgeError && error.code === 'peer/forbidden' ? 'denied' : 'unsupported'
        }
        let workspaceRoots: readonly string[] | undefined
        try {
          const execHandshake = narrow(await client.callNamespace<unknown>('peer.exec', 'handshake', {}))
          if (Array.isArray(execHandshake.workspaceRoots)) {
            workspaceRoots = execHandshake.workspaceRoots.filter((root): root is string => typeof root === 'string')
          }
        } catch { /* exec workspace roots stay unknown */ }
        const identity = remoteDeviceIdentity({
          workerHost: localDeviceName(ctx, config.device, document.device),
          targetAlias: pairing.alias,
          targetDevice: handshake.hostDevice ?? pairing.peer,
          source: 'peer.admin',
        })
        const snapshot = remotePeerDeviceSnapshot({
          identity,
          online: true,
          admin: {
            version: info.version,
            channel: info.channel,
            commit: info.commit,
            os: info.os,
            uptimeSec: info.uptimeSec,
            sleepMode: info.sleepMode,
          },
          ...(sysinfoRaw === undefined ? {} : { sysinfoRaw }),
          ...(sysinfoUnavailable === undefined ? {} : { sysinfoUnavailable }),
          capabilities: handshake.capabilities,
          ...(workspaceRoots === undefined || workspaceRoots.length === 0 ? {} : { workspaces: workspaceRoots }),
        })
        return {
          ...flattenInfo(pairing.alias, false, dialAlias(pairing), info),
          identity,
          snapshot,
        }
      } catch (error) {
        if (stick && error instanceof PeerBridgeError) {
          if (error.code === 'peer/target-unreachable') {
            return {
              ok: false,
              error: {
                code: 'peer/target-unreachable',
                message: 'the USB stick is offline or not reachable; start it and try again',
                endpoint,
                hint: 'Start the stick, then retry.',
              },
            }
          }
          if (error.code === 'peer/forbidden' || error.code === 'peer/device-too-old') {
            return {
              ok: false,
              error: {
                code: 'peer/device-too-old',
                message: 'this USB stick needs an update to support device info over the relay (update the stick)',
                endpoint,
                hint: 'Update the stick from the server, then start it again.',
              },
            }
          }
        }
        return failureOf(error, endpoint)
      }
    },
  })

  registerTool(ctx, {
    name: 'peer_update',
    description: [
      'Run the target device\'s own two-phase updater remotely. action: "check" refreshes the release',
      'catalog; "prepare" downloads and stages the update (version stays unchanged); "apply" switches,',
      'restarts, self-checks, and rolls back automatically on failure. `device` is a pairing alias or',
      '"self" (this device uses its local updater). Requires full-control (debug) exposure; audited on',
      'the target. Apply returns as soon as the run is scheduled, then waits (waitSec, default 180 for',
      'apply, 0 for other actions; 0 disables) for the new instance to reconnect and reports its version.',
      'A device too old to expose remote update fails with peer/device-too-old — update it once locally.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Pairing alias/device name, or "self" (default) for this device.' },
        action: { type: 'string', enum: [...ACTIONS], description: 'check | prepare | apply (default check).' },
        waitSec: { type: 'number', description: 'Seconds to wait for reconnect after apply (default 180; 0 disables).' },
        userConfirmed: { type: 'boolean', description: 'Set only after the owner explicitly said yes to this exact action. Recorded in the audit entry; not sent to older hosts.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          device: { type: 'string' },
          self: { type: 'boolean' },
          action: { type: 'string' },
          accepted: { type: 'boolean' },
          note: { type: 'string' },
          updateState: { type: 'string' },
          latestVersion: { type: 'string' },
          prepared: { type: 'boolean' },
          preparedVersion: { type: 'string' },
          runPhase: { type: 'string' },
          runId: { type: 'string' },
          runTarget: { type: 'string' },
          runResult: { type: 'string' },
          reconnected: { type: 'boolean' },
          version: { type: 'string' },
          waitedMs: { type: 'number' },
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as {
          ok: boolean; device?: string; action?: string; accepted?: boolean; note?: string
          updateState?: string; latestVersion?: string; prepared?: boolean; runPhase?: string
          reconnected?: boolean; version?: string; error?: ToolFailure['error']
        }
        if (!result.ok) return [{ type: 'text', text: renderFailure(result.error) }]
        const parts = [`${result.device ?? ''}: update ${result.action ?? ''} ${result.accepted === true ? 'accepted' : 'not scheduled'}`]
        const state = result.updateState === undefined ? '' : `state=${result.updateState}${result.latestVersion === undefined ? '' : ` latest=${result.latestVersion}`}${result.prepared === true ? ' prepared' : ''}`
        if (state !== '') parts.push(state)
        if (result.runPhase !== undefined) parts.push(`run ${result.runPhase}`)
        if (result.note !== undefined) parts.push(result.note)
        if (result.reconnected === true) parts.push(`reconnected (version ${result.version ?? 'unknown'})`)
        else if (result.reconnected === false) parts.push('device did not reconnect before the wait expired')
        return [{ type: 'text', text: parts.join('\n') }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const request = narrow(args)
      const device = textField(request.device)
      const action = (ACTIONS as readonly string[]).includes(String(request.action))
        ? request.action as PeerAdminUpdateAction
        : 'check'
      const waitSecRaw = numberField(request.waitSec)
      const waitSec = waitSecRaw ?? (action === 'apply' ? DEFAULT_APPLY_WAIT_SEC : 0)
      const waitMs = Math.min(waitSec, 3_600) * 1000
      const userConfirmed = request.userConfirmed === true
      if (isSelfDevice(device)) return await selfUpdate(ctx, deps, action, waitMs)
      let endpoint = ''
      try {
        const { pairing } = resolveCallerTarget(config.pairingsPath, device!)
        endpoint = pairing.endpoint
        if (isStickPairing(pairing)) {
          return {
            ok: false,
            error: {
              code: 'peer/unsupported',
              message: 'updating a USB stick while it runs is not supported: the stick program lives on the stick itself and replacing its files while it runs can corrupt it. Finish the stick (or close its window), update the stick files from the server, then start the stick again.',
              endpoint,
              hint: 'Finish the stick, update the stick folder from the server, then start it again.',
            },
          }
        }
        const client = makeClient(config, pairing, deps)
        const before = await requireAdmin(client, endpoint)
        const sendUserConfirmed = userConfirmed && before.capabilities.includes('user-confirmed')
        const value = await callAdmin<PeerAdminUpdateValue>(client, endpoint, 'update', {
          alias: dialAlias(pairing), action,
          ...(sendUserConfirmed ? { userConfirmed: true } : {}),
        })
        const base = {
          ok: true as const,
          device: pairing.alias,
          self: false,
          action,
          accepted: value.accepted,
          ...(value.note === undefined ? {} : { note: value.note }),
          updateState: value.state.state,
          ...(value.state.latestVersion === undefined ? {} : { latestVersion: value.state.latestVersion }),
          prepared: value.state.prepared,
          ...(value.state.preparedVersion === undefined ? {} : { preparedVersion: value.state.preparedVersion }),
          ...(value.run === undefined ? {} : {
            runPhase: value.run.phase,
            runId: value.run.runId,
            runTarget: value.run.target,
            ...(value.run.result === null || value.run.result === undefined ? {} : { runResult: value.run.result }),
          }),
        }
        if (action !== 'apply' || waitMs <= 0 || !value.accepted) return base
        const waited = await waitForReconnect(client, endpoint, { ...(before.instanceId === undefined ? {} : { instanceId: before.instanceId }), version: before.harnessVersion }, waitMs, deps)
        return { ...base, reconnected: waited.reconnected, ...(waited.version === undefined ? {} : { version: waited.version }), waitedMs: waited.waitedMs }
      } catch (error) {
        return failureOf(error, endpoint)
      }
    },
  })

  registerTool(ctx, {
    name: 'peer_restart',
    description: [
      'Gracefully restart a paired device\'s harness through its existing after-turn drain path:',
      'live turns finish first (up to maxWaitSec), then the service restarts and reconnects. `device` is a',
      'pairing alias or "self" (this device uses its local restart marker). Requires full-control (debug)',
      'exposure; audited on the target. This is not a hard power cycle and never kills a running turn.',
      'A device too old to expose remote administration fails with peer/device-too-old.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Pairing alias/device name, or "self" (default) for this device.' },
        maxWaitSec: { type: 'number', description: 'Bound on the whole-service idle drain (default 600).' },
        reason: { type: 'string', description: 'Short operator reason recorded in the target restart marker.' },
        waitSec: { type: 'number', description: 'Seconds to wait for the device to come back (default 0 = do not wait).' },
        userConfirmed: { type: 'boolean', description: 'Set only after the owner explicitly said yes to this exact action. Recorded in the audit entry; not sent to older hosts.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          device: { type: 'string' },
          self: { type: 'boolean' },
          scheduled: { type: 'boolean' },
          mode: { type: 'string' },
          note: { type: 'string' },
          deadlineAt: { type: 'number' },
          reconnected: { type: 'boolean' },
          version: { type: 'string' },
          waitedMs: { type: 'number' },
          error: ERROR_SCHEMA,
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const result = value as {
          ok: boolean; device?: string; scheduled?: boolean; note?: string
          reconnected?: boolean; version?: string; error?: ToolFailure['error']
        }
        if (!result.ok) return [{ type: 'text', text: renderFailure(result.error) }]
        const parts = [`${result.device ?? ''}: restart ${result.scheduled === true ? 'scheduled' : 'not scheduled'}`]
        if (result.note !== undefined) parts.push(result.note)
        if (result.reconnected === true) parts.push(`back online (version ${result.version ?? 'unknown'})`)
        else if (result.reconnected === false) parts.push('device did not reconnect before the wait expired')
        return [{ type: 'text', text: parts.join('\n') }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const request = narrow(args)
      const device = textField(request.device)
      const maxWaitSec = numberField(request.maxWaitSec)
      const reason = textField(request.reason)
      const waitMs = Math.min(numberField(request.waitSec) ?? 0, 3_600) * 1000
      const userConfirmed = request.userConfirmed === true
      if (isSelfDevice(device)) {
        try {
          const outcome = scheduleLocalRestart(deps, { ...(maxWaitSec === undefined ? {} : { maxWaitSec }), ...(reason === undefined ? {} : { reason }), caller: 'peer_restart (self)' })
          return { ok: true as const, device: 'self', self: true, scheduled: true, mode: 'after-turn', note: 'restart scheduled; live turns drain first', deadlineAt: outcome.deadlineAt }
        } catch (error) {
          return failureOf(error)
        }
      }
      let endpoint = ''
      try {
        const { pairing } = resolveCallerTarget(config.pairingsPath, device!)
        endpoint = pairing.endpoint
        if (isStickPairing(pairing)) {
          return {
            ok: false,
            error: {
              code: 'peer/unsupported',
              message: 'restarting a USB stick harness remotely is not supported: the stick program does not watch the restart marker. Finish the stick and start it again (or close and reopen the stick program).',
              endpoint,
              hint: 'Finish the stick and start it again.',
            },
          }
        }
        const client = makeClient(config, pairing, deps)
        const before = await requireAdmin(client, endpoint)
        const sendUserConfirmed = userConfirmed && before.capabilities.includes('user-confirmed')
        const value = await callAdmin<PeerAdminRestartValue>(client, endpoint, 'restart', {
          alias: dialAlias(pairing),
          ...(maxWaitSec === undefined ? {} : { maxWaitSec }),
          ...(reason === undefined ? {} : { reason }),
          ...(sendUserConfirmed ? { userConfirmed: true } : {}),
        })
        const base = {
          ok: true as const,
          device: pairing.alias,
          self: false,
          scheduled: value.scheduled,
          mode: value.mode,
          note: value.note,
          ...(value.deadlineAt === undefined ? {} : { deadlineAt: value.deadlineAt }),
        }
        if (waitMs <= 0 || !value.scheduled) return base
        const waited = await waitForReconnect(client, endpoint, { ...(before.instanceId === undefined ? {} : { instanceId: before.instanceId }), version: before.harnessVersion }, waitMs, deps)
        return { ...base, reconnected: waited.reconnected, ...(waited.version === undefined ? {} : { version: waited.version }), waitedMs: waited.waitedMs }
      } catch (error) {
        return failureOf(error, endpoint)
      }
    },
  })
}

/** Schedule the local restart marker (`$DSH_HOME/state/restart-after-turn.json`). */
function scheduleLocalRestart(deps: PeerAdminToolDeps, options: { readonly maxWaitSec?: number; readonly reason?: string; readonly caller: string }): { readonly deadlineAt: number; readonly unit: string; readonly profile: string } {
  const home = deps.home ?? defaultHome()
  return writeRestartMarker(home, { maxWaitSec: options.maxWaitSec ?? 600, ...(options.reason === undefined ? {} : { reason: options.reason }), caller: options.caller }, deps.now ?? Date.now)
}

function defaultHome(): string {
  const env = process.env
  if (env.DSH_HOME !== undefined && env.DSH_HOME !== '') return env.DSH_HOME
  return join(homedir(), '.dsh')
}

/** Run one update action on this device through the local updater. */
async function selfUpdate(ctx: Context, deps: PeerAdminToolDeps, action: PeerAdminUpdateAction, waitMs: number): Promise<Record<string, unknown> | ToolFailure> {
  const service = deps.update !== undefined ? deps.update() : localUpdateService(ctx)
  if (service === undefined) {
    const failure = failureOf(new PeerBridgeError('peer/unavailable', 'this device has no update service mounted (headless host); run `dsh update` in a terminal', '', { reason: 'update-service-unavailable' }))
    return failure
  }
  try {
    let runRaw: unknown
    if (action === 'check') {
      await service.checkNow()
      runRaw = service.run()
    } else if (action === 'prepare') {
      runRaw = await service.start()
    } else {
      runRaw = service.apply()
    }
    const run = typeof runRaw === 'object' && runRaw !== null ? runRaw as Record<string, unknown> : undefined
    const facts = readLocalDeviceInfo({
      ...(deps.home === undefined ? {} : { home: deps.home }),
      update: service,
      sleepMode: deps.sleepMode !== undefined ? deps.sleepMode() : localSleepMode(ctx),
      ...(deps.now === undefined ? {} : { now: deps.now }),
    })
    const base: Record<string, unknown> = {
      ok: true,
      device: 'self',
      self: true,
      action,
      accepted: action === 'check' ? true : run !== undefined,
      ...(action === 'check'
        ? { note: 'update check completed on this device' }
        : action === 'prepare'
          ? { note: 'update prepare scheduled on this device; poll peer_device_info for the downloaded version' }
          : { note: 'update apply scheduled on this device; the service will restart' }),
      updateState: facts.update.state,
      ...(facts.update.latestVersion === undefined ? {} : { latestVersion: facts.update.latestVersion }),
      prepared: facts.update.prepared,
      ...(facts.update.preparedVersion === undefined ? {} : { preparedVersion: facts.update.preparedVersion }),
      ...((typeof run?.phase === 'string' ? run.phase : facts.update.phase) === undefined ? {} : { runPhase: typeof run?.phase === 'string' ? run.phase : facts.update.phase }),
      ...(typeof run?.runId === 'string' ? { runId: run.runId } : {}),
      ...(typeof run?.target === 'string' ? { runTarget: run.target } : {}),
      ...(typeof run?.result === 'string' ? { runResult: run.result } : {}),
    }
    // Self-update apply restarts this hosting process, so a long in-process
    // reconnect wait would race the teardown; the note tells the caller to poll.
    void waitMs
    return base
  } catch (error) {
    const code = typeof (error as { reason?: unknown })?.reason === 'string' ? 'gateway/bad-request' : 'gateway/internal'
    const failure = failureOf(new PeerBridgeError(code, errorText(error), ''))
    return failure
  }
}

/** Re-export for tests that want the state shape. */
export type { PeerAdminUpdateRun, PeerAdminUpdateState }
