import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { Session, SESSION_FORMAT_VERSION, type SessionId } from '@deepseek-ai/dsh-session'
import McpScopeService from '@deepseek-ai/dsh-mcp-scopes'

function session(id: string, cwd: string): Session {
  const sessionId = brandString<SessionId>(id)
  return Session.create(sessionId, undefined, {
    version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 0, isSeeded: false, cwd,
  })
}

async function mounted(): Promise<{ ctx: Context; sessions: Session[] }> {
  const sessions = [session('s-jarvis', '/jarvis'), session('s-other', '/other')]
  const ctx = new Context()
  ctx.provide('sessions', {
    list: () => sessions,
    get: (id: string) => sessions.find(candidate => String(candidate.id) === id),
  } as never)
  ctx.provide('credentials', {
    resolve: async (ref: unknown) => ref === 'cred:hub' ? { value: 'Bearer secret' } : undefined,
  } as never)
  await ctx.plugin(McpScopeService)
  return { ctx, sessions }
}

describe('McpScopeService', () => {
  it('merges literal and credential-reference headers for a matching session', async () => {
    const { ctx } = await mounted()
    ctx.mcpScopes.registerHeaders({
      id: 'hub',
      server: 'jarvis-hub',
      match: scope => scope.cwd === '/jarvis',
      headers: session => ({ 'x-job': 'job-1', authorization: { credential: 'cred:hub' }, 'x-cwd': session?.cwd ?? '' }),
    })

    await expect(ctx.mcpScopes.headersFor('s-jarvis', 'jarvis-hub')).resolves.toEqual({
      'x-job': 'job-1', authorization: 'Bearer secret', 'x-cwd': '/jarvis',
    })
    await expect(ctx.mcpScopes.headersFor('s-other', 'jarvis-hub')).resolves.toBeUndefined()
    await expect(ctx.mcpScopes.headersFor('s-jarvis', 'other-server')).resolves.toBeUndefined()
  })

  it('drops a credential header when the reference does not resolve', async () => {
    const { ctx } = await mounted()
    ctx.mcpScopes.registerHeaders({
      id: 'hub', server: 'jarvis-hub', headers: () => ({ authorization: { credential: 'cred:missing' } }),
    })

    await expect(ctx.mcpScopes.headersFor('s-jarvis', 'jarvis-hub')).resolves.toBeUndefined()
  })

  it('removes a header contribution on disposal', async () => {
    const { ctx } = await mounted()
    const dispose = ctx.mcpScopes.registerHeaders({ id: 'hub', server: 'jarvis-hub', headers: () => ({ 'x-a': '1' }) })
    dispose()
    await expect(ctx.mcpScopes.headersFor('s-jarvis', 'jarvis-hub')).resolves.toBeUndefined()
  })

  it('mounts a scoped server only while a matching session is alive', async () => {
    const { ctx } = await mounted()
    const unmount = vi.fn()
    const register = vi.fn(() => unmount)
    ctx.provide('mcpManager', { register } as never)

    const dispose = ctx.mcpScopes.mountScoped({
      id: 'hub', name: 'jarvis-hub', entry: { url: 'http://127.0.0.1:7700/mcp' },
      match: scope => scope.cwd === '/jarvis',
    })

    expect(register).toHaveBeenCalledTimes(1)
    expect(register).toHaveBeenCalledWith('jarvis-hub', { url: 'http://127.0.0.1:7700/mcp' })
    dispose()
    expect(unmount).toHaveBeenCalledTimes(1)
  })

  it('does not mount a scoped server when no session matches', async () => {
    const { ctx } = await mounted()
    const register = vi.fn(() => vi.fn())
    ctx.provide('mcpManager', { register } as never)

    const dispose = ctx.mcpScopes.mountScoped({
      id: 'hub', name: 'jarvis-hub', entry: {}, match: () => false,
    })

    expect(register).not.toHaveBeenCalled()
    dispose()
  })

  it('refreshes registered tool rosters by server name and contains failures', async () => {
    const { ctx } = await mounted()
    let hubCalls = 0
    const disposeHub = ctx.mcpScopes.registerRefresher('jarvis-hub', async () => { hubCalls += 1 })
    let browserCalls = 0
    ctx.mcpScopes.registerRefresher('browser', () => { throw new Error('boom') })
    ctx.mcpScopes.registerRefresher('browser', () => { browserCalls += 1 })

    await ctx.mcpScopes.refreshTools('jarvis-hub')
    expect(hubCalls).toBe(1)
    expect(browserCalls).toBe(0)

    await ctx.mcpScopes.refreshTools()
    expect(hubCalls).toBe(2)
    expect(browserCalls).toBe(1)

    disposeHub()
    await ctx.mcpScopes.refreshTools('jarvis-hub')
    expect(hubCalls).toBe(2)
  })
})
