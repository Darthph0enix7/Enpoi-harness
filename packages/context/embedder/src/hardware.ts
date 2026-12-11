/**
 * Hardware probe (D3 §10.3). Pure parsers for each OS's canned output plus a
 * thin runner that reads the live host. Install, update and host boot all use
 * the same function; no build tools and no native addon are involved.
 *
 * @module @deepseek-ai/dsh-embedder/hardware
 */

import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** The recorded hardware profile (`hardware.json` in D3 §10.3). */
export interface HardwareInfo {
  os: string
  arch: string
  cpu: string
  /** Physical cores. */
  cores: number
  /** Logical processors. */
  threads: number
  /** Lower-case SIMD feature names the CPU reports. */
  simd: string[]
  ramTotalMB: number
  ramAvailMB: number
  diskFreeMB: number
  gpu: string
  detectedAt: string
}

/** Platform strings with an ONNX Runtime prebuilt binary. */
export const PREBUILT_ORT_PLATFORMS: readonly string[] = [
  'linux-x64',
  'linux-arm64',
  'darwin-x64',
  'darwin-arm64',
  'win32-x64',
]

/** SIMD names the tier policy understands. */
export const KNOWN_SIMD: readonly string[] = ['sse4_1', 'sse4_2', 'avx', 'avx2', 'fma', 'avx512f', 'avx512_vnni', 'neon', 'asimd']

/** Inputs the runner can substitute so every branch is fixture-testable. */
export interface ProbeIo {
  platform: string
  arch: string
  readFile: (path: string) => Promise<string>
  exec: (file: string, args: readonly string[]) => Promise<string>
  home: string
  env: Record<string, string | undefined>
  now: () => string
}

const DEFAULT_IO: ProbeIo = {
  platform: process.platform,
  arch: process.arch,
  readFile: path => readFile(path, 'utf8'),
  exec: (file, args) => new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout: 5000, windowsHide: true }, (error, stdout) => {
      if (error !== null) reject(error instanceof Error ? error : new Error('probe command failed'))
      else resolve(stdout)
    })
  }),
  home: homedir(),
  env: process.env,
  now: () => new Date().toISOString(),
}

/** Canned `/proc/cpuinfo` facts. */
export interface ParsedCpuinfo {
  cpu: string
  cores: number
  threads: number
  simd: string[]
}

/**
 * Parse Linux `/proc/cpuinfo`. Physical cores come from unique
 * `(physical id, core id)` pairs when the kernel exposes them; the logical
 * processor count is the number of blocks.
 */
export function parseCpuinfo(text: string): ParsedCpuinfo {
  let cpu = ''
  let threads = 0
  const flags = new Set<string>()
  const coreKeys = new Set<string>()
  let physicalId = ''
  let coreId = ''
  const coreState = { sawCoreFields: false }
  const flush = (): void => {
    if (physicalId !== '' || coreId !== '') coreState.sawCoreFields = true
    coreKeys.add(`${physicalId}:${coreId}`)
    physicalId = ''
    coreId = ''
  }
  let inBlock = false
  for (const line of text.split('\n')) {
    if (line.trim() === '') {
      if (inBlock) flush()
      inBlock = false
      continue
    }
    const colon = line.indexOf(':')
    if (colon < 0) continue
    const key = line.slice(0, colon).trim()
    const value = line.slice(colon + 1).trim()
    inBlock = true
    if (key === 'processor') threads += 1
    else if (key === 'model name' && cpu === '') cpu = value
    else if (key === 'flags') {
      for (const flag of value.split(/\s+/)) if (KNOWN_SIMD.includes(flag)) flags.add(flag)
    } else if (key === 'physical id') physicalId = value
    else if (key === 'core id') coreId = value
  }
  if (inBlock) flush()
  const cores = coreState.sawCoreFields ? coreKeys.size : threads
  if (cpu === '') cpu = 'unknown CPU'
  return { cpu, cores: cores > 0 ? cores : threads, threads, simd: [...flags].sort() }
}

/** Parse `/proc/meminfo` into total/available megabytes. */
export function parseMeminfo(text: string): { ramTotalMB: number; ramAvailMB: number } {
  let total = 0
  let available = 0
  for (const line of text.split('\n')) {
    const match = /^(MemTotal|MemAvailable):\s+(\d+)\s*kB$/i.exec(line.trim())
    if (match === null) continue
    const mb = Number(match[2]) / 1024
    if (match[1]?.toLowerCase() === 'memtotal') total = mb
    else available = mb
  }
  return { ramTotalMB: Math.round(total), ramAvailMB: Math.round(available) }
}

/** Parse `df -Pm <path>` output. */
export function parseDf(text: string): number {
  const lines = text.trim().split('\n')
  const last = lines.at(-1) ?? ''
  const columns = last.trim().split(/\s+/)
  const available = Number(columns[3])
  return Number.isFinite(available) ? available : 0
}

/** Parse `sysctl -a`-style `key: value` output (macOS). */
export function parseSysctl(text: string): Map<string, string> {
  const values = new Map<string, string>()
  for (const line of text.split('\n')) {
    const colon = line.indexOf(':')
    if (colon < 0) continue
    values.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim())
  }
  return values
}

/**
 * Build macOS facts from `sysctl` plus `uname -m`. `hw.optional.*` is 1 when
 * the feature is present; Apple Silicon reports NEON as `hw.optional.neon`.
 */
export function parseMacHardware(sysctl: Map<string, string>, arch: string): Pick<HardwareInfo, 'cpu' | 'cores' | 'threads' | 'simd' | 'ramTotalMB'> {
  const number = (key: string): number => {
    const value = Number(sysctl.get(key))
    return Number.isFinite(value) ? value : 0
  }
  const simd: string[] = []
  if (sysctl.get('hw.optional.avx2_0') === '1') simd.push('avx2')
  if (sysctl.get('hw.optional.fma') === '1') simd.push('fma')
  if (sysctl.get('hw.optional.avx1_0') === '1') simd.push('avx')
  if (sysctl.get('hw.optional.sse4_2') === '1') simd.push('sse4_2')
  if (arch === 'arm64' || sysctl.get('hw.optional.neon') === '1') simd.push('neon', 'asimd')
  const threads = number('hw.logicalcpu') || number('hw.ncpu')
  const cores = number('hw.physicalcpu') || threads
  return {
    cpu: sysctl.get('machdep.cpu.brand_string') ?? 'Apple Silicon',
    cores,
    threads,
    simd: [...new Set(simd)].sort(),
    ramTotalMB: Math.round(number('hw.memsize') / 1024 / 1024),
  }
}

/** Minimal shape of the PowerShell CIM JSON the Windows runner requests. */
export interface WindowsCimReport {
  cpu?: { Name?: string; NumberOfCores?: number; NumberOfLogicalProcessors?: number }[]
  memory?: { TotalVisibleMemorySizeKB?: number; FreePhysicalMemoryKB?: number; TotalPhysicalMemory?: number }
  disk?: { FreeSpace?: number }[]
}

/** Build Windows facts from the CIM JSON. Sizes are bytes unless the key says KB. */
export function parseWindowsCim(report: WindowsCimReport, _arch: string, simd: readonly string[] = []): Pick<HardwareInfo, 'cpu' | 'cores' | 'threads' | 'simd' | 'ramTotalMB' | 'ramAvailMB' | 'diskFreeMB'> {
  const cpu = report.cpu?.[0]
  const cores = Number(cpu?.NumberOfCores) || Number(cpu?.NumberOfLogicalProcessors) || 1
  const threads = Number(cpu?.NumberOfLogicalProcessors) || cores
  const totalKb = Number(report.memory?.TotalVisibleMemorySizeKB) || (Number(report.memory?.TotalPhysicalMemory) || 0) / 1024
  const freeKb = Number(report.memory?.FreePhysicalMemoryKB) || 0
  const diskBytes = Number(report.disk?.[0]?.FreeSpace) || 0
  return {
    cpu: cpu?.Name ?? 'unknown CPU',
    cores,
    threads,
    simd: [...simd].sort(),
    ramTotalMB: Math.round(totalKb / 1024),
    ramAvailMB: Math.round(freeKb / 1024),
    diskFreeMB: Math.round(diskBytes / 1024 / 1024),
  }
}

/** Whether the OS/arch pair has an ONNX Runtime prebuilt binary. */
export function hasPrebuiltOrt(os: string, arch: string): boolean {
  return PREBUILT_ORT_PLATFORMS.includes(`${os}-${arch}`)
}

async function execOrEmpty(io: ProbeIo, file: string, args: readonly string[]): Promise<string> {
  try {
    return await io.exec(file, args)
  } catch {
    return ''
  }
}

/** Probe the live host (or a substituted fixture host). */
export async function probeHardware(overrides: Partial<ProbeIo> = {}): Promise<HardwareInfo> {
  const io = { ...DEFAULT_IO, ...overrides }
  const modelRoot = io.env.DSH_HOME !== undefined && io.env.DSH_HOME !== '' ? io.env.DSH_HOME : io.home
  let info: Omit<HardwareInfo, 'os' | 'arch' | 'gpu' | 'detectedAt'>
  if (io.platform === 'linux') {
    const [cpuText, memText, dfText, gpu] = await Promise.all([
      execOrEmpty(io, 'cat', ['/proc/cpuinfo']).then(async text => text === '' ? io.readFile('/proc/cpuinfo') : text),
      execOrEmpty(io, 'cat', ['/proc/meminfo']).then(async text => text === '' ? io.readFile('/proc/meminfo') : text),
      execOrEmpty(io, 'df', ['-Pm', modelRoot]),
      execOrEmpty(io, 'nvidia-smi', ['--query-gpu=name', '--format=csv,noheader']),
    ])
    const cpu = parseCpuinfo(cpuText)
    const mem = parseMeminfo(memText)
    let threads = cpu.threads
    if (threads === 0) {
      const nproc = Number((await execOrEmpty(io, 'nproc', [''])).trim())
      if (Number.isFinite(nproc) && nproc > 0) threads = nproc
    }
    info = {
      cpu: cpu.cpu,
      cores: cpu.cores || threads,
      threads,
      simd: cpu.simd,
      ...mem,
      diskFreeMB: parseDf(dfText),
    }
    return {
      os: io.platform,
      arch: normalizeArch(io.arch),
      ...info,
      gpu: gpu.trim() === '' ? 'none detected' : `${gpu.trim()} (ignored: CPU EP only)`,
      detectedAt: io.now(),
    }
  }
  if (io.platform === 'darwin') {
    const [sysctlText, dfText] = await Promise.all([
      execOrEmpty(io, 'sysctl', ['-a']),
      execOrEmpty(io, 'df', ['-Pm', modelRoot]),
    ])
    const mac = parseMacHardware(parseSysctl(sysctlText), io.arch)
    info = {
      ...mac,
      ramAvailMB: mac.ramTotalMB,
      diskFreeMB: parseDf(dfText),
    }
    return {
      os: io.platform,
      arch: normalizeArch(io.arch),
      ...info,
      gpu: 'none detected (CPU EP only)',
      detectedAt: io.now(),
    }
  }
  // Windows: one PowerShell call returns the CIM facts as JSON.
  const script = [
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8;',
    '$cpu=Get-CimInstance Win32_Processor|Select-Object Name,NumberOfCores,NumberOfLogicalProcessors;',
    '$os=Get-CimInstance Win32_OperatingSystem|Select-Object @{n="TotalVisibleMemorySizeKB";e={$_.TotalVisibleMemorySize}},@{n="FreePhysicalMemoryKB";e={$_.FreePhysicalMemory}};',
    '$disk=Get-CimInstance Win32_LogicalDisk -Filter ("DeviceID=\'" + $env:SystemDrive + "\'")|Select-Object FreeSpace;',
    '@{cpu=@($cpu);memory=$os;disk=@($disk)}|ConvertTo-Json -Depth 5',
  ].join(' ')
  const raw = await execOrEmpty(io, 'powershell', ['-NoProfile', '-NonInteractive', '-Command', script])
  const report = raw.trim() === '' ? {} : JSON.parse(raw) as WindowsCimReport
  const win = parseWindowsCim(report, io.arch)
  return {
    os: io.platform,
    arch: normalizeArch(io.arch),
    ...win,
    gpu: 'none detected (CPU EP only)',
    detectedAt: io.now(),
  }
}

/** Normalize Node's arch aliases to the catalog's two names. */
export function normalizeArch(arch: string): string {
  if (arch === 'x64' || arch === 'amd64') return 'x64'
  if (arch === 'arm64' || arch === 'aarch64') return 'arm64'
  if (arch === 'ia32') return 'x86'
  return arch
}

/** Default state directory for models and lock files under `$DSH_HOME`. */
export function embeddingsRoot(home: string): string {
  return join(home, 'context', 'models', 'embeddings')
}
