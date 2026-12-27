/**
 * Relay CLI: `serve`, `add-owner`, `list`, and `remove`.
 *
 * @module @deepseek-ai/dsh-api-relay/bin
 */

import { parseArgs } from 'node:util'
import { addOwner, createRelayServer, listDevices, removeDeviceFromState } from './server.ts'

function usage(): string {
  return [
    'Usage:',
    '  dsh-relay serve --state <path> [--host <addr>] [--port <port>] [--relay-host <host>] [--trust-proxy]',
    '  dsh-relay add-owner --state <path> --device-id <id> --name <name> --public-key <base64url>',
    '  dsh-relay list --state <path>',
    '  dsh-relay remove --state <path> --device-id <id>',
  ].join('\n')
}

function required(value: string | undefined, flag: string): string {
  if (value === undefined || value.length === 0) throw new Error(`missing required flag ${flag}`)
  return value
}

async function main(argv: readonly string[]): Promise<void> {
  const [command, ...rest] = argv
  if (command === undefined || command === '--help' || command === '-h') {
    process.stdout.write(`${usage()}\n`)
    return
  }
  switch (command) {
    case 'serve': {
      const { values } = parseArgs({
        args: [...rest],
        options: {
          state: { type: 'string' },
          host: { type: 'string' },
          port: { type: 'string' },
          'relay-host': { type: 'string' },
          'trust-proxy': { type: 'boolean' },
        },
        strict: true,
      })
      const statePath = required(values.state, '--state')
      const port = values.port === undefined ? 8787 : Number(values.port)
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port must be an integer between 0 and 65535')
      const server = createRelayServer({
        statePath,
        ...(values.host === undefined ? {} : { host: values.host }),
        port,
        ...(values['relay-host'] === undefined ? {} : { relayHost: values['relay-host'] }),
        trustProxy: values['trust-proxy'] === true,
        log: (entry) => { process.stdout.write(`${JSON.stringify(entry)}\n`) },
      })
      const address = await server.listen()
      process.stdout.write(`${JSON.stringify({ event: 'ready', ...address })}\n`)
      const shutdown = (): void => {
        void server.close().then(() => { process.exit(0) })
      }
      process.once('SIGINT', shutdown)
      process.once('SIGTERM', shutdown)
      return
    }
    case 'add-owner': {
      const { values } = parseArgs({
        args: [...rest],
        options: {
          state: { type: 'string' },
          'device-id': { type: 'string' },
          name: { type: 'string' },
          'public-key': { type: 'string' },
        },
        strict: true,
      })
      const record = addOwner(required(values.state, '--state'), {
        deviceId: required(values['device-id'], '--device-id'),
        name: required(values.name, '--name'),
        ed25519Public: required(values['public-key'], '--public-key'),
      })
      process.stdout.write(`${JSON.stringify(record)}\n`)
      return
    }
    case 'list': {
      const { values } = parseArgs({
        args: [...rest],
        options: { state: { type: 'string' } },
        strict: true,
      })
      process.stdout.write(`${JSON.stringify(listDevices(required(values.state, '--state')))}\n`)
      return
    }
    case 'remove': {
      const { values } = parseArgs({
        args: [...rest],
        options: { state: { type: 'string' }, 'device-id': { type: 'string' } },
        strict: true,
      })
      const removed = removeDeviceFromState(required(values.state, '--state'), required(values['device-id'], '--device-id'))
      process.stdout.write(`${JSON.stringify({ removed })}\n`)
      return
    }
    default:
      throw new Error(`unknown command ${command}\n${usage()}`)
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
