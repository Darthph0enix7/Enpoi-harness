import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm/types'
import { Session, type SessionId } from '@deepseek-ai/dsh-session'
import { resolveChildAgentOptions } from '../src/child-agent.ts'
import {
  foldSubagentDescriptor, snapshotSubagentDescriptor, SUBAGENT_DESCRIPTOR_VERSION,
} from '../src/descriptor.ts'

function parentAgent(): { parent: Agent; resolver: ReturnType<typeof vi.fn> } {
  const id = brandString<SessionId>('parent-group')
  const resolver = vi.fn(() => ({ provider: 'kilo', model: 'member/free' }))
  const parent = {
    id,
    options: {
      provider: 'kilo',
      model: 'member/free',
      reasoningEffort: brandString<ReasoningEffortId>('high'),
      maxTokens: 512,
      resolveGroupHead: resolver,
    },
    session: Session.create(id),
  } as unknown as Agent
  return { parent, resolver }
}

describe('subagent inheritance from a group-only parent', () => {
  it('inherits the group itself and the live resolver, not the concrete member', () => {
    const { parent, resolver } = parentAgent()
    parent.session.append('model/selection', { provider: '', model: '', chain: 'free' })
    const config = { provider: 'kilo', model: 'member/free', chain: 'free' }
    parent.session.append('request/header', {
      header: { config: config as never },
      reason: 'initial',
    })
    const child = resolveChildAgentOptions(parent, undefined, 1)
    expect(child).toMatchObject({
      provider: '',
      model: '',
      chain: 'free',
      maxTokens: 512,
      subagentDepth: 1,
    })
    expect(child.reasoningEffort).toBeUndefined()
    // The same live resolver is attached explicitly, never spread or cloned.
    expect(child.resolveGroupHead).toBe(resolver)
  })

  it('keeps a member pick inside a group as that member and drops the resolver', () => {
    const { parent } = parentAgent()
    parent.session.append('model/selection', { provider: 'kilo', model: 'picked/free', chain: 'free' })
    parent.session.append('request/header', {
      header: { config: { provider: 'kilo', model: 'picked/free', chain: 'free' } as never },
      reason: 'initial',
    })
    const child = resolveChildAgentOptions(parent, undefined, 1)
    expect(child).toMatchObject({ provider: 'kilo', model: 'picked/free', chain: 'free' })
    expect(child.resolveGroupHead).toBeUndefined()
  })

  it('never clones the resolver into a concrete child or through requested overrides', () => {
    const { parent, resolver } = parentAgent()
    parent.session.append('model/selection', { provider: '', model: '', chain: 'free' })
    parent.session.append('request/header', {
      header: { config: { provider: 'kilo', model: 'member/free', chain: 'free' } as never },
      reason: 'initial',
    })
    const child = resolveChildAgentOptions(parent, {
      provider: 'acme', model: 'own', chain: undefined,
      resolveGroupHead: resolver,
    } as never, 1)
    expect(child).toMatchObject({ provider: 'acme', model: 'own' })
    expect(child.resolveGroupHead).toBeUndefined()
    expect(child.chain).toBeUndefined()
  })

  it('persists the group intent in the descriptor and folds older versions', () => {
    const descriptor = snapshotSubagentDescriptor({
      mode: 'continuable',
      provider: 'spawn',
      label: 'child',
      agentProvider: '',
      agentModel: '',
      agentChain: 'free',
      agentGroupOnly: true,
    })
    expect(descriptor).toMatchObject({ agentChain: 'free', agentGroupOnly: true, version: SUBAGENT_DESCRIPTOR_VERSION })
    const folded = foldSubagentDescriptor([
      { type: 'subagent/descriptor', data: descriptor } as never,
    ])
    expect(folded).toMatchObject({ agentChain: 'free', agentGroupOnly: true })
    // A version-3 descriptor without the new fields still folds.
    const legacy = foldSubagentDescriptor([{
      type: 'subagent/descriptor',
      data: { version: 3, mode: 'continuable', provider: 'spawn', label: 'old', agentProvider: 'p', agentModel: 'm' },
    } as never])
    expect(legacy).toMatchObject({ agentProvider: 'p', agentModel: 'm' })
    expect(legacy).not.toHaveProperty('agentGroupOnly')
  })
})
