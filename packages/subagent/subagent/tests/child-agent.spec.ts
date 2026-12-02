import { describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm/types'
import { Session, type SessionId } from '@deepseek-ai/dsh-session'
import { resolveChildAgentOptions, resolveChildDepth } from '../src/child-agent.ts'

function parentAgent(): Agent {
  const id = brandString<SessionId>('parent')
  return {
    id,
    options: {
      provider: 'parent-provider',
      model: 'parent-model',
      reasoningEffort: brandString<ReasoningEffortId>('high'),
      maxTokens: 512,
    },
    session: Session.create(id),
  } as Agent
}
describe('child Agent options', () => {
  it('inherits the parent effort when no route is supplied', () => {
    expect(resolveChildAgentOptions(parentAgent(), undefined, 1)).toEqual({
      provider: 'parent-provider',
      model: 'parent-model',
      reasoningEffort: 'high',
      maxTokens: 512,
      subagentDepth: 1,
    })
  })

  it('clears parent effort through an explicit undefined override', () => {
    const parent = parentAgent()
    const child = resolveChildAgentOptions(parent, {
      provider: 'parent-provider', model: 'parent-model', reasoningEffort: undefined,
    }, 1)
    expect(child.reasoningEffort).toBeUndefined()
    expect(parent.options.reasoningEffort).toBe('high')
  })

  it('inherits compatible effort when only one route field is overridden', () => {
    expect(resolveChildAgentOptions(parentAgent(), { model: 'parent-model' }, 1).reasoningEffort).toBe('high')
  })

  it('clears an inherited effort when the child route changes', () => {
    expect(resolveChildAgentOptions(parentAgent(), { model: 'child-model' }, 1)).toEqual({
      provider: 'parent-provider',
      model: 'child-model',
      maxTokens: 512,
      subagentDepth: 1,
    })
  })

  it('keeps an explicit child effort when the child route changes', () => {
    expect(resolveChildAgentOptions(parentAgent(), {
      provider: 'child-provider',
      model: 'child-model',
      reasoningEffort: brandString<ReasoningEffortId>('max'),
    }, 1)).toEqual({
      provider: 'child-provider',
      model: 'child-model',
      reasoningEffort: 'max',
      maxTokens: 512,
      subagentDepth: 1,
    })
  })

  it('inherits the latest logged request selection over creation-time values', () => {
    const parent = parentAgent()
    parent.session.append('request/header', {
      header: {
        config: {
          provider: 'current-provider',
          model: 'current-model',
          reasoningEffort: brandString<ReasoningEffortId>('low'),
        },
      },
      reason: 'initial',
    })

    expect(resolveChildAgentOptions(parent, undefined, 1)).toEqual({
      provider: 'current-provider',
      model: 'current-model',
      reasoningEffort: 'low',
      maxTokens: 512,
      subagentDepth: 1,
    })
  })

  it('inherits the parent model group when the child keeps the parent route', () => {
    const parent = parentAgent()
    parent.options.chain = 'free'

    expect(resolveChildAgentOptions(parent, undefined, 1)).toMatchObject({
      provider: 'parent-provider',
      model: 'parent-model',
      chain: 'free',
    })
    // Pinning the same route explicitly (a persona/default that repeats the
    // parent pair) is still inheritance, so it keeps the group too.
    expect(resolveChildAgentOptions(parent, { provider: 'parent-provider', model: 'parent-model' }, 1))
      .toMatchObject({ chain: 'free' })
  })

  it('reads the parent model group from the latest logged request header', () => {
    const parent = parentAgent()
    // `LlmCallConfig` does not declare the fork's optional group field; assign
    // through a variable so the structural extra field is accepted.
    const config = { provider: 'current-provider', model: 'current-model', chain: 'free' }
    parent.session.append('request/header', {
      header: { config },
      reason: 'initial',
    })

    expect(resolveChildAgentOptions(parent, undefined, 1)).toMatchObject({
      provider: 'current-provider',
      model: 'current-model',
      chain: 'free',
    })
  })

  it('drops an unnamed inherited group when the child selects a different route', () => {
    const parent = parentAgent()
    parent.options.chain = 'free'

    expect(resolveChildAgentOptions(parent, { model: 'child-model' }, 1).chain).toBeUndefined()
    // An explicit group on the new route is preserved.
    expect(resolveChildAgentOptions(parent, { model: 'child-model', chain: 'other' }, 1).chain).toBe('other')
  })
})

describe('delegation depth limits', () => {
  it.each([-1, -0, 0.5, Number.NaN, Number.POSITIVE_INFINITY])('rejects an invalid runtime depth %s', (depth) => {
    const parent = parentAgent()
    parent.options.subagentDepth = depth
    expect(() => resolveChildDepth(parent, undefined)).toThrow(expect.objectContaining({
      name: 'SubagentError', code: 'INVALID_DEPTH', message: 'agent subagentDepth must be a non-negative safe integer',
    }))
  })

  it('rejects a child depth beyond the exact integer range', () => {
    const parent = parentAgent()
    parent.options.subagentDepth = Number.MAX_SAFE_INTEGER
    expect(() => resolveChildDepth(parent, undefined)).toThrow(expect.objectContaining({
      name: 'SubagentError', code: 'INVALID_DEPTH', message: 'subagent child depth exceeds the safe-integer range',
    }))
  })
})
