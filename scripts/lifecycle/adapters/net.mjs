/**
 * Network adapter: HTTP health probe, free-port check, and Windows Firewall
 * rule plans (`netsh advfirewall`).
 */
import net from 'node:net'
import { spawnSync } from 'node:child_process'

/** Probe a URL; true only for an HTTP 200 response within the timeout. */
export async function httpHealth(url, options = {}) {
  const timeoutMs = options.timeoutMs ?? 1500
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') return false
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const response = await fetchImpl(url, { signal: controller.signal, redirect: 'manual' })
    clearTimeout(timer)
    return response.status === 200
  } catch {
    return false
  }
}


/** Probe a URL; true when the server answers any HTTP status below 500 (401 counts as alive). */
export async function httpReachable(url, options = {}) {
  const timeoutMs = options.timeoutMs ?? 1500
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') return false
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const response = await fetchImpl(url, { signal: controller.signal, redirect: 'manual' })
    clearTimeout(timer)
    return typeof response?.status === 'number' && response.status > 0 && response.status < 500
  } catch {
    return false
  }
}
/** Find a free TCP port on the loopback interface (injected server for tests). */
export async function findFreePort(options = {}) {
  const host = options.host ?? '127.0.0.1'
  if (options.serverFactory) {
    const server = options.serverFactory()
    return new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, host, () => {
        const address = server.address()
        const port = typeof address === 'object' && address !== null ? address.port : 0
        server.close(() => resolve(port))
      })
    })
  }
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, host, () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

/** Whether a TCP port is currently bindable on `host`. */
export function isPortFree(port, options = {}) {
  const host = options.host ?? '127.0.0.1'
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once('error', () => resolve(false))
    server.listen(port, host, () => { server.close(() => resolve(true)) })
  })
}

export const DEFAULT_FIREWALL_RULE = 'Enpoi Harness (dsh)'

/**
 * Windows Firewall plan for the loopback web port. Optional hardening: the
 * default loopback serve needs no rule; `dsh remote` / LAN exposure does.
 */
export function firewallRulePlan(action, options = {}) {
  const platform = options.platform ?? 'win32'
  if (platform !== 'win32') return null
  const name = options.name ?? DEFAULT_FIREWALL_RULE
  if (action === 'add') {
    const port = options.port
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`firewallRulePlan: invalid port ${String(port)}`)
    return {
      via: 'netsh',
      command: 'netsh.exe',
      args: [
        'advfirewall', 'firewall', 'add', 'rule',
        `name=${name}`,
        'dir=in', 'action=allow', 'protocol=TCP', `localport=${String(port)}`, 'profile=private,domain',
        ...(options.program === undefined ? [] : [`program=${options.program}`]),
      ],
    }
  }
  // Every inbound rule of one program, whatever Windows named it.
  if (action === 'delete-program') {
    if (typeof options.program !== 'string' || options.program === '') throw new Error('firewallRulePlan: a program is required')
    return { via: 'netsh', command: 'netsh.exe', args: ['advfirewall', 'firewall', 'delete', 'rule', 'name=all', 'dir=in', `program=${options.program}`] }
  }
  if (action === 'delete') {
    return { via: 'netsh', command: 'netsh.exe', args: ['advfirewall', 'firewall', 'delete', 'rule', `name=${name}`] }
  }
  return null
}

/** Whether `program` is the Node.js runtime this install brought along. */
function isBundledProgram(prefix, program) {
  if (typeof prefix !== 'string' || typeof program !== 'string') return false
  const spelling = value => value.replaceAll('/', '\\').replace(/\\+$/u, '').toLowerCase()
  return spelling(program).startsWith(`${spelling(prefix)}\\`)
}

/**
 * Let paired devices reach the web port on private and domain networks. When
 * nobody answers the Windows prompt, Windows stores a block rule for the
 * program, and a block rule always wins, so rules of the bundled runtime are
 * replaced. A Node.js installed by the user keeps its rules, and public
 * networks stay closed. Needs administrator rights; without them nothing
 * changes and devices still connect over Tailscale.
 * @param {object} input - { platform, prefix, node, port, run }.
 */
export function ensureFirewallAccess(input) {
  if (input.platform !== 'win32') return { ok: true, skipped: true }
  if (!isBundledProgram(input.prefix, input.node)) return { ok: true, skipped: true, reason: 'not the bundled runtime' }
  const options = { port: input.port, program: input.node }
  input.run(firewallRulePlan('delete', options))
  const cleared = input.run(firewallRulePlan('delete-program', options))
  const added = input.run(firewallRulePlan('add', options))
  if (added?.ok === true) return { ok: true, cleared: cleared?.ok === true }
  return {
    ok: false,
    message: 'Windows Firewall was not changed (administrator rights are needed); paired devices can still connect over Tailscale',
  }
}

/**
 * Remove the rules {@link ensureFirewallAccess} added. The named rule is ours
 * and is removed even when the install-state is missing; program rules are
 * removed only for the bundled runtime (a user-installed Node keeps its rules).
 */
export function removeFirewallAccess(input) {
  if (input.platform !== 'win32') return { ok: true, skipped: true }
  const bundled = isBundledProgram(input.prefix, input.node)
  input.run(firewallRulePlan('delete', {}))
  if (bundled) input.run(firewallRulePlan('delete-program', { program: input.node }))
  return { ok: true, removed: true, programRules: bundled }
}

export function runPlan(plan, options = {}) {
  const run = options.spawnSync ?? spawnSync
  const result = run(plan.command, plan.args ?? [], { windowsHide: true, encoding: 'utf8' })
  return { ok: !result.error && result.status === 0, status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr ?? result.error?.message }
}
