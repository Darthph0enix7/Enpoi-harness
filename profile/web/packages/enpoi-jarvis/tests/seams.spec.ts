/** W66 seam adapters: plugin roles use the registry and are fully disposed. */
import { expect, it } from 'vitest'
import { registerJarvisRoles } from '../src/roles.ts'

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
