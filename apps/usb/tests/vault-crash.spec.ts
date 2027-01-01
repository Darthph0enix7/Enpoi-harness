import { describe, it, expect } from 'vitest'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readFileData } from '../src/vault/record.ts'

const VAULT = join(process.cwd(), 'apps/usb/src/vault')

function spawnChild(
  script: string,
  key: Buffer,
): { child: ReturnType<typeof spawn>; output: () => string; exited: Promise<number | null> } {
  const dir = mkdtempSync(join(tmpdir(), 'vault-child-'))
  const file = join(dir, 'child.mts')
  writeFileSync(file, script)
  const child = spawn(process.execPath, ['--import', 'tsx/esm', file], {
    cwd: process.cwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', (data) => { output += String(data) })
  child.stderr.on('data', (data) => { output += String(data) })
  child.stdin.on('error', () => {})
  child.stdin.end(key.toString('hex'))
  const exited = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => {
      rmSync(dir, { recursive: true, force: true })
      resolve(code)
    })
  })
  return { child, output: () => output, exited }
}

async function waitForLine(output: () => string, pattern: RegExp, timeoutMs = 20_000): Promise<void> {
  const started = Date.now()
  while (!pattern.test(output())) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${pattern}; output:\n${output()}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

describe('vault crash safety', () => {
  it('keeps every synced append after SIGKILL', async () => {
    for (const delay of [0, 2, 5]) {
      const root = mkdtempSync(join(tmpdir(), 'vault-crash-append-'))
      const home = join(root, 'home')
      mkdirSync(home)
      const path = join(home, 'log.bin')
      const key = randomBytes(32)
      const chunkSize = 1000
      const script = `
        import { readFileSync } from 'node:fs'
        import fs from 'node:fs'
        import { installVault } from ${JSON.stringify(join(VAULT, 'fslayer.ts'))}
        const key = Buffer.from(readFileSync(0, 'utf8').trim(), 'hex')
        installVault({ dataKey: key, homeRoot: ${JSON.stringify(home)}, caseInsensitive: false })
        const fd = fs.openSync(${JSON.stringify(path)}, 'a')
        for (let i = 0; ; i++) {
          const chunk = Buffer.alloc(${chunkSize}, i & 0xff)
          fs.writeSync(fd, chunk)
          fs.fsyncSync(fd)
          fs.writeSync(1, 'SYNCED ' + i + '\\n')
        }
      `
      const { child, output, exited } = spawnChild(script, key)
      try {
        await waitForLine(output, /SYNCED 2\n/)
        await new Promise(resolve => setTimeout(resolve, delay))
        child.kill('SIGKILL')
        await exited
        const synced = [...output().matchAll(/SYNCED (\d+)/g)].map(match => Number(match[1]))
        const lastSynced = Math.max(...synced)
        const plaintext = readFileData(path, key)
        expect(plaintext.length).toBeGreaterThanOrEqual((lastSynced + 1) * chunkSize)
        expect(plaintext.length % chunkSize).toBe(0)
        const chunks = plaintext.length / chunkSize
        const expected = Buffer.alloc(plaintext.length)
        for (let i = 0; i < chunks; i++) expected.fill(i & 0xff, i * chunkSize, (i + 1) * chunkSize)
        expect(plaintext.equals(expected)).toBe(true)
      } finally {
        child.kill('SIGKILL')
        rmSync(root, { recursive: true, force: true })
      }
    }
  }, 60_000)

  it('keeps the kept bytes when SIGKILL lands during truncate', async () => {
    const size = 8 * 1024 * 1024
    const target = 7 * 1024 * 1024 + 1000
    const expected = Buffer.alloc(size)
    for (let i = 0; i < size; i++) expected[i] = i & 0xff
    let killedBeforeDone = 0
    // A busy machine can finish the truncate before the kill arrives, so keep
    // trying until at least one kill really landed in the middle.
    const delays = [0, 1, 3, 0, 0, 0, 0, 0, 0, 0]
    for (const [attempt, delay] of delays.entries()) {
      if (attempt >= 3 && killedBeforeDone > 0) break
      const root = mkdtempSync(join(tmpdir(), 'vault-crash-trunc-'))
      const home = join(root, 'home')
      mkdirSync(home)
      const path = join(home, 'big.bin')
      const key = randomBytes(32)
      const script = `
        import { readFileSync } from 'node:fs'
        import fs from 'node:fs'
        import { installVault } from ${JSON.stringify(join(VAULT, 'fslayer.ts'))}
        import { writeFileData, truncateFileData } from ${JSON.stringify(join(VAULT, 'record.ts'))}
        const key = Buffer.from(readFileSync(0, 'utf8').trim(), 'hex')
        installVault({ dataKey: key, homeRoot: ${JSON.stringify(home)}, caseInsensitive: false })
        const data = Buffer.alloc(${size})
        for (let i = 0; i < data.length; i++) data[i] = i & 0xff
        writeFileData(${JSON.stringify(path)}, key, data, 0o600, false, true)
        fs.writeSync(1, 'READY\\n')
        truncateFileData(${JSON.stringify(path)}, key, ${target})
        fs.writeSync(1, 'DONE\\n')
      `
      const { child, output, exited } = spawnChild(script, key)
      try {
        if (delay === 0) {
          // Kill from the output event itself: polling adds up to 10 ms.
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => { reject(new Error(`timed out waiting for READY; output:\n${output()}`)) }, 30_000)
            const check = (): void => {
              if (!output().includes('READY\n')) return
              clearTimeout(timer)
              child.kill('SIGKILL')
              resolve()
            }
            child.stdout?.on('data', check)
            check()
          })
        } else {
          await waitForLine(output, /READY\n/, 30_000)
          await new Promise(resolve => setTimeout(resolve, delay))
        }
        child.kill('SIGKILL')
        await exited
        if (!output().includes('DONE')) killedBeforeDone++
        const plaintext = readFileData(path, key)
        expect([size, target]).toContain(plaintext.length)
        expect(plaintext.subarray(0, target).equals(expected.subarray(0, target))).toBe(true)
        if (plaintext.length === size) expect(plaintext.equals(expected)).toBe(true)
      } finally {
        child.kill('SIGKILL')
        rmSync(root, { recursive: true, force: true })
      }
    }
    expect(killedBeforeDone).toBeGreaterThan(0)
  }, 120_000)
})
