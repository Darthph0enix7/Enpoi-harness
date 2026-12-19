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


it('skips an identical mirrored role entry instead of writing the profile on every boot', async () => {
  const writes: unknown[] = []
  const identical = {
    label: 'Errand',
    persona: 'You are Jarvis\'s errand runner. Perform browser and device actions the orchestrator assigns: open pages, fill forms, operate paired devices through the available peers, and bring back evidence (URLs, screenshots, exact values). Work only within the assigned errand; do not widen scope, make purchases, send messages or change account settings without an explicit instruction. Report what you did and what you observed, and say plainly when an action failed or was refused.',
    group: 'specialists',
    spawnable: true,
    origin: 'enpoi-jarvis',
  }
  const sameOrganizer = {
    label: 'Organizer',
    persona: 'You are Jarvis\'s organizer. Work on the operator\'s calendar, Tasks, rules, automations and the university feed. Read before writing; plan the exact set of changes; then apply only the events, tasks or rules the job names. Never invent courses, deadlines or meetings. When an automation is requested, save it so it can run again, and state its trigger and effect. Verify every write and report the exact objects created, changed or left untouched.',
    group: 'specialists',
    spawnable: true,
    origin: 'enpoi-jarvis',
  }
  const ctx = {
    get: (name: string) => name === 'settings' ? {
      describe: () => [{
        ns: 'enpoi-orchestration',
        revision: 1,
        value: { roles: { errand: identical, organizer: sameOrganizer, operator: { label: 'Operator', persona: 'Mine.' } } },
      }],
      mutate: async (ns: string, ops: unknown[]) => { writes.push({ ns, ops }) },
    } : undefined,
    logger: { warn: () => {} },
  }
  const dispose = await registerJarvisRoles(ctx as never)
  // Identical mirrors produce no settings write on boot.
  expect(writes).toEqual([])
  // Disposal removes only the entries this plugin owns.
  await dispose()
  const cleanup = writes.flatMap(row => row.ops)
  expect(cleanup.every(op => op.op === 'unset' && ['errand', 'organizer'].includes(String(op.path[1])))).toBe(true)
  expect(cleanup.some(op => op.path[1] === 'operator')).toBe(false)
})

it('updates a changed mirrored role entry without touching operator-owned roles', async () => {
  const writes: { ns: string; ops: readonly { path: string[]; value?: unknown }[] }[] = []
  const stale = {
    label: 'Errand', persona: 'old persona', group: 'specialists', spawnable: true, origin: 'enpoi-jarvis',
  }
  const ctx = {
    get: (name: string) => name === 'settings' ? {
      describe: () => [{
        ns: 'enpoi-orchestration',
        revision: 1,
        value: { roles: { errand: stale, operator: { label: 'Operator', persona: 'Mine.' } } },
      }],
      mutate: async (ns: string, ops: readonly { path: string[]; value?: unknown }[]) => { writes.push({ ns, ops }) },
    } : undefined,
    logger: { warn: () => {} },
  }
  const dispose = await registerJarvisRoles(ctx as never)
  expect(writes).toHaveLength(1)
  const ops = writes[0]!.ops
  expect(ops).toContainEqual(expect.objectContaining({ op: 'set', path: ['roles', 'errand'] }))
  expect(ops).toContainEqual(expect.objectContaining({ op: 'set', path: ['roles', 'organizer'] }))
  expect(ops.some(op => op.path[1] === 'operator')).toBe(false)
  await dispose()
})
