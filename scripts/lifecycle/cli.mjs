#!/usr/bin/env node
/**
 * Cross-platform lifecycle CLI entry.
 *
 *   node scripts/lifecycle/cli.mjs <install|update|repair|clean|uninstall|
 *        service|worker|tailscale|supervisor|restart-request|status|version>
 *        [--prefix DIR] [--dsh-home DIR] [--bin-dir DIR] [--json] ...
 *
 * Zero extra npm dependencies (Node 24 built-ins only). The Windows shim
 * (`bin/dsh-launch.mjs`) and install.ps1 invoke this entry; on POSIX the
 * existing install.sh/update.sh remain the lifecycle owners.
 */
import fsDefault from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { readJson } from './adapters/fs.mjs'
import {
  createWindowsService,
  defaultTaskName,
  writeRestartRequest,
} from './adapters/service.mjs'
import { runInstall, normalizeContext } from './install.mjs'
import { runUpdate } from './update.mjs'
import { runRepair } from './repair.mjs'
import { runClean } from './clean.mjs'
import { runUninstall } from './uninstall.mjs'
import { runWorkerCommand } from './worker.mjs'
import { readActivePointer, resolveActiveTree } from './pointer.mjs'
import { readInstallState } from './state.mjs'
import {
  locateTailscaleBinary,
  configuredWebPort,
  servePlan,
  stopPlan,
  parseTailscaleStatus,
  readServeStatus,
  isHarnessMapping,
  checkTailscalePort,
  claimTailscaleServe,
  updateTrustedHostsState,
  statusArgs,
  trustedHostsFor,
} from './tailscale.mjs'
import { SUPERVISOR_LAUNCHER } from './shims.mjs'

const USAGE = `Usage: cli.mjs <command> [options]

Commands:
  install [--source DIR] [--version V] [--channel C] [--no-service] [--no-start] [--no-path] [--dry-run]
  update [--source DIR] [--check] [--prepare] [--apply] [--cancel] [--no-wait] [--health-url URL]
  repair [--no-service]
  clean [--dry-run]
  uninstall [--purge [--confirm-purge]] [--keep-data] [--keep-prefix] [--dry-run]
  service <install|start|stop|restart|status|logs|uninstall> [--lines N]
  worker <install|status|restart|reseed|uninstall|reconcile> [worker options]
  tailscale <status|serve|stop|url> [--port HTTPS_PORT]
  supervisor [--port N] [--profile NAME] [--worker]
  restart-request
  status | version | help

Global options:
  --prefix DIR     install prefix (inferred from this script's location)
  --dsh-home DIR   harness home (default: env DSH_HOME or the recorded home)
  --bin-dir DIR    shim directory (default: <prefix>/bin)
  --json           machine-readable output
`

/** Infer the install prefix from `<prefix>/harness/<version>/scripts/lifecycle/cli.mjs`. */
export function inferPrefix(scriptUrl = import.meta.url) {
  try {
    const here = path.dirname(fileURLToPath(scriptUrl))
    const treeRoot = path.resolve(here, '..', '..')
    const harnessDir = path.dirname(treeRoot)
    if (path.basename(harnessDir) !== 'harness') return undefined
    return path.dirname(harnessDir)
  } catch {
    return undefined
  }
}

export function extractGlobalArgs(argv) {
  const global = { json: false, dryRun: false, verbose: false }
  const rest = []
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--prefix' || token === '--dsh-home' || token === '--bin-dir') {
      const value = argv[index + 1]
      index += 1
      if (token === '--prefix') global.prefix = value
      else if (token === '--dsh-home') global.dshHome = value
      else global.binDir = value
      continue
    }
    if (token.startsWith('--prefix=')) { global.prefix = token.slice('--prefix='.length); continue }
    if (token.startsWith('--dsh-home=')) { global.dshHome = token.slice('--dsh-home='.length); continue }
    if (token.startsWith('--bin-dir=')) { global.binDir = token.slice('--bin-dir='.length); continue }
    if (token === '--json') { global.json = true; continue }
    if (token === '--dry-run') { global.dryRun = true; continue }
    if (token.startsWith('--dry-run=')) {
      const value = token.slice('--dry-run='.length).toLowerCase()
      global.dryRun = !['false', '0', 'no'].includes(value)
      continue
    }
    if (token === '--verbose') { global.verbose = true; continue }
    rest.push(token)
  }
  return { global, rest }
}

/** Whether a command's arguments ask for its description instead of running it. */
export function asksForHelp(args) {
  const end = args.indexOf('--')
  const own = end === -1 ? args : args.slice(0, end)
  return own[0] === 'help' || own.includes('--help') || own.includes('-h')
}

export function parseFlags(args) {
  const flags = {}
  const positionals = []
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]
    if (token === '--') {
      positionals.push(...args.slice(index + 1))
      break
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=')
      if (eq > 0) {
        flags[token.slice(2, eq)] = token.slice(eq + 1)
        continue
      }
      const name = token.slice(2)
      const next = args[index + 1]
      if (next !== undefined && !next.startsWith('--') && !['json', 'dry-run'].includes(name)) {
        flags[name] = next
        index += 1
      } else {
        flags[name] = true
      }
      continue
    }
    if (token === '-h') { flags.help = true; continue }
    positionals.push(token)
  }
  return { flags, positionals }
}

/** Flags each command accepts; anything else is refused before any change. */
const COMMAND_FLAGS = {
  install: new Set(['source', 'version', 'channel', 'commit', 'source-url', 'no-service', 'no-tailnet', 'no-start', 'no-path', 'port', 'health-url', 'health-timeout', 'keep-versions', 'keep-failed', 'prefix', 'dsh-home', 'bin-dir']),
  update: new Set(['source', 'target-version', 'version', 'channel', 'commit', 'check', 'prepare', 'apply', 'cancel', 'no-wait', 'follow', 'latest', 'health-url', 'health-timeout', 'no-path', 'keep-versions', 'keep-failed', 'prefix', 'dsh-home', 'bin-dir']),
  repair: new Set(['no-service', 'no-path', 'prefix', 'dsh-home', 'bin-dir']),
  clean: new Set(['prefix', 'dsh-home', 'bin-dir']),
  uninstall: new Set(['purge', 'confirm-purge', 'keep-data', 'keep-prefix', 'no-service', 'no-path', 'prefix', 'dsh-home', 'bin-dir']),
  status: new Set(['prefix', 'dsh-home', 'bin-dir']),
}

/** Flags that take no value; a value (e.g. --purge=yes) is refused. */
const BOOLEAN_FLAGS = new Set([
  'no-service', 'no-tailnet', 'no-start', 'no-path', 'check', 'prepare', 'apply', 'cancel',
  'no-wait', 'purge', 'confirm-purge', 'keep-data', 'keep-prefix', 'json', 'verbose',
])

/** Commands that may be asked for --dry-run (read-only commands ignore it harmlessly). */
const DRY_RUN_COMMANDS = new Set(['install', 'clean', 'uninstall', 'status', 'version', 'help'])

export function validateCommandFlags(command, flags, positionals = []) {
  const allowed = COMMAND_FLAGS[command]
  if (allowed === undefined) return undefined
  for (const [name, value] of Object.entries(flags)) {
    if (!allowed.has(name)) return `unknown option --${name} for ${command}`
    if (BOOLEAN_FLAGS.has(name) && value !== true) return `option --${name} does not take a value`
  }
  for (const token of positionals) {
    return `unexpected argument ${JSON.stringify(token)} for ${command}`
  }
  return undefined
}

const SERVICE_SUBCOMMANDS = new Set(['install', 'start', 'stop', 'restart', 'status', 'logs', 'uninstall'])
const WORKER_COMMANDS = new Set(['install', 'adopt', 'status', 'reseed', 'restart', 'uninstall', 'reconcile'])
const WORKER_VALUE_FLAGS = new Set(['--home', '--port', '--unit', '--alias', '--peer', '--caps', '--chains', '--models', '--cwd', '--source-profile', '--release-profile', '--token'])
const WORKER_BOOLEAN_FLAGS = new Set(['--allow-paid', '--force', '--no-start', '--defer-restart', '--now', '--purge', '--rewrite-pairings', '--all'])
const TAILSCALE_SUBCOMMANDS = new Set(['status', 'serve', 'stop', 'off', 'url', 'check-port', 'claim'])
const TAILSCALE_VALUE_FLAGS = new Set(['--port', '--web-port', '--binary'])

export function validateServiceArgs(args) {
  const sub = args[0] ?? 'status'
  if (sub === 'help' || sub === '--help' || sub === '-h') return undefined
  if (!SERVICE_SUBCOMMANDS.has(sub)) return `unknown service command ${JSON.stringify(sub)}`
  const rest = args.slice(1)
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]
    if (sub === 'install' && token === '--no-start') continue
    if (sub === 'logs' && token === '--lines') {
      const value = rest[index + 1]
      if (value === undefined || value.startsWith('-')) return 'option --lines requires a value'
      index += 1
      continue
    }
    return `unexpected argument ${JSON.stringify(token)} for service ${sub}`
  }
  return undefined
}

export function validateWorkerArgs(args) {
  if (args.length === 0) return undefined
  if (args[0] === 'help' || args[0] === '-h' || args[0] === '--help') return undefined
  let command
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]
    if (WORKER_VALUE_FLAGS.has(token)) {
      const value = args[index + 1]
      if (value === undefined || value.startsWith('-')) return `option ${token} requires a value`
      index += 1
      continue
    }
    if (WORKER_BOOLEAN_FLAGS.has(token)) continue
    if (token.startsWith('-')) return `unknown option ${token} for worker`
    if (command !== undefined) return `unexpected argument ${JSON.stringify(token)} for worker`
    if (!WORKER_COMMANDS.has(token)) return `unknown worker command ${JSON.stringify(token)}`
    command = token
  }
  return undefined
}

export function validateTailscaleArgs(args) {
  const sub = args[0] ?? 'status'
  if (sub === 'help' || sub === '--help' || sub === '-h') return undefined
  if (!TAILSCALE_SUBCOMMANDS.has(sub)) return `unknown tailscale command ${JSON.stringify(sub)}`
  const rest = args.slice(1)
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]
    if (TAILSCALE_VALUE_FLAGS.has(token)) {
      const value = rest[index + 1]
      if (value === undefined || value.startsWith('-')) return `option ${token} requires a value`
      index += 1
      continue
    }
    const eq = token.indexOf('=')
    if (eq > 0 && TAILSCALE_VALUE_FLAGS.has(token.slice(0, eq)) && token.slice(eq + 1) !== '') continue
    return `unexpected argument ${JSON.stringify(token)} for tailscale ${sub}`
  }
  return undefined
}

function readConfirmationLine(prompt) {
  return new Promise((resolve) => {
    process.stderr.write(prompt)
    const stdin = process.stdin
    let data = ''
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      stdin.removeListener('data', onData)
      stdin.removeListener('end', onEnd)
      stdin.removeListener('error', onEnd)
      try { stdin.pause() } catch { /* ignore */ }
      resolve(value)
    }
    const onData = (chunk) => {
      data += String(chunk)
      const newline = data.indexOf('\n')
      if (newline >= 0) finish(data.slice(0, newline).replace(/\r$/u, ''))
    }
    const onEnd = () => finish(data.trim())
    const timer = setTimeout(() => finish(data.trim()), 30_000)
    try { stdin.setEncoding('utf8') } catch { /* ignore */ }
    stdin.on('data', onData)
    stdin.on('end', onEnd)
    stdin.on('error', onEnd)
    try { stdin.resume() } catch { /* ignore */ }
    if (stdin.readableEnded === true) finish('')
  })
}

function defaultRunPlan(plan) {
  const result = spawnSync(plan.command, plan.args ?? [], { windowsHide: true, encoding: 'utf8', stdio: 'pipe', timeout: 5000 })
  const ok = result.error === undefined && result.status === 0
  return { ok, status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? (result.error?.message ?? ''), plan }
}

function buildContext(global, flags = {}) {
  const env = process.env
  const inferred = inferPrefix()
  const prefix = global.prefix ?? flags.prefix ?? (inferred !== undefined ? inferred : undefined)
  return normalizeContext({
    platform: process.platform,
    arch: process.arch,
    env,
    prefix,
    dshHome: global.dshHome ?? flags['dsh-home'] ?? undefined,
    binDir: global.binDir ?? flags['bin-dir'] ?? undefined,
    dryRun: global.dryRun || flags['dry-run'] === true,
    runPlan: defaultRunPlan,
  })
}

function numberFlag(value, fallback) {
  if (value === undefined || value === true) return fallback
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function printResult(result, json) {
  if (json) {
    process.stdout.write(`${JSON.stringify(result, undefined, 2)}\n`)
    return
  }
  if (result.ok) {
    if (result.version !== undefined) process.stdout.write(`dsh: ${result.version}${result.previousVersion ? ` (previous ${result.previousVersion})` : ''}\n`)
    if (result.message) process.stdout.write(`${result.message}\n`)
    if (Array.isArray(result.fixed) && result.fixed.length > 0) {
      for (const line of result.fixed) process.stdout.write(`  fixed: ${line}\n`)
    }
    if (Array.isArray(result.warnings)) {
      for (const line of result.warnings) process.stderr.write(`  warning: ${line}\n`)
    }
    if (result.tailscale?.message) process.stdout.write(`  ${result.tailscale.message}\n`)
    if (result.tailscale?.hint) process.stdout.write(`  ${result.tailscale.hint}\n`)
    if (result.firewall?.message) process.stdout.write(`  ${result.firewall.message}\n`)
    if (result.prepared === true) process.stdout.write('dsh: update prepared (apply with: dsh update --apply)\n')
    if (result.rolledBack === true) process.stderr.write(`dsh: update rolled back (${result.reason ?? 'health proof failed'})\n`)
    if (result.busy === true) process.stderr.write(`dsh: busy (${result.error ?? 'lock held'})\n`)
    if (result.requested === true) process.stdout.write('dsh: cancellation requested\n')
    if (result.cancelled === true) process.stdout.write('dsh: cancelled\n')
    if (result.command !== undefined) process.stdout.write(`${JSON.stringify(result)}\n`)
    return
  }
  process.stderr.write(`dsh: ${result.error ?? result.message ?? 'failed'}\n`)
}

async function main(argv) {
  const { global, rest } = extractGlobalArgs(argv)
  const command = rest[0]
  const args = rest.slice(1)
  if (command === undefined || command === 'help' || command === '-h' || command === '--help') {
    process.stdout.write(USAGE)
    return 0
  }
  // `<command> --help` only describes the command; it must never run it. The
  // raw arguments are checked because a flag before `-h` would take it as its value.
  if (asksForHelp(args)) {
    process.stdout.write(USAGE)
    return 0
  }
  if (global.dryRun && !DRY_RUN_COMMANDS.has(command)) {
    printResult({ ok: false, error: `${command}: --dry-run is not supported; nothing was changed` }, global.json)
    return 1
  }
  if (command === 'version') {
    const ctx = buildContext(global)
    const tree = ctx.treeRoot !== undefined ? readJson(path.join(ctx.treeRoot, 'package.json')) : undefined
    const version = tree?.version ?? '0.0.0'
    if (global.json) process.stdout.write(`${JSON.stringify({ ok: true, version })}\n`)
    else process.stdout.write(`${version}\n`)
    return 0
  }
  if (command === 'supervisor') {
    const ctx = buildContext(global)
    const { runSupervisor } = await import('./supervisor.mjs')
    const forward = [...args]
    if (ctx.prefix !== undefined) forward.push('--prefix', ctx.prefix)
    if (ctx.dshHome !== undefined) forward.push('--dsh-home', ctx.dshHome)
    runSupervisor(forward)
    return 0 // the supervisor process exits on stop
  }
  if (command === 'restart-request') {
    const ctx = buildContext(global)
    const payload = writeRestartRequest(ctx.dshHome)
    printResult({ ok: true, command: 'restart-request', dshHome: ctx.dshHome, request: payload }, global.json)
    return 0
  }
  if (command === 'service') {
    const ctx = buildContext(global)
    if (ctx.prefix === undefined) {
      printResult({ ok: false, error: 'service: --prefix is required' }, global.json)
      return 1
    }
    const sub = args[0] ?? 'status'
    if (sub === 'help' || sub === '--help' || sub === '-h') {
      process.stdout.write(USAGE)
      return 0
    }
    const serviceArgError = validateServiceArgs(args)
    if (serviceArgError !== undefined) {
      printResult({ ok: false, error: `service: ${serviceArgError}; nothing was changed` }, global.json)
      return 1
    }
    const state = readInstallState(ctx.prefix) ?? {}
    const adapter = createWindowsService({
      platform: ctx.platform,
      node: ctx.node,
      prefix: ctx.prefix,
      dshHome: ctx.dshHome,
      port: state.webPort ?? 3080,
      profile: 'web',
      supervisorScript: path.join(ctx.binDir, SUPERVISOR_LAUNCHER),
      task: typeof state.serviceUnit === 'string' ? state.serviceUnit : defaultTaskName(ctx.prefix),
      run: (plan) => defaultRunPlan(plan),
    })
    if (!adapter.supported) {
      printResult({ ok: false, delegated: true, manager: adapter.manager, message: adapter.manager === 'systemd' ? 'service is managed by systemd on this platform' : 'service is managed by launchd on this platform' }, global.json)
      return 1
    }
    let result
    switch (sub) {
      case 'install': {
        result = adapter.install({ noStart: args.includes('--no-start') })
        if (result.ok) {
          try {
            const stateNow = readInstallState(ctx.prefix)
            if (stateNow !== undefined) {
              const { writeInstallState } = await import('./state.mjs')
              writeInstallState(ctx.prefix, { ...stateNow, serviceUnit: adapter.task, serviceInstall: true })
            }
          } catch { /* state record is best effort */ }
          result.message = `dsh service: ${adapter.task} installed${args.includes('--no-start') ? '' : ' and started'}`
        }
        break
      }
      case 'uninstall': {
        result = adapter.uninstall()
        try {
          const stateNow = readInstallState(ctx.prefix)
          if (stateNow !== undefined) {
            const { writeInstallState } = await import('./state.mjs')
            writeInstallState(ctx.prefix, { ...stateNow, serviceUnit: null })
          }
        } catch { /* ignore */ }
        if (result.ok) result.message = `dsh service: ${adapter.task} removed`
        break
      }
      case 'start': result = adapter.start(); if (result.ok) result.message = `dsh service: ${adapter.task} started`; break
      case 'stop': result = adapter.stop(); result.message = `dsh service: ${adapter.task} stop requested`; break
      case 'restart': result = adapter.restart(); result.message = `dsh service: ${adapter.task} restart requested`; break
      case 'status': {
        result = adapter.status()
        if (!global.json && result.stdout) process.stdout.write(result.stdout)
        break
      }
      case 'logs': {
        result = adapter.logs({ lines: numberFlag(args[args.indexOf('--lines') + 1], 100) })
        if (!global.json) process.stdout.write(result.stdout ?? '')
        break
      }
      default:
        printResult({ ok: false, error: `service: unknown command ${JSON.stringify(sub)}` }, global.json)
        return 1
    }
    if (!(sub === 'status' && !global.json) && !(sub === 'logs' && !global.json)) printResult(result, global.json)
    if (sub === 'status' && !result.ok && !global.json) return 1
    return result.ok ? 0 : 1
  }
  if (command === 'worker') {
    const ctx = buildContext(global)
    const workerArgError = validateWorkerArgs(args)
    if (workerArgError !== undefined) {
      printResult({ ok: false, error: `worker: ${workerArgError}; nothing was changed` }, global.json)
      return 1
    }
    const result = await runWorkerCommand(ctx, args)
    if (!global.json && result.command !== undefined) {
      if (result.ok) process.stdout.write(`${JSON.stringify(result)}\n`)
      else process.stderr.write(`${result.error ?? result.message ?? 'worker failed'}\n`)
    } else if (!global.json && result.message) {
      process.stderr.write(`${result.message}\n`)
    } else {
      printResult(result, global.json)
    }
    return result.ok ? 0 : 1
  }
  if (command === 'tailscale') {
    return runTailscaleEngine(buildContext(global), args, global)
  }

  const { flags, positionals } = parseFlags(args)
  const flagError = validateCommandFlags(command, flags, positionals)
  if (flagError !== undefined) {
    printResult({ ok: false, error: `${command}: ${flagError}; nothing was changed` }, global.json)
    return 1
  }
  const ctx = buildContext(global, flags)
  switch (command) {
    case 'install': {
      const result = await runInstall(ctx, {
        sourceTree: flags.source,
        version: flags.version,
        channel: flags.channel ?? 'stable',
        commit: flags.commit,
        sourceUrl: flags['source-url'],
        noService: flags['no-service'] === true,
        noTailnet: flags['no-tailnet'] === true,
        noStart: flags['no-start'] === true,
        noPath: flags['no-path'] === true,
        updatePath: flags['no-path'] !== true,
        webPort: numberFlag(flags.port, undefined),
        healthUrl: flags['health-url'],
        healthTimeoutMs: numberFlag(flags['health-timeout'], undefined),
        keepVersions: numberFlag(flags['keep-versions'], undefined),
        keepFailed: numberFlag(flags['keep-failed'], undefined),
      })
      printResult(result, global.json)
      return result.ok ? 0 : 1
    }
    case 'update': {
      // Follow a live update owned by another terminal/process unless the
      // operator asked for an immediate busy answer (--no-wait).
      ctx.log = (message) => {
        if (!global.json) process.stdout.write(`${String(message)}\n`)
      }
      const result = await runUpdate(ctx, {
        sourceTree: flags.source,
        targetVersion: flags['target-version'] ?? flags.version,
        channel: flags.channel,
        commit: flags.commit,
        check: flags.check === true,
        prepare: flags.prepare === true,
        apply: flags.apply === true,
        cancel: flags.cancel === true,
        follow: flags['no-wait'] !== true && flags.follow !== false,
        prepareOnly: flags.prepare === true,
        latestVersion: flags.latest,
        healthUrl: flags['health-url'],
        healthTimeoutMs: numberFlag(flags['health-timeout'], undefined),
        noPath: flags['no-path'] === true,
        updatePath: flags['no-path'] !== true,
        keepVersions: numberFlag(flags['keep-versions'], undefined),
        keepFailed: numberFlag(flags['keep-failed'], undefined),
      })
      if (!global.json && flags.check === true && result.ok) {
        process.stdout.write(`dsh update: current=${String(result.current)} latest=${String(result.latest)}${result.available ? ' (update available)' : ' (up to date)'}\n`)
      } else if (!global.json && result.ok && result.prepared !== true && result.command === undefined) {
        process.stdout.write(`dsh update: ${String(result.version ?? result.target ?? '')} active${result.attached === true ? ' (attached to the running update)' : result.busy === true ? ' (busy)' : ''}\n`)
      } else {
        printResult(result, global.json)
      }
      if (!result.ok && result.rolledBack && !global.json) process.stderr.write(`dsh update: rolled back (${result.reason ?? 'health proof failed'})\n`)
      return result.ok ? 0 : 1
    }
    case 'repair': {
      const result = await runRepair(ctx, { noService: flags['no-service'] === true, updatePath: flags['no-path'] !== true })
      printResult(result, global.json)
      return result.ok ? 0 : 1
    }
    case 'clean': {
      const result = await runClean(ctx, { dryRun: ctx.dryRun })
      printResult(result, global.json)
      return result.ok ? 0 : 1
    }
    case 'uninstall': {
      const result = await runUninstall(ctx, {
        purge: flags.purge === true,
        confirmPurge: flags['confirm-purge'] === true,
        keepData: flags['keep-data'] === true,
        keepPrefix: flags['keep-prefix'] === true,
        noService: flags['no-service'] === true,
        noPath: flags['no-path'] === true,
        updatePath: flags['no-path'] !== true,
        readConfirmation: readConfirmationLine,
      })
      printResult(result, global.json)
      return result.ok ? 0 : 1
    }
    case 'status': {
      const state = ctx.prefix ? readInstallState(ctx.prefix) : undefined
      const active = ctx.prefix ? resolveActiveTree(ctx.prefix) : undefined
      const pointer = ctx.prefix ? readActivePointer(ctx.prefix) : undefined
      const result = { ok: true, prefix: ctx.prefix, dshHome: ctx.dshHome, state, active, pointer }
      printResult(result, global.json)
      return 0
    }
    default:
      process.stderr.write(`dsh lifecycle: unknown command ${JSON.stringify(command)}\n${USAGE}`)
      return 1
  }
}

async function runTailscaleEngine(ctx, args, global) {
  const sub = args[0] ?? 'status'
  if (sub === 'help' || sub === '-h' || sub === '--help') {
    process.stdout.write(USAGE)
    return 0
  }
  const tailscaleArgError = validateTailscaleArgs(args)
  if (tailscaleArgError !== undefined) {
    printResult({ ok: false, error: `tailscale: ${tailscaleArgError}; nothing was changed` }, global.json)
    return 1
  }
  const state = ctx.prefix ? readInstallState(ctx.prefix) : undefined
  const webPort = configuredWebPort(state, ctx.env)
  const { flags } = parseFlags(args.slice(1))
  const binary = typeof flags.binary === 'string' ? flags.binary : locateTailscaleBinary({ platform: ctx.platform, env: ctx.env })
  if (sub === 'url') {
    const url = state?.tailnet?.url
    if (url) { process.stdout.write(`${url}\n`); return 0 }
    printResult({ ok: false, error: 'tailscale: not enabled' }, global.json)
    return 1
  }
  if (binary === undefined) {
    printResult({
      ok: false,
      error: ctx.platform === 'win32'
        ? 'tailscale: tailscale.exe not found (install from https://tailscale.com/download/windows or set DSH_TAILSCALE_BIN)'
        : 'tailscale: CLI not installed',
    }, global.json)
    return 1
  }
  const httpsPort = numberFlag(flags.port, state?.tailnet?.httpsPort ?? 8443)
  if (sub === 'status') {
    const statusRun = defaultRunPlan({ command: binary, args: statusArgs() })
    const status = statusRun.ok ? parseTailscaleStatus(statusRun.stdout) : undefined
    const result = { ok: true, command: 'tailscale status', binary, webPort, status, tailnet: state?.tailnet ?? null }
    if (global.json) process.stdout.write(`${JSON.stringify(result, undefined, 2)}\n`)
    else {
      process.stdout.write(`dsh tailscale: ${binary}\n`)
      process.stdout.write(`  tailnet: ${status?.online === true ? 'Running' : status?.backendState ?? 'unknown'}\n`)
      if (status?.dnsName) process.stdout.write(`  node:    ${status.dnsName}\n`)
      process.stdout.write(`  web:     http://127.0.0.1:${String(webPort)}\n`)
    }
    return 0
  }
  const capture = (command, args) => {
    const result = defaultRunPlan({ command, args })
    return result.ok ? result.stdout : undefined
  }
  const runPlan = (plan) => defaultRunPlan(plan)
  if (sub === 'check-port') {
    const { flags } = parseFlags(args.slice(1))
    const checkPort = numberFlag(flags.port, 3080)
    const checkWebPort = numberFlag(flags['web-port'], configuredWebPort(state, ctx.env))
    const checkBinary = typeof flags.binary === 'string' ? flags.binary : binary
    const check = checkTailscalePort({ binary: checkBinary, port: checkPort, webPort: checkWebPort, capture })
    if (check.ok) {
      process.stdout.write(`${check.status} port ${String(checkPort)}\n`)
      return 0
    }
    process.stdout.write(`${check.message}\n`)
    return 1
  }
  if (sub === 'claim') {
    const { flags } = parseFlags(args.slice(1))
    const claimPort = numberFlag(flags.port, state?.tailnet?.httpsPort ?? 8443)
    const claimWebPort = numberFlag(flags['web-port'], configuredWebPort(state, ctx.env))
    const claimBinary = typeof flags.binary === 'string' ? flags.binary : binary
    const claim = claimTailscaleServe({
      binary: claimBinary,
      httpsPort: claimPort,
      webPort: claimWebPort,
      capture,
      runPlan,
      releaseOwn: true,
    })
    if (claim.ok) {
      process.stdout.write(`${claim.status} HTTPS :${String(claimPort)}\n`)
      return 0
    }
    process.stdout.write(`${claim.message}\n`)
    return 1
  }
  if (sub === 'serve') {
    const plan = servePlan({ platform: ctx.platform, env: ctx.env, binary, httpsPort, webPort })
    const claim = claimTailscaleServe({ binary, httpsPort, webPort, capture, runPlan, releaseOwn: true })
    if (!claim.ok) {
      printResult({ ok: false, error: `tailscale: ${claim.message}` }, global.json)
      return 1
    }
    const statusRun = defaultRunPlan({ command: binary, args: statusArgs() })
    const status = statusRun.ok ? parseTailscaleStatus(statusRun.stdout) : undefined
    const ip = status?.ips?.find(ip => /^100\./.test(ip))
    const trustedHosts = trustedHostsFor({ ip, dnsName: status?.dnsName, httpsPort, webPort })
    if (ctx.prefix) updateTrustedHostsState(ctx.prefix, trustedHosts)
    const url = status?.dnsName ? `https://${status.dnsName}${httpsPort === 443 ? '' : `:${String(httpsPort)}`}` : undefined
    if (ctx.prefix && state !== undefined) {
      const { writeInstallState } = await import('./state.mjs')
      writeInstallState(ctx.prefix, {
        ...state,
        tailnet: { enabled: true, auto: true, httpsPort, url, ip, dnsName: status?.dnsName, trustedHosts },
      })
    }
    printResult({ ok: true, command: 'tailscale serve', url, plan: { command: plan.command, args: plan.args }, trustedHosts }, global.json)
    if (!global.json && url) process.stdout.write(`dsh tailscale: ${url} -> http://127.0.0.1:${String(webPort)}\n`)
    return 0
  }
  if (sub === 'stop' || sub === 'off') {
    const serve = readServeStatus(binary, capture)
    if (serve.unknown) {
      printResult({ ok: false, error: `tailscale: ${serve.error ?? 'could not read tailscale serve status'}; not changing anything` }, global.json)
      return 1
    }
    const existing = serve.mappings.find(mapping => mapping.port === httpsPort)
    if (existing !== undefined && !isHarnessMapping(existing, webPort)) {
      printResult({
        ok: false,
        error: `tailscale: HTTPS :${String(httpsPort)} is already served to ${existing.target ?? existing.origin ?? 'another service'}; not changing it`,
      }, global.json)
      return 1
    }
    const plan = stopPlan({ binary, httpsPort })
    const ran = plan ? defaultRunPlan(plan) : { ok: true }
    if (ctx.prefix) updateTrustedHostsState(ctx.prefix, [])
    if (ctx.prefix && state !== undefined) {
      const { writeInstallState } = await import('./state.mjs')
      writeInstallState(ctx.prefix, { ...state, tailnet: { ...(state.tailnet ?? {}), enabled: false, auto: false, trustedHosts: [] } })
    }
    printResult({ ok: ran.ok, command: 'tailscale stop', plan }, global.json)
    return ran.ok ? 0 : 1
  }
  printResult({ ok: false, error: `tailscale: unknown command ${JSON.stringify(sub)}` }, global.json)
  return 1
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  }, (error) => {
    process.stderr.write(`dsh lifecycle: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}

export { main, fsDefault }
