/** The orchestration `parameters` record stays open while validating compaction.mode. */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { parse } from '../../../../../node_modules/.pnpm/node_modules/yaml/dist/index.js'
import { configurationFixture } from '../../../../../packages/settings/settings/tests/configuration-fixture.ts'
import { OrchestrationSettingsSchema } from '../src/index.ts'

const FULL_PARAMETERS = {
  compaction: {
    mode: 'mechanical',
    thresholdRatio: 0.41,
    retainRatio: 0.12,
    headroomTokens: 12_345,
    retainTokens: 500,
    pruneThresholdChars: 1_000,
    pruneHeadChars: 200,
    pruneTailChars: 100,
  },
  context: {
    engine: 'v2',
    keeper: { enabled: false, chain: 'free', blockRatio: 0.05, maxOutputTokens: 8000 },
    budget: { rMax: 0.7, rMin: 0.15, w0: 1000, w1: 2000, exponent: 2, hardRatio: 0.9, targetRatio: 0.4, minFoldIntervalTurns: 7 },
    board: { ratio: 0.07, min: 1500, max: 9000, subagentsWrite: true },
    subagents: { briefing: false, briefingTokens: 4096, briefingRoles: ['fixer'], briefingDefaultForRoles: false },
  },
  council: { maxDebateTokens: 123_456, defaultMaxRounds: 4, defaultHideLimit: true },
  keeper: { leaseMs: 30_000, maxInputEvents: 50, maxOutputTokens: 2000 },
  memory: { retrieverTopK: 12, retrieverCharBudget: 9000 },
  oracle: { timeoutMs: 90_000 },
  custom: { keep: 'me' },
}

type Row = { id?: string; config?: { parameters?: Record<string, unknown> } }

function storedParameters(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined
  const text = readFileSync(path, 'utf8').trim()
  if (text === '') return undefined
  const rows = parse(text) as Array<Row & { insert?: Row[] }>
  const flat = rows.flatMap(row => Array.isArray(row.insert) ? row.insert : [row])
  return flat.findLast(row => row.id === 'enpoi-orchestration')?.config?.parameters
}

it('keeps every parameter sibling through describe, mutate, update and storage', async () => {
  const fixture = await configurationFixture({
    schema: OrchestrationSettingsSchema,
    hmr: false,
    extraEntries: [{ id: 'enpoi-orchestration', name: 'cordis:probe', config: {} }],
  })
  await fixture.ctx.fiber.dispose()
  writeFileSync(fixture.profile.patchPath, JSON.stringify([
    { id: 'enpoi-orchestration', name: 'cordis:probe', config: { parameters: FULL_PARAMETERS } },
  ]))
  const { profile } = fixture
  const restored = await fixture.start()
  restored.provide('modelChains', { resolve: (id: string) => id === 'free' ? { id, links: [{ provider: 'kilo', model: 'm' }] } : undefined })
  const readOf = (context: typeof restored) => (context.settings.describe().find(row => row.ns === 'enpoi-orchestration')!.value as {
    parameters: Record<string, unknown>
  }).parameters
  const read = () => readOf(restored)
  expect(read()).toEqual(FULL_PARAMETERS)
  expect(storedParameters(profile.patchPath)).toEqual(FULL_PARAMETERS)

  await restored.settings.mutate('enpoi-orchestration', [
    { op: 'set', path: ['parameters', 'compaction', 'thresholdRatio'], value: 0.55 },
  ])
  const afterMutate = {
    ...FULL_PARAMETERS,
    compaction: { ...FULL_PARAMETERS.compaction, thresholdRatio: 0.55 },
  }
  expect(read()).toEqual(afterMutate)
  expect(storedParameters(profile.patchPath)).toEqual(afterMutate)
  expect((read().context as { engine: string }).engine).toBe('v2')
  expect(read().council).toEqual(FULL_PARAMETERS.council)
  expect(read().keeper).toEqual(FULL_PARAMETERS.keeper)

  await restored.settings.update('enpoi-orchestration', { parameters: afterMutate })
  expect(read()).toEqual(afterMutate)
  expect(storedParameters(profile.patchPath)).toEqual(afterMutate)
})

it('treats an invalid compaction.mode as llm without closing the record', async () => {
  const fixture = await configurationFixture({
    schema: OrchestrationSettingsSchema,
    hmr: false,
    extraEntries: [{ id: 'enpoi-orchestration', name: 'cordis:probe', config: {} }],
  })
  await fixture.ctx.fiber.dispose()
  writeFileSync(fixture.profile.patchPath, JSON.stringify([
    {
      id: 'enpoi-orchestration',
      name: 'cordis:probe',
      config: { parameters: { ...FULL_PARAMETERS, compaction: { ...FULL_PARAMETERS.compaction, mode: 'off' } } },
    },
  ]))
  const restored = await fixture.start()
  restored.provide('modelChains', { resolve: (id: string) => id === 'free' ? { id, links: [{ provider: 'kilo', model: 'm' }] } : undefined })
  const parameters = (restored.settings.describe().find(row => row.ns === 'enpoi-orchestration')!.value as {
    parameters: { compaction: { mode: string }; context: unknown; council: unknown }
  }).parameters
  expect(parameters.compaction.mode).toBe('llm')
  expect(parameters.context).toEqual(FULL_PARAMETERS.context)
  expect(parameters.council).toEqual(FULL_PARAMETERS.council)
})
