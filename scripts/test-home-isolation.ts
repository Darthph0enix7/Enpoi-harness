/**
 * Give every Vitest worker a throwaway HOME and DSH_HOME, and refuse writes
 * that resolve to the operator's real home or harness home.
 *
 * Tests that instantiate a service with its default path (for example
 * `PeerAdminService`'s audit log) or that create scratch directories under
 * `homedir()` must never touch the live installation. This setup runs before
 * test modules import, so import-time defaults such as
 * `DEFAULT_EXEC_AUDIT_PATH` resolve under the throwaway root. The filesystem
 * guard then fails the test if any write still targets the real home or the
 * real harness home, including a path captured before this setup ran.
 *
 * @module
 */

import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const realHome = homedir()
const realDshHome = resolveDshHome(process.env.DSH_HOME, realHome, '.dsh')
const realAgentsHome = resolveDshHome(process.env.DSH_AGENTS_HOME, realHome, '.agents')

/** Expand `~` and resolve one harness-home environment value. */
function resolveDshHome(value: string | undefined, home: string, fallback: string): string {
  const trimmed = value?.trim() ?? ''
  if (trimmed === '') return join(home, fallback)
  if (trimmed === '~') return resolve(home)
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return resolve(home, trimmed.slice(2))
  return resolve(trimmed)
}

/** Whether `child` is `base` or lies below it. */
function isWithin(child: string, base: string): boolean {
  const normalizedChild = process.platform === 'win32' ? child.toLowerCase() : child
  const normalizedBase = process.platform === 'win32' ? base.toLowerCase() : base
  return normalizedChild === normalizedBase || normalizedChild.startsWith(`${normalizedBase}${sep}`)
}

/**
 * Create the throwaway root outside `/tmp` when possible. Several suites treat
 * `/tmp` and `tmpdir()` as scratch space (workspace-changes excludes them,
 * sandbox policies grant them), so a HOME under `/tmp` would change their
 * meaning. `/var/tmp` keeps the throwaway home outside both.
 */
function createRoot(): string {
  const candidates = process.platform === 'win32' ? [tmpdir()] : ['/var/tmp', '/tmp', tmpdir()]
  for (const candidate of candidates) {
    const resolved = resolve(candidate)
    if (isWithin(resolved, realHome) || isWithin(resolved, realDshHome)) continue
    try {
      return fs.mkdtempSync(join(resolved, 'dsh-test-home-'))
    } catch {
      // Try the next candidate.
    }
  }
  return fs.mkdtempSync(join(tmpdir(), 'dsh-test-home-'))
}

const root = createRoot()
const home = join(root, 'home')
const dshHome = join(root, 'dsh')
const agentsHome = join(root, 'agents')
const tempDir = join(root, 'tmp')
for (const directory of [home, dshHome, agentsHome, tempDir]) {
  // Owner-only whatever the umask is: clean-up code refuses group-writable parents.
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
}

const isolatedEnv: Record<string, string> = {
  HOME: home,
  USERPROFILE: home,
  DSH_HOME: dshHome,
  DSH_AGENTS_HOME: agentsHome,
  DSH_MEMORY_DB: join(dshHome, 'memory.db'),
  TMPDIR: tempDir,
  TMP: tempDir,
  TEMP: tempDir,
  XDG_CONFIG_HOME: join(home, '.config'),
  XDG_DATA_HOME: join(home, '.local', 'share'),
  XDG_CACHE_HOME: join(home, '.cache'),
  XDG_STATE_HOME: join(home, '.local', 'state'),
}
for (const [name, value] of Object.entries(isolatedEnv)) process.env[name] = value

/** Rewrite a path-valued environment variable that points into the real home. */
function redirectEnvPath(name: string, value: string): string | undefined {
  if (!/^(?:DSH_|XDG_|CODEX_|HERMES_|CLAUDE_|OPENCODE_)/u.test(name)) return undefined
  const expanded = value === '~' ? realHome
    : value.startsWith('~/') || value.startsWith('~\\') ? resolve(realHome, value.slice(2))
      : resolve(value)
  if (isWithin(expanded, realDshHome)) return join(dshHome, expanded.slice(realDshHome.length).replace(/^[\\/]/u, ''))
  if (isWithin(expanded, realHome)) return join(home, expanded.slice(realHome.length).replace(/^[\\/]/u, ''))
  return undefined
}
for (const [name, value] of Object.entries(process.env)) {
  if (value === undefined || name in isolatedEnv) continue
  const redirected = redirectEnvPath(name, value)
  if (redirected !== undefined) process.env[name] = redirected
}

const forbiddenRoots = [...new Set([realHome, realDshHome, realAgentsHome, join(realHome, '.dsh')])]

/** Whether a write to `target` would touch the operator's real home. */
function isForbidden(target: string): boolean {
  const resolved = resolve(target)
  if (isWithin(resolved, repoRoot)) return false
  return forbiddenRoots.some(rootPath => isWithin(resolved, rootPath))
}

/** Convert a filesystem path argument to a string, or undefined for non-path values. */
function pathString(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (Buffer.isBuffer(value)) return value.toString()
  if (value instanceof URL) return value.protocol === 'file:' ? fileURLToPath(value) : undefined
  return undefined
}

/** Refuse one write operation when its path resolves into the real home. */
function assertAllowed(operation: string, value: unknown): void {
  const raw = pathString(value)
  if (raw === undefined) return
  if (isForbidden(raw)) {
    throw new Error(
      `test home isolation: ${operation} refused for real path ${raw}; `
      + 'tests must use the throwaway HOME/DSH_HOME',
    )
  }
}

/** Whether open flags request a write, create, append, or truncate. */
function isWriteFlags(flags: unknown): boolean {
  if (flags === undefined) return false
  if (typeof flags === 'string') return /[wax+]/u.test(flags)
  if (typeof flags === 'number') {
    const constants = fs.constants
    const writeMask = constants.O_WRONLY | constants.O_RDWR | constants.O_CREAT | constants.O_TRUNC | constants.O_APPEND
    return (flags & writeMask) !== 0
  }
  return false
}

type Guard = (args: unknown[]) => void

/** Wrap one function on a module object with a path guard. */
function wrapFunction(target: object, name: string, guard: Guard): void {
  const original: unknown = Reflect.get(target, name)
  if (typeof original !== 'function') return
  const wrapped = function (this: unknown, ...args: unknown[]): unknown {
    guard(args)
    return Reflect.apply(original, this, args)
  }
  Reflect.set(target, name, wrapped)
}

/** Guard the first argument as a write path. */
function firstPath(operation: string): Guard {
  return (args) => { assertAllowed(operation, args[0]) }
}

/** Guard both arguments of a two-path operation. */
function bothPaths(operation: string): Guard {
  return (args) => {
    assertAllowed(`${operation} source`, args[0])
    assertAllowed(`${operation} destination`, args[1])
  }
}

/** Guard the destination argument of a copy-like operation. */
function destinationPath(operation: string): Guard {
  return (args) => { assertAllowed(operation, args[1]) }
}

/** Guard an open-like operation only when its flags request a write. */
function openPath(operation: string): Guard {
  return (args) => {
    if (isWriteFlags(args[1])) assertAllowed(operation, args[0])
  }
}

const patchedTargets = new WeakSet<object>()

/** Install the write guard on one fs-like module object. */
function patchFsTarget(target: object, promises: boolean): void {
  if (patchedTargets.has(target)) return
  patchedTargets.add(target)
  const single: ReadonlyArray<readonly [string, string]> = [
    ['writeFile', 'writeFile'], ['appendFile', 'appendFile'], ['mkdir', 'mkdir'], ['mkdtemp', 'mkdtemp'],
    ['rm', 'rm'], ['unlink', 'unlink'], ['rmdir', 'rmdir'], ['truncate', 'truncate'],
    ['chmod', 'chmod'], ['chown', 'chown'], ['utimes', 'utimes'],
    ['lchmod', 'lchmod'], ['lchown', 'lchown'], ['lutimes', 'lutimes'],
  ]
  for (const [name, operation] of single) wrapFunction(target, name, firstPath(operation))
  wrapFunction(target, 'rename', bothPaths('rename'))
  wrapFunction(target, 'copyFile', destinationPath('copyFile'))
  wrapFunction(target, 'cp', destinationPath('cp'))
  wrapFunction(target, 'link', destinationPath('link'))
  wrapFunction(target, 'symlink', destinationPath('symlink'))
  wrapFunction(target, 'open', openPath('open'))
  if (!promises) {
    for (const [name, operation] of single) wrapFunction(target, `${name}Sync`, firstPath(operation))
    wrapFunction(target, 'renameSync', bothPaths('renameSync'))
    wrapFunction(target, 'copyFileSync', destinationPath('copyFileSync'))
    wrapFunction(target, 'cpSync', destinationPath('cpSync'))
    wrapFunction(target, 'linkSync', destinationPath('linkSync'))
    wrapFunction(target, 'symlinkSync', destinationPath('symlinkSync'))
    wrapFunction(target, 'openSync', openPath('openSync'))
    wrapFunction(target, 'createWriteStream', firstPath('createWriteStream'))
  }
}

patchFsTarget(fs, false)
patchFsTarget(fs.promises, true)
patchFsTarget(fsPromises, true)
syncBuiltinESMExports()

// Fail immediately if the environment did not take effect.
if (homedir() === realHome || process.env.DSH_HOME === realDshHome) {
  throw new Error('test home isolation: HOME/DSH_HOME still resolve to the real home')
}

process.on('exit', () => {
  try {
    fs.rmSync(root, { recursive: true, force: true })
  } catch {
    // Best-effort cleanup; a leftover temp directory is harmless.
  }
})
