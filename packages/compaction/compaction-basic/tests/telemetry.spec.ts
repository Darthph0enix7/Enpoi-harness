import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { compactSurfaceRegion } from '@deepseek-ai/dsh-compaction-basic/src/region.ts'
import { resolveConfig } from '@deepseek-ai/dsh-compaction-basic/src/config.ts'
import {
  appendCompactionTelemetry,
  classifyPolicySource,
  lastRequestCacheBefore,
} from '@deepseek-ai/dsh-compaction-basic/src/telemetry.ts'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SummaryResult } from '@deepseek-ai/dsh-compaction-basic/src/summarizer.ts'

const MODEL = 'mock'
const SIGNAL = new AbortController().signal

function seededSession(): Session {
  const session = Session.create(SessionId('telemetry-fixture'))
  for (let turn = 1; turn <= 3; turn += 1) {
    session.append('turn/start', { turn })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `user ${turn} ${'history '.repeat(40)}` }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn, step: 1 })
    if (turn === 1) {
      session.append('request/header', {
        header: { config: { provider: MODEL, model: MODEL } },
        reason: 'initial',
      })
    }
    session.append('assistant/message', {
      stream: [],
      turn,
      step: 1,
      usage: {
        inputTokens: 100,
        outputTokens: 10,
        cacheReadTokens: turn === 1 ? 0 : 80,
        cacheWriteTokens: turn === 1 ? 100 : 20,
      },
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: `answer ${turn} ${'reply '.repeat(40)}` }],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  session.append('turn/start', { turn: 4 })
  return session
}

function dependencies(ctx: Context, summary: ContentBlock[]) {
  return {
    meter: ctx.tokenMeter,
    summarize: async (): Promise<SummaryResult> => ({
      summary,
      rawOutput: summary,
      provider: 'answer-provider',
      model: 'answer-model',
      requestedProvider: 'seat-provider',
      requestedModel: 'seat-model',
    }),
    recover: () => false,
    warn: () => {},
    framing: () => ({ searchRead: false }),
    summarizerPolicy: { frameRetries: 0, frameShrinkRatio: 0.5, mechanicalFreeShare: 0.5 },
  }
}

function agent(session: Session): Agent {
  return { session, options: {} } as Agent
}

describe('compaction telemetry', () => {
  it('records trigger, budgets, routes, duration, tokens and cache-before as an ignorable event', async () => {
    const ctx = new Context()
    void new TokenMeter(ctx)
    const session = seededSession()
    const nodes = session.surface.nodes
    const summary: ContentBlock[] = [{ type: 'text', text: 'short checkpoint' }]
    const before = lastRequestCacheBefore(session, nodes[nodes.length - 1]!)
    expect(before).toEqual({ cacheReadTokens: 80, cacheWriteTokens: 20 })

    await compactSurfaceRegion(
      dependencies(ctx, summary),
      session,
      nodes[0]!,
      nodes[2]!,
      agent(session),
      {
        owner: 'current-turn',
        stability: 'whole-surface',
        allowMechanicalFallback: true,
        telemetry: {
          trigger: 'pressure',
          totalTokensBefore: 1234,
          contextWindow: 100_000,
          thresholdTokens: 60_000,
          retainTokens: 16_000,
          policySource: 'settings',
        },
      },
      SIGNAL,
    )

    const telemetry = session.snapshotEvents().filter(event => event.type === 'compaction/telemetry')
    expect(telemetry).toHaveLength(1)
    const event = telemetry[0]!
    expect(event.ignorable).toBe(true)
    expect(event.data).toMatchObject({
      phase: 'end',
      trigger: 'pressure',
      totalTokensBefore: 1234,
      contextWindow: 100_000,
      thresholdTokens: 60_000,
      retainTokens: 16_000,
      policySource: 'settings',
      requestedProvider: 'seat-provider',
      requestedModel: 'seat-model',
      answeredProvider: 'answer-provider',
      answeredModel: 'answer-model',
      cacheReadBefore: 80,
      cacheWriteBefore: 20,
    })
    expect(event.data.totalTokensAfter).toBeTypeOf('number')
    expect(event.data.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('classifies the effective policy source by precedence', () => {
    const config = resolveConfig({
      modelPolicies: [{ provider: 'p', model: 'm', thresholdRatio: 0.5 }],
    })
    expect(classifyPolicySource(config, {}, { provider: 'p', model: 'm' })).toBe('modelPolicy')
    expect(classifyPolicySource(config, { thresholdRatio: 0.5 }, { provider: 'q', model: 'n' })).toBe('settings')
    expect(classifyPolicySource(config, {}, { provider: 'q', model: 'n' })).toBe('default')
  })

  it('appends only defined fields and marks the record ignorable', () => {
    const session = Session.create(SessionId('telemetry-compact'))
    appendCompactionTelemetry(session, {
      compactionId: 'c-1' as never,
      phase: 'after',
      trigger: 'manual',
      cacheReadAfter: 42,
    })
    const event = session.snapshotEvents()[0]!
    expect(event).toMatchObject({
      type: 'compaction/telemetry',
      ignorable: true,
      data: { compactionId: 'c-1', phase: 'after', trigger: 'manual', cacheReadAfter: 42 },
    })
    expect(event.data).not.toHaveProperty('cacheWriteAfter')
    expect(event.data).not.toHaveProperty('totalTokensBefore')
  })
})
