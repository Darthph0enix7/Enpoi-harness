/**
 * Caller-side `peer.exec.*` tools: request shaping, namespace carrier, compact
 * rendering, and structured failures.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { registerRemoteExecTools } from '../src/remote-exec-tools.ts'
import { rpcResponse } from './helpers.ts'
import { withLosslessOutput } from './lossless-output.ts'

interface RegisteredTool {
  name: string
  execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>>
  description: string
}

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function setup(
  handler: (path: string, body: { method?: string }) => Promise<Response>,
  options: {
    readonly approval?: { request: (request: { agent: unknown; toolName: string; reason: string; signal: AbortSignal }) => Promise<string> }
    readonly peerApprovalsService?: { registerLocalAsk?: (request: unknown, signal: AbortSignal) => Promise<string> }
    readonly bridgeSignal?: AbortSignal
  } = {},
): {
  tools: Map<string, RegisteredTool>
  calls: Array<{ url: string; body: { method?: string } }>
} {
  const root = mkdtempSync(join(tmpdir(), 'w34e-bridge-'))
  roots.push(root)
  const pairingsPath = join(root, 'pairings.yaml')
  writeFileSync(pairingsPath, [
    'version: 1',
    'device: caller-host',
    'pairings:',
    '  - alias: hostb',
    '    peer: hostb',
    '    exposure: answer-only',
    '    endpoint: https://127.0.0.1:9',
    '    outboundToken: tok',
    '',
  ].join('\n'))
  const tools = new Map<string, RegisteredTool>()
  const calls: Array<{ url: string; body: { method?: string } }> = []
  const ctx = {
    tools: {
      register: (definition: RegisteredTool) => { tools.set(definition.name, withLosslessOutput(definition)); return () => {} },
    },
    logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
    get: (key: string) => key === 'approval' ? options.approval : key === 'peerApprovalsService' ? options.peerApprovalsService : undefined,
  } as unknown as Context
  registerRemoteExecTools(ctx, { pairingsPath }, {
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string }
      calls.push({ url, body })
      return handler(new URL(url).pathname, body)
    }) as typeof fetch,
    ...(options.bridgeSignal === undefined ? {} : { bridgeSignal: options.bridgeSignal }),
  })
  return { tools, calls }
}

const noExec = (): void => {
  throw new Error('unused')
}

describe('peer.exec tool registration', () => {
  it('registers the native execution tools', () => {
    const { tools } = setup(async () => rpcResponse({}))
    for (const name of ['peer_exec', 'peer_fs_read', 'peer_fs_write', 'peer_fs_list', 'peer_fs_stat', 'peer_fs_grep', 'peer_sysinfo']) {
      expect(tools.has(name), name).toBe(true)
    }
  })

  it('calls the peer.exec namespace over the carrier and renders compact output', async () => {
    const { tools, calls } = setup(async (path) => {
      if (path.endsWith('/exec')) {
        return rpcResponse({ stdout: 'hello\n', stderr: '', code: 0, durationMs: 12, truncated: false, timedOut: false, cancelled: false })
      }
      if (path.endsWith('/fsRead')) {
        return rpcResponse({ content: 'file body', size: 9, offset: 0, bytesRead: 9, truncated: false, encoding: 'utf8' })
      }
      if (path.endsWith('/sysinfo')) {
        return rpcResponse({ platform: 'linux', os: 'Linux', arch: 'x64', hostname: 'h', shell: '/bin/bash', harnessVersion: '1.2.3', pathTools: { git: '/usr/bin/git' }, packageManagers: { pnpm: '/usr/bin/pnpm' } })
      }
      return rpcResponse({})
    })

    const exec = await tools.get('peer_exec')!.execute({ device: 'hostb', command: 'printf hello', timeoutMs: 5000 }, {})
    expect(exec).toMatchObject({ ok: true, device: 'hostb', exitCode: 0, stdout: 'hello\n', truncated: false })
    expect(calls.at(-1)?.url).toContain('/api/peer.exec/exec')
    expect(calls.at(-1)?.body.method).toBe('peer.exec/exec')

    const read = await tools.get('peer_fs_read')!.execute({ device: 'hostb', path: '/x/y', limit: 9 }, {})
    expect(read).toMatchObject({ ok: true, content: 'file body', bytesRead: 9 })

    const info = await tools.get('peer_sysinfo')!.execute({ device: 'hostb' }, {})
    expect(info).toMatchObject({ ok: true, platform: 'linux', harnessVersion: '1.2.3' })
    void noExec
  })

  it('returns a structured failure for a denied call', async () => {
    const { tools } = setup(async () => rpcResponse({ code: 'peer/forbidden', message: 'exec is off', details: { reason: 'exec-off' } }, false))
    const result = await tools.get('peer_exec')!.execute({ device: 'hostb', command: 'ls' }, {})
    expect(result).toMatchObject({ ok: false, error: { code: 'peer/forbidden', message: 'exec is off' } })
  })

  it('rejects a write with neither content nor base64 without a call', async () => {
    const { tools, calls } = setup(async () => rpcResponse({}))
    const result = await tools.get('peer_fs_write')!.execute({ device: 'hostb', path: '/x' }, {})
    expect(result).toMatchObject({ ok: false, error: { code: 'gateway/bad-request' } })
    expect(calls).toHaveLength(0)
  })

  it('writes an empty file when content is an empty string', async () => {
    const sent: Record<string, unknown>[] = []
    const { tools } = setup(async (path, body) => {
      if (path.endsWith('/handshake')) return rpcResponse({ mode: 'allow', forwardAsk: false })
      if (path.endsWith('/fsWrite')) {
        sent.push((body as { payload?: { args?: { request?: Record<string, unknown> } } }).payload?.args?.request ?? {})
        return rpcResponse({ path: '/tmp/x', bytesWritten: 0, mode: 420, created: true, atomic: true })
      }
      return rpcResponse({})
    })
    const result = await tools.get('peer_fs_write')!.execute({ device: 'hostb', path: '/tmp/x', content: '' }, {})
    expect(result).toMatchObject({ ok: true, bytesWritten: 0 })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ content: '' })
  })

  it('rejects an empty device alias', async () => {
    const { tools } = setup(async () => rpcResponse({}))
    const result = await tools.get('peer_exec')!.execute({ device: '', command: 'ls' }, {})
    expect(result).toMatchObject({ ok: false, error: { code: 'peer/target-unreachable' } })
  })

  it('returns waiting_approval with askId while the remote call stays pending, and resumes by askId', async () => {
    let releaseExec: ((response: Response) => void) | undefined
    const { tools } = setup(async (path) => {
      if (path.endsWith('/exec')) {
        return await new Promise<Response>((resolve) => { releaseExec = resolve })
      }
      if (path.endsWith('/pending')) {
        return rpcResponse({ asks: [{ askId: 'ask-1', kind: 'exec', command: 'printf hi', createdAt: 1 }] })
      }
      if (path.endsWith('/result')) {
        return rpcResponse({
          status: 'done', kind: 'exec',
          value: { stdout: 'hi', stderr: '', code: 0, durationMs: 5, truncated: false, timedOut: false, cancelled: false },
        })
      }
      return rpcResponse({})
    })
    const waiting = await tools.get('peer_exec')!.execute({ device: 'hostb', command: 'printf hi' }, {})
    expect(waiting).toMatchObject({ ok: true, status: 'waiting_approval', askId: 'ask-1', device: 'hostb' })
    expect(Array.isArray(waiting.nextSteps)).toBe(true)
    const resumed = await tools.get('peer_exec')!.execute({ device: 'hostb', resume: 'ask-1' }, {})
    expect(resumed).toMatchObject({ ok: true, device: 'hostb', exitCode: 0, stdout: 'hi' })
    releaseExec?.(rpcResponse({ stdout: 'hi', stderr: '', code: 0, durationMs: 5, truncated: false, timedOut: false, cancelled: false }))
  })

  it('raises a local approval card for a waiting exec ask and relays its answer', async () => {
    const cards: Array<{ reason: string; toolName: string }> = []
    let releaseExec: ((response: Response) => void) | undefined
    const { tools, calls } = setup(async (path) => {
      if (path.endsWith('/exec')) {
        return await new Promise<Response>((resolve) => { releaseExec = resolve })
      }
      if (path.endsWith('/pending')) {
        return rpcResponse({ asks: [{ askId: 'ask-card', kind: 'exec', command: 'printf card', createdAt: 1 }] })
      }
      if (path.endsWith('/answer')) return rpcResponse({ accepted: true, askId: 'ask-card' })
      return rpcResponse({})
    }, {
      approval: {
        request: async (request) => {
          cards.push({ reason: request.reason, toolName: request.toolName })
          return 'allowed-once'
        },
      },
    })
    const waiting = await tools.get('peer_exec')!.execute(
      { device: 'hostb', command: 'printf card' },
      { agent: { id: 'agent-1' } },
    )
    expect(waiting).toMatchObject({ ok: true, status: 'waiting_approval', askId: 'ask-card' })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(cards).toHaveLength(1)
    expect(cards[0]?.reason).toContain('printf card')
    expect(calls.some(call => call.url.includes('/answer'))).toBe(true)
    releaseExec?.(rpcResponse({ stdout: 'card', stderr: '', code: 0, durationMs: 1, truncated: false, timedOut: false, cancelled: false }))
  })

  it('matches parallel asks by requestId instead of command text', async () => {
    const releases: Array<(response: Response) => void> = []
    const { tools } = setup(async (path) => {
      if (path.endsWith('/exec')) return await new Promise<Response>((resolve) => { releases.push(resolve) })
      if (path.endsWith('/pending')) {
        return rpcResponse({
          asks: [
            { askId: 'ask-a', kind: 'exec', command: 'printf same', requestId: 'req-a', createdAt: 1 },
            { askId: 'ask-b', kind: 'exec', command: 'printf same', requestId: 'req-b', createdAt: 2 },
          ],
        })
      }
      return rpcResponse({})
    })
    const [a, b] = await Promise.all([
      tools.get('peer_exec')!.execute({ device: 'hostb', command: 'printf same', requestId: 'req-a' }, {}),
      tools.get('peer_exec')!.execute({ device: 'hostb', command: 'printf same', requestId: 'req-b' }, {}),
    ])
    expect(a).toMatchObject({ status: 'waiting_approval', askId: 'ask-a', requestId: 'req-a' })
    expect(b).toMatchObject({ status: 'waiting_approval', askId: 'ask-b', requestId: 'req-b' })
    for (const release of releases) {
      release(rpcResponse({ stdout: 'same', stderr: '', code: 0, durationMs: 1, truncated: false, timedOut: false, cancelled: false }))
    }
  })

  it('tells the agent approved-but-running and lets it resume again', async () => {
    let resultCalls = 0
    const { tools } = setup(async (path, body) => {
      if (path.endsWith('/result')) {
        const request = (body as { payload?: { args?: { request?: Record<string, unknown> } } }).payload?.args?.request ?? {}
        if (request.askId !== undefined) return rpcResponse({ code: 'peer/not-found', message: 'no ask' }, false)
        resultCalls += 1
        return resultCalls === 1
          ? rpcResponse({ status: 'running' })
          : rpcResponse({ status: 'done', kind: 'exec', value: { stdout: 'done', stderr: '', code: 0, durationMs: 1, truncated: false, timedOut: false, cancelled: false } })
      }
      return rpcResponse({})
    })
    const running = await tools.get('peer_exec')!.execute({ device: 'hostb', resume: 'req-1' }, {})
    expect(running).toMatchObject({ ok: true, status: 'running', requestId: 'req-1' })
    expect(String(running.note)).toContain('still running')
    const done = await tools.get('peer_exec')!.execute({ device: 'hostb', resume: 'req-1' }, {})
    expect(done).toMatchObject({ ok: true, exitCode: 0, stdout: 'done' })
  })

  it('returns a clear expired-result message', async () => {
    const { tools } = setup(async (path) => {
      if (path.endsWith('/result')) {
        return rpcResponse({ code: 'peer/not-found', message: 'expired', details: { reason: 'result-expired' } }, false)
      }
      return rpcResponse({})
    })
    const result = await tools.get('peer_exec')!.execute({ device: 'hostb', resume: 'req-old' }, {})
    expect(result).toMatchObject({ ok: false, error: { code: 'peer/not-found' } })
    expect(String((result as { error?: { message?: string } }).error?.message)).toContain('expired')
  })

  it('retries a failed card-settlement poll instead of leaving a dead card', async () => {
    let pendingCalls = 0
    let cardSignal: AbortSignal | undefined
    let releaseExec: ((response: Response) => void) | undefined
    const { tools } = setup(async (path) => {
      if (path.endsWith('/exec')) return await new Promise<Response>((resolve) => { releaseExec = resolve })
      if (path.endsWith('/pending')) {
        pendingCalls += 1
        if (pendingCalls === 1) {
          return rpcResponse({ asks: [{ askId: 'ask-retry', kind: 'exec', command: 'printf retry', requestId: 'req-retry', createdAt: 1 }] })
        }
        if (pendingCalls === 2) throw new Error('temporary network loss')
        return rpcResponse({ asks: [] })
      }
      return rpcResponse({})
    }, {
      approval: {
        request: async (request) => {
          cardSignal = request.signal
          return await new Promise<string>(() => {})
        },
      },
    })
    const waiting = await tools.get('peer_exec')!.execute({ device: 'hostb', command: 'printf retry', requestId: 'req-retry' }, { agent: { id: 'a' } })
    expect(waiting).toMatchObject({ status: 'waiting_approval' })
    await new Promise(resolve => setTimeout(resolve, 2500))
    expect(cardSignal?.aborted).toBe(true)
    releaseExec?.(rpcResponse({ stdout: 'retry', stderr: '', code: 0, durationMs: 1, truncated: false, timedOut: false, cancelled: false }))
  })

  it('does not poll pending when the host says no ask will come', async () => {
    const { tools, calls } = setup(async (path) => {
      if (path.endsWith('/handshake')) return rpcResponse({ mode: 'allow', forwardAsk: false })
      if (path.endsWith('/exec')) return rpcResponse({ stdout: 'ok', stderr: '', code: 0, durationMs: 1, truncated: false, timedOut: false, cancelled: false })
      return rpcResponse({})
    })
    const result = await tools.get('peer_exec')!.execute({ device: 'hostb', command: 'printf ok' }, {})
    expect(result).toMatchObject({ ok: true, stdout: 'ok' })
    expect(calls.some(call => call.url.includes('/pending'))).toBe(false)
  })

  it('returns promptly on user stop and says the remote command may still be running', async () => {
    let releaseExec: ((response: Response) => void) | undefined
    const { tools } = setup(async (path) => {
      if (path.endsWith('/handshake')) return rpcResponse({ mode: 'allow', forwardAsk: false })
      if (path.endsWith('/exec')) return await new Promise<Response>((resolve) => { releaseExec = resolve })
      return rpcResponse({})
    })
    const controller = new AbortController()
    const pending = tools.get('peer_exec')!.execute(
      { device: 'hostb', command: 'sleep 30', requestId: 'req-stop' },
      { signal: controller.signal },
    )
    await new Promise(resolve => setTimeout(resolve, 30))
    controller.abort()
    const result = await pending
    expect(result).toMatchObject({ ok: false, status: 'cancelled', requestId: 'req-stop' })
    expect(String(result.note)).toContain('may still be running')
    releaseExec?.(rpcResponse({ stdout: '', stderr: '', code: 0, durationMs: 1, truncated: false, timedOut: false, cancelled: false }))
  })

  it('shows the caller card through peerApprovals when available and not through approval.request', async () => {
    const localAsks: Array<Record<string, unknown>> = []
    let approvalCalls = 0
    let releaseExec: ((response: Response) => void) | undefined
    const { tools } = setup(async (path) => {
      if (path.endsWith('/exec')) return await new Promise<Response>((resolve) => { releaseExec = resolve })
      if (path.endsWith('/pending')) {
        return rpcResponse({ asks: [{ askId: 'ask-local', kind: 'exec', command: 'printf local', requestId: 'req-local', createdAt: 1 }] })
      }
      return rpcResponse({})
    }, {
      approval: { request: async () => { approvalCalls += 1; return 'allowed-once' } },
      peerApprovalsService: {
        registerLocalAsk: async (request) => { localAsks.push(request as Record<string, unknown>); return 'allowed-once' },
      },
    })
    const waiting = await tools.get('peer_exec')!.execute(
      { device: 'hostb', command: 'printf local', requestId: 'req-local' },
      { agent: { id: 'a' } },
    )
    expect(waiting).toMatchObject({ status: 'waiting_approval', askId: 'ask-local' })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(localAsks).toHaveLength(1)
    expect(localAsks[0]).toMatchObject({ caller: { name: 'hostb' }, askId: 'ask-local' })
    expect(approvalCalls).toBe(0)
    releaseExec?.(rpcResponse({ stdout: 'local', stderr: '', code: 0, durationMs: 1, truncated: false, timedOut: false, cancelled: false }))
  })

  it('sanitizes control characters in the fallback local card reason', async () => {
    let reason = ''
    let releaseExec: ((response: Response) => void) | undefined
    const { tools } = setup(async (path) => {
      if (path.endsWith('/exec')) return await new Promise<Response>((resolve) => { releaseExec = resolve })
      if (path.endsWith('/pending')) {
        return rpcResponse({ asks: [{ askId: 'ask-san', kind: 'exec', command: 'printf \u0007x', requestId: 'req-san', createdAt: 1 }] })
      }
      return rpcResponse({})
    }, {
      approval: { request: async (request) => { reason = request.reason; return 'allowed-once' } },
    })
    await tools.get('peer_exec')!.execute(
      { device: 'hostb', command: 'printf \u0007x', requestId: 'req-san' },
      { agent: { id: 'a' } },
    )
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(reason).toContain('\\x07')
    releaseExec?.(rpcResponse({ stdout: '', stderr: '', code: 0, durationMs: 1, truncated: false, timedOut: false, cancelled: false }))
  })

  it('aborts a local card when the bridge unloads', async () => {
    const bridge = new AbortController()
    let cardSignal: AbortSignal | undefined
    let releaseExec: ((response: Response) => void) | undefined
    const { tools } = setup(async (path) => {
      if (path.endsWith('/exec')) return await new Promise<Response>((resolve) => { releaseExec = resolve })
      if (path.endsWith('/pending')) {
        return rpcResponse({ asks: [{ askId: 'ask-unload', kind: 'exec', command: 'printf unload', requestId: 'req-unload', createdAt: 1 }] })
      }
      return rpcResponse({})
    }, {
      approval: {
        request: async (request) => {
          cardSignal = request.signal
          return await new Promise<string>(() => {})
        },
      },
      bridgeSignal: bridge.signal,
    })
    await tools.get('peer_exec')!.execute(
      { device: 'hostb', command: 'printf unload', requestId: 'req-unload' },
      { agent: { id: 'a' } },
    )
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(cardSignal?.aborted).toBe(false)
    bridge.abort()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(cardSignal?.aborted).toBe(true)
    releaseExec?.(rpcResponse({ stdout: '', stderr: '', code: 0, durationMs: 1, truncated: false, timedOut: false, cancelled: false }))
  })

  it('recovers a lost exec result by requestId and never re-sends the command', async () => {
    let execCalls = 0
    const { tools } = setup(async (path, body) => {
      if (path.endsWith('/handshake')) return rpcResponse({ mode: 'allow', forwardAsk: false })
      if (path.endsWith('/exec')) { execCalls += 1; throw new Error('econnrefused') }
      if (path.endsWith('/result')) {
        const request = (body as { payload?: { args?: { request?: Record<string, unknown> } } }).payload?.args?.request ?? {}
        if (request.askId !== undefined) return rpcResponse({ code: 'peer/not-found', message: 'no ask' }, false)
        return rpcResponse({ status: 'done', kind: 'exec', value: { stdout: 'recovered', stderr: '', code: 0, durationMs: 1, truncated: false, timedOut: false, cancelled: false } })
      }
      return rpcResponse({})
    })
    const result = await tools.get('peer_exec')!.execute({ device: 'hostb', command: 'printf recovered', requestId: 'req-recover' }, {})
    expect(result).toMatchObject({ ok: true, device: 'hostb', requestId: 'req-recover', stdout: 'recovered' })
    expect(execCalls).toBe(1)
  })

  it('recovers a lost fsWrite result by requestId', async () => {
    let writeCalls = 0
    const { tools } = setup(async (path, body) => {
      if (path.endsWith('/handshake')) return rpcResponse({ mode: 'allow', forwardAsk: false })
      if (path.endsWith('/fsWrite')) { writeCalls += 1; throw new Error('econnrefused') }
      if (path.endsWith('/result')) {
        const request = (body as { payload?: { args?: { request?: Record<string, unknown> } } }).payload?.args?.request ?? {}
        if (request.askId !== undefined) return rpcResponse({ code: 'peer/not-found', message: 'no ask' }, false)
        return rpcResponse({ status: 'done', kind: 'write', value: { path: '/tmp/x', bytesWritten: 3, mode: 420, created: true } })
      }
      return rpcResponse({})
    })
    const result = await tools.get('peer_fs_write')!.execute({ device: 'hostb', path: '/tmp/x', content: 'abc', requestId: 'req-write-recover' }, {})
    expect(result).toMatchObject({ ok: true, device: 'hostb', requestId: 'req-write-recover', bytesWritten: 3 })
    expect(writeCalls).toBe(1)
  })

  it('returns a truthful unknown result with requestId when the device stays unreachable', async () => {
    const { tools } = setup(async (path) => {
      if (path.endsWith('/handshake')) return rpcResponse({ mode: 'allow', forwardAsk: false })
      if (path.endsWith('/exec')) throw new Error('econnrefused')
      if (path.endsWith('/result')) throw new Error('econnrefused')
      return rpcResponse({})
    })
    const result = await tools.get('peer_exec')!.execute({ device: 'hostb', command: 'printf lost', requestId: 'req-lost' }, {})
    expect(result).toMatchObject({ ok: false, status: 'unknown', requestId: 'req-lost' })
    expect(String(result.note)).toContain('resume')
  })

  it('gives a clear message when an old host lacks result-by-requestId', async () => {
    const { tools } = setup(async (path) => {
      if (path.endsWith('/handshake')) return rpcResponse({ mode: 'allow', forwardAsk: false })
      if (path.endsWith('/exec')) throw new Error('econnrefused')
      if (path.endsWith('/result')) return rpcResponse({ code: 'gateway/lookup-not-found', message: 'no result' }, false)
      return rpcResponse({})
    })
    const result = await tools.get('peer_exec')!.execute({ device: 'hostb', command: 'printf old', requestId: 'req-old-host' }, {})
    expect(result).toMatchObject({ ok: false, status: 'unknown', requestId: 'req-old-host', error: { code: 'peer/unsupported' } })
    expect(String((result as { error?: { message?: string } }).error?.message)).toContain('does not support result-by-requestId')
  })

  it('catches an allow-to-ask switch with a late pending check', async () => {
    let releaseExec: ((response: Response) => void) | undefined
    const { tools } = setup(async (path) => {
      if (path.endsWith('/handshake')) return rpcResponse({ mode: 'allow', forwardAsk: false })
      if (path.endsWith('/exec')) return await new Promise<Response>((resolve) => { releaseExec = resolve })
      if (path.endsWith('/pending')) {
        return rpcResponse({ asks: [{ askId: 'ask-late', kind: 'exec', command: 'printf late', requestId: 'req-late', createdAt: 1 }] })
      }
      return rpcResponse({})
    })
    const result = await tools.get('peer_exec')!.execute({ device: 'hostb', command: 'printf late', requestId: 'req-late' }, {})
    expect(result).toMatchObject({ ok: true, status: 'waiting_approval', askId: 'ask-late', requestId: 'req-late' })
    releaseExec?.(rpcResponse({ stdout: 'late', stderr: '', code: 0, durationMs: 1, truncated: false, timedOut: false, cancelled: false }))
  })

  it('removes the bridge abort listener when the local card settles', async () => {
    const bridge = new AbortController()
    let added = 0
    let removed = 0
    const originalAdd = bridge.signal.addEventListener.bind(bridge.signal)
    const originalRemove = bridge.signal.removeEventListener.bind(bridge.signal)
    bridge.signal.addEventListener = ((...args: Parameters<typeof originalAdd>) => {
      added += 1
      return originalAdd(...args)
    }) as typeof bridge.signal.addEventListener
    bridge.signal.removeEventListener = ((...args: Parameters<typeof originalRemove>) => {
      removed += 1
      return originalRemove(...args)
    }) as typeof bridge.signal.removeEventListener
    let releaseExec: ((response: Response) => void) | undefined
    const { tools } = setup(async (path) => {
      if (path.endsWith('/exec')) return await new Promise<Response>((resolve) => { releaseExec = resolve })
      if (path.endsWith('/pending')) {
        return rpcResponse({ asks: [{ askId: 'ask-listen', kind: 'exec', command: 'printf listen', requestId: 'req-listen', createdAt: 1 }] })
      }
      return rpcResponse({})
    }, {
      approval: { request: async () => 'allowed-once' },
      bridgeSignal: bridge.signal,
    })
    await tools.get('peer_exec')!.execute({ device: 'hostb', command: 'printf listen', requestId: 'req-listen' }, { agent: { id: 'a' } })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(added).toBeGreaterThan(0)
    expect(removed).toBe(added)
    releaseExec?.(rpcResponse({ stdout: '', stderr: '', code: 0, durationMs: 1, truncated: false, timedOut: false, cancelled: false }))
  })

  it('returns a clear message for an older host that cannot poll exec approvals', async () => {
    const { tools } = setup(async (path) => {
      if (path.endsWith('/exec')) {
        return rpcResponse({ code: 'peer/forbidden', message: 'this pair forwards exec approval asks', details: { reason: 'approval-required' } }, false)
      }
      return rpcResponse({ code: 'gateway/lookup-not-found', message: 'no pending' }, false)
    })
    const result = await tools.get('peer_exec')!.execute({ device: 'hostb', command: 'ls' }, {})
    expect(result).toMatchObject({ ok: false, error: { code: 'peer/forbidden' } })
    expect(String((result as { error?: { message?: string } }).error?.message)).toContain('does not support remote approval polling')
  })
})
