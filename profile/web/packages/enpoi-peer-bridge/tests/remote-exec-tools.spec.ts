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
  options: { readonly approval?: { request: (request: { agent: unknown; toolName: string; reason: string; signal: AbortSignal }) => Promise<string> } } = {},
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
    get: (key: string) => key === 'approval' ? options.approval : undefined,
  } as unknown as Context
  registerRemoteExecTools(ctx, { pairingsPath }, {
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string }
      calls.push({ url, body })
      return handler(new URL(url).pathname, body)
    }) as typeof fetch,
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
