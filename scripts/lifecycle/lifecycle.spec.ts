import { describe, it, expect, afterEach } from 'vitest'
import { createHash, randomUUID } from 'node:crypto'
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync,
  symlinkSync, readlinkSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

// Untyped JS modules: dynamic import by computed URL keeps TS from requiring .d.ts files.
// oxlint-disable-next-line typescript/no-explicit-any -- dynamically imported untyped .mjs modules
const load = (name: string): Promise<any> => import(new URL(`../lifecycle/${name}`, import.meta.url).href)
// oxlint-disable-next-line typescript/no-explicit-any -- dynamically imported untyped .mjs modules
const loadAdapter = (name: string): Promise<any> => import(new URL(`../lifecycle/adapters/${name}`, import.meta.url).href)

const envMod = await loadAdapter('env.mjs')
const fsMod = await loadAdapter('fs.mjs')
const archiveMod = await loadAdapter('archive.mjs')
const lockMod = await loadAdapter('lock.mjs')
const serviceAdapter = await loadAdapter('service.mjs')
const netMod = await loadAdapter('net.mjs')
const pointer = await load('pointer.mjs')
const stateMod = await load('state.mjs')
const shims = await load('shims.mjs')
const supervisorMod = await load('supervisor.mjs')
const tailscale = await load('tailscale.mjs')
const core = await load('core.mjs')
const retention = await load('retention.mjs')
const installMod = await load('install.mjs')
const updateMod = await load('update.mjs')
const repairMod = await load('repair.mjs')
const cleanMod = await load('clean.mjs')
const uninstallMod = await load('uninstall.mjs')
const cliMod = await load('cli.mjs')
const workerMod = await load('worker.mjs')
const packMod = await load('pack-windows-release.mjs')
const profileSeed = await load('profile-seed.mjs')

const isWin = process.platform === 'win32'

function tempDir(label = 'dsh-lifecycle-'): string {
  return mkdtempSync(join(tmpdir(), label))
}

/** Create a minimal release tree (package.json + CLI bin + engine scripts). */
function makeTree(root: string, version: string, extra: Record<string, string> = {}): string {
  mkdirSync(join(root, 'apps', 'cli', 'lib'), { recursive: true })
  mkdirSync(join(root, 'scripts'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'dsh-harness', version }))
  writeFileSync(join(root, 'apps', 'cli', 'lib', 'bin.js'), `console.log("candidate:${version}")\n`)
  for (const [relative, content] of Object.entries(extra)) {
    const full = join(root, ...relative.split('/'))
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  return root
}

interface TestCtx {
  platform: string
  arch: string
  prefix: string
  dshHome: string
  binDir: string
  env: Record<string, string | undefined>
  runPlan: (plan: { command: string; args?: string[] }) => { ok: boolean; status: number }
  run: (command: string, args?: readonly string[]) => number
  isPidAlive: (pid: number) => boolean
  plans: Array<{ command: string; args?: string[] | undefined }>
  alive: Set<number>
  [key: string]: unknown
}

/** A thrown filesystem-style error with a Node errno code. */
function fsError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string }
  error.code = code
  return error
}

let roots: string[] = []
function scratch(): string {
  const dir = tempDir()
  roots.push(dir)
  return dir
}

function makeCtx(root: string, overrides: Partial<TestCtx> & Record<string, unknown> = {}): TestCtx {
  const prefix = join(root, 'prefix')
  const dshHome = join(root, 'home')
  const plans: Array<{ command: string; args?: string[] | undefined }> = []
  const alive = new Set<number>()
  const ctx: TestCtx = {
    platform: 'win32',
    arch: 'x64',
    prefix,
    dshHome,
    binDir: join(prefix, 'bin'),
    env: {},
    hostname: 'test-host',
    pid: 4242,
    runPlan: (plan) => {
      plans.push(plan.args === undefined ? { command: plan.command } : { command: plan.command, args: plan.args })
      return { ok: true, status: 0 }
    },
    run: (command, args) => {
      plans.push({ command, args: args === undefined ? undefined : [...args] })
      return 0
    },
    isPidAlive: (pid: number) => alive.has(pid) || pid === 4242,
    service: { supported: false, manager: 'test-stub', task: 'dsh-web-test-stub' },
    plans,
    alive,
    ...overrides,
  }
  return ctx
}

afterEach(() => {
  for (const dir of roots) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
  roots = []
})

describe('adapters/env', () => {
  it('resolves Windows defaults from LOCALAPPDATA/USERPROFILE and POSIX from HOME', () => {
    const win = envMod.resolveDefaultPaths({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local', USERPROFILE: 'C:\\Users\\a' }, homedir: 'C:\\Users\\a' })
    expect(win.prefix).toBe('C:\\Users\\a\\AppData\\Local\\dsh')
    expect(win.dshHome).toBe('C:\\Users\\a\\.dsh')
    expect(win.binDir).toBe('C:\\Users\\a\\AppData\\Local\\dsh\\bin')
    const posix = envMod.resolveDefaultPaths({ platform: 'linux', env: {}, homedir: '/home/a' })
    expect(posix.prefix).toBe('/home/a/.dsh')
    expect(posix.dshHome).toBe('/home/a/.dsh')
    expect(posix.binDir).toBe('/home/a/.local/bin')
    const winEnv = envMod.resolveDefaultPaths({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\LA', USERPROFILE: 'C:\\U', DSH_HOME: 'D:\\dshdata' }, homedir: 'C:\\U' })
    expect(winEnv.dshHome).toBe('D:\\dshdata')
  })

  it('builds a PowerShell User PATH plan for add/remove and never setx', () => {
    const add = envMod.userPathPlan('add', 'C:\\Users\\a\\AppData\\Local\\dsh\\bin', { platform: 'win32' })
    expect(add.via).toBe('powershell')
    expect(add.command).toBe('powershell.exe')
    const script = add.args.join(' ')
    expect(script).toContain('[Environment]::GetEnvironmentVariable("Path", "User")')
    expect(script).toContain('[Environment]::SetEnvironmentVariable("Path", $next, "User")')
    expect(script).not.toMatch(/setx/i)
    expect(add.args[add.args.length - 1]).toContain("$entry = 'C:\\Users\\a\\AppData\\Local\\dsh\\bin'")
    const remove = envMod.userPathPlan('remove', 'D:\\x')
    expect(remove.args[remove.args.length - 1]).toContain('Remove')
    expect(envMod.userPathPlan('add', 'C:\\x', { platform: 'linux' })).toBeNull()
  })

  it('resolves runtime node layout per platform and quotes Windows args', () => {
    expect(envMod.runtimeNodePath('C:\\dsh', '24.22.3', 'win32')).toBe('C:\\dsh\\runtime\\node\\24.22.3\\node.exe')
    expect(envMod.runtimeNodePath('/dsh', '24.22.3', 'linux')).toBe('/dsh/runtime/node/24.22.3/bin/node')
    expect(envMod.quoteWindowsArg('C:\\Program Files\\dsh')).toBe('"C:\\Program Files\\dsh"')
    expect(envMod.quoteWindowsArg('plain')).toBe('plain')
  })
})

describe('adapters/fs', () => {
  it('retries transient Windows rename errors and gives up on others', () => {
    let calls = 0
    const fakeFs = {
      renameSync: () => {
        calls += 1
        if (calls < 3) throw fsError(calls === 1 ? 'EPERM' : 'EBUSY', 'locked')
        return undefined
      },
    }
    fsMod.renameWithRetry('a', 'b', { fs: fakeFs, sleep: () => {}, attempts: 5, delayMs: 1 })
    expect(calls).toBe(3)
    let otherCalls = 0
    expect(() => fsMod.renameWithRetry('a', 'b', {
      fs: { renameSync: () => { otherCalls += 1; throw fsError('ENOENT', 'nope') } },
      sleep: () => {},
    })).toThrow('nope')
    expect(otherCalls).toBe(1)
    expect(fsMod.isRetryableFsError({ code: 'EBUSY' })).toBe(true)
    expect(fsMod.isRetryableFsError({ code: 'ENOENT' })).toBe(false)
  })

  it('prefixes long Windows paths with \\\\?\\ and leaves POSIX untouched', () => {
    expect(fsMod.longPath('C:\\Users\\a\\very long path\\file.txt', 'win32', 10)).toBe('\\\\?\\C:\\Users\\a\\very long path\\file.txt')
    expect(fsMod.longPath('\\\\server\\share\\file.txt', 'win32', 5)).toBe('\\\\?\\UNC\\server\\share\\file.txt')
    expect(fsMod.longPath('C:\\short', 'win32', 240)).toBe('C:\\short')
    expect(fsMod.longPath('/tmp/very long path', 'linux', 5)).toBe('/tmp/very long path')
  })

  it('writes JSON atomically and copies trees', () => {
    const root = scratch()
    const file = join(root, 'a', 'state.json')
    fsMod.writeJsonAtomic(file, { ok: true })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ ok: true })
    const source = join(root, 'src')
    mkdirSync(join(source, 'nested'), { recursive: true })
    writeFileSync(join(source, 'nested', 'x.txt'), 'hello')
    fsMod.copyTree(source, join(root, 'dst'), { dereference: true })
    expect(readFileSync(join(root, 'dst', 'nested', 'x.txt'), 'utf8')).toBe('hello')
    expect(fsMod.dirSize(join(root, 'dst'))).toBe(5)
  })
})

describe('adapters/archive', () => {
  it('round-trips a zip with deflate and verifies SHA-256', () => {
    const root = scratch()
    const zip = join(root, 'out.zip')
    archiveMod.createZip([
      { name: 'top/hello.txt', data: Buffer.from('hello zip') },
      { name: 'top/nested/deep.txt', data: Buffer.from('deep') },
    ], zip)
    const digest = archiveMod.sha256File(zip)
    expect(archiveMod.verifySha256(zip, digest).ok).toBe(true)
    expect(archiveMod.verifySha256(zip, '0'.repeat(64)).ok).toBe(false)
    const dest = join(root, 'extract')
    const result = archiveMod.extractZip(zip, dest)
    expect(result.count).toBe(2)
    expect(readFileSync(join(dest, 'top', 'hello.txt'), 'utf8')).toBe('hello zip')
    expect(readFileSync(join(dest, 'top', 'nested', 'deep.txt'), 'utf8')).toBe('deep')
    expect(archiveMod.safeEntryName('a/./b.txt')).toBe('a/b.txt')
    expect(() => archiveMod.safeEntryName('../evil')).toThrow(/escapes/)
    expect(() => archiveMod.safeEntryName('/abs')).toThrow(/absolute/)
  })
})

describe('adapters/lock', () => {
  it('excludes a live holder, reclaims a stale lock, and matches nonce on release', () => {
    const root = scratch()
    const lockPath = join(root, '.update.lock')
    const first = lockMod.acquireLock(lockPath, { host: 'h', pid: 10, now: 1000, isPidAlive: (pid: number) => pid === 10 })
    expect(first.ok).toBe(true)
    expect(first.owner).toMatchObject({ pid: 10, host: 'h' })
    expect(typeof first.owner.nonce).toBe('string')
    expect(typeof first.owner.startedAt).toBe('string')
    const second = lockMod.acquireLock(lockPath, { host: 'h', pid: 11, now: 1001, isPidAlive: (pid: number) => pid === 10 })
    expect(second.ok).toBe(false)
    expect(second.busy).toBe(true)
    expect(second.holder.pid).toBe(10)
    // Owner died: reclaim succeeds and reports reclaimed.
    const third = lockMod.acquireLock(lockPath, { host: 'h', pid: 11, now: 1002, isPidAlive: () => false })
    expect(third.ok).toBe(true)
    expect(third.reclaimed).toBe(true)
    // Releasing with the stale owner's nonce must not remove the new lock.
    expect(lockMod.releaseLock(lockPath, first.owner)).toBe(false)
    expect(lockMod.releaseLock(lockPath, third.owner)).toBe(true)
    expect(existsSync(lockPath)).toBe(false)
  })
})

describe('adapters/service', () => {
  it('builds deterministic Windows Scheduled Task plans and stop/tree-kill plans', () => {
    const task = serviceAdapter.defaultTaskName('C:\\Users\\A\\AppData\\Local\\dsh')
    expect(task).toBe(serviceAdapter.defaultTaskName('c:/users/a/appdata/local/dsh/'))
    expect(task.startsWith('dsh-web-')).toBe(true)
    const root = scratch()
    const plan = serviceAdapter.installTaskPlan({
      node: 'C:\\dsh\\runtime\\node\\24.22.3\\node.exe',
      supervisorScript: 'C:\\dsh\\bin\\dsh-supervisor.mjs',
      prefix: 'C:\\dsh',
      dshHome: 'C:\\Users\\a\\.dsh',
      port: 3080,
      task,
      userId: 'HOST\\adam',
      tmpDir: root,
    })
    expect(plan.command).toBe('schtasks.exe')
    expect(plan.args).toContain('/Create')
    expect(plan.args).toContain('/XML')
    expect(plan.args).toContain('/F')
    expect(plan.args).toContain(task)
    expect(plan.args).not.toContain('/TR')
    expect(existsSync(plan.xmlPath)).toBe(true)
    const xml = readFileSync(plan.xmlPath, 'utf16le')
    expect(xml).toContain('<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>')
    expect(xml).toContain('<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>')
    expect(xml).toContain('<Priority>4</Priority>')
    expect(xml).toContain('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>')
    expect(xml).toContain('<RunLevel>LeastPrivilege</RunLevel>')
    expect(xml).toContain('<LogonType>InteractiveToken</LogonType>')
    expect(xml).toContain('<LogonTrigger>')
    expect(xml).toContain('<UserId>HOST\\adam</UserId>')
    expect(xml).toContain('<Command>wscript.exe</Command>')
    expect(xml).toContain('//B //Nologo')
    expect(xml).toContain('dsh-supervisor.vbs')
    expect(xml).not.toContain('dsh-supervisor.mjs')
    expect(xml).toContain('--prefix')
    plan.cleanup()
    expect(existsSync(plan.xmlPath)).toBe(false)
    expect(serviceAdapter.stopTreePlan(77)).toMatchObject({ command: 'taskkill.exe', args: ['/PID', '77', '/T', '/F'] })
    expect(serviceAdapter.deleteTaskPlan(task).args).toEqual(['/Delete', '/TN', task, '/F'])
  })

  it('names the task user by SID, because USERDOMAIN can be a workgroup Windows cannot resolve', () => {
    const sid = 'S-1-5-21-3210070894-3025387806-754611435-1002'
    const whoami = (stdout: string, status = 0) => () => ({ status, stdout, stderr: '' })
    const base = { platform: 'win32', username: 'adam', userDomain: 'WORKGROUP', computerName: 'SERVER1' }
    expect(serviceAdapter.taskUserId({ ...base, whoami: whoami(`"server1\\adam","${sid}"\r\n`) })).toBe(sid)
    // Without a SID, a local account is qualified by the computer, never by the workgroup.
    expect(serviceAdapter.taskUserId({ ...base, whoami: whoami('', 1) })).toBe('SERVER1\\adam')
    expect(serviceAdapter.taskUserId({ ...base, userDomain: 'CORP', userDnsDomain: 'corp.example', whoami: whoami('', 1) })).toBe('CORP\\adam')
    expect(serviceAdapter.taskUserId({ ...base, userId: 'HOST\\adam', whoami: whoami(`"x","${sid}"`) })).toBe('HOST\\adam')
  })

  it('reports why Windows refused the Scheduled Task', () => {
    const root = scratch()
    const adapter = serviceAdapter.createWindowsService({
      platform: 'win32', node: 'C:\\node\\node.exe', prefix: join(root, 'prefix'), dshHome: join(root, 'home'), port: 3080,
      supervisorScript: 'C:\\prefix\\bin\\dsh-supervisor.mjs', tmpDir: root, userId: 'HOST\\adam',
      run: () => ({ ok: false, status: 1, stdout: '', stderr: 'ERROR: No mapping between account names\r\n(9,32):UserId:' }),
    })
    const installed = adapter.install({ noStart: true })
    expect(installed.ok).toBe(false)
    expect(installed.error).toBe('ERROR: No mapping between account names (9,32):UserId:')
  })

  it('escapes user names, paths and XML special characters in the task XML', () => {
    const xml = serviceAdapter.renderTaskXml({
      task: 'dsh-web-test',
      command: 'wscript.exe',
      args: ['//B', '//Nologo', 'C:\\Program Files\\A & B\\dsh-supervisor.vbs', '--prefix', 'C:\\Users\\José <x>\\dsh', '--dsh-home', 'C:\\Users\\José & Co\\.dsh'],
      userId: 'DOMAIN\\José & <x>',
      description: 'Enpoi <test> & "quotes"',
    })
    expect(xml).toContain('DOMAIN\\José &amp; &lt;x&gt;')
    expect(xml).toContain('C:\\Program Files\\A &amp; B\\dsh-supervisor.vbs')
    expect(xml).toContain('C:\\Users\\José &lt;x&gt;\\dsh')
    expect(xml).toContain('Enpoi &lt;test&gt; &amp; &quot;quotes&quot;')
    expect(xml).toContain('<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>')
    expect(xml).toContain('<Priority>4</Priority>')
  })

  it('refreshes an existing task with the current XML settings without starting it', () => {
    const root = scratch()
    const prefix = join(root, 'prefix')
    const home = join(root, 'home')
    const calls: Array<{ command?: string; args?: readonly string[] }> = []
    const adapter = serviceAdapter.createWindowsService({
      platform: 'win32', node: 'C:\\node\\node.exe', prefix, dshHome: home, port: 3080,
      supervisorScript: 'C:\\prefix\\bin\\dsh-supervisor.mjs', tmpDir: root, userId: 'HOST\\adam',
      run: (plan: { command?: string; args?: readonly string[] }) => {
        calls.push(plan)
        if (plan.args?.[0] === '/Query') return { ok: true, status: 0, stdout: 'TASK', stderr: '' }
        return { ok: true, status: 0, stdout: '', stderr: '' }
      },
    })
    const refreshed = adapter.ensureTaskSettings()
    expect(refreshed.ok, JSON.stringify(refreshed)).toBe(true)
    expect(refreshed.refreshed).toBe(true)
    expect(calls.some(plan => plan.args?.[0] === '/Create' && plan.args.includes('/XML'))).toBe(true)
    expect(calls.some(plan => plan.args?.[0] === '/Run')).toBe(false)
    const create = calls.find(plan => plan.args?.[0] === '/Create')!
    const xmlPath = create.args?.[create.args.indexOf('/XML') + 1] ?? ''
    expect(existsSync(xmlPath)).toBe(false)
  })

  it('does not create a task for a user who has none and does not start a stopped service on refresh', () => {
    const root = scratch()
    const prefix = join(root, 'prefix')
    const home = join(root, 'home')
    const calls: Array<{ command?: string; args?: readonly string[] }> = []
    const adapter = serviceAdapter.createWindowsService({
      platform: 'win32', node: 'C:\\node\\node.exe', prefix, dshHome: home, port: 3080,
      supervisorScript: 'C:\\prefix\\bin\\dsh-supervisor.mjs', tmpDir: root, userId: 'HOST\\adam',
      run: (plan: { command?: string; args?: readonly string[] }) => {
        calls.push(plan)
        if (plan.args?.[0] === '/Query') return { ok: false, status: 1, stdout: '', stderr: 'not found' }
        return { ok: true, status: 0, stdout: '', stderr: '' }
      },
    })
    const refreshed = adapter.ensureTaskSettings()
    expect(refreshed.ok).toBe(true)
    expect(refreshed.skipped).toBe(true)
    expect(refreshed.refreshed).toBe(false)
    expect(calls.some(plan => plan.args?.[0] === '/Create')).toBe(false)
    expect(calls.some(plan => plan.args?.[0] === '/Run')).toBe(false)
  })

  it('keeps the working task and reports a failed settings refresh', () => {
    const root = scratch()
    const prefix = join(root, 'prefix')
    const home = join(root, 'home')
    const calls: Array<{ command?: string; args?: readonly string[] }> = []
    const adapter = serviceAdapter.createWindowsService({
      platform: 'win32', node: 'C:\\node\\node.exe', prefix, dshHome: home, port: 3080,
      supervisorScript: 'C:\\prefix\\bin\\dsh-supervisor.mjs', tmpDir: root, userId: 'HOST\\adam',
      run: (plan: { command?: string; args?: readonly string[] }) => {
        calls.push(plan)
        if (plan.args?.[0] === '/Query') return { ok: true, status: 0, stdout: 'TASK', stderr: '' }
        if (plan.args?.[0] === '/Create') return { ok: false, status: 1, stdout: '', stderr: 'access denied' }
        return { ok: true, status: 0, stdout: '', stderr: '' }
      },
    })
    const refreshed = adapter.ensureTaskSettings()
    expect(refreshed.ok).toBe(false)
    expect(refreshed.refreshed).toBe(false)
    expect(String(refreshed.error ?? '')).toContain('access denied')
    expect(calls.some(plan => plan.args?.[0] === '/Delete')).toBe(false)
  })

  it('service start refreshes an existing task before starting it', () => {
    const root = scratch()
    const prefix = join(root, 'prefix')
    const home = join(root, 'home')
    mkdirSync(join(home, 'state'), { recursive: true })
    const statePath = serviceAdapter.supervisorStatePath(home)
    const alive = new Set<number>([500])
    const calls: Array<{ command?: string; args?: readonly string[] }> = []
    const adapter = serviceAdapter.createWindowsService({
      platform: 'win32', node: 'C:\\node\\node.exe', prefix, dshHome: home, port: 3080,
      supervisorScript: 'C:\\prefix\\bin\\dsh-supervisor.mjs', tmpDir: root, userId: 'HOST\\adam',
      isPidAlive: (pid: number) => alive.has(pid),
      readCommandLine: (pid: number) => pid === 500
        ? `node C:\\prefix\\bin\\dsh-supervisor.mjs --prefix ${prefix} --dsh-home ${home}`
        : undefined,
      run: (plan: { command?: string; args?: readonly string[] }) => {
        calls.push(plan)
        if (plan.args?.[0] === '/Query') return { ok: true, status: 0, stdout: 'TASK', stderr: '' }
        if (plan.args?.[0] === '/Run') {
          writeFileSync(statePath, JSON.stringify({ schema: 1, pid: 500, status: 'running', generation: 1, childPid: 501, prefix, dshHome: home }))
        }
        return { ok: true, status: 0, stdout: '', stderr: '' }
      },
    })
    const started = adapter.start()
    expect(started.ok, JSON.stringify(started)).toBe(true)
    expect(started.refresh.refreshed).toBe(true)
    const createIndex = calls.findIndex(plan => plan.args?.[0] === '/Create')
    const runIndex = calls.findIndex(plan => plan.args?.[0] === '/Run')
    expect(createIndex).toBeGreaterThanOrEqual(0)
    expect(calls[createIndex]!.args).toContain('/XML')
    expect(runIndex).toBeGreaterThan(createIndex)
  })

  it('cleans lingering supervisors for this exact install and never kills a foreign process', () => {
    const root = scratch()
    const prefix = join(root, 'prefix')
    const home = join(root, 'home')
    const alive = new Set([900, 901, 902])
    const calls: Array<{ command?: string; args?: readonly string[] }> = []
    const result = serviceAdapter.cleanupLingeringSupervisors({
      prefix, dshHome: home,
      exceptPid: 902,
      isPidAlive: (pid: number) => alive.has(pid),
      listProcesses: () => [
        { pid: 900, commandLine: `node C:\\prefix\\bin\\dsh-supervisor.mjs --prefix ${prefix} --dsh-home ${home}` },
        { pid: 901, commandLine: 'node C:\\other\\bin\\dsh-supervisor.mjs --prefix C:\\other --dsh-home C:\\otherhome' },
        { pid: 902, commandLine: `node C:\\prefix\\bin\\dsh-supervisor.mjs --prefix ${prefix} --dsh-home ${home}` },
        { pid: 903, commandLine: 'node C:\\foreign\\server.js' },
      ],
      run: (plan: { command?: string; args?: readonly string[] }) => { calls.push(plan); return { ok: true, status: 0, stdout: '', stderr: '' } },
    })
    expect(result.killed).toEqual([900])
    expect(calls).toEqual([serviceAdapter.stopTreePlan(900)])
  })

  it('leaves the worker supervisor and similarly named installs alone', () => {
    const prefix = 'C:\\Users\\a b\\AppData\\Local\\dsh'
    const home = 'C:\\Users\\a b\\.dsh'
    const line = (p: string, h: string, extra = ''): string =>
      `"C:\\node\\node.exe" "${p}\\bin\\dsh-supervisor.mjs" --prefix "${p}" --dsh-home "${h}"${extra}`
    const clean = (dshHome: string): number[] => serviceAdapter.cleanupLingeringSupervisors({
      prefix, dshHome,
      isPidAlive: () => true,
      listProcesses: () => [
        { pid: 910, commandLine: line(prefix, home) },
        { pid: 911, commandLine: line(prefix, `${home}-worker`, ' --worker') },
        { pid: 912, commandLine: line(`${prefix}-beta`, `${home}-beta`) },
        { pid: 913, commandLine: line(`${prefix} copy`, `${home} copy`) },
        { pid: 914, commandLine: line(prefix, `${home}\\nested`) },
      ],
      run: () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
    }).killed
    expect(clean(home)).toEqual([910])
    expect(clean(`${home}-worker`)).toEqual([911])
  })

  it('creates, starts, stops and uninstalls the Windows Scheduled Task via injected run', () => {
    const root = scratch()
    const prefix = join(root, 'prefix')
    const home = join(root, 'home')
    const calls: Array<{ command?: string; args?: readonly string[] }> = []
    const adapter = serviceAdapter.createWindowsService({
      platform: 'win32',
      node: 'C:\\node\\node.exe',
      prefix,
      dshHome: home,
      port: 3080,
      supervisorScript: 'C:\\prefix\\bin\\dsh-supervisor.mjs',
      run: (plan: { command?: string; args?: readonly string[] }) => {
        calls.push(plan)
        if (plan.args?.includes('/FO') && plan.args?.includes('CSV')) {
          return { ok: true, status: 0, stdout: `"\\${serviceAdapter.defaultTaskName(prefix)}","N/A","Ready"\r\n`, stderr: '' }
        }
        return { ok: true, status: 0, stdout: 'TASK', stderr: '' }
      },
    })
    const installed = adapter.install()
    expect(installed.ok).toBe(true)
    expect(calls[0]!.args).toContain('/Create')
    expect(calls[1]!.args).toEqual(['/Run', '/TN', adapter.task])
    adapter.uninstall()
    expect(calls.at(-1)!.args).toEqual(['/Delete', '/TN', adapter.task, '/F'])
  })

  it('provides Linux/macOS delegation stubs', () => {
    const stub = serviceAdapter.createServiceAdapter({ platform: 'linux' })
    expect(stub.supported).toBe(false)
    expect(stub.manager).toBe('systemd')
    expect(stub.start()).toMatchObject({ ok: false, delegated: true, via: 'systemd' })
    expect(serviceAdapter.createServiceAdapter({ platform: 'darwin' }).manager).toBe('launchd')
  })

  it('stop waits for the supervisor to drain and exit, then cleans the stop file and state', () => {
    const root = scratch()
    const prefix = join(root, 'prefix')
    const home = join(root, 'home')
    mkdirSync(join(home, 'state'), { recursive: true })
    const statePath = serviceAdapter.supervisorStatePath(home)
    const writeState = (fields: Record<string, unknown> = {}) => writeFileSync(statePath, JSON.stringify({
      schema: 1, pid: 77, status: 'running', generation: 3, childPid: 88,
      prefix, dshHome: home, startedAt: '2026-01-01T00:00:00.000Z', ...fields,
    }))
    writeState()
    let clock = 1_000_000
    const alive = new Set([77])
    const calls: Array<{ command?: string; args?: readonly string[] }> = []
    const adapter = serviceAdapter.createWindowsService({
      platform: 'win32', node: 'node', prefix, dshHome: home, port: 3080,
      supervisorScript: join(prefix, 'bin', 'dsh-supervisor.mjs'),
      now: () => clock,
      sleep: (ms: number) => {
        clock += ms
        if (clock >= 1_002_000) { alive.delete(77); writeState({ status: 'stopped', childPid: null }) }
      },
      isPidAlive: (pid: number) => alive.has(pid),
      readCommandLine: (pid: number) => pid === 77
        ? `node ${join(prefix, 'bin', 'dsh-supervisor.mjs')} --prefix ${prefix} --dsh-home ${home}`
        : undefined,
      run: (plan: { command?: string; args?: readonly string[] }) => { calls.push(plan); return { ok: true, status: 0, stdout: '', stderr: '' } },
    })
    const result = adapter.stop()
    expect(result.ok).toBe(true)
    expect(existsSync(serviceAdapter.stopRequestPath(home))).toBe(false)
    expect(JSON.parse(readFileSync(statePath, 'utf8')).status).toBe('stopped')
    expect(calls.some(plan => plan.command === 'taskkill.exe')).toBe(false)
  })

  it('stop waits past the 15s drain bound before the tree-kill fallback', () => {
    const root = scratch()
    const prefix = join(root, 'prefix')
    const home = join(root, 'home')
    mkdirSync(join(home, 'state'), { recursive: true })
    const statePath = serviceAdapter.supervisorStatePath(home)
    writeFileSync(statePath, JSON.stringify({
      schema: 1, pid: 77, status: 'running', generation: 1, childPid: 88, prefix, dshHome: home,
    }))
    let clock = 1_000_000
    const calls: Array<{ command?: string; args?: readonly string[] }> = []
    const adapter = serviceAdapter.createWindowsService({
      platform: 'win32', node: 'node', prefix, dshHome: home, port: 3080,
      supervisorScript: join(prefix, 'bin', 'dsh-supervisor.mjs'),
      now: () => clock,
      sleep: (ms: number) => { clock += ms },
      isPidAlive: () => true,
      readCommandLine: () => `node ${join(prefix, 'bin', 'dsh-supervisor.mjs')} --prefix ${prefix} --dsh-home ${home}`,
      run: (plan: { command?: string; args?: readonly string[] }) => { calls.push(plan); return { ok: true, status: 0, stdout: '', stderr: '' } },
    })
    const result = adapter.stop()
    expect(result.ok).toBe(false)
    expect(result.stillRunning).toBe(true)
    expect(clock - 1_000_000).toBeGreaterThanOrEqual(20_000)
    expect(calls.filter(plan => plan.command === 'taskkill.exe')).toHaveLength(1)
    expect(existsSync(serviceAdapter.stopRequestPath(home))).toBe(false)
    expect(JSON.parse(readFileSync(statePath, 'utf8')).status).toBe('running')
  })

  it('stop never kills a live pid whose command line is not our supervisor', () => {
    const root = scratch()
    const prefix = join(root, 'prefix')
    const home = join(root, 'home')
    mkdirSync(join(home, 'state'), { recursive: true })
    const statePath = serviceAdapter.supervisorStatePath(home)
    writeFileSync(statePath, JSON.stringify({
      schema: 1, pid: 77, status: 'running', generation: 1, childPid: 88, prefix, dshHome: home,
    }))
    const calls: Array<{ command?: string; args?: readonly string[] }> = []
    const adapter = serviceAdapter.createWindowsService({
      platform: 'win32', node: 'node', prefix, dshHome: home, port: 3080,
      supervisorScript: join(prefix, 'bin', 'dsh-supervisor.mjs'),
      isPidAlive: () => true,
      readCommandLine: () => 'node C:\\other\\server.js',
      run: (plan: { command?: string; args?: readonly string[] }) => { calls.push(plan); return { ok: true, status: 0, stdout: '', stderr: '' } },
    })
    const result = adapter.stop()
    expect(result.ok).toBe(true)
    expect(calls.some(plan => plan.command === 'taskkill.exe')).toBe(false)
    expect(existsSync(serviceAdapter.stopRequestPath(home))).toBe(false)
    expect(JSON.parse(readFileSync(statePath, 'utf8')).status).toBe('stopped')
  })

  it('restart clears stale control files and starts the task when the recorded pid is dead', () => {
    const root = scratch()
    const prefix = join(root, 'prefix')
    const home = join(root, 'home')
    mkdirSync(join(home, 'state'), { recursive: true })
    const statePath = serviceAdapter.supervisorStatePath(home)
    writeFileSync(statePath, JSON.stringify({
      schema: 1, pid: 99, status: 'running', generation: 1, childPid: 100, prefix, dshHome: home,
    }))
    writeFileSync(serviceAdapter.stopRequestPath(home), '{}')
    writeFileSync(serviceAdapter.restartRequestPath(home), '{}')
    writeFileSync(serviceAdapter.drainRequestPath(home), '{}')
    writeFileSync(serviceAdapter.drainDonePath(home), '{}')
    let clock = 1_000_000
    const alive = new Set<number>([500])
    const calls: Array<{ command?: string; args?: readonly string[] }> = []
    const adapter = serviceAdapter.createWindowsService({
      platform: 'win32', node: 'node', prefix, dshHome: home, port: 3080,
      supervisorScript: join(prefix, 'bin', 'dsh-supervisor.mjs'),
      now: () => clock,
      sleep: (ms: number) => { clock += ms },
      isPidAlive: (pid: number) => alive.has(pid),
      readCommandLine: (pid: number) => pid === 500
        ? `node ${join(prefix, 'bin', 'dsh-supervisor.mjs')} --prefix ${prefix} --dsh-home ${home}`
        : undefined,
      run: (plan: { command?: string; args?: readonly string[] }) => {
        calls.push(plan)
        if (plan.args?.[0] === '/Query') return { ok: true, status: 0, stdout: 'TASK', stderr: '' }
        if (plan.args?.[0] === '/Run') {
          writeFileSync(statePath, JSON.stringify({ schema: 1, pid: 500, status: 'running', generation: 1, childPid: 600, prefix, dshHome: home }))
        }
        return { ok: true, status: 0, stdout: '', stderr: '' }
      },
    })
    const result = adapter.restart()
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(calls.some(plan => plan.command === 'schtasks.exe' && plan.args?.[0] === '/Run')).toBe(true)
    for (const file of [
      serviceAdapter.stopRequestPath(home), serviceAdapter.restartRequestPath(home),
      serviceAdapter.drainRequestPath(home), serviceAdapter.drainDonePath(home),
    ]) expect(existsSync(file), file).toBe(false)
    expect(JSON.parse(readFileSync(statePath, 'utf8')).pid).toBe(500)
  })

  it('restart uses the hidden supervisor spawn when no Scheduled Task exists', () => {
    const root = scratch()
    const prefix = join(root, 'prefix')
    const home = join(root, 'home')
    mkdirSync(join(home, 'state'), { recursive: true })
    const statePath = serviceAdapter.supervisorStatePath(home)
    const spawned: Array<{ command?: string; args?: readonly string[] }> = []
    const alive = new Set<number>([700])
    const adapter = serviceAdapter.createWindowsService({
      platform: 'win32', node: 'node', prefix, dshHome: home, port: 3080,
      supervisorScript: join(prefix, 'bin', 'dsh-supervisor.mjs'),
      sleep: () => {},
      isPidAlive: (pid: number) => alive.has(pid),
      readCommandLine: (pid: number) => pid === 700
        ? `node ${join(prefix, 'bin', 'dsh-supervisor.mjs')} --prefix ${prefix} --dsh-home ${home}`
        : undefined,
      run: (plan: { command?: string; args?: readonly string[] }) => {
        if (plan.args?.[0] === '/Query') return { ok: false, status: 1, stdout: '', stderr: 'not found' }
        return { ok: true, status: 0, stdout: '', stderr: '' }
      },
      spawnImpl: (command: string, args: readonly string[]) => {
        spawned.push({ command, args })
        writeFileSync(statePath, JSON.stringify({ schema: 1, pid: 700, status: 'running', generation: 1, childPid: 701, prefix, dshHome: home }))
        return { pid: 700, unref: () => {} }
      },
    })
    const result = adapter.restart()
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.args).toContain('--prefix')
    expect(spawned[0]!.args).toContain(prefix)
    expect(JSON.parse(readFileSync(statePath, 'utf8')).pid).toBe(700)
  })

  it('restart confirms a live supervisor restart and fails clearly when it is not confirmed', () => {
    const root = scratch()
    const prefix = join(root, 'prefix')
    const home = join(root, 'home')
    mkdirSync(join(home, 'state'), { recursive: true })
    const statePath = serviceAdapter.supervisorStatePath(home)
    writeFileSync(statePath, JSON.stringify({
      schema: 1, pid: 200, status: 'running', generation: 1, childPid: 201, prefix, dshHome: home,
    }))
    let clock = 1_000_000
    let bump = true
    const adapter = serviceAdapter.createWindowsService({
      platform: 'win32', node: 'node', prefix, dshHome: home, port: 3080,
      supervisorScript: join(prefix, 'bin', 'dsh-supervisor.mjs'),
      now: () => clock,
      sleep: (ms: number) => {
        clock += ms
        if (bump) {
          rmSync(serviceAdapter.restartRequestPath(home), { force: true })
          writeFileSync(statePath, JSON.stringify({ schema: 1, pid: 200, status: 'running', generation: 2, childPid: 202, prefix, dshHome: home }))
        }
      },
      isPidAlive: () => true,
      readCommandLine: () => `node ${join(prefix, 'bin', 'dsh-supervisor.mjs')} --prefix ${prefix} --dsh-home ${home}`,
      run: () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
    })
    const confirmed = adapter.restart()
    expect(confirmed.ok).toBe(true)
    expect(existsSync(serviceAdapter.restartRequestPath(home))).toBe(false)
    writeFileSync(statePath, JSON.stringify({ schema: 1, pid: 200, status: 'running', generation: 2, childPid: 202, prefix, dshHome: home }))
    bump = false
    const unconfirmed = adapter.restart()
    expect(unconfirmed.ok).toBe(false)
    expect(String(unconfirmed.error ?? unconfirmed.message)).toMatch(/not confirmed/i)
  })

  it.runIf(process.platform === 'win32')('reads real Windows command lines within the lookup limit', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'lookup-marker'], { stdio: 'ignore' })
    try {
      await new Promise<void>((resolve) => { child.once('spawn', () => { resolve() }) })
      expect(serviceAdapter.defaultReadCommandLine(child.pid as number)).toContain('lookup-marker')
      const listed = serviceAdapter.defaultListProcesses() as Array<{ pid: number; commandLine: string }>
      expect(listed.find(row => row.pid === child.pid)?.commandLine).toContain('lookup-marker')
    } finally {
      child.kill('SIGKILL')
    }
  }, 60_000)

  describe('a live recorded supervisor whose command line cannot be read', () => {
    const unreadable = (options: { onSleep?: (home: string, statePath: string, alive: Set<number>) => void } = {}) => {
      const root = scratch()
      const prefix = join(root, 'prefix')
      const home = join(root, 'home')
      mkdirSync(join(home, 'state'), { recursive: true })
      const statePath = serviceAdapter.supervisorStatePath(home)
      const state = { schema: 1, pid: 77, status: 'running', generation: 1, childPid: 88, prefix, dshHome: home }
      writeFileSync(statePath, JSON.stringify(state))
      const alive = new Set([77])
      const calls: Array<{ command?: string; args?: readonly string[] }> = []
      let clock = 1_000_000
      const adapter = serviceAdapter.createWindowsService({
        platform: 'win32', node: 'node', prefix, dshHome: home, port: 3080,
        supervisorScript: join(prefix, 'bin', 'dsh-supervisor.mjs'),
        now: () => clock,
        sleep: (ms: number) => { clock += ms; options.onSleep?.(home, statePath, alive) },
        isPidAlive: (pid: number) => alive.has(pid),
        readCommandLine: () => undefined,
        listProcesses: () => [],
        run: (plan: { command?: string; args?: readonly string[] }) => { calls.push(plan); return { ok: true, status: 0, stdout: 'TASK', stderr: '' } },
      })
      return { adapter, calls, state, statePath, home }
    }

    it('is reported as running, so an update restarts it', () => {
      const { adapter } = unreadable()
      expect(adapter.status()).toMatchObject({ running: true, stale: false })
    })

    it('is asked to stop and waited for', () => {
      let asked = false
      const { adapter, calls } = unreadable({
        onSleep: (home, _statePath, alive) => {
          if (!existsSync(serviceAdapter.stopRequestPath(home))) return
          asked = true
          alive.delete(77)
        },
      })
      expect(adapter.stop().ok).toBe(true)
      expect(asked).toBe(true)
      expect(calls.some(plan => plan.command === 'taskkill.exe')).toBe(false)
    })

    it('is never killed when it ignores the stop request', () => {
      const { adapter, calls } = unreadable()
      adapter.stop()
      expect(calls.some(plan => plan.command === 'taskkill.exe')).toBe(false)
    })

    it('restarts through its request file instead of a second supervisor', () => {
      const { adapter, calls } = unreadable({
        onSleep: (home, statePath) => {
          const request = serviceAdapter.restartRequestPath(home)
          if (!existsSync(request)) return
          rmSync(request)
          writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, 'utf8')), generation: 2, childPid: 89 }))
        },
      })
      expect(adapter.restart().ok).toBe(true)
      expect(calls.some(plan => plan.args?.[0] === '/Run')).toBe(false)
    })
  })

  it('status reports a dead or foreign recorded pid as not running', () => {
    const root = scratch()
    const prefix = join(root, 'prefix')
    const home = join(root, 'home')
    mkdirSync(join(home, 'state'), { recursive: true })
    const statePath = serviceAdapter.supervisorStatePath(home)
    const alive = new Set<number>()
    const adapter = serviceAdapter.createWindowsService({
      platform: 'win32', node: 'node', prefix, dshHome: home, port: 3080,
      supervisorScript: join(prefix, 'bin', 'dsh-supervisor.mjs'),
      isPidAlive: (pid: number) => alive.has(pid),
      readCommandLine: (pid: number) => pid === 300
        ? `node ${join(prefix, 'bin', 'dsh-supervisor.mjs')} --prefix ${prefix} --dsh-home ${home}`
        : 'node C:\\foreign\\other.js',
      run: () => ({ ok: true, status: 0, stdout: 'TASK', stderr: '' }),
    })
    writeFileSync(statePath, JSON.stringify({ schema: 1, pid: 99, status: 'running', generation: 1, childPid: 100, prefix, dshHome: home }))
    const dead = adapter.status()
    expect(dead.running).toBe(false)
    expect(dead.ok).toBe(false)
    expect(dead.stdout).toMatch(/not running|stale/i)
    alive.add(98)
    writeFileSync(statePath, JSON.stringify({ schema: 1, pid: 98, status: 'running', generation: 1, childPid: 100, prefix, dshHome: home }))
    expect(adapter.status().running).toBe(false)
    alive.add(300)
    writeFileSync(statePath, JSON.stringify({ schema: 1, pid: 300, status: 'running', generation: 2, childPid: 301, prefix, dshHome: home }))
    const live = adapter.status()
    expect(live.running).toBe(true)
    expect(live.ok).toBe(true)
  })
})

describe('adapters/net', () => {
  it('probes a real local HTTP server and builds firewall plans', async () => {
    const { createServer } = await import('node:http')
    const server = createServer((request, response) => {
      response.statusCode = request.url === '/health' ? 200 : 500
      response.end('ok')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    try {
      expect(await netMod.httpHealth(`http://127.0.0.1:${address.port}/health`)).toBe(true)
      expect(await netMod.httpHealth(`http://127.0.0.1:${address.port}/other`)).toBe(false)
      expect(await netMod.isPortFree(address.port)).toBe(false)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
    const add = netMod.firewallRulePlan('add', { port: 3080 })
    expect(add.command).toBe('netsh.exe')
    expect(add.args).toContain('localport=3080')
    expect(netMod.firewallRulePlan('add', { port: 3080, platform: 'linux' })).toBeNull()
  })

  it('replaces firewall rules only for the bundled runtime and keeps public networks closed', () => {
    const calls: string[] = []
    const run = (plan: { args: string[] }): { ok: boolean } => { calls.push(plan.args.join(' ')); return { ok: true } }
    const prefix = 'C:\\Users\\a\\AppData\\Local\\dsh'
    const node = 'c:\\users\\a\\appdata\\local\\dsh\\runtime\\node\\24\\node.exe'
    expect(netMod.ensureFirewallAccess({ platform: 'win32', prefix, node, port: 3080, run })).toMatchObject({ ok: true })
    expect(calls).toHaveLength(3)
    expect(calls[1]).toContain(`name=all dir=in program=${node}`)
    expect(calls[2]).toContain('profile=private,domain')
    expect(calls[2]).not.toContain('public')
    calls.length = 0
    netMod.ensureFirewallAccess({ platform: 'win32', prefix, node: 'C:\\Program Files\\nodejs\\node.exe', port: 3080, run })
    netMod.ensureFirewallAccess({ platform: 'linux', prefix, node, port: 3080, run })
    expect(calls).toEqual([])
    expect(netMod.ensureFirewallAccess({ platform: 'win32', prefix, node, port: 3080, run: () => ({ ok: false }) }))
      .toMatchObject({ ok: false, message: expect.stringContaining('administrator') })
  })
})

describe('pointer', () => {
  it('writes active.json as truth and keeps a non-fatal compatibility link', () => {
    const root = scratch()
    const prefix = join(root, 'prefix')
    mkdirSync(join(prefix, 'harness', '1.0.0'), { recursive: true })
    mkdirSync(join(prefix, 'harness', '2.0.0'), { recursive: true })
    const switched = pointer.switchActive(prefix, { version: '2.0.0', dir: '2.0.0' }, { platform: process.platform, previousVersion: '1.0.0' })
    expect(switched.pointer).toMatchObject({ schema: 1, version: '2.0.0', dir: '2.0.0' })
    expect(switched.pointer.previous).toMatchObject({ version: '1.0.0' })
    expect(pointer.readActivePointer(prefix).version).toBe('2.0.0')
    expect(pointer.resolveActiveTree(prefix)).toMatchObject({ version: '2.0.0', source: 'active.json' })
    if (!isWin) expect(readlinkSync(join(prefix, 'harness', 'current'))).toBe('2.0.0')
    // Link failure is never fatal; active.json remains authoritative.
    const failed = pointer.switchActive(prefix, { version: '1.0.0', dir: '1.0.0' }, {
      platform: 'win32',
      fs: { ...fsMod.fs, symlinkSync: () => { throw new Error('EPERM') }, rmSync: fsMod.fs.rmSync, renameSync: fsMod.fs.renameSync, mkdirSync: fsMod.fs.mkdirSync },
    })
    expect(failed.link.updated).toBe(false)
    expect(pointer.readActivePointer(prefix).version).toBe('1.0.0')
  })

  it('falls back to the legacy harness/current link and migrates it', () => {
    if (isWin) return // creating symlinks/junctions is exercised by the Windows CI lane's install
    const root = scratch()
    const prefix = join(root, 'prefix')
    mkdirSync(join(prefix, 'harness', '0.9.0'), { recursive: true })
    symlinkSync('0.9.0', join(prefix, 'harness', 'current'), 'dir')
    const resolved = pointer.resolveActiveTree(prefix)
    expect(resolved).toMatchObject({ version: '0.9.0', source: 'current' })
    const migrated = pointer.migrateLegacyPointer(prefix)
    expect(migrated.version).toBe('0.9.0')
    expect(pointer.resolveActiveTree(prefix).source).toBe('active.json')
  })
})

describe('shims', () => {
  it('emits dsh.cmd/ds.cmd/enpoi.cmd/dsh-peer.cmd (no unsigned dsh.ps1) plus a dynamic launcher', () => {
    const root = scratch()
    const binDir = join(root, 'bin')
    const prefix = join(root, 'prefix')
    mkdirSync(binDir, { recursive: true })
    writeFileSync(join(binDir, 'dsh.ps1'), shims.renderPs1Shim())
    const emitted = shims.emitShims(binDir, prefix)
    expect(emitted.files.map((file: string) => file.split(/[\\/]/).pop()).sort()).toEqual([
      'ds.cmd', 'dsh-launch.mjs', 'dsh-peer.cmd', 'dsh-supervisor.mjs', 'dsh-supervisor.vbs', 'dsh.cmd', 'enpoi.cmd',
    ])
    expect(existsSync(join(binDir, 'dsh.ps1'))).toBe(false)
    const cmd = readFileSync(join(binDir, 'dsh.cmd'), 'utf8')
    expect(cmd).toContain('\r\n')
    expect(cmd).toContain('dsh-launch.mjs')
    expect(cmd).toContain('runtime\\node\\current\\node.exe')
    expect(cmd).toContain('if not defined DSH_NODE set "DSH_NODE=node"')
    expect(readFileSync(join(binDir, 'ds.cmd'), 'utf8')).toBe(cmd)
    expect(readFileSync(join(binDir, 'enpoi.cmd'), 'utf8')).toContain(' tui')
    expect(readFileSync(join(binDir, 'dsh-peer.cmd'), 'utf8')).toContain(' --peer')
    const launcher = readFileSync(join(binDir, 'dsh-launch.mjs'), 'utf8')
    expect(launcher).toContain('active.json')
    expect(launcher).toContain('scripts", "lifecycle", "cli.mjs')
    // No version is hardcoded in any shim: switching versions cannot break them.
    expect(cmd).not.toMatch(/\d+\.\d+\.\d+-enpoi/)
    expect(launcher).not.toMatch(/\d+\.\d+\.\d+-enpoi/)
    const vbs = readFileSync(join(binDir, 'dsh-supervisor.vbs'), 'utf8')
    expect(vbs).toContain('Generated by dsh lifecycle engine')
    expect(vbs).toContain('runtime\\node\\current\\node.exe')
    expect(vbs).toContain('dsh-supervisor.mjs')
    expect(vbs).toContain(', 0, False')
    expect(shims.SHIM_FILES).toContain('dsh-supervisor.vbs')
  })

  it('removeShims keeps foreign files (including ds.cmd and dsh.ps1) but removes generated shims', () => {
    const root = scratch()
    const binDir = join(root, 'bin')
    const prefix = join(root, 'prefix')
    shims.emitShims(binDir, prefix)
    writeFileSync(join(binDir, 'dsh-launch.mjs'), 'foreign launcher\n')
    writeFileSync(join(binDir, 'dsh-supervisor.vbs'), 'foreign vbs\n')
    writeFileSync(join(binDir, 'ds.cmd'), '@echo off\r\necho mine\r\n')
    writeFileSync(join(binDir, 'dsh.ps1'), '# my own script\n')
    const removed = shims.removeShims(binDir)
    expect(removed.some((file: string) => file.endsWith('dsh-supervisor.vbs'))).toBe(false)
    expect(existsSync(join(binDir, 'dsh-supervisor.vbs'))).toBe(true)
    expect(existsSync(join(binDir, 'dsh-launch.mjs'))).toBe(true)
    expect(existsSync(join(binDir, 'ds.cmd'))).toBe(true)
    expect(existsSync(join(binDir, 'dsh.ps1'))).toBe(true)
    expect(existsSync(join(binDir, 'dsh.cmd'))).toBe(false)
    expect(existsSync(join(binDir, 'enpoi.cmd'))).toBe(false)
  })

  it('removeShims removes older-release cmd shims (leading-space tui/--peer) and legacy dsh.ps1', () => {
    const root = scratch()
    const binDir = join(root, 'bin')
    mkdirSync(binDir, { recursive: true })
    writeFileSync(join(binDir, 'dsh.cmd'), shims.renderLegacyCmdShim())
    writeFileSync(join(binDir, 'ds.cmd'), shims.renderLegacyCmdShim())
    writeFileSync(join(binDir, 'enpoi.cmd'), shims.renderLegacyCmdShim(' tui'))
    writeFileSync(join(binDir, 'dsh-peer.cmd'), shims.renderLegacyCmdShim(' --peer'))
    writeFileSync(join(binDir, 'dsh.ps1'), shims.renderPs1Shim())
    const removed = shims.removeShims(binDir)
    expect(removed.map((file: string) => file.split(/[\\/]/).pop()).sort()).toEqual(['ds.cmd', 'dsh-peer.cmd', 'dsh.cmd', 'dsh.ps1', 'enpoi.cmd'])
  })

  it('cmd shims survive being deleted or replaced while cmd.exe still reads them', () => {
    // Deleted while running: the batch context ends before Node starts, on the last line.
    for (const extra of ['', 'tui', '--peer']) {
      const lines = shims.renderCmdShim(extra).split('\r\n')
      expect(lines.at(-1)).toBe('')
      expect(lines.at(-2)).toMatch(/^\(goto\) 2>nul & "%DSH_NODE%" /)
    }
    // Replaced while an older shim runs: cmd.exe resumes at the old byte offset.
    for (const [old, now] of [['', ''], ['tui', 'tui'], [' tui', 'tui'], ['--peer', '--peer'], [' --peer', '--peer']] as const) {
      const legacy = shims.renderLegacyCmdShim(old)
      const resumed = shims.renderCmdShim(now).slice(legacy.indexOf('exit /b %ERRORLEVEL%'))
      expect(resumed.split('\r\n')[0]!.trim(), `${old} -> ${now}`).toBe('exit /b %ERRORLEVEL%')
    }
  })

  it('resolves the active tree dynamically at invocation time', () => {
    const root = scratch()
    const prefix = join(root, 'prefix')
    const binDir = join(prefix, 'bin')
    makeTree(join(prefix, 'harness', '1.0.0'), '1.0.0')
    makeTree(join(prefix, 'harness', '2.0.0'), '2.0.0')
    shims.emitShims(binDir, prefix)
    pointer.writeActivePointer(prefix, { version: '1.0.0', dir: '1.0.0' })
    const run = () => spawnSync(process.execPath, [join(binDir, 'dsh-launch.mjs'), '--version'], { encoding: 'utf8' })
    expect(run().stdout.trim()).toBe('candidate:1.0.0')
    pointer.writeActivePointer(prefix, { version: '2.0.0', dir: '2.0.0' })
    expect(run().stdout.trim()).toBe('candidate:2.0.0')
    // Lifecycle commands resolve the active tree's lifecycle cli.
    mkdirSync(join(prefix, 'harness', '2.0.0', 'scripts', 'lifecycle'), { recursive: true })
    writeFileSync(join(prefix, 'harness', '2.0.0', 'scripts', 'lifecycle', 'cli.mjs'), 'console.log("lifecycle-2")\n')
    expect(spawnSync(process.execPath, [join(binDir, 'dsh-launch.mjs'), 'update', '--check'], { encoding: 'utf8' }).stdout.trim()).toBe('lifecycle-2')
  })
})

describe('tailscale', () => {
  it('discovers tailscale.exe in Program Files, LocalAppData and PATH', () => {
    const env = { ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local', PATH: 'C:\\Tools' }
    const candidates = tailscale.tailscaleExeCandidates({ platform: 'win32', env })
    expect(candidates).toContain('C:\\Program Files\\Tailscale\\tailscale.exe')
    expect(candidates).toContain('C:\\Users\\a\\AppData\\Local\\Tailscale\\tailscale.exe')
    expect(candidates).toContain('C:\\Tools\\tailscale.exe')
    const found = tailscale.locateTailscaleBinary({
      platform: 'win32',
      env,
      exists: (candidate: string) => candidate === 'C:\\Program Files\\Tailscale\\tailscale.exe',
    })
    expect(found).toBe('C:\\Program Files\\Tailscale\\tailscale.exe')
    const fallback = tailscale.locateTailscaleBinary({
      platform: 'win32',
      env,
      exists: (candidate: string) => candidate === 'C:\\Tools\\tailscale.exe',
    })
    expect(fallback).toBe('C:\\Tools\\tailscale.exe')
    const byEnv = tailscale.locateTailscaleBinary({ platform: 'win32', env: { DSH_TAILSCALE_BIN: 'D:\\ts\\tailscale.exe' }, exists: () => false })
    expect(byEnv).toBe('D:\\ts\\tailscale.exe')
    expect(tailscale.locateTailscaleBinary({ platform: 'win32', env: {}, exists: () => false })).toBeUndefined()
  })

  it('constructs tailscale serve/off commands against the configured web port (no socat)', () => {
    const args = tailscale.serveArgs({ httpsPort: 8443, webPort: 4567 })
    expect(args).toEqual(['serve', '--bg', '--https=8443', 'http://127.0.0.1:4567'])
    expect(tailscale.serveArgs({ webPort: 3080 })).toEqual(['serve', '--bg', 'http://127.0.0.1:3080'])
    expect(tailscale.offArgs({ httpsPort: 8443 })).toEqual(['serve', '--https=8443', 'off'])
    const plan = tailscale.servePlan({ binary: 'C:\\Tailscale\\tailscale.exe', httpsPort: 8443, webPort: 4567 })
    expect(plan.command).toBe('C:\\Tailscale\\tailscale.exe')
    expect(plan.args.join(' ')).not.toContain('socat')
    expect(tailscale.configuredWebPort({ webPort: 4000 }, { DSH_WEB_PORT: '4999' })).toBe(4999)
    expect(tailscale.configuredWebPort({ webPort: 4000 }, {})).toBe(4000)
    expect(tailscale.configuredWebPort(undefined, {})).toBe(3080)
    expect(tailscale.trustedHostsFor({ ip: '100.64.0.1', dnsName: 'box.ts.net', httpsPort: 8443, webPort: 4567, shortHost: 'box' }))
      .toContain('box.ts.net:8443')
  })
})

describe('supervisor', () => {
  function supervisorHarness(overrides: Record<string, unknown> = {}) {
    const root = scratch()
    const home = join(root, 'home')
    mkdirSync(join(home, 'state'), { recursive: true })
    let clock = 1_000_000
    let nextPid = 500
    const killed: number[] = []
    const specs = [{ name: 'web', args: ['--profile', 'web'], env: {} }]
    const supervisor = new supervisorMod.Supervisor({
      prefix: join(root, 'prefix'),
      home,
      node: 'node',
      childSpecs: specs,
      platform: 'win32',
      now: () => clock,
      spawnImpl: () => ({ pid: nextPid++ }),
      killImpl: (pid: number) => { killed.push(pid) },
      requestDrain: () => {},
      waitForExit: () => false,
      log: () => {},
      ...overrides,
    })
    return { home, supervisor, advance: (ms: number) => { clock += ms }, killed, getClock: () => clock }
  }

  it('starts the web process in the home folder, not where the Scheduled Task starts', () => {
    const folders: unknown[] = []
    const spawnImpl = (_command: string, _args: readonly string[], options: { readonly cwd?: string }) => {
      folders.push(options.cwd)
      return { pid: 900 }
    }
    supervisorHarness({ spawnImpl }).supervisor.start()
    supervisorHarness({ spawnImpl, cwd: '/elsewhere' }).supervisor.start()
    expect(folders).toEqual([join(homedir(), 'deepseek-harness'), '/elsewhere'])
    // A home where the folder cannot be created still gives a usable start folder.
    const refusing = { mkdirSync: () => { throw new Error('read-only') } }
    expect(supervisorMod.defaultServiceDirectory('/some/home', refusing as never)).toBe('/some/home')
  })

  it('starts generation 1, restarts on restart.request bumping generation, and confirms via identity', () => {
    const { home, supervisor, killed } = supervisorHarness()
    supervisor.start()
    const baseline = supervisorMod.supervisorIdentity(home)
    expect(baseline.generation).toBe(1)
    expect(baseline.status).toBe('running')
    expect(baseline.childPid).toBe(500)
    expect(existsSync(join(supervisor.home, 'state', 'supervisor.json'))).toBe(true)
    serviceAdapter.writeRestartRequest(home, { reason: 'test' })
    expect(supervisor.tick()).toBe('restarted')
    const after = supervisorMod.supervisorIdentity(home)
    expect(after.generation).toBe(2)
    expect(after.childPid).toBe(501)
    expect(killed).toEqual([500])
    expect(supervisorMod.restartConfirmed(baseline, after)).toBe(true)
    expect(supervisorMod.restartConfirmed(baseline, { ...baseline })).toBe(false)
  })

  it('restarts a crashed child with exponential backoff and stops cleanly via the stop control file', () => {
    const { home, supervisor, advance } = supervisorHarness()
    supervisor.start()
    const firstChild = supervisor.children[0]
    supervisor.handleChildExit(firstChild, 1, null)
    expect(supervisor.status).toBe('restarting')
    expect(supervisor.generation).toBe(1)
    expect(supervisor.tick()).toBe('idle') // backoff has not elapsed
    advance(2000)
    expect(supervisor.tick()).toBe('started')
    expect(supervisor.generation).toBe(2)
    expect(supervisorMod.supervisorIdentity(home).generation).toBe(2)
    // Second crash waits twice as long.
    supervisor.handleChildExit(supervisor.children[0], 1, null)
    advance(2000)
    expect(supervisor.tick()).toBe('idle')
    advance(2000)
    expect(supervisor.tick()).toBe('started')
    expect(supervisor.generation).toBe(3)
    serviceAdapter.writeStopRequest(home)
    expect(supervisor.tick()).toBe('stopped')
    expect(supervisor.children).toEqual([])
    expect(supervisorMod.supervisorIdentity(home).status).toBe('stopped')
  })

  it('drains a win32 child first and only falls back to tree kill at the bound', () => {
    const requests: Array<{ pid: number; reason: string }> = []
    const { supervisor, killed } = supervisorHarness({
      requestDrain: (pid: number, reason: string) => { requests.push({ pid, reason }) },
      waitForExit: (pid: number, timeoutMs: number) => {
        expect(timeoutMs).toBe(15_000)
        return pid === 500
      },
    })
    supervisor.start()
    supervisor.restartChild('test-restart')
    expect(requests[0]).toEqual({ pid: 500, reason: 'test-restart' })
    expect(killed).toEqual([])
    expect(supervisor.generation).toBe(2)
    // The new child (501) times out, so stop() falls back to killImpl.
    supervisor.stop()
    expect(requests[1]).toEqual({ pid: 501, reason: 'stop' })
    expect(killed).toEqual([501])
  })

  it('writes state/drain.request with pid, reason, and requestedAt before waiting', () => {
    const seen: Array<Record<string, unknown>> = []
    const { home, supervisor } = supervisorHarness({
      requestDrain: undefined,
      waitForExit: () => {
        seen.push(JSON.parse(readFileSync(join(home, 'state', 'drain.request'), 'utf8')))
        return true
      },
    })
    supervisor.start()
    supervisor.restartChild('test')
    expect(seen[0]).toMatchObject({ pid: 500, reason: 'test' })
    expect(typeof seen[0]?.requestedAt).toBe('string')
  })

  it('waitForDrainExit accepts a matching drain.done or dead pid and times out otherwise', () => {
    const home = scratch()
    mkdirSync(join(home, 'state'), { recursive: true })
    expect(supervisorMod.waitForDrainExit(home, 42, 0, { isPidAlive: () => true })).toBe(false)
    writeFileSync(serviceAdapter.drainDonePath(home), JSON.stringify({ pid: 42, drainedAt: new Date().toISOString() }))
    expect(supervisorMod.waitForDrainExit(home, 42, 0, { isPidAlive: () => true })).toBe(true)
    expect(supervisorMod.waitForDrainExit(home, 43, 0, { isPidAlive: () => true })).toBe(false)
    expect(supervisorMod.waitForDrainExit(home, 43, 0, { isPidAlive: () => false })).toBe(true)
  })

  it('rotates logs by size', () => {
    const root = scratch()
    const file = join(root, 'logs', 'web.log')
    const log = new supervisorMod.RotatingLog(file, { maxBytes: 20, keep: 2 })
    log.write('first line is long')
    log.write('second line is long')
    log.write('third')
    expect(existsSync(file)).toBe(true)
    expect(existsSync(`${file}.1`)).toBe(true)
    expect(readFileSync(file, 'utf8')).toContain('third')
  })

  it('discards control files written before it started, but honors a stop issued during startup', () => {
    const root = scratch()
    const home = join(root, 'home')
    mkdirSync(join(home, 'state'), { recursive: true })
    const startedAt = 10_000
    let clock = startedAt
    const supervisor = new supervisorMod.Supervisor({
      prefix: join(root, 'prefix'),
      home,
      node: 'node',
      childSpecs: [{ name: 'web', args: ['--profile', 'web'], env: {} }],
      platform: 'win32',
      now: () => clock,
      spawnImpl: () => ({ pid: 500 }),
      killImpl: () => {},
      requestDrain: () => {},
      waitForExit: () => true,
      log: () => {},
    })
    supervisor.start()
    serviceAdapter.writeStopRequest(home, { now: startedAt - 5000 })
    serviceAdapter.writeRestartRequest(home, { now: startedAt - 4000 })
    expect(supervisor.tick()).toBe('idle')
    expect(existsSync(serviceAdapter.stopRequestPath(home))).toBe(false)
    expect(existsSync(serviceAdapter.restartRequestPath(home))).toBe(false)
    serviceAdapter.writeStopRequest(home, { now: startedAt + 500 })
    clock = startedAt + 500
    expect(supervisor.tick()).toBe('stopped')
    expect(supervisor.status).toBe('stopped')
  })

  it('clears the polling interval and calls onStopped after a clean stop', async () => {
    const root = scratch()
    const home = join(root, 'home')
    mkdirSync(join(home, 'state'), { recursive: true })
    const clock = 1_000_000
    let resolveStopped: (() => void) | undefined
    const stopped = new Promise<void>((resolve) => { resolveStopped = resolve })
    const supervisor = new supervisorMod.Supervisor({
      prefix: join(root, 'prefix'),
      home,
      node: 'node',
      childSpecs: [{ name: 'web', args: ['--profile', 'web'], env: {} }],
      platform: 'win32',
      now: () => clock,
      spawnImpl: () => ({ pid: 500 }),
      killImpl: () => {},
      requestDrain: () => {},
      waitForExit: () => true,
      pollMs: 10,
      log: () => {},
      onStopped: () => { resolveStopped?.() },
    })
    const handle = supervisor.run()
    serviceAdapter.writeStopRequest(home, { now: 1_001_000 })
    await Promise.race([
      stopped,
      new Promise<void>((_, reject) => { setTimeout(() => reject(new Error('supervisor polling loop did not stop')), 2000) }),
    ])
    expect(supervisor.status).toBe('stopped')
    expect(supervisor.timer).toBeUndefined()
    handle.stop()
  })

  it('resolves the active tree at spawn time so a restart after rollback uses the old version', () => {
    const root = scratch()
    const prefix = join(root, 'prefix')
    const home = join(root, 'home')
    mkdirSync(join(prefix, 'harness'), { recursive: true })
    writeFileSync(join(prefix, 'harness', 'active.json'), JSON.stringify({ version: '1.0.0', dir: '1.0.0' }))
    const first = supervisorMod.resolveSupervisorChildSpecs({ prefix, home, port: 3080, profile: 'web', trustedHosts: [], env: {}, childEnv: {}, workers: [], worker: false })
    expect(first[0].args[0]).toBe(join(prefix, 'harness', '1.0.0', 'apps', 'cli', 'lib', 'bin.js'))
    expect(first[0].env.DSH_WEB_MANAGED).toBe('1')
    expect(first[0].env.DSH_WEB_SUPERVISOR_PID).toBe(String(process.pid))
    writeFileSync(join(prefix, 'harness', 'active.json'), JSON.stringify({ version: '2.0.0', dir: '2.0.0' }))
    const second = supervisorMod.resolveSupervisorChildSpecs({ prefix, home, port: 3080, profile: 'web', trustedHosts: [], env: {}, childEnv: {}, workers: [], worker: false })
    expect(second[0].args[0]).toBe(join(prefix, 'harness', '2.0.0', 'apps', 'cli', 'lib', 'bin.js'))
  })

  it('allows only one supervisor instance per home', () => {
    const root = scratch()
    const home = join(root, 'home')
    const first = supervisorMod.acquireSupervisorInstance(home, { pid: 4242, host: 'test-host', isPidAlive: () => true })
    expect(first.ok).toBe(true)
    const second = supervisorMod.acquireSupervisorInstance(home, { pid: 4243, host: 'test-host', isPidAlive: (pid: number) => pid === 4242 })
    expect(second.ok).toBe(false)
    expect(second.busy).toBe(true)
    supervisorMod.releaseSupervisorInstance(first)
    const third = supervisorMod.acquireSupervisorInstance(home, { pid: 4244, host: 'test-host', isPidAlive: () => false })
    expect(third.ok).toBe(true)
    supervisorMod.releaseSupervisorInstance(third)
  })
})

describe('install lifecycle', () => {
  it('installs a tree on win32: active.json, state, shims, PATH plan, retention', async () => {
    const root = scratch()
    const ctx = makeCtx(root)
    const source = makeTree(join(root, 'release'), '0.2.3-enpoi.2.9')
    const result = await installMod.runInstall(ctx, {
      sourceTree: source,
      channel: 'stable',
      commit: 'abc1234',
      noService: true,
      updatePath: true,
      keepVersions: 1,
      keepFailed: 0,
    })
    expect(result.ok).toBe(true)
    expect(result.version).toBe('0.2.3-enpoi.2.9')
    expect(existsSync(join(ctx.prefix, 'harness', '.staging-4242'))).toBe(false)
    expect(pointer.readActivePointer(ctx.prefix).version).toBe('0.2.3-enpoi.2.9')
    expect(existsSync(join(ctx.prefix, 'harness', '0.2.3-enpoi.2.9', '.dsh-install-complete'))).toBe(true)
    const state = stateMod.readInstallState(ctx.prefix)
    expect(state).toMatchObject({
      schema: 1,
      version: '0.2.3-enpoi.2.9',
      harnessDir: '0.2.3-enpoi.2.9',
      commit: 'abc1234',
      channel: 'stable',
      prefix: ctx.prefix,
      dshHome: ctx.dshHome,
      binDir: ctx.binDir,
      serviceInstall: false,
      platform: 'win32',
      webPort: 3080,
    })
    const plans = ctx.plans as Array<{ command: string; args: string[] }>
    expect(plans.length).toBeGreaterThanOrEqual(1)
    const pathPlan = plans[0]!
    expect(pathPlan.command).toBe('powershell.exe')
    expect(pathPlan.args.join(' ')).toContain(ctx.binDir)
    for (const name of ['dsh.cmd', 'ds.cmd', 'enpoi.cmd', 'dsh-peer.cmd', 'dsh-launch.mjs']) {
      expect(existsSync(join(ctx.binDir, name)), name).toBe(true)
    }
    expect(result.service).toMatchObject({ ok: true, skipped: true })
  })

  it('installs the Scheduled Task service adapter when not --no-service', async () => {
    const root = scratch()
    const ctx = makeCtx(root, { updatePath: false })
    const calls: Array<{ noStart?: boolean }> = []
    const fakeService = {
      supported: true,
      task: 'dsh-web-testtask',
      manager: 'schtasks',
      install: (opts: { noStart?: boolean }) => { calls.push(opts); return { ok: true, task: 'dsh-web-testtask' } },
      stop: () => ({ ok: true }),
      restart: () => ({ ok: true }),
      status: () => ({ ok: true }),
      uninstall: () => ({ ok: true }),
    }
    ctx.service = fakeService
    const source = makeTree(join(root, 'release'), '0.2.3-enpoi.2.10')
    const result = await installMod.runInstall(ctx, { sourceTree: source, noService: false, noPath: true })
    expect(result.ok).toBe(true)
    expect(calls).toEqual([{ noStart: false }])
    const state = stateMod.readInstallState(ctx.prefix)
    expect(state.serviceUnit).toBe('dsh-web-testtask')
    expect(state.serviceInstall).toBe(true)
  })

  it('--dry-run writes nothing', async () => {
    const root = scratch()
    const ctx = makeCtx(root, { dryRun: true })
    const source = makeTree(join(root, 'release'), '0.2.3-enpoi.2.11')
    const result = await installMod.runInstall(ctx, { sourceTree: source, noService: true })
    expect(result.ok).toBe(true)
    expect(result.dryRun).toBe(true)
    expect(result.plan.length).toBeGreaterThan(3)
    expect(existsSync(join(ctx.prefix, 'harness'))).toBe(false)
  })
})

describe('install failure rollback', () => {
  it('switches back to the previous version and restarts it when health fails', async () => {
    const root = scratch()
    const ctx = makeCtx(root, { updatePath: false, noPath: true })
    const calls: string[] = []
    ctx.service = {
      supported: true,
      task: 'dsh-web-test',
      manager: 'schtasks',
      install: () => ({ ok: true, task: 'dsh-web-test' }),
      status: () => ({ ok: true, running: true }),
      stop: () => { calls.push('stop'); return { ok: true } },
      restart: () => { calls.push('restart'); return { ok: true } },
      uninstall: () => ({ ok: true }),
    }
    const source1 = makeTree(join(root, 'release-1'), '1.0.0')
    const first = await installMod.runInstall(ctx, { sourceTree: source1, noService: false, updatePath: false })
    expect(first.ok, JSON.stringify(first)).toBe(true)
    const source2 = makeTree(join(root, 'release-2'), '2.0.0')
    const failed = await installMod.runInstall(ctx, { sourceTree: source2, noService: false, updatePath: false, healthProof: () => false })
    expect(failed.ok).toBe(false)
    expect(failed.rolledBack).toBe(true)
    expect(failed.error).toContain('rolled back to 1.0.0')
    expect(pointer.readActivePointer(ctx.prefix).version).toBe('1.0.0')
    expect(stateMod.readInstallState(ctx.prefix).version).toBe('1.0.0')
    expect(calls).toContain('restart')
  })

  it('switches back when the service install fails after the pointer switch', async () => {
    const root = scratch()
    const ctx = makeCtx(root, { updatePath: false, noPath: true })
    const calls: string[] = []
    let failInstall = false
    ctx.service = {
      supported: true,
      task: 'dsh-web-test',
      manager: 'schtasks',
      install: () => failInstall ? { ok: false, error: 'access denied' } : { ok: true, task: 'dsh-web-test' },
      status: () => ({ ok: true, running: true }),
      stop: () => { calls.push('stop'); return { ok: true } },
      restart: () => { calls.push('restart'); return { ok: true } },
      uninstall: () => ({ ok: true }),
    }
    const source1 = makeTree(join(root, 'release-1'), '1.0.0')
    await installMod.runInstall(ctx, { sourceTree: source1, noService: false, updatePath: false })
    failInstall = true
    const source2 = makeTree(join(root, 'release-2'), '2.0.0')
    const failed = await installMod.runInstall(ctx, { sourceTree: source2, noService: false, updatePath: false })
    expect(failed.ok).toBe(false)
    expect(failed.rolledBack).toBe(true)
    expect(pointer.readActivePointer(ctx.prefix).version).toBe('1.0.0')
    expect(calls).toContain('restart')
  })

  it('keeps the tree and gives one clear next step on a first-install health failure', async () => {
    const root = scratch()
    const ctx = makeCtx(root, { updatePath: false, noPath: true })
    const source = makeTree(join(root, 'release'), '1.0.0')
    const failed = await installMod.runInstall(ctx, { sourceTree: source, noService: true, updatePath: false, healthProof: () => false })
    expect(failed.ok).toBe(false)
    expect(failed.rolledBack).toBeUndefined()
    expect(failed.error).toContain('Next step')
    expect(existsSync(join(ctx.prefix, 'harness', '1.0.0'))).toBe(true)
  })
})

describe('update lifecycle', () => {
  async function installedPrefix(root: string, version = '1.0.0') {
    const ctx = makeCtx(root, { updatePath: false, noPath: true })
    const source = makeTree(join(root, `release-${version}`), version)
    const installed = await installMod.runInstall(ctx, {
      sourceTree: source,
      noService: true,
      updatePath: false,
      keepVersions: 1,
      keepFailed: 0,
    })
    expect(installed.ok).toBe(true)
    return { ctx, source }
  }

  it('switches active.json, prunes old versions at K=1, cleans .cache and failed trees at KEEP_FAILED=0', async () => {
    const root = scratch()
    const { ctx } = await installedPrefix(root, '1.0.0')
    // Seed stale cache + failed tree from an earlier run.
    mkdirSync(join(ctx.prefix, 'harness', '.cache'), { recursive: true })
    writeFileSync(join(ctx.prefix, 'harness', '.cache', 'dsh-harness-0.9.0-linux-x64.tar.gz'), 'stale')
    mkdirSync(join(ctx.prefix, 'harness', '0.8.0.failed-20260101'), { recursive: true })
    const source2 = makeTree(join(root, 'release-2.0.0'), '2.0.0')
    const result = await updateMod.runUpdate(ctx, {
      sourceTree: source2,
      channel: 'stable',
      updatePath: false,
      noPath: true,
      keepVersions: 1,
      keepFailed: 0,
    })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(result.version).toBe('2.0.0')
    expect(pointer.readActivePointer(ctx.prefix).version).toBe('2.0.0')
    expect(pointer.readActivePointer(ctx.prefix).previous).toMatchObject({ version: '1.0.0' })
    expect(stateMod.readInstallState(ctx.prefix).version).toBe('2.0.0')
    // K=1 keeps only the active tree; the previous version is pruned post-health.
    expect(existsSync(join(ctx.prefix, 'harness', '1.0.0'))).toBe(false)
    expect(existsSync(join(ctx.prefix, 'harness', '2.0.0'))).toBe(true)
    expect(result.pruned.versions.removed).toContain('1.0.0')
    // .cache and KEEP_FAILED=0 cleanup.
    expect(existsSync(join(ctx.prefix, 'harness', '.cache', 'dsh-harness-0.9.0-linux-x64.tar.gz'))).toBe(false)
    expect(existsSync(join(ctx.prefix, 'harness', '0.8.0.failed-20260101'))).toBe(false)
    // Run marker terminal phase + staged records cleared.
    expect(stateMod.readUpdateRunMarker(ctx.prefix).phase).toBe('done')
    expect(stateMod.readStagedApply(ctx.prefix)).toBeUndefined()
    expect(stateMod.readStagedApplyBackup(ctx.prefix)).toBeUndefined()
    // Shims updated, lock released.
    expect(existsSync(join(ctx.prefix, 'harness', '.update.lock'))).toBe(false)
  })

  it('writes the update run log the marker logPath names', async () => {
    const root = scratch()
    const { ctx } = await installedPrefix(root, '1.0.0')
    const result = await updateMod.runUpdate(ctx, {
      sourceTree: makeTree(join(root, 'release-2.0.0'), '2.0.0'),
      updatePath: false,
    })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    const marker = stateMod.readUpdateRunMarker(ctx.prefix)
    expect(marker.phase).toBe('done')
    expect(marker.logPath).toBe(join(ctx.prefix, 'logs', 'install.log'))
    expect(existsSync(marker.logPath)).toBe(true)
    const log = readFileSync(marker.logPath, 'utf8')
    expect(log).toContain('verifying')
    expect(log).toContain('done')
  })

  it('keeps the previous tree when K=2 and removes failed trees per DSH_KEEP_FAILED', async () => {
    const root = scratch()
    const { ctx } = await installedPrefix(root, '1.0.0')
    const source2 = makeTree(join(root, 'release-2.0.0'), '2.0.0')
    const result = await updateMod.runUpdate(ctx, { sourceTree: source2, updatePath: false, keepVersions: 2, keepFailed: 1 })
    expect(result.ok).toBe(true)
    expect(existsSync(join(ctx.prefix, 'harness', '1.0.0'))).toBe(true)
    expect(existsSync(join(ctx.prefix, 'harness', '2.0.0'))).toBe(true)
  })

  it('rolls back the pointer and state when the health proof fails, pruning the failed tree by default', async () => {
    const root = scratch()
    const { ctx } = await installedPrefix(root, '1.0.0')
    const source2 = makeTree(join(root, 'release-2.0.0'), '2.0.0')
    const result = await updateMod.runUpdate(ctx, {
      sourceTree: source2,
      updatePath: false,
      keepVersions: 1,
      keepFailed: 0,
      healthProof: () => false,
    })
    expect(result.ok).toBe(false)
    expect(result.rolledBack).toBe(true)
    expect(pointer.readActivePointer(ctx.prefix).version).toBe('1.0.0')
    expect(stateMod.readInstallState(ctx.prefix).version).toBe('1.0.0')
    expect(existsSync(join(ctx.prefix, 'harness', '2.0.0'))).toBe(false)
    expect(existsSync(join(ctx.prefix, 'harness', '1.0.0'))).toBe(true)
    expect(stateMod.readUpdateRunMarker(ctx.prefix).phase).toBe('rolledback')
    expect(stateMod.readStagedApply(ctx.prefix)).toBeUndefined()
    const failedDirs = readdirSafe(join(ctx.prefix, 'harness')).filter(name => name.includes('.failed-'))
    expect(failedDirs).toEqual([])
    // No incomplete rollback marker is left behind on a clean rollback.
    expect(existsSync(join(ctx.prefix, 'harness', '.staged-apply-rollback.json'))).toBe(false)
  })

  it('keeps the failed tree when DSH_KEEP_FAILED=1 on a rollback', async () => {
    const root = scratch()
    const { ctx } = await installedPrefix(root, '1.0.0')
    const source2 = makeTree(join(root, 'release-2.0.0'), '2.0.0')
    const result = await updateMod.runUpdate(ctx, { sourceTree: source2, updatePath: false, keepFailed: 1, healthProof: () => false })
    expect(result.rolledBack).toBe(true)
    const failedDirs = readdirSafe(join(ctx.prefix, 'harness')).filter(name => name.includes('.failed-'))
    expect(failedDirs.length).toBe(1)
    expect(failedDirs[0]).toContain('2.0.0.failed-')
  })

  it('rolls back through a real failed HTTP health probe', async () => {
    const root = scratch()
    const { ctx } = await installedPrefix(root, '1.0.0')
    const source2 = makeTree(join(root, 'release-2.0.0'), '2.0.0')
    const result = await updateMod.runUpdate(ctx, {
      sourceTree: source2,
      updatePath: false,
      healthUrl: 'http://127.0.0.1:1/health',
      healthTimeoutMs: 200,
    })
    expect(result.ok).toBe(false)
    expect(result.rolledBack).toBe(true)
    expect(pointer.readActivePointer(ctx.prefix).version).toBe('1.0.0')
  })

  it('supports two-phase prepare -> apply with the exact six-field staged record', async () => {
    const root = scratch()
    const { ctx } = await installedPrefix(root, '1.0.0')
    const source2 = makeTree(join(root, 'release-2.0.0'), '2.0.0')
    const prepared = await updateMod.runUpdate(ctx, { sourceTree: source2, prepare: true, channel: 'beta', updatePath: false })
    expect(prepared.ok, JSON.stringify(prepared)).toBe(true)
    expect(prepared.prepared).toBe(true)
    const record = stateMod.readStagedApply(ctx.prefix)
    expect(Object.keys(record).sort()).toEqual(['channel', 'prebuilt', 'preparedAt', 'releaseCommit', 'treeDirName', 'version'])
    expect(record).toMatchObject({ version: '2.0.0', treeDirName: '2.0.0', channel: 'beta', prebuilt: true })
    // Prepare never switches.
    expect(pointer.readActivePointer(ctx.prefix).version).toBe('1.0.0')
    expect(existsSync(join(ctx.prefix, 'harness', '.staging-2.0.0'))).toBe(true)
    const backup = stateMod.readStagedApplyBackup(ctx.prefix)
    expect(backup).toMatchObject({ version: '2.0.0', treeDirName: '2.0.0' })
    expect(typeof backup.backupDir).toBe('string')
    expect(Array.isArray(backup.files)).toBe(true)
    const applied = await updateMod.runUpdate(ctx, { apply: true, updatePath: false })
    expect(applied.ok, JSON.stringify(applied)).toBe(true)
    expect(pointer.readActivePointer(ctx.prefix).version).toBe('2.0.0')
    expect(stateMod.readInstallState(ctx.prefix).channel).toBe('beta')
    expect(stateMod.readStagedApply(ctx.prefix)).toBeUndefined()
    // Applying nothing fails cleanly.
    const again = await updateMod.runUpdate(ctx, { apply: true })
    expect(again.ok).toBe(false)
    expect(again.error).toContain('no prepared update')
  })

  it('backs up and restores install-state.json on a failed apply', async () => {
    const root = scratch()
    const { ctx } = await installedPrefix(root, '1.0.0')
    const stateBefore = readFileSync(join(ctx.prefix, 'harness', 'install-state.json'), 'utf8')
    const source2 = makeTree(join(root, 'release-2.0.0'), '2.0.0')
    await updateMod.runUpdate(ctx, { sourceTree: source2, prepare: true, updatePath: false })
    const applied = await updateMod.runUpdate(ctx, { apply: true, updatePath: false, healthProof: () => false })
    expect(applied.rolledBack).toBe(true)
    expect(JSON.parse(readFileSync(join(ctx.prefix, 'harness', 'install-state.json'), 'utf8')).version).toBe('1.0.0')
    expect(JSON.parse(stateBefore).version).toBe('1.0.0')
    expect(pointer.readActivePointer(ctx.prefix).version).toBe('1.0.0')
  })

  it('refuses a second update while the lock is held by a live run', async () => {
    const root = scratch()
    const { ctx } = await installedPrefix(root, '1.0.0')
    const lockPath = lockMod.updateLockPath(ctx.prefix)
    const held = lockMod.acquireLock(lockPath, { host: ctx.hostname, pid: 777, isPidAlive: (pid: number) => pid === 777 })
    expect(held.ok).toBe(true)
    ctx.isPidAlive = (pid: number) => pid === 777
    const source2 = makeTree(join(root, 'release-2.0.0'), '2.0.0')
    const blocked = await updateMod.runUpdate(ctx, { sourceTree: source2, updatePath: false })
    expect(blocked.ok).toBe(false)
    expect(blocked.busy).toBe(true)
    expect(blocked.holder.pid).toBe(777)
    expect(pointer.readActivePointer(ctx.prefix).version).toBe('1.0.0')
    lockMod.releaseLock(lockPath, held.owner)
    const allowed = await updateMod.runUpdate(ctx, { sourceTree: source2, updatePath: false })
    expect(allowed.ok).toBe(true)
  })

  it('follows a live holder, emits phase progress, and returns its attached outcome', async () => {
    const root = scratch()
    const { ctx } = await installedPrefix(root, '1.0.0')
    const lockPath = lockMod.updateLockPath(ctx.prefix)
    const held = lockMod.acquireLock(lockPath, { host: ctx.hostname, pid: 777, isPidAlive: (pid: number) => pid === 777 })
    expect(held.ok).toBe(true)
    ctx.isPidAlive = (pid: number) => pid === 777
    const logs: string[] = []
    ctx.log = (line: string) => { logs.push(line) }
    const writeMarker = (fields: Record<string, unknown>) => {
      stateMod.writeUpdateRunMarker(ctx.prefix, {
        runId: 'run-holder', pid: 777, mode: 'plain', startedAt: '2026-10-13T07:30:00Z',
        logPath: join(ctx.prefix, 'logs', 'install.log'), version: '2.0.0', target: '2.0.0', ...fields,
      })
    }
    writeMarker({ phase: 'running', step: 1, steps: 6 })
    let slept = 0
    const sleep = async () => {
      slept += 1
      if (slept === 1) writeMarker({ phase: 'staging', step: 2, steps: 6 })
      if (slept === 2) {
        writeMarker({ phase: 'done', step: 6, steps: 6 })
        rmSync(lockPath, { force: true })
      }
    }
    const source2 = makeTree(join(root, 'release-2.0.0'), '2.0.0')
    const attached = await updateMod.runUpdate(ctx, {
      sourceTree: source2, updatePath: false, follow: true, pollMs: 10, timeoutMs: 10_000, sleep,
    })
    expect(attached).toMatchObject({ ok: true, attached: true, phase: 'done', version: '2.0.0' })
    expect(attached.holder.pid).toBe(777)
    expect(logs[0]).toContain('running')
    expect(logs.some(line => line.includes('staging') && line.includes('step 2/6'))).toBe(true)
    expect(logs.some(line => line.includes('done'))).toBe(true)
    // The follower never started a second update.
    expect(pointer.readActivePointer(ctx.prefix).version).toBe('1.0.0')
  })

  it('follow reports a failed/rolled-back holder outcome and ignores a stale marker from an older run', async () => {
    const root = scratch()
    const { ctx } = await installedPrefix(root, '1.0.0')
    const lockPath = lockMod.updateLockPath(ctx.prefix)
    const held = lockMod.acquireLock(lockPath, { host: ctx.hostname, pid: 777, isPidAlive: (pid: number) => pid === 777 })
    expect(held.ok).toBe(true)
    ctx.isPidAlive = (pid: number) => pid === 777
    const logs: string[] = []
    ctx.log = (line: string) => { logs.push(line) }
    // A terminal marker from an earlier run whose pid is not the holder.
    stateMod.writeUpdateRunMarker(ctx.prefix, { runId: 'old', pid: 555, mode: 'plain', phase: 'done', step: 6, steps: 6 })
    let slept = 0
    const sleep = async () => {
      slept += 1
      if (slept === 1) {
        stateMod.writeUpdateRunMarker(ctx.prefix, { runId: 'run-holder', pid: 777, mode: 'plain', phase: 'switching', step: 4, steps: 6 })
      }
      if (slept === 2) {
        stateMod.writeUpdateRunMarker(ctx.prefix, { runId: 'run-holder', pid: 777, mode: 'plain', phase: 'rolledback', step: 6, steps: 6 })
        rmSync(lockPath, { force: true })
      }
    }
    const attached = await updateMod.runUpdate(ctx, {
      sourceTree: makeTree(join(root, 'release-2.0.0'), '2.0.0'), updatePath: false, follow: true, pollMs: 10, timeoutMs: 10_000, sleep,
    })
    expect(attached).toMatchObject({ ok: false, attached: true, phase: 'rolledback', rolledBack: true })
    // The stale `done` marker was never logged as this holder's outcome.
    expect(logs.some(line => line.includes('done'))).toBe(false)
    expect(logs.some(line => line.includes('switching'))).toBe(true)
  })

  it('follow times out with busy while the holder stays live and silent', async () => {
    const root = scratch()
    const { ctx } = await installedPrefix(root, '1.0.0')
    const lockPath = lockMod.updateLockPath(ctx.prefix)
    lockMod.acquireLock(lockPath, { host: ctx.hostname, pid: 777, isPidAlive: (pid: number) => pid === 777 })
    ctx.isPidAlive = (pid: number) => pid === 777
    stateMod.writeUpdateRunMarker(ctx.prefix, { runId: 'run-holder', pid: 777, mode: 'plain', phase: 'running', step: 1, steps: 6 })
    const attached = await updateMod.runUpdate(ctx, {
      sourceTree: makeTree(join(root, 'release-2.0.0'), '2.0.0'),
      updatePath: false, follow: true, pollMs: 100, timeoutMs: 250, sleep: async () => {},
    })
    expect(attached).toMatchObject({ ok: false, busy: true, attached: true, timeout: true, phase: 'running' })
    expect(attached.holder.pid).toBe(777)
  })

  it('without follow a second update still answers busy immediately', async () => {
    const root = scratch()
    const { ctx } = await installedPrefix(root, '1.0.0')
    const lockPath = lockMod.updateLockPath(ctx.prefix)
    lockMod.acquireLock(lockPath, { host: ctx.hostname, pid: 777, isPidAlive: (pid: number) => pid === 777 })
    ctx.isPidAlive = (pid: number) => pid === 777
    const blocked = await updateMod.runUpdate(ctx, {
      sourceTree: makeTree(join(root, 'release-2.0.0'), '2.0.0'), updatePath: false,
    })
    expect(blocked).toMatchObject({ ok: false, busy: true })
    expect(blocked.attached).toBeUndefined()
  })

  it('cancels a running update and honours --check', async () => {
    const root = scratch()
    const { ctx } = await installedPrefix(root, '1.0.0')
    const checked = await updateMod.checkUpdate(ctx, { latestVersion: '2.0.0' })
    expect(checked).toMatchObject({ ok: true, current: '1.0.0', latest: '2.0.0', available: true })
    expect((await updateMod.checkUpdate(ctx, { latestVersion: '1.0.0' })).available).toBe(false)
    // A cancel file written before the switch aborts the update before mutation.
    const source2 = makeTree(join(root, 'release-2.0.0'), '2.0.0')
    stateMod.requestUpdateCancel(ctx.prefix)
    const result = await updateMod.runUpdate(ctx, { sourceTree: source2, updatePath: false })
    expect(result.ok).toBe(false)
    expect(result.cancelled).toBe(true)
    expect(pointer.readActivePointer(ctx.prefix).version).toBe('1.0.0')
    expect(existsSync(stateMod.updateCancelPath(ctx.prefix))).toBe(false)
    // No live run: cancel reports nothing to cancel.
    expect(updateMod.cancelUpdate(ctx).requested).toBe(false)
  })

  it('calls the injected service stop before switching and restart after health', async () => {
    const root = scratch()
    const { ctx } = await installedPrefix(root, '1.0.0')
    const events: string[] = []
    ctx.service = {
      supported: true,
      task: 'dsh-web-test',
      manager: 'schtasks',
      status: () => ({ ok: true, running: true }),
      stop: () => { events.push('stop'); return { ok: true } },
      restart: () => { events.push('restart'); return { ok: true } },
      start: () => { events.push('start'); return { ok: true } },
      uninstall: () => ({ ok: true }),
    }
    const source2 = makeTree(join(root, 'release-2.0.0'), '2.0.0')
    const result = await updateMod.runUpdate(ctx, {
      sourceTree: source2, updatePath: false, serviceHealthProof: () => true,
    })
    expect(result.ok).toBe(true)
    expect(events).toEqual(['stop', 'restart'])
  })

  it('starts a previously running service and waits for the new version to answer before pruning', async () => {
    const root = scratch()
    const { ctx } = await installedPrefix(root, '1.0.0')
    const events: string[] = []
    let proofCheckedOldStillPresent = false
    const oldTree = join(ctx.prefix, 'harness', '1.0.0')
    ctx.service = {
      supported: true,
      task: 'dsh-web-test',
      manager: 'schtasks',
      status: () => ({ ok: true, running: true }),
      stop: () => { events.push('stop'); return { ok: true } },
      restart: () => { events.push('restart'); return { ok: true } },
      start: () => { events.push('start'); return { ok: true } },
      uninstall: () => ({ ok: true }),
    }
    const source2 = makeTree(join(root, 'release-2.0.0'), '2.0.0')
    const result = await updateMod.runUpdate(ctx, {
      sourceTree: source2,
      updatePath: false,
      keepVersions: 1,
      serviceHealthProof: (url: string) => {
        events.push(`proof:${url}`)
        proofCheckedOldStillPresent = existsSync(oldTree)
        return true
      },
    })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(events[0]).toBe('stop')
    expect(events[1]).toBe('restart')
    expect(events.some(event => event.startsWith('proof:') && event.includes('3080'))).toBe(true)
    expect(proofCheckedOldStillPresent).toBe(true)
    expect(existsSync(oldTree)).toBe(false)
  })

  it('treats a 401 from the new version port as alive without an explicit healthUrl', async () => {
    const { createServer } = await import('node:http')
    const server = createServer((_request, response) => { response.statusCode = 401; response.end('auth') })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    try {
      const root = scratch()
      const { ctx } = await installedPrefix(root, '1.0.0')
      const state = stateMod.readInstallState(ctx.prefix)!
      stateMod.writeInstallState(ctx.prefix, { ...state, webPort: address.port })
      ctx.service = {
        supported: true,
        task: 'dsh-web-test',
        manager: 'schtasks',
        status: () => ({ ok: true, running: true }),
        stop: () => ({ ok: true }),
        restart: () => ({ ok: true }),
        start: () => ({ ok: true }),
        uninstall: () => ({ ok: true }),
      }
      const result = await updateMod.runUpdate(ctx, {
        sourceTree: makeTree(join(root, 'release-2.0.0'), '2.0.0'),
        updatePath: false,
        healthTimeoutMs: 5000,
        serviceHealthPollMs: 20,
      })
      expect(result.ok, JSON.stringify(result)).toBe(true)
      expect(result.health.checks.serviceAlive).toBe(true)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('rolls back and brings the old version back up when the new service does not answer', async () => {
    const root = scratch()
    const { ctx } = await installedPrefix(root, '1.0.0')
    const events: string[] = []
    ctx.service = {
      supported: true,
      task: 'dsh-web-test',
      manager: 'schtasks',
      status: () => ({ ok: true, running: true }),
      stop: () => { events.push('stop'); return { ok: true } },
      restart: () => { events.push('restart'); return { ok: true } },
      start: () => { events.push('start'); return { ok: true } },
      uninstall: () => ({ ok: true }),
    }
    const result = await updateMod.runUpdate(ctx, {
      sourceTree: makeTree(join(root, 'release-2.0.0'), '2.0.0'),
      updatePath: false,
      keepVersions: 1,
      serviceHealthProof: (_url: string) => pointer.readActivePointer(ctx.prefix)?.version === '1.0.0',
    })
    expect(result.ok).toBe(false)
    expect(result.rolledBack).toBe(true)
    expect(pointer.readActivePointer(ctx.prefix).version).toBe('1.0.0')
    expect(existsSync(join(ctx.prefix, 'harness', '1.0.0'))).toBe(true)
    expect(events.filter(event => event === 'restart')).toHaveLength(2)
  })

  it('puts the profile plugins back before the old version starts again', async () => {
    const root = scratch()
    const { ctx } = await installedPrefix(root, '1.0.0')
    const live = join(ctx.dshHome, 'profiles', 'web')
    const put = (base: string, files: Record<string, string>): void => {
      for (const [rel, content] of Object.entries(files)) {
        const file = join(base, ...rel.split('/'))
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, content)
      }
    }
    rmSync(live, { recursive: true, force: true })
    put(live, {
      'package.json': '{"name":"web","dependencies":{"a":"1"}}\n',
      '.shipped-files.tsv': 'old manifest\n',
      'packages/a/lib/index.js': 'old a',
      'packages/own/src/index.ts': 'operator edit',
      'node_modules/dep/index.js': 'old dep',
    })
    const source2 = makeTree(join(root, 'release-2.0.0'), '2.0.0')
    put(join(source2, 'profile', 'web'), {
      'package.json': '{"name":"web","dependencies":{"a":"2","b":"1"}}\n',
      'packages/a/lib/index.js': 'new a',
      'packages/b/lib/index.js': 'new b',
      'packages/own/src/index.ts': 'shipped own',
      'node_modules/dep/index.js': 'new dep',
      'node_modules/added/index.js': 'added',
    })
    const read = (rel: string): string => readFileSync(join(live, ...rel.split('/')), 'utf8')
    const seen: string[] = []
    ctx.service = {
      supported: true,
      task: 'dsh-web-test',
      manager: 'schtasks',
      status: () => ({ ok: true, running: true }),
      stop: () => ({ ok: true }),
      restart: () => { seen.push(read('packages/a/lib/index.js')); return { ok: true } },
      start: () => ({ ok: true }),
      uninstall: () => ({ ok: true }),
    }
    const result = await updateMod.runUpdate(ctx, {
      sourceTree: source2,
      updatePath: false,
      serviceHealthProof: (_url: string) => pointer.readActivePointer(ctx.prefix)?.version === '1.0.0',
    })
    expect(result.rolledBack, JSON.stringify(result)).toBe(true)
    expect(seen).toEqual(['new a', 'old a'])
    expect(read('package.json')).toBe('{"name":"web","dependencies":{"a":"1"}}\n')
    expect(read('.shipped-files.tsv')).toBe('old manifest\n')
    expect(read('node_modules/dep/index.js')).toBe('old dep')
    expect(read('packages/own/src/index.ts')).toBe('operator edit')
    expect(readdirSync(join(live, 'packages', 'own', 'src'))).toEqual(['index.ts'])
    expect(existsSync(join(live, 'packages', 'b', 'lib', 'index.js'))).toBe(false)
    expect(existsSync(join(live, 'node_modules', 'added'))).toBe(false)
    expect(readdirSafe(join(ctx.prefix, 'harness')).filter(name => name.startsWith('.profile-undo'))).toEqual([])
  })

  it('refreshes an existing task on update without starting a stopped service and reports failures', async () => {
    const root = scratch()
    const { ctx } = await installedPrefix(root, '1.0.0')
    const events: string[] = []
    ctx.service = {
      supported: true,
      task: 'dsh-web-test',
      manager: 'schtasks',
      status: () => ({ ok: true, running: false }),
      ensureTaskSettings: () => { events.push('refresh'); return { ok: true, refreshed: true } },
      stop: () => { events.push('stop'); return { ok: true } },
      restart: () => { events.push('restart'); return { ok: true } },
      start: () => { events.push('start'); return { ok: true } },
      uninstall: () => ({ ok: true }),
    }
    const result = await updateMod.runUpdate(ctx, {
      sourceTree: makeTree(join(root, 'release-2.0.0'), '2.0.0'),
      updatePath: false,
    })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(events).toEqual(['refresh', 'stop'])
    expect(pointer.readActivePointer(ctx.prefix).version).toBe('2.0.0')

    const root2 = scratch()
    const { ctx: ctx2 } = await installedPrefix(root2, '1.0.0')
    const warnings: string[] = []
    ctx2.log = (line: string) => { warnings.push(line) }
    ctx2.service = {
      supported: true,
      task: 'dsh-web-test',
      manager: 'schtasks',
      status: () => ({ ok: true, running: true }),
      ensureTaskSettings: () => ({ ok: false, refreshed: false, error: 'access denied' }),
      stop: () => ({ ok: true }),
      restart: () => ({ ok: true }),
      start: () => ({ ok: true }),
      uninstall: () => ({ ok: true }),
    }
    const result2 = await updateMod.runUpdate(ctx2, {
      sourceTree: makeTree(join(root2, 'release-2.0.0'), '2.0.0'),
      updatePath: false,
      serviceHealthProof: () => true,
    })
    expect(result2.ok, JSON.stringify(result2)).toBe(true)
    expect(result2.warnings.join('\n')).toContain('access denied')
    expect(warnings.join('\n')).toContain('access denied')
  })

  it('leaves a previously stopped service stopped', async () => {
    const root = scratch()
    const { ctx } = await installedPrefix(root, '1.0.0')
    const events: string[] = []
    ctx.service = {
      supported: true,
      task: 'dsh-web-test',
      manager: 'schtasks',
      status: () => ({ ok: true, running: false }),
      stop: () => { events.push('stop'); return { ok: true } },
      restart: () => { events.push('restart'); return { ok: true } },
      start: () => { events.push('start'); return { ok: true } },
      uninstall: () => ({ ok: true }),
    }
    const result = await updateMod.runUpdate(ctx, {
      sourceTree: makeTree(join(root, 'release-2.0.0'), '2.0.0'),
      updatePath: false,
    })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(events).toEqual(['stop'])
    expect(pointer.readActivePointer(ctx.prefix).version).toBe('2.0.0')
  })
})

describe('self-contained release update', () => {
  function releaseFetchFixture(version: string, treeVersionOverride?: string) {
    const dir = scratch()
    const zipPath = join(dir, `release-${version}.zip`)
    const treeVersion = treeVersionOverride ?? version
    archiveMod.createZip([
      {
        name: `dsh-harness-${version}/package.json`,
        data: JSON.stringify({ name: 'dsh-harness', version: treeVersion }),
      },
      {
        name: `dsh-harness-${version}/apps/cli/lib/bin.js`,
        data: `console.log("candidate:${treeVersion}")\n`,
      },
    ], zipPath)
    const digest = createHash('sha256').update(readFileSync(zipPath)).digest('hex')
    const asset = `dsh-harness-${version}-win32-x64.zip`
    const calls: string[] = []
    const downloads: string[] = []
    const fetchImpl = async (url: string) => {
      calls.push(url)
      if (url.endsWith('/releases/latest')) {
        return {
          ok: false,
          status: 302,
          headers: { get: (name: string) => name.toLowerCase() === 'location' ? `https://github.com/Darthph0enix7/enpoi-harness/releases/tag/v${version}` : null },
        }
      }
      if (url.endsWith(`/${asset}.sha256`)) {
        return { ok: true, status: 200, text: async () => `${digest}  ${asset}\n` }
      }
      throw new Error(`unexpected fetch ${url}`)
    }
    const downloadImpl = (url: string, destination: string) => {
      calls.push(`download:${url}`)
      downloads.push(destination)
      writeFileSync(destination, readFileSync(zipPath))
    }
    return { zipPath, digest, asset, fetchImpl, downloadImpl, calls, downloads }
  }

  it('fetches the latest release, verifies its .sha256 sidecar, extracts, validates, and applies without --source', async () => {
    const root = scratch()
    const ctx = makeCtx(root, { updatePath: false, noPath: true })
    const source = makeTree(join(root, 'release-1.0.0'), '1.0.0')
    const installed = await installMod.runInstall(ctx, {
      sourceTree: source,
      noService: true,
      updatePath: false,
      keepVersions: 1,
      keepFailed: 0,
    })
    expect(installed.ok).toBe(true)
    const fixture = releaseFetchFixture('2.0.0')
    const result = await updateMod.runUpdate(ctx, {
      fetchImpl: fixture.fetchImpl,
      downloadImpl: fixture.downloadImpl,
      updatePath: false,
      noPath: true,
      keepVersions: 1,
      keepFailed: 0,
    })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(result.version).toBe('2.0.0')
    expect(pointer.readActivePointer(ctx.prefix).version).toBe('2.0.0')
    expect(existsSync(join(ctx.prefix, 'harness', '2.0.0', 'apps', 'cli', 'lib', 'bin.js'))).toBe(true)
    expect(existsSync(join(ctx.prefix, 'harness', '1.0.0'))).toBe(false)
    expect(fixture.downloads[0]).toContain(join(ctx.prefix, 'harness', '.cache'))
    expect(fixture.downloads[0]).toContain(fixture.asset)
    expect(fixture.calls.some((call: string) => call.includes(`/releases/download/v2.0.0/${fixture.asset}`))).toBe(true)
    expect(fixture.calls.some((call: string) => call.endsWith(`/${fixture.asset}.sha256`))).toBe(true)
  })

  it('fails closed when the .sha256 sidecar is missing or mismatched', async () => {
    const root = scratch()
    const ctx = makeCtx(root, { updatePath: false, noPath: true })
    const source = makeTree(join(root, 'release-1.0.0'), '1.0.0')
    await installMod.runInstall(ctx, { sourceTree: source, noService: true, updatePath: false })
    const fixture = releaseFetchFixture('3.0.0')
    let downloads = 0
    const missingSidecar = await updateMod.runUpdate(ctx, {
      fetchImpl: async (url: string) => {
        if (url.endsWith('/releases/latest')) return fixture.fetchImpl(url)
        return { ok: false, status: 404, text: async () => '' }
      },
      downloadImpl: () => { downloads += 1 },
      updatePath: false,
      noPath: true,
    })
    expect(missingSidecar.ok).toBe(false)
    expect(missingSidecar.error).toContain('.sha256')
    expect(downloads).toBe(0)
    expect(pointer.readActivePointer(ctx.prefix).version).toBe('1.0.0')

    const mismatch = await updateMod.runUpdate(ctx, {
      fetchImpl: async (url: string) => {
        if (url.endsWith('/releases/latest')) return fixture.fetchImpl(url)
        return { ok: true, status: 200, text: async () => `${'0'.repeat(64)}  ${fixture.asset}\n` }
      },
      downloadImpl: fixture.downloadImpl,
      updatePath: false,
      noPath: true,
    })
    expect(mismatch.ok).toBe(false)
    expect(mismatch.error).toContain('checksum mismatch')
    expect(pointer.readActivePointer(ctx.prefix).version).toBe('1.0.0')
  })

  it('streams the release archive to disk and hashes it while streaming', async () => {
    const fetchMod = await load('release-fetch.mjs')
    const root = scratch()
    const destination = join(root, 'release.zip')
    const payload = Buffer.alloc(2 * 1024 * 1024, 7)
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(payload.subarray(0, 1024 * 1024)))
        controller.enqueue(new Uint8Array(payload.subarray(1024 * 1024)))
        controller.close()
      },
    })
    const response = { ok: true, status: 200, headers: { get: () => null }, body }
    const result = await fetchMod.defaultDownload('https://example.test/release.zip', destination, {
      fetchImpl: async (url: string) => {
        expect(url).toBe('https://example.test/release.zip')
        return response
      },
    })
    expect(result.sha256).toBe(createHash('sha256').update(payload).digest('hex'))
    expect(readFileSync(destination).equals(payload)).toBe(true)
  })

  it('checkUpdate fetches the latest release tag only when requested and not injected', async () => {
    const root = scratch()
    const ctx = makeCtx(root, { updatePath: false, noPath: true })
    const source = makeTree(join(root, 'release-1.0.0'), '1.0.0')
    await installMod.runInstall(ctx, { sourceTree: source, noService: true, updatePath: false })
    const fixture = releaseFetchFixture('4.0.0')
    const fetched = await updateMod.checkUpdate(ctx, { fetchLatest: true, fetchImpl: fixture.fetchImpl })
    expect(fetched).toMatchObject({ ok: true, current: '1.0.0', latest: '4.0.0', available: true, releaseTag: 'v4.0.0' })
    const injected = await updateMod.checkUpdate(ctx, { latestVersion: '1.0.0', fetchImpl: async () => { throw new Error('must not fetch') } })
    expect(injected).toMatchObject({ ok: true, current: '1.0.0', latest: '1.0.0', available: false })
  })
})

describe('repair, clean, uninstall', () => {
  it('repair re-emits missing shims and reconciles state with the active pointer', async () => {
    const root = scratch()
    const ctx = makeCtx(root, { updatePath: false, noPath: true })
    const source = makeTree(join(root, 'release'), '1.0.0')
    await installMod.runInstall(ctx, { sourceTree: source, noService: true, updatePath: false, keepVersions: 1 })
    rmSync(join(ctx.binDir, 'dsh.cmd'), { force: true })
    const state = stateMod.readInstallState(ctx.prefix)
    stateMod.writeInstallState(ctx.prefix, { ...state, version: '0.0.0', harnessDir: '0.0.0' })
    const repaired = await repairMod.runRepair(ctx, { updatePath: false })
    expect(repaired.ok, JSON.stringify(repaired)).toBe(true)
    expect(existsSync(join(ctx.binDir, 'dsh.cmd'))).toBe(true)
    expect(repaired.version).toBe('1.0.0')
    expect(stateMod.readInstallState(ctx.prefix).version).toBe('1.0.0')
    expect(stateMod.readInstallState(ctx.prefix).harnessDir).toBe('1.0.0')
  })

  it('clean refuses while the update lock is held, then removes stale artifacts when released', async () => {
    const root = scratch()
    const ctx = makeCtx(root, { updatePath: false, noPath: true })
    const source = makeTree(join(root, 'release'), '1.0.0')
    await installMod.runInstall(ctx, { sourceTree: source, noService: true, updatePath: false })
    const harness = join(ctx.prefix, 'harness')
    mkdirSync(join(harness, '0.9.0.failed-20260101'), { recursive: true })
    writeFileSync(join(harness, '0.9.0.failed-20260101', 'x'), 'x')
    mkdirSync(join(harness, '.cache'), { recursive: true })
    writeFileSync(join(harness, '.cache', 'stale.tar.gz'), 'stale')
    mkdirSync(join(harness, '.staging-999999'), { recursive: true })
    mkdirSync(join(ctx.dshHome, 'sessions'), { recursive: true })
    writeFileSync(join(ctx.dshHome, 'sessions', 'keep.json'), '{}')
    const lockPath = lockMod.updateLockPath(ctx.prefix)
    const held = lockMod.acquireLock(lockPath, { host: ctx.hostname, pid: 888, isPidAlive: (pid: number) => pid === 888 })
    ctx.isPidAlive = (pid: number) => pid === 888
    const blocked = await cleanMod.runClean(ctx)
    expect(blocked.ok).toBe(false)
    expect(blocked.busy).toBe(true)
    expect(existsSync(join(harness, '.staging-999999'))).toBe(true)
    lockMod.releaseLock(lockPath, held.owner)
    ctx.isPidAlive = () => false
    const cleaned = await cleanMod.runClean(ctx)
    expect(cleaned.ok, JSON.stringify(cleaned)).toBe(true)
    expect(existsSync(join(harness, '0.9.0.failed-20260101'))).toBe(false)
    expect(existsSync(join(harness, '.cache', 'stale.tar.gz'))).toBe(false)
    expect(existsSync(join(harness, '.staging-999999'))).toBe(false)
    expect(existsSync(join(harness, '1.0.0'))).toBe(true) // active tree untouched
    expect(existsSync(join(ctx.dshHome))).toBe(true) // user data untouched
  })

  it('uninstall removes shims and the prefix but keeps user data unless --purge', async () => {
    const root = scratch()
    const ctx = makeCtx(root, { updatePath: false, noPath: true })
    const source = makeTree(join(root, 'release'), '1.0.0')
    await installMod.runInstall(ctx, { sourceTree: source, noService: true, updatePath: false })
    mkdirSync(join(ctx.dshHome, 'sessions'), { recursive: true })
    writeFileSync(join(ctx.dshHome, 'sessions', 'keep.json'), '{}')
    const result = await uninstallMod.runUninstall(ctx, { keepData: true })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(existsSync(ctx.prefix)).toBe(false)
    expect(existsSync(join(ctx.dshHome, 'sessions', 'keep.json'))).toBe(true)
    expect(result.dshHomePreserved).toBe(true)
  })

  it('uninstall --purge also removes DSH_HOME and stops the injected service', async () => {
    const root = scratch()
    const ctx = makeCtx(root, { updatePath: false, noPath: true })
    const source = makeTree(join(root, 'release'), '1.0.0')
    const stopped: string[] = []
    ctx.service = {
      supported: true,
      task: 'dsh-web-test',
      manager: 'schtasks',
      install: () => ({ ok: true, task: 'dsh-web-test' }),
      uninstall: () => { stopped.push('uninstall'); return { ok: true } },
    }
    await installMod.runInstall(ctx, { sourceTree: source, noService: false, updatePath: false })
    mkdirSync(join(ctx.dshHome, 'sessions'), { recursive: true })
    writeFileSync(join(ctx.dshHome, 'sessions', 'session.json'), '{}')
    const result = await uninstallMod.runUninstall(ctx, { purge: true, confirmPurge: true })
    expect(result.ok).toBe(true)
    expect(stopped).toEqual(['uninstall'])
    expect(existsSync(ctx.prefix)).toBe(false)
    expect(existsSync(ctx.dshHome)).toBe(false)
  })
})

describe('worker lifecycle (win32)', () => {
  it('builds a worker task plan and records the worker in install-state', async () => {
    const root = scratch()
    const ctx = makeCtx(root, { updatePath: false, noPath: true })
    const source = makeTree(join(root, 'release'), '1.0.0')
    await installMod.runInstall(ctx, { sourceTree: source, noService: true, updatePath: false })
    const workerHome = join(root, 'worker-home')
    const plan = workerMod.workerTaskPlan({
      node: 'C:\\node\\node.exe',
      supervisorScript: 'C:\\prefix\\bin\\dsh-supervisor.mjs',
      prefix: ctx.prefix,
      home: workerHome,
      port: 3291,
    })
    expect(plan.task.startsWith('dsh-worker-')).toBe(true)
    expect(plan.args).toContain('/Create')
    expect(plan.args).toContain('/XML')
    const xml = readFileSync(plan.xmlPath, 'utf16le')
    expect(xml).toContain('--worker')
    expect(xml).toContain('--port')
    expect(xml).toContain('3291')
    expect(xml).toContain('<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>')
    expect(xml).toContain('<Priority>4</Priority>')
    expect(xml).toContain('dsh-supervisor.vbs')
    plan.cleanup?.()
    const installed = await workerMod.runWorkerCommand(ctx, ['install', '--home', workerHome, '--port', '3291', '--token', 'a'.repeat(32)])
    expect(installed.ok, JSON.stringify(installed)).toBe(true)
    expect(existsSync(join(workerHome, 'hub.bearer'))).toBe(true)
    expect(readFileSync(join(workerHome, 'hub.bearer'), 'utf8').trim()).toBe('a'.repeat(32))
    expect(existsSync(join(workerHome, 'pairings.yaml'))).toBe(true)
    expect(installed.plans.some((entry: { args?: readonly string[] }) => entry.args?.[0] === '/Create')).toBe(true)
    const state = stateMod.readInstallState(ctx.prefix)
    expect(state.workers).toHaveLength(1)
    expect(state.workers[0]).toMatchObject({ home: workerHome, port: 3291 })
    expect(state.workers[0].unit).toBe(plan.task)
    const status = await workerMod.runWorkerCommand(ctx, ['status', '--home', workerHome])
    expect(status.command).toBe('status')
    expect(status.home).toBe(workerHome)
    // POSIX delegates instead of rejecting.
    const delegated = await workerMod.runWorkerCommand({ ...ctx, platform: 'linux' }, ['status'])
    expect(delegated.delegated).toBe(true)
  })
})

describe('retention helpers', () => {
  it('pins the active tree and fills slots newest-first', () => {
    const root = scratch()
    const ctx = makeCtx(root)
    for (const name of ['1.0.0', '2.0.0', '3.0.0']) {
      mkdirSync(join(ctx.prefix, 'harness', name), { recursive: true })
      writeFileSync(join(ctx.prefix, 'harness', name, '.dsh-install-complete'), '')
      writeFileSync(join(ctx.prefix, 'harness', name, 'f'), 'x')
    }
    pointer.writeActivePointer(ctx.prefix, { version: '1.0.0', dir: '1.0.0' })
    const result = retention.pruneOldVersions(ctx, { keep: 2, active: '1.0.0', previous: '2.0.0' })
    expect(result.kept.sort()).toEqual(['1.0.0', '2.0.0'])
    expect(result.removed).toEqual(['3.0.0'])
    expect(existsSync(join(ctx.prefix, 'harness', '3.0.0'))).toBe(false)
  })

  it('prunes patch-file backups (.backup-* and .bak-*) to the newest five', () => {
    const root = scratch()
    const ctx = makeCtx(root)
    const profile = join(ctx.dshHome, 'profiles', 'web')
    mkdirSync(profile, { recursive: true })
    const base = Math.floor(Date.now() / 1000) - 100000
    const names: string[] = []
    for (let index = 0; index < 7; index += 1) {
      const backup = join(profile, `cordis.patch.yml.backup-2026010${index}-000000`)
      writeFileSync(backup, `backup ${index}`)
      utimesSync(backup, base + index * 2, base + index * 2)
      names.push(backup)
      const bak = join(profile, `cordis.patch.yml.bak-2026010${index}-000000`)
      writeFileSync(bak, `bak ${index}`)
      utimesSync(bak, base + index * 2 + 1, base + index * 2 + 1)
      names.push(bak)
    }
    const keep = join(profile, 'cordis.patch.yml')
    writeFileSync(keep, 'live')
    utimesSync(keep, base, base)
    const result = retention.pruneBackups(ctx)
    const remaining = readdirSync(profile).filter(name => /\.(?:backup|bak)-/.test(name)).sort()
    expect(remaining).toHaveLength(5)
    expect(remaining).toEqual(names.slice(-5).map(path => basename(path)).sort())
    expect(result.removed).toHaveLength(9)
    expect(existsSync(keep)).toBe(true)
  })
})

describe('profile seed/refresh', () => {
  const write = (file: string, content: string): void => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }

  interface ShippedFixture {
    shipped: string
    root: string
    shared: string
  }

  function shippedProfile(root: string, overrides: Record<string, string> = {}, label = 'shipped'): ShippedFixture {
    const shipped = join(root, label)
    const files: Record<string, string> = {
      'package.json': `${JSON.stringify({
        name: 'dsh-profile-web',
        private: true,
        dependencies: {
          'dsh-enpoi-model-chains': 'workspace:*',
          'dsh-enpoi-capabilities': 'workspace:*',
          'dsh-fast': '0.2.14',
        },
        dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-enpoi-model-chains', 'dsh-enpoi-capabilities', 'dsh-fast'] } },
      }, null, 2)}\n`,
      'cordis.patch.yml': '- id: enpoi-orchestration\n  name: dsh-enpoi-capabilities\n',
      'plugins.json': '{"version":1}\n',
      'fresh-settings.yaml': 'ui-theme:\n  preference: dark\n',
      'skin-center-active.json': '{"active":"summer"}\n',
      'skins/summer/skin.css': 'body{}\n',
      'skills/demo/SKILL.md': '# demo\n',
      'packages/enpoi-model-chains/package.json': '{"name":"dsh-enpoi-model-chains","main":"lib/index.js"}\n',
      'packages/enpoi-model-chains/lib/index.js': 'export const v = 1\n',
      'packages/enpoi-model-chains/src/index.ts': 'export const v = 1\n',
      'packages/enpoi-jarvis-worker/package.json': '{"name":"dsh-enpoi-jarvis-worker"}\n',
      'packages/enpoi-jarvis-worker/lib/index.js': 'export {}\n',
      'packages/enpoi-job-guard/lib/index.js': 'export {}\n',
      'packages/enpoi-worker-credentials/lib/index.js': 'export {}\n',
      'device-patches/serverlocal.yaml': 'merge:\n',
      'presets/orchestrator/agent.cordis.yml': 'x: 1\n',
      'systemd/dsh.service': 'unit\n',
      'docs/serverlocal/notes.md': 'op\n',
      '.backup-old/file': 'x\n',
      'README.md': 'shipped readme\n',
      'pnpm-workspace.yaml': 'packages:\n  - .\n  - packages/*\n',
      'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
      '.shipped-defaults.json': '{"tools":{}}\n',
      'generated-paths.txt': '# generated outputs\nlib\nlib/*\n*/lib\n*/lib/*\n',
      'node_modules/external-pkg/package.json': '{"name":"external-pkg"}\n',
      'node_modules/external-pkg/lib/index.js': 'export const ext = 1\n',
      'node_modules/dsh-enpoi-jarvis-worker/package.json': '{"name":"dsh-enpoi-jarvis-worker"}\n',
      'node_modules/@linxin666/skin-center/package.json': '{"name":"@linxin666/skin-center"}\n',
      ...overrides,
    }
    for (const [rel, content] of Object.entries(files)) write(join(shipped, ...rel.split('/')), content)
    // A symlink package like profile-release-links creates in the release tree.
    const shared = join(root, `${label}-shared-contracts`)
    write(join(shared, 'package.json'), '{"name":"dsh-enpoi-contracts","main":"lib/index.js"}\n')
    write(join(shared, 'lib/index.js'), 'export const contracts = true\n')
    symlinkSync(shared, join(shipped, 'node_modules', 'dsh-enpoi-contracts'), 'dir')
    return { shipped, root, shared }
  }

  function assertTreeSymlinkFree(root: string): void {
    const stack = [root]
    while (stack.length > 0) {
      const current = stack.pop()!
      const stat = lstatSync(current)
      expect(stat.isSymbolicLink(), current).toBe(false)
      if (stat.isDirectory()) for (const name of readdirSync(current)) stack.push(join(current, name))
    }
  }

  it('seeds a fresh profile: shipped files, manifest hashes, node_modules, and home files', () => {
    const root = scratch()
    const { shipped } = shippedProfile(root)
    const home = join(root, 'home')
    const result = profileSeed.seedOrRefreshProfile({ shippedDir: shipped, dshHome: home, now: 1766400000000 })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(result.skipped).toBe(false)
    expect(result.mode).toBe('seed')
    const live = join(home, 'profiles', 'web')
    const manifest = JSON.parse(readFileSync(join(live, 'package.json'), 'utf8'))
    expect(manifest.dsh.profile.bundles).toContain('dsh-enpoi-model-chains')
    expect(manifest.dependencies['dsh-fast']).toBe('0.2.14')
    expect(readFileSync(join(live, 'cordis.patch.yml'), 'utf8')).toContain('- id: enpoi-orchestration')
    expect(readFileSync(join(live, 'packages/enpoi-model-chains/lib/index.js'), 'utf8')).toContain('v = 1')
    expect(readFileSync(join(live, 'README.md'), 'utf8')).toBe('shipped readme\n')
    expect(existsSync(join(live, 'skins/summer/skin.css'))).toBe(true)
    expect(existsSync(join(live, 'skills/demo/SKILL.md'))).toBe(true)
    // Excluded shipped paths never enter the profile tree.
    for (const rel of [
      'packages/enpoi-jarvis-worker',
      'packages/enpoi-job-guard',
      'packages/enpoi-worker-credentials',
      'device-patches', 'presets', 'systemd', 'docs/serverlocal', '.backup-old',
      'fresh-settings.yaml', '.shipped-defaults.json',
      'node_modules/dsh-enpoi-jarvis-worker',
    ]) {
      expect(existsSync(join(live, ...rel.split('/'))), rel).toBe(false)
    }
    // The manifest records the SHA-256 of each seeded file.
    const manifestText = readFileSync(join(live, '.shipped-files.tsv'), 'utf8')
    const entries = new Map(manifestText.trim().split('\n').map((line) => {
      const [hash, rel] = line.split('\t')
      return [rel, hash] as const
    }))
    expect(entries.get('README.md')).toBe(createHash('sha256').update('shipped readme\n').digest('hex'))
    expect(entries.has('packages/enpoi-model-chains/lib/index.js')).toBe(true)
    expect(entries.has('package.json')).toBe(true)
    expect(entries.has('fresh-settings.yaml')).toBe(false)
    // Node modules are dereferenced copies (no symlinks) and skip workers.
    const contracts = join(live, 'node_modules/dsh-enpoi-contracts')
    expect(lstatSync(contracts).isSymbolicLink()).toBe(false)
    expect(readFileSync(join(contracts, 'lib/index.js'), 'utf8')).toContain('contracts = true')
    expect(existsSync(join(live, 'node_modules/external-pkg/package.json'))).toBe(true)
    expect(existsSync(join(live, 'node_modules/@linxin666/skin-center/package.json'))).toBe(true)
    assertTreeSymlinkFree(live)
    // Home files seed once.
    expect(readFileSync(join(home, 'settings.yaml'), 'utf8')).toBe('ui-theme:\n  preference: dark\n')
    expect(readFileSync(join(home, 'skins/summer/skin.css'), 'utf8')).toBe('body{}\n')
    expect(readFileSync(join(home, 'skin-center-active.json'), 'utf8')).toBe('{"active":"summer"}\n')
  })

  it('seeds densely cross-linked workspace packages without walking every dependency path', () => {
    const root = scratch()
    const { shipped } = shippedProfile(root)
    // Every package links every later one: following nested links would visit
    // 2^(n-1) package copies, so 22 packages would take hours (the 2.72 hang).
    const count = 22
    const dirs = Array.from({ length: count }, (_, index) => join(root, 'workspace', `pkg-${String(index)}`))
    dirs.forEach((dir, index) => {
      write(join(dir, 'package.json'), `{"name":"dsh-linked-${String(index)}"}\n`)
      mkdirSync(join(dir, 'node_modules'), { recursive: true })
      for (let next = index + 1; next < count; next += 1) {
        symlinkSync(dirs[next]!, join(dir, 'node_modules', `dsh-linked-${String(next)}`), 'dir')
      }
      symlinkSync(dir, join(shipped, 'node_modules', `dsh-linked-${String(index)}`), 'dir')
    })
    // A real package keeps its own nested dependency (a version conflict).
    write(join(shipped, 'node_modules/external-pkg/node_modules/inner/package.json'), '{"name":"inner"}\n')
    const home = join(root, 'home')
    const seeded = profileSeed.seedOrRefreshProfile({ shippedDir: shipped, dshHome: home, now: 1766400000000 })
    expect(seeded.ok, JSON.stringify(seeded)).toBe(true)
    const modules = join(home, 'profiles', 'web', 'node_modules')
    for (let index = 0; index < count; index += 1) {
      expect(existsSync(join(modules, `dsh-linked-${String(index)}`, 'package.json'))).toBe(true)
      expect(existsSync(join(modules, `dsh-linked-${String(index)}`, 'node_modules'))).toBe(false)
    }
    expect(existsSync(join(modules, 'external-pkg/node_modules/inner/package.json'))).toBe(true)
    assertTreeSymlinkFree(modules)
    // The digest applies the same rule, so an unchanged release re-copies nothing.
    const again = profileSeed.seedOrRefreshProfile({ shippedDir: shipped, dshHome: home, now: 1766403600000 })
    expect(again).toMatchObject({ ok: true, mode: 'refresh', nodeModulesAdded: 0, nodeModulesUpdated: 0 })
  }, 20_000)

  it('refreshes additively: keeps operator files and edits, upgrades defaults, adds new bundles', () => {
    const root = scratch()
    const { shipped } = shippedProfile(root)
    const home = join(root, 'home')
    const seeded = profileSeed.seedOrRefreshProfile({ shippedDir: shipped, dshHome: home, now: 1766400000000 })
    expect(seeded.ok, JSON.stringify(seeded)).toBe(true)
    const live = join(home, 'profiles', 'web')
    // Operator state the refresh must never clobber.
    write(join(live, 'cordis.patch.yml'), `${readFileSync(join(live, 'cordis.patch.yml'), 'utf8')}# operator edit\n`)
    write(join(live, 'settings.yaml'), 'ui-theme:\n  preference: light\n')
    write(join(live, 'providers.yaml'), 'providers:\n  - operator\n')
    write(join(live, 'pnpm-lock.yaml'), '# operator lock\n')
    write(join(live, 'pnpm-workspace.yaml'), '# operator workspace\n')
    write(join(live, 'plugins.json'), '{"operator":true}\n')
    write(join(live, 'packages/enpoi-model-chains/lib/index.js'), 'export const v = "operator-hack"\n')
    write(join(live, 'node_modules/operator-pkg/package.json'), '{"name":"operator-pkg"}\n')
    write(join(home, 'settings.yaml'), '# operator home settings\n')
    write(join(home, 'skins/summer/skin.css'), 'body{color:red}\n')
    const livePkg = JSON.parse(readFileSync(join(live, 'package.json'), 'utf8'))
    livePkg.dependencies['operator-plugin'] = '1.0.0'
    livePkg.dsh.profile.bundles.push('operator-bundle')
    writeFileSync(join(live, 'package.json'), `${JSON.stringify(livePkg, null, 2)}\n`)
    const cordisBefore = readFileSync(join(live, 'cordis.patch.yml'), 'utf8')
    const settingsBefore = readFileSync(join(live, 'settings.yaml'), 'utf8')
    const providersBefore = readFileSync(join(live, 'providers.yaml'), 'utf8')
    const lockBefore = readFileSync(join(live, 'pnpm-lock.yaml'), 'utf8')
    const workspaceBefore = readFileSync(join(live, 'pnpm-workspace.yaml'), 'utf8')

    // Next release: adds a dependency + bundle, upgrades a default and a
    // generated build output, and adds a new shipped node_modules package.
    const next = shippedProfile(root, {
      'package.json': `${JSON.stringify({
        name: 'dsh-profile-web',
        private: true,
        dependencies: {
          'dsh-enpoi-model-chains': 'workspace:*',
          'dsh-enpoi-capabilities': 'workspace:*',
          'dsh-enpoi-new': 'workspace:*',
          'dsh-fast': '0.3.0',
        },
        dsh: {
          profile: {
            bundles: [
              '@deepseek-ai/dsh-base', 'dsh-enpoi-model-chains', 'dsh-enpoi-capabilities', 'dsh-fast', 'dsh-enpoi-new',
            ],
          },
        },
      }, null, 2)}\n`,
      'README.md': 'shipped readme v2\n',
      'plugins.json': '{"version":2}\n',
      'packages/enpoi-model-chains/lib/index.js': 'export const v = 2\n',
      'packages/enpoi-model-chains/src/index.ts': 'export const v = 2\n',
      'node_modules/external-pkg/lib/index.js': 'export const ext = 2\n',
      'node_modules/dsh-enpoi-new/package.json': '{"name":"dsh-enpoi-new","main":"lib/index.js"}\n',
      'node_modules/dsh-enpoi-new/lib/index.js': 'export const fresh = true\n',
      'new-shipped.txt': 'hello\n',
    }, 'shipped-next')
    const result = profileSeed.seedOrRefreshProfile({ shippedDir: next.shipped, dshHome: home, now: 1766403600000 })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(result.mode).toBe('refresh')
    // Operator-owned files byte-identical.
    expect(readFileSync(join(live, 'cordis.patch.yml'), 'utf8')).toBe(cordisBefore)
    expect(readFileSync(join(live, 'settings.yaml'), 'utf8')).toBe(settingsBefore)
    expect(readFileSync(join(live, 'providers.yaml'), 'utf8')).toBe(providersBefore)
    expect(readFileSync(join(live, 'pnpm-lock.yaml'), 'utf8')).toBe(lockBefore)
    expect(readFileSync(join(live, 'pnpm-workspace.yaml'), 'utf8')).toBe(workspaceBefore)
    // Operator-edited shipped file kept, updated copy parked beside it.
    expect(readFileSync(join(live, 'plugins.json'), 'utf8')).toBe('{"operator":true}\n')
    const parked = readdirSync(live).filter(name => name.startsWith('plugins.json.dsh-shipped-'))
    expect(parked.length).toBe(1)
    expect(readFileSync(join(live, parked[0]!), 'utf8')).toBe('{"version":2}\n')
    // Unedited shipped default upgraded; generated build output replaced even when edited.
    expect(readFileSync(join(live, 'README.md'), 'utf8')).toBe('shipped readme v2\n')
    expect(readFileSync(join(live, 'packages/enpoi-model-chains/lib/index.js'), 'utf8')).toBe('export const v = 2\n')
    expect(readFileSync(join(live, 'packages/enpoi-model-chains/src/index.ts'), 'utf8')).toBe('export const v = 2\n')
    expect(readFileSync(join(live, 'new-shipped.txt'), 'utf8')).toBe('hello\n')
    // Manifest merge: shipped keys added/updated, operator extras preserved in place.
    const merged = JSON.parse(readFileSync(join(live, 'package.json'), 'utf8'))
    expect(merged.dependencies['operator-plugin']).toBe('1.0.0')
    expect(merged.dependencies['dsh-enpoi-new']).toBe('workspace:*')
    expect(merged.dependencies['dsh-fast']).toBe('0.3.0')
    expect(merged.dsh.profile.bundles).toContain('operator-bundle')
    expect(merged.dsh.profile.bundles).toContain('dsh-enpoi-new')
    expect(merged.dsh.profile.bundles.indexOf('operator-bundle')).toBeLessThan(merged.dsh.profile.bundles.indexOf('dsh-enpoi-new'))
    // node_modules: updated shipped package, new package, operator package kept, worker skipped.
    expect(readFileSync(join(live, 'node_modules/external-pkg/lib/index.js'), 'utf8')).toBe('export const ext = 2\n')
    expect(readFileSync(join(live, 'node_modules/dsh-enpoi-new/lib/index.js'), 'utf8')).toContain('fresh = true')
    expect(existsSync(join(live, 'node_modules/operator-pkg/package.json'))).toBe(true)
    expect(existsSync(join(live, 'node_modules/dsh-enpoi-jarvis-worker'))).toBe(false)
    assertTreeSymlinkFree(live)
    // Home files were seeded once and keep operator edits.
    expect(readFileSync(join(home, 'settings.yaml'), 'utf8')).toBe('# operator home settings\n')
    expect(readFileSync(join(home, 'skins/summer/skin.css'), 'utf8')).toBe('body{color:red}\n')
    expect(readFileSync(join(home, 'skin-center-active.json'), 'utf8')).toBe('{"active":"summer"}\n')
  })

  it('seeds shipped settings once per home and never re-seeds them on update', () => {
    const root = scratch()
    const { shipped } = shippedProfile(root)
    const home = join(root, 'home')
    const seeded = profileSeed.seedOrRefreshProfile({ shippedDir: shipped, dshHome: home, now: 1766400000000 })
    expect(seeded.ok, JSON.stringify(seeded)).toBe(true)
    expect(readFileSync(join(home, 'settings.yaml'), 'utf8')).toBe('ui-theme:\n  preference: dark\n')
    // First boot imports the seeded file and renames it; the operator then
    // changes the theme (represented by the imported archive and profile patch).
    const imported = join(home, 'settings.yaml.imported')
    writeFileSync(imported, 'ui-theme:\n  preference: light\n')
    rmSync(join(home, 'settings.yaml'))
    writeFileSync(join(home, 'profiles', 'web', 'cordis.patch.yml'), '- id: ui-theme\n  config:\n    preference: light\n')
    const refreshed = profileSeed.seedOrRefreshProfile({ shippedDir: shipped, dshHome: home, now: 1766403600000 })
    expect(refreshed.ok, JSON.stringify(refreshed)).toBe(true)
    expect(refreshed.mode).toBe('refresh')
    expect(existsSync(join(home, 'settings.yaml'))).toBe(false)
    expect(readFileSync(imported, 'utf8')).toBe('ui-theme:\n  preference: light\n')
    expect(readFileSync(join(home, 'profiles', 'web', 'cordis.patch.yml'), 'utf8')).toContain('preference: light')
    // A fresh seed over a kept home whose settings were already imported must
    // not seed either (the shipped settings are imported once per home).
    const kept = join(root, 'kept-home')
    mkdirSync(kept, { recursive: true })
    writeFileSync(join(kept, 'settings.yaml.imported'), 'ui-theme:\n  preference: light\n')
    const keptSeed = profileSeed.seedOrRefreshProfile({ shippedDir: shipped, dshHome: kept, now: 1766403600000 })
    expect(keptSeed.ok, JSON.stringify(keptSeed)).toBe(true)
    expect(keptSeed.mode).toBe('seed')
    expect(existsSync(join(kept, 'settings.yaml'))).toBe(false)
  })

  it('opens the package manifest additively and adopts bundles when the live list is absent', () => {
    const shipped = {
      dependencies: { 'dsh-enpoi-new': 'workspace:*' },
      dsh: { profile: { bundles: ['dsh-enpoi-new'] } },
    }
    const live = { name: 'dsh-profile-web', dependencies: { 'operator-plugin': '1.0.0' } }
    const result = profileSeed.mergeProfileManifest(shipped, live)
    expect(result.changed).toBe(true)
    expect(result.manifest.dependencies).toEqual({ 'operator-plugin': '1.0.0', 'dsh-enpoi-new': 'workspace:*' })
    expect(result.manifest.dsh.profile.bundles).toEqual(['dsh-enpoi-new'])
    expect(result.bundlesAdopted).toBe(true)
    // A non-array live bundle list is reported, never clobbered.
    const weird = { name: 'dsh-profile-web', dsh: { profile: { bundles: 'custom' } } }
    const keptResult = profileSeed.mergeProfileManifest(shipped, weird)
    expect(keptResult.manifest.dsh.profile.bundles).toBe('custom')
    expect(keptResult.bundlesNote).toContain('kept')
  })

  it('skips a tree with no shipped profile and honours skipProfileSeed', () => {
    const root = scratch()
    const home = join(root, 'home')
    const absent = profileSeed.seedOrRefreshProfile({ shippedDir: join(root, 'missing'), dshHome: home })
    expect(absent).toMatchObject({ ok: true, skipped: true })
    expect(existsSync(join(home, 'profiles', 'web'))).toBe(false)
    const { shipped } = shippedProfile(root)
    const skipped = profileSeed.seedOrRefreshProfile({ shippedDir: shipped, dshHome: home, skipProfileSeed: true })
    expect(skipped).toMatchObject({ ok: true, skipped: true, reason: 'skipProfileSeed' })
    expect(existsSync(join(home, 'profiles', 'web'))).toBe(false)
  })

  it('installs a seed and refreshes it on update, preserving operator edits; dry-run plans it', async () => {
    const root = scratch()
    const ctx = makeCtx(root, { updatePath: false, noPath: true })
    const { shipped: shipped1 } = shippedProfile(root, {}, 'release-1')
    const source1 = makeTree(join(root, 'release-tree-1'), '1.0.0', {
      'profile/web/package.json': readFileSync(join(shipped1, 'package.json'), 'utf8'),
      'profile/web/cordis.patch.yml': readFileSync(join(shipped1, 'cordis.patch.yml'), 'utf8'),
      'profile/web/README.md': 'shipped readme\n',
      'profile/web/fresh-settings.yaml': readFileSync(join(shipped1, 'fresh-settings.yaml'), 'utf8'),
      'profile/web/skins/summer/skin.css': 'body{}\n',
      'profile/web/node_modules/dsh-enpoi-model-chains/package.json': '{"name":"dsh-enpoi-model-chains"}\n',
      'profile/web/node_modules/dsh-enpoi-model-chains/lib/index.js': 'export const v = 1\n',
    })
    const dry = await installMod.runInstall(makeCtx(root, { dryRun: true }), { sourceTree: source1, noService: true })
    expect(dry.ok).toBe(true)
    expect(dry.plan.some((entry: string) => entry.includes('seed/refresh profile/web'))).toBe(true)
    const installed = await installMod.runInstall(ctx, { sourceTree: source1, noService: true, updatePath: false })
    expect(installed.ok, JSON.stringify(installed)).toBe(true)
    expect(installed.profileSeed.mode).toBe('seed')
    const live = join(ctx.dshHome, 'profiles', 'web')
    expect(existsSync(join(live, 'cordis.patch.yml'))).toBe(true)
    expect(existsSync(join(live, 'node_modules/dsh-enpoi-model-chains/lib/index.js'))).toBe(true)
    expect(readFileSync(join(ctx.dshHome, 'settings.yaml'), 'utf8')).toContain('preference: dark')
    // Operator edit + package manifest update through an update.
    writeFileSync(join(live, 'cordis.patch.yml'), `${readFileSync(join(live, 'cordis.patch.yml'), 'utf8')}# operator edit\n`)
    const livePkg = JSON.parse(readFileSync(join(live, 'package.json'), 'utf8'))
    livePkg.dependencies['operator-plugin'] = '1.0.0'
    writeFileSync(join(live, 'package.json'), `${JSON.stringify(livePkg, null, 2)}\n`)
    const source2 = makeTree(join(root, 'release-tree-2'), '2.0.0', {
      'profile/web/package.json': `${JSON.stringify({
        name: 'dsh-profile-web',
        private: true,
        dependencies: { 'dsh-enpoi-model-chains': 'workspace:*', 'dsh-enpoi-capabilities': 'workspace:*' },
        dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-enpoi-model-chains', 'dsh-enpoi-capabilities'] } },
      }, null, 2)}\n`,
      'profile/web/cordis.patch.yml': '- id: enpoi-orchestration\n  name: shipped-v2\n',
      'profile/web/README.md': 'shipped readme v2\n',
      'profile/web/node_modules/dsh-enpoi-capabilities/package.json': '{"name":"dsh-enpoi-capabilities"}\n',
    })
    const updated = await updateMod.runUpdate(ctx, { sourceTree: source2, updatePath: false })
    expect(updated.ok, JSON.stringify(updated)).toBe(true)
    expect(updated.profileSeed.mode).toBe('refresh')
    expect(readFileSync(join(live, 'cordis.patch.yml'), 'utf8')).toContain('# operator edit')
    const after = JSON.parse(readFileSync(join(live, 'package.json'), 'utf8'))
    expect(after.dependencies['operator-plugin']).toBe('1.0.0')
    expect(after.dependencies['dsh-enpoi-capabilities']).toBe('workspace:*')
    expect(after.dsh.profile.bundles).toContain('dsh-enpoi-capabilities')
    expect(existsSync(join(live, 'node_modules/dsh-enpoi-capabilities/package.json'))).toBe(true)
    // skipProfileSeed leaves a fresh home untouched.
    const skipHome = join(root, 'skip-home')
    const skipCtx = makeCtx(root, { dshHome: skipHome, updatePath: false, noPath: true })
    const skipInstalled = await installMod.runInstall(skipCtx, {
      sourceTree: source1, noService: true, updatePath: false, skipProfileSeed: true,
    })
    expect(skipInstalled.ok).toBe(true)
    expect(skipInstalled.profileSeed).toMatchObject({ ok: true, skipped: true })
    expect(existsSync(join(skipHome, 'profiles', 'web'))).toBe(false)
  })
})

describe('pack-windows-release', () => {
  it('packs a symlink-free zip and writes a sha256 sidecar', () => {
    const root = scratch()
    const tree = join(root, 'dsh-harness-1.0.0')
    makeTree(tree, '1.0.0')
    const out = join(root, 'dsh-harness-1.0.0-win32-x64.zip')
    const sha = `${out}.sha256`
    const stats = packMod.packWindowsRelease(tree, out, { top: 'dsh-harness-1.0.0', sha256Out: sha })
    expect(stats.ok).toBe(true)
    expect(stats.remainingSymlinks).toBe(0)
    expect(stats.entries).toBeGreaterThanOrEqual(2)
    expect(stats.zipBytes).toBeGreaterThan(10)
    const sidecar = readFileSync(sha, 'utf8')
    expect(sidecar).toMatch(/^[0-9a-f]{64}  dsh-harness-1\.0\.0-win32-x64\.zip\n$/)
    const dest = join(root, 'extract')
    archiveMod.extractZip(out, dest)
    expect(readFileSync(join(dest, 'dsh-harness-1.0.0', 'package.json'), 'utf8')).toContain('1.0.0')
  })

  it.skipIf(isWin)('dereferences symlinks (TUI workspace packages) into real copies', () => {
    const root = scratch()
    const tree = join(root, 'tree')
    makeTree(tree, '1.0.0')
    const target = join(root, 'shared-package')
    mkdirSync(target, { recursive: true })
    writeFileSync(join(target, 'index.js'), 'export const x = 1\n')
    mkdirSync(join(tree, 'apps', 'enpoi-tui', 'node_modules', '@deepseek-ai'), { recursive: true })
    symlinkSync(target, join(tree, 'apps', 'enpoi-tui', 'node_modules', '@deepseek-ai', 'dsh-web'), 'dir')
    const out = join(root, 'out.zip')
    const stats = packMod.packWindowsRelease(tree, out, { top: 'top' })
    expect(stats.dereferenced.linksFound).toBe(1)
    expect(stats.dereferenced.copied).toBe(1)
    expect(stats.remainingSymlinks).toBe(0)
    const copied = join(tree, 'apps', 'enpoi-tui', 'node_modules', '@deepseek-ai', 'dsh-web')
    expect(lstatSync(copied).isSymbolicLink()).toBe(false)
    expect(readFileSync(join(copied, 'index.js'), 'utf8')).toContain('x = 1')
    const dest = join(root, 'extract')
    archiveMod.extractZip(out, dest)
    expect(readFileSync(join(dest, 'top', 'apps', 'enpoi-tui', 'node_modules', '@deepseek-ai', 'dsh-web', 'index.js'), 'utf8')).toContain('x = 1')
  })

  it('drops broken symlinks by default and fails only with strict links', () => {
    if (isWin) return
    const root = scratch()
    const tree = join(root, 'tree')
    makeTree(tree, '1.0.0')
    symlinkSync(join(root, 'missing-target'), join(tree, 'broken-link'), 'file')
    // Pruned packages can leave broken links; the packer removes them and counts.
    const stats = packMod.packWindowsRelease(tree, join(root, 'a.zip'))
    expect(stats.ok).toBe(true)
    expect(stats.dereferenced.brokenSkipped).toBe(1)
    expect(stats.remainingSymlinks).toBe(0)
    // --strict-links turns a broken link into a hard failure.
    const tree2 = join(root, 'tree2')
    makeTree(tree2, '1.0.0')
    symlinkSync(join(root, 'missing-target'), join(tree2, 'broken-link'), 'file')
    expect(() => packMod.packWindowsRelease(tree2, join(root, 'b.zip'), { allowBrokenLinks: false })).toThrow(/broken symlink/)
  })
})

describe('core health proof', () => {
  it('verifies the active tree structure and optional custom proof', async () => {
    const root = scratch()
    const ctx = makeCtx(root, { updatePath: false, noPath: true })
    const source = makeTree(join(root, 'release'), '1.0.0')
    await installMod.runInstall(ctx, { sourceTree: source, noService: true, updatePath: false })
    const ok = await core.defaultHealthProof(ctx, {})
    expect(ok.ok).toBe(true)
    const custom = await core.defaultHealthProof(ctx, { healthProof: () => false })
    expect(custom.ok).toBe(false)
    expect(custom.reason).toContain('custom health proof')
  })
})

describe('install.ps1 runtime verification', () => {
  it('re-checks an existing runtime, verifies the zip checksum, extracts to a temp folder and renames', () => {
    const script = readFileSync(join(process.cwd(), 'scripts', 'install.ps1'), 'utf8')
    expect(script).toContain('function Test-NodeRuntime')
    expect(script).toContain('if (Test-NodeRuntime $nodeExe $NodeVersion)')
    expect(script).toContain('existing Node runtime at $nodeDir is incomplete or damaged; replacing it')
    expect(script).toContain('Assert-FileSha256 -Path $zip -Expected $expected')
    expect(script).toContain('.node-tmp-')
    expect(script).toContain('Move-Item -LiteralPath $inner -Destination $nodeDir -Force')
    expect(script).toContain('.dsh-node-ok')
  })
})

describe('cli helpers', () => {
  it('renderSupervisorVbs avoids VBScript reserved keywords and quotes trailing backslashes', async () => {
    const shims = await load('shims.mjs')
    const vbs = shims.renderSupervisorVbs('C:\\Users\\adam\\dsh\\')
    expect(vbs).toContain('Generated by dsh lifecycle engine')
    expect(vbs).not.toMatch(/\bDim\b[^\r\n]*\bsub\b/i)
    expect(vbs).not.toMatch(/For Each sub In/i)
    expect(vbs).toContain('For Each subDir In folder.SubFolders')
    expect(vbs).toContain('String(bs * 2, "\\")')
  })

  it('VBS launcher prefers the bundled runtime and then the recorded node executable over PATH', () => {
    const vbs = shims.renderSupervisorVbs('C:\\dsh', 'C:\\Program Files\\nodejs\\node.exe')
    expect(vbs).toContain('preferredNode = "C:\\Program Files\\nodejs\\node.exe"')
    expect(vbs).toContain('If preferredNode <> "" And fso.FileExists(preferredNode) Then nodeExe = preferredNode')
    expect(vbs).toContain('If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"')
  })

  it('parses global flags and infers nothing from a source checkout path', async () => {
    const cli = await load('cli.mjs')
    const { global, rest } = cli.extractGlobalArgs(['update', '--prefix', '/tmp/p', '--json', '--apply', '--dsh-home=/tmp/h'])
    expect(global).toMatchObject({ prefix: '/tmp/p', dshHome: '/tmp/h', json: true })
    expect(rest).toEqual(['update', '--apply'])
    const root = scratch()
    const prefix = join(root, 'prefix')
    const scriptUrl = pathToFileURL(join(prefix, 'harness', '1.0.0', 'scripts', 'lifecycle', 'cli.mjs')).href
    expect(cli.inferPrefix(scriptUrl)).toBe(prefix)
    const sourceUrl = new URL('../../scripts/lifecycle/cli.mjs', import.meta.url).href
    expect(cli.inferPrefix(sourceUrl)).toBeUndefined()
  })

  it('treats --help as a question for every command, even after another flag', async () => {
    const cli = await load('cli.mjs')
    expect(cli.asksForHelp(['--help'])).toBe(true)
    expect(cli.asksForHelp(['--purge', '-h'])).toBe(true)
    expect(cli.asksForHelp(['help'])).toBe(true)
    expect(cli.asksForHelp(['--purge'])).toBe(false)
    expect(cli.asksForHelp(['--', '--help'])).toBe(false)
  })

  it('produces a deterministic run-id-like marker schema', () => {
    const root = scratch()
    const ctx = makeCtx(root)
    stateMod.writeUpdateRunMarker(ctx.prefix, {
      runId: '1-2', pid: 2, mode: 'plain', step: 0, steps: 6, phase: 'running',
      startedAt: '2026-01-01T00:00:00.000Z', logPath: '/t/log', version: '1.0.0', target: '1.0.0',
    })
    expect(stateMod.readUpdateRunMarker(ctx.prefix)).toMatchObject({ runId: '1-2', phase: 'running', step: 0, steps: 6 })
    expect(stateMod.isRunMarkerPath('/x/harness/.update-run.json')).toBe(true)
    expect(stateMod.isRunMarkerPath('/x/harness/.update.lock')).toBe(false)
  })

  it('treats fresh foreign-host locks with ISO startedAt or startedAtMs as alive until stale', () => {
    const now = Date.parse('2026-12-22T12:00:00.000Z')
    const freshIso = { pid: 42, host: 'other-host', startedAt: '2026-12-22T11:30:00.000Z' }
    const staleIso = { pid: 42, host: 'other-host', startedAt: '2026-12-22T01:00:00.000Z' }
    const freshMs = { pid: 42, host: 'other-host', startedAt: 'invalid', startedAtMs: now - 1000 }
    expect(lockMod.isOwnerAlive(freshIso, { host: 'local-host', now, isPidAlive: () => false })).toBe(true)
    expect(lockMod.isOwnerAlive(staleIso, { host: 'local-host', now, isPidAlive: () => true })).toBe(false)
    expect(lockMod.isOwnerAlive(freshMs, { host: 'local-host', now, isPidAlive: () => false })).toBe(true)
  })
})

function readdirSafe(dir: string): string[] {
  try { return fsMod.listDir(dir).map((entry: { name: string }) => entry.name) } catch { return [] }
}

// Keep imports referenced for typechecking/lint when a platform branch is skipped.
void createHash
void randomUUID
void pathToFileURL
void readlinkSync
void existsSync


function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dir: string, rel: string): void => {
    let names: string[] = []
    try { names = readdirSync(dir) } catch { return }
    for (const name of names.sort()) {
      const full = join(dir, name)
      const key = rel === '' ? name : `${rel}/${name}`
      let stat
      try { stat = lstatSync(full) } catch { continue }
      if (stat.isDirectory()) { out[`${key}/`] = 'dir'; walk(full, key) } else if (stat.isFile()) out[key] = readFileSync(full, 'utf8')
    }
  }
  walk(root, '')
  return out
}

describe('uninstall safety (dry-run, purge confirmation, data, cleanup)', () => {
  async function installed(root: string, overrides: Record<string, unknown> = {}) {
    const ctx = makeCtx(root, { updatePath: false, noPath: true, ...overrides })
    const source = makeTree(join(root, 'release'), '1.0.0')
    const result = await installMod.runInstall(ctx, { sourceTree: source, noService: true, updatePath: false })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    mkdirSync(join(ctx.dshHome, 'sessions'), { recursive: true })
    writeFileSync(join(ctx.dshHome, 'sessions', 'keep.json'), '{}')
    return ctx
  }

  it('uninstall --dry-run changes nothing and reports the plan', async () => {
    const root = scratch()
    const ctx = await installed(root)
    const before = snapshotTree(root)
    const result = await uninstallMod.runUninstall(ctx, { purge: true, confirmPurge: true, dryRun: true })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(result.dryRun).toBe(true)
    expect(result.wouldRemove.join('\n')).toContain(ctx.prefix)
    expect(result.wouldRemove.join('\n')).toContain(ctx.dshHome)
    expect(snapshotTree(root)).toEqual(before)
  })

  it('uninstall --purge without the typed word changes nothing and fails', async () => {
    const root = scratch()
    const ctx = await installed(root)
    const before = snapshotTree(root)
    const refused = await uninstallMod.runUninstall(ctx, { purge: true, readConfirmation: async () => 'nope' })
    expect(refused.ok).toBe(false)
    expect(refused.aborted).toBe(true)
    expect(snapshotTree(root)).toEqual(before)
    const missing = await uninstallMod.runUninstall(ctx, { purge: true })
    expect(missing.ok).toBe(false)
    expect(snapshotTree(root)).toEqual(before)
    const accepted = await uninstallMod.runUninstall(ctx, { purge: true, readConfirmation: async () => 'purge' })
    expect(accepted.ok, JSON.stringify(accepted)).toBe(true)
    expect(existsSync(ctx.prefix)).toBe(false)
    expect(existsSync(ctx.dshHome)).toBe(false)
  })

  it('clean --dry-run lists candidates and changes nothing', async () => {
    const root = scratch()
    const ctx = await installed(root)
    const harness = join(ctx.prefix, 'harness')
    mkdirSync(join(harness, '0.9.0.failed-20260101'), { recursive: true })
    writeFileSync(join(harness, '0.9.0.failed-20260101', 'x'), 'x')
    mkdirSync(join(harness, '.cache'), { recursive: true })
    writeFileSync(join(harness, '.cache', 'stale.zip'), 'stale')
    const before = snapshotTree(root)
    const result = await cleanMod.runClean(ctx, { dryRun: true })
    expect(result.ok).toBe(true)
    expect(result.dryRun).toBe(true)
    expect(result.wouldRemove.join('\n')).toContain('0.9.0.failed-20260101')
    expect(result.wouldRemove.join('\n')).toContain('.cache')
    expect(snapshotTree(root)).toEqual(before)
  })

  it('refuses a prefix with no install evidence and accepts an absent prefix', async () => {
    const root = scratch()
    const foreign = join(root, 'foreign')
    mkdirSync(foreign, { recursive: true })
    writeFileSync(join(foreign, 'keep.txt'), 'mine')
    const ctx = makeCtx(root, { prefix: foreign, dshHome: join(root, 'home'), updatePath: false, noPath: true })
    const refused = await uninstallMod.runUninstall(ctx, { keepData: true })
    expect(refused.ok).toBe(false)
    expect(refused.error).toContain('refusing to remove')
    expect(readFileSync(join(foreign, 'keep.txt'), 'utf8')).toBe('mine')
    const absent = makeCtx(root, { prefix: join(root, 'absent'), dshHome: join(root, 'home'), updatePath: false, noPath: true })
    const harmless = await uninstallMod.runUninstall(absent, { keepData: true })
    expect(harmless.ok, JSON.stringify(harmless)).toBe(true)
  })

  it('accepts a damaged install identified only by our marked launcher', async () => {
    const root = scratch()
    const prefix = join(root, 'prefix')
    const binDir = join(prefix, 'bin')
    mkdirSync(binDir, { recursive: true })
    writeFileSync(join(binDir, 'dsh-launch.mjs'), shims.renderShimLauncher(prefix))
    writeFileSync(join(prefix, 'keep.txt'), 'ours')
    const ctx = makeCtx(root, { prefix, dshHome: join(root, 'home'), binDir, updatePath: false, noPath: true })
    const result = await uninstallMod.runUninstall(ctx, { keepData: true })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(existsSync(prefix)).toBe(false)
  })

  it('refuses dangerous prefix and purge targets before any change, including dry-run', async () => {
    const root = scratch()
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    const env = { HOME: home, USERPROFILE: home, SystemRoot: join(root, 'Windows'), ProgramFiles: join(root, 'Program Files'), ProgramData: join(root, 'ProgramData') }
    for (const target of [home, root, '/', join(root, 'Windows'), join(root, 'Program Files'), join(root, 'ProgramData')]) {
      const ctx = makeCtx(root, { prefix: target, dshHome: join(root, 'data'), env, updatePath: false, noPath: true })
      const result = await uninstallMod.runUninstall(ctx, { keepData: true, dryRun: true })
      expect(result.ok, target).toBe(false)
      expect(result.error).toContain('refusing')
    }
    const prefix = join(root, 'prefix')
    const ctx = makeCtx(root, { prefix, dshHome: home, env, updatePath: false, noPath: true })
    const source = makeTree(join(root, 'release'), '1.0.0')
    await installMod.runInstall(ctx, { sourceTree: source, noService: true, updatePath: false })
    const before = snapshotTree(root)
    const purgeHome = await uninstallMod.runUninstall(ctx, { purge: true, confirmPurge: true, dryRun: true })
    expect(purgeHome.ok).toBe(false)
    expect(purgeHome.error).toContain('refusing to purge')
    expect(snapshotTree(root)).toEqual(before)
  })

  it('refuses to purge a DSH_HOME that does not look like harness data', async () => {
    const root = scratch()
    const prefix = join(root, 'prefix')
    const home = join(root, 'home')
    const ctx = makeCtx(root, { prefix, dshHome: home, updatePath: false, noPath: true })
    const source = makeTree(join(root, 'release'), '1.0.0')
    await installMod.runInstall(ctx, { sourceTree: source, noService: true, updatePath: false })
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'keep.txt'), 'not harness data')
    const before = snapshotTree(root)
    const refused = await uninstallMod.runUninstall(ctx, { purge: true, confirmPurge: true })
    expect(refused.ok).toBe(false)
    expect(refused.error).toContain('no known harness data entries')
    expect(snapshotTree(root)).toEqual(before)
    // An empty DSH_HOME is allowed.
    rmSync(join(home, 'keep.txt'), { force: true })
    const empty = await uninstallMod.runUninstall(ctx, { purge: true, confirmPurge: true })
    expect(empty.ok, JSON.stringify(empty)).toBe(true)
    expect(existsSync(home)).toBe(false)
  })

  it('removes a prefix link only and never follows it; links inside the tree are unlinked', async () => {
    const root = scratch()
    const target = join(root, 'target')
    const prefix = join(root, 'prefix-link')
    const home = join(root, 'home')
    mkdirSync(join(target, 'harness', '1.0.0'), { recursive: true })
    writeFileSync(join(target, 'harness', 'install-state.json'), JSON.stringify({ version: '1.0.0', dshHome: home }))
    writeFileSync(join(target, 'keep.txt'), 'target data')
    symlinkSync(target, prefix, 'dir')
    const ctx = makeCtx(root, { prefix, dshHome: home, updatePath: false, noPath: true })
    const result = await uninstallMod.runUninstall(ctx, { keepData: true })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(existsSync(prefix)).toBe(false)
    expect(readFileSync(join(target, 'keep.txt'), 'utf8')).toBe('target data')
    // A link inside the prefix tree is removed as a link, not followed.
    const prefix2 = join(root, 'prefix2')
    const outside = join(root, 'outside')
    mkdirSync(join(prefix2, 'harness', '1.0.0'), { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'keep.txt'), 'outside data')
    writeFileSync(join(prefix2, 'harness', 'install-state.json'), JSON.stringify({ version: '1.0.0', dshHome: home }))
    symlinkSync(outside, join(prefix2, 'harness', '1.0.0', 'linked'), 'dir')
    const ctx2 = makeCtx(root, { prefix: prefix2, dshHome: home, updatePath: false, noPath: true })
    const result2 = await uninstallMod.runUninstall(ctx2, { keepData: true })
    expect(result2.ok, JSON.stringify(result2)).toBe(true)
    expect(existsSync(prefix2)).toBe(false)
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('outside data')
  })

  it('refuses uninstall while an update holds the lock, reclaims a stale lock, and releases its own', async () => {
    const root = scratch()
    const ctx = await installed(root)
    const lockPath = lockMod.updateLockPath(ctx.prefix)
    const live = lockMod.acquireLock(lockPath, { host: ctx.hostname, pid: 888, isPidAlive: (pid: number) => pid === 888 })
    ctx.isPidAlive = (pid: number) => pid === 888
    const before = snapshotTree(root)
    const busy = await uninstallMod.runUninstall(ctx, { keepData: true })
    expect(busy.ok).toBe(false)
    expect(busy.busy).toBe(true)
    expect(busy.error).toContain('holds the lock')
    expect(snapshotTree(root)).toEqual(before)
    lockMod.releaseLock(lockPath, live.owner)
    // A stale lock (dead owner) must not block uninstall.
    const stale = lockMod.acquireLock(lockPath, { host: ctx.hostname, pid: 999, isPidAlive: () => false })
    expect(stale.ok).toBe(true)
    ctx.isPidAlive = () => false
    const result = await uninstallMod.runUninstall(ctx, { keepData: true })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(existsSync(ctx.prefix)).toBe(false)
    expect(existsSync(lockPath)).toBe(false)
  })

  it('refuses to delete files when the service/supervisor cannot be stopped', async () => {
    const root = scratch()
    const ctx = await installed(root)
    ctx.service = {
      supported: true,
      task: 'dsh-web-test',
      manager: 'schtasks',
      install: () => ({ ok: true, task: 'dsh-web-test' }),
      uninstall: () => ({ ok: false, stillRunning: true, error: 'could not stop supervisor pid 77' }),
    }
    const before = snapshotTree(root)
    const result = await uninstallMod.runUninstall(ctx, { keepData: true })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('could not stop')
    expect(snapshotTree(root)).toEqual(before)
  })

  it('service uninstall does not delete the task when the supervisor stays alive', () => {
    const root = scratch()
    const prefix = join(root, 'prefix')
    const home = join(root, 'home')
    mkdirSync(join(home, 'state'), { recursive: true })
    writeFileSync(serviceAdapter.supervisorStatePath(home), JSON.stringify({
      schema: 1, pid: 77, status: 'running', generation: 1, childPid: 88, prefix, dshHome: home,
    }))
    const calls: Array<{ args?: readonly string[] }> = []
    let clock = 1_000_000
    const adapter = serviceAdapter.createWindowsService({
      platform: 'win32', node: 'node', prefix, dshHome: home, port: 3080,
      supervisorScript: join(prefix, 'bin', 'dsh-supervisor.mjs'),
      now: () => clock,
      sleep: (ms: number) => { clock += ms },
      isPidAlive: () => true,
      readCommandLine: () => `node ${join(prefix, 'bin', 'dsh-supervisor.mjs')} --prefix ${prefix} --dsh-home ${home}`,
      run: (plan: { args?: readonly string[] }) => { calls.push(plan); return { ok: true, status: 0, stdout: '', stderr: '' } },
    })
    const result = adapter.uninstall()
    expect(result.ok).toBe(false)
    expect(result.stillRunning).toBe(true)
    expect(calls.some(plan => plan.args?.includes('/Delete'))).toBe(false)
  })

  it('refuses --no-service while a supervisor is running', async () => {
    const root = scratch()
    const ctx = await installed(root)
    ctx.service = {
      supported: true,
      task: 'dsh-web-test',
      manager: 'schtasks',
      status: () => ({ ok: true, running: true }),
      uninstall: () => ({ ok: true }),
    }
    const before = snapshotTree(root)
    const result = await uninstallMod.runUninstall(ctx, { keepData: true, noService: true })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('supervisor is running')
    expect(snapshotTree(root)).toEqual(before)
  })

  it('purge removes a DSH_HOME link only and never follows it', async () => {
    const root = scratch()
    const prefix = join(root, 'prefix')
    const target = join(root, 'data-target')
    const link = join(root, 'home-link')
    const ctx = makeCtx(root, { prefix, dshHome: link, updatePath: false, noPath: true })
    const source = makeTree(join(root, 'release'), '1.0.0')
    await installMod.runInstall(ctx, { sourceTree: source, noService: true, updatePath: false })
    mkdirSync(join(target, 'sessions'), { recursive: true })
    writeFileSync(join(target, 'sessions', 'keep.json'), '{}')
    symlinkSync(target, link, 'dir')
    const result = await uninstallMod.runUninstall(ctx, { purge: true, confirmPurge: true })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(existsSync(link)).toBe(false)
    expect(readFileSync(join(target, 'sessions', 'keep.json'), 'utf8')).toBe('{}')
  })

  it('uninstall --purge --keep-data is refused without changing anything', async () => {
    const root = scratch()
    const ctx = await installed(root)
    const before = snapshotTree(root)
    const result = await uninstallMod.runUninstall(ctx, { purge: true, keepData: true, confirmPurge: true })
    expect(result.ok).toBe(false)
    expect(snapshotTree(root)).toEqual(before)
  })

  it('uninstall --keep-data preserves DSH_HOME even when it lives inside the prefix', async () => {
    const root = scratch()
    const prefix = join(root, 'prefix')
    const ctx = await installed(root, { dshHome: join(prefix, 'home') })
    const result = await uninstallMod.runUninstall(ctx, { keepData: true })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(result.prefixKeptForData).toBe(true)
    expect(existsSync(join(ctx.dshHome, 'sessions', 'keep.json'))).toBe(true)
    expect(existsSync(join(prefix, 'harness'))).toBe(false)
    expect(existsSync(join(prefix, 'bin'))).toBe(false)
  })

  it('uninstall --purge removes ~/.dsh-tui and only on purge', async () => {
    const root = scratch()
    const ctx = await installed(root, { env: { USERPROFILE: root } })
    const tui = join(root, '.dsh-tui')
    mkdirSync(tui, { recursive: true })
    writeFileSync(join(tui, 'state.json'), '{}')
    const kept = await uninstallMod.runUninstall(ctx, { keepData: true })
    expect(kept.ok).toBe(true)
    expect(existsSync(join(tui, 'state.json'))).toBe(true)
    const ctx2 = await installed(join(root, 'second'), { env: { USERPROFILE: join(root, 'second') } })
    const tui2 = join(root, 'second', '.dsh-tui')
    mkdirSync(tui2, { recursive: true })
    writeFileSync(join(tui2, 'state.json'), '{}')
    const purged = await uninstallMod.runUninstall(ctx2, { purge: true, confirmPurge: true })
    expect(purged.ok, JSON.stringify(purged)).toBe(true)
    expect(purged.tuiRemoved).toBe(true)
    expect(existsSync(tui2)).toBe(false)
  })

  it('uninstall releases only our own Tailscale serve mapping', async () => {
    const root = scratch()
    const ctx = await installed(root)
    const state = stateMod.readInstallState(ctx.prefix)
    stateMod.writeInstallState(ctx.prefix, { ...state, tailnet: { enabled: true, auto: true, httpsPort: 8443 } })
    const plans: Array<{ command: string; args: string[] }> = []
    ctx.env = { DSH_TAILSCALE_BIN: 'C:\\tailscale\\tailscale.exe' }
    ctx.tailscaleCapture = (_command: string, args: string[]) => args.includes('--json')
      ? JSON.stringify({ TCP: { '8443': { HTTPS: true } }, Web: { 'host:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3080' } } } } })
      : undefined
    ctx.tailscaleRunPlan = (plan: { command: string; args: string[] }) => { plans.push(plan); return { ok: true, status: 0 } }
    const result = await uninstallMod.runUninstall(ctx, { keepData: true })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(result.tailscale).toMatchObject({ released: true, httpsPort: 8443 })
    expect(plans).toHaveLength(1)
    expect(plans[0]!.args).toEqual(['serve', '--https=8443', 'off'])
  })

  it('uninstall leaves a foreign Tailscale mapping and an unreadable status untouched', async () => {
    const root = scratch()
    const ctx = await installed(root)
    const state = stateMod.readInstallState(ctx.prefix)
    stateMod.writeInstallState(ctx.prefix, { ...state, tailnet: { enabled: true, auto: true, httpsPort: 8443 } })
    const plans: Array<{ command: string; args: string[] }> = []
    ctx.env = { DSH_TAILSCALE_BIN: 'C:\\tailscale\\tailscale.exe' }
    ctx.tailscaleRunPlan = (plan: { command: string; args: string[] }) => { plans.push(plan); return { ok: true, status: 0 } }
    ctx.tailscaleCapture = () => JSON.stringify({ TCP: { '8443': { HTTPS: true } }, Web: { 'host:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:9999' } } } } })
    const foreign = await uninstallMod.runUninstall(ctx, { keepData: true, keepPrefix: true })
    expect(foreign.tailscale).toMatchObject({ skipped: true, status: 'foreign' })
    expect(plans).toEqual([])
    ctx.tailscaleCapture = () => undefined
    const unknown = await uninstallMod.runUninstall(ctx, { keepData: true, keepPrefix: true })
    expect(unknown.tailscale).toMatchObject({ skipped: true, status: 'unknown' })
    expect(plans).toEqual([])
  })

  it('uninstall removes the Scheduled Task and firewall rule even with a missing install-state', async () => {
    const root = scratch()
    const ctx = makeCtx(root, { updatePath: false, noPath: true })
    const calls: string[] = []
    ctx.service = {
      supported: true,
      task: 'dsh-web-test',
      manager: 'schtasks',
      install: () => ({ ok: true, task: 'dsh-web-test' }),
      uninstall: () => { calls.push('uninstall'); return { ok: true, taskRemoved: true } },
    }
    const source = makeTree(join(root, 'release'), '1.0.0')
    await installMod.runInstall(ctx, { sourceTree: source, noService: false, updatePath: false })
    rmSync(join(ctx.prefix, 'harness', 'install-state.json'), { force: true })
    const result = await uninstallMod.runUninstall(ctx, { keepData: true })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(calls).toEqual(['uninstall'])
    const plans = ctx.plans as Array<{ command: string; args: string[] }>
    expect(plans.some(plan => plan.command === 'netsh.exe' && plan.args.join(' ').includes('name=Enpoi Harness (dsh)'))).toBe(true)
  })

  it('uninstall from the bundled runtime keeps runtime, schedules a detached cleanup, and a new install cancels it', async () => {
    const root = scratch()
    const ctx = await installed(root)
    const bundledNode = join(ctx.prefix, 'runtime', 'node', '24.22.3', 'node.exe')
    ctx.node = bundledNode
    mkdirSync(join(ctx.prefix, 'runtime', 'node', '24.22.3'), { recursive: true })
    writeFileSync(bundledNode, 'node')
    writeFileSync(join(ctx.prefix, 'runtime', 'other.txt'), 'x')
    writeFileSync(join(ctx.prefix, 'sibling.txt'), 'x')
    const spawns: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = []
    ctx.spawnDetached = (command: string, args: string[], options: Record<string, unknown>) => {
      spawns.push({ command, args, options })
      return { unref: () => {} }
    }
    const result = await uninstallMod.runUninstall(ctx, { keepData: true })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(existsSync(join(ctx.prefix, 'sibling.txt'))).toBe(false)
    expect(existsSync(join(ctx.prefix, 'runtime', 'node', '24.22.3', 'node.exe'))).toBe(true)
    expect(result.runtimeCleanup).toMatchObject({ ok: true, scheduled: true, removesEmptyPrefix: true })
    expect(result.prefixRemoved).toBe(false)
    expect(spawns).toHaveLength(1)
    expect(spawns[0]!.options).toMatchObject({ detached: true, windowsHide: true })
    // A working directory inside the prefix would keep Windows from removing it.
    expect(uninstallMod.isInsidePath(ctx.prefix, spawns[0]!.options.cwd as string)).toBe(false)
    // PowerShell 5.1 must not inherit the module path of a PowerShell 7 caller.
    expect(Object.keys(spawns[0]!.options.env as object).map(key => key.toUpperCase())).not.toContain('PSMODULEPATH')
    expect(uninstallMod.windowsPowerShellEnv({ PSModulePath: 'x', Path: 'y' })).toEqual({ Path: 'y' })
    // Started through `start`: a direct child PowerShell dies with node on Windows.
    expect(spawns[0]!.command).toBe('cmd.exe')
    expect(spawns[0]!.args).toContain('start')
    expect(spawns[0]!.args.join(' ').length).toBeLessThan(4000)
    const encoded = spawns[0]!.args[spawns[0]!.args.indexOf('-EncodedCommand') + 1]!
    const loader = Buffer.from(encoded, 'base64').toString('utf16le')
    const scriptFile = /\$file = '([^']+)'/u.exec(loader)![1]!
    const script = readFileSync(scriptFile, 'utf8')
    rmSync(scriptFile, { force: true })
    expect(script).toContain(join(ctx.prefix, 'runtime'))
    expect(script).toContain('.dsh-uninstall-token')
    expect(script).toContain('Remove-Item -LiteralPath $runtime -Recurse -Force')
    // A busy file is retried, and every round checks the token before deleting.
    const loop = script.slice(script.lastIndexOf('while ((Get-Date) -lt $deadline)'))
    expect(loop.indexOf('$current -ne $expected')).toBeGreaterThan(0)
    expect(loop.indexOf('$current -ne $expected')).toBeLessThan(loop.indexOf('Remove-Item'))
    expect(loop).toContain('Start-Sleep -Milliseconds 1000')
    expect(script).toContain('$remaining = @(Get-ChildItem -LiteralPath $prefix -Force')
    expect(script).toContain('if ($remaining.Count -eq 0) { Remove-Item -LiteralPath $prefix -Force')
    const tokenFile = join(ctx.prefix, 'runtime', '.dsh-uninstall-token')
    expect(existsSync(tokenFile)).toBe(true)
    // A new install starting straight away cancels the pending cleanup.
    const source = makeTree(join(root, 'release2'), '1.0.1')
    const reinstalled = await installMod.runInstall(ctx, { sourceTree: source, noService: true, updatePath: false })
    expect(reinstalled.ok, JSON.stringify(reinstalled)).toBe(true)
    expect(existsSync(tokenFile)).toBe(false)
  })

  it('uninstall uses the recorded custom bin directory when --bin-dir is omitted', async () => {
    const root = scratch()
    const customBin = join(root, 'custom-bin')
    const ctx = makeCtx(root, { binDir: customBin, updatePath: false, noPath: true })
    const source = makeTree(join(root, 'release'), '1.0.0')
    const installedResult = await installMod.runInstall(ctx, { sourceTree: source, noService: true, updatePath: false })
    expect(installedResult.ok, JSON.stringify(installedResult)).toBe(true)
    expect(existsSync(join(customBin, 'dsh.cmd'))).toBe(true)
    const { binDir: _omitted, ...plain } = makeCtx(root, { updatePath: false, noPath: true })
    const result = await uninstallMod.runUninstall(plain, { keepData: true })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(existsSync(join(customBin, 'dsh.cmd'))).toBe(false)
    expect(existsSync(join(customBin, 'dsh-launch.mjs'))).toBe(false)
  })

  it('uninstall is harmless when run a second time', async () => {
    const root = scratch()
    const ctx = await installed(root)
    const first = await uninstallMod.runUninstall(ctx, { keepData: true })
    expect(first.ok, JSON.stringify(first)).toBe(true)
    const second = await uninstallMod.runUninstall(ctx, { keepData: true })
    expect(second.ok, JSON.stringify(second)).toBe(true)
    expect(existsSync(ctx.dshHome)).toBe(true)
  })

  it('handles prefixes and homes with spaces and non-ASCII names', async () => {
    const root = scratch()
    const base = join(root, 'Café User')
    const prefix = join(base, 'My Prefix')
    const home = join(base, 'My Home')
    const ctx = makeCtx(root, { prefix, dshHome: home, binDir: join(prefix, 'bin'), updatePath: false, noPath: true })
    const source = makeTree(join(root, 'release'), '1.0.0')
    const installedResult = await installMod.runInstall(ctx, { sourceTree: source, noService: true, updatePath: false })
    expect(installedResult.ok, JSON.stringify(installedResult)).toBe(true)
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'keep.txt'), 'data')
    const result = await uninstallMod.runUninstall(ctx, { keepData: true })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(existsSync(prefix)).toBe(false)
    expect(existsSync(join(home, 'keep.txt'))).toBe(true)
  })
})

describe('cli flag safety', () => {
  it('refuses unknown flags, values on boolean flags, positionals and single-dash tokens', () => {
    expect(cliMod.validateCommandFlags('uninstall', { pruge: true })).toContain('unknown option --pruge')
    expect(cliMod.validateCommandFlags('uninstall', { purge: 'yes' })).toContain('does not take a value')
    expect(cliMod.validateCommandFlags('uninstall', { purge: true, 'confirm-purge': true })).toBeUndefined()
    expect(cliMod.validateCommandFlags('install', { purge: true })).toContain('unknown option --purge')
    expect(cliMod.validateCommandFlags('update', {})).toBeUndefined()
    for (const command of ['install', 'update', 'repair', 'clean', 'uninstall']) {
      expect(cliMod.validateCommandFlags(command, {}, ['dry-run'])).toContain('unexpected argument')
      expect(cliMod.validateCommandFlags(command, {}, ['-n'])).toContain('unexpected argument')
      expect(cliMod.validateCommandFlags(command, {}, ['-dry-run'])).toContain('unexpected argument')
    }
  })

  it('cli refuses mistyped flags and positionals; --help/-h change nothing through cli and shim', () => {
    const root = scratch()
    const prefix = join(root, 'prefix')
    const home = join(root, 'home')
    const binDir = join(prefix, 'bin')
    const source = makeTree(join(root, 'release'), '1.0.0')
    cpSync(join(process.cwd(), 'scripts', 'lifecycle'), join(source, 'scripts', 'lifecycle'), { recursive: true })
    const env = { ...process.env, HOME: root, USERPROFILE: root, DSH_HOME: home }
    const cli = join(process.cwd(), 'scripts', 'lifecycle', 'cli.mjs')
    const runCli = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env, timeout: 60_000 })
    const install = runCli(['install', '--prefix', prefix, '--dsh-home', home, '--bin-dir', binDir, '--source', source, '--no-service', '--no-path'])
    expect(install.status, install.stderr).toBe(0)
    mkdirSync(join(home, 'sessions'), { recursive: true })
    writeFileSync(join(home, 'sessions', 'keep.json'), '{}')
    const before = snapshotTree(root)
    for (const args of [
      ['uninstall', '-dry-run', '--prefix', prefix, '--dsh-home', home, '--bin-dir', binDir],
      ['uninstall', 'dry-run', '--prefix', prefix, '--dsh-home', home, '--bin-dir', binDir],
      ['uninstall', '-n', '--prefix', prefix, '--dsh-home', home, '--bin-dir', binDir],
      ['install', 'extra', '--prefix', prefix, '--dsh-home', home, '--bin-dir', binDir],
      ['update', '-n', '--prefix', prefix, '--dsh-home', home, '--bin-dir', binDir],
      ['repair', 'extra', '--prefix', prefix, '--dsh-home', home, '--bin-dir', binDir],
      ['clean', '-n', '--prefix', prefix, '--dsh-home', home, '--bin-dir', binDir],
    ]) {
      const result = runCli(args)
      expect(result.status, `${args.join(' ')}: ${result.stderr}`).not.toBe(0)
      expect(snapshotTree(root)).toEqual(before)
    }
    for (const helpFlag of ['--help', '-h']) {
      const direct = runCli(['uninstall', helpFlag, '--prefix', prefix, '--dsh-home', home, '--bin-dir', binDir])
      expect(direct.status, direct.stderr).toBe(0)
      expect(direct.stdout).toContain('Usage:')
      expect(snapshotTree(root)).toEqual(before)
      const shim = spawnSync(process.execPath, [join(binDir, 'dsh-launch.mjs'), 'uninstall', helpFlag], { encoding: 'utf8', env, timeout: 60_000 })
      expect(shim.status, shim.stderr).toBe(0)
      expect(shim.stdout).toContain('Usage:')
      expect(snapshotTree(root)).toEqual(before)
    }
  })

  it('service, worker and tailscale refuse unknown flags before any action', () => {
    expect(cliMod.validateServiceArgs(['uninstall', '--pruge'])).toContain('unexpected argument')
    expect(cliMod.validateServiceArgs(['uninstall', '-n'])).toContain('unexpected argument')
    expect(cliMod.validateServiceArgs(['install', '--no-start'])).toBeUndefined()
    expect(cliMod.validateServiceArgs(['logs', '--lines', '50'])).toBeUndefined()
    expect(cliMod.validateServiceArgs(['logs', '--lines'])).toContain('requires a value')
    expect(cliMod.validateWorkerArgs(['uninstall', '--pruge'])).toContain('unknown option')
    expect(cliMod.validateWorkerArgs(['uninstall', '-n'])).toContain('unknown option')
    expect(cliMod.validateWorkerArgs(['uninstall', '--purge', '--home', 'x'])).toBeUndefined()
    expect(cliMod.validateWorkerArgs(['uninstall', 'extra'])).toContain('unexpected argument')
    expect(cliMod.validateTailscaleArgs(['stop', '--pruge'])).toContain('unexpected argument')
    expect(cliMod.validateTailscaleArgs(['stop', '-n'])).toContain('unexpected argument')
    expect(cliMod.validateTailscaleArgs(['serve', '--port', '8443'])).toBeUndefined()
    expect(cliMod.validateTailscaleArgs(['serve', '--port=8443'])).toBeUndefined()
  })

  it('cli refuses unknown flags on service, worker and tailscale without changing anything', () => {
    const root = scratch()
    const prefix = join(root, 'prefix')
    const home = join(root, 'home')
    const binDir = join(prefix, 'bin')
    const source = makeTree(join(root, 'release'), '1.0.0')
    const env = { ...process.env, HOME: root, USERPROFILE: root, DSH_HOME: home }
    const cli = join(process.cwd(), 'scripts', 'lifecycle', 'cli.mjs')
    const runCli = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env, timeout: 60_000 })
    const install = runCli(['install', '--prefix', prefix, '--dsh-home', home, '--bin-dir', binDir, '--source', source, '--no-service', '--no-path'])
    expect(install.status, install.stderr).toBe(0)
    const before = snapshotTree(root)
    for (const args of [
      ['service', 'uninstall', '--pruge', '--prefix', prefix, '--dsh-home', home],
      ['service', 'uninstall', '-n', '--prefix', prefix, '--dsh-home', home],
      ['worker', 'uninstall', '--pruge', '--prefix', prefix, '--dsh-home', home],
      ['worker', 'uninstall', '-n', '--prefix', prefix, '--dsh-home', home],
      ['tailscale', 'stop', '--pruge', '--prefix', prefix, '--dsh-home', home],
      ['tailscale', 'stop', '-n', '--prefix', prefix, '--dsh-home', home],
    ]) {
      const result = runCli(args)
      expect(result.status, `${args.join(' ')}: ${result.stderr}`).not.toBe(0)
      expect(snapshotTree(root)).toEqual(before)
    }
  })

  it('cli uninstall --dry-run changes nothing; purge without the word fails; piped word works', () => {
    const root = scratch()
    const prefix = join(root, 'prefix')
    const home = join(root, 'home')
    const binDir = join(prefix, 'bin')
    const source = makeTree(join(root, 'release'), '1.0.0')
    const env = { ...process.env, HOME: root, USERPROFILE: root, DSH_HOME: home }
    const cli = join(process.cwd(), 'scripts', 'lifecycle', 'cli.mjs')
    const runCli = (args: string[], input?: string) => spawnSync(process.execPath, [cli, ...args], {
      encoding: 'utf8', env, input, timeout: 60_000,
    })
    const install = runCli(['install', '--prefix', prefix, '--dsh-home', home, '--bin-dir', binDir, '--source', source, '--no-service', '--no-path'])
    expect(install.status, install.stderr).toBe(0)
    mkdirSync(join(home, 'sessions'), { recursive: true })
    writeFileSync(join(home, 'sessions', 'keep.json'), '{}')
    const before = snapshotTree(root)
    const dry = runCli(['uninstall', '--purge', '--dry-run', '--no-path', '--no-service', '--prefix', prefix, '--dsh-home', home, '--bin-dir', binDir])
    expect(dry.status, dry.stderr).toBe(0)
    expect(snapshotTree(root)).toEqual(before)
    const refused = runCli(['uninstall', '--purge', '--no-path', '--no-service', '--prefix', prefix, '--dsh-home', home, '--bin-dir', binDir], '')
    expect(refused.status).not.toBe(0)
    expect(snapshotTree(root)).toEqual(before)
    const typo = runCli(['uninstall', '--pruge', '--no-path', '--no-service', '--prefix', prefix, '--dsh-home', home, '--bin-dir', binDir])
    expect(typo.status).not.toBe(0)
    expect(snapshotTree(root)).toEqual(before)
    const unsupported = runCli(['update', '--dry-run', '--prefix', prefix, '--dsh-home', home, '--bin-dir', binDir])
    expect(unsupported.status).not.toBe(0)
    expect(snapshotTree(root)).toEqual(before)
    const purged = runCli(['uninstall', '--purge', '--no-path', '--no-service', '--prefix', prefix, '--dsh-home', home, '--bin-dir', binDir], 'purge\n')
    expect(purged.status, purged.stderr).toBe(0)
    expect(existsSync(prefix)).toBe(false)
    expect(existsSync(home)).toBe(false)
  })
})

describe('install/update failure paths', () => {
  it('install reports a staging copy failure without switching the pointer', async () => {
    const root = scratch()
    const realFs = (await import('node:fs')).default
    const fsProxy = Object.create(realFs)
    fsProxy.copyFileSync = () => { const error = new Error('no space left on device') as Error & { code: string }; error.code = 'ENOSPC'; throw error }
    const ctx = makeCtx(root, { updatePath: false, noPath: true, fs: fsProxy })
    const source = makeTree(join(root, 'release'), '1.0.0')
    const result = await installMod.runInstall(ctx, { sourceTree: source, noService: true, updatePath: false })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('could not stage')
    expect(pointer.readActivePointer(ctx.prefix)).toBeUndefined()
    expect(stateMod.readInstallState(ctx.prefix)).toBeUndefined()
  })

  it('update restarts the old service when the staged tree cannot be moved into place', async () => {
    const root = scratch()
    const ctx = makeCtx(root, { updatePath: false, noPath: true })
    const calls: string[] = []
    ctx.service = {
      supported: true,
      task: 'dsh-web-test',
      manager: 'schtasks',
      install: () => ({ ok: true, task: 'dsh-web-test' }),
      ensureTaskSettings: () => ({ ok: true }),
      status: () => ({ ok: true, running: true }),
      stop: () => { calls.push('stop'); return { ok: true } },
      restart: () => { calls.push('restart'); return { ok: true } },
      uninstall: () => ({ ok: true }),
    }
    const source1 = makeTree(join(root, 'release-1'), '1.0.0')
    const installed = await installMod.runInstall(ctx, { sourceTree: source1, noService: false, updatePath: false })
    expect(installed.ok, JSON.stringify(installed)).toBe(true)
    const realFs = (await import('node:fs')).default
    const fsProxy = Object.create(realFs)
    fsProxy.renameSync = (from: string, to: string) => {
      if (String(from).includes('.staging-') && String(to).endsWith('2.0.0')) {
        const error = new Error('locked') as Error & { code: string }; error.code = 'EPERM'; throw error
      }
      return realFs.renameSync(from, to)
    }
    const updateCtx = makeCtx(root, { updatePath: false, noPath: true, fs: fsProxy, retry: { attempts: 1 }, service: ctx.service })
    const source2 = makeTree(join(root, 'release-2'), '2.0.0')
    const result = await updateMod.runUpdate(updateCtx, { sourceTree: source2, targetVersion: '2.0.0', updatePath: false })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('could not move the staged tree')
    expect(calls).toContain('stop')
    expect(calls).toContain('restart')
    expect(pointer.readActivePointer(ctx.prefix).version).toBe('1.0.0')
  })

})

describe('service/firewall idempotence', () => {
  it('service uninstall is a no-op when the task does not exist', () => {
    const root = scratch()
    const calls: Array<{ args?: readonly string[] }> = []
    const adapter = serviceAdapter.createWindowsService({
      platform: 'win32',
      node: 'C:\\node\\node.exe',
      prefix: join(root, 'prefix'),
      dshHome: join(root, 'home'),
      port: 3080,
      supervisorScript: 'C:\\prefix\\bin\\dsh-supervisor.mjs',
      run: (plan: { args?: readonly string[] }) => {
        calls.push(plan)
        if (plan.args?.includes('/FO') && plan.args?.includes('CSV')) {
          return { ok: true, status: 0, stdout: '"\\other-task","N/A","Ready"\r\n', stderr: '' }
        }
        return { ok: true, status: 0, stdout: '', stderr: '' }
      },
    })
    const result = adapter.uninstall()
    expect(result.ok).toBe(true)
    expect(result.taskRemoved).toBe(false)
    expect(calls.some(plan => plan.args?.includes('/Delete'))).toBe(false)
  })

  it('service uninstall reports an unknown task state instead of success when listing fails', () => {
    const root = scratch()
    const calls: Array<{ args?: readonly string[] }> = []
    const adapter = serviceAdapter.createWindowsService({
      platform: 'win32',
      node: 'C:\\node\\node.exe',
      prefix: join(root, 'prefix'),
      dshHome: join(root, 'home'),
      port: 3080,
      supervisorScript: 'C:\\prefix\\bin\\dsh-supervisor.mjs',
      run: (plan: { args?: readonly string[] }) => {
        calls.push(plan)
        if (plan.args?.includes('/FO') && plan.args?.includes('CSV')) return { ok: false, status: 5, stdout: '', stderr: 'access denied' }
        return { ok: true, status: 0, stdout: '', stderr: '' }
      },
    })
    const result = adapter.uninstall()
    expect(result.ok).toBe(false)
    expect(result.unknown).toBe(true)
    expect(result.taskRemoved).toBe(false)
    expect(calls.some(plan => plan.args?.includes('/Delete'))).toBe(false)
  })

  it('removes our named firewall rule even for a non-bundled node, program rules only for bundled', () => {
    const calls: string[] = []
    const run = (plan: { args: string[] }): { ok: boolean } => { calls.push(plan.args.join(' ')); return { ok: true } }
    const prefix = 'C:\\Users\\a\\AppData\\Local\\dsh'
    netMod.removeFirewallAccess({ platform: 'win32', prefix, node: 'C:\\Program Files\\nodejs\\node.exe', run })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('name=Enpoi Harness (dsh)')
    calls.length = 0
    const bundled = 'c:\\users\\a\\appdata\\local\\dsh\\runtime\\node\\24\\node.exe'
    netMod.removeFirewallAccess({ platform: 'win32', prefix, node: bundled, run })
    expect(calls).toHaveLength(2)
    expect(calls[1]).toContain(`program=${bundled}`)
  })
})
