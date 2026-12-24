/**
 * Fork: restart-resume handoff — open-turn folding, marker lifecycle, boot
 * continuation, loop guard, drain at a step boundary, and the agent tool.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_MAX_AUTO_RESUMES,
  installRestartResume,
  parseResumeMarker,
  readResumeMarker,
  resumeMarkerPath,
  resumeRecordOf,
  restartNote,
  writeResumeMarker,
  type ResumeMarker,
  type ResumeSessionRecord,
} from '../src/restart-resume.ts'
import { registerHarnessRestartTool } from '../src/harness-restart-tool.ts'
import { readRestartMarker, SERVICE_SCOPE_SESSION } from '../src/restart-after-turn.ts'

const dirs: string[] = []
function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-resume-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface FakeEvent { readonly type: string; readonly data: unknown; readonly seq: number; readonly time: number }
function ev(type: string, data: unknown, seq: number): FakeEvent {
  return { type, data, seq, time: 1000 + seq }
}
function fakeSession(id: string, events: readonly FakeEvent[]): {
  id: string
  seq: number
  header: { origin?: 'subagent'; parentSession?: string }
  eventAt: (seq: number) => FakeEvent | undefined
  snapshotEvents: () => readonly FakeEvent[]
} {
  return {
    id,
    seq: events.length,
    header: {},
    eventAt: seq => events[seq],
    snapshotEvents: () => events,
  }
}
function record(overrides: Partial<ResumeSessionRecord> = {}): ResumeSessionRecord {
  return {
    sessionId: 'session-1',
    turn: 1,
    step: 1,
    inFlightTools: [],
    pendingApprovals: [],
    children: [],
    autoResumes: 0,
    ...overrides,
  }
}
function marker(overrides: Partial<ResumeMarker> = {}): ResumeMarker {
  return { version: 1, profile: 'web', writtenAt: 1000, sessions: [record()], ...overrides }
}

describe('resume record', () => {
  it('folds the open turn: step, in-flight calls, and undecided approvals', () => {
    const events = [
      ev('turn/start', { turn: 1 }, 0),
      ev('step/start', { turn: 1, step: 1 }, 1),
      ev('assistant/message', {
        turn: 1, step: 1, stream: [],
        message: { content: [{ type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{}' }] },
      }, 2),
      ev('tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'bash', arguments: '{}' }, 3),
      ev('approval/asked', { id: 'ask-1', toolName: 'bash', callId: 'call-1', reason: 'write' }, 4),
    ]
    const session = fakeSession('session-1', events)
    expect(resumeRecordOf(session as never)).toEqual({
      sessionId: 'session-1',
      turn: 1,
      step: 1,
      inFlightTools: [{ callId: 'call-1', name: 'bash', started: true }],
      pendingApprovals: [{ id: 'ask-1', toolName: 'bash', callId: 'call-1', reason: 'write' }],
      children: [],
      autoResumes: 0,
    })
  })

  it('returns undefined for a balanced log and drops answered calls/approvals', () => {
    expect(resumeRecordOf(fakeSession('s', [ev('turn/start', { turn: 1 }, 0), ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 1)]) as never)).toBeUndefined()
    const events = [
      ev('turn/start', { turn: 1 }, 0),
      ev('step/start', { turn: 1, step: 1 }, 1),
      ev('tool/call', { turn: 1, step: 1, callId: 'c', name: 'x', arguments: '{}' }, 2),
      ev('tool/result', { turn: 1, step: 1, message: { source: { callId: 'c' } } }, 3),
      ev('approval/asked', { id: 'a', toolName: 'x' }, 4),
      ev('approval/decided', { id: 'a', outcome: 'allowed-once' }, 5),
    ]
    const folded = resumeRecordOf(fakeSession('s', events) as never)
    expect(folded?.inFlightTools).toEqual([])
    expect(folded?.pendingApprovals).toEqual([])
  })
})

describe('marker lifecycle', () => {
  it('writes atomically, round-trips, and removes an empty snapshot', () => {
    const dir = home()
    expect(writeResumeMarker(marker(), dir)).toBe(resumeMarkerPath(dir))
    expect(readResumeMarker(dir)).toEqual(marker())
    expect(parseResumeMarker('{"version":99}')).toBeUndefined()
    expect(parseResumeMarker('{bad')).toBeUndefined()
    expect(writeResumeMarker(marker({ sessions: [] }), dir)).toBeUndefined()
    expect(existsSync(resumeMarkerPath(dir))).toBe(false)
  })

  it('builds a developer note naming the step, tool, approval, and child', () => {
    const text = restartNote(record({
      inFlightTools: [{ callId: 'call-1', name: 'bash', started: true }],
      pendingApprovals: [{ id: 'ask-1', toolName: 'bash', callId: 'call-1' }],
    }), [record({ sessionId: 'child-1', origin: 'subagent' })])
    expect(text).toContain('turn 1, step 1')
    expect(text).toContain('call-1 (bash) was in flight')
    expect(text).toContain('re-check external state before repeating any side effect')
    expect(text).toContain('Approval ask-1 for tool bash')
    expect(text).toContain('Subagent child child-1')
  })
})

/** Minimal Host face for the controller and tool tests. */
function fakeContext(
  agents: readonly unknown[],
  extra: Record<string, unknown> = {},
  bail: (name: string, payload: unknown) => unknown = () => undefined,
): {
  ctx: Context
  followups: Array<{ id: string; text: string }>
  inject: () => void
} {
  const followups: Array<{ id: string; text: string }> = []
  const listeners: Array<(session: unknown, event: unknown) => void> = []
  const injected: Array<() => void> = []
  const table = new Map<string, unknown>([
    ['agents', { list: () => agents, get: (id: string) => agents.find(agent => String((agent as { id: string }).id) === id) }],
    ['sessionController', { resolveAgent: async (id: string) => ({ agent: agents.find(agent => String((agent as { id: string }).id) === id) }) }],
    ...Object.entries(extra),
  ])
  const ctx = {
    get: (name: string) => table.get(name),
    bail,
    on: (_event: string, listener: (session: unknown, event: unknown) => void) => {
      listeners.push(listener)
      return () => { listeners.splice(listeners.indexOf(listener), 1) }
    },
    effect: (execute: () => () => void) => { execute() },
    inject: (_list: readonly string[], cb: (scope: Context) => unknown) => { injected.push(() => { void cb(ctx as unknown as Context) }) },
  } as unknown as Context
  return {
    ctx,
    followups,
    inject: () => { for (const run of injected.splice(0)) run() },
  }
}

function fakeAgent(id: string, session: unknown, status: 'idle' | 'running', followups: Array<{ id: string; text: string }>): unknown {
  return {
    id,
    status,
    session,
    followup: (message: { content: Array<{ type: string; text?: string }> }) => {
      followups.push({ id, text: message.content.map(block => block.text ?? '').join('') })
    },
    steer: (message: { content: Array<{ type: string; text?: string }> }) => {
      followups.push({ id, text: message.content.map(block => block.text ?? '').join('') })
    },
  }
}

describe('installRestartResume', () => {
  it('continues a recorded session once after boot with the developer note', async () => {
    const dir = home()
    writeResumeMarker(marker(), dir)
    expect(readResumeMarker(dir)?.sessions).toHaveLength(1)
    const session = fakeSession('session-1', [ev('turn/start', { turn: 1 }, 0)])
    const followups: Array<{ id: string; text: string }> = []
    const agent = fakeAgent('session-1', session, 'idle', followups)
    const fake = fakeContext([agent])
    const logs: string[] = []
    const controller = installRestartResume(fake.ctx, {
      profile: 'web', home: dir, log: m => logs.push(m), settings: { autoResume: true, maxAutoResumes: DEFAULT_MAX_AUTO_RESUMES, drainTimeoutMs: 1 },
    })
    fake.inject()
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    expect(existsSync(resumeMarkerPath(dir))).toBe(false)
    expect(followups).toHaveLength(1)
    expect(followups[0]?.text).toContain('[harness restart note — developer]')
    controller.stop()
  })

  it('leaves a session alone when its owner refuses the continuation, and continues the others', async () => {
    const dir = home()
    writeResumeMarker(marker({ sessions: [record(), record({ sessionId: 'session-2' }), record({ sessionId: 'session-3' })] }), dir)
    const followups: Array<{ id: string; text: string }> = []
    const agents = ['session-1', 'session-2', 'session-3'].map(id => fakeAgent(id, fakeSession(id, []), 'idle', followups))
    const asked: unknown[] = []
    const fake = fakeContext(agents, {}, (name, payload) => {
      asked.push([name, payload])
      const { sessionId } = payload as { sessionId: string }
      if (sessionId === 'session-1') return 'job ended'
      if (sessionId === 'session-2') throw new Error('listener broke')
      return undefined
    })
    const logs: string[] = []
    const controller = installRestartResume(fake.ctx, {
      profile: 'web', home: dir, log: m => logs.push(m), settings: { autoResume: true, maxAutoResumes: 2, drainTimeoutMs: 1 },
    })
    fake.inject()
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    expect(asked[0]).toEqual(['agent/restart-continue', { sessionId: 'session-1', turn: 1, step: 1 }])
    expect(followups.map(row => row.id)).toEqual(['session-2', 'session-3'])
    expect(logs.join('\n')).toContain('session session-1 was not continued: job ended')
    controller.stop()
  })

  it('stops at the continuation guard and honors autoResume=false', async () => {
    const dir = home()
    writeResumeMarker(marker({ sessions: [record({ autoResumes: DEFAULT_MAX_AUTO_RESUMES })] }), dir)
    const followups: Array<{ id: string; text: string }> = []
    const agent = fakeAgent('session-1', fakeSession('session-1', []), 'idle', followups)
    const fake = fakeContext([agent])
    installRestartResume(fake.ctx, { profile: 'web', home: dir, log: () => {}, settings: { autoResume: true, maxAutoResumes: DEFAULT_MAX_AUTO_RESUMES, drainTimeoutMs: 1 } }).stop()
    fake.inject()
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    expect(followups).toHaveLength(0)

    const dir2 = home()
    writeResumeMarker(marker(), dir2)
    const second = fakeContext([fakeAgent('session-1', fakeSession('session-1', []), 'idle', followups)])
    installRestartResume(second.ctx, { profile: 'web', home: dir2, log: () => {}, settings: { autoResume: false, maxAutoResumes: 2, drainTimeoutMs: 1 } }).stop()
    second.inject()
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    expect(followups).toHaveLength(0)
  })

  it('drains to the next step boundary or the bound', async () => {
    const dir = home()
    const open = fakeSession('session-1', [ev('turn/start', { turn: 1 }, 0), ev('step/start', { turn: 1, step: 1 }, 1)])
    const agent = fakeAgent('session-1', open, 'running', []) as { session: unknown; status: string }
    const fake = fakeContext([agent])
    const controller = installRestartResume(fake.ctx, {
      profile: 'web', home: dir, log: () => {}, settings: { autoResume: true, maxAutoResumes: 2, drainTimeoutMs: 1 },
    })
    expect(await controller.drain(20)).toBe(false)
    agent.session = fakeSession('session-1', [ev('turn/start', { turn: 1 }, 0), ev('step/start', { turn: 1, step: 1 }, 1), ev('step/end', { turn: 1, step: 1 }, 2)])
    expect(await controller.drain(20)).toBe(true)
    agent.status = 'idle'
    expect(await controller.drain(20)).toBe(true)
  })
})

describe('harness_restart tool', () => {
  function exec(agent: unknown): unknown {
    return { agent, callId: 'call-1', signal: new AbortController().signal, deferContext: () => {}, concludeTurn: () => {} }
  }

  it('schedules the whole-service after-turn marker without approval for sysadmin', async () => {
    const dir = home()
    const tools: { def: { execute: (args: unknown, exec: unknown) => Promise<unknown> } | undefined } = { def: undefined }
    const fake = fakeContext([], {
      agentPresets: { presetForSession: () => 'sysadmin' },
      tools: { register: (def: NonNullable<typeof tools.def>) => { tools.def = def; return () => {} } },
    })
    const dispose = registerHarnessRestartTool(fake.ctx, { home: dir, fire: () => ({ via: 'systemd-run', command: 'x', args: [] }) })
    const agent = fakeAgent('session-1', fakeSession('session-1', []), 'idle', [])
    const value = JSON.parse(String(await tools.def!.execute({}, exec(agent)))) as { scheduled: boolean; mode: string }
    expect(value).toMatchObject({ scheduled: true, mode: 'after-turn' })
    expect(readRestartMarker(dir)).toMatchObject({ sessionId: SERVICE_SCOPE_SESSION, waitAll: true })
    dispose()
  })

  it('asks first for an ordinary preset and refuses when not granted', async () => {
    const dir = home()
    const request = vi.fn(async () => 'rejected' as const)
    const tools: { def: { execute: (args: unknown, exec: unknown) => Promise<unknown> } | undefined } = { def: undefined }
    const fake = fakeContext([], {
      agentPresets: { presetForSession: () => 'standard' },
      approval: { request },
      tools: { register: (def: NonNullable<typeof tools.def>) => { tools.def = def; return () => {} } },
    })
    registerHarnessRestartTool(fake.ctx, { home: dir })
    const agent = fakeAgent('session-1', fakeSession('session-1', []), 'idle', [])
    await expect(tools.def!.execute({}, exec(agent))).rejects.toThrow('did not approve')
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('now-with-resume snapshots running sessions and fires detached', async () => {
    const dir = home()
    const events = [ev('turn/start', { turn: 1 }, 0), ev('step/start', { turn: 1, step: 1 }, 1)]
    const agent = fakeAgent('session-1', fakeSession('session-1', events), 'running', [])
    const fired: string[] = []
    const tools: { def: { execute: (args: unknown, exec: unknown) => Promise<unknown> } | undefined } = { def: undefined }
    const fake = fakeContext([agent], {
      agentPresets: { presetForSession: () => 'creator' },
      tools: { register: (def: NonNullable<typeof tools.def>) => { tools.def = def; return () => {} } },
    })
    registerHarnessRestartTool(fake.ctx, { home: dir, unit: 'dsh-web.service', fire: (unit) => { fired.push(unit); return { via: 'systemd-run', command: 'x', args: [] } } })
    const value = JSON.parse(String(await tools.def!.execute({ mode: 'now-with-resume' }, exec(agent)))) as { resumedSessions: string[] }
    expect(value.resumedSessions).toEqual(['session-1'])
    expect(fired).toEqual(['dsh-web.service'])
    expect(readResumeMarker(dir)?.sessions.map(session => session.sessionId)).toEqual(['session-1'])
  })
})
