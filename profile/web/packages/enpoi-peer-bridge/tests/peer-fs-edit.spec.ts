/**
 * `peer_fs_edit` against the real `PeerExecService`: unique-match semantics,
 * replaceAll, mode/line-ending/BOM preservation, path protection, Allow/Ask/Off
 * policy, requestId idempotency, and the read/stat/write conflict check.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { withPeerAuth } from '../../../../../packages/api/peer/src/host.ts'
import { PeerPairingsStore } from '../../../../../packages/api/peer/src/pairings.ts'
import { PeerExecService } from '../../../../../packages/api/peer/src/remote-exec/service.ts'
import { registerRemoteExecTools } from '../src/remote-exec-tools.ts'
import { rpcResponse } from './helpers.ts'

const roots: string[] = []
const contexts: Context[] = []

afterEach(() => {
  for (const ctx of contexts.splice(0)) void ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface RegisteredTool {
  name: string
  execute(args: unknown, exec?: unknown): Promise<Record<string, unknown>>
}

async function makeHost(options: {
  readonly mode?: 'allow' | 'ask' | 'off'
  readonly forwardAsk?: boolean
  readonly wrapFetch?: (path: string, request: unknown, call: () => Promise<unknown>) => Promise<unknown>
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'w170-fs-edit-'))
  roots.push(root)
  const secret = join(root, 'secret')
  mkdirSync(secret)
  const pairingsPath = join(root, 'pairings.yaml')
  writeFileSync(pairingsPath, [
    'version: 1',
    'device: host-b',
    'pairings:',
    '  - alias: caller',
    '    peer: host-a',
    '    endpoint: https://127.0.0.1:9',
    '    outboundToken: tok',
    '    exposure: debug',
    '    insecure: true',
    '    create:',
    '      freshOnly: true',
    '    exec:',
    `      mode: ${options.mode ?? 'allow'}`,
    `      forwardAsk: ${options.forwardAsk === true ? 'true' : 'false'}`,
    `      workspaceRoots: [${JSON.stringify(root)}]`,
    '',
  ].join('\n'))
  const pairings = new PeerPairingsStore(pairingsPath, join(root, 'peer-state.json'), { pairsDir: join(root, 'pairs') })
  const ctx = new Context()
  contexts.push(ctx)
  const exec = new PeerExecService(ctx, { pairings, home: root, auditPath: join(root, 'audit.jsonl') })
  const tools = new Map<string, RegisteredTool>()
  const toolCtx = {
    tools: { register: (definition: RegisteredTool) => { tools.set(definition.name, definition); return () => {} } },
    logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
    get: () => undefined,
  } as unknown as Context
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const path = new URL(url).pathname
    const method = path.split('/').pop() ?? ''
    const body = JSON.parse(String(init?.body ?? '{}')) as { payload?: { args?: { request?: unknown } } }
    const request = body.payload?.args?.request
    const call = async (): Promise<unknown> => await withPeerAuth(undefined, async () => {
      switch (method) {
        case 'fsRead': return await exec.fsRead(request as never)
        case 'fsWrite': return await exec.fsWrite(request as never)
        case 'fsStat': return await exec.fsStat(request as never)
        case 'fsList': return await exec.fsList(request as never)
        case 'fsGrep': return await exec.fsGrep(request as never)
        case 'sysinfo': return exec.sysinfo()
        case 'exec': return await exec.exec(request as never)
        case 'handshake': return exec.handshake((request ?? {}) as never)
        case 'pending': return exec.pending((request ?? {}) as never)
        case 'result': return exec.result(request as never)
        case 'answer': return exec.answer(request as never)
        default: throw new Error(`unexpected method ${method}`)
      }
    })
    try {
      const value = options.wrapFetch === undefined ? await call() : await options.wrapFetch(path, request, call)
      return rpcResponse(value)
    } catch (error) {
      const record = error as { code?: unknown; message?: unknown; details?: unknown }
      return rpcResponse({
        code: typeof record.code === 'string' ? record.code : 'gateway/internal',
        message: error instanceof Error ? error.message : String(error),
        ...(typeof record.details === 'object' && record.details !== null ? { details: record.details } : {}),
      }, false)
    }
  }) as typeof fetch
  registerRemoteExecTools(toolCtx, { pairingsPath }, { fetch: fetchImpl })
  return { root, secret, exec, tools, pairingsPath }
}

describe('peer_fs_edit', () => {
  it('replaces a unique match, preserves mode and CRLF line endings, and reports the count', async () => {
    const h = await makeHost()
    const file = join(h.root, 'crlf.txt')
    writeFileSync(file, 'a\r\nb\r\nb\r\n')
    chmodSync(file, 0o600)
    const result = await h.tools.get('peer_fs_edit')!.execute({ device: 'caller', path: file, oldString: 'a', newString: 'A' }, {})
    expect(result).toMatchObject({ ok: true, replaced: 1, replaceAll: false })
    expect(readFileSync(file, 'utf8')).toBe('A\r\nb\r\nb\r\n')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    const all = await h.tools.get('peer_fs_edit')!.execute({ device: 'caller', path: file, oldString: 'b', newString: 'B', replaceAll: true }, {})
    expect(all).toMatchObject({ ok: true, replaced: 2, replaceAll: true })
    expect(readFileSync(file, 'utf8')).toBe('A\r\nB\r\nB\r\n')
  })

  it('requires a unique match unless replaceAll is true and gives clear errors', async () => {
    const h = await makeHost()
    const file = join(h.root, 'dup.txt')
    writeFileSync(file, 'x x\n')
    const ambiguous = await h.tools.get('peer_fs_edit')!.execute({ device: 'caller', path: file, oldString: 'x', newString: 'y' }, {})
    expect(ambiguous).toMatchObject({ ok: false, error: { code: 'gateway/bad-request' } })
    expect(String((ambiguous.error as { message?: string }).message)).toContain('occurs 2 times')
    expect(readFileSync(file, 'utf8')).toBe('x x\n')
    const missing = await h.tools.get('peer_fs_edit')!.execute({ device: 'caller', path: file, oldString: 'nope', newString: 'y' }, {})
    expect(missing).toMatchObject({ ok: false, error: { code: 'gateway/bad-request' } })
    expect(String((missing.error as { message?: string }).message)).toContain('not found')
    const same = await h.tools.get('peer_fs_edit')!.execute({ device: 'caller', path: file, oldString: 'x', newString: 'x' }, {})
    expect(same).toMatchObject({ ok: false, error: { code: 'gateway/bad-request' } })
    const empty = await h.tools.get('peer_fs_edit')!.execute({ device: 'caller', path: file, oldString: '', newString: 'y' }, {})
    expect(empty).toMatchObject({ ok: false, error: { code: 'gateway/bad-request' } })
  })

  it('preserves a UTF-8 BOM and non-ASCII text', async () => {
    const h = await makeHost()
    const file = join(h.root, 'bom.txt')
    writeFileSync(file, '\uFEFFhéllo\n')
    const result = await h.tools.get('peer_fs_edit')!.execute({ device: 'caller', path: file, oldString: 'héllo', newString: 'héllo!' }, {})
    expect(result).toMatchObject({ ok: true })
    expect(readFileSync(file, 'utf8')).toBe('\uFEFFhéllo!\n')
  })

  it('refuses binary or invalid UTF-8 files', async () => {
    const h = await makeHost()
    const invalid = join(h.root, 'invalid.bin')
    writeFileSync(invalid, Buffer.from([0xff, 0xfe, 0x00, 0x41]))
    const result = await h.tools.get('peer_fs_edit')!.execute({ device: 'caller', path: invalid, oldString: 'A', newString: 'B' }, {})
    expect(result).toMatchObject({ ok: false, error: { code: 'gateway/bad-request' } })
    expect(String((result.error as { message?: string }).message)).toMatch(/UTF-8|binary/)
  })

  it('respects workspace roots, deny paths, and off mode', async () => {
    const h = await makeHost()
    const outside = join(tmpdir(), `w170-outside-${String(Date.now())}.txt`)
    writeFileSync(outside, 'x')
    try {
      const denied = await h.tools.get('peer_fs_edit')!.execute({ device: 'caller', path: outside, oldString: 'x', newString: 'y' }, {})
      expect(denied).toMatchObject({ ok: false })
    } finally {
      rmSync(outside, { force: true })
    }
    const off = await makeHost({ mode: 'off' })
    const file = join(off.root, 'off.txt')
    writeFileSync(file, 'x')
    const offResult = await off.tools.get('peer_fs_edit')!.execute({ device: 'caller', path: file, oldString: 'x', newString: 'y' }, {})
    expect(offResult).toMatchObject({ ok: false, error: { code: 'peer/forbidden' } })
    expect(readFileSync(file, 'utf8')).toBe('x')
  })

  it('returns waiting_approval under ask mode and resumes after the ask is answered', async () => {
    const h = await makeHost({ mode: 'ask', forwardAsk: true })
    const file = join(h.root, 'ask.txt')
    writeFileSync(file, 'before\n')
    const waiting = await h.tools.get('peer_fs_edit')!.execute({ device: 'caller', path: file, oldString: 'before', newString: 'after' }, {})
    expect(waiting).toMatchObject({ ok: true, status: 'waiting_approval', kind: 'write' })
    const askId = String(waiting.askId)
    expect(askId).not.toBe('')
    expect(readFileSync(file, 'utf8')).toBe('before\n')
    await withPeerAuth(undefined, async () => h.exec.answer({ askId, outcome: 'allowed-once' }))
    for (let i = 0; i < 100 && readFileSync(file, 'utf8') !== 'after\n'; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    // The new content is visible just before the host records the result, so a
    // resume in between still reports the operation as running.
    let resumed = await h.tools.get('peer_fs_edit')!.execute({ device: 'caller', resume: askId }, {})
    for (let i = 0; i < 100 && resumed.status === 'running'; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
      resumed = await h.tools.get('peer_fs_edit')!.execute({ device: 'caller', resume: askId }, {})
    }
    expect(resumed).toMatchObject({ ok: true, path: file })
    expect(readFileSync(file, 'utf8')).toBe('after\n')
  })

  it('replays a completed edit for the same requestId without editing twice', async () => {
    const h = await makeHost()
    const file = join(h.root, 'idem.txt')
    writeFileSync(file, 'one\n')
    const first = await h.tools.get('peer_fs_edit')!.execute({ device: 'caller', path: file, oldString: 'one', newString: 'two', requestId: 'edit-1' }, {})
    expect(first).toMatchObject({ ok: true, requestId: 'edit-1' })
    const second = await h.tools.get('peer_fs_edit')!.execute({ device: 'caller', path: file, oldString: 'one', newString: 'two', requestId: 'edit-1' }, {})
    expect(second).toMatchObject({ ok: true, requestId: 'edit-1', replayed: true })
    expect(readFileSync(file, 'utf8')).toBe('two\n')
  })

  it('refuses when the file changes between the read and the write', async () => {
    const h = await makeHost({
      wrapFetch: async (path, _request, call) => {
        const value = await call()
        if (path.endsWith('/fsRead')) {
          // Simulate another writer changing the file after the read.
          writeFileSync(join(h.root, 'race.txt'), 'changed elsewhere\n')
        }
        return value
      },
    })
    const file = join(h.root, 'race.txt')
    writeFileSync(file, 'original\n')
    const result = await h.tools.get('peer_fs_edit')!.execute({ device: 'caller', path: file, oldString: 'original', newString: 'edited' }, {})
    expect(result).toMatchObject({ ok: false, error: { code: 'peer/conflict' } })
    expect(readFileSync(file, 'utf8')).toBe('changed elsewhere\n')
  })
  it('detects a change between the read and the first stat on a host without the precondition capability', async () => {
    const h = await makeHost({
      wrapFetch: async (path, _request, call) => {
        const value = await call()
        if (path.endsWith('/handshake') && typeof value === 'object' && value !== null) {
          const handshake = value as { capabilities?: string[] }
          return { ...handshake, capabilities: (handshake.capabilities ?? []).filter(cap => cap !== 'fs.write.precondition') }
        }
        if (path.endsWith('/fsRead')) {
          // Simulate another writer changing the file right after the read.
          writeFileSync(join(h.root, 'race-read.txt'), 'changed after read\n')
        }
        return value
      },
    })
    const file = join(h.root, 'race-read.txt')
    writeFileSync(file, 'original\n')
    const result = await h.tools.get('peer_fs_edit')!.execute({ device: 'caller', path: file, oldString: 'original', newString: 'edited' }, {})
    expect(result).toMatchObject({ ok: false, error: { code: 'peer/conflict' } })
    expect(readFileSync(file, 'utf8')).toBe('changed after read\n')
  })

  it('refuses Ask mode on a host without the precondition capability and says to update it', async () => {
    const h = await makeHost({
      mode: 'ask',
      forwardAsk: true,
      wrapFetch: async (path, _request, call) => {
        const value = await call()
        if (path.endsWith('/handshake') && typeof value === 'object' && value !== null) {
          const handshake = value as { capabilities?: string[] }
          return { ...handshake, capabilities: (handshake.capabilities ?? []).filter(cap => cap !== 'fs.write.precondition') }
        }
        return value
      },
    })
    const file = join(h.root, 'ask-old.txt')
    writeFileSync(file, 'before\n')
    const result = await h.tools.get('peer_fs_edit')!.execute({ device: 'caller', path: file, oldString: 'before', newString: 'after' }, {})
    expect(result).toMatchObject({ ok: false, error: { code: 'peer/device-too-old' } })
    expect(String((result.error as { message?: string }).message)).toMatch(/update this device/i)
    expect(readFileSync(file, 'utf8')).toBe('before\n')
  })

  it('refuses a reused requestId with different edit arguments and does not claim a replacement count on replay', async () => {
    const h = await makeHost()
    const file = join(h.root, 'idem-mismatch.txt')
    writeFileSync(file, 'one\n')
    const first = await h.tools.get('peer_fs_edit')!.execute({ device: 'caller', path: file, oldString: 'one', newString: 'two', requestId: 'edit-mismatch' }, {})
    expect(first).toMatchObject({ ok: true, requestId: 'edit-mismatch', replaced: 1 })
    const mismatch = await h.tools.get('peer_fs_edit')!.execute({ device: 'caller', path: file, oldString: 'two', newString: 'three', requestId: 'edit-mismatch' }, {})
    expect(mismatch).toMatchObject({ ok: false })
    expect(String((mismatch.error as { message?: string }).message)).toMatch(/requestId/i)
    expect(readFileSync(file, 'utf8')).toBe('two\n')
    const replay = await h.tools.get('peer_fs_edit')!.execute({ device: 'caller', path: file, oldString: 'one', newString: 'two', requestId: 'edit-mismatch' }, {})
    expect(replay).toMatchObject({ ok: true, requestId: 'edit-mismatch', replayed: true })
    expect(replay.replaced).toBeUndefined()
  })

  it('detects a change while waiting for approval on a host with the precondition capability', async () => {
    const h = await makeHost({
      mode: 'ask',
      forwardAsk: true,
      wrapFetch: async (path, _request, call) => {
        const value = await call()
        if (path.endsWith('/handshake') && typeof value === 'object' && value !== null) {
          const handshake = value as { capabilities?: string[] }
          return { ...handshake, capabilities: (handshake.capabilities ?? []).filter(cap => cap !== 'fs.write.precondition') }
        }
        return value
      },
    })
    // Use the real host with the capability: mount a second host in ask mode with a seam that changes the file.
    const root = mkdtempSync(join(tmpdir(), 'w170-fs-edit-ask-race-'))
    roots.push(root)
    const pairingsPath = join(root, 'pairings.yaml')
    writeFileSync(pairingsPath, [
      'version: 1', 'device: host-b', 'pairings:', '  - alias: caller', '    peer: host-a',
      '    endpoint: https://127.0.0.1:9', '    outboundToken: tok', '    exposure: debug', '    insecure: true',
      '    create:', '      freshOnly: true', '    exec:', '      mode: ask', '      forwardAsk: true',
      `      workspaceRoots: [${JSON.stringify(root)}]`, '',
    ].join('\n'))
    const pairings = new PeerPairingsStore(pairingsPath, join(root, 'peer-state.json'), { pairsDir: join(root, 'pairs') })
    const ctx = new Context()
    contexts.push(ctx)
    const file = join(root, 'ask-race.txt')
    writeFileSync(file, 'before\n')
    const exec = new PeerExecService(ctx, { pairings, home: root, auditPath: join(root, 'audit.jsonl') })
    const tools = new Map<string, RegisteredTool>()
    const toolCtx = {
      tools: { register: (definition: RegisteredTool) => { tools.set(definition.name, definition); return () => {} } },
      logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
      get: () => undefined,
    } as unknown as Context
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const path = new URL(url).pathname
      const method = path.split('/').pop() ?? ''
      const body = JSON.parse(String(init?.body ?? '{}')) as { payload?: { args?: { request?: unknown } } }
      const request = body.payload?.args?.request
      try {
        const value = await withPeerAuth(undefined, async () => {
          switch (method) {
            case 'fsRead': return await exec.fsRead(request as never)
            case 'fsWrite': return await exec.fsWrite(request as never)
            case 'fsStat': return await exec.fsStat(request as never)
            case 'handshake': return exec.handshake((request ?? {}) as never)
            case 'pending': return exec.pending((request ?? {}) as never)
            case 'result': return exec.result(request as never)
            case 'answer': return exec.answer(request as never)
            default: throw new Error(`unexpected method ${method}`)
          }
        })
        return rpcResponse(value)
      } catch (error) {
        const record = error as { code?: unknown; message?: unknown; details?: unknown }
        return rpcResponse({
          code: typeof record.code === 'string' ? record.code : 'gateway/internal',
          message: error instanceof Error ? error.message : String(error),
          ...(typeof record.details === 'object' && record.details !== null ? { details: record.details } : {}),
        }, false)
      }
    }) as typeof fetch
    registerRemoteExecTools(toolCtx, { pairingsPath }, { fetch: fetchImpl })
    const waiting = await tools.get('peer_fs_edit')!.execute({ device: 'caller', path: file, oldString: 'before', newString: 'after' }, {})
    expect(waiting).toMatchObject({ ok: true, status: 'waiting_approval' })
    const askId = String(waiting.askId)
    // Another writer changes the file while the approval is pending.
    writeFileSync(file, 'changed while waiting\n')
    await withPeerAuth(undefined, async () => exec.answer({ askId, outcome: 'allowed-once' }))
    for (let i = 0; i < 100; i += 1) {
      const result = await tools.get('peer_fs_edit')!.execute({ device: 'caller', resume: askId }, {})
      if (result.ok === false) {
        expect(result).toMatchObject({ ok: false, error: { code: 'peer/conflict' } })
        expect(readFileSync(file, 'utf8')).toBe('changed while waiting\n')
        return
      }
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error('expected a conflict after the file changed while waiting')
  })

})
