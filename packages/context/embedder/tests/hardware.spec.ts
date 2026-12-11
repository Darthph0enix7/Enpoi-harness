/** Hardware parsers and the data-driven tier table (D3 §10.3). */

import { describe, expect, it } from 'vitest'
import {
  parseCpuinfo,
  parseDf,
  parseMacHardware,
  parseMeminfo,
  parseSysctl,
  parseWindowsCim,
  probeHardware,
  type ProbeIo,
} from '../src/hardware.ts'
import { SHIPPED_MODELS } from '../src/catalog.ts'
import { resolveThreads, resolveTier } from '../src/tier.ts'
import type { HardwareInfo } from '../src/hardware.ts'

const LINUX_CPUINFO = `processor\t: 0
vendor_id\t: GenuineIntel
model name\t: Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz
physical id\t: 0
core id\t\t: 0
flags\t\t: fpu sse4_1 sse4_2 avx avx2 fma avx512f

processor\t: 1
vendor_id\t: GenuineIntel
model name\t: Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz
physical id\t: 0
core id\t\t: 1
flags\t\t: fpu sse4_1 sse4_2 avx avx2 fma avx512f
`

const LINUX_MEMINFO = `MemTotal:       65843200 kB
MemFree:         2048000 kB
MemAvailable:   41943040 kB
`

const LINUX_DF = `Filesystem     1M-blocks  Used Available Use% Mounted on
/dev/nvme0n1p2    232000 200000     32000  87% /
`

const server: HardwareInfo = {
  os: 'linux',
  arch: 'x64',
  cpu: 'Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz',
  cores: 14,
  threads: 28,
  simd: ['avx', 'avx2', 'fma', 'sse4_1', 'sse4_2'],
  ramTotalMB: 64218,
  ramAvailMB: 40960,
  diskFreeMB: 30000,
  gpu: 'none detected',
  detectedAt: '2026-12-11T00:00:00.000Z',
}

describe('Linux parsers', () => {
  it('reads cpu model, physical cores, threads and SIMD flags', () => {
    expect(parseCpuinfo(LINUX_CPUINFO)).toEqual({
      cpu: 'Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz',
      cores: 2,
      threads: 2,
      simd: ['avx', 'avx2', 'fma', 'sse4_1', 'sse4_2', 'avx512f'].sort(),
    })
  })

  it('falls back to logical processors when core ids are absent', () => {
    const text = 'processor : 0\nmodel name : CPU A\nprocessor : 1\nmodel name : CPU A\n'
    expect(parseCpuinfo(text).cores).toBe(2)
  })

  it('parses memory and disk availability', () => {
    expect(parseMeminfo(LINUX_MEMINFO)).toEqual({ ramTotalMB: 64300, ramAvailMB: 40960 })
    expect(parseDf(LINUX_DF)).toBe(32000)
  })
})

describe('macOS and Windows parsers', () => {
  it('reads sysctl facts and NEON on Apple Silicon', () => {
    const sysctl = parseSysctl([
      'hw.optional.avx2_0: 0',
      'hw.optional.neon: 1',
      'hw.logicalcpu: 10',
      'hw.physicalcpu: 10',
      'hw.memsize: 17179869184',
      'machdep.cpu.brand_string: Apple M2',
    ].join('\n'))
    expect(parseMacHardware(sysctl, 'arm64')).toEqual({
      cpu: 'Apple M2',
      cores: 10,
      threads: 10,
      simd: ['asimd', 'neon'],
      ramTotalMB: 16384,
    })
  })

  it('reads the PowerShell CIM report', () => {
    expect(parseWindowsCim({
      cpu: [{ Name: 'Intel Core i7', NumberOfCores: 8, NumberOfLogicalProcessors: 16 }],
      memory: { TotalVisibleMemorySizeKB: 33554432, FreePhysicalMemoryKB: 16777216 },
      disk: [{ FreeSpace: 100 * 1024 * 1024 * 1024 }],
    }, 'x64', ['avx2', 'fma'])).toEqual({
      cpu: 'Intel Core i7',
      cores: 8,
      threads: 16,
      simd: ['avx2', 'fma'],
      ramTotalMB: 32768,
      ramAvailMB: 16384,
      diskFreeMB: 102400,
    })
  })
})

describe('probeHardware', () => {
  it('assembles Linux facts from the injected runner', async () => {
    const io: Partial<ProbeIo> = {
      platform: 'linux',
      arch: 'x64',
      home: '/home/tester',
      env: { DSH_HOME: '/home/tester/.dsh' },
      now: () => '2026-12-11T00:00:00.000Z',
      readFile: async path => path.endsWith('cpuinfo') ? LINUX_CPUINFO : LINUX_MEMINFO,
      exec: async (file, args) => {
        if (file === 'cat' && args[0] === '/proc/cpuinfo') return LINUX_CPUINFO
        if (file === 'cat' && args[0] === '/proc/meminfo') return LINUX_MEMINFO
        if (file === 'df') return LINUX_DF
        if (file === 'nvidia-smi') return ''
        throw new Error(`unexpected ${file}`)
      },
    }
    const info = await probeHardware(io)
    expect(info.os).toBe('linux')
    expect(info.arch).toBe('x64')
    expect(info.ramTotalMB).toBe(64300)
    expect(info.diskFreeMB).toBe(32000)
    expect(info.gpu).toBe('none detected')
    expect(info.detectedAt).toBe('2026-12-11T00:00:00.000Z')
  })

  it('assembles macOS facts', async () => {
    const info = await probeHardware({
      platform: 'darwin',
      arch: 'arm64',
      home: '/Users/tester',
      env: {},
      now: () => 'now',
      exec: async (file) => {
        if (file === 'sysctl') return 'hw.logicalcpu: 8\nhw.physicalcpu: 8\nhw.memsize: 8589934592\nmachdep.cpu.brand_string: Apple M1\nhw.optional.neon: 1\n'
        if (file === 'df') return 'Filesystem 1M-blocks Used Available Use% Mounted on\n/dev/disk 100 50 50000 1% /\n'
        throw new Error('unexpected')
      },
    })
    expect(info).toMatchObject({ os: 'darwin', arch: 'arm64', cpu: 'Apple M1', ramTotalMB: 8192, diskFreeMB: 50000 })
  })

  it('assembles Windows facts from the CIM PowerShell report', async () => {
    const info = await probeHardware({
      platform: 'win32',
      arch: 'x64',
      home: 'C:\\Users\\tester',
      env: { DSH_HOME: 'C:\\Users\\tester\\.dsh' },
      now: () => 'now',
      exec: async () => JSON.stringify({
        cpu: [{ Name: 'Intel Core i7', NumberOfCores: 8, NumberOfLogicalProcessors: 16 }],
        memory: { TotalVisibleMemorySizeKB: 33554432, FreePhysicalMemoryKB: 16777216 },
        disk: [{ FreeSpace: 500 * 1024 * 1024 * 1024 }],
      }),
    })
    expect(info).toMatchObject({ os: 'win32', arch: 'x64', cpu: 'Intel Core i7', cores: 8, threads: 16, ramTotalMB: 32768, diskFreeMB: 512000 })
  })

  it('ignores a failing GPU probe', async () => {
    const info = await probeHardware({
      platform: 'linux',
      arch: 'x64',
      env: { DSH_HOME: '/tmp' },
      exec: async (file) => {
        if (file === 'cat') return file.endsWith('cpuinfo') ? LINUX_CPUINFO : LINUX_MEMINFO
        if (file === 'df') return LINUX_DF
        throw new Error('no gpu')
      },
    })
    expect(info.gpu).toBe('none detected')
  })
})

describe('tier policy', () => {
  const catalog = SHIPPED_MODELS
  it('turns off when disabled, too small, or without an ORT build', () => {
    expect(resolveTier(server, { enabled: false, catalog }).reason).toContain('disabled')
    expect(resolveTier({ ...server, ramTotalMB: 2048 }, { catalog }).tier).toBe('off')
    expect(resolveTier({ ...server, diskFreeMB: 512 }, { catalog }).tier).toBe('off')
    expect(resolveTier({ ...server, os: 'freebsd' }, { catalog }).reason).toContain('no ONNX Runtime prebuilt')
  })

  it('uses light on small RAM, few cores, or x64 without AVX2', () => {
    expect(resolveTier({ ...server, ramTotalMB: 6000 }, { catalog })).toMatchObject({ tier: 'light', modelId: 'granite-97m-r2' })
    expect(resolveTier({ ...server, cores: 2 }, { catalog })).toMatchObject({ tier: 'light' })
    const decision = resolveTier({ ...server, simd: ['sse4_2'] }, { catalog })
    expect(decision.tier).toBe('light')
    expect(decision.reason).toContain('AVX2')
  })

  it('uses Granite for standard and keeps the measured RSS', () => {
    const decision = resolveTier(server, { catalog })
    expect(decision).toMatchObject({ tier: 'standard', modelId: 'granite-97m-r2', dims: 384, expectedRssMB: 820 })
    expect(decision.artifact?.quant).toBe('quint8-avx2')
  })

  it('selects the arm64-safe artifact and the quality opt-in', () => {
    expect(resolveTier({ ...server, arch: 'arm64', simd: ['neon'] }, { catalog }).artifact?.quant).toBe('fp32')
    expect(resolveTier(server, { catalog, tier: 'quality' })).toMatchObject({
      tier: 'quality',
      modelId: 'embeddinggemma-300m',
      dims: 256,
      expectedRssMB: 900,
    })
  })

  it('honors a pinned model and dimension, and rejects an unknown id', () => {
    expect(resolveTier(server, { catalog, model: 'minilm-l6-v2', dims: 384 })).toMatchObject({ modelId: 'minilm-l6-v2', dims: 384 })
    expect(resolveTier(server, { catalog, model: 'missing' })).toMatchObject({ tier: 'off' })
  })

  it('resolves threads from the logical CPU count', () => {
    expect(resolveThreads(server, 'auto')).toBe(2)
    expect(resolveThreads({ cores: 4 }, 'auto')).toBe(1)
    expect(resolveThreads(server, 4)).toBe(4)
  })
})
