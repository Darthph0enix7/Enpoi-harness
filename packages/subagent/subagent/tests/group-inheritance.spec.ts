import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm/types'
import { Session, type SessionId } from '@deepseek-ai/dsh-session'
import { resolveChildAgentOptions } from '../src/child-agent.ts'
import {
  foldSubagentDescriptor, snapshotSubagentDescriptor, SUBAGENT_DESCRIPTOR_VERSION,
} from '../src/descriptor.ts'

function parentAgent(): {
  parent: Agent
  resolver: ReturnType<typeof vi.fn>
  setRecorded: (selection: { provider: string; model: string; chain?: string; reasoningEffort?: ReasoningEffortId } | null) => void
} {
  const id = brandString<SessionId>('parent-group')
  const resolver = vi.fn(() => ({ provider: 'kilo', model: 'member/free' }))
  let recorded: { provider: string; model: string; chain?: string; reasoningEffort?: ReasoningEffortId } | null = null
  const parent = {
    id,
    options: {
      provider: 'kilo',
      model: 'member/free',
      reasoningEffort: brandString<ReasoningEffortId>('high'),
      maxTokens: 512,
      resolveGroupHead: resolver,
    },
    model: { recordedSelection: () => recorded },
    session: Session.create(id),
  } as unknown as Agent
  return { parent, resolver, setRecorded: (selection) => { recorded = selection } }
}

describe('subagent inheritance from a group-only parent', () => {
  it('inherits the group itself and the live resolver, not the concrete member', () => {
    const { parent, resolver, setRecorded } = parentAgent()
    setRecorded({ provider: '', model: '', chain: 'free' })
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
    const { parent, setRecorded } = parentAgent()
    setRecorded({ provider: 'kilo', model: 'picked/free', chain: 'free' })
    parent.session.append('request/header', {
      header: { config: { provider: 'kilo', model: 'picked/free', chain: 'free' } as never },
      reason: 'initial',
    })
    const child = resolveChildAgentOptions(parent, undefined, 1)
    expect(child).toMatchObject({ provider: 'kilo', model: 'picked/free', chain: 'free' })
    expect(child.resolveGroupHead).toBeUndefined()
  })

  it('never clones the resolver into a concrete child or through requested overrides', () => {
    const { parent, resolver, setRecorded } = parentAgent()
    setRecorded({ provider: '', model: '', chain: 'free' })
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

  it('completes a one-sided child override from the group head, never half-blank', () => {
    const { parent, resolver, setRecorded } = parentAgent()
    setRecorded({ provider: '', model: '', chain: 'free' })
    parent.session.append('request/header', {
      header: { config: { provider: 'kilo', model: 'member/free', chain: 'free' } as never },
      reason: 'initial',
    })
    const modelOnly = resolveChildAgentOptions(parent, { model: 'child-model' } as never, 1)
    expect(modelOnly).toMatchObject({ provider: 'kilo', model: 'child-model' })
    expect(modelOnly.chain).toBeUndefined()
    expect(modelOnly.resolveGroupHead).toBeUndefined()
    const providerOnly = resolveChildAgentOptions(parent, { provider: 'acme' } as never, 1)
    expect(providerOnly).toMatchObject({ provider: 'acme', model: 'member/free' })
    expect(providerOnly.chain).toBeUndefined()
    expect(providerOnly.resolveGroupHead).toBeUndefined()
    expect(resolver).toHaveBeenCalledWith('free')
    // A resolver that cannot answer rejects the one-sided override clearly.
    const headless = parentAgent()
    headless.resolver.mockReturnValue(undefined)
    headless.setRecorded({ provider: '', model: '', chain: 'free' })
    headless.parent.session.append('request/header', {
      header: { config: { provider: 'kilo', model: 'member/free', chain: 'free' } as never },
      reason: 'initial',
    })
    expect(() => resolveChildAgentOptions(headless.parent, { model: 'child-model' } as never, 1))
      .toThrow(expect.objectContaining({ code: 'INVALID_CHILD_ROUTE' }))
  })

  it('reads the parent selection from the modelSelection projection, not the event log', () => {
    const { parent, setRecorded } = parentAgent()
    setRecorded({ provider: '', model: '', chain: 'free', reasoningEffort: brandString<ReasoningEffortId>('max') })
    // No request header yet: the projection's recorded selection is enough.
    const child = resolveChildAgentOptions(parent, undefined, 1)
    expect(child).toMatchObject({
      provider: '', model: '', chain: 'free', reasoningEffort: 'max',
    })
    // A model object without recordedSelection does not scan the log.
    const scanned = parentAgent()
    scanned.parent.session.append('model/selection', { provider: '', model: '', chain: 'free' })
    delete (scanned.parent as { model?: unknown }).model
    scanned.parent.session.append('request/header', {
      header: { config: { provider: 'kilo', model: 'member/free', chain: 'free' } as never },
      reason: 'initial',
    })
    expect(resolveChildAgentOptions(scanned.parent, undefined, 1)).toMatchObject({
      provider: 'kilo', model: 'member/free', chain: 'free',
    })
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
