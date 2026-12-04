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
  decodeInvite,
  enqueueConnectionCommand,
} from '@deepseek-ai/dsh-api-peer'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'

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

The code is only an introduction. The receiving device shows the joining
device's name and fingerprint and must accept before anything is written.
`

/** Connections state directory for this home. */
export function connectionsDir(): string {
  return dshHomePath('connections')
}

function store(): PairStore {
  return new PairStore({ connectionsDir: connectionsDir() })
}

function endpointFromToken(token: string): string {
  const payload = decodeInvite(token)
  const endpoints = Array.isArray(payload.endpoints) ? payload.endpoints : []
  const first = endpoints.find((item): item is ConnectionEndpoint => item !== null && typeof item === 'object'
    && typeof (item as ConnectionEndpoint).url === 'string')
  if (first === undefined) throw new Error('pairing code carries no endpoint')
  return first.url
}

/**
 * Run one `dsh connections` command.
 * @param argv - arguments after the command name.
 * @returns process exit status.
 */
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
        const endpoints = await local.currentEndpoints()
        out.write(`Device: ${identity.name} (${identity.deviceId})\n`)
        out.write(`Pairings file: ${DEFAULT_PAIRINGS_PATH}\n`)
        out.write(`Endpoints: ${endpoints.length === 0 ? 'none advertised' : endpoints.map(endpoint => endpoint.url).join(', ')}\n`)
        out.write(`Paired devices: ${String(pairs.length)}\n`)
        for (const pair of pairs) {
          const seen = pair.lastSeen === undefined ? 'never' : new Date(pair.lastSeen).toISOString()
          out.write(`  ${pair.name} [${pair.alias}] ${pair.deviceId}  fp=${pair.fingerprint || 'unknown'}  last seen ${seen}\n`)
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
        for (const pair of pairs) out.write(`${pair.deviceId}\t${pair.alias}\t${pair.name}\t${pair.endpoints.map(endpoint => endpoint.url).join(',')}\n`)
        return 0
      }
      case 'invite': {
        const invite = await local.createInvite()
        out.write(`${invite.token}\n`)
        out.write(`Expires ${new Date(invite.expiresAt).toISOString()} — single use.\n`)
        return 0
      }
      case 'join': {
        const token = rest[0]
        if (token === undefined) throw new Error('join needs a pairing code')
        const endpoint = endpointFromToken(token)
        const join = await local.join(token)
        out.write(`Asked ${join.hostName} (${join.hostFingerprint}) to pair. Waiting for confirmation…\n`)
        const deadline = Date.now() + Math.max(5_000, join.expiresAt - Date.now())
        while (Date.now() < deadline) {
          const poll = await local.pollJoin(endpoint, join.requestId, join.pollToken)
          if (poll.status === 'accepted') {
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
        await enqueueConnectionCommand(connectionsDir(), { op: command, requestId })
        out.write(`${command === 'accept' ? 'Accepted' : 'Denied'} ${requestId} (the running Host applies it).\n`)
        return 0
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
