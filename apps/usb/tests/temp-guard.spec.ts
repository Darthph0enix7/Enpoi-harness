import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const fixture = fileURLToPath(new URL('./fixtures/temp-guard-hold.mts', import.meta.url))
const sleep = (ms: number): Promise<void> => new Promise((done) => { setTimeout(done, ms) })

describe('temporary folder guard', () => {
  let root: string
  let folder: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'temp-guard-'))
    folder = join(root, "enpoi $(touch x) 'quoted' folder")
    mkdirSync(join(folder, 'sub'), { recursive: true })
    writeFileSync(join(folder, 'sub', 'output.txt'), 'chat text')
    writeFileSync(join(root, 'other.txt'), 'keep')
  })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  async function gone(): Promise<boolean> {
    for (let i = 0; i < 80 && existsSync(folder); i++) await sleep(50)
    return !existsSync(folder)
  }

  it('deletes only that folder after a hard kill, and not earlier', async () => {
    const child = spawn(process.execPath, [fixture, folder, 'hold'], { stdio: ['ignore', 'pipe', 'inherit'] })
    const exited = once(child, 'exit')
    await once(child.stdout, 'data')
    await sleep(300)
    expect(existsSync(folder)).toBe(true)
    child.kill('SIGKILL')
    await exited
    expect(await gone()).toBe(true)
    expect(existsSync(join(root, 'other.txt'))).toBe(true)
    expect(existsSync(join(root, 'x'))).toBe(false)
  })

  it.skipIf(process.platform !== 'linux')('ends the guard shell itself after a hard kill', async () => {
    const child = spawn(process.execPath, [fixture, folder, 'hold'], { stdio: ['ignore', 'pipe', 'inherit'] })
    const exited = once(child, 'exit')
    await once(child.stdout, 'data')
    child.kill('SIGKILL')
    await exited
    expect(await gone()).toBe(true)
    const guardAlive = (): boolean => {
      for (const name of readdirSync('/proc')) {
        if (!/^\d+$/u.test(name)) continue
        try {
          const cmdline = readFileSync(`/proc/${name}/cmdline`, 'utf8')
          if (cmdline.includes(folder) && cmdline.includes('rm -rf --')) return true
        } catch { /* process exited */ }
      }
      return false
    }
    for (let i = 0; i < 100 && guardAlive(); i++) await sleep(50)
    expect(guardAlive()).toBe(false)
  })

  it('does not keep the program running', async () => {
    const child = spawn(process.execPath, [fixture, folder, 'end'], { stdio: ['ignore', 'pipe', 'inherit'] })
    const [code] = await once(child, 'exit') as [number | null]
    expect(code).toBe(0)
    expect(await gone()).toBe(true)
  })
})
