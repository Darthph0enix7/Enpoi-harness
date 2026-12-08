/** Owner-facing `peerShare` toggle shares the peer host's durable share store. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { PeerSessionShareStore } from '../src/share-store.ts'
import { PeerShareService } from '../src/share-service.ts'

const roots: string[] = []
const contexts: Context[] = []

afterEach(() => {
  for (const ctx of contexts.splice(0)) void ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function mount(): { service: PeerShareService; store: PeerSessionShareStore } {
  const root = mkdtempSync(join(tmpdir(), 'peer-share-'))
  roots.push(root)
  const store = new PeerSessionShareStore(join(root, 'peer-shared-sessions.json'))
  const ctx = new Context()
  contexts.push(ctx)
  return { service: new PeerShareService(ctx, store), store }
}

describe('peerShare owner toggle', () => {
  it('sets, lists, and clears a Session share flag', async () => {
    const { service, store } = mount()
    expect(service.list().sessions).toEqual([])
    await expect(service.set({ sessionId: 's-1', shared: true })).resolves.toEqual({ sessionId: 's-1', shared: true })
    expect(store.has('s-1' as never)).toBe(true)
    expect(service.list().sessions).toEqual(['s-1'])
    await service.set({ sessionId: 's-1', shared: false })
    expect(service.list().sessions).toEqual([])
  })

  it('refuses a malformed request', async () => {
    const { service } = mount()
    await expect(service.set({ sessionId: '', shared: true })).rejects.toMatchObject({ code: 'gateway/bad-request' })
    await expect(service.set({ sessionId: 's-1' } as never)).rejects.toMatchObject({ code: 'gateway/bad-request' })
  })
})
