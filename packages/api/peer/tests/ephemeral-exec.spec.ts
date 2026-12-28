/**
 * Ephemeral relay pairing behavior in native execution: proof-gated auth,
 * exec-signal cancellation, protected paths, audit path under DSH_HOME, the
 * page approval seam, and the running-command count.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { withPeerAuth } from '../src/host.ts'
import { PeerPairingsStore } from '../src/pairings.ts'
import { PeerExecService } from '../src/remote-exec/service.ts'
import { installExecApprovalSeam } from '../src/remote-exec/approval.ts'
import type { PeerExecApprovalDecision, PeerExecApprovalPage, PeerExecApprovalRequest, PeerExecStreamItem } from '../src/remote-exec/types.ts'

const roots: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'peer-ephemeral-'))
  roots.push(root)
  return root
}

const TOKEN = 'ephemeral-token-0123456789abcdef'
const PROOF = 'proof-0123456789abcdef'
const TOKEN_HASH = `sha256$${createHash('sha256').update(TOKEN, 'utf8').digest('hex')}`

function mount(root: string, options: { readonly mode?: 'allow' | 'ask' | 'off'; readonly denyPaths?: readonly string[]; readonly page?: PeerExecApprovalPage } = {}) {
  const pairings = new PeerPairingsStore(join(root, 'pairings.yaml'), join(root, 'peer-state.json'), {})
  const ctx = new Context()
  contexts.push(ctx)
  if (options.page !== undefined) {
    ctx.provide('peerExecApprovalPage', options.page)
    installExecApprovalSeam(ctx)
  }
  const service = new PeerExecService(ctx, { pairings, home: root, auditPath: join(root, 'audit.jsonl') })
  const dispose = pairings.addEphemeralPairing({
    alias: 'owner' as never,
    peer: 'owner-device',
    exposure: 'debug',
    debug: false,
    sessionAccess: 'all',
    create: {},
    allowedWorkspaces: ['*'],
    tokenHash: TOKEN_HASH,
    exec: {
      mode: options.mode ?? 'allow',
      workspaceRoots: [root],
      ...(options.denyPaths === undefined ? {} : { denyPaths: options.denyPaths }),
    },
  }, { relayProof: PROOF })
  return { pairings, service, dispose }
}

function auth<T>(fn: () => T, proof: string | undefined = PROOF): T {
  return withPeerAuth(`Bearer ${TOKEN}`, fn, proof)
}

describe('ephemeral pairing native execution', () => {
  it('requires the relay proof and refuses a missing or wrong one', async () => {
    const root = tempRoot()
    const { service } = mount(root)
    const ran = await auth(() => service.exec({ command: 'printf proof-ok' }))
    expect(ran.stdout).toBe('proof-ok')
    await expect(withPeerAuth(`Bearer ${TOKEN}`, () => service.exec({ command: 'printf no-proof' }))).rejects.toMatchObject({ code: 'peer/forbidden' })
    await expect(withPeerAuth(`Bearer ${TOKEN}`, () => service.exec({ command: 'printf wrong' }), 'wrong')).rejects.toMatchObject({ code: 'peer/forbidden' })
    await expect(withPeerAuth('Bearer wrong-token', () => service.exec({ command: 'printf wrong' }), PROOF)).rejects.toMatchObject({ code: 'peer/forbidden' })
  })

  it('aborts a running command when the pairing exec signal aborts and counts active runs', async () => {
    const root = tempRoot()
    const { pairings, service } = mount(root)
    const controller = new AbortController()
    const frames: PeerExecStreamItem[] = []
    const run = auth(async () => {
      for await (const frame of service.run({ command: 'sleep 30' }, controller.signal)) frames.push(frame)
    })
    await new Promise<void>((resolve, reject) => {
      const timer = setInterval(() => {
        if (frames.some(frame => frame.type === 'started')) { clearInterval(timer); resolve() }
      }, 5)
      setTimeout(() => { clearInterval(timer); reject(new Error('command did not start')) }, 3000).unref()
    })
    expect(service.runningCount('owner')).toBe(1)
    pairings.abortEphemeralExec('owner')
    await run
    const exit = frames.at(-1) as Extract<PeerExecStreamItem, { type: 'exit' }>
    expect(exit.type).toBe('exit')
    expect(exit.cancelled).toBe(true)
    expect(service.runningCount('owner')).toBe(0)
  })

  it('keeps denyPaths unreachable through peer_fs_* including list, glob, and grep', async () => {
    const root = tempRoot()
    const deny = join(root, 'protected')
    mkdirSync(deny, { recursive: true })
    writeFileSync(join(deny, 'secret.txt'), 'needle secret')
    writeFileSync(join(root, 'visible.txt'), 'needle visible')
    const { service } = mount(root, { denyPaths: [deny] })
    await expect(auth(() => service.fsRead({ path: join(deny, 'secret.txt') }))).rejects.toMatchObject({ code: 'peer/forbidden' })
    await expect(auth(() => service.fsWrite({ path: join(deny, 'new.txt'), content: 'x' }))).rejects.toMatchObject({ code: 'peer/forbidden' })
    await expect(auth(() => service.fsStat({ path: join(deny, 'secret.txt') }))).rejects.toMatchObject({ code: 'peer/forbidden' })
    const listed = await auth(() => service.fsList({ path: root }))
    expect(listed.entries.map(entry => entry.name)).not.toContain('protected')
    const globbed = await auth(() => service.fsGlob({ cwd: root, pattern: '**/*.txt' }))
    expect(globbed.matches.some(match => match.includes('protected'))).toBe(false)
    const grepped = await auth(() => service.fsGrep({ cwd: root, pattern: 'needle' }))
    expect(grepped.matches.some(match => match.path.includes('protected'))).toBe(false)
    expect(grepped.matches.some(match => match.path.includes('visible.txt'))).toBe(true)
  })

  it('defaults the audit log inside DSH_HOME', () => {
    const root = tempRoot()
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = join(root, 'encrypted-home')
    try {
      const pairings = new PeerPairingsStore(join(root, 'pairings.yaml'), join(root, 'peer-state.json'), {})
      const ctx = new Context()
      contexts.push(ctx)
      const service = new PeerExecService(ctx, { pairings, home: root })
      expect(service.auditPath.startsWith(join(root, 'encrypted-home'))).toBe(true)
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
  })

  it('uses the page approval seam in ask mode and applies a mode change to a waiting request', async () => {
    const root = tempRoot()
    const requests: Array<{
      request: PeerExecApprovalRequest
      resolve: (decision: PeerExecApprovalDecision) => void
      signal: AbortSignal
    }> = []
    const page: PeerExecApprovalPage = {
      request: (request, signal) => new Promise<PeerExecApprovalDecision>((resolve) => {
        requests.push({ request, resolve, signal })
      }),
    }
    const { pairings, service } = mount(root, { mode: 'ask', page })
    const allowed = auth(() => service.exec({ command: 'printf ask-ok' }))
    await new Promise<void>((resolve) => {
      const timer = setInterval(() => { if (requests.length === 1) { clearInterval(timer); resolve() } }, 5)
    })
    expect(requests[0]?.request.command).toBe('printf ask-ok')
    requests[0]?.resolve('allowed-once')
    expect((await allowed).stdout).toBe('ask-ok')
    // A waiting request is refused when the mode turns off.
    const waiting = auth(() => service.exec({ command: 'printf turned-off' }))
    await new Promise<void>((resolve) => {
      const timer = setInterval(() => { if (requests.length === 2) { clearInterval(timer); resolve() } }, 5)
    })
    pairings.updateEphemeralPairing('owner', { exec: { mode: 'off', workspaceRoots: [root] } })
    pairings.abortEphemeralExec('owner')
    await expect(waiting).rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'exec-off' } })
    // Off refuses every native call.
    await expect(auth(() => service.fsRead({ path: join(root, 'x') }))).rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'exec-off' } })
    expect(() => auth(() => service.sysinfo())).toThrow(expect.objectContaining({ code: 'peer/forbidden' }) as Error)
  })
})


describe('review: ephemeral pairing', () => {
  it('1: a command started before a mode change still ends when access ends', async () => {
    const root = tempRoot()
    const { pairings, service, dispose } = mount(root)
    const frames: PeerExecStreamItem[] = []
    const stop = new AbortController()
    const run = auth(async () => { for await (const f of service.run({ command: 'sleep 20' }, stop.signal)) frames.push(f) })
    await expect.poll(() => frames.some(f => f.type === 'started'), { timeout: 3000 }).toBe(true)
    pairings.updateEphemeralPairing('owner', { exec: { mode: 'ask', workspaceRoots: [root] } })
    pairings.resetEphemeralExec('owner')
    dispose()
    const ended = await Promise.race([run.then(() => 'ended'), new Promise((r) => { setTimeout(() => { r('still running') }, 4000) })])
    stop.abort()
    await run
    expect(ended).toBe('ended')
  }, 15000)

  it('2: a command is never started once access has ended', async () => {
    const root = tempRoot()
    const { service, dispose } = mount(root)
    const frames: PeerExecStreamItem[] = []
    const run = auth(async () => { for await (const f of service.run({ command: 'printf hi' }, new AbortController().signal)) frames.push(f) })
    dispose()
    await run.catch(() => undefined)
    expect(frames.some(f => f.type === 'started')).toBe(false)
  })

  it('3: the data folder stays protected when its configured path goes through a link', async () => {
    const root = tempRoot()
    mkdirSync(join(root, 'real', 'protected'), { recursive: true })
    writeFileSync(join(root, 'real', 'protected', 'secret.txt'), 'secret')
    symlinkSync(join(root, 'real'), join(root, 'link'))
    const { service } = mount(root, { denyPaths: [join(root, 'link', 'protected')] })
    await expect(auth(() => service.fsRead({ path: join(root, 'real', 'protected', 'secret.txt') }))).rejects.toMatchObject({ code: 'peer/forbidden' })
  })
})


describe('review: protected data folder and write gap', () => {
  it('protects the whole data folder (key.json beside home) across read, write, stat, list, glob, and grep', async () => {
    const root = tempRoot()
    const data = join(root, 'data')
    mkdirSync(join(data, 'home'), { recursive: true })
    writeFileSync(join(data, 'key.json'), '{"key":"secret"}')
    writeFileSync(join(data, 'home', 'chat.json'), 'needle chat')
    writeFileSync(join(root, 'visible.txt'), 'needle visible')
    const { service } = mount(root, { denyPaths: [data] })
    await expect(auth(() => service.fsRead({ path: join(data, 'key.json') }))).rejects.toMatchObject({ code: 'peer/forbidden' })
    await expect(auth(() => service.fsWrite({ path: join(data, 'key.json'), content: 'x' }))).rejects.toMatchObject({ code: 'peer/forbidden' })
    await expect(auth(() => service.fsStat({ path: join(data, 'key.json') }))).rejects.toMatchObject({ code: 'peer/forbidden' })
    const listed = await auth(() => service.fsList({ path: root }))
    expect(listed.entries.map(entry => entry.name)).not.toContain('data')
    const globbed = await auth(() => service.fsGlob({ cwd: root, pattern: '**/*.json' }))
    expect(globbed.matches.some(match => match.includes('data'))).toBe(false)
    const grepped = await auth(() => service.fsGrep({ cwd: root, pattern: 'needle' }))
    expect(grepped.matches.some(match => match.path.includes('data'))).toBe(false)
    expect(grepped.matches.some(match => match.path.includes('visible.txt'))).toBe(true)
  })

  it('compares protected paths case-insensitively', async () => {
    const root = tempRoot()
    const data = join(root, 'data')
    mkdirSync(join(data, 'home'), { recursive: true })
    writeFileSync(join(data, 'home', 'secret.txt'), 'secret')
    symlinkSync(data, join(root, 'DATA'))
    const { service } = mount(root, { denyPaths: [data] })
    await expect(auth(() => service.fsRead({ path: join(root, 'DATA', 'HOME', 'secret.txt') }))).rejects.toMatchObject({ code: 'peer/forbidden' })
    const listed = await auth(() => service.fsList({ path: root }))
    expect(listed.entries.map(entry => entry.name)).not.toContain('DATA')
  })

  it('does not write a file once access was removed during the call', async () => {
    const root = tempRoot()
    const { service, dispose } = mount(root)
    const path = join(root, 'late.txt')
    const write = auth(() => service.fsWrite({ path, content: 'x' }))
    dispose()
    await expect(write).rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'exec-off' } })
    expect(existsSync(path)).toBe(false)
  })

  it('refuses fsWrite when access ended before the write', async () => {
    const root = tempRoot()
    const { pairings, service } = mount(root)
    pairings.abortEphemeralExec('owner')
    await expect(auth(() => service.fsWrite({ path: join(root, 'written.txt'), content: 'x' })))
      .rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'exec-off' } })
    expect(existsSync(join(root, 'written.txt'))).toBe(false)
  })
})
