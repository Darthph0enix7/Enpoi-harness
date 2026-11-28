/**
 * session.requestSnapshot: summary by default, secret-bearing bodies only on
 * request, not-found naming one Session, and the size-capped capture case.
 */

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import {
  createSystemMessage,
  createUserMessage,
  writeSessionWireCapture,
  type GenerateOptions,
} from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { createSessionTestRemote, type TestSessionRemote } from './test-remote.ts'

const SESSION_ID = 'session-snapshot-1' as SessionId
const WIRE_PREFIX = 'DSH_WIRE_'
const OWNED_KEYS = [
  'HOME',
  'USERPROFILE',
  'DSH_HOME',
  'DSH_MEMORY_DB',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'TMPDIR',
  'TEMP',
  'TMP',
] as const

const temps: string[] = []
let savedEnv = new Map<string, string | undefined>()
let testHome = ''

function clearWireEnvironment(): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith(WIRE_PREFIX)) Reflect.deleteProperty(process.env, key)
  }
}

async function harness(): Promise<{ root: string; remote: TestSessionRemote; ctx: Context }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-request-snapshot-'))
  temps.push(root)
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  const remote = await createSessionTestRemote(ctx, {
    defaultModelSelection: () => ({ provider: 'mock', model: 'mock' }),
    cwd: '/tmp',
    wireLogRoot: root,
  })
  return { root, remote, ctx }
}

function options(sessionId: SessionId, text = 'hello'): GenerateOptions {
  return {
    provider: 'mock',
    model: 'mock',
    sessionId,
    messages: [
      createSystemMessage('SYSTEM RULES'),
      createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
      }),
    ],
    tools: [{ name: 'read', description: 'read a file', parameters: {} }],
  }
}

beforeEach(async () => {
  testHome = await mkdtemp(join(tmpdir(), 'dsh-request-snapshot-home-'))
  savedEnv = new Map()
  for (const key of Object.keys(process.env)) {
    if (key.startsWith(WIRE_PREFIX)) savedEnv.set(key, process.env[key])
  }
  for (const key of OWNED_KEYS) savedEnv.set(key, process.env[key])
  clearWireEnvironment()
  process.env.HOME = testHome
  process.env.USERPROFILE = testHome
  process.env.DSH_HOME = testHome
  process.env.DSH_MEMORY_DB = join(testHome, 'memory.sqlite')
  process.env.XDG_CONFIG_HOME = join(testHome, 'xdg', 'config')
  process.env.XDG_CACHE_HOME = join(testHome, 'xdg', 'cache')
  process.env.XDG_DATA_HOME = join(testHome, 'xdg', 'data')
  process.env.XDG_STATE_HOME = join(testHome, 'xdg', 'state')
  await mkdir(join(testHome, 'tmp'), { recursive: true })
  process.env.TMPDIR = join(testHome, 'tmp')
  process.env.TEMP = join(testHome, 'tmp')
  process.env.TMP = join(testHome, 'tmp')
})

afterEach(async () => {
  // Every capture write in this spec is awaited; let any I/O settle before
  // ambient paths return, then clean the owned trees.
  await new Promise(resolve => setTimeout(resolve, 100))
  await Promise.all(temps.splice(0).map(root => rm(root, { recursive: true, force: true })))
  await rm(testHome, { recursive: true, force: true })
  clearWireEnvironment()
  for (const [key, value] of savedEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, key)
    else process.env[key] = value
  }
  savedEnv = new Map()
})

describe('session.requestSnapshot', () => {
  it('returns the summary by default and the bodies only with includeBodies', async () => {
    const { root, remote, ctx } = await harness()
    try {
      await writeSessionWireCapture(root, options(SESSION_ID))
      const signal = new AbortController().signal

      const summary = await remote.requestSnapshot({ sessionId: SESSION_ID }, signal)
      expect(summary).toMatchObject({
        ok: true,
        value: {
          sessionId: SESSION_ID,
          provider: 'mock',
          model: 'mock',
          system: {
            chars: 'SYSTEM RULES'.length,
            sha256: createHash('sha256').update('SYSTEM RULES', 'utf8').digest('hex'),
          },
          tools: ['read'],
          messages: [
            { role: 'system', chars: 'SYSTEM RULES'.length },
            { role: 'user', chars: 'hello'.length },
          ],
          bodiesIncluded: false,
        },
      })
      if (!summary.ok) throw new Error('unreachable')
      expect(summary.value.capturedAt).toBeGreaterThan(0)
      expect(summary.value).not.toHaveProperty('bodies')

      const full = await remote.requestSnapshot(
        { sessionId: SESSION_ID, includeBodies: true },
        signal,
      )
      expect(full).toMatchObject({
        ok: true,
        value: {
          bodiesIncluded: true,
          bodies: {
            system: 'SYSTEM RULES',
            tools: [{ name: 'read' }],
            messages: [{ role: 'system' }, { role: 'user' }],
          },
        },
      })
      if (!full.ok) throw new Error('unreachable')
      expect(full.value).toHaveProperty('bodies.messages.1.content.0.text', 'hello')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('names the Session when no capture exists', async () => {
    const { remote, ctx } = await harness()
    try {
      const missing = 'session-not-captured-1' as SessionId
      const result = await remote.requestSnapshot(
        { sessionId: missing },
        new AbortController().signal,
      )
      expect(result).toMatchObject({
        ok: false,
        error: { code: 'session/not-found' },
      })
      if (result.ok) throw new Error('unreachable')
      expect(result.error.message).toContain('session-not-captured-1')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('rejects a Session id that cannot address a capture file', async () => {
    const { remote, ctx } = await harness()
    try {
      const result = await remote.requestSnapshot(
        { sessionId: '../escape' as SessionId },
        new AbortController().signal,
      )
      expect(result).toMatchObject({
        ok: false,
        error: { code: 'gateway/bad-request' },
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reports a size-capped capture without bodies', async () => {
    const { root, remote, ctx } = await harness()
    try {
      process.env.DSH_WIRE_SESSION_MAX_BYTES = '1024'
      await writeSessionWireCapture(root, options(SESSION_ID, 'x'.repeat(4000)))

      const result = await remote.requestSnapshot(
        { sessionId: SESSION_ID, includeBodies: true },
        new AbortController().signal,
      )
      expect(result).toMatchObject({
        ok: true,
        value: {
          bodiesIncluded: false,
          bodiesOmitted: 'size-cap',
          tools: ['read'],
          system: { chars: 'SYSTEM RULES'.length },
        },
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
