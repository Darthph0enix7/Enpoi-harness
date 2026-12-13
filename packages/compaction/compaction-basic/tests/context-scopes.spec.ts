import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { Session, SESSION_FORMAT_VERSION, type SessionId } from '@deepseek-ai/dsh-session'
import { ContextScopeRegistry } from '../src/context-scopes.ts'

function fakeContext(): Context {
  return { get: () => undefined, logger: { warn: vi.fn() } } as unknown as Context
}

function session(cwd?: string): Session {
  const id = brandString<SessionId>('s-1')
  return Session.create(id, undefined, {
    version: SESSION_FORMAT_VERSION, id, createdAt: 0, isSeeded: false,
    ...cwd === undefined ? {} : { cwd },
  })
}

describe('ContextScopeRegistry', () => {
  it('returns no scoped engine when nothing matches', () => {
    const registry = new ContextScopeRegistry(fakeContext())
    registry.register({ id: 'jarvis', engine: 'v2', match: () => false })
    expect(registry.engineFor(session('/work'))).toBeUndefined()
  })

  it('matches a session and removes the scope on dispose', () => {
    const registry = new ContextScopeRegistry(fakeContext())
    const dispose = registry.register({ id: 'jarvis', engine: 'v2', match: s => s.cwd === '/jarvis' })
    expect(registry.engineFor(session('/jarvis'))).toBe('v2')
    expect(registry.engineFor(session('/other'))).toBeUndefined()

    dispose()

    expect(registry.engineFor(session('/jarvis'))).toBeUndefined()
  })

  it('prefers a higher-priority matching scope', () => {
    const registry = new ContextScopeRegistry(fakeContext())
    registry.register({ id: 'low', engine: 'legacy', priority: 1, match: () => true })
    registry.register({ id: 'high', engine: 'v2', priority: 10, match: () => true })
    expect(registry.engineFor(session())).toBe('v2')
  })

  it('contains a throwing match predicate', () => {
    const registry = new ContextScopeRegistry(fakeContext())
    registry.register({ id: 'bad', engine: 'v2', match: () => { throw new Error('no') } })
    expect(registry.engineFor(session())).toBeUndefined()
  })
})
