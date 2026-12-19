/**
 * Hub `tool.call` for on-demand groups (doc 120 C1): peer tools stay hidden
 * from the Jarvis model surface while the `peer` group is detached, yet the
 * hub can list and call them directly — the seat's catalog still bounds what
 * is callable, and the presentation restriction stays installed — the direct
 * call runs inside the registry's per-call admission token only.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { ToolCallGateway, DEFAULT_TOOL_CALL_SETTINGS, type AgentLike, type ToolCallSettings } from '../src/tool-call.ts'
import type { ToolResultReply } from '../src/protocol/types.ts'

const DIR_REGISTRY = Symbol.for('dsh.enpoi.toolGroupsDirect')
const roots: string[] = []
const gateways: ToolCallGateway[] = []

afterEach(async () => {
  for (const gateway of gateways.splice(0)) await gateway.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface DirectHandler {
  callable(agent: unknown): readonly string[] | undefined
}

function harness() {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-direct-'))
  roots.push(root)
  const auditFile = join(root, 'jarvis', 'audit', 'tool-calls.jsonl')
  const agent = { id: 'sess-jarvis', session: { id: 'sess-jarvis', append: () => {} } } as unknown as AgentLike
  const seatSchemas = [
    { name: 'read', description: 'Read a file', parameters: { type: 'object' } },
  ]
  const globalSchemas = [
    ...seatSchemas,
    { name: 'peer_status', description: 'Peer status', parameters: { type: 'object' }, annotations: { readOnlyHint: true } },
    { name: 'peer_create', description: 'Peer create', parameters: { type: 'object' } },
    { name: 'cordis_inspect', description: 'Creator', parameters: { type: 'object' } },
    { name: 'debug_only', description: 'Not seat allowed', parameters: { type: 'object' } },
  ]
  let lifted = false
  let liftedDuringExecute = false
  let directActive = false
  let executed = 0
  const ctx: Record<PropertyKey, unknown> = {
    get: (name: string) => {
      if (name === 'tools') {
        return {
          schemas: (scope?: unknown) => scope === undefined ? globalSchemas : seatSchemas,
          withToolAdmission: <T,>(names: readonly string[], fn: () => T): T => {
            if (!names.includes('peer_status') && !names.includes('peer_create')) return fn()
            directActive = true
            lifted = true
            const settle = (): void => { lifted = false; directActive = false }
            try {
              const result = fn()
              if (result !== null && typeof result === 'object' && typeof (result as { then?: unknown }).then === 'function') {
                return (result as Promise<unknown>).finally(settle) as T
              }
              settle()
              return result
            } catch (error) {
              settle()
              throw error
            }
          },
          execute: async (input: { calls: readonly { name: string }[] }) => {
            executed += 1
            liftedDuringExecute = lifted
            if (input.calls[0]?.name.startsWith('peer_') === true && !lifted) {
              return { results: [{ callId: 'c', result: { isError: true, error: { message: 'UNKNOWN_TOOL', info: { code: 'UNKNOWN_TOOL' } } } }] }
            }
            return { results: [{ callId: 'c', result: { isError: false, content: [{ type: 'text', text: 'ok' }] } }] }
          },
        }
      }
      if (name === 'agents') return { get: () => agent, withInitiator: <T,>(_agent: AgentLike, op: () => T) => op() }
      if (name === 'sessionController') {
        return {
          create: async () => ({ sessionId: 'sess-runner-1' }),
          delete: async () => {},
          cancel: () => {},
        }
      }
      if (name === 'sessions') return { get: () => undefined }
      return undefined
    },
  }
  const rootCtx: Record<symbol, unknown> = {}
  const rootObject = {}
  rootCtx[Context.root as symbol] = rootObject
  // The gateway reads Context.root off its ctx; expose the same root identity.
  ;(ctx as unknown as Record<symbol, unknown>)[Context.root as symbol] = rootObject
  const registry = (globalThis as Record<symbol, unknown>)[DIR_REGISTRY] as
    | WeakMap<object, Map<string, DirectHandler>>
    | undefined
  const slots = registry?.get(rootObject) ?? new Map<string, DirectHandler>()
  if (registry === undefined) (globalThis as Record<symbol, unknown>)[DIR_REGISTRY] = new WeakMap([[rootObject, slots]])
  else if (!registry.has(rootObject)) {
    ;(globalThis as Record<symbol, unknown>)[DIR_REGISTRY] = new WeakMap([[rootObject, slots]])
  }
  const handler: DirectHandler = {
    callable: (candidate) => candidate === agent ? ['peer_status', 'peer_create'] : undefined,
  }
  slots.set('jarvis', handler)
  const settings: ToolCallSettings = {
    ...DEFAULT_TOOL_CALL_SETTINGS,
    defaultTimeoutMs: 2_000,
    maxTimeoutMs: 5_000,
    runnerIdleMs: 0,
    auditMaxBytes: 10 * 1024 * 1024,
  }
  const gateway = new ToolCallGateway({
    ctx: ctx as never,
    state: { job: () => undefined },
    sessionForJob: () => undefined,
    emitEvent: () => {},
    emitActivity: () => {},
    presetId: 'jarvis',
    workdir: root,
    auditFile,
    settings: () => settings,
  })
  gateways.push(gateway)
  return {
    gateway,
    agent,
    stats: () => ({ liftedDuringExecute, directActive, executed }),
  }
}

describe('direct tool.call for on-demand seat tools', () => {
  it('lists seat-allowed on-demand tools that the model surface hides, and keeps excluded tools out', async () => {
    const h = harness()
    const listed = await h.gateway.list({ requestId: 'req_listpeer0001' })
    const names = listed.tools.map(tool => tool.name)
    expect(names).toContain('read')
    expect(names).toContain('peer_status')
    expect(names).toContain('peer_create')
    expect(names).not.toContain('debug_only')
    expect(names).not.toContain('cordis_inspect')
  })

  it('executes a hidden on-demand peer tool through tool.call while the group is detached', async () => {
    const h = harness()
    const reply: ToolResultReply = await h.gateway.call({
      type: 'tool.call',
      requestId: 'req_callpeer0001',
      tool: 'peer_status',
      arguments: { alias: 'self' },
      automationId: 'automation:probe',
    })
    expect(reply.ok).toBe(true)
    expect(h.stats().executed).toBe(1)
    expect(h.stats().liftedDuringExecute).toBe(true)
    expect(h.stats().directActive).toBe(false)
  })

  it('refuses a tool the seat catalog does not allow even when it exists globally', async () => {
    const h = harness()
    const reply = await h.gateway.call({
      type: 'tool.call',
      requestId: 'req_calldeni0001',
      tool: 'debug_only',
      arguments: {},
      automationId: 'automation:probe',
    })
    expect(reply.ok).toBe(false)
    expect(reply.error?.code).toBe('tool/not-allowed')
    expect(h.stats().executed).toBe(0)
  })
})
