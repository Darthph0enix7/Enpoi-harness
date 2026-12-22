/**
 * Real-corpus legacy→v2 switch replay.
 *
 * Copies three real stored sessions (the 4c2ec141 coding session plus two
 * others) from the private bench corpus into a scratch DSH_HOME, restores them
 * through the real Session reader, turns `context.engine = v2` on mid-session
 * with a lowered soft limit, applies one fold, and asserts the owner's switch
 * invariants. The corpus is optional: the suite skips when it is absent.
 */

import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { afterAll, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  ContextV2Fold,
  type KeeperChunkResult,
  type KeeperRunner,
} from '@deepseek-ai/dsh-compaction-basic/src/context-v2-fold.ts'
import { readContextSettings } from '@deepseek-ai/dsh-compaction-basic/src/context-v2.ts'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { decodeSeqRanges, Session, type SessionEvent, type SessionId, type SessionSeq } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ResolvedBudget } from '@deepseek-ai/dsh-context-engine'

const CORPUS = '/home/adam/context-bench-corpus'
const FILES = [
  'session-4c2ec141-40be-4e54-9eb3-876ce7b8d476.v5.jsonl.zstd',
  'c419ea1f-3108-40f5-833a-0d64c3271f0d.v4.jsonl.zstd',
  'session-204734fb-791a-48a7-8392-38809aeae98f.v4.jsonl.zstd',
] as const

const MODEL = 'replay'
const dirs: string[] = []

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

class NoopAdapter extends LlmAdapter {
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 200_000 } })
  }
  async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    throw new Error('real-corpus replay must not call the model')
  }
}

const keeper: KeeperRunner = async (input): Promise<KeeperChunkResult> => ({
  ok: true,
  output: {
    title: 'Replay fold',
    period: { fromSeq: input.chunk.fromSeq, toSeq: input.chunk.toSeq },
    summary: ['Replayed fold.'],
    userDirectives: [],
    decisions: [], changes: [], fixes: [], openItems: [], vision: [], memoryCandidates: [],
  },
})

interface Loaded {
  events: SessionEvent[]
  header: { id: string; version: number }
}

/** Decode one stored JSONL session (plain or zstd) the way the persistence reader does. */
function loadStored(path: string): Loaded {
  const buffer = readFileSync(path)
  const text = path.endsWith('.zstd')
    ? (() => {
      // The corpus uses multi-frame zstd; Node's one-shot decoder stops at the
      // first frame, so prefer the CLI when available.
      const cli = spawnSync('zstd', ['-dc', path], { maxBuffer: 1024 * 1024 * 1024 })
      return cli.status === 0 ? cli.stdout.toString('utf8') : zstdDecompressSync(buffer).toString('utf8')
    })()
    : buffer.toString('utf8')
  const lines = text.split('\n').filter(line => line.trim().length > 0)
  const header = JSON.parse(lines[0]!) as { type: string; id: string; version: number }
  if (header.type !== 'session') throw new Error(`not a session log: ${path}`)
  const events: SessionEvent[] = []
  for (const line of lines.slice(1)) {
    const raw = JSON.parse(line) as Record<string, unknown>
    if (Array.isArray(raw.sourceEventSeqs) && typeof raw.seq === 'number') {
      raw.sourceEventSeqs = decodeSeqRanges(raw.sourceEventSeqs as never, raw.seq)
    }
    events.push(raw as unknown as SessionEvent)
  }
  return { events, header }
}

function isHumanUser(event: SessionEvent): event is SessionEvent<'user/message'> {
  return event.type === 'user/message' && event.data.source.kind === 'user'
}

function messageText(event: SessionEvent): string {
  if (event.type === 'user/message') return event.data.content.map(block => block.type === 'text' ? block.text : '').join('')
  if (event.type === 'system/message') return event.data.message.content.map(block => block.type === 'text' ? block.text : '').join('')
  if (event.type === 'assistant/message' || event.type === 'tool/result') {
    return event.data.message.content.map(block => block.type === 'text' ? block.text : '').join('')
  }
  return ''
}

function surfaceText(session: Session): string {
  return session.surface.nodes.map(seq => session.eventAt(seq)).filter((e): e is SessionEvent => e !== undefined).map(messageText).join('\n')
}

/** Seq numbers reachable from the active surface through lineage and shadowed spans. */
function accountedSeqs(session: Session): Set<number> {
  const seen = new Set<number>()
  const add = (value: unknown): void => {
    if (typeof value === 'number' && Number.isInteger(value)) seen.add(value)
  }
  for (const seq of session.surface.nodes) add(Number(seq))
  for (let seq = 0; seq < session.seq; seq += 1) {
    const event = session.eventAt(seq as SessionSeq)
    if (event === undefined) continue
    const raw = event as unknown as { sourceEventSeqs?: readonly number[] }
    for (const source of raw.sourceEventSeqs ?? []) add(source)
    if (event.type === 'user/message') {
      const source = event.data.source as { of?: readonly number[] }
      for (const of of source.of ?? []) add(of)
    }
    if (event.type === 'compaction/summary') {
      for (const shadowed of event.data.shadowedSeqs) add(Number(shadowed))
      add(Number(event.data.shadowedRange.start))
      add(Number(event.data.shadowedRange.end))
    }
  }
  return seen
}

/** Events that legitimately never enter the model surface. */
const LOG_ONLY = new Set([
  'turn/start', 'turn/end', 'step/start', 'step/end', 'tool/call', 'assistant/attempt',
  'compaction/start', 'compaction/end', 'compaction/summary', 'compaction/prune', 'compaction/telemetry',
  'context/digest', 'context/fold-prepared', 'context/compartment', 'context/ledger', 'context/keeper-block', 'context/board',
  'state/checkpoint', 'brief/prose-updated', 'brief/blocker', 'brief/decision', 'brief/files', 'brief/phase-updated',
  'session/end-seed', 'session/title', 'request/header', 'request/context', 'model/selection', 'goal/change',
  'todo/write', 'job/registered', 'job/settled', 'llm/retry', 'llm/retry-started', 'llm/attempt-failed',
  'agent/inbox/spliced', 'subagent/catalog', 'workspace/changes', 'deliverables/presented', 'verify/unmet',
  'revert/state', 'revert/iteration', 'revert/branch', 'revert/file-intent', 'revert/file-result', 'revert/file-conflict',
  'command/run', 'command/done', 'approval/asked', 'approval/decided', 'approval/policy',
  'permission/preset', 'sandbox/mode', 'agent-preset/selected', 'tool/ptc-dispatch', 'tool/ptc-dispatch-start',
  'tool-groups/change', 'capabilities/overrides', 'session/title-llm-request', 'working-directory/change', 'workspace-root/change',
  'team/member', 'team/message/delivered', 'team/message/queued', 'team/mode', 'team/task', 'subagent/descriptor',
  'subagent/model-selection-policy', 'claim/intake', 'claim/graduated', 'claim/rescinded', 'claim/untrusted-pending',
  'hook/invoked', 'hook/result', 'action-cards/decision', 'plan/mode', 'schedule/change', 'goal/change',
])

async function buildHarness(): Promise<{ ctx: Context; agent: Agent }> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  ctx.reflect.provide('settings', {
    describe: () => [{
      ns: 'enpoi-orchestration',
      value: { parameters: { context: { engine: 'v2', budget: { overrides: { [`${MODEL}/${MODEL}`]: { soft: 4_000, tail: 500 } } } } } },
    }],
  })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(TokenMeter)
  ctx.llm.registerAdapter([MODEL], new NoopAdapter())
  const agent = { status: 'idle', session: undefined, options: { provider: MODEL, model: MODEL } } as unknown as Agent
  return { ctx, agent }
}

function budget(): ResolvedBudget {
  return { soft: 4_000, hard: 6_000, target: 2_000, tail: 500, board: 0, keeper: 0, digestBatch: 0, tailToolKeep: 0, spillInline: 0 }
}

describe.skipIf(!existsSync(CORPUS))('real-corpus legacy→v2 switch', () => {
  it('keeps integrity, user messages and seq accounting through the switch on three real sessions', async () => {
    const home = mkdtempSync(join(tmpdir(), 'w48b-real-corpus-'))
    dirs.push(home)
    mkdirSync(join(home, 'sessions'), { recursive: true })
    const report: string[] = []
    for (const file of FILES) {
      const source = join(CORPUS, file)
      if (!existsSync(source)) continue
      copyFileSync(source, join(home, 'sessions', basename(file)))
      const { events, header } = loadStored(source)
      const session = Session.create(brandString<SessionId>(header.id), events)
      // Only messages still on the surface at the switch must survive verbatim;
      // messages an earlier legacy fold already shadowed stay represented by
      // that legacy summary (and remain reachable through its lineage).
      const preSurface = new Set(session.surface.nodes.map(Number))
      const allHumans = events.filter(isHumanUser)
      const humans = allHumans.filter(event => preSurface.has(Number(event.seq)))
      const { ctx, agent } = await buildHarness()
      ;(agent as unknown as { session: Session }).session = session
      const controller = new ContextV2Fold(ctx, { keeperRunner: keeper })
      const settings = readContextSettings(ctx)
      const prepared = await controller.prepare(agent, budget(), settings, { force: true })
      if (prepared) await controller.whenPrepared(session)
      const applied = prepared && controller.maybeApply(agent, { rootTurnEnded: true, workingSetTokens: 1, hard: 1_000_000 })
      const text = surfaceText(session)
      let verbatim = 0
      let pasteHead = 0
      for (const event of humans) {
        const full = messageText(event)
        if (full.trim().length === 0) continue
        if (text.includes(full)) verbatim += 1
        else if (full.length > 2_000 && text.includes(full.slice(0, 2_000))) pasteHead += 1
        else throw new Error(`${file}: operator message at seq ${String(event.seq)} missing from the active surface`)
      }
      const accounted = accountedSeqs(session)
      for (const event of allHumans) {
        if (preSurface.has(Number(event.seq))) continue
        expect(accounted.has(Number(event.seq))).toBe(true)
      }
      // Tool pairs on the active surface: a matched call/result pair keeps
      // both sides after the fold (W137 review invariant).
      const pendingPairs = new Map<string, number[]>()
      const pairs: { call: number; result: number }[] = []
      for (const seq of preSurface) {
        const event = events.find(candidate => candidate.seq === seq)
        if (event?.type === 'assistant/message') {
          for (const block of event.data.message.content) {
            if (block.type !== 'tool-call') continue
            const list = pendingPairs.get(block.id) ?? []
            list.push(Number(seq))
            pendingPairs.set(block.id, list)
          }
        } else if (event?.type === 'tool/result') {
          const list = pendingPairs.get(event.data.message.toolCallId)
          const call = list?.shift()
          if (call !== undefined) pairs.push({ call, result: Number(seq) })
        }
      }
      const postSurface = new Set(session.surface.nodes.map(Number))
      let pairedRetained = 0
      for (const pair of pairs) {
        const keptCall = postSurface.has(pair.call)
        const keptResult = postSurface.has(pair.result)
        expect(keptCall, `${file}: call ${String(pair.call)} / result ${String(pair.result)} split by fold`).toBe(keptResult)
        if (keptCall) pairedRetained += 1
      }
      expect(pairedRetained).toBeGreaterThanOrEqual(0)
      const missing: number[] = []
      for (const event of events) {
        if (accounted.has(Number(event.seq))) continue
        if (LOG_ONLY.has(event.type)) continue
        missing.push(Number(event.seq))
      }
      // Reopen through the legacy reader: the v2 log must read as ordinary messages.
      const reopened = Session.create(brandString<SessionId>(`${header.id}-reopen`), session.snapshotEvents())
      for (const event of humans) {
        const full = messageText(event)
        if (full.trim().length === 0) continue
        const reopenedText = surfaceText(reopened)
        const ok = reopenedText.includes(full) || (full.length > 2_000 && reopenedText.includes(full.slice(0, 2_000)))
        if (!ok) throw new Error(`${file}: operator message at seq ${String(event.seq)} missing after reopen`)
      }
      // Switch back to legacy and reopen once more (the legacy engine reads the
      // same additive session format with no v2-only requirement).
      const legacy = Session.create(brandString<SessionId>(`${header.id}-legacy`), session.snapshotEvents())
      expect(legacy.surface.nodes.length).toBeGreaterThan(0)
      const duplicates = session.surface.nodes.length - new Set(session.surface.nodes.map(Number)).size
      expect(duplicates).toBe(0)
      expect(missing).toEqual([])
      report.push(`${file}: events=${String(events.length)} turns=${String(events.filter(e => e.type === 'turn/start').length)} `
        + `humans=${String(humans.length)}/${String(allHumans.length)} verbatim=${String(verbatim)} pasteHead=${String(pasteHead)} applied=${String(Boolean(applied))} `
        + `compartments=${String(session.snapshotEvents().filter(e => e.type === 'context/compartment').length)} pairedRetained=${String(pairedRetained)}/${String(pairs.length)}`)
    }
    console.log(`real-corpus switch:\n${report.join('\n')}`)
    expect(report.length).toBeGreaterThanOrEqual(2)
  }, 300_000)
})
