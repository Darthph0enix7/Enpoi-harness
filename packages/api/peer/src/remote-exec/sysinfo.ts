/**
 * Host facts for `peer.exec.sysinfo`: OS, shell, PATH tools, package managers,
 * and harness identity. Uses only Node built-ins so it runs on Linux, macOS,
 * and Windows without an OS-specific dependency.
 *
 * @module @deepseek-ai/dsh-api-peer/remote-exec/sysinfo
 */

import { accessSync, constants } from 'node:fs'
import { delimiter, join } from 'node:path'
import { arch, cpus, homedir, hostname, platform, release, totalmem, uptime, userInfo } from 'node:os'
import { HARNESS_VERSION } from '../version.ts'
import { execShell } from './run.ts'
import type { PeerSysinfoValue } from './types.ts'

/** Tools reported in `pathTools` when present. */
const TOOLS = [
  'git', 'node', 'npm', 'pnpm', 'yarn', 'bun', 'python3', 'python', 'pip3', 'pip',
  'go', 'java', 'javac', 'rustc', 'cargo', 'rg', 'fd', 'fzf', 'bat', 'jq', 'curl',
  'wget', 'ssh', 'docker', 'podman', 'make', 'gcc', 'clang', 'tmux', 'systemctl',
] as const

/** Package managers reported in `packageManagers`. */
const PACKAGE_MANAGERS = ['npm', 'pnpm', 'yarn', 'bun', 'pip3', 'pip', 'conda', 'mamba', 'cargo', 'go', 'apt', 'apt-get', 'dnf', 'pacman', 'brew', 'choco', 'winget'] as const

/** Whether an executable exists on PATH (directories/executability aware). */
function which(tool: string): string | false {
  const pathEnv = process.env.PATH ?? ''
  const exts = platform() === 'win32'
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';')
    : ['']
  for (const dir of pathEnv.split(delimiter)) {
    if (dir === '') continue
    for (const ext of exts) {
      const candidate = join(dir, platform() === 'win32' ? `${tool}${ext.toLowerCase()}` : tool)
      try {
        accessSync(candidate, constants.X_OK)
        return candidate
      } catch {
        // Not here.
      }
    }
  }
  return false
}

/** Collect the tool map by probing PATH once. */
function toolMap(tools: readonly string[]): Record<string, string | false> {
  const out: Record<string, string | false> = {}
  for (const tool of tools) out[tool] = which(tool)
  return out
}

/**
 * Read system facts for the caller.
 * @returns the sysinfo value.
 */
export function readSysinfo(): PeerSysinfoValue {
  let user = ''
  try {
    user = userInfo().username
  } catch {
    user = process.env.USER ?? process.env.USERNAME ?? ''
  }
  return {
    os: platform() === 'darwin' ? 'macOS' : platform() === 'win32' ? 'Windows' : 'Linux',
    platform: platform(),
    release: release(),
    arch: arch(),
    hostname: hostname(),
    shell: execShell().file,
    path: process.env.PATH ?? '',
    pathTools: toolMap(TOOLS),
    packageManagers: toolMap(PACKAGE_MANAGERS),
    harnessVersion: HARNESS_VERSION,
    nodeVersion: process.version,
    home: homedir(),
    user,
    cpus: cpus().length,
    memoryBytes: totalmem(),
    uptimeSeconds: Math.floor(uptime()),
  }
}
