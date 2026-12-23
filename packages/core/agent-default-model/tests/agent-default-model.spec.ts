/** Default model references remain live without a settings service. */
import { readFileSync } from 'node:fs'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import DefaultModel from '../src/index.ts'
import { liveConfig } from '../../../settings/settings/tests/live-config.ts'

it('reads complete selections from volatile config and clears omitted reasoning effort', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const live = await liveConfig(ctx, DefaultModel, { provider: 'p', model: 'm' })
  const consumer = ctx.agentDefaultModel
  await live.update({ provider: 'q', model: 'n', reasoningEffort: 'high' })
  expect(consumer.currentSelection()).toEqual({ provider: 'q', model: 'n', reasoningEffort: 'high' })
  await live.replace({ provider: 'p', model: 'm' })
  expect(consumer.currentSelection()).toEqual({ provider: 'p', model: 'm' })
  await consumer.saveSelection({ provider: 'unsaved', model: 'unsaved' })
  expect(consumer.currentSelection()).toEqual({ provider: 'p', model: 'm' })
})

it('resolves the keyless Kilo baseline when no provider or model is selected', async () => {
  const blank = new Context()
  onTestFinished(() => blank.fiber.dispose())
  await blank.plugin(DefaultModel, { provider: '', model: '' })
  // A wholly unset selection is the seeded pair plus its fallback group.
  expect(blank.agentDefaultModel.currentSelection()).toEqual({ provider: 'kilo', model: 'baidu/ernie-5.5-flash-preview:free', chain: 'free' })

  // A blank field resolves alone: a configured provider keeps its model
  // baseline, and only the model fallback carries the free group.
  const half = new Context()
  onTestFinished(() => half.fiber.dispose())
  await half.plugin(DefaultModel, { provider: 'acme', model: '' })
  expect(half.agentDefaultModel.currentSelection()).toEqual({ provider: 'acme', model: 'baidu/ernie-5.5-flash-preview:free', chain: 'free' })
})

it('keeps a named free model without a chain as that single model even with the registry mounted', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('modelChains', { resolve: () => undefined, declared: () => true })
  // A named model without a chain stays that model: only a blank provider
  // and model with a chain means a group.
  await ctx.plugin(DefaultModel, { provider: 'kilo', model: 'baidu/ernie-5.5-flash-preview:free' })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({
    provider: 'kilo',
    model: 'baidu/ernie-5.5-flash-preview:free',
  })

  // An explicit group and a non-baseline route keep their own meaning.
  const picked = new Context()
  onTestFinished(() => picked.fiber.dispose())
  picked.provide('modelChains', { resolve: () => undefined, declared: () => true })
  await picked.plugin(DefaultModel, { provider: 'kilo', model: 'baidu/ernie-5.5-flash-preview:free', chain: 'stable' })
  expect(picked.agentDefaultModel.currentSelection()).toMatchObject({ chain: 'stable' })

  const other = new Context()
  onTestFinished(() => other.fiber.dispose())
  other.provide('modelChains', { resolve: () => undefined, declared: () => true })
  await other.plugin(DefaultModel, { provider: 'acme', model: 'fast' })
  expect(other.agentDefaultModel.currentSelection()).toEqual({ provider: 'acme', model: 'fast' })
})

it('keeps a live-resolved free seat without a group as that single model', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('modelChains', { resolve: () => undefined, declared: () => true })
  await ctx.plugin(DefaultModel, { provider: 'kilo', model: 'particle-ai/particle-1:free' })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({
    provider: 'kilo',
    model: 'particle-ai/particle-1:free',
  })
  // A paid model on the same route stays an explicit operator selection.
  const paid = new Context()
  onTestFinished(() => paid.fiber.dispose())
  paid.provide('modelChains', { resolve: () => undefined, declared: () => true })
  await paid.plugin(DefaultModel, { provider: 'kilo', model: 'kilo-auto/balanced' })
  expect(paid.agentDefaultModel.currentSelection()).toEqual({ provider: 'kilo', model: 'kilo-auto/balanced' })
  // Without the registry mounted nothing is re-attached.
  const absent = new Context()
  onTestFinished(() => absent.fiber.dispose())
  await absent.plugin(DefaultModel, { provider: 'kilo', model: 'particle-ai/particle-1:free' })
  expect(absent.agentDefaultModel.currentSelection()).toEqual({
    provider: 'kilo',
    model: 'particle-ai/particle-1:free',
  })
})

it('leaves blank fields blank when the deployment disables the baseline', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const live = await liveConfig(ctx, DefaultModel, { provider: '', model: '', baseline: 'off' })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: '', model: '' })
  // The policy is a live field: re-enabling it restores the Kilo fallback on
  // the running fiber, and each blank field resolves alone.
  await live.update({ baseline: 'kilo' })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'kilo', model: 'baidu/ernie-5.5-flash-preview:free', chain: 'free' })
  await live.update({ provider: 'acme', model: '', baseline: 'off' })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'acme', model: '' })
})

it('warns once when the selected provider is not registered, without changing it', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('llm', { listProviders: () => [{ id: 'other', name: 'Other' }] })
  const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
  await ctx.plugin(DefaultModel, { provider: 'ghost', model: 'm' })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'ghost', model: 'm' })
  expect(warn).toHaveBeenCalledTimes(1)
  // Settings are read live: a repeated read does not warn again.
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'ghost', model: 'm' })
  expect(warn).toHaveBeenCalledTimes(1)
  warn.mockRestore()
})

it('warns again when a re-registered route disappears a second time', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  let providers = [{ id: 'ghost', name: 'Ghost' }]
  ctx.provide('llm', { listProviders: () => providers })
  const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
  await ctx.plugin(DefaultModel, { provider: 'ghost', model: 'm' })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'ghost', model: 'm' })
  expect(warn).not.toHaveBeenCalled()
  providers = []
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'ghost', model: 'm' })
  expect(warn).toHaveBeenCalledTimes(1)
  // The route resolves again: the one-shot record clears,
  providers = [{ id: 'ghost', name: 'Ghost' }]
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'ghost', model: 'm' })
  expect(warn).toHaveBeenCalledTimes(1)
  // so the second disappearance is a new incident that warns again.
  providers = []
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'ghost', model: 'm' })
  expect(warn).toHaveBeenCalledTimes(2)
  warn.mockRestore()
})

it('stays silent while the selected provider is registered', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('llm', { listProviders: () => [{ id: 'acme', name: 'Acme' }] })
  const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
  await ctx.plugin(DefaultModel, { provider: 'acme', model: 'm' })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'acme', model: 'm' })
  expect(warn).not.toHaveBeenCalled()
  warn.mockRestore()
})

it('persists complete selections through its owning profile entry', async () => {
  const { configurationFixture } = await import('../../../settings/settings/tests/configuration-fixture.ts')
  const { ctx } = await configurationFixture({ hmr: false })
  await ctx.agentDefaultModel.saveSelection({ provider: 'test', model: 'next', reasoningEffort: brandString<ReasoningEffortId>('high') })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'test', model: 'next', reasoningEffort: 'high' })
  await ctx.agentDefaultModel.saveSelection({ provider: 'test', model: 'final' })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'test', model: 'final' })
  const standalone = new Context()
  onTestFinished(() => standalone.fiber.dispose())
  await standalone.plugin(DefaultModel, { provider: 'test', model: 'original' })
  await standalone.agentDefaultModel.saveSelection({ provider: 'test', model: 'ignored' })
  expect(standalone.agentDefaultModel.currentSelection().model).toBe('original')
})

it('keeps the profile baseline policy across a saved selection', async () => {
  const { configurationFixture } = await import('../../../settings/settings/tests/configuration-fixture.ts')
  const { ctx, profile } = await configurationFixture({ hmr: false })
  await ctx.settings.update('default-model', { provider: 'test', model: 'original', baseline: 'kilo' })
  await ctx.agentDefaultModel.saveSelection({ provider: 'next', model: 'm' })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'next', model: 'm' })
  expect(readFileSync(profile.patchPath, 'utf8')).toContain('baseline: kilo')
  await ctx.settings.update('default-model', { provider: 'next', model: 'm', baseline: 'off' })
  await ctx.agentDefaultModel.saveSelection({ provider: 'final', model: 'f' })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'final', model: 'f' })
  // The complete-selection write replaces the model fields but must not erase
  // the deployment's baseline opt-out.
  expect(readFileSync(profile.patchPath, 'utf8')).toContain('baseline: off')
})

it('records a legal baseline for a legacy entry that has none', async () => {
  const { configurationFixture } = await import('../../../settings/settings/tests/configuration-fixture.ts')
  const { ctx, profile } = await configurationFixture({ hmr: false })
  // The fixture's row predates `baseline`; the save must still write one.
  await ctx.agentDefaultModel.saveSelection({ provider: 'test', model: 'next' })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'test', model: 'next' })
  expect(readFileSync(profile.patchPath, 'utf8')).toContain('baseline: kilo')
})

it('treats a missing current config as a legacy row when deriving the baseline', async () => {
  const { configurationFixture } = await import('../../../settings/settings/tests/configuration-fixture.ts')
  const { ctx } = await configurationFixture({ hmr: false })
  const editor = ctx.configEditor
  let candidate: Record<string, unknown> | undefined
  const intercepted = vi.spyOn(editor, 'edit').mockImplementationOnce(async (_entry, change) => {
    candidate = change(undefined as unknown as Record<string, unknown>, {})
  })
  await ctx.agentDefaultModel.saveSelection({ provider: 'test', model: 'next' })
  intercepted.mockRestore()
  expect(candidate).toEqual({ provider: 'test', model: 'next', baseline: 'kilo' })
})

it('falls back to the baseline pair when the picked route is gone before the write lands', async () => {
  const { configurationFixture } = await import('../../../settings/settings/tests/configuration-fixture.ts')
  const { ctx } = await configurationFixture({ hmr: false })
  let providers = [{ id: 'ghost', name: 'Ghost' }, { id: 'kilo', name: 'Kilo' }]
  ctx.provide('llm', { listProviders: () => providers })
  // Queue the save, then drop the route before the serialized edit runs.
  const pending = ctx.agentDefaultModel.saveSelection({ provider: 'ghost', model: 'm' })
  providers = [{ id: 'kilo', name: 'Kilo' }]
  await pending
  // The stored row is group-only; without a model-chain registry the frozen
  // baseline pair answers for this read, still naming the free group.
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'kilo', model: 'baidu/ernie-5.5-flash-preview:free', chain: 'free' })
})

it('drops a selection that echoes a group the runtime cannot route', async () => {
  const { configurationFixture } = await import('../../../settings/settings/tests/configuration-fixture.ts')
  const { ctx, profile } = await configurationFixture({ hmr: false })
  ctx.provide('modelChains', {
    resolve: (id: string) => id === 'stable' ? { id, links: [{ provider: 'p', model: 'm' }] } : undefined,
  })
  // The UI pick carries the current selection's group; `free` is retired, so
  // the pick must persist the route without resurrecting the reference.
  await ctx.agentDefaultModel.saveSelection({ provider: 'test', model: 'next', chain: 'free' })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'test', model: 'next' })
  expect(readFileSync(profile.patchPath, 'utf8')).not.toContain('chain: free')
  // An enabled group still persists through the same path.
  await ctx.agentDefaultModel.saveSelection({ provider: 'test', model: 'next', chain: 'stable' })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'test', model: 'next', chain: 'stable' })
  expect(readFileSync(profile.patchPath, 'utf8')).toContain('chain: stable')
})

it('serializes overlapping saves and continues after a rejected write', async () => {
  const { configurationFixture } = await import('../../../settings/settings/tests/configuration-fixture.ts')
  const { ctx } = await configurationFixture({ hmr: false })
  const entered = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const editor = ctx.configEditor
  const edit = editor.edit.bind(editor)
  const calls: string[] = []
  const intercepted = vi.spyOn(editor, 'edit').mockImplementationOnce(async () => {
    calls.push('rejected')
    entered.resolve(undefined)
    await release.promise
    throw new Error('read-only document')
  }).mockImplementation(async (entry, change) => {
    calls.push('saved')
    await edit(entry, change)
  })
  const first = ctx.agentDefaultModel.saveSelection({ provider: 'test', model: 'rejected' })
  const failed = expect(first).rejects.toThrow('read-only document')
  const lastSelection = { provider: 'test', model: 'final' }
  const last = ctx.agentDefaultModel.saveSelection(lastSelection)
  onTestFinished(async () => {
    release.resolve(undefined)
    await Promise.allSettled([failed, last])
    intercepted.mockRestore()
  })
  lastSelection.model = 'mutated'
  await entered.promise
  expect(calls).toEqual(['rejected'])
  release.resolve(undefined)
  await failed
  await last
  expect(calls).toEqual(['rejected', 'saved'])
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'test', model: 'final' })
})

it('falls through a stale default route to the chain member and reports a diagnostics row', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('settings', {
    get: (ns: string) => ns === 'llm-pi-ai'
      ? {
        providers: {
          'opencode-go': { models: [{ id: 'subq-savant-1.4-free', deprecated: true }, { id: 'deepseek-v4.1-flash' }] },
          kilo: { models: [{ id: 'free-a' }] },
        },
      }
      : undefined,
  })
  ctx.provide('modelChains', {
    resolve: (id: string) => id === 'free' ? { links: [{ provider: 'kilo', model: 'free-a' }] } : undefined,
    declared: () => true,
  })
  const reports: { kind?: string; message?: string }[] = []
  ctx.provide('diagnostics', { report: (request: { kind?: string; message?: string }) => { reports.push(request) } })
  await ctx.plugin(DefaultModel, { provider: 'opencode-go', model: 'subq-savant-1.4-free', chain: 'free' })
  expect(ctx.agentDefaultModel.currentSelection()).toMatchObject({ provider: 'kilo', model: 'free-a', chain: 'free' })
  expect(reports.some(row => row.kind === 'model-routes/stale-default' && String(row.message).includes('opencode-go/subq-savant-1.4-free'))).toBe(true)
})

it('resolves a group-only default live from the group, skipping cooling members', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('modelChains', {
    resolve: (id: string) => id === 'free'
      ? { id, links: [
        { provider: 'kilo', model: 'cooling/free' },
        { provider: 'kilo', model: 'ready/free' },
        { provider: 'kilo', model: 'later/free' },
      ] }
      : undefined,
    declared: () => true,
  })
  ctx.provide('llm', {
    listProviders: () => [{ id: 'kilo' }],
    routeHealth: () => [{ provider: 'kilo', model: 'cooling/free', coolingUntil: Date.now() + 60_000 }],
  })
  await ctx.plugin(DefaultModel, { provider: '', model: '', chain: 'free' })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({
    provider: 'kilo',
    model: 'ready/free',
    chain: 'free',
  })
})

it('uses the frozen baseline only without a group service or group members', async () => {
  // No group service mounted.
  const absent = new Context()
  onTestFinished(() => absent.fiber.dispose())
  await absent.plugin(DefaultModel, { provider: '', model: '', chain: 'free' })
  expect(absent.agentDefaultModel.currentSelection()).toEqual({
    provider: 'kilo',
    model: 'baidu/ernie-5.5-flash-preview:free',
    chain: 'free',
  })
  // Group service mounted, but the group currently resolves no members: the
  // selection stays on the group instead of naming a different single model.
  const cold = new Context()
  onTestFinished(() => cold.fiber.dispose())
  cold.provide('modelChains', { resolve: () => ({ id: 'free', links: [] }), declared: () => true })
  await cold.plugin(DefaultModel, { provider: '', model: '', chain: 'free' })
  expect(cold.agentDefaultModel.currentSelection()).toEqual({
    provider: '',
    model: '',
    chain: 'free',
  })
})

it('keeps an operator single-model or other-group choice across reads', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('modelChains', {
    resolve: (id: string) => id === 'stable' ? { id, links: [{ provider: 'acme', model: 'paid' }] } : undefined,
    declared: () => true,
  })
  // A single model on purpose, no group.
  const single = new Context()
  onTestFinished(() => single.fiber.dispose())
  await single.plugin(DefaultModel, { provider: 'acme', model: 'paid' })
  expect(single.agentDefaultModel.currentSelection()).toEqual({ provider: 'acme', model: 'paid' })
  // Another group.
  await ctx.plugin(DefaultModel, { provider: '', model: '', chain: 'stable' })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'acme', model: 'paid', chain: 'stable' })
})

it('stores a group pick group-only and keeps a member pick concrete', async () => {
  const { configurationFixture } = await import('../../../settings/settings/tests/configuration-fixture.ts')
  const { ctx, profile } = await configurationFixture({ hmr: false })
  ctx.provide('modelChains', {
    resolve: (id: string) => id === 'free'
      ? { id, links: [{ provider: 'kilo', model: 'head/free' }, { provider: 'kilo', model: 'next/free' }] }
      : undefined,
    declared: () => true,
  })
  // A group pick is sent as blank provider and model plus the group id.
  await ctx.agentDefaultModel.saveSelection({ provider: '', model: '', chain: 'free' })
  expect(readFileSync(profile.patchPath, 'utf8')).toMatch(/provider: (?:''|"")/)
  expect(readFileSync(profile.patchPath, 'utf8')).toMatch(/model: (?:''|"")/)
  expect(readFileSync(profile.patchPath, 'utf8')).toContain('chain: free')
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'kilo', model: 'head/free', chain: 'free' })
  expect(ctx.agentDefaultModel.currentStoredSelection()).toEqual({ provider: '', model: '', chain: 'free' })
  // A member pick equal to the group's head stays concrete: the owner asked
  // for that member, not the group.
  await ctx.agentDefaultModel.saveSelection({ provider: 'kilo', model: 'head/free', chain: 'free' })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'kilo', model: 'head/free', chain: 'free' })
  expect(ctx.agentDefaultModel.currentStoredSelection()).toEqual({ provider: 'kilo', model: 'head/free', chain: 'free' })
  expect(readFileSync(profile.patchPath, 'utf8')).toContain('provider: kilo')
  expect(readFileSync(profile.patchPath, 'utf8')).toContain('model: head/free')
  // A deliberate single model stays concrete and carries no group.
  await ctx.agentDefaultModel.saveSelection({ provider: 'acme', model: 'paid' })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'acme', model: 'paid' })
})

it('keeps a named free model without a chain as that single model', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('modelChains', {
    resolve: (id: string) => id === 'free'
      ? { id, links: [{ provider: 'kilo', model: 'particle-ai/particle-1:free' }] }
      : undefined,
    declared: () => true,
  })
  await ctx.plugin(DefaultModel, {
    provider: 'kilo',
    model: 'particle-ai/particle-1:free',
    reasoningEffort: 'high',
  })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({
    provider: 'kilo',
    model: 'particle-ai/particle-1:free',
    reasoningEffort: 'high',
  })
  expect(ctx.agentDefaultModel.currentStoredSelection()).toEqual({
    provider: 'kilo',
    model: 'particle-ai/particle-1:free',
    reasoningEffort: 'high',
  })
})

it('keeps an explicit single pick whose model is missing and reports it unavailable', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('settings', {
    get: (ns: string) => ns === 'llm-pi-ai'
      ? { providers: { acme: { models: [{ id: 'kept' }] }, kilo: { models: [{ id: 'free-a' }] } } }
      : undefined,
  })
  ctx.provide('modelChains', {
    resolve: (id: string) => id === 'free' ? { links: [{ provider: 'kilo', model: 'free-a' }] } : undefined,
    declared: () => true,
  })
  const reports: { kind?: string; message?: string }[] = []
  ctx.provide('diagnostics', { report: (request: { kind?: string; message?: string }) => { reports.push(request) } })
  await ctx.plugin(DefaultModel, { provider: 'acme', model: 'gone' })
  // Never silently answer with another single model for an explicit pick.
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'acme', model: 'gone' })
  expect(ctx.agentDefaultModel.currentStoredSelection()).toEqual({ provider: 'acme', model: 'gone' })
  expect(reports.some(row => String(row.message).includes('acme/gone')
    && /unavailable/.test(String(row.message)))).toBe(true)
})

it('keeps a group-only default on the group while its group has no usable member', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('modelChains', {
    resolve: (id: string) => id === 'free' ? { id, links: [] } : undefined,
    declared: (id: string) => id === 'free',
  })
  await ctx.plugin(DefaultModel, { provider: '', model: '', chain: 'free' })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: '', model: '', chain: 'free' })
  expect(ctx.agentDefaultModel.currentStoredSelection()).toEqual({ provider: '', model: '', chain: 'free' })
  // The group recovers on its own when a member returns.
  const recovering = new Context()
  onTestFinished(() => recovering.fiber.dispose())
  const links = [{ provider: 'kilo', model: 'free-a' }]
  recovering.provide('modelChains', {
    resolve: (id: string) => id === 'free' ? { id, links } : undefined,
    declared: (id: string) => id === 'free',
  })
  await recovering.plugin(DefaultModel, { provider: '', model: '', chain: 'free' })
  expect(recovering.agentDefaultModel.currentSelection()).toEqual({ provider: 'kilo', model: 'free-a', chain: 'free' })
})

it('still resolves the shipped group-only default before the catalogue loads', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  // No modelChains service yet: cold start before the catalogue resolves.
  await ctx.plugin(DefaultModel, { provider: '', model: '', chain: 'free' })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({
    provider: 'kilo',
    model: 'baidu/ernie-5.5-flash-preview:free',
    chain: 'free',
  })
})
