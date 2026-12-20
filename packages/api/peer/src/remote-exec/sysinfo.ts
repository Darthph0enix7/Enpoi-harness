/**
 * Host facts for `peer.exec.sysinfo`: OS, shell, PATH tools, package managers,
 * and harness identity. Uses only Node built-ins so it runs on Linux, macOS,
 * and Windows without an OS-specific dependency.
 *
 * @module @deepseek-ai/dsh-api-peer/remote-exec/sysinfo
 */

import { execFileSync } from 'node:child_process'
import { accessSync, constants, readFileSync, readdirSync, statfsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { arch, cpus, freemem, homedir, hostname, loadavg, platform, release, totalmem, uptime, userInfo } from 'node:os'
import { HARNESS_VERSION } from '../version.ts'
import { execShell } from './run.ts'
import type { PeerSysinfoValue } from './types.ts'
import type {
  PeerDeviceIdentitySnapshot,
  PeerDeviceSnapshotValue,
  PeerDeviceStableSnapshot,
} from '../types.ts'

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

// ── Safe device snapshot (peer_device_info / peer_status) ───────────────────
// Reuses the sysinfo probes plus the local `$DSH_HOME/system-profile.json`
// essentials. Every value is bounded and redacted: no username (home is `~`),
// no environment dump, no executable paths, no tokens.

/** One observed GPU probe result (bytes, not MiB). */
export interface SafeGpuProbe {
  readonly name?: string
  readonly vramBytes?: number
  readonly freeVramBytes?: number
  readonly driver?: string
}

/** One observed power/battery probe result. */
export interface SafePowerProbe {
  readonly state: 'ac' | 'battery' | 'unknown'
  readonly batteryPercent?: number
  readonly charging?: boolean
}

/** Seams and inputs for {@link readSafeDeviceSnapshot}. */
export interface SafeDeviceSnapshotOptions {
  readonly identity: PeerDeviceIdentitySnapshot
  /** Harness home holding `system-profile.json`; defaults to `$DSH_HOME` or `~/.dsh`. */
  readonly home?: string
  /** User home redacted to `~`; defaults to the OS home. */
  readonly userHome?: string
  readonly capabilities?: readonly string[]
  readonly workspaces?: readonly string[]
  readonly activeSessions?: number
  readonly sessionLatch?: string
  readonly observedAt?: number
  readonly harnessVersion?: string
  readonly harnessChannel?: string
  readonly harnessCommit?: string
  readonly now?: () => number
  readonly gpuProbe?: () => SafeGpuProbe | undefined
  readonly powerProbe?: () => SafePowerProbe
  readonly loadAverage?: () => readonly number[]
  readonly freeMemory?: () => number
  readonly statfs?: (path: string) => { readonly totalBytes?: number; readonly freeBytes?: number } | undefined
  readonly readProfile?: () => ReturnType<typeof readStoredProfileEssentials>
  readonly nodeVersion?: string
  readonly platform?: string
  readonly os?: string
  readonly arch?: string
  readonly release?: string
  readonly cpuCount?: number
  readonly cpuModel?: string
  readonly memoryBytes?: number
  readonly uptimeSec?: () => number
}

interface StoredProfileEssentials {
  readonly hostKind?: string
  readonly cpu?: string
  readonly memory?: string
  readonly gpu?: string
  readonly disk?: string
}

const PROFILE_FIELD_MAX = 120

function boundedText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  return trimmed.length <= PROFILE_FIELD_MAX ? trimmed : `${trimmed.slice(0, PROFILE_FIELD_MAX - 1)}…`
}

function profileMember(record: Record<string, unknown> | undefined, key: string): string | undefined {
  return record === undefined ? undefined : boundedText(record[key])
}

/** Read only the compact essentials from the stored system-profile JSON. */
export function readStoredProfileEssentials(path: string): StoredProfileEssentials {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    const root = typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : undefined
    const hardware = root !== undefined && typeof root.hardware === 'object' && root.hardware !== null
      ? root.hardware as Record<string, unknown>
      : undefined
    const hostKind = profileMember(root, 'hostKind')
    const cpu = profileMember(hardware, 'cpu')
    const memory = profileMember(hardware, 'memory')
    const gpu = profileMember(hardware, 'gpu')
    const disk = profileMember(hardware, 'disk')
    return {
      ...hostKind === undefined ? {} : { hostKind },
      ...cpu === undefined ? {} : { cpu },
      ...memory === undefined ? {} : { memory },
      ...gpu === undefined ? {} : { gpu },
      ...disk === undefined ? {} : { disk },
    }
  } catch {
    return {}
  }
}

/** Replace the user's home prefix with `~`; keeps any other path intact. */
export function redactHomeAlias(value: string, userHome: string = homedir()): string {
  const home = userHome.replace(/[/\\]+$/u, '')
  if (home === '') return value
  if (value === home) return '~'
  if (value.startsWith(home + '/') || value.startsWith(home + '\\')) return `~${value.slice(home.length)}`
  return value
}

/** Probe NVIDIA GPUs through the bounded `nvidia-smi` query; undefined when absent/unavailable. */
export function probeNvidiaGpu(): SafeGpuProbe | undefined {
  try {
    const out = execFileSync('nvidia-smi', [
      '--query-gpu=name,memory.total,memory.free,driver_version',
      '--format=csv,noheader,nounits',
    ], { encoding: 'utf8', timeout: 1_500, stdio: ['ignore', 'pipe', 'ignore'] })
    const line = out.split(/\r?\n/u).map(part => part.trim()).find(part => part !== '')
    if (line === undefined) return undefined
    const [name, totalMiB, freeMiB, driver] = line.split(',').map(part => part.trim())
    const nameText = name === undefined || name === '' ? undefined : boundedText(name)
    const driverText = driver === undefined || driver === '' ? undefined : boundedText(driver)
    const total = Number(totalMiB)
    const free = Number(freeMiB)
    return {
      ...(nameText === undefined ? {} : { name: nameText }),
      ...(Number.isFinite(total) && total > 0 ? { vramBytes: total * 1024 * 1024 } : {}),
      ...(Number.isFinite(free) && free > 0 ? { freeVramBytes: free * 1024 * 1024 } : {}),
      ...(driverText === undefined ? {} : { driver: driverText }),
    }
  } catch {
    return undefined
  }
}

/** Probe Linux sysfs power status (battery or mains); unknown elsewhere. */
export function probePowerStatus(sysfs = '/sys/class/power_supply'): SafePowerProbe {
  try {
    for (const entry of readdirSync(sysfs)) {
      const base = `${sysfs}/${entry}`
      const read = (name: string): string | undefined => {
        try { return readFileSync(`${base}/${name}`, 'utf8').trim() } catch { return undefined }
      }
      if (read('type') === 'Battery') {
        const capacity = Number(read('capacity'))
        const status = read('status')
        return {
          state: 'battery',
          ...Number.isFinite(capacity) && capacity >= 0 && capacity <= 100 ? { batteryPercent: capacity } : {},
          ...status === 'Charging' || status === 'Full' ? { charging: true } : { charging: false },
        }
      }
    }
    for (const entry of readdirSync(sysfs)) {
      const base = `${sysfs}/${entry}`
      try {
        const type = readFileSync(`${base}/type`, 'utf8').trim()
        const online = readFileSync(`${base}/online`, 'utf8').trim()
        if ((type === 'Mains' || type === 'USB' || type === 'AC') && online === '1') return { state: 'ac' }
      } catch { /* not a mains entry */ }
    }
  } catch { /* no sysfs power supply */ }
  return { state: 'unknown' }
}

function pressureOf(freeBytes: number | undefined, totalBytes: number | undefined): 'ok' | 'tight' | 'low' | 'unknown' {
  if (freeBytes === undefined || totalBytes === undefined || totalBytes <= 0) return 'unknown'
  const ratio = freeBytes / totalBytes
  if (ratio < 0.05) return 'low'
  if (ratio < 0.15) return 'tight'
  return 'ok'
}

function storageProbe(path: string): { readonly totalBytes?: number; readonly freeBytes?: number } | undefined {
  try {
    const stats = statfsSync(path)
    const totalBytes = stats.blocks * stats.bsize
    const freeBytes = stats.bavail * stats.bsize
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) return undefined
    return { totalBytes, ...Number.isFinite(freeBytes) ? { freeBytes } : {} }
  } catch {
    return undefined
  }
}

function presentRuntimeNames(info: PeerSysinfoValue): string[] {
  const out: string[] = [`node ${info.nodeVersion}`]
  for (const [name, present] of Object.entries(info.pathTools)) {
    if (present === false || out.length >= 16) continue
    if (name === 'node') continue
    out.push(name)
  }
  return out
}

/**
 * Build the redacted local device snapshot from sysinfo probes, the stored
 * system-profile essentials, and bounded dynamic measurements.
 * @param options - identity, redaction home, and test seams.
 * @returns the complete safe snapshot.
 */
export function readSafeDeviceSnapshot(options: SafeDeviceSnapshotOptions): PeerDeviceSnapshotValue {
  const now = (options.now ?? Date.now)()
  const observedAt = options.observedAt ?? now
  const userHome = options.userHome ?? homedir()
  const homeDir = options.home ?? (process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh'))
  const info = readSysinfo()
  const profile = options.readProfile !== undefined
    ? options.readProfile()
    : readStoredProfileEssentials(join(homeDir, 'system-profile.json'))
  const cpuCount = options.cpuCount ?? info.cpus
  const cpuModel = boundedText(options.cpuModel ?? cpus()[0]?.model) ?? profile.cpu
  const memoryBytes = options.memoryBytes ?? info.memoryBytes
  const gpu = options.gpuProbe !== undefined ? options.gpuProbe() : probeNvidiaGpu()
  const storage = options.statfs !== undefined ? options.statfs(userHome) : storageProbe(userHome)
  const power = (options.powerProbe ?? probePowerStatus)()
  const load = (options.loadAverage ?? loadavg)().map(value => Math.round(value * 100) / 100)
  const freeBytes = (options.freeMemory ?? freemem)()
  const uptimeSec = options.uptimeSec !== undefined ? options.uptimeSec() : Math.floor(info.uptimeSeconds)
  const capabilities = options.capabilities
  const workspaces = options.workspaces?.map(root => root === '*' ? '*' : redactHomeAlias(root, userHome))
  const unknown: string[] = []
  if (gpu === undefined) unknown.push('gpu')
  if (storage === undefined) unknown.push('storage')
  if (power.state === 'unknown') unknown.push('power')
  if (options.activeSessions === undefined) unknown.push('activeSessions')
  if (capabilities === undefined) unknown.push('capabilities')
  if (workspaces === undefined) unknown.push('workspaces')
  const stable: PeerDeviceStableSnapshot = {
    os: options.os ?? info.os,
    platform: options.platform ?? info.platform,
    arch: options.arch ?? info.arch,
    release: options.release ?? info.release,
    ...cpuModel === undefined ? {} : { cpuModel },
    cpuCount,
    memoryBytes,
    gpu: gpu === undefined
      ? { availability: 'unknown', ...profile.gpu === undefined ? {} : { name: profile.gpu }, source: 'nvidia-smi/system-profile' }
      : {
        availability: 'present',
        ...gpu.name === undefined ? {} : { name: gpu.name },
        ...gpu.vramBytes === undefined ? {} : { vramBytes: gpu.vramBytes },
        ...gpu.driver === undefined ? {} : { driver: gpu.driver },
        source: 'nvidia-smi',
      },
    ...storage === undefined ? {} : {
      storage: {
        path: redactHomeAlias(userHome, userHome),
        ...storage.totalBytes === undefined ? {} : { totalBytes: storage.totalBytes },
        ...storage.freeBytes === undefined ? {} : { freeBytes: storage.freeBytes },
        source: 'statfs',
      },
    },
    runtimes: presentRuntimeNames(info),
    harnessVersion: options.harnessVersion ?? info.harnessVersion,
    ...options.harnessChannel === undefined ? {} : { harnessChannel: options.harnessChannel },
    ...options.harnessCommit === undefined ? {} : { harnessCommit: options.harnessCommit },
    ...capabilities === undefined ? {} : { capabilities: [...capabilities] },
    ...workspaces === undefined ? {} : { workspaces },
  }
  const sources = ['sysinfo', ...(Object.keys(profile).length > 0 ? ['system-profile'] : []), ...(gpu === undefined ? [] : ['nvidia-smi']), ...(storage === undefined ? [] : ['statfs']), ...(power.state === 'unknown' ? [] : ['power-supply'])]
  return {
    identity: options.identity,
    stable,
    dynamic: {
      online: true,
      observedAt: new Date(observedAt).toISOString(),
      uptimeSec,
      loadAverage: load,
      freeMemoryBytes: freeBytes,
      ...gpu?.freeVramBytes === undefined ? {} : { freeVramBytes: gpu.freeVramBytes },
      storagePressure: pressureOf(storage?.freeBytes, storage?.totalBytes),
      power,
      ...options.activeSessions === undefined ? {} : { activeSessions: options.activeSessions },
      ...options.sessionLatch === undefined ? {} : { sessionLatch: options.sessionLatch },
    },
    freshness: {
      observedAt: new Date(observedAt).toISOString(),
      ageMs: Math.max(0, now - observedAt),
      source: sources,
      stale: false,
      unknown,
    },
    redaction: { homeAlias: '~', secretsIncluded: false, envIncluded: false },
  }
}

/** Remote facts gathered from existing peer calls (admin info, handshake, sysinfo). */
export interface RemoteDeviceSnapshotInput {
  readonly identity: PeerDeviceIdentitySnapshot
  readonly online: boolean
  readonly observedAt?: number
  readonly admin?: {
    readonly version?: string
    readonly channel?: string
    readonly commit?: string
    readonly os?: { readonly platform?: string; readonly type?: string; readonly release?: string; readonly arch?: string }
    readonly uptimeSec?: number
    readonly sleepMode?: string
  }
  readonly sysinfo?: {
    readonly os?: string
    readonly platform?: string
    readonly release?: string
    readonly arch?: string
    readonly cpus?: number
    readonly memoryBytes?: number
    readonly harnessVersion?: string
    readonly nodeVersion?: string
    readonly pathTools?: Readonly<Record<string, string | false>>
    readonly packageManagers?: Readonly<Record<string, string | false>>
  }
  readonly sysinfoUnavailable?: 'denied' | 'unsupported' | 'unreachable'
  readonly capabilities?: readonly string[]
  readonly workspaces?: readonly string[]
  readonly sessionLatch?: string
  readonly activeSessions?: number
  readonly userHome?: string
  readonly now?: () => number
}

/**
 * Build one explicit remote snapshot from already-observed peer facts. Missing
 * probes stay `unknown` (or `denied`) and are listed in `freshness.unknown`.
 * @param input - verified remote identity and observed admin/sysinfo facts.
 * @returns the compact redacted snapshot.
 */
export function remoteDeviceSnapshot(input: RemoteDeviceSnapshotInput): PeerDeviceSnapshotValue {
  const now = (input.now ?? Date.now)()
  const observedAt = input.observedAt ?? now
  const userHome = input.userHome
  const admin = input.admin
  const sysinfo = input.sysinfo
  const unknown: string[] = []
  if (sysinfo === undefined) unknown.push('sysinfo')
  unknown.push('gpu', 'storage', 'loadAverage', 'freeMemoryBytes', 'freeVramBytes', 'storagePressure')
  if (admin?.sleepMode === undefined) unknown.push('sleepMode')
  const powerState = 'unknown' as const
  unknown.push('power')
  if (input.activeSessions === undefined) unknown.push('activeSessions')
  if (input.capabilities === undefined) unknown.push('capabilities')
  const workspaces = input.workspaces?.map(root => root === '*' ? '*' : userHome === undefined ? root : redactHomeAlias(root, userHome))
  if (workspaces === undefined || workspaces.length === 0) unknown.push('workspaces')
  const runtimes: string[] = []
  if (sysinfo?.nodeVersion !== undefined) runtimes.push(`node ${sysinfo.nodeVersion}`)
  if (sysinfo?.harnessVersion !== undefined) runtimes.push(`harness ${sysinfo.harnessVersion}`)
  for (const [name, present] of Object.entries(sysinfo?.packageManagers ?? {})) {
    if (present === false || runtimes.length >= 16) continue
    runtimes.push(name)
  }
  if (runtimes.length === 0) unknown.push('runtimes')
  const sources = ['peer.handshake', ...(admin === undefined ? [] : ['peer.admin.info']), ...(sysinfo === undefined ? [] : ['peer.exec.sysinfo'])]
  const gpuAvailability = input.sysinfoUnavailable === 'denied' ? 'denied' : 'unknown'
  const storagePath = sysinfo === undefined ? undefined : '~'
  const stableOs = sysinfo?.os ?? admin?.os?.type
  const stablePlatform = sysinfo?.platform ?? admin?.os?.platform
  const stableArch = sysinfo?.arch ?? admin?.os?.arch
  const stableRelease = sysinfo?.release ?? admin?.os?.release
  const stableHarnessVersion = admin?.version ?? sysinfo?.harnessVersion
  return {
    identity: input.identity,
    stable: {
      ...(stableOs === undefined ? {} : { os: stableOs }),
      ...(stablePlatform === undefined ? {} : { platform: stablePlatform }),
      ...(stableArch === undefined ? {} : { arch: stableArch }),
      ...(stableRelease === undefined ? {} : { release: stableRelease }),
      ...(sysinfo?.cpus === undefined ? {} : { cpuCount: sysinfo.cpus }),
      ...(sysinfo?.memoryBytes === undefined ? {} : { memoryBytes: sysinfo.memoryBytes }),
      gpu: {
        availability: gpuAvailability,
        source: input.sysinfoUnavailable === 'denied' ? 'peer.exec.sysinfo:denied' : 'peer.exec.sysinfo:not-reported',
      },
      ...(storagePath === undefined ? {} : { storage: { path: storagePath, source: 'peer.exec.sysinfo:not-reported' } }),
      ...(runtimes.length === 0 ? {} : { runtimes }),
      ...(stableHarnessVersion === undefined ? {} : { harnessVersion: stableHarnessVersion }),
      ...(admin?.channel === undefined ? {} : { harnessChannel: admin.channel }),
      ...(admin?.commit === undefined ? {} : { harnessCommit: admin.commit }),
      ...(input.capabilities === undefined ? {} : { capabilities: [...input.capabilities] }),
      ...(workspaces === undefined || workspaces.length === 0 ? {} : { workspaces }),
    },
    dynamic: {
      online: input.online,
      observedAt: new Date(observedAt).toISOString(),
      ...(admin?.uptimeSec === undefined ? {} : { uptimeSec: admin.uptimeSec }),
      ...input.sessionLatch === undefined ? {} : { sessionLatch: input.sessionLatch },
      ...admin?.sleepMode === undefined ? {} : { sleepMode: admin.sleepMode },
      ...input.activeSessions === undefined ? {} : { activeSessions: input.activeSessions },
      power: { state: powerState },
      storagePressure: 'unknown',
    },
    freshness: {
      observedAt: new Date(observedAt).toISOString(),
      ageMs: Math.max(0, now - observedAt),
      source: sources,
      stale: false,
      unknown,
    },
    redaction: { homeAlias: '~', secretsIncluded: false, envIncluded: false },
  }
}
