/**
 * `dsh connections` — symmetric device pairing from the terminal.
 *
 * Reads and writes the same `$DSH_HOME/connections` state the running Host
 * uses: `status`/`list`/`pending` are read-only, `invite` and `join` speak the
 * pairing protocol directly, and `accept`/`deny`/`rekey` are queued for a
 * running Host to drain so a pending HTTP join can be answered. A code alone
 * never grants access: the receiving device must confirm.
 *
 * @module @deepseek-ai/dsh/connections
 */

import type { ConnectionEndpoint } from '@deepseek-ai/dsh-api-peer'
import {
  DEFAULT_PAIRINGS_PATH,
  PairStore,
  SyncStateStore,
  decodeInvite,
  enqueueConnectionCommand,
  type PairView,
} from '@deepseek-ai/dsh-api-peer'
import {
  CONNECTIONS_CATALOG,
  SYNC_CATEGORY_LABELS,
  SYNC_FLOW_LABELS,
  transportFamilyOf,
  transportLabel,
  type ConnectionsSyncCategory,
  type ConnectionsSyncFlow,
  type ConnectionsSyncMode,
  type ConnectionsSyncStatus,
} from '@deepseek-ai/dsh-connections-contract'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { probeTailscale } from '@deepseek-ai/dsh-tailscale-probe'
import { detectLanAddresses } from '@deepseek-ai/dsh-host-connections'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { join } from 'node:path'

const HELP = `dsh connections — pair this device with another

Usage:
  dsh connections status                 this device, endpoints, paired devices
  dsh connections invite                 create a single-use pairing code (10 min)
  dsh connections join <code>            join a device from its pairing code
  dsh connections pending                join requests awaiting your confirmation
  dsh connections accept <requestId>     confirm one pending request
  dsh connections deny <requestId>       refuse one pending request
  dsh connections list                   paired devices
  dsh connections remove <deviceId>      revoke one device locally
  dsh connections rename <deviceId> <name>
  dsh connections rekey <deviceId>       rotate the shared key
  dsh connections access <device> full|answer-only
                                          control scope this device exposes to that device's agents
  dsh connections debug <device> on|off  transparency debug access (digest, snapshot, diagnostics, child streams)
  dsh connections sync status            flow matrix, progress, conflicts, pending
  dsh connections sync progress [deviceId]  live run phase for a pair (running Host)
  dsh connections sync now [deviceId]    pull then push (running Host)
  dsh connections sync set <deviceId> <category> <off|send|receive|both>
  dsh connections sync keys <on|off> <deviceId>
  dsh connections sync grants <on|off> <deviceId>
  dsh connections sync pin <category> <itemId>
  dsh connections sync conflicts         open conflicts
  dsh connections sync resolve <id> mine|theirs|both
  dsh connections sync pending           deletions awaiting Apply/Keep
  dsh connections sync apply <id>        apply one pending deletion
  dsh connections sync keep <id>         keep one pending deletion (pins it)
  dsh connections sync log               last 50 sync log rows

Categories: providers, provider-keys, search, groups, catalog, default-model,
skills, plugins, mcp, roles, councils, presets, tool-groups, permissions,
settings. The same list is accepted by the Web and TUI matrices.

The code is only an introduction. The receiving device shows the joining
device's name and fingerprint and must accept before anything is written.
`

/** Connections state directory for this home. */
export function connectionsDir(): string {
  return dshHomePath('connections')
}

function store(): PairStore {
  // Accept/deny from a CLI-only inviter must advertise the same live
  // tailnet/LAN/loopback list the Host would; otherwise the joiner is handed
  // a loopback-only endpoint it cannot reach.
  return new PairStore({
    connectionsDir: connectionsDir(),
    endpoints: async () => await liveEndpoints(),
  })
}

/** The running Host is not reachable (no state record or refused socket). */
class HostDownError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HostDownError'
  }
}

/** One resolved Host attach target, from `state/web-url.json`. */
interface HostAttach {
  readonly baseUrl: string
  readonly token?: string
}

/** Resolve the running Host's authenticated loopback URL, when it exists. */
function resolveHost(): HostAttach | undefined {
  try {
    const state = JSON.parse(readFileSync(join(connectionsDir(), '..', 'state', 'web-url.json'), 'utf8')) as { url?: unknown }
    if (typeof state.url !== 'string' || state.url === '') return undefined
    const url = new URL(state.url)
    const token = url.searchParams.get('token') ?? undefined
    url.searchParams.delete('token')
    url.hash = ''
    if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`
    return { baseUrl: `${url.origin}${url.pathname}`, ...token === undefined ? {} : { token } }
  } catch {
    return undefined
  }
}

const HOST_COOKIES = new Map<string, string>()

/** Exchange the launch token for the Host's browser-session cookie. */
async function exchangeHostCookie(attach: HostAttach): Promise<string | undefined> {
  const cached = HOST_COOKIES.get(attach.baseUrl)
  if (cached !== undefined) return cached
  if (attach.token === undefined || attach.token === '') return undefined
  const url = new URL(attach.baseUrl)
  url.searchParams.set('token', attach.token)
  const response = await fetch(url, {
    method: 'GET',
    redirect: 'manual',
    cache: 'no-store',
    headers: { accept: 'text/html' },
    signal: AbortSignal.timeout(5_000),
  })
  const cookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
  const pairs = cookies.map(value => value.split(';', 1)[0]?.trim()).filter((pair): pair is string => pair !== undefined && pair.includes('='))
  if (pairs.length === 0) return undefined
  const cookie = pairs.join('; ')
  HOST_COOKIES.set(attach.baseUrl, cookie)
  return cookie
}

/**
 * Call one owner-scoped Host Remote method directly. This is the same unary
 * `client-request` envelope the Web/TUI send, so `connections accept|deny`
 * resolve the shared pending store the moment it is written instead of waiting
 * for the Host to drain `commands.json`.
 * @param method - namespace method, e.g. `connections.pairs/accept`.
 * @param args - the generated method's single `request` argument object.
 * @returns the Host's result value.
 */
async function hostRpc<T>(method: string, args: Record<string, unknown> = {}): Promise<T> {
  const attach = resolveHost()
  if (attach === undefined) throw new HostDownError('the Host is not running (no state/web-url.json)')
  const target = new URL(`api/${method}`, attach.baseUrl)
  const rpcId = randomUUID()
  const body = JSON.stringify({
    type: 'client-request',
    rpcId,
    method,
    payload: { args: Object.keys(args).length === 0 ? {} : { request: args } },
  })
  const send = async (cookie: string | undefined): Promise<Response> => await fetch(target, {
    method: 'POST',
    cache: 'no-store',
    headers: { 'content-type': 'application/json', ...cookie === undefined ? {} : { cookie } },
    body,
    signal: AbortSignal.timeout(20_000),
  })
  let response: Response
  try {
    response = await send(HOST_COOKIES.get(attach.baseUrl))
  } catch (error) {
    throw new HostDownError(`the Host is not reachable at ${attach.baseUrl}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (response.status === 401 || response.status === 403) {
    // A Host with loopback trust disabled needs the signed session cookie.
    const cookie = await exchangeHostCookie(attach).catch(() => undefined)
    if (cookie !== undefined) {
      try {
        response = await send(cookie)
      } catch (error) {
        throw new HostDownError(`the Host is not reachable at ${attach.baseUrl}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  if (!response.ok) {
    throw new Error(`Host refused ${method} (HTTP ${String(response.status)})`)
  }
  const bodyJson = await response.json() as {
    rpcId?: unknown
    result?: { ok: true; value: T } | { ok: false; error?: { message?: string } }
  }
  if (bodyJson.rpcId !== rpcId) throw new Error(`Host returned a mismatched reply for ${method}`)
  const result = bodyJson.result
  if (result === undefined) throw new Error(`Host returned no result for ${method}`)
  if (!result.ok) throw new Error(result.error?.message ?? `Host refused ${method}`)
  return result.value
}

/** The Web port this home last published, or the release default. */
function webPort(): number {
  try {
    const state = JSON.parse(readFileSync(join(connectionsDir(), '..', 'state', 'web-url.json'), 'utf8')) as { port?: unknown }
    if (typeof state.port === 'number' && Number.isInteger(state.port)) return state.port
  } catch {
    // No running Web record; fall back to the shipped default.
  }
  return 3080
}

/**
 * The loopback bind the running Host actually uses. A Host started with
 * `--host 127.0.0.2` (or the two-host proof's B) advertises that literal, not
 * `127.0.0.1`; reading the state record keeps the CLI list truthful.
 * @returns the state host, or `127.0.0.1` when absent/wildcard.
 */
function listenerHost(): string {
  try {
    const state = JSON.parse(readFileSync(join(connectionsDir(), '..', 'state', 'web-url.json'), 'utf8')) as { host?: unknown }
    if (typeof state.host === 'string' && state.host !== '' && state.host !== '0.0.0.0' && state.host !== '::') {
      return state.host
    }
  } catch {
    // No running Web record; the conventional loopback is the fallback.
  }
  return '127.0.0.1'
}

/** The transport a pair currently uses, as a single CLI column. */
function pairTransport(pair: PairView): string {
  const active = pair.activeTransport
  if (active !== undefined) return `${transportLabel(transportFamilyOf(active))} ${active.url}`
  const reachable = pair.endpoints.find(endpoint => pair.reachability?.[endpoint.url] === true)
  const chosen = reachable ?? pair.endpoints[0]
  return chosen === undefined
    ? CONNECTIONS_CATALOG.transportNone
    : `${transportLabel(transportFamilyOf(chosen))} ${chosen.url}`
}

function hostOf(ip: string): string {
  return ip.includes(':') ? `[${ip}]` : ip
}

/**
 * Build this device's full advertised endpoint list the way the Host's
 * Connections status does: served MagicDNS HTTPS, tailnet IPs, LAN, loopback.
 * @param token - optional invite token used only by callers that need its hosts.
 * @returns ranked endpoints (tailnet, then LAN, then loopback).
 */
export async function liveEndpoints(token?: string): Promise<ConnectionEndpoint[]> {
  const port = webPort()
  const rows: ConnectionEndpoint[] = []
  if (token !== undefined) {
    // An explicit invite (tests / same-host) may name its own addresses.
    const payload = decodeInvite(token)
    const carried = Array.isArray(payload.endpoints) ? payload.endpoints : []
    for (const item of carried) {
      if (item !== null && typeof item === 'object' && typeof (item as ConnectionEndpoint).url === 'string') {
        rows.push({ url: (item as ConnectionEndpoint).url, kind: (item as ConnectionEndpoint).kind })
      }
    }
    if (rows.length > 0) return rows
  }
  const probe = await probeTailscale({ webPort: port })
  if (probe.served) {
    const servePort = probe.httpsPort ?? port
    if (probe.dnsName !== undefined) {
      rows.push({ url: `https://${probe.dnsName}${servePort === 443 ? '' : `:${String(servePort)}`}`, kind: 'tailnet' })
    }
    for (const ip of probe.ips) {
      if (isIP(ip) === 0) continue
      rows.push({ url: `https://${hostOf(ip)}:${String(servePort)}`, kind: 'tailnet' })
    }
  }
  const lan = detectLanAddresses()
  for (const ip of [...lan.ipv4, ...lan.ipv6]) {
    rows.push({ url: `http://${hostOf(ip)}:${String(port)}`, kind: 'lan' })
  }
  rows.push({ url: `http://${hostOf(listenerHost())}:${String(port)}`, kind: 'loopback' })
  return rows
}

/**
 * Run one `dsh connections` command.
 * @param argv - arguments after the command name.
 * @returns process exit status.
 */
/** Effective flow for the CLI fallback when no Host is running to compute it. */
function localFlow(
  local: ConnectionsSyncMode,
  peer: ConnectionsSyncMode,
  category: ConnectionsSyncCategory,
  withKeys: boolean,
  withGrants: boolean,
): ConnectionsSyncFlow {
  const outbound = (local === 'send' || local === 'both') && (peer === 'receive' || peer === 'both')
  const inbound = (local === 'receive' || local === 'both') && (peer === 'send' || peer === 'both')
  const wants = local !== 'off' || peer !== 'off'
  if (wants) {
    if (category === 'provider-keys' && !withKeys) return 'blocked:keys-off'
    if (category === 'permissions' && !withGrants && (local === 'both' || peer === 'both' || local === 'receive' || peer === 'send')) {
      return 'blocked:grants-off'
    }
  }
  if (outbound && inbound) return 'both'
  if (outbound) return 'send'
  if (inbound) return 'receive'
  if (wants && (peer === 'off' || local === 'off')) return 'blocked:peer-off'
  return 'off'
}

/** One CLI progress line for a live run, or an empty string when idle. */
function progressLine(run: NonNullable<ConnectionsSyncStatus['pairs'][number]['runState']>): string {
  const item = run.item === undefined ? '' : ` ${run.item}`
  const error = run.lastError === undefined ? '' : `  error=${run.lastError}`
  return `  progress: ${run.phase}${run.category === undefined ? '' : ` ${run.category}`}${item} (${String(run.index)}/${String(run.total)})`
    + ` applied=${String(run.applied)} pushed=${String(run.pushed)} conflicts=${String(run.conflicted)} blocked=${String(run.blocked)}`
    + `${run.cancelling === true ? ' cancelling' : ''}${error}`
}

export async function runConnections(argv: readonly string[]): Promise<number> {
  const [command = 'status', ...rest] = argv
  const out = process.stdout
  const err = process.stderr
  try {
    const local = store()
    switch (command) {
      case 'help':
      case '--help':
      case '-h':
        out.write(HELP)
        return 0
      case 'status': {
        const identity = local.identity()
        const pairs = local.listPairs()
        const pending = local.listPending()
        const endpoints = await liveEndpoints()
        out.write(`Device: ${identity.name} (${identity.deviceId})\n`)
        out.write(`Pairings file: ${DEFAULT_PAIRINGS_PATH}\n`)
        out.write(`Endpoints: ${endpoints.length === 0 ? 'none advertised' : endpoints.map(endpoint => endpoint.url).join(', ')}\n`)
        out.write(`Paired devices: ${String(pairs.length)}\n`)
        for (const pair of pairs) {
          const seen = pair.lastSeen === undefined ? 'never' : new Date(pair.lastSeen).toISOString()
          const probes = Object.values(pair.reachability ?? {})
          const online = probes.length > 0
            ? probes.some(Boolean)
            : pair.lastSeen !== undefined && Date.now() - pair.lastSeen < 10 * 60_000
          out.write(`  ${pair.name} [${pair.alias}] ${pair.deviceId}  ${online ? CONNECTIONS_CATALOG.online : CONNECTIONS_CATALOG.offline}  transport=${pairTransport(pair)}  fp=${pair.fingerprint || 'unknown'}  last seen ${seen}\n`)
        }
        if (pending.length > 0) {
          out.write(`Pending requests: ${String(pending.length)}\n`)
          for (const request of pending) {
            out.write(`  ${request.requestId}  ${request.deviceName}  fp=${request.fingerprint}\n`)
          }
        }
        return 0
      }
      case 'list': {
        const pairs = local.listPairs()
        if (pairs.length === 0) out.write('No paired devices.\n')
        for (const pair of pairs) out.write(`${pair.deviceId}\t${pair.alias}\t${pair.name}\t${pair.endpoints.map(endpoint => endpoint.url).join(',')}\t${pairTransport(pair)}\n`)
        return 0
      }
      case 'invite': {
        const invite = await local.createInvite(await liveEndpoints())
        out.write(`${invite.token}\n`)
        out.write(`Expires ${new Date(invite.expiresAt).toISOString()} — single use.\n`)
        return 0
      }
      case 'join': {
        const token = rest[0]
        if (token === undefined) throw new Error('join needs a pairing code')
        const join = await local.join(token)
        out.write(`${CONNECTIONS_CATALOG.joined.replace('{host}', join.hostName).replace('{fingerprint}', join.hostFingerprint)}\n`)
        const deadline = Date.now() + Math.max(5_000, join.expiresAt - Date.now())
        while (Date.now() < deadline) {
          const poll = await local.pollJoin(join.endpoint, join.requestId, join.pollToken)
          if (poll.status === 'accepted') {
            // The poll replaced our endpoint view with the inviter's current
            // list; push ours back so the inviter replaces its join-time copy.
            if (poll.view !== undefined) await local.announceEndpoints(poll.view.deviceId).catch(() => false)
            out.write(`Paired with ${poll.view?.name ?? 'device'} (${poll.view?.deviceId ?? ''}).\n`)
            return 0
          }
          if (poll.status === 'denied' || poll.status === 'expired') {
            err.write(`Pairing ${poll.status}.\n`)
            return 1
          }
          await new Promise(resolve => setTimeout(resolve, 1_000))
        }
        err.write('Pairing request timed out.\n')
        return 1
      }
      case 'pending': {
        const pending = local.listPending()
        if (pending.length === 0) out.write('No pending pairing requests.\n')
        for (const request of pending) {
          out.write(`${request.requestId}\t${request.deviceName}\tfp=${request.fingerprint}\t${request.endpoints.map(endpoint => endpoint.url).join(',')}\n`)
        }
        return 0
      }
      case 'accept':
      case 'deny': {
        const requestId = rest[0]
        if (requestId === undefined) throw new Error(`${command} needs a request id`)
        try {
          // A running Host owns the live listener and the paired-device
          // notification path, so answer through its Remote surface directly.
          await hostRpc(`connections.pairs/${command}`, { requestId })
          out.write(`${command === 'accept' ? 'Accepted' : 'Denied'} ${requestId}.\n`)
          return 0
        } catch (error) {
          if (!(error instanceof HostDownError)) throw error
          // No Host is draining commands.json. The pending store is shared and
          // persisted, so answer it directly instead of silently queueing a
          // command that may never run. If even the store cannot answer it,
          // name the Host-down condition explicitly.
          try {
            if (command === 'deny') {
              await local.answerJoin(requestId, false)
              out.write(`Denied ${requestId} (Host not running; applied to the shared store).\n`)
              return 0
            }
            const accepted = await local.answerJoin(requestId, true)
            if (accepted === undefined) throw new Error('pair request is not pending')
            await local.announceEndpoints(accepted.deviceId).catch(() => false)
            out.write(`Accepted ${requestId} (Host not running; applied to the shared store).\n`)
            return 0
          } catch (localError) {
            throw new Error(
              `Host is not running and request ${requestId} could not be answered locally (${localError instanceof Error ? localError.message : String(localError)})`,
            )
          }
        }
      }
      case 'access': {
        const [device, access] = rest
        if (device === undefined || (access !== 'full' && access !== 'answer-only')) {
          throw new Error('access needs <device> full|answer-only')
        }
        const match = local.listPairs().find(pair =>
          pair.deviceId === device || pair.alias === device || pair.name === device)
        if (match === undefined) throw new Error(`no paired device matches ${JSON.stringify(device)}`)
        await local.setPairExposure(match.deviceId, access === 'full' ? 'debug' : 'answer-only')
        out.write(`Agent access for ${match.name} [${match.alias}] set to ${access}.\n`)
        return 0
      }
      case 'debug': {
        const [device, toggle] = rest
        if (device === undefined || (toggle !== 'on' && toggle !== 'off')) {
          throw new Error('debug needs <device> on|off')
        }
        const match = local.listPairs().find(pair =>
          pair.deviceId === device || pair.alias === device || pair.name === device)
        if (match === undefined) throw new Error(`no paired device matches ${JSON.stringify(device)}`)
        const enabled = toggle === 'on'
        await local.setPairDebug(match.deviceId, enabled)
        out.write(`Debug access for ${match.name} [${match.alias}] ${enabled ? 'enabled' : 'disabled'}.\n`)
        return 0
      }
      case 'sync': {
        const [action = 'status', ...syncRest] = rest
        const state = new SyncStateStore(connectionsDir(), () => local.identity().deviceId)
        const deviceOfId = (id: string): string => id.slice(0, Math.max(0, id.indexOf(':')))
        const enqueue = async (op: string, extra: Record<string, unknown>): Promise<void> => {
          await enqueueConnectionCommand(connectionsDir(), { op, ...extra })
        }
        switch (action) {
          case 'status': {
            // Prefer the running Host: it owns the peer's last-seen modes, the
            // precomputed effective flow, and the live run state. The persisted
            // document is the offline fallback (modes + last-seen peer modes).
            let live: ConnectionsSyncStatus | undefined
            try {
              live = await hostRpc<ConnectionsSyncStatus>('connections/sync.status')
            } catch (error) {
              if (!(error instanceof HostDownError)) throw error
            }
            if (live !== undefined) {
              const pairs = live.pairs
              if (pairs.length === 0) out.write('No sync pairs configured.\n')
              for (const pair of pairs) {
                out.write(`${pair.deviceId}\tkeys=${pair.withKeys ? 'on' : 'off'}\tgrants=${pair.withGrants ? 'on' : 'off'}\tconflicts=${String(pair.conflicts)}\tpending=${String(pair.pending)}\tlast=${pair.lastSyncAt === undefined ? 'never' : new Date(pair.lastSyncAt).toISOString()}\n`)
                if (pair.runState !== undefined) out.write(`${progressLine(pair.runState)}\n`)
                const rows = (Object.keys(pair.modes) as ConnectionsSyncCategory[]).map(category =>
                  `${SYNC_CATEGORY_LABELS[category] ?? category}: ${pair.modes[category]} (${SYNC_FLOW_LABELS[pair.effective[category]] ?? pair.effective[category]})`)
                out.write(`  ${rows.join('  ')}\n`)
              }
              if (live.pins.length > 0) out.write(`Pins: ${live.pins.map(pin => pin.key).join(', ')}\n`)
              return 0
            }
            const document = state.load()
            if (Object.keys(document.pairs).length === 0) out.write('No sync pairs configured.\n')
            for (const [deviceId, pair] of Object.entries(document.pairs)) {
              out.write(`${deviceId}\tkeys=${pair.withKeys ? 'on' : 'off'}\tgrants=${pair.withGrants === true ? 'on' : 'off'}\tconflicts=${String(pair.conflicts.length)}\tpending=${String(pair.pending.length)}\tlast=${pair.lastSyncAt === undefined ? 'never' : new Date(pair.lastSyncAt).toISOString()}\n`)
              const peerModes = pair.peerModes ?? {} as Record<string, ConnectionsSyncMode>
              const rows = (Object.keys(pair.modes) as ConnectionsSyncCategory[]).map((category) => {
                const peer = (peerModes[category] ?? 'off') as ConnectionsSyncMode
                const flow = localFlow(pair.modes[category], peer, category, pair.withKeys, pair.withGrants === true)
                return `${SYNC_CATEGORY_LABELS[category] ?? category}: ${pair.modes[category]}→${peer} (${SYNC_FLOW_LABELS[flow]})`
              })
              out.write(`  ${rows.join('  ')}\n`)
            }
            if (document.pins && Object.keys(document.pins).length > 0) out.write(`Pins: ${Object.keys(document.pins).join(', ')}\n`)
            return 0
          }
          case 'progress': {
            let live: ConnectionsSyncStatus
            try {
              live = await hostRpc<ConnectionsSyncStatus>('connections/sync.status')
            } catch (error) {
              if (error instanceof HostDownError) {
                err.write('No running Host; live progress is unavailable. Use `dsh connections sync status` for the offline matrix.\n')
                return 1
              }
              throw error
            }
            const filter = syncRest[0]
            const pairs = filter === undefined ? live.pairs : live.pairs.filter(pair => pair.deviceId === filter)
            const active = pairs.filter((pair): pair is typeof pair & { runState: NonNullable<typeof pair.runState> } =>
              pair.runState !== undefined && !['idle', 'done', 'error', 'cancelled'].includes(pair.runState.phase))
            if (active.length === 0) out.write('No sync run in progress.\n')
            for (const pair of active) out.write(`${pair.deviceId}\n${progressLine(pair.runState)}\n`)
            return 0
          }
          case 'now': {
            await enqueue('sync-now', syncRest[0] === undefined ? {} : { deviceId: syncRest[0] })
            out.write('Sync queued for the running Host.\n')
            return 0
          }
          case 'set': {
            const [deviceId, category, mode] = syncRest
            if (deviceId === undefined || category === undefined || mode === undefined) throw new Error('sync set needs <deviceId> <category> <mode>')
            await enqueue('sync-set', { deviceId, category, mode })
            out.write(`Queued ${category}=${mode} for ${deviceId}.\n`)
            return 0
          }
          case 'keys': {
            const [toggle, deviceId] = syncRest
            if ((toggle !== 'on' && toggle !== 'off') || deviceId === undefined) throw new Error('sync keys needs <on|off> <deviceId>')
            await enqueue('sync-keys', { deviceId, enabled: toggle === 'on' })
            out.write(`Queued keys ${toggle} for ${deviceId}.\n`)
            return 0
          }
          case 'grants': {
            const [toggle, deviceId] = syncRest
            if ((toggle !== 'on' && toggle !== 'off') || deviceId === undefined) throw new Error('sync grants needs <on|off> <deviceId>')
            await enqueue('sync-grants', { deviceId, enabled: toggle === 'on' })
            out.write(`Queued standing grants ${toggle} for ${deviceId}.\n`)
            return 0
          }
          case 'pin': {
            const [category, itemId] = syncRest
            if (category === undefined || itemId === undefined) throw new Error('sync pin needs <category> <itemId>')
            await enqueue('sync-pin', { category, itemId })
            out.write(`Queued pin ${category}:${itemId}.\n`)
            return 0
          }
          case 'conflicts': {
            const document = state.load()
            const rows = Object.entries(document.pairs).flatMap(([deviceId, pair]) =>
              pair.conflicts.map(conflict => ({ deviceId, conflict })))
            if (rows.length === 0) out.write('No conflicts.\n')
            for (const { conflict } of rows) out.write(`${conflict.id}\t${conflict.category}:${conflict.itemId}\n`)
            return 0
          }
          case 'resolve': {
            const [id, choice] = syncRest
            if (id === undefined || (choice !== 'mine' && choice !== 'theirs' && choice !== 'both')) throw new Error('sync resolve needs <id> mine|theirs|both')
            await enqueue('sync-resolve', { deviceId: deviceOfId(id), id, choice })
            out.write(`Queued conflict resolution ${choice} for ${id}.\n`)
            return 0
          }
          case 'pending': {
            const document = state.load()
            const rows = Object.entries(document.pairs).flatMap(([deviceId, pair]) => pair.pending.map(pending => ({ deviceId, pending })))
            if (rows.length === 0) out.write('No pending deletions.\n')
            for (const { pending } of rows) out.write(`${pending.id}\t${pending.category}:${pending.itemId}\n`)
            return 0
          }
          case 'apply': {
            const id = syncRest[0]
            if (id === undefined) throw new Error('sync apply needs <id>')
            await enqueue('sync-apply', { deviceId: deviceOfId(id), id })
            out.write(`Queued deletion apply for ${id}.\n`)
            return 0
          }
          case 'keep': {
            const id = syncRest[0]
            if (id === undefined) throw new Error('sync keep needs <id>')
            await enqueue('sync-keep', { deviceId: deviceOfId(id), id })
            out.write(`Queued deletion keep for ${id}.\n`)
            return 0
          }
          case 'log': {
            const document = state.load()
            if (document.log.length === 0) out.write('No sync log rows.\n')
            for (const entry of document.log.slice(-50)) out.write(`${new Date(entry.at).toISOString()}\t${entry.level}\t${entry.message}\n`)
            return 0
          }
          default:
            err.write(`unknown sync command ${JSON.stringify(action)}\n${HELP}`)
            return 2
        }
      }
      case 'remove': {
        const deviceId = rest[0]
        if (deviceId === undefined) throw new Error('remove needs a device id')
        const removed = await local.removePair(deviceId)
        out.write(removed ? `Removed ${deviceId} locally.\n` : `No local pair for ${deviceId}.\n`)
        return removed ? 0 : 1
      }
      case 'rename': {
        const [deviceId, ...nameParts] = rest
        const name = nameParts.join(' ')
        if (deviceId === undefined || name === '') throw new Error('rename needs a device id and a name')
        const pair = await local.renamePair(deviceId, name)
        out.write(`Renamed ${deviceId} to ${pair.alias}.\n`)
        return 0
      }
      case 'rekey': {
        const deviceId = rest[0]
        if (deviceId === undefined) throw new Error('rekey needs a device id')
        await enqueueConnectionCommand(connectionsDir(), { op: 'rekey', deviceId })
        out.write(`Re-key queued for ${deviceId} (the running Host rotates and notifies the peer).\n`)
        return 0
      }
      default:
        err.write(`unknown connections command ${JSON.stringify(command)}\n${HELP}`)
        return 2
    }
  } catch (error) {
    err.write(`dsh connections: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}
