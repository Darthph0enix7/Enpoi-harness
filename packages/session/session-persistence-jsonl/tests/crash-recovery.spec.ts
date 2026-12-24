import { afterEach, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, {
  KNOWN_SESSION_EVENT_TYPES,
  SessionLogOffset,
  interruptedTurnClosers,
  type SessionEvent,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import { assertReleasedV5Relationships } from '@deepseek-ai/dsh-session-format-v4-to-v5'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))
const childScript = fileURLToPath(new URL('./fixtures/crash-child.ts', import.meta.url))
const roots: string[] = []
const contexts: Context[] = []

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-w145-crash-'))
  roots.push(root)
  return root
}

async function mount(root: string): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  return ctx
}

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

function user(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

interface ChildOutcome {
  readonly confirmedSeq: number
  readonly stderr: string
}

async function runChild(root: string, id: SessionId, scenario: string, delayMs: number): Promise<ChildOutcome> {
  const child: ChildProcess = spawn(
    process.execPath,
    ['--import', 'tsx', childScript, root, id, scenario],
    { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
  )
  let stderr = ''
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
  let confirmedSeq = 0
  child.on('message', (message: unknown) => {
    if (typeof message !== 'object' || message === null) return
    const record = message as { type?: unknown; seq?: unknown }
    if (record.type === 'confirmed' && typeof record.seq === 'number') {
      confirmedSeq = Math.max(confirmedSeq, record.seq)
    }
  })
  try {
    await new Promise<void>((resolve, reject) => {
      const onMessage = (message: unknown): void => {
        if (typeof message !== 'object' || message === null) return
        const record = message as { type?: unknown; message?: unknown }
        if (record.type === 'ready') {
          cleanup()
          resolve()
        } else if (record.type === 'error') {
          cleanup()
          reject(new Error(`child error: ${String(record.message)}`))
        }
      }
      const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
        cleanup()
        reject(new Error(`child exited before ready (code ${String(code)}, signal ${String(signal)}): ${stderr}`))
      }
      const cleanup = (): void => {
        child.off('message', onMessage)
        child.off('exit', onExit)
      }
      child.on('message', onMessage)
      child.on('exit', onExit)
    })
    if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs))
    const exited = new Promise<void>((resolve) => { child.once('exit', () => resolve()) })
    child.kill('SIGKILL')
    await exited
    return { confirmedSeq, stderr }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
}

async function reopenAndContinue(root: string, id: SessionId, confirmedSeq: number): Promise<readonly SessionEvent[]> {
  const ctx = await mount(root)
  const handle = await ctx.sessionPersistence.open(id, 'write')
  const loaded = await handle.read()
  expect(loaded.events.length).toBeGreaterThanOrEqual(confirmedSeq)
  const closers = interruptedTurnClosers(loaded.events)
  if (closers.length > 0) await handle.append(closers)
  const seed = [...loaded.events, ...closers]
  const session = ctx.sessions.create(id, {
    seed,
    meta: structuredClone(handle.header),
    inheritedEventCount: handle.inheritedEventCount,
  })
  // Persist the constructor's resume marker before the next live append, as
  // the agent loop's resume path does.
  const suffix = session.snapshotEvents(SessionLogOffset(seed.length))
  if (suffix.length > 0) await handle.append(suffix)
  const maxTurn = seed.reduce((max, event) =>
    event.type === 'turn/start' ? Math.max(max, event.data.turn) : max, 0)
  const nextTurn = maxTurn + 1
  session.append('turn/start', { turn: nextTurn })
  session.append('step/start', { turn: nextTurn, step: 1 })
  session.append('user/message', user('after crash'), { surfaceOp: 'append' })
  session.append('step/end', { turn: nextTurn, step: 1 })
  session.append('turn/end', { turn: nextTurn, reason: { kind: 'completed' } })
  await ctx.sessions.flush(session)
  await handle.close()
  await ctx.fiber.dispose()

  const verify = await mount(root)
  const reader = await verify.sessionPersistence.open(id, 'read')
  const finalEvents = (await reader.read()).events
  assertReleasedV5Relationships({
    header: reader.header as never,
    events: finalEvents as never,
    inheritedEventCount: reader.inheritedEventCount,
  }, KNOWN_SESSION_EVENT_TYPES)
  await reader.close()
  await verify.fiber.dispose()
  return finalEvents
}

const scenarios = [
  { scenario: 'mid-turn', delayMs: 0 },
  { scenario: 'tool-call', delayMs: 0 },
  { scenario: 'append', delayMs: 0 },
  { scenario: 'append', delayMs: 15 },
  { scenario: 'after-turn-compaction', delayMs: 0 },
  { scenario: 'after-turn-compaction', delayMs: 15 },
  { scenario: 'mid-turn-compaction', delayMs: 0 },
  { scenario: 'between-turn-compaction', delayMs: 0 },
] as const

describe('SIGKILL crash recovery through the real JSONL backend', () => {
  it.each(scenarios)('reopens and accepts a new turn after SIGKILL during $scenario (delay $delayMs ms)', async ({ scenario, delayMs }) => {
    const root = await freshRoot()
    const id = brandString<SessionId>(`crash-${scenario}-${String(delayMs)}`)
    const outcome = await runChild(root, id, scenario, delayMs)
    const finalEvents = await reopenAndContinue(root, id, outcome.confirmedSeq)
    expect(finalEvents.length).toBeGreaterThanOrEqual(outcome.confirmedSeq)
    expect(finalEvents.at(-1)?.type).toBe('turn/end')
  }, 20_000)
})
