/** Faults found in review: run binding, late password, stale answers, and unlock. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SecureLink } from '@deepseek-ai/dsh-api-relay/link'
import { LeaseManager } from '../src/lease.ts'
import { SharingPasswordStore, SharingTriesStore } from '../src/sharing.ts'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sharing-review-'))
  dirs.push(dir)
  return dir
}
function openLink(): SecureLink {
  return { closed: new Promise<string>(() => { /* stays open */ }) } as unknown as SecureLink
}

describe('sharing review', () => {
  it('serves a lease only on the link that signed in, so a restarted stick must sign in again', () => {
    const manager = new LeaseManager({ tickMs: 0 })
    const grant = { stickId: 's', machineId: 'm', grantId: 'g' }
    const first = openLink()
    manager.create({ ...grant, runId: 'run-1', link: first, models: [] })
    expect(manager.findForGrant(grant, first)).toBeDefined()
    // The old link has not been noticed as dead yet; the new run never signed in.
    expect(manager.findForGrant(grant, openLink())).toBeUndefined()
    manager.dispose()
  })

  it('unlocks a stick after the counter file was damaged', async () => {
    const path = join(tempDir(), 'tries.json')
    writeFileSync(path, '{broken')
    const store = new SharingTriesStore({ path })
    expect(store.get('s').locked).toBe(true)
    await store.reset('s')
    expect(store.get('s').locked).toBe(false)
    expect(new SharingTriesStore({ path }).get('s').locked).toBe(false)
  })

  it('reports a password that could not be removed', async () => {
    const path = join(tempDir(), 'password.json')
    mkdirSync(path)
    await expect(new SharingPasswordStore({ path }).remove()).rejects.toThrow()
  })
})
