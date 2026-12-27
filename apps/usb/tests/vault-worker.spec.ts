import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { origFs } from '../src/vault/originals.ts'
import { installVault, uninstallVault } from '../src/vault/fslayer.ts'
import { verifyCurrentGenerationInWorker } from '../../../packages/session/session-persistence-jsonl/src/migration-verifier.ts'

describe('vault worker thread bypass', () => {
  let root: string
  let home: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'vault-worker-'))
    home = join(root, 'home')
    mkdirSync(home)
    installVault({ dataKey: randomBytes(32), homeRoot: home, caseInsensitive: false })
  })

  afterEach(() => {
    uninstallVault()
    rmSync(root, { recursive: true, force: true })
  })

  it('verifies an encrypted session generation in-process while the vault is installed', async () => {
    const path = join(home, 'staged.jsonl')
    const header = Buffer.from(`${JSON.stringify({
      type: 'session',
      version: SESSION_FORMAT_VERSION,
      id: 'natural-exit',
      createdAt: 1,
      delegationDepth: 0,
      isSeeded: false,
    })}\n`)
    fs.writeFileSync(path, header)
    expect(fs.readFileSync(path).equals(header)).toBe(true)
    const fd = origFs.openSync(path, 'r')
    const raw = Buffer.alloc(origFs.fstatSync(fd).size)
    origFs.readSync(fd, raw, 0, raw.length, 0)
    origFs.closeSync(fd)
    expect(raw.includes(Buffer.from('natural-exit'))).toBe(false)
    const result = await verifyCurrentGenerationInWorker(path, 'none', 'natural-exit', 0)
    expect(result.bytes).toBe(header.length)
    expect(result.digest).toBe(createHash('sha256').update(header).digest('hex'))
  })
})
