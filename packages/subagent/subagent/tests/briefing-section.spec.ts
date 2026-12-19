import { describe, expect, it } from 'vitest'
import { applyChildComposition } from '../src/child-agent.ts'

interface CapturedSection {
  name: string
  order: number
  text: string | ((assembly: { session?: unknown }) => string)
}

function childCtx(provider?: (request: { session: unknown; role?: string }) => string) {
  const sections: CapturedSection[] = []
  const contexts: CapturedSection[] = []
  const ctx = {
    get: (name: string) => name === 'subagents'
      ? provider === undefined ? undefined : { briefingFor: provider }
      : undefined,
    systemPrompt: {
      context: (input: CapturedSection) => { contexts.push(input); return () => {} },
      section: (input: CapturedSection) => { sections.push(input); return () => {} },
      getContextOrder: () => 120,
      getSectionOrder: () => 0,
    },
    tools: { restrict: () => {} },
  }
  return { ctx, sections, contexts }
}

describe('child project briefing section', () => {
  it('registers a scoped system section that carries the role', () => {
    const requests: Array<{ session: unknown; role?: string }> = []
    const { ctx, sections } = childCtx((request) => {
      requests.push(request)
      return '## Project briefing\nBoard text'
    })
    applyChildComposition(ctx as never, undefined, { role: 'fixer' })
    const section = sections.find(item => item.name === 'project:briefing')
    expect(section).toBeDefined()
    expect(typeof section!.text).toBe('function')
    const text = (section!.text as (assembly: { session?: unknown }) => string)({ session: { id: 'child' } })
    expect(text).toContain('## Project briefing')
    expect(requests).toEqual([{ session: { id: 'child' }, role: 'fixer' }])
  })

  it('stays empty and quiet without a provider or a session', () => {
    const absent = childCtx()
    applyChildComposition(absent.ctx as never, undefined, { role: 'explorer' })
    const noProvider = absent.sections.find(item => item.name === 'project:briefing')
    expect(noProvider).toBeUndefined()

    const failing = childCtx(() => { throw new Error('provider failed') })
    applyChildComposition(failing.ctx as never, undefined, { role: 'explorer' })
    const section = failing.sections.find(item => item.name === 'project:briefing')!
    expect((section.text as (assembly: { session?: unknown }) => string)({})).toBe('')
    expect((section.text as (assembly: { session?: unknown }) => string)({ session: { id: 'child' } })).toBe('')
  })

  it('resolves the host at render time so a later provider or board change shows on the next assembly', () => {
    const sections: CapturedSection[] = []
    interface Host {
      briefing: string
      briefingFor(request: { session: unknown; role?: string }): string
    }
    let current: Host = {
      briefing: 'FIRST',
      briefingFor() { return this.briefing },
    }
    const ctx = {
      get: (name: string): Host | undefined => name === 'subagents' ? current : undefined,
      systemPrompt: {
        context: () => () => {},
        section: (input: CapturedSection) => { sections.push(input); return () => {} },
        getContextOrder: () => 120,
        getSectionOrder: () => 0,
      },
      tools: { restrict: () => {} },
    }
    applyChildComposition(ctx as never, undefined, { role: 'fixer' })
    const section = sections.find(item => item.name === 'project:briefing')!
    const render = section.text as (assembly: { session?: unknown }) => string
    expect(render({ session: { id: 'child' } })).toBe('FIRST')
    current = { briefing: 'SECOND', briefingFor() { return this.briefing } }
    expect(render({ session: { id: 'child' } })).toBe('SECOND')
  })
})
