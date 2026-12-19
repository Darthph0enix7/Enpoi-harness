/** Real profile patch behavior and reference lifetime. */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { parse } from 'yaml'
import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import { configurationFixture as fixture } from './configuration-fixture.ts'
import { normalizeImportedSection } from '../src/index.ts'

it('persists a model edit, updates the real consumer without remounting, and restores it at restart', async () => {
  const { ctx, profile, start } = await fixture()
  const consumer = ctx.agentDefaultModel
  const fiber = [...ctx.loader.entries()].find(entry => entry.options.id === 'default-model')!.fiber
  await ctx.settings.mutate('default-model', [{ op: 'set', path: ['model'], value: 'changed' }])
  expect([...ctx.loader.entries()].find(entry => entry.options.id === 'default-model')!.fiber === fiber).toBe(true)
  expect(consumer.currentSelection()).toEqual({ provider: 'test', model: 'changed' })
  expect(parse(readFileSync(profile.patchPath, 'utf8'))).toContainEqual({ id: 'default-model', name: 'cordis:model', config: { provider: 'test', model: 'changed' } })
  await ctx.fiber.dispose()
  const restored = await start()
  expect(restored.agentDefaultModel.currentSelection()).toEqual({ provider: 'test', model: 'changed' })
})

it('keeps a shipped-route removal across a later rewrite of the same entry and a restart', async () => {
  const { ctx, profile, start } = await fixture({
    schema: z.object({
      ordinary: z.string().required(),
      disabled: z.boolean().default(false).volatile(),
      count: z.number().min(1).default(2).volatile(),
    }),
  })
  // The Models page's shipped-route removal: the route's own namespace flag.
  await ctx.settings.mutate('first', [{ op: 'set', path: ['disabled'], value: true }])
  expect(ctx.settings.describe().find(row => row.ns === 'first')!.value).toMatchObject({ disabled: true })
  // The later rewrite: an unrelated volatile edit on the same entry.
  await ctx.settings.update('first', { count: 7 })
  const rows = parse(readFileSync(profile.patchPath, 'utf8')) as Array<{ id?: string; config?: Record<string, unknown> }>
  expect(rows.findLast(row => row.id === 'first')?.config).toMatchObject({ disabled: true, count: 7 })
  // A sibling entry is untouched by the removal.
  expect(ctx.settings.describe().find(row => row.ns === 'second')!.value).toMatchObject({ disabled: false })
  await ctx.fiber.dispose()
  const restored = await start()
  expect(restored.settings.describe().find(row => row.ns === 'first')!.value).toMatchObject({ disabled: true, count: 7 })
})

it('drops a retired chain the live row carries when a settings write merges it', async () => {
  const { ctx, profile, start } = await fixture()
  await ctx.fiber.dispose()
  // A previous model pick left the retired group in the live seat row.
  writeFileSync(profile.patchPath, JSON.stringify([
    { id: 'default-model', name: 'cordis:model', config: { provider: 'test', model: 'original', chain: 'free' } },
  ]))
  const restored = await start()
  restored.provide('modelChains', {
    resolve: (id: string) => id === 'stable' ? { id, links: [{ provider: 'p', model: 'm' }] } : undefined,
  })
  expect(restored.agentDefaultModel.currentSelection()).toMatchObject({ chain: 'free' })
  await restored.settings.update('default-model', { model: 'changed' })
  expect(restored.agentDefaultModel.currentSelection()).toEqual({ provider: 'test', model: 'changed' })
  expect(readFileSync(profile.patchPath, 'utf8')).not.toContain('chain')
  await restored.settings.update('default-model', { chain: 'stable' })
  expect(restored.agentDefaultModel.currentSelection()).toEqual({ provider: 'test', model: 'changed', chain: 'stable' })
  expect(readFileSync(profile.patchPath, 'utf8')).toContain('chain: stable')
})

it('defers a boot-time write to an active sibling entry until readiness so apply never waits on a reload', async () => {
  // Hang shape: during boot a plugin's apply writes settings for another
  // entry that is already ACTIVE. Applying that write live reloads the
  // profile while the Loader is still waiting on the writer's own apply.
  const order: string[] = []
  const { ctx, profile, commitReady } = await fixture({
    appReady: 'pending',
    hmr: false,
    apply: async (context: Context) => {
      order.push('apply-start')
      // Must resolve immediately: the write is queued for readiness, not
      // awaited through a live profile update during boot.
      await context.settings.mutate('second', [{ op: 'set', path: ['count'], value: 9 }])
      order.push('apply-end')
    },
  })
  // Both probe entries write from inside their apply and both resolve while readiness is pending.
  expect(order.filter(step => step === 'apply-end')).toHaveLength(order.filter(step => step === 'apply-start').length)
  expect(order.at(-1)).toBe('apply-end')
  const countOf = (ns: string) => (ctx.settings.describe().find(row => row.ns === ns)!.value as { count: number }).count
  // Nothing landed during boot.
  expect(countOf('second')).toBe(2)
  expect(parse(readFileSync(profile.patchPath, 'utf8'))).not.toContainEqual(
    expect.objectContaining({ id: 'second', config: expect.objectContaining({ count: 9 }) }),
  )
  commitReady()
  await vi.waitFor(() => { expect(countOf('second')).toBe(9) })
  const rows = parse(readFileSync(profile.patchPath, 'utf8')) as Array<{ id?: string; config?: Record<string, unknown> }>
  expect(rows.find(row => row.id === 'second')?.config).toMatchObject({ count: 9 })
})

it('applies a plugin\'s own settings write from inside its apply without deadlocking', async () => {
  const { ctx, profile } = await fixture({
    apply: async (context: Context, config: unknown) => {
      const id = (config as { ordinary: string }).ordinary === 'fixed' ? 'first' : 'second'
      await context.settings.mutate(id, [{ op: 'set', path: ['count'], value: id === 'first' ? 5 : 6 }])
    },
  })
  // The apply resolved, and the queued write lands after the fiber settles.
  const deadline = Date.now() + 5000
  const row = (ns: string) => ctx.settings.describe().find(candidate => candidate.ns === ns)!.value as { count: number }
  while (Date.now() < deadline && (row('first').count !== 5 || row('second').count !== 6)) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  expect(row('first').count).toBe(5)
  expect(row('second').count).toBe(6)
  const rows = parse(readFileSync(profile.patchPath, 'utf8')) as Array<{ id?: string; config?: Record<string, unknown> }>
  expect(rows.find(row => row.id === 'first')?.config).toMatchObject({ ordinary: 'fixed', count: 5 })
})

it('isolates instances, hides ordinary fields, rejects invalid edits, and redacts secrets', async () => {
  const { ctx, profile } = await fixture()
  const before = readFileSync(profile.patchPath, 'utf8')
  const first = ctx.settings.describe({ redactSecrets: true }).find(row => row.ns === 'first')!
  expect(first.value).toEqual({ count: 2, list: [] })
  expect(first.secrets).toContainEqual({ path: ['token'], set: true })
  expect(JSON.stringify(first)).not.toContain('private')
  await expect(ctx.settings.update('first', { count: 0 })).rejects.toThrow()
  await expect(ctx.settings.update('first', { ordinary: 'changed' })).rejects.toThrow('not volatile')
  expect(readFileSync(profile.patchPath, 'utf8')).toBe(before)
  await ctx.settings.update('first', { count: 5 })
  expect(ctx.settings.describe({ redactSecrets: true }).find(row => row.ns === 'first')!.value).toEqual({ count: 5, list: [] })
  expect(ctx.settings.describe({ redactSecrets: true }).find(row => row.ns === 'second')!.value).toEqual({ count: 2, list: [] })
  await ctx.settings.mutate('first', [{ op: 'unset', path: ['count'] }])
  expect(ctx.settings.describe({ redactSecrets: true }).find(row => row.ns === 'first')!.value).toEqual({ count: 2, list: [] })
})

it('lists a home-overlay row the profile owns no patch row for', async () => {
  const { ctx, home, start } = await fixture()
  await ctx.fiber.dispose()
  writeFileSync(join(home, 'cordis.patch.yml'), JSON.stringify([{ insert: [
    { id: 'home-only', name: 'cordis:probe', config: { ordinary: 'home' } },
  ] }]))
  const restored = await start()
  const view = restored.settings.describe().find(row => row.ns === 'home-only')
  expect(view?.value).toMatchObject({ count: 2 })
  expect(view?.base).toEqual({})
})

it('composes one inherited row when the profile repeats an entry id', async () => {
  const { ctx, profile, start } = await fixture()
  await ctx.fiber.dispose()
  writeFileSync(profile.patchPath, JSON.stringify([{ insert: [
    { id: 'dup', name: 'cordis:probe', config: { ordinary: 'fixed' } },
    { id: 'dup', name: 'cordis:probe', config: { ordinary: 'fixed', count: 5 } },
  ] }]))
  const restored = await start()
  expect(restored.settings.describe().find(row => row.ns === 'first')?.value).toMatchObject({ count: 2, list: [] })
})

it('serves both redaction modes from one cached generation', async () => {
  const { ctx } = await fixture()
  const raw = ctx.settings.describe().find(row => row.ns === 'first')!
  const redacted = ctx.settings.describe({ redactSecrets: true }).find(row => row.ns === 'first')!
  expect(raw.value).toMatchObject({ count: 2, token: 'private' })
  expect(redacted.value).toMatchObject({ count: 2 })
  expect(redacted.secrets).toContainEqual({ path: ['token'], set: true })
  expect(JSON.stringify(redacted)).not.toContain('private')
  expect((raw as { secrets?: unknown }).secrets).toBeUndefined()
})

it('refuses an edit shadowed by a higher home layer', async () => {
  const { ctx, home, profile } = await fixture()
  writeFileSync(join(home, 'cordis.patch.yml'), JSON.stringify([{ id: 'default-model', config: { provider: 'test', model: 'home' } }]))
  const before = readFileSync(profile.patchPath, 'utf8')
  await expect(ctx.settings.update('default-model', { model: 'profile' })).rejects.toThrow('overridden')
  expect(readFileSync(profile.patchPath, 'utf8')).toBe(before)
  expect(ctx.agentDefaultModel.currentSelection().model).toBe('home')
}, 15_000)

it('reads current overlay files for edits in a startup-only profile', async () => {
  const { ctx, profile, overlayPath } = await fixture({ hmr: false, overlay: '[]\n' })
  writeFileSync(overlayPath, JSON.stringify([{ id: 'default-model', config: { provider: 'test', model: 'overlay' } }]))
  const before = readFileSync(profile.patchPath, 'utf8')
  await expect(ctx.settings.update('default-model', { model: 'profile' })).rejects.toThrow('overridden')
  expect(readFileSync(profile.patchPath, 'utf8')).toBe(before)
  expect(ctx.agentDefaultModel.currentSelection().model).toBe('overlay')
  rmSync(overlayPath)
  await expect(ctx.settings.update('default-model', { model: 'profile' })).rejects.toThrow(`failed to read overlay ${overlayPath}`)
  expect(readFileSync(profile.patchPath, 'utf8')).toBe(before)
  expect(ctx.agentDefaultModel.currentSelection().model).toBe('overlay')
}, 15_000)

it('serializes concurrent writes and refuses stale revisions after external changes', async () => {
  const { ctx, profile } = await fixture()
  const revision = ctx.settings.describe().find(row => row.ns === 'first')!.revision
  const writes = await Promise.allSettled([
    ctx.settings.update('first', { count: 7 }, revision),
    ctx.settings.update('first', { count: 8 }, revision),
  ])
  expect(writes.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  expect(writes.filter(result => result.status === 'rejected')).toHaveLength(1)
  const before = ctx.settings.describe().find(row => row.ns === 'first')!.revision
  writeFileSync(profile.patchPath, JSON.stringify([{ id: 'first', config: { ordinary: 'fixed', count: 9 } }]))
  await expect(ctx.settings.update('first', { count: 10 }, before)).rejects.toThrow('changed since it was read')
  expect(ctx.settings.describe().find(row => row.ns === 'first')!.value).toEqual({ count: 9, list: [] })
})

it('preserves configuration expressions while editing a different live field', async () => {
  const { ctx, profile, start } = await fixture()
  writeFileSync(profile.patchPath, '- id: first\n  config:\n    ordinary: !!js "\'expression-value\'"\n    count: 3\n- id: second\n  config:\n    ordinary: !!js "\'untouched-expression\'"\n')
  await ctx.settings.update('first', { count: 4 })
  const saved = readFileSync(profile.patchPath, 'utf8')
  expect(saved).toContain('!!js')
  expect(saved).toContain('expression-value')
  await ctx.fiber.dispose()
  const restored = await start()
  const entry = [...restored.loader.entries()].find(row => row.options.id === 'first')!
  expect((entry.fiber!.effectiveConfig as { ordinary: string }).ordinary).toBe('expression-value')
  const second = [...restored.loader.entries()].find(entry => entry.options.id === 'second')!
  expect((second.fiber!.effectiveConfig as { ordinary: string }).ordinary).toBe('untouched-expression')
  expect(restored.settings.describe().find(row => row.ns === 'first')!.value).toEqual({ count: 4, list: [] })
})

it('edits array elements and appends without replacing redacted secrets', async () => {
  const { ctx } = await fixture()
  await ctx.settings.update('first', { list: [{ name: 'first', token: 'hidden' }] })
  await ctx.settings.mutate('first', [
    { op: 'set', path: ['list', '0', 'name'], value: 'renamed' },
    { op: 'set', path: ['list', '1'], value: { name: 'second' } },
  ])
  expect(ctx.settings.describe().find(row => row.ns === 'first')!.value).toMatchObject({ list: [{ name: 'renamed', token: 'hidden' }, { name: 'second' }] })
  await ctx.settings.mutate('first', [{ op: 'unset', path: ['list', '1'] }])
  expect(ctx.settings.describe({ redactSecrets: true }).find(row => row.ns === 'first')!.value).toMatchObject({ list: [{ name: 'renamed' }] })
  await expect(ctx.settings.mutate('first', [{ op: 'unset', path: ['ordinary'] }])).rejects.toThrow('not volatile')
})

it('resets a whole form without losing ordinary fields or pinning inherited defaults', async () => {
  const { ctx, profile } = await fixture({ hmr: false })
  await ctx.settings.update('first', { count: 7, list: [{ name: 'custom' }] })
  await ctx.settings.replace('first', {})
  expect(ctx.settings.describe().find(row => row.ns === 'first')!.value).toEqual({ count: 2, token: 'private', list: [] })
  expect(parse(readFileSync(profile.patchPath, 'utf8'))).toEqual([])
  await ctx.settings.update('first', { count: 9 })
  await ctx.settings.mutate('first', [{ op: 'unset', path: [] }])
  expect(parse(readFileSync(profile.patchPath, 'utf8'))).toEqual([])
})

it('rejects non-JSON inputs and invalid array paths without changing the patch', async () => {
  const { ctx, profile } = await fixture({ hmr: false })
  const before = readFileSync(profile.patchPath, 'utf8')
  const circular: unknown[] = []; circular.push(circular)
  const object: Record<string, unknown> = {}; object.self = object
  const custom = Object.create({ constructor: undefined }) as object
  for (const value of [NaN, Infinity, 1n, Symbol('value'), () => {}, new Date(), custom, circular, object, [undefined]]) {
    await expect(ctx.settings.update('first', { count: value })).rejects.toThrow('Config')
  }
  expect(readFileSync(profile.patchPath, 'utf8')).toBe(before)
  await ctx.settings.update('first', { list: [{ name: 'one' }], count: undefined })
  for (const path of [['list', '-1'], ['list', '2'], ['list', '1', 'name']]) {
    await expect(ctx.settings.mutate('first', [{ op: 'set', path, value: 'x' }])).rejects.toThrow('out of range')
  }
  await expect(ctx.settings.mutate('first', [{ op: 'unset', path: ['list', '1'] }])).rejects.toThrow('out of range')
  await expect(ctx.settings.mutate('first', [{ op: 'set', path: [], value: [] }])).rejects.toThrow('plain object')
})

it('refuses missing entries and ordinary-only plugin forms', async () => {
  const { ctx } = await fixture({ hmr: false })
  await expect(ctx.settings.update('missing', {})).rejects.toThrow('No configurable')
  await expect(ctx.settings.update('config-editor', {})).rejects.toThrow('No configurable')
  const entry = ctx.configEditor.entries().find(entry => entry.options.id === 'first')!
  await entry.update({ disabled: true })
  await expect(ctx.configEditor.edit(entry, () => ({}))).rejects.toThrow()
})

it('edits and resets nested fields while retaining ordinary siblings', async () => {
  const schema = z.object({ ordinary: z.string(), nested: z.object({ fixed: z.string().default('fixed'), live: z.number().default(3).volatile() }), count: z.number().default(2).volatile() })
  const { ctx } = await fixture({ schema, hmr: false })
  await ctx.settings.update('first', { nested: { live: 8 }, count: 7 })
  expect(ctx.settings.describe().find(row => row.ns === 'first')!.value).toEqual({ nested: { live: 8 }, count: 7 })
  await expect(ctx.settings.update('first', { nested: { fixed: 'different' } })).rejects.toThrow('not volatile')
  await ctx.settings.update('first', { count: undefined })
  expect(ctx.settings.describe().find(row => row.ns === 'first')!.value).toMatchObject({ count: 7 })
  await ctx.settings.replace('first', {})
  expect(ctx.settings.describe().find(row => row.ns === 'first')!.value).toEqual({ nested: { live: 3 }, count: 2 })
})

it('resets a volatile root and rejects editing ordinary-only schemas', async () => {
  const { ctx } = await fixture({ schema: z.object({ ordinary: z.string(), count: z.number().default(2) }).volatile(), hmr: false })
  await ctx.settings.update('first', { count: 9 })
  await ctx.settings.replace('first', {})
  expect(ctx.settings.describe().find(row => row.ns === 'first')!.value).toMatchObject({ ordinary: 'fixed', count: 2 })
  const ordinary = await fixture({ schema: z.object({ ordinary: z.string() }), hmr: false })
  await expect(ordinary.ctx.settings.update('first', {})).rejects.toThrow('no volatile fields')
})

it('restores the profile patch when a plugin rejects activation after validation', async () => {
  const { ctx, profile } = await fixture({ hmr: false, apply: (_ctx, config) => {
    if ((config as { ordinary: string }).ordinary === 'rejected') throw new Error('activation refused')
  } })
  const entry = ctx.configEditor.entries().find(entry => entry.options.id === 'first')!
  const before = readFileSync(profile.patchPath, 'utf8')
  await expect(ctx.configEditor.edit(entry, raw => ({ ...raw, ordinary: 'rejected' }))).rejects.toThrow()
  expect(readFileSync(profile.patchPath, 'utf8')).toBe(before)
  expect(ctx.settings.describe().find(row => row.ns === 'first')!.value).toMatchObject({ count: 2 })
})

it('reconciles outside the writer lock so a plugin apply can persist settings', async () => {
  // The boot seed writes settings, and the reconcile it triggers can restart a
  // plugin whose apply writes settings again. If the reconcile ran under the
  // profile writer lock, that inner write would nest inside the outer edit.
  let innerWrites = 0
  const writes: string[] = []
  const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    writes.push(String(chunk))
    return true
  })
  try {
    const { ctx } = await fixture({ hmr: false, apply: (pluginCtx, config) => {
      if ((config as { ordinary?: string }).ordinary !== 'nested-trigger') return
      if (innerWrites > 0) return
      innerWrites += 1
      const settings = pluginCtx.get('settings') as { update: (ns: string, patch: object) => Promise<void> } | undefined
      void settings?.update('second', { count: 7 })
    } })
    const entry = ctx.configEditor.entries().find(row => row.options.id === 'first')!
    await ctx.configEditor.edit(entry, raw => ({ ...raw, ordinary: 'nested-trigger' }))
    await vi.waitFor(() => {
      expect(ctx.settings.describe().find(row => row.ns === 'second')!.value).toMatchObject({ count: 7 })
    })
  } finally { spy.mockRestore() }
  expect(writes.filter(line => line.includes('acquired again inside its own lock operation'))).toHaveLength(0)
})

it('invalidates removed forms once and rejects writes held across entry removal', async () => {
  const { ctx } = await fixture({ hmr: false })
  const original = ctx.settings.describe().find(row => row.ns === 'first')!
  const updates: Array<[string, number]> = []
  ctx.on('settings/document-updated', (ns, revision) => { updates.push([ns, revision]) })
  const entry = ctx.configEditor.entries().find(entry => entry.options.id === 'first')!
  entry.parent.remove(entry.options.id)
  expect(ctx.settings.describe().some(row => row.ns === 'first')).toBe(false)
  ctx.settings.describe()
  expect(updates.filter(([ns]) => ns === 'first')).toEqual([['first', original.revision + 1]])
  await expect(ctx.configEditor.edit(entry, raw => raw)).rejects.toThrow('no longer available')
})

it('restores inherited array elements and preserves metadata during a full reset', async () => {
  const { ctx, profile, start } = await fixture({ hmr: false })
  await ctx.fiber.dispose()
  writeFileSync(profile.patchPath, '- id: first\n  name: cordis:probe\n  disabled: false\n  config:\n    ordinary: fixed\n    token: private\n    count: 8\n- id: second\n  disabled: false\n')
  // The row is applied at boot: a live no-op reset is short-circuited before
  // the profile reload, so it intentionally leaves out-of-band edits alone.
  const restored = await start()
  await restored.settings.replace('first', {})
  expect(parse(readFileSync(profile.patchPath, 'utf8'))).toEqual([
    { id: 'first', name: 'cordis:probe', disabled: false }, { id: 'second', disabled: false },
  ])
  await restored.settings.mutate('first', [{ op: 'set', path: ['list', '0'], value: { name: 'one' } }])
  await restored.settings.mutate('first', [{ op: 'unset', path: ['list', '0', 'token'] }])
  expect(restored.settings.describe().find(row => row.ns === 'first')!.value).toMatchObject({ list: [{ name: 'one' }] })
  await expect(restored.settings.update('first', [])).rejects.toThrow('non-plain root')
})

it('resolves group-owned entries and preserves defaults for an entry without raw config', async () => {
  const { ctx, profile } = await fixture({ hmr: false, schema: z.object({ count: z.number().default(2).volatile() }) })
  writeFileSync(profile.patchPath, JSON.stringify([{ insert: [
    { id: 'group', name: 'cordis:group', group: true, config: [{ id: 'nested', name: 'cordis:probe' }] },
    { id: 'unconfigured', name: 'cordis:probe' },
  ] }]))
  await ctx.settings.update('first', { count: 3 })
  expect(ctx.settings.describe().some(row => row.ns === 'nested')).toBe(true)
  await ctx.settings.update('unconfigured', { count: 4 })
  await ctx.settings.replace('unconfigured', {})
  expect(ctx.settings.describe().find(row => row.ns === 'unconfigured')!.value).toEqual({ count: 2 })
  await ctx.settings.mutate('unconfigured', [{ op: 'unset', path: [] }])
})

it('refuses an entry removed by an external bundle edit before commit', async () => {
  const { ctx, profile } = await fixture({ hmr: false })
  const entry = ctx.configEditor.entries().find(row => row.options.id === 'first')!
  const path = join(profile.dir, 'node_modules', 'test-bundle', 'cordis.patch.yml')
  const document = JSON.parse(readFileSync(path, 'utf8')) as Array<{ insert: Array<{ id: string }> }>
  document[0]!.insert = document[0]!.insert.filter(row => row.id !== 'first')
  writeFileSync(path, JSON.stringify(document))
  await expect(ctx.configEditor.edit(entry, raw => ({ ...raw, ordinary: 'changed' }))).rejects.toThrow('changed during reload')
})

it('refuses an entry disabled after a form was read', async () => {
  const { ctx, profile } = await fixture({ hmr: false })
  const entry = ctx.configEditor.entries().find(row => row.options.id === 'first')!
  writeFileSync(profile.patchPath, '- id: first\n  disabled: true\n')
  await expect(ctx.settings.update('first', { count: 8 })).rejects.toThrow('no longer configurable')
  expect(ctx.settings.describe().some(row => row.ns === 'first')).toBe(false)
  await expect(ctx.configEditor.edit(entry, raw => ({ ...raw, ordinary: 'changed' }))).rejects.toThrow('no longer active')
})

it('edits schema-default array rows without dropping secrets and removes rows instead of restoring them', async () => {
  const schema = z.object({
    ordinary: z.string(),
    rows: z.array(z.object({ name: z.string(), token: z.string().role('secret') }))
      .default([{ name: 'default', token: 'private-default' }]).volatile(),
  })
  const { ctx } = await fixture({ schema, hmr: false })
  await ctx.settings.mutate('first', [{ op: 'set', path: ['rows', '0', 'name'], value: 'edited' }])
  expect(ctx.settings.describe().find(row => row.ns === 'first')!.value).toEqual({ rows: [{ name: 'edited', token: 'private-default' }] })
  await ctx.settings.mutate('first', [{ op: 'unset', path: ['rows', '0'] }])
  expect(ctx.settings.describe().find(row => row.ns === 'first')!.value).toEqual({ rows: [] })
})

it('edits dictionary keys and creates optional live containers', async () => {
  const { ctx } = await fixture({ hmr: false, schema: z.object({
    bag: z.any().volatile(), providers: z.dict(z.object({ endpoint: z.string() })).volatile(),
  }) })
  await ctx.settings.mutate('first', [
    { op: 'set', path: ['bag', 'key'], value: 'value' },
    { op: 'set', path: ['providers', 'one', 'endpoint'], value: 'https://example.test' },
  ])
  expect(ctx.settings.describe().find(row => row.ns === 'first')!.value).toEqual({
    bag: { key: 'value' }, providers: { one: { endpoint: 'https://example.test' } },
  })
  await ctx.settings.mutate('first', [{ op: 'unset', path: ['bag', 'missing', 'nested', 'key'] }])
  const ordinary = await fixture({ schema: z.object({ ordinary: z.string() }), hmr: false })
  expect(ordinary.ctx.settings.describe().some(row => row.ns === 'first')).toBe(false)
})

it('restores an inherited secret without returning it to remote forms', async () => {
  const { ctx } = await fixture({ hmr: false })
  await ctx.settings.update('first', { token: 'changed' })
  await ctx.settings.mutate('first', [{ op: 'unset', path: ['token'] }])
  expect(ctx.settings.describe().find(row => row.ns === 'first')!.value).toMatchObject({ token: 'private' })
  expect(JSON.stringify(ctx.settings.describe({ redactSecrets: true }))).not.toContain('private')
})

it('does not publish a queued form refresh after disposal', async () => {
  const { ctx } = await fixture({ hmr: false })
  ctx.settings.describe()
  const entries = ctx.configEditor.entries()
  const settings = entries.find(row => row.options.id === 'settings')!
  const updates: string[] = []
  ctx.on('settings/document-updated', (ns) => { updates.push(ns) })
  ctx.emit('app-boot/config-reload')
  await settings.fiber!.dispose()
  await Promise.resolve()
  expect(updates).toEqual([])
})

it('defaults to automatic pages and applies reversible presentation policy to only the caller instance', async () => {
  const { ctx } = await fixture({ hmr: false })
  const first = ctx.configEditor.entries().find(entry => entry.options.id === 'first')!
  const read = (id: string) => ctx.settings.describe().find(view => view.ns === id)!
  expect(read('first').autoGenerate).toBe(true)
  expect(read('second').autoGenerate).toBe(true)
  const settings = first.fiber!.ctx.get('settings')!
  const dispose = settings.configure({ auto: false })
  expect(read('first').autoGenerate).toBe(false)
  expect(read('second').autoGenerate).toBe(true)
  expect(() => settings.configure({ auto: true })).toThrow('already configured')
  await ctx.settings.update('first', { count: 4 })
  expect(read('first').value).toMatchObject({ count: 4 })
  dispose()
  expect(read('first').autoGenerate).toBe(true)
  const disposeNext = settings.configure({ auto: false })
  dispose()
  expect(read('first').autoGenerate).toBe(false)
  disposeNext()
})

it('registers optional presentation policy after Settings loads and removes it with the caller', async () => {
  const { ctx } = await fixture({ hmr: false, apply: (plugin) => {
    plugin.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, plugin.fiber)) })
  } })
  await ctx.loader.await()
  await vi.waitFor(() => { expect(ctx.settings.describe().find(view => view.ns === 'first')!.autoGenerate).toBe(false) })
  const provider = ctx.configEditor.entries().find(entry => entry.options.id === 'settings')!
  const entry = ctx.configEditor.entries().find(entry => entry.options.id === 'first')!
  const owner = entry.fiber
  await provider.update({ disabled: true })
  expect(ctx.get('settings')).toBeUndefined()
  expect(entry.fiber).toBe(owner)
  await provider.update({ disabled: false })
  await ctx.loader.await()
  expect(entry.fiber).toBe(owner)
  await vi.waitFor(() => { expect(ctx.settings.describe().find(view => view.ns === 'first')!.autoGenerate).toBe(false) })
  await entry.update({ disabled: true })
  expect(ctx.settings.describe().some(view => view.ns === 'first')).toBe(false)
  await entry.update({ disabled: false })
  await ctx.loader.await()
  await vi.waitFor(() => { expect(ctx.settings.describe().find(view => view.ns === 'first')!.autoGenerate).toBe(false) })
})

it('imports the removed settings.yaml into the profile once and keeps rejected sections in the renamed file', async () => {
  const { ctx, home, profile, start } = await fixture()
  await ctx.fiber.dispose()
  const legacy = join(home, 'settings.yaml')
  writeFileSync(legacy, 'default-model:\n  model: legacy\nfirst:\n  ordinary: rejected\nmissing:\n  count: 1\n')
  const restored = await start()
  await vi.waitFor(() => { expect(restored.agentDefaultModel.currentSelection().model).toBe('legacy') })
  expect(parse(readFileSync(profile.patchPath, 'utf8'))).toContainEqual({ id: 'default-model', name: 'cordis:model', config: { provider: 'test', model: 'legacy' } })
  expect(restored.settings.describe({ redactSecrets: true }).find(row => row.ns === 'first')!.value).toEqual({ count: 2, list: [] })
  expect(existsSync(legacy)).toBe(false)
  expect(readFileSync(`${legacy}.imported`, 'utf8')).toContain('rejected')
  // An empty document is renamed without writes; a document that cannot be renamed is reported, not rethrown into boot.
  await restored.fiber.dispose()
  writeFileSync(legacy, '')
  const again = await start()
  await vi.waitFor(() => { expect(readFileSync(`${legacy}.imported`, 'utf8')).toBe('') })
  await again.fiber.dispose()
  writeFileSync(legacy, 'default-model:\n  model: blocked\n')
  rmSync(`${legacy}.imported`)
  mkdirSync(join(home, 'settings.yaml.imported', 'occupied'), { recursive: true })
  const blocked = await start()
  const failures = (): unknown[] => blocked.logger.buffer.filter(message => message.type === 'error').map((message): unknown => message.args[0])
  // The rename fails with EISDIR on POSIX and EPERM on Windows; the reported error names the rename either way.
  await vi.waitFor(() => { expect(failures().some(failure => failure instanceof Error && failure.message.includes('rename'))).toBe(true) })
  expect(blocked.agentDefaultModel.currentSelection().model).toBe('legacy')
})

it('normalizes the legacy pi-ai `reasoningEfforts.false` level to `off` without touching other namespaces', () => {
  const legacy = {
    providers: {
      p: { displayName: 'P', models: [{ id: 'm1', reasoningEfforts: { false: null, low: 'low', high: 'high' } }] },
    },
  }
  expect(normalizeImportedSection('llm-pi-ai', legacy)).toEqual({
    providers: {
      p: { displayName: 'P', models: [{ id: 'm1', reasoningEfforts: { off: null, low: 'low', high: 'high' } }] },
    },
  })
  // Other namespaces and non-object values are returned unchanged.
  const other = { count: 1 }
  expect(normalizeImportedSection('first', other)).toBe(other)
})

it('imports legacy pi-ai providers per entry and keeps a rejected sibling visible', async () => {
  const efforts = z.object({
    off: z.any(),
    minimal: z.string(),
    low: z.string(),
    medium: z.string(),
    high: z.string(),
    xhigh: z.string(),
    max: z.string(),
  })
  const providerSchema = z.object({
    providers: z.dict(z.object({
      displayName: z.string().required(),
      models: z.array(z.object({
        id: z.string().required(),
        reasoningEfforts: efforts.required(),
      })),
    })).default({}).volatile(),
  })
  const { ctx, home, start } = await fixture({
    extraEntries: [{ id: 'llm-pi-ai', name: 'cordis:llm-pi-ai' }],
    builtins: { 'llm-pi-ai': { Config: providerSchema, apply: () => {} } },
  })
  await ctx.fiber.dispose()
  const legacy = join(home, 'settings.yaml')
  writeFileSync(legacy, [
    'llm-pi-ai:',
    '  providers:',
    '    good:',
    '      displayName: Good',
    '      models:',
    '        - id: g1',
    '          reasoningEfforts:',
    '            false:',
    '            low: low',
    '    bad:',
    '      displayName: Bad',
    '      models:',
    '        - id: b1',
    '',
  ].join('\n'))
  const restored = await start()
  await vi.waitFor(() => {
    const row = restored.settings.describe().find(candidate => candidate.ns === 'llm-pi-ai')
    expect(Object.keys((row?.value as { providers?: Record<string, unknown> } | undefined)?.providers ?? {})).toEqual(['good'])
  })
  const row = restored.settings.describe().find(candidate => candidate.ns === 'llm-pi-ai')!
  const value = row.value as { providers: Record<string, { models: Array<{ reasoningEfforts: Record<string, unknown> }> }> }
  expect(Object.keys(value.providers)).toEqual(['good'])
  expect(value.providers.good!.models[0]!.reasoningEfforts).toEqual({ off: null, low: 'low' })
  await vi.waitFor(() => { expect(existsSync(`${legacy}.imported.rejected.json`)).toBe(true) })
  const rejected = JSON.parse(readFileSync(`${legacy}.imported.rejected.json`, 'utf8')) as unknown[]
  expect(rejected).toContainEqual(expect.objectContaining({ ns: 'llm-pi-ai', entry: 'bad' }))
})

it('unions a stale legacy provider snapshot into the current discovered model list', async () => {
  const providerSchema = z.object({
    providers: z.dict(z.object({
      displayName: z.string().required(),
      models: z.array(z.object({ id: z.string().required() })).default([]),
    })).default({}).volatile(),
  })
  const { ctx, home, profile, start } = await fixture({
    extraEntries: [{ id: 'llm-pi-ai', name: 'cordis:llm-pi-ai' }],
    builtins: { 'llm-pi-ai': { Config: providerSchema, apply: () => {} } },
  })
  // The live route already discovered two models; the legacy file predates one
  // of them and carries a user-added one the live list lacks.
  writeFileSync(profile.patchPath, JSON.stringify([{ id: 'llm-pi-ai', config: {
    providers: { good: { displayName: 'Good', models: [{ id: 'discovered-1' }, { id: 'discovered-2' }] } },
  } }]))
  await ctx.fiber.dispose()
  writeFileSync(join(home, 'settings.yaml'), [
    'llm-pi-ai:',
    '  providers:',
    '    good:',
    '      displayName: Good',
    '      models:',
    '        - id: discovered-1',
    '        - id: user-added',
    '    fresh:',
    '      displayName: Fresh',
    '      models:',
    '        - id: f1',
    '',
  ].join('\n'))
  const restored = await start()
  await vi.waitFor(() => {
    const row = restored.settings.describe().find(candidate => candidate.ns === 'llm-pi-ai')
    expect(Object.keys((row?.value as { providers?: Record<string, unknown> } | undefined)?.providers ?? {})).toEqual(['good', 'fresh'])
  })
  const row = restored.settings.describe().find(candidate => candidate.ns === 'llm-pi-ai')!
  const value = row.value as { providers: Record<string, { models: Array<{ id: string }> }> }
  // Current rows keep their order and fields; only the legacy-only row is added.
  expect(value.providers.good!.models.map(model => model.id)).toEqual(['discovered-1', 'discovered-2', 'user-added'])
  // A provider absent from the live configuration imports its legacy list as-is.
  expect(value.providers.fresh!.models.map(model => model.id)).toEqual(['f1'])
})

it('describes an entry whose required field only the profile supplies, and reports a failed refresh instead of crashing', async () => {
  const { ctx, profile, start } = await fixture({
    schema: z.object({ ordinary: z.string(), required: z.string().required(), count: z.number().default(2).volatile() }),
  })
  await ctx.fiber.dispose()
  writeFileSync(profile.patchPath, JSON.stringify([{ id: 'first', config: { required: 'profile', count: 4 } }]))
  const restored = await start()
  const first = restored.settings.describe().find(row => row.ns === 'first')!
  expect(first.value).toEqual({ count: 4 })
  expect(first.base).toEqual({})
  vi.spyOn(restored.settings, 'describe').mockImplementationOnce(() => { throw new Error('refresh failed') })
  restored.emit('app-boot/config-reload')
  const failures = (): unknown[] => restored.logger.buffer.filter(message => message.type === 'error').map((message): unknown => message.args[0])
  await vi.waitFor(() => { expect(failures()).toContainEqual(expect.objectContaining({ message: 'refresh failed' })) })
})
