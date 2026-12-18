/** W66 seam adapters: plugin roles use the registry and are fully disposed. */
import { expect, it } from 'vitest'
import { registerJarvisRoles, type JarvisOwnedRole } from '../src/roles.ts'

it('registers errand and organizer through ctx.subagentRoles and disposes both', async () => {
  const registered: { id: string; source: string }[] = []
  const disposed: string[] = []
  const ctx = {
    get: (name: string) => name === 'subagentRoles' ? {
      register: (descriptor: { id: string; source: string }) => {
        registered.push(descriptor)
        return () => { disposed.push(descriptor.id) }
      },
    } : undefined,
    logger: { warn: () => {} },
  }
  const dispose = await registerJarvisRoles(ctx as never)
  expect(registered.map(row => row.id).sort()).toEqual(['errand', 'organizer'])
  expect(registered.every(row => row.source === 'jarvis')).toBe(true)
  await dispose()
  expect(disposed.sort()).toEqual(['errand', 'organizer'])
})

it('registers runtime owned roles with route/tools/mcp/skills and re-registers cleanly', async () => {
  const registered: Record<string, unknown>[] = []
  const disposed: string[] = []
  const ctx = {
    get: (name: string) => name === 'subagentRoles' ? {
      register: (descriptor: Record<string, unknown>) => {
        registered.push(descriptor)
        return () => { disposed.push(String(descriptor.id)) }
      },
    } : undefined,
    logger: { warn: () => {} },
  }
  const roles: JarvisOwnedRole[] = [
    { id: 'errand', label: 'Errand', persona: 'Run errands.', route: 'e2e/free-a', tools: ['read', 'bash'], mcp: ['jarvis-hub'], skills: ['harness-authoring'], groups: ['specialists'], spawnable: true },
    { id: 'scout', label: 'Scout', persona: 'Read the page.', route: 'inherit', tools: ['read'], mcp: [], skills: [], groups: ['specialists'], spawnable: true },
  ]
  const dispose = await registerJarvisRoles(ctx as never, roles, { scout: 'e2e/free-b' })
  expect(registered.map(row => row.id)).toEqual(['errand', 'scout'])
  expect(registered.every(row => row.source === 'jarvis')).toBe(true)
  expect(registered[0]).toMatchObject({ route: { provider: 'e2e', model: 'free-a' }, tools: { available: ['read', 'bash'] }, mcp: ['jarvis-hub'], skills: ['harness-authoring'] })
  expect(registered[1]).toMatchObject({ route: { provider: 'e2e', model: 'free-b' } })
  expect(registered[1]?.mcp).toBeUndefined()
  await dispose()
  expect(disposed.sort()).toEqual(['errand', 'scout'])
})
