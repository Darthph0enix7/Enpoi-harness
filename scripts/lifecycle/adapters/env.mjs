/**
 * Platform/environment adapter for the cross-platform lifecycle engine.
 *
 * Pure data + command plans (no extra npm dependencies, Node 24 built-ins).
 * Every function takes explicit overrides so the Engine can be unit-tested on
 * Linux with `platform: 'win32'` fakes.
 */
import os from 'node:os'
import path from 'node:path'

export function normalizePlatform(platform = process.platform) {
  if (platform === 'windows') return 'win32'
  return platform
}

export function isWindows(platform = process.platform) {
  return normalizePlatform(platform) === 'win32'
}

/** Join parts with the path separator the target platform uses in plans/content. */
export function platformJoin(platform, ...parts) {
  return normalizePlatform(platform) === 'win32' ? path.win32.join(...parts) : path.posix.join(...parts)
}

/**
 * Resolve the default install paths for one platform.
 * Windows: prefix `%LOCALAPPDATA%\dsh`, home `%USERPROFILE%\.dsh`.
 * POSIX: both default to `~/.dsh` (matching scripts/install.sh).
 */
export function resolveDefaultPaths(options = {}) {
  const platform = normalizePlatform(options.platform ?? process.platform)
  const env = options.env ?? process.env
  const homedir = options.homedir ?? os.homedir()
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || platformJoin('win32', homedir, 'AppData', 'Local')
    const userProfile = env.USERPROFILE || homedir
    return {
      platform,
      prefix: platformJoin('win32', localAppData, 'dsh'),
      dshHome: env.DSH_HOME && env.DSH_HOME.trim() !== ''
        ? env.DSH_HOME
        : platformJoin('win32', userProfile, '.dsh'),
      binDir: platformJoin('win32', localAppData, 'dsh', 'bin'),
    }
  }
  const home = env.HOME || homedir
  return {
    platform,
    prefix: platformJoin('posix', home, '.dsh'),
    dshHome: env.DSH_HOME && env.DSH_HOME.trim() !== '' ? env.DSH_HOME : platformJoin('posix', home, '.dsh'),
    binDir: platformJoin('posix', home, '.local', 'bin'),
  }
}

/** Where the managed Node runtime for `version` lives. */
export function runtimeNodePath(prefix, version, platform = process.platform) {
  return isWindows(platform)
    ? path.win32.join(prefix, 'runtime', 'node', version, 'node.exe')
    : path.posix.join(prefix, 'runtime', 'node', version, 'bin', 'node')
}

/** Symlink-free compatibility path (`runtime/node/current`). */
export function runtimeCurrentNodePath(prefix, platform = process.platform) {
  return isWindows(platform)
    ? path.win32.join(prefix, 'runtime', 'node', 'current', 'node.exe')
    : path.posix.join(prefix, 'runtime', 'node', 'current', 'bin', 'node')
}

/** Where the version's tree lives under the harness directory. */
export function harnessTreePath(prefix, version, dir, platform = process.platform) {
  return platformJoin(platform, prefix, 'harness', dir ?? version)
}

/** Quote a value for a PowerShell single-quoted string literal. */
export function psQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`
}

/** Quote one argv element for a Windows command line (CreateProcess rules). */
export function quoteWindowsArg(value) {
  const text = String(value)
  if (text === '') return '""'
  if (!/[\s"&|<>^()]/.test(text)) return text
  return `"${text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1')}"`
}

/**
 * PowerShell command plan that adds or removes one directory from the User PATH
 * (HKCU\Environment\Path) without truncating it (no setx). Case-insensitive on
 * Windows, idempotent, and prints nothing on success.
 */
export function userPathPlan(action, entry, options = {}) {
  const platform = normalizePlatform(options.platform ?? 'win32')
  if (platform !== 'win32') return null
  const verb = action === 'remove' ? 'Remove' : 'Add'
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$entry = ' + psQuote(entry),
    '$current = [Environment]::GetEnvironmentVariable("Path", "User")',
    'if ($null -eq $current) { $current = "" }',
    '$parts = @($current -split ";" | Where-Object { $_ -ne "" })',
    '$compare = [System.StringComparison]::OrdinalIgnoreCase',
    `if (${psQuote(verb)} -eq "Add") {`,
    '  if (-not ($parts | Where-Object { $_.TrimEnd("\\") -ieq $entry.TrimEnd("\\") })) { $parts += $entry }',
    '} else {',
    '  $parts = @($parts | Where-Object { $_.TrimEnd("\\") -ine $entry.TrimEnd("\\") })',
    '}',
    '$next = ($parts -join ";")',
    'if ($next -ne $current) { [Environment]::SetEnvironmentVariable("Path", $next, "User") }',
  ].join('; ')
  return {
    via: 'powershell',
    command: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    action,
    entry,
  }
}

/** A complete environment context (paths + platform + IO seams). */
export function createEnv(options = {}) {
  const platform = normalizePlatform(options.platform ?? process.platform)
  const arch = options.arch ?? process.arch
  const env = options.env ?? process.env
  const homedir = options.homedir ?? os.homedir()
  const defaults = resolveDefaultPaths({ platform, env, homedir })
  return {
    platform,
    arch,
    win: platform === 'win32',
    env,
    homedir,
    defaults,
    runtimeNodePath: (prefix, version) => runtimeNodePath(prefix, version, platform),
    runtimeCurrentNodePath: (prefix) => runtimeCurrentNodePath(prefix, platform),
    harnessTreePath: (prefix, version, dir) => harnessTreePath(prefix, version, dir, platform),
    userPathPlan: (action, entry) => userPathPlan(action, entry, { platform }),
  }
}
