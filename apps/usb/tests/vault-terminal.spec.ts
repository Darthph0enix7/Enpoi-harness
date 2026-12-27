import { afterEach, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { createKeyFile, readKeyFile, unwrapDataKey, writeKeyFile } from '../src/vault/keyfile.ts'

interface PtyProcess {
  onData(listener: (data: string) => void): void
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): void
  write(data: string): void
  kill(signal?: string): void
}

const require = createRequire(join(process.cwd(), 'packages/subprocess/subprocess-local/package.json'))
const pty = require('node-pty') as {
  spawn(file: string, args: string[], options: { cols: number; rows: number; cwd: string; env: NodeJS.ProcessEnv }): PtyProcess
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vault-terminal-'))
  dirs.push(dir)
  return dir
}

function spawn(args: string[]): { child: PtyProcess; output: () => string; exited: Promise<{ exitCode: number; signal?: number }> } {
  const child = pty.spawn(process.execPath, ['--import', 'tsx', ...args], {
    cols: 120,
    rows: 30,
    cwd: process.cwd(),
    env: { ...process.env, TERM: 'xterm-256color' },
  })
  let text = ''
  child.onData((data) => { text += data })
  const exited = new Promise<{ exitCode: number; signal?: number }>((resolve) => {
    child.onExit((event) => { resolve(event) })
  })
  return { child, output: () => text, exited }
}

async function waitFor(output: () => string, pattern: RegExp, timeoutMs = 15_000): Promise<void> {
  const started = Date.now()
  while (!pattern.test(output())) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${pattern}; output:\n${output()}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

async function waitExit(
  exited: Promise<{ exitCode: number; signal?: number }>,
  timeoutMs = 10_000,
): Promise<{ exitCode: number; signal?: number }> {
  const result = await Promise.race([
    exited,
    new Promise<'timeout'>((resolve) => { setTimeout(() => { resolve('timeout') }, timeoutMs) }),
  ])
  if (result === 'timeout') throw new Error('process did not exit')
  return result
}

describe('vault terminal password flow', () => {
  it('exits on Ctrl+C at the new-password prompt', async () => {
    const data = scratch()
    const { child, output, exited } = spawn(['apps/usb/src/main.ts', '--data', data, '--no-open'])
    try {
      await waitFor(output, /New password/)
      child.write('\x03')
      const result = await waitExit(exited)
      expect(result.exitCode).toBe(0)
    } finally {
      child.kill('SIGKILL')
    }
  })

  it('exits after three wrong passwords', async () => {
    const data = scratch()
    writeKeyFile(data, createKeyFile(Buffer.from('password-1'), randomBytes(32)))
    const { child, output, exited } = spawn(['apps/usb/src/main.ts', '--data', data, '--no-open'])
    try {
      await waitFor(output, /Password:/)
      child.write('wrong-password-1\r')
      await waitFor(output, /Wrong password/)
      child.write('wrong-password-2\r')
      await waitFor(output, /Wrong password[\s\S]*Wrong password/)
      child.write('wrong-password-3\r')
      const result = await waitExit(exited)
      expect(result.exitCode).toBe(1)
      expect(output()).toContain('too many wrong attempts')
    } finally {
      child.kill('SIGKILL')
    }
  })

  it('changes the password from a terminal', async () => {
    const data = scratch()
    const dataKey = randomBytes(32)
    writeKeyFile(data, createKeyFile(Buffer.from('password-1'), dataKey))
    const { child, output, exited } = spawn(['apps/usb/src/main.ts', '--data', data, '--change-password'])
    try {
      await waitFor(output, /Current password:/)
      child.write('password-1\r')
      await waitFor(output, /New password/)
      child.write('password-2\r')
      await waitFor(output, /Repeat password:/)
      child.write('password-2\r')
      const result = await waitExit(exited)
      expect(result.exitCode).toBe(0)
      expect(unwrapDataKey(readKeyFile(data), Buffer.from('password-2')).equals(dataKey)).toBe(true)
    } finally {
      child.kill('SIGKILL')
    }
  })

  it('stops a running process with Ctrl+C after unlock', async () => {
    const data = scratch()
    writeKeyFile(data, createKeyFile(Buffer.from('password-1'), randomBytes(32)))
    const { child, output, exited } = spawn(['apps/usb/tests/fixtures/unlock-hold.mts', data])
    try {
      await waitFor(output, /Password:/)
      child.write('password-1\r')
      await waitFor(output, /UNLOCKED/)
      child.write('\x03')
      const result = await waitExit(exited)
      expect(result.exitCode === 0 || result.signal === 2 || result.exitCode === 130).toBe(true)
    } finally {
      child.kill('SIGKILL')
    }
  })
})
