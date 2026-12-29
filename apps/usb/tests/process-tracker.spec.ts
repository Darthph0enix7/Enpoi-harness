import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { describe, expect, it } from 'vitest'
import { installProcessTracker, terminateTrackedProcesses } from '../src/process-tracker.ts'

const sleep = (ms: number): Promise<void> => new Promise((done) => { setTimeout(done, ms) })

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

describe('process tracker', () => {
  it.skipIf(process.platform === 'win32')('ends a tracked child and its grandchildren', async () => {
    installProcessTracker()
    const child = spawn('/bin/sh', ['-c', 'sleep 30 & echo $!; wait'], { stdio: ['ignore', 'pipe', 'ignore'] })
    let output = ''
    child.stdout.on('data', (data) => { output += String(data) })
    for (let i = 0; i < 100 && !/^\d+\s*$/m.test(output); i++) await sleep(20)
    const grandchild = Number(/^(\d+)\s*$/m.exec(output)?.[1])
    expect(Number.isInteger(grandchild) && grandchild > 0, `no grandchild pid in ${JSON.stringify(output)}`).toBe(true)
    expect(alive(child.pid as number)).toBe(true)
    expect(alive(grandchild)).toBe(true)
    terminateTrackedProcesses()
    await once(child, 'exit').catch(() => {})
    for (let i = 0; i < 100 && (alive(child.pid as number) || alive(grandchild)); i++) await sleep(20)
    expect(alive(child.pid as number)).toBe(false)
    expect(alive(grandchild)).toBe(false)
  })
})
