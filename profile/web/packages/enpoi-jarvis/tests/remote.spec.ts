/** The enpoiJarvis Remote namespace delegates every operator action to JarvisAdmin. */
import { expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { JarvisRemoteService } from '../src/remote.ts'
import type { JarvisAdmin } from '../src/admin.ts'

it('exposes the enpoiJarvis namespace and delegates all settings and CRUD calls', async () => {
  const calls: { method: string; args: unknown[] }[] = []
  const record = (method: string, result: unknown) => vi.fn((...args: unknown[]) => { calls.push({ method, args }); return result })
  const admin = {
    status: record('status', Promise.resolve({ enabled: true })),
    describe: record('describe', { ok: true, view: { ns: 'enpoi-jarvis', revision: 3 } }),
    mutate: record('mutate', Promise.resolve({ ok: true, view: { revision: 4 } })),
    resetPrompt: record('resetPrompt', Promise.resolve({ ok: true, view: { revision: 5 } })),
    mcpServersList: record('mcpServersList', { ok: true, servers: [] }),
    mcpServersSave: record('mcpServersSave', Promise.resolve({ ok: true, revision: 5, servers: [] })),
    mcpServersRemove: record('mcpServersRemove', Promise.resolve({ ok: true, revision: 6, servers: [] })),
    mcpServersSetEnabled: record('mcpServersSetEnabled', Promise.resolve({ ok: true, revision: 7, servers: [] })),
    skillsList: record('skillsList', { ok: true, dir: '/s', skills: [] }),
    skillsRead: record('skillsRead', { ok: true, skill: { name: 'a', content: 'b' } }),
    skillsCreate: record('skillsCreate', { ok: true, skill: { name: 'a', content: 'b' } }),
    skillsDelete: record('skillsDelete', { ok: true, name: 'a' }),
    toolsList: record('toolsList', { ok: true, dir: '/t', tools: [], errors: [] }),
    toolsRead: record('toolsRead', { ok: true, detail: { tool: {}, files: [] } }),
    toolsCreate: record('toolsCreate', { ok: true, tool: {} }),
    toolsRemove: record('toolsRemove', { ok: true, id: 'x' }),
    memoryStatus: record('memoryStatus', { path: '/m', sizeBytes: 1, facts: 0, codingStore: '/c', searchOtherStores: false }),
    memorySearch: record('memorySearch', { ok: true, facts: [] }),
    memoryRescind: record('memoryRescind', { ok: true, factId: 'f' }),
    credentialRefs: record('credentialRefs', Promise.resolve({ ok: true, refs: [] })),
  } as unknown as JarvisAdmin
  const ctx = new Context()
  try {
    const service = new JarvisRemoteService(ctx, admin)
    expect(service.name).toBe('enpoiJarvis')
    await service.status()
    service.describe()
    await service.mutate([{ op: 'set', path: ['debug'], value: false }], 3)
    await service.resetPrompt(4)
    service.mcpServersList()
    await service.mcpServersSave({ server: { name: 'x', url: 'http://h/m', command: '', args: [], headers: {}, enabled: true } })
    await service.mcpServersRemove({ name: 'x' })
    await service.mcpServersSetEnabled({ name: 'x', enabled: false })
    service.skillsList()
    service.skillsRead('a')
    service.skillsCreate({ name: 'a', content: 'b' })
    service.skillsDelete('a')
    service.toolsList()
    service.toolsRead('x')
    service.toolsCreate({ id: 'x', description: 'd', command: 'true' })
    service.toolsRemove('x')
    service.memoryStatus()
    service.memorySearch({ query: 'q', limit: 5 })
    service.memoryRescind({ factId: 'f' })
    await service.credentialRefs()
    expect(calls.map(row => row.method)).toEqual([
      'status', 'describe', 'mutate', 'resetPrompt', 'mcpServersList', 'mcpServersSave', 'mcpServersRemove',
      'mcpServersSetEnabled', 'skillsList', 'skillsRead', 'skillsCreate', 'skillsDelete', 'toolsList', 'toolsRead',
      'toolsCreate', 'toolsRemove', 'memoryStatus', 'memorySearch', 'memoryRescind', 'credentialRefs',
    ])
    expect(calls.find(row => row.method === 'mutate')?.args).toEqual([[{ op: 'set', path: ['debug'], value: false }], 3])
    expect(calls.find(row => row.method === 'memorySearch')?.args).toEqual([{ query: 'q', limit: 5 }])
  } finally {
    await ctx.fiber.dispose()
  }
})
