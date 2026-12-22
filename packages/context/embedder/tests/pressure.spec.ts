/** Host-pressure parsers and load/unload/bulk decisions. */

import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PRESSURE_POLICY,
  decideBulkIndex,
  decideLoad,
  decideUnload,
  parseAvailableMeminfo,
  parseDarwinPower,
  parseDarwinVmStat,
  parseLinuxPower,
  parseWindowsBattery,
  parseWindowsFreeMemory,
  readHostPressure,
  type PressureIo,
} from '../src/pressure.ts'

describe('pressure parsers', () => {
  it('reads MemAvailable from /proc/meminfo', () => {
    expect(parseAvailableMeminfo('MemTotal: 65536000 kB\nMemAvailable: 2097152 kB\n')).toBe(2048)
    expect(parseAvailableMeminfo('MemTotal: 1 kB\n')).toBeUndefined()
  })

  it('reads macOS vm_stat free + inactive pages', () => {
    const text = [
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
      'Pages free:                       1000.',
      'Pages active:                     5000.',
      'Pages inactive:                   2000.',
    ].join('\n')
    // (1000 + 2000) * 16384 / 1024 / 1024 = 46.875 → 47
    expect(parseDarwinVmStat(text)).toBe(47)
  })

  it('reads macOS battery and low-power mode', () => {
    expect(parseDarwinPower("Now drawing from 'Battery Power'")).toEqual({ onBattery: true })
    expect(parseDarwinPower("Now drawing from 'AC Power' LowPowerMode 1")).toEqual({ lowPower: true })
  })

  it('reads Linux power_supply statuses', () => {
    expect(parseLinuxPower(['Charging'])).toEqual({ onBattery: false })
    expect(parseLinuxPower(['Discharging'])).toEqual({ onBattery: true })
    expect(parseLinuxPower(['Unknown'])).toEqual({})
  })

  it('reads Windows free memory and battery status', () => {
    expect(parseWindowsFreeMemory('8388608\r\n')).toBe(8192)
    expect(parseWindowsBattery('2')).toEqual({ onBattery: false })
    expect(parseWindowsBattery('1')).toEqual({ onBattery: true })
  })
})

describe('pressure decisions', () => {
  it('refuses a cold load below expectedRss * 2 + margin', () => {
    const policy = { ...DEFAULT_PRESSURE_POLICY, ramMultiplier: 2, ramMarginMB: 512 }
    expect(decideLoad({ availableMB: 1500 }, 820, policy)).toMatchObject({ allow: false })
    expect(decideLoad({ availableMB: 3000 }, 820, policy).allow).toBe(true)
    // Unknown availability fails open so a missing probe never blocks a load.
    expect(decideLoad({}, 820, policy).allow).toBe(true)
  })

  it('unloads early under pressure but not above the floor', () => {
    const policy = { ...DEFAULT_PRESSURE_POLICY, ramMarginMB: 512 }
    expect(decideUnload({ availableMB: 900 }, 820, policy).allow).toBe(false)
    expect(decideUnload({ availableMB: 1500 }, 820, policy).allow).toBe(true)
  })

  it('defers bulk indexing on battery, low power, load and streaming turns', () => {
    const policy = DEFAULT_PRESSURE_POLICY
    expect(decideBulkIndex({ onBattery: true }, false, policy)).toMatchObject({ allow: false })
    expect(decideBulkIndex({ lowPower: true }, false, policy)).toMatchObject({ allow: false })
    expect(decideBulkIndex({ load1: 20, cores: 8 }, false, policy)).toMatchObject({ allow: false })
    expect(decideBulkIndex({ load1: 1, cores: 8 }, true, policy)).toMatchObject({ allow: false })
    expect(decideBulkIndex({ load1: 1, cores: 8, onBattery: false }, false, policy).allow).toBe(true)
  })
})

describe('readHostPressure', () => {
  it('composes Linux meminfo and power_supply probes', async () => {
    const io: PressureIo = {
      platform: 'linux',
      readFile: async (path) => {
        if (path === '/proc/meminfo') return 'MemAvailable: 4096000 kB\n'
        if (path.endsWith('/status')) return 'Discharging\n'
        throw new Error('missing')
      },
      readdir: async () => ['BAT0'],
      exec: async () => { throw new Error('unused') },
      loadavg: () => [0.5, 0.4, 0.3],
      cpuCount: () => 8,
    }
    await expect(readHostPressure(io)).resolves.toMatchObject({
      availableMB: 4000,
      load1: 0.5,
      cores: 8,
      onBattery: true,
    })
  })

  it('fails open on a throwing probe', async () => {
    const io: PressureIo = {
      platform: 'linux',
      readFile: async () => { throw new Error('denied') },
      readdir: async () => { throw new Error('denied') },
      exec: async () => { throw new Error('denied') },
      loadavg: () => [0, 0, 0],
      cpuCount: () => 4,
    }
    await expect(readHostPressure(io)).resolves.toMatchObject({ cores: 4 })
  })
})

describe('Windows pressure probes (no per-tick PowerShell churn)', () => {
  it('uses in-process freemem and caches the battery probe', async () => {
    let calls = 0
    let now = 1000
    const io: PressureIo = {
      platform: 'win32',
      readFile: async () => { throw new Error('unused') },
      readdir: async () => [],
      loadavg: () => [0, 0, 0],
      cpuCount: () => 8,
      freemem: () => 4 * 1024 * 1024 * 1024,
      now: () => now,
      powerShellIntervalMs: 10_000,
      exec: async () => {
        calls += 1
        return '1'
      },
    }
    await expect(readHostPressure(io)).resolves.toMatchObject({ availableMB: 4096, onBattery: true })
    await expect(readHostPressure(io)).resolves.toMatchObject({ availableMB: 4096, onBattery: true })
    expect(calls).toBe(1)
    now += 10_000
    await expect(readHostPressure(io)).resolves.toMatchObject({ availableMB: 4096, onBattery: true })
    expect(calls).toBe(2)
  })

  it('times out a hung PowerShell probe instead of hanging the caller', async () => {
    const io: PressureIo = {
      platform: 'win32',
      readFile: async () => { throw new Error('unused') },
      readdir: async () => [],
      loadavg: () => [0, 0, 0],
      cpuCount: () => 8,
      freemem: () => 2 * 1024 * 1024 * 1024,
      powerShellTimeoutMs: 15,
      powerShellIntervalMs: 1000,
      exec: () => new Promise<string>(() => {}),
    }
    const started = Date.now()
    const pressure = await readHostPressure(io)
    expect(pressure.availableMB).toBe(2048)
    expect(pressure.onBattery).toBeUndefined()
    expect(Date.now() - started).toBeLessThan(1000)
  })
})
