/**
 * `dsh remote` — read and write the Connections remote switch without opening
 * the Web UI.
 *
 * The switch is the profile entry config `connections.remote.enabled`; this
 * command edits the same profile patch document the settings service writes,
 * so a later `dsh update` keeps it. Turning it on also restarts the managed
 * Web service (the listener cannot rebind live); an unmanaged source checkout
 * is told to restart the Host itself.
 *
 * `status` reads the same facts the Host publishes (`connections/status`)
 * locally — install state, the profile document, the OS interfaces, and the
 * shared Tailscale probe — and prints the ranked addresses.
 * @module @deepseek-ai/dsh/remote
 */

import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { resolveProfileDir } from '@deepseek-ai/dsh-app-boot'
import { isMap, isSeq, parseDocument } from 'yaml'
import { detectLanAddresses } from '@deepseek-ai/dsh-host-connections'
import { probeTailscale } from '@deepseek-ai/dsh-tailscale-probe'
import { assertInvocationHome, installStatePath, readInstallState, resolveManagedPort, runService, type InstallState } from './service.ts'
import { resolveCliHome } from './version-identity.ts'

/** The command surface, as printed by `dsh remote help`. */
export const REMOTE_USAGE = `Usage: dsh remote <command>

Commands:
  status                show the remote switch and every advertised address
  on                    enable remote connection: pair devices and sync over LAN/Tailscale
  off                   disable device-to-device; this Host is loopback-only (Tailscale UI still works)
  help                  show this help

The setting lives in the profile document (connections.remote.enabled), so
\`dsh update\` keeps it. A managed Host restarts to apply it; an unmanaged
checkout must be restarted by hand.
`

/** Injected seams for tests. */
export interface RemoteDeps {
  home?: string
  profileDir?: string
  statePath?: string
  env?: NodeJS.ProcessEnv
  stdout?: { write: (chunk: string) => unknown }
  stderr?: { write: (chunk: string) => unknown }
  probe?: typeof probeTailscale
  lan?: typeof detectLanAddresses
  restart?: (args: readonly string[]) => Promise<number> | number
  state?: InstallState | undefined
}

/** The profile document path used by this invocation. */
function documentPath(deps: RemoteDeps): string {
  return join(deps.profileDir ?? resolveProfileDir('web', deps.home ?? resolveCliHome()), 'cordis.patch.yml')
}

/** Read `connections.remote.enabled`, defaulting off. */
export function readRemoteEnabled(deps: RemoteDeps = {}): boolean {
  try {
    const text = readFileSync(documentPath(deps), 'utf8')
    const document = parseDocument(text, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }] })
    const rows = isSeq(document.contents) ? document.contents.items : []
    for (let index = 0; index < rows.length; index += 1) {
      const id = document.getIn([index, 'id'])
      if (id === 'connections') return document.getIn([index, 'config', 'remote', 'enabled']) === true
      const insert = rows[index]
      if (!isMap(insert)) continue
      const children = insert.get('insert')
      if (!isSeq(children)) continue
      for (let child = 0; child < children.items.length; child += 1) {
        if (document.getIn([index, 'insert', child, 'id']) === 'connections') {
          return document.getIn([index, 'insert', child, 'config', 'remote', 'enabled']) === true
        }
      }
    }
    return false
  } catch {
    return false
  }
}

/**
 * Persist the switch in the profile document, preserving comments and every
 * other row. A top-level row for `connections` is added when the bundle owns
 * the declaration; the patch layer replaces the row's config.
 */
export async function writeRemoteEnabled(enabled: boolean, deps: RemoteDeps = {}): Promise<void> {
  const path = documentPath(deps)
  await withFileLock(path, async () => {
    let before = '[]\n'
    try { before = readFileSync(path, 'utf8') } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const document = parseDocument(before, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }] })
    if (!isSeq(document.contents)) document.contents = document.createNode([]) as never
    const rows = isSeq(document.contents) ? document.contents.items : []
    let found = -1
    for (let index = 0; index < rows.length; index += 1) {
      if (document.getIn([index, 'id']) === 'connections') { found = index; break }
    }
    if (found === -1) {
      document.add(document.createNode({ id: 'connections', config: { remote: { enabled } } }))
    } else {
      document.setIn([found, 'config', 'remote', 'enabled'], enabled)
    }
    const temp = `${path}.tmp-${String(process.pid)}`
    writeFileSync(temp, String(document), { mode: 0o600 })
    renameSync(temp, path)
  }, { waitMs: 30000 })
}

/** Run `dsh remote status`. */
async function statusCommand(deps: RemoteDeps): Promise<number> {
  const stdout = deps.stdout ?? process.stdout
  const state = deps.state ?? readInstallState(deps.statePath)
  const enabled = readRemoteEnabled(deps)
  const port = resolveManagedPort(state, deps.env ?? process.env)
  const loopback = `http://127.0.0.1:${String(port)}`
  const tailnet = await (deps.probe ?? probeTailscale)({ webPort: port, ...deps.env === undefined ? {} : { env: deps.env } })
  stdout.write(`dsh remote: ${enabled ? 'on' : 'off'}\n`)
  stdout.write(`  port:      ${String(port)}\n`)
  stdout.write(`  loopback:  ${loopback}\n`)
  if (enabled) {
    const lan = (deps.lan ?? detectLanAddresses)()
    for (const ip of lan.ipv4) stdout.write(`  lan:       http://${ip}:${String(port)}\n`)
    for (const ip of lan.ipv6) stdout.write(`  lan:       http://[${ip}]:${String(port)}\n`)
  }
  if (tailnet.served && tailnet.url !== undefined) {
    stdout.write(`  tailnet:   ${tailnet.url}\n`)
    if (tailnet.reachable === false) stdout.write('  health:    unreachable over the tailnet\n')
  } else {
    stdout.write('  tailnet:   not served (run `dsh tailscale serve`)\n')
  }
  if (enabled && !tailnet.served) stdout.write('  warning:   plain HTTP on LAN — Tailscale recommended\n')
  if (enabled === false && tailnet.served !== true) stdout.write('  hint:      run `dsh remote on` or `dsh tailscale serve`\n')
  return 0
}

/** Run `dsh remote on|off`. */
async function setCommand(enabled: boolean, deps: RemoteDeps): Promise<number> {
  const stdout = deps.stdout ?? process.stdout
  const stderr = deps.stderr ?? process.stderr
  const state = deps.state ?? readInstallState(deps.statePath)
  if (state !== undefined && deps.statePath === undefined && deps.state === undefined
    && !assertInvocationHome(state, 'remote', stderr)) return 1
  try {
    await writeRemoteEnabled(enabled, deps)
  } catch (error) {
    stderr.write(`dsh remote: could not update the profile document: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
  stdout.write(`dsh remote: ${enabled ? 'on' : 'off'} (saved in the profile document; \`dsh update\` keeps it)\n`)
  if (state === undefined) {
    stdout.write('dsh remote: no managed service; restart the Host to apply the listener change\n')
    return 0
  }
  const restart = deps.restart ?? ((args: readonly string[]) => runService([...args], { stdout, stderr }))
  const code = await restart(['restart'])
  if (code !== 0) {
    stderr.write('dsh remote: the setting is saved but the service did not restart; run `dsh service restart`\n')
    return 1
  }
  stdout.write(`dsh remote: restarted; ${enabled ? 'LAN listeners follow the default route' : 'only loopback listens'}\n`)
  return 0
}

/**
 * Run one `dsh remote` invocation.
 * @param args - raw arguments after `dsh remote`.
 * @param deps - injected seams; every field defaults to production behavior.
 * @returns the process exit code.
 */
export async function runRemote(args: readonly string[], deps: RemoteDeps = {}): Promise<number> {
  const command = args[0]
  const stdout = deps.stdout ?? process.stdout
  const stderr = deps.stderr ?? process.stderr
  if (command === undefined || command === 'help' || command === '-h' || command === '--help') {
    stdout.write(REMOTE_USAGE)
    return 0
  }
  switch (command) {
    case 'status': return await statusCommand(deps)
    case 'on': return await setCommand(true, deps)
    case 'off': return await setCommand(false, deps)
    default:
      stderr.write(`dsh remote: unknown command ${JSON.stringify(command)}\n`)
      stderr.write(REMOTE_USAGE)
      return 1
  }
}

/** The install-state path re-export keeps callers from importing service.ts just for it. */
export { installStatePath }
