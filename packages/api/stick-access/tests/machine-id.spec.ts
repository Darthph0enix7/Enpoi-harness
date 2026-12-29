import { describe, expect, it } from 'vitest'
import { hashMachineId, machineIdProvider, readMachineId, resolveMachineId, TEST_MACHINE_ID_ENV } from '../src/machine-id.ts'

describe('machine id', () => {
  it('reads /etc/machine-id on Linux', async () => {
    const result = await readMachineId({
      platform: 'linux',
      readFile: async (path) => {
        expect(path).toBe('/etc/machine-id')
        return '  abcdef0123456789  \n'
      },
    })
    expect(result).toEqual({ ok: true, raw: 'abcdef0123456789' })
  })

  it('reads IOPlatformUUID from ioreg on macOS', async () => {
    const result = await readMachineId({
      platform: 'darwin',
      execFile: async (file, args) => {
        expect(file).toBe('ioreg')
        expect(args).toContain('IOPlatformExpertDevice')
        return { stdout: '    "IOPlatformUUID" = "12345678-ABCD-EF01-2345-6789ABCDEF01"\n' }
      },
    })
    expect(result).toEqual({ ok: true, raw: '12345678-ABCD-EF01-2345-6789ABCDEF01' })
  })

  it('reads MachineGuid with reg.exe on Windows and never PowerShell', async () => {
    const result = await readMachineId({
      platform: 'win32',
      execFile: async (file, args) => {
        expect(file).toBe('reg.exe')
        expect(file.toLowerCase()).not.toContain('powershell')
        expect(args).toContain('MachineGuid')
        return { stdout: '    MachineGuid    REG_SZ    12345678-ABCD-EF01-2345-6789ABCDEF01\n' }
      },
    })
    expect(result).toEqual({ ok: true, raw: '12345678-ABCD-EF01-2345-6789ABCDEF01' })
  })

  it('reports a clear failure when the id cannot be read or times out', async () => {
    const missing = await readMachineId({
      platform: 'linux',
      readFile: async () => { throw new Error('ENOENT') },
    })
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.reason).toContain('/etc/machine-id')
    const empty = await readMachineId({ platform: 'linux', readFile: async () => '   \n' })
    expect(empty.ok).toBe(false)
    const timeout = await readMachineId({
      platform: 'linux',
      timeoutMs: 20,
      readFile: async () => await new Promise<string>(() => { /* never resolves */ }),
    })
    expect(timeout.ok).toBe(false)
    if (!timeout.ok) expect(timeout.reason).toContain('timed out')
    const unsupported = await readMachineId({ platform: 'freebsd' })
    expect(unsupported.ok).toBe(false)
  })

  it('honours the test-only override only when the launcher set it', async () => {
    const previous = process.env[TEST_MACHINE_ID_ENV]
    try {
      Reflect.deleteProperty(process.env, TEST_MACHINE_ID_ENV)
      const normal = machineIdProvider('stick-a', { platform: 'linux', readFile: async () => 'raw-id' })
      expect(await normal()).toEqual({ ok: true, machineId: hashMachineId('raw-id', 'stick-a') })
      process.env[TEST_MACHINE_ID_ENV] = 'machine-test'
      const test = machineIdProvider('stick-a', { platform: 'linux', readFile: async () => 'raw-id' })
      expect(await test()).toEqual({ ok: true, machineId: 'machine-test' })
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, TEST_MACHINE_ID_ENV)
      else process.env[TEST_MACHINE_ID_ENV] = previous
    }
  })

  it('hashes the raw id with a domain prefix and the stick id', async () => {
    const a = hashMachineId('raw-id', 'stick-a')
    const b = hashMachineId('raw-id', 'stick-b')
    expect(a).not.toBe(b)
    expect(a).not.toContain('raw-id')
    const resolved = await resolveMachineId('stick-a', { platform: 'linux', readFile: async () => 'raw-id' })
    expect(resolved).toEqual({ ok: true, machineId: a })
  })
})
