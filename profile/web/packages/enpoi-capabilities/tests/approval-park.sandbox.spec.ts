/**
 * Idle-parent approval park-and-replay — sandbox proof.
 *
 * This is the end-to-end seam proof, not a mocked unit test: it mounts the
 * REAL `@deepseek-ai/dsh-user-approval` service in a cordis Context, wires the
 * forwarder's `askRoot` to `ctx.approval.request`, and derives the idle probe
 * from the harness's own exported `hasOpenTurn`. A child ask is forwarded
 * while the root session sits between turns; the ask must park, then resolve
 * at the root's next `turn/start` (operator card, or the Full-access root
 * consent with no card), expire with the named denial when the root never
 * returns, survive a restart by expiring restored records, and replay two
 * parked asks in FIFO order. Set `APPROVAL_PARK_EVIDENCE_DIR` to write the
 * machine-readable transcript for `~/dsh-migration/evidence/approval-park/`.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import SessionStore, { type Session } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import ApprovalService, { hasOpenTurn } from '@deepseek-ai/dsh-user-approval'
import { ChildApprovalForwarder, type ForwardingDeps, type RootAskQuery, type RootHandle } from '../src/forwarding'
import { resolvePolicy, type PermissionPolicyConfig } from '../src/policy'
import { createApprovalParkJournal } from '../src/approval-parks'

interface FakeEvent {
  type: string
  data?: Record<string, unknown>
}

/**
 * The assertion face over a REAL managed Session: the merged ApprovalService
 * gates `request()` on its `approvalState` projection, which only folds events
 * committed to a Session (a hand-built `append` list never opens the turn).
 */
function sessionView(session: Session) {
  return {
    get seq() { return session.seq },
    eventAt: (index: number) => session.eventAt(index as never),
    append: (type: string, data: Record<string, unknown>) => session.append(type as never, data as never),
    types: () => session.snapshotEvents().map(event => event.type),
    decided: () => session.snapshotEvents()
      .filter(event => event.type === 'approval/decided')
      .map(event => (event.data as { outcome?: unknown }).outcome),
  }
}

function childAgent(id = 'child-1', label = 'fixer: repair') {
  return {
    session: {
      header: { id, parentSession: 'root-1', delegationDepth: 1, origin: 'subagent', cwd: '/ws' },
      ownEvents: () => [{ type: 'subagent/descriptor', data: { label } }],
    },
  }
}

function askOf(toolName: string, config: PermissionPolicyConfig = {}) {
  const decision = resolvePolicy({ toolName, config })
  if (decision.kind !== 'ask') throw new Error(`fixture ${toolName} did not ask (${decision.kind})`)
  return decision
}

function bashAsk(command: string) {
  const decision = resolvePolicy({ toolName: 'bash', command, config: {} })
  if (decision.kind !== 'ask') throw new Error(`fixture command did not ask: ${command} (${decision.kind})`)
  return decision
}

interface Sandbox {
  root: ReturnType<typeof sessionView>
  reports: string[]
  askQueries: RootAskQuery[]
  approvalSignals: AbortSignal[]
  forwarder: ChildApprovalForwarder
  turnStart: () => void
  turnEnd: () => void
  stop: () => void
}

async function sandbox(options: {
  mode: 'interactive' | 'full-access' | 'unattended'
  outcomes?: string[]
  recommendation?: ForwardingDeps['recommendation']
  parentAllowsAsk?: boolean
  parkTtlMs?: number
  parkJournal?: ForwardingDeps['parkJournal']
  rootSeed?: FakeEvent[]
  /** Simulate the idle probe having seen a turn that closed before dispatch. */
  raceClosedTurn?: boolean
  /** Hold the answerer until this settles (for a late human answer). */
  answerGate?: Promise<unknown>
  /** Wire the turn-independent remote-ask seam the production host provides. */
  idleCardSeam?: boolean
}): Promise<Sandbox> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(ApprovalService, { answerTimeoutMs: 30_000 } as never)
  const session = ctx.sessions.create()
  for (const event of options.rootSeed ?? []) session.append(event.type as never, (event.data ?? {}) as never)
  const root = sessionView(session)
  const rootAgent = { id: 'root-1', session }
  const outcomes = [...options.outcomes ?? []]
  const reports: string[] = []
  const askQueries: RootAskQuery[] = []
  const approvalSignals: AbortSignal[] = []
  let probes = 0
  let turn = 0
  ctx.on('approval/request', (request: { signal?: AbortSignal }) => {
    if (request.signal !== undefined) approvalSignals.push(request.signal)
    const outcome = (): unknown => (outcomes.shift() ?? 'rejected')
    return options.answerGate === undefined
      ? Promise.resolve(outcome())
      : options.answerGate.then(outcome)
  })
  const rootHandle: RootHandle = { id: 'root-1', agent: rootAgent, cwd: '/ws' }
  const forwarder = new ChildApprovalForwarder({
    findRoot: () => rootHandle,
    modeOf: () => options.mode,
    parentAllowsRail: () => false,
    parentAllowsAsk: () => options.parentAllowsAsk ?? false,
    askRoot: (query) => {
      askQueries.push(query)
      return ctx.approval.request({
        agent: rootAgent as never,
        toolName: query.toolName,
        reason: query.reason,
        displayReason: query.displayReason,
        ...query.recommendation !== undefined ? { recommendation: query.recommendation } : {},
        // The forwarder's bound signal must reach the service so a card whose
        // root turn ended resolves `cancelled` and a late answer cannot allow.
        ...query.signal !== undefined ? { signal: query.signal } : {},
      })
    },
    // Mirror the production host: bind the card to the root turn open at
    // dispatch and abort when that turn ends (or another starts).
    bindRootTurn: (candidate) => {
      const controller = new AbortController()
      const sessionId = (candidate.agent as { session?: { id?: string } }).session?.id
      const off = ctx.on('session/event', (eventSession: { id?: string }, event: { type?: string }) => {
        if (sessionId === undefined || eventSession?.id !== sessionId) return
        if (event?.type === 'turn/end' || event?.type === 'turn/start') {
          controller.abort(new Error('the root turn changed'))
        }
      })
      return { signal: controller.signal, release: off }
    },
    ...options.recommendation !== undefined ? { recommendation: options.recommendation } : {},
    // The same turn-independent waterfall the W84 remote-ask path raises; no
    // turn is open, so the ApprovalService audit path is never touched.
    ...options.idleCardSeam === true ? {
      askRootIdle: (query: RootAskQuery) => ctx.waterfall(
        scopeTarget(rootAgent as object, rootAgent as object),
        'approval/request' as never,
        {
          agent: rootAgent,
          toolName: query.toolName,
          reason: query.reason,
          displayReason: query.displayReason,
          ...query.recommendation !== undefined ? { recommendation: query.recommendation } : {},
          ...query.signal !== undefined ? { signal: query.signal } : {},
          origin: {
            kind: 'child', sessionId: query.origin.childSessionId, rootSessionId: query.origin.rootSessionId,
            label: query.origin.label, depth: query.origin.depth,
          },
        } as never,
        () => Promise.resolve('unavailable' as const),
      ) as never,
    } : {},
    // The idle probe is the harness's own exported fold, not a test double. The
    // race variant returns "not idle" once so the forwarder dispatches a card
    // into a root whose turn has in fact already closed.
    isRootIdle: (candidate) => {
      if (options.raceClosedTurn === true && probes++ === 0) return false
      return !hasOpenTurn((candidate.agent as { session: never }).session)
    },
    ...options.parkTtlMs !== undefined ? { parkTtlMs: () => options.parkTtlMs! } : {},
    ...options.parkJournal !== undefined ? { parkJournal: options.parkJournal } : {},
    report: (line) => { reports.push(line) },
    depthCap: () => 1,
  })
  return {
    root,
    reports,
    askQueries,
    approvalSignals,
    forwarder,
    turnStart: () => { turn += 1; root.append('turn/start', { turn }) },
    turnEnd: () => { root.append('turn/end', { turn, reason: { kind: 'completed' } }) },
    stop: () => { forwarder.dispose() },
  }
}

const EVIDENCE_DIR = process.env['APPROVAL_PARK_EVIDENCE_DIR']
const transcript: unknown[] = []
function record(name: string, detail: Record<string, unknown>): void {
  transcript.push({ scenario: name, ...detail })
}

describe('idle-parent park-and-replay sandbox (real ApprovalService)', () => {
  it('normal mode: parks while the root is idle, then resolves as the operator card at the next turn', async () => {
    const box = await sandbox({ mode: 'interactive', outcomes: ['allowed-once'] })
    const waiting = box.forwarder.forward({
      agent: childAgent(), toolName: 'bash', args: { command: 'rm plain' }, decision: bashAsk('rm plain'),
    })
    expect(box.root.types()).toEqual([])
    expect(box.askQueries).toHaveLength(0)
    expect(box.reports.some(line => line.startsWith('park:'))).toBe(true)

    box.turnStart()
    box.forwarder.replayParked('root-1')
    const result = await waiting
    expect(result).toMatchObject({ kind: 'allow' })
    expect(box.root.types()).toEqual(['turn/start', 'approval/asked', 'approval/decided'])
    expect(box.root.decided()).toEqual(['allowed-once'])
    record('normal-card', { result, rootEvents: box.root.types(), outcomes: box.root.decided() })
    box.stop()
  })

  it('idle remote-ask seam: shows the card immediately while the root is idle, no turn or audit needed', async () => {
    const box = await sandbox({ mode: 'interactive', outcomes: ['allowed-once'], idleCardSeam: true })
    const waiting = box.forwarder.forward({
      agent: childAgent(), toolName: 'bash', args: { command: 'rm plain' }, decision: bashAsk('rm plain'),
    })
    const result = await waiting
    expect(result).toMatchObject({ kind: 'allow' })
    // No root turn opened and no approval audit pair was appended.
    expect(box.root.types()).toEqual([])
    expect(box.reports.some(line => line.startsWith('park:'))).toBe(true)
    expect(box.reports.some(line => line.startsWith('idle-card: presenting'))).toBe(true)
    expect(box.reports.some(line => line.startsWith('resolve:') && line.includes('idle approval card'))).toBe(true)
    record('idle-remote-ask', { result, rootEvents: box.root.types() })
    box.stop()
  })

  it('idle remote-ask seam expiry withdraws the unanswered card and explains how to answer', async () => {
    const answerGate = Promise.withResolvers<undefined>()
    const box = await sandbox({
      mode: 'interactive', outcomes: ['allowed-once'], idleCardSeam: true, parkTtlMs: 25,
      answerGate: answerGate.promise,
    })
    const waiting = box.forwarder.forward({
      agent: childAgent(), toolName: 'bash', args: { command: 'rm plain' }, decision: bashAsk('rm plain'),
    })
    const result = await waiting
    expect(result.kind).toBe('deny')
    const reason = result.kind === 'deny' ? result.reason : ''
    expect(reason).toContain('approval card was shown on the root session')
    expect(reason).toContain('open that root session')
    await vi.waitFor(() => { expect(box.approvalSignals[0]?.aborted).toBe(true) })
    answerGate.resolve(undefined)
    expect(box.root.types()).toEqual([])
    record('idle-remote-ask-expiry', { result, rootEvents: box.root.types() })
    box.stop()
  })

  it('turn-close race: the typed refusal re-parks instead of failing closed, then one real card decides', async () => {
    const box = await sandbox({ mode: 'interactive', outcomes: ['allowed-once'], raceClosedTurn: true })
    const waiting = box.forwarder.forward({
      agent: childAgent(), toolName: 'bash', args: { command: 'rm plain' }, decision: bashAsk('rm plain'),
    })
    // The probe said "not idle" but the root has no open turn, so the REAL
    // ApprovalService refused the audit pair before appending anything.
    await vi.waitFor(() => {
      expect(box.reports.some(line => line.startsWith('re-park:') && line.includes('never presented'))).toBe(true)
    })
    expect(box.root.types()).toEqual([])

    box.turnStart()
    box.forwarder.replayParked('root-1')
    expect(await waiting).toMatchObject({ kind: 'allow' })
    // Exactly one asked/decided pair: no duplicate card, no second decision.
    expect(box.root.types()).toEqual(['turn/start', 'approval/asked', 'approval/decided'])
    expect(box.root.decided()).toEqual(['allowed-once'])
    record('turn-close-race', { rootEvents: box.root.types(), outcomes: box.root.decided() })
    box.stop()
  })

  it('a root turn ending while the card is pending withdraws it; a late answer cannot allow and the next turn asks again', async () => {
    const answerGate = Promise.withResolvers<undefined>()
    const box = await sandbox({
      mode: 'interactive',
      outcomes: ['allowed-once', 'rejected'],
      answerGate: answerGate.promise,
    })
    box.turnStart()
    const waiting = box.forwarder.forward({
      agent: childAgent(), toolName: 'bash', args: { command: 'rm plain' }, decision: bashAsk('rm plain'),
    })
    await vi.waitFor(() => { expect(box.root.types()).toContain('approval/asked') })
    const dispatchSignal = box.approvalSignals[0]
    expect(dispatchSignal?.aborted).toBe(false)

    // The root's turn ends while the card is still pending.
    box.turnEnd()
    await vi.waitFor(() => { expect(dispatchSignal?.aborted).toBe(true) })

    // The human clicks Allow afterwards: it must not authorize this (or a new) card.
    answerGate.resolve(undefined)
    await vi.waitFor(() => { expect(box.reports.some(line => line.startsWith('re-park:'))).toBe(true) })
    expect(box.root.decided()).toEqual(['cancelled'])
    expect(box.root.types()).toEqual(['turn/start', 'approval/asked', 'turn/end', 'approval/decided'])

    // Nobody decided, so the next turn shows a fresh card and only its answer counts.
    box.turnStart()
    box.forwarder.replayParked('root-1')
    const result = await waiting
    expect(result.kind === 'deny' && result.reason).toContain('the user rejected')
    expect(box.root.decided()).toEqual(['cancelled', 'rejected'])
    record('late-answer-after-turn-end', { decided: box.root.decided(), rootEvents: box.root.types() })
    box.stop()
  })

  it('full access: matches the root consent immediately while the root is idle, audit line, no card', async () => {
    const box = await sandbox({ mode: 'full-access', parentAllowsAsk: true })
    const result = await box.forwarder.forward({
      agent: childAgent(), toolName: 'str_replace_editor', args: { file_path: '/ws/a.txt' }, decision: askOf('str_replace_editor'),
    })
    expect(result).toMatchObject({ kind: 'allow' })
    // Still idle (no root turn, no park, no replay), no card, no audit pair.
    expect(box.root.types()).toEqual([])
    expect(box.askQueries).toHaveLength(0)
    expect(box.reports.some(line => line.startsWith('park:'))).toBe(false)
    expect(box.reports.some(line => line.includes('audit: parent Full access allows') && line.includes('effective decision'))).toBe(true)
    record('full-access-yolo', { result, rootEvents: box.root.types(), reports: box.reports.filter(line => line.includes('audit: parent Full access')) })
    box.stop()
  })

  it('TTL: a root that never returns expires the park and the child gets the named denial', async () => {
    const box = await sandbox({ mode: 'interactive', parkTtlMs: 25 })
    const waiting = box.forwarder.forward({
      agent: childAgent(), toolName: 'bash', args: { command: 'rm plain' }, decision: bashAsk('rm plain'),
    })
    const result = await waiting
    expect(result.kind).toBe('deny')
    expect(result.kind === 'deny' && result.reason).toContain('approval was not resolved in time')
    expect(box.root.types()).toEqual([])
    expect(box.reports.some(line => line.startsWith('expire:'))).toBe(true)
    record('ttl-expiry', { result, rootEvents: box.root.types() })
    box.stop()
  })

  it('two parked asks resolve in FIFO order at one turn start', async () => {
    const box = await sandbox({ mode: 'interactive', outcomes: ['allowed-once', 'allowed-once'] })
    const first = box.forwarder.forward({
      agent: childAgent(), toolName: 'str_replace_editor', args: { file_path: '/ws/a.txt' }, decision: askOf('str_replace_editor'),
    })
    const second = box.forwarder.forward({
      agent: childAgent(), toolName: 'bash', args: { command: 'rm plain' }, decision: bashAsk('rm plain'),
    })
    expect(box.askQueries).toHaveLength(0)

    box.turnStart()
    box.forwarder.replayParked('root-1')
    expect(await first).toMatchObject({ kind: 'allow' })
    expect(await second).toMatchObject({ kind: 'allow' })
    expect(box.askQueries.map(query => query.toolName)).toEqual(['str_replace_editor', 'bash'])
    expect(box.root.types()).toEqual(['turn/start', 'approval/asked', 'approval/decided', 'approval/asked', 'approval/decided'])
    record('fifo-order', { order: box.askQueries.map(query => query.toolName), rootEvents: box.root.types() })
    box.stop()
  })

  it('restart mid-park: the durable journal round-trips and a new process expires the orphaned park', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'approval-park-sandbox-'))
    try {
      const journalPath = join(dir, 'approval-parks.json')
      const first = await sandbox({ mode: 'interactive', parkJournal: createApprovalParkJournal(journalPath) })
      void first.forwarder.forward({
        agent: childAgent(), toolName: 'bash', args: { command: 'rm plain' }, decision: bashAsk('rm plain'),
      })
      const parkedDocument = JSON.parse((await import('node:fs')).readFileSync(journalPath, 'utf8')) as {
        records: Array<{ state: string; settledVia?: string }>
      }
      expect(parkedDocument.records[0]).toMatchObject({ state: 'parked' })

      // A new process: fresh journal reader and forwarder over the same file.
      const second = await sandbox({ mode: 'interactive', parkJournal: createApprovalParkJournal(journalPath) })
      const restored = JSON.parse((await import('node:fs')).readFileSync(journalPath, 'utf8')) as {
        records: Array<{ state: string; settledVia?: string; settledWith?: string }>
      }
      expect(restored.records[0]).toMatchObject({ state: 'expired', settledVia: 'restart', settledWith: 'deny' })
      second.turnStart()
      second.forwarder.replayParked('root-1')
      expect(second.askQueries).toHaveLength(0)
      expect(second.root.types().filter(type => type.startsWith('approval/'))).toEqual([])
      record('restart', { restored: restored.records, replayDispatched: second.askQueries.length })
      first.stop()
      second.stop()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('writes the sandbox transcript for the evidence bundle when asked', () => {
    if (EVIDENCE_DIR !== undefined && EVIDENCE_DIR !== '') {
      writeFileSync(join(EVIDENCE_DIR, 'sandbox-transcript.json'), `${JSON.stringify(transcript, null, 2)}\n`)
    }
    expect(transcript.length).toBeGreaterThanOrEqual(5)
  })
})
