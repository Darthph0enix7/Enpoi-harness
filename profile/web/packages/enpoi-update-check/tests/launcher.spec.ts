/**
 * Launcher ladder and launch environment: the runtime probe order (prefix
 * runtime, nvm newest, inherited PATH, system dirs), the composed wrapper
 * exports, platform ordering, spawn fallback, and the clear failure when no
 * Node.js runtime resolves.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  commandOnPath,
  launchPlan,
  launchUpdater,
  launchWrapper,
  LAUNCHD_LIST_TIMEOUT_MS,
  LaunchEnvironmentError,
  listLaunchdJobs,
  removeLaunchdJob,
  resolveLaunchEnvironment,
  resolveRuntime,
  RUN_HOME_ENV,
  systemBinDirs,
  UPDATE_DEFER_RESTART_ENV,
  UPDATE_JOB_LABEL_ENV,
  UPDATE_JOB_LABEL_PREFIX,
  UPDATE_MODE_ENV,
  updateJobLabel,
  wrapperArgs,
  type LaunchChild,
  type LaunchPlanInput,
  type LaunchSpawn,
} from '../src/launcher.js'

const directories: string[] = []

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-launcher-'))
  directories.push(dir)
  return dir
}

afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true })
})

/** Stage an executable `node.exe` stub for the Windows runtime layout. */
function fakeWinNode(dir: string): string {
  mkdirSync(dir, { recursive: true })
  const node = join(dir, 'node.exe')
  writeFileSync(node, 'stub')
  // chmod has no effect on Windows but makes the POSIX-host test executable.
  chmodSync(node, 0o755)
  return node
}

/** Stage an executable `node` stub at `<dir>/node`. */
function fakeNode(binDir: string): string {
  mkdirSync(binDir, { recursive: true })
  const node = join(binDir, 'node')
  writeFileSync(node, '#!/bin/sh\nexit 0\n')
  chmodSync(node, 0o755)
  return node
}

function input(root: string, overrides: Partial<LaunchPlanInput> = {}): LaunchPlanInput {
  return {
    home: join(root, 'home'),
    prefix: join(root, 'prefix'),
    shim: join(root, 'bin', 'dsh'),
    flag: '--prepare',
    channel: 'stable',
    runId: 'run42',
    logPath: join(root, 'home', 'update-check', 'run.log'),
    pidFile: join(root, 'home', 'update-check', 'run.pid'),
    ...overrides,
  }
}

describe('resolveRuntime', () => {
  it('prefers the recorded prefix runtime', () => {
    const root = scratch()
    const runtimeBin = join(root, 'prefix', 'runtime', 'node', 'current', 'bin')
    const node = fakeNode(runtimeBin)
    // An nvm layout also exists; the prefix runtime still wins.
    fakeNode(join(root, 'home', '.local', 'share', 'nvm', 'v22.22.2', 'bin'))
    const { probe, probed } = resolveRuntime({ prefix: join(root, 'prefix'), homeDir: join(root, 'home') })
    expect(probe).toEqual({ binDir: runtimeBin, source: 'prefix-runtime' })
    expect(probed[0]).toBe(runtimeBin)
    expect(node).toBe(join(runtimeBin, 'node'))
  })

  it('resolves the Windows runtime layout (node.exe at the version root)', () => {
    const root = scratch()
    const currentDir = join(root, 'prefix', 'runtime', 'node', 'current')
    const node = fakeWinNode(currentDir)
    const { probe } = resolveRuntime({ prefix: join(root, 'prefix'), homeDir: join(root, 'home'), platform: 'win32', baseEnv: {} })
    expect(probe).toEqual({ binDir: currentDir, source: 'prefix-runtime' })
    expect(node).toBe(join(currentDir, 'node.exe'))
    const environment = resolveLaunchEnvironment(input(root, { platform: 'win32', baseEnv: {} }))
    expect(environment.nodePath).toBe(node)
    expect(environment.path.split(';')[0]).toBe(currentDir)
  })

  it('finds the newest nvm version under ~/.local/share/nvm', () => {
    const root = scratch()
    const homeDir = join(root, 'home')
    fakeNode(join(homeDir, '.local', 'share', 'nvm', 'v18.20.4', 'bin'))
    const newest = fakeNode(join(homeDir, '.local', 'share', 'nvm', 'v22.22.2', 'bin'))
    const { probe } = resolveRuntime({ prefix: join(root, 'prefix'), homeDir })
    expect(probe).toEqual({ binDir: join(homeDir, '.local', 'share', 'nvm', 'v22.22.2', 'bin'), source: 'nvm' })
    expect(newest).toBe(join(probe!.binDir, 'node'))
  })

  it('finds the newest nvm version under ~/.nvm/versions/node', () => {
    const root = scratch()
    const homeDir = join(root, 'home')
    fakeNode(join(homeDir, '.nvm', 'versions', 'node', 'v20.11.0', 'bin'))
    const { probe } = resolveRuntime({ prefix: join(root, 'prefix'), homeDir })
    expect(probe?.source).toBe('nvm')
    expect(probe?.binDir).toContain(join('.nvm', 'versions', 'node'))
  })

  it('accepts an inherited PATH that resolves node, and prefers it over system dirs', () => {
    const root = scratch()
    const binDir = join(root, 'elsewhere', 'bin')
    fakeNode(binDir)
    const { probe } = resolveRuntime({
      prefix: join(root, 'prefix'),
      homeDir: join(root, 'home'),
      baseEnv: { PATH: binDir },
    })
    expect(probe).toEqual({ binDir: '', source: 'path' })
  })

  it('reports every probed location and null when nothing resolves', () => {
    const root = scratch()
    const platform = process.platform
    const { probe, probed } = resolveRuntime({
      prefix: join(root, 'prefix'),
      homeDir: join(root, 'home'),
      baseEnv: {},
      platform,
      systemDirs: [join(root, 'system', 'bin')],
    })
    expect(probe).toBeNull()
    expect(probed).toEqual([
      join(root, 'prefix', 'runtime', 'node', 'current', 'bin'),
      join(root, 'home', '.local', 'share', 'nvm', '*/bin'),
      join(root, 'home', '.nvm', 'versions', 'node', '*/bin'),
      'PATH',
      join(root, 'system', 'bin'),
    ])
  })
})

describe('resolveLaunchEnvironment', () => {
  it('composes PATH with the probe first, the inherited PATH next, and system dirs last', () => {
    const root = scratch()
    const runtimeBin = join(root, 'prefix', 'runtime', 'node', 'current', 'bin')
    fakeNode(runtimeBin)
    const environment = resolveLaunchEnvironment({
      ...input(root),
      baseEnv: { PATH: '/custom/bin' },
    })
    const segments = environment.path.split(delimiter)
    expect(segments[0]).toBe(runtimeBin)
    expect(segments).toContain('/custom/bin')
    for (const dir of systemBinDirs()) expect(segments).toContain(dir)
    expect(environment.source).toBe('prefix-runtime')
    expect(environment.nodePath).toBe(join(runtimeBin, 'node'))
    expect(environment.env[RUN_HOME_ENV]).toBe(input(root).home)
    expect(environment.env.PREFIX).toBe(input(root).prefix)
  })

  it('labels the one-shot rung with DSH_UPDATE_MODE=one-shot and leaves the phase rungs unlabelled', () => {
    const root = scratch()
    fakeNode(join(root, 'prefix', 'runtime', 'node', 'current', 'bin'))
    const oneShot = resolveLaunchEnvironment(input(root, { flag: 'one-shot' }))
    expect(oneShot.env[UPDATE_MODE_ENV]).toBe('one-shot')
    expect(resolveLaunchEnvironment(input(root, { flag: '--prepare' })).env[UPDATE_MODE_ENV]).toBeUndefined()
    expect(resolveLaunchEnvironment(input(root, { flag: '--apply' })).env[UPDATE_MODE_ENV]).toBeUndefined()
    const plan = launchPlan(input(root, { flag: 'one-shot', platform: 'linux', hasCommand: () => true }), oneShot)
    expect(plan[0]!.args).toContain(`--setenv=${UPDATE_MODE_ENV}=one-shot`)
    expect(plan[0]!.args.slice(-3)).toEqual(['update', '--channel', 'stable'])
    const preparePlan = launchPlan(
      input(root, { platform: 'linux', hasCommand: () => true }),
      resolveLaunchEnvironment(input(root)),
    )
    expect(preparePlan[0]!.args.some(arg => arg.startsWith(`--setenv=${UPDATE_MODE_ENV}=`))).toBe(false)
  })

  it('defers the service stop for every UI launch without scheduling an after-turn wait', () => {
    const root = scratch()
    fakeNode(join(root, 'prefix', 'runtime', 'node', 'current', 'bin'))
    for (const flag of ['--prepare', '--apply', 'one-shot'] as const) {
      const planInput = input(root, { flag, platform: 'linux', hasCommand: () => true })
      const environment = resolveLaunchEnvironment(planInput)
      // The UI-launched update never stops the running service mid-flow; a
      // prepare never restarts, and an apply restarts once at the end through
      // the detached restart (the Host drains to a step boundary and resumes).
      expect(environment.env[UPDATE_DEFER_RESTART_ENV]).toBe('1')
      expect(environment.env.DSH_UPDATE_RESTART_AFTER_TURN).toBeUndefined()
      expect(launchWrapper(environment)).toContain(`export ${UPDATE_DEFER_RESTART_ENV}='1'`)
      expect(launchWrapper(environment)).not.toContain('DSH_UPDATE_RESTART_AFTER_TURN')
      const plan = launchPlan(planInput, environment)
      expect(plan[0]!.args).toContain(`--setenv=${UPDATE_DEFER_RESTART_ENV}=1`)
      expect(plan[0]!.args.some(arg => arg.startsWith('--setenv=DSH_UPDATE_RESTART_AFTER_TURN='))).toBe(false)
    }
  })

  it('throws LaunchEnvironmentError naming every probed location when nothing resolves', () => {
    const root = scratch()
    let error: unknown
    try {
      resolveLaunchEnvironment({ ...input(root), baseEnv: {}, probeHomeDir: join(root, 'home'), systemDirs: [] })
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(LaunchEnvironmentError)
    expect((error as Error).message).toContain('no Node.js runtime found for the updater')
    expect((error as Error).message).toContain(join(root, 'prefix', 'runtime', 'node', 'current', 'bin'))
    expect((error as LaunchEnvironmentError).probed).toContain('PATH')
  })

  it('fails even without a runtime when node is not on the inherited PATH (the live failure)', () => {
    const root = scratch()
    // The service environment that produced "no usable Node.js found": no
    // PATH at all, no nvm under the probed home, no recorded prefix runtime.
    expect(() => resolveLaunchEnvironment({
      ...input(root),
      baseEnv: {},
      probeHomeDir: join(root, 'home'),
      systemDirs: [],
    })).toThrow(LaunchEnvironmentError)
  })
})

describe('commandOnPath', () => {
  it('finds only executable files on the given PATH', () => {
    const dir = scratch()
    mkdirSync(join(dir, 'bin'))
    const unique = `dsh-launcher-spec-${String(process.pid)}`
    writeFileSync(join(dir, 'bin', `${unique}-yes`), '#!/bin/sh\n', { mode: 0o755 })
    writeFileSync(join(dir, 'bin', `${unique}-no`), '#!/bin/sh\n', { mode: 0o644 })
    const path = join(dir, 'bin')
    expect(commandOnPath(`${unique}-yes`, path)).toBe(true)
    expect(commandOnPath(`${unique}-no`, path)).toBe(false)
    expect(commandOnPath(`${unique}-yes`, undefined)).toBe(false)
    expect(commandOnPath(`${unique}-yes`, '')).toBe(false)
    expect(commandOnPath(`${unique}-yes`, `${path}:`)).toBe(true)
  })
})

describe('launchWrapper and wrapperArgs', () => {
  it('exports the composed environment before recording the pid and exec’ing the updater', () => {
    const root = scratch()
    const runtimeBin = join(root, 'prefix', 'runtime', 'node', 'current', 'bin')
    fakeNode(runtimeBin)
    const planInput = input(root)
    const environment = resolveLaunchEnvironment(planInput)
    const wrapper = launchWrapper(environment)
    expect(wrapper).toContain(`export PATH='${environment.path}'`)
    expect(wrapper).toContain(`export ${RUN_HOME_ENV}='${planInput.home}'`)
    expect(wrapper).toContain(`export PREFIX='${planInput.prefix}'`)
    expect(wrapper).toContain('echo $$ > "$pid"')
    expect(wrapper.indexOf('export PATH')).toBeLessThan(wrapper.indexOf('exec "$@"'))
    expect(environment.path.split(delimiter)[0]).toBe(runtimeBin)
  })

  it('quotes a single quote inside an exported value', () => {
    const root = scratch()
    fakeNode(join(root, 'prefix', 'runtime', 'node', 'current', 'bin'))
    const planInput = input(root, { home: `${join(root, 'ho')}'me` })
    const wrapper = launchWrapper(resolveLaunchEnvironment(planInput))
    expect(wrapper).toContain(`export ${RUN_HOME_ENV}='${join(root, 'ho')}'\\''me'`)
  })

  it('runs prepare with the channel flag and apply without it', () => {
    const root = scratch()
    fakeNode(join(root, 'prefix', 'runtime', 'node', 'current', 'bin'))
    const environment = resolveLaunchEnvironment(input(root))
    const prepareArgs = wrapperArgs(input(root), environment)
    expect(prepareArgs.slice(-4)).toEqual(['update', '--channel', 'stable', '--prepare'])
    expect(prepareArgs[2]).toBe('dsh-update')
    expect(prepareArgs[3]).toBe(input(root).logPath)
    expect(prepareArgs[4]).toBe(input(root).pidFile)
    expect(prepareArgs[5]).toBe(input(root).shim)
    expect(wrapperArgs(input(root, { flag: '--apply' }), environment).slice(-2)).toEqual(['update', '--apply'])
  })
})

describe('launchPlan', () => {
  function planFor(root: string, overrides: Partial<LaunchPlanInput> = {}) {
    const planInput = input(root, overrides)
    if (overrides.platform === 'win32') fakeWinNode(join(root, 'prefix', 'runtime', 'node', 'current'))
    else fakeNode(join(root, 'prefix', 'runtime', 'node', 'current', 'bin'))
    return { planInput, plan: launchPlan(planInput, resolveLaunchEnvironment(planInput)) }
  }

  it('orders linux as systemd-run → setsid → spawn when every command exists', () => {
    const root = scratch()
    const { plan } = planFor(root, { platform: 'linux', hasCommand: () => true })
    expect(plan.map(step => step.rung)).toEqual(['systemd-run', 'setsid', 'spawn'])
    expect(plan[0]!.unit).toBe('dsh-update-run42')
    expect(plan[0]!.args.slice(0, 4)).toEqual(['--user', '--collect', '--quiet', '--wait'])
    expect(plan[0]!.args).toContain('--unit=dsh-update-run42')
    expect(plan[0]!.args).toContain(`--setenv=${RUN_HOME_ENV}=${join(root, 'home')}`)
    expect(plan[0]!.args).toContain(`--setenv=PREFIX=${join(root, 'prefix')}`)
    // The PATH carried into the transient unit is the composed one, so the
    // unit itself resolves node without the service environment.
    const pathArg = plan[0]!.args.find(arg => arg.startsWith('--setenv=PATH='))!
    expect(pathArg).toContain(join(root, 'prefix', 'runtime', 'node', 'current', 'bin'))
    expect(plan[0]!.args).toContain('--')
    expect(plan[0]!.args.slice(-12)).toEqual([
      '--',
      'sh', '-c', expect.any(String), 'dsh-update',
      join(root, 'home', 'update-check', 'run.log'),
      join(root, 'home', 'update-check', 'run.pid'),
      join(root, 'bin', 'dsh'),
      'update', '--channel', 'stable', '--prepare',
    ])
  })

  it('skips absent commands and always ends with the bare spawn fallback', () => {
    expect(planFor(scratch(), { platform: 'linux', hasCommand: () => false }).plan.map(step => step.rung)).toEqual(['spawn'])
    expect(planFor(scratch(), { platform: 'linux', hasCommand: command => command === 'setsid' }).plan.map(step => step.rung))
      .toEqual(['setsid', 'spawn'])
    expect(planFor(scratch(), { platform: 'freebsd', hasCommand: () => true }).plan.map(step => step.rung))
      .toEqual(['setsid', 'spawn'])
  })

  it('uses the node-engine rung on win32 (no POSIX sh; runs lifecycle cli.mjs)', () => {
    const root = scratch()
    // An active.json pointer makes the engine path version-aware.
    mkdirSync(join(root, 'prefix', 'harness'), { recursive: true })
    writeFileSync(join(root, 'prefix', 'harness', 'active.json'), JSON.stringify({ version: '2.0.0', dir: '2.0.0' }))
    const { plan } = planFor(root, { platform: 'win32', hasCommand: () => true })
    expect(plan.map(step => step.rung)).toEqual(['node-engine'])
    const step = plan[0]!
    const lifecycleDir = join(root, 'prefix', 'harness', '2.0.0', 'scripts', 'lifecycle')
    expect(step.command).toBe(join(root, 'prefix', 'runtime', 'node', 'current', 'node.exe'))
    expect(step.args).toEqual([
      join(lifecycleDir, 'launch-detached.mjs'),
      input(root).pidFile,
      input(root).logPath,
      step.command,
      join(lifecycleDir, 'cli.mjs'),
      'update', '--channel', 'stable', '--prepare',
    ])
  })

  it('falls back to harness/current for the win32 engine path and omits channel on apply', () => {
    const root = scratch()
    const { plan } = planFor(root, { platform: 'win32', flag: '--apply', hasCommand: () => true })
    const step = plan[0]!
    const lifecycleDir = join(root, 'prefix', 'harness', 'current', 'scripts', 'lifecycle')
    expect(step.args).toEqual([
      join(lifecycleDir, 'launch-detached.mjs'),
      input(root).pidFile,
      input(root).logPath,
      step.command,
      join(lifecycleDir, 'cli.mjs'),
      'update', '--apply',
    ])
  })

  it('orders darwin as launchctl → setsid → spawn', () => {
    const { planInput, plan } = planFor(scratch(), { platform: 'darwin', hasCommand: () => true })
    expect(plan.map(step => step.rung)).toEqual(['launchctl', 'setsid', 'spawn'])
    const launchctl = plan[0]!
    expect(launchctl.unit).toBe('com.dsh.update.run42')
    expect(launchctl.args.slice(0, 8)).toEqual([
      'submit', '-l', 'com.dsh.update.run42', '-o', planInput.logPath, '-e', planInput.logPath, '--',
    ])
    expect(launchctl.args.slice(8, 11)).toEqual(['sh', '-c', expect.any(String)])
  })

  it('carries the launchd job label into the launchctl wrapper, leaving other rungs clean', () => {
    const { plan } = planFor(scratch(), { platform: 'darwin', hasCommand: () => true })
    const wrappers = plan.map(step => step.args.find(arg => typeof arg === 'string' && arg.includes('exec "$@"')))
    // The launchctl rung's wrapper exports the exact label the engine removes.
    expect(wrappers[0]).toContain(`export ${UPDATE_JOB_LABEL_ENV}='com.dsh.update.run42'`)
    // setsid/spawn keep their wrapper free of it.
    expect(wrappers[1]).not.toContain(UPDATE_JOB_LABEL_ENV)
    expect(wrappers[2]).not.toContain(UPDATE_JOB_LABEL_ENV)
    // Non-darwin plans never carry the label.
    const linux = planFor(scratch(), { platform: 'linux', hasCommand: () => true }).plan
    expect(linux[0]!.args.find(arg => typeof arg === 'string' && arg.includes('exec "$@"'))).not.toContain(UPDATE_JOB_LABEL_ENV)
  })

  it('exports DSH_UPDATE_JOB_LABEL from the wrapper only when the environment carries it', () => {
    const root = scratch()
    fakeNode(join(root, 'prefix', 'runtime', 'node', 'current', 'bin'))
    const environment = resolveLaunchEnvironment(input(root))
    expect(launchWrapper(environment)).not.toContain(UPDATE_JOB_LABEL_ENV)
    const labelled = {
      ...environment,
      env: { ...environment.env, [UPDATE_JOB_LABEL_ENV]: "com.dsh.update.o'neil" },
    }
    expect(launchWrapper(labelled)).toContain(`export ${UPDATE_JOB_LABEL_ENV}='com.dsh.update.o'\\''neil'`)
  })
})

describe('launchd job removal and listing', () => {
  it('submits the launchd job under the same label the removal targets', () => {
    const root = scratch()
    const planInput = input(root, { platform: 'darwin', hasCommand: () => true })
    fakeNode(join(root, 'prefix', 'runtime', 'node', 'current', 'bin'))
    const plan = launchPlan(planInput, resolveLaunchEnvironment(planInput))
    const launchctl = plan[0]!
    expect(launchctl.unit).toBe(updateJobLabel('run42'))
    expect(launchctl.unit!.startsWith(UPDATE_JOB_LABEL_PREFIX)).toBe(true)
    expect(launchctl.args).toContain(updateJobLabel('run42'))

    const calls: { command: string; args: readonly string[] }[] = []
    const removed = removeLaunchdJob(launchctl.unit!, {
      platform: 'darwin',
      spawn: (command, args) => {
        calls.push({ command, args })
        return { pid: 1 }
      },
    })
    expect(removed).toBe(true)
    expect(calls).toEqual([{ command: 'launchctl', args: ['remove', 'com.dsh.update.run42'] }])
  })

  it('never spawns the removal off darwin, and fails soft when the spawn fails', () => {
    const spawn = vi.fn(() => ({ pid: 1 }))
    expect(removeLaunchdJob(updateJobLabel('run42'), { platform: 'linux', spawn })).toBe(false)
    expect(spawn).not.toHaveBeenCalled()
    expect(removeLaunchdJob(updateJobLabel('run42'), {
      platform: 'darwin',
      spawn: () => { throw new Error('spawn launchctl ENOENT') },
    })).toBe(false)
  })

  it('lists jobs with their running state from the PID column, and stays quiet off darwin or on failure', () => {
    const output = [
      'PID\tStatus\tLabel',
      '123\t0\tcom.dsh.update.run42',
      '-\t0\tcom.dsh.update.orphan',
      '0\tcom.dsh.update.nopid',
    ].join('\n')
    const run = vi.fn(() => ({ status: 0, stdout: output }))
    expect(listLaunchdJobs({ platform: 'darwin', run })).toEqual([
      // A numeric PID column means the job is running: never sweepable.
      { label: 'com.dsh.update.run42', running: true },
      { label: 'com.dsh.update.orphan', running: false },
      // No PID column at all is ambiguous; it reads as running (safe: the
      // sweep never removes a job it might catch mid-launch).
      { label: 'com.dsh.update.nopid', running: true },
    ])
    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith('launchctl', ['list'])
    // Off darwin the listing never runs; a failed or missing launchctl lists nothing.
    const offPlatform = vi.fn(() => ({ status: 0, stdout: output }))
    expect(listLaunchdJobs({ platform: 'linux', run: offPlatform })).toBeNull()
    expect(offPlatform).not.toHaveBeenCalled()
    expect(listLaunchdJobs({ platform: 'darwin', run: () => ({ status: 1, stdout: '' }) })).toBeNull()
    expect(listLaunchdJobs({ platform: 'darwin', run: () => { throw new Error('spawn launchctl ENOENT') } })).toBeNull()
  })

  it('bounds the synchronous listing so a wedged launchctl cannot block the boot', () => {
    expect(LAUNCHD_LIST_TIMEOUT_MS).toBeGreaterThan(0)
    expect(LAUNCHD_LIST_TIMEOUT_MS).toBeLessThanOrEqual(5_000)
  })
})

describe('launchUpdater', () => {
  function child(pid: number): LaunchChild {
    return { pid, unref: vi.fn() }
  }

  it('spawns the first rung detached with the composed environment and unref', () => {
    const root = scratch()
    fakeNode(join(root, 'prefix', 'runtime', 'node', 'current', 'bin'))
    const spawn = vi.fn<LaunchSpawn>(() => child(1234))
    const outcome = launchUpdater({
      ...input(root, { platform: 'linux', hasCommand: () => true }),
      spawn,
    })
    expect(outcome).toEqual({ rung: 'systemd-run', unit: 'dsh-update-run42', pid: 1234 })
    expect(spawn).toHaveBeenCalledTimes(1)
    const [command, args, options] = spawn.mock.calls[0]!
    expect(command).toBe('systemd-run')
    expect(args).toContain('--unit=dsh-update-run42')
    expect(options).toMatchObject({ detached: true, stdio: 'ignore' })
    const env = options.env as Record<string, string>
    expect(env[RUN_HOME_ENV]).toBe(join(root, 'home'))
    expect(env.PREFIX).toBe(join(root, 'prefix'))
    expect(env.PATH!.split(delimiter)[0]).toBe(join(root, 'prefix', 'runtime', 'node', 'current', 'bin'))
  })

  it('spawns the Node lifecycle engine directly on win32', () => {
    const root = scratch()
    const nodeExe = fakeWinNode(join(root, 'prefix', 'runtime', 'node', 'current'))
    const spawn = vi.fn<LaunchSpawn>(() => child(4321))
    const outcome = launchUpdater({
      ...input(root, { platform: 'win32', hasCommand: () => true }),
      spawn,
    })
    expect(outcome).toEqual({ rung: 'node-engine', pid: 4321 })
    expect(spawn).toHaveBeenCalledTimes(1)
    const [command, args, options] = spawn.mock.calls[0]!
    const lifecycleDir = join(root, 'prefix', 'harness', 'current', 'scripts', 'lifecycle')
    expect(command).toBe(nodeExe)
    expect(args).toEqual([
      join(lifecycleDir, 'launch-detached.mjs'),
      join(root, 'home', 'update-check', 'run.pid'),
      join(root, 'home', 'update-check', 'run.log'),
      nodeExe,
      join(lifecycleDir, 'cli.mjs'),
      'update', '--channel', 'stable', '--prepare',
    ])
    expect(options).toMatchObject({ detached: true, stdio: 'ignore', windowsHide: true })
    const env = options.env as Record<string, string>
    expect(env[RUN_HOME_ENV]).toBe(join(root, 'home'))
    expect(env.PREFIX).toBe(join(root, 'prefix'))
  })

  it('throws LaunchEnvironmentError before spawning anything when no runtime resolves', () => {
    const root = scratch()
    const spawn = vi.fn()
    expect(() => launchUpdater({
      ...input(root, { platform: 'linux', hasCommand: () => false }),
      baseEnv: {},
      probeHomeDir: join(root, 'home'),
      systemDirs: [],
      spawn,
    })).toThrow(LaunchEnvironmentError)
    expect(spawn).not.toHaveBeenCalled()
  })

  it('falls through to the next rung when a spawn throws synchronously', () => {
    const root = scratch()
    fakeNode(join(root, 'prefix', 'runtime', 'node', 'current', 'bin'))
    const spawn = vi.fn()
      .mockImplementationOnce(() => { throw new Error('spawn systemd-run ENOENT') })
      .mockImplementationOnce(() => child(777))
    const outcome = launchUpdater({
      ...input(root, { platform: 'linux', hasCommand: () => true }),
      spawn,
    })
    expect(outcome.rung).toBe('setsid')
    expect(outcome.pid).toBe(777)
    expect(spawn).toHaveBeenCalledTimes(2)
    expect(spawn.mock.calls[1]![0]).toBe('setsid')
  })

  it('reports a null pid when the platform does not name one, and throws when nothing spawns', () => {
    const root = scratch()
    fakeNode(join(root, 'prefix', 'runtime', 'node', 'current', 'bin'))
    const outcome = launchUpdater({
      ...input(root, { platform: 'linux', hasCommand: () => false }),
      spawn: () => ({ unref: vi.fn() }),
    })
    expect(outcome).toEqual({ rung: 'spawn', pid: null })
    expect(() => launchUpdater({
      ...input(root, { platform: 'linux', hasCommand: () => false }),
      spawn: () => { throw new Error('spawn sh ENOENT') },
    })).toThrow(/ENOENT/)
  })
})
