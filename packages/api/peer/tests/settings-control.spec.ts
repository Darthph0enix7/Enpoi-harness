/**
 * `peer.settingsGet` / `peer.settingsSet`: the closed-set settings surface
 * writes through the ordinary `settings.mutate` seam (so the target UI and
 * connections sync observe a normal user edit) and is policy-gated per pair.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { PeerService } from '../src/host.ts'
import { withLocalPeer } from '../src/local-peer.ts'
import type { SettingsOp } from '../src/settings-control.ts'

const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

type Doc = Record<string, unknown>

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function applyOps(value: Doc, ops: readonly SettingsOp[]): Doc {
  const next = clone(value)
  for (const op of ops) {
    let cursor: Doc = next
    for (const key of op.path.slice(0, -1)) {
      const child = cursor[key]
      if (typeof child !== 'object' || child === null) cursor[key] = {}
      cursor = cursor[key] as Doc
    }
    const last = op.path.at(-1)
    if (last === undefined) continue
    if (op.op === 'set') cursor[last] = clone(op.value)
    else Reflect.deleteProperty(cursor, last)
  }
  return next
}

interface FakeSettings {
  readonly docs: Record<string, { value: Doc; revision: number }>
  readonly events: Array<{ ns: string; revision: number }>
  describeNamespace(ns: string): { value: Doc; revision: number } | undefined
  mutate(ns: string, ops: readonly SettingsOp[], expectedRevision: number | undefined): Promise<void>
}

function fakeSettings(): FakeSettings {
  const docs: FakeSettings['docs'] = {
    'agent-default-model': { value: { provider: 'a', model: 'b' }, revision: 1 },
    'enpoi-orchestration': {
      value: { personas: { keeper: { provider: 'k', model: 'm' } }, uiPreferences: { hiddenModels: { p: ['x'] } } },
      revision: 1,
    },
    'llm-pi-ai': { value: { providers: { prof: { model: 'p' } } }, revision: 1 },
  }
  const events: FakeSettings['events'] = []
  return {
    docs,
    events,
    describeNamespace: ns => docs[ns],
    async mutate(ns, ops, expectedRevision) {
      const doc = docs[ns]
      if (doc === undefined) throw new Error(`unknown namespace ${ns}`)
      if (expectedRevision !== undefined && expectedRevision !== doc.revision) {
        throw Object.assign(new Error('conflict'), { code: 'SETTINGS_CONFLICT' })
      }
      doc.value = applyOps(doc.value, ops)
      doc.revision += 1
      events.push({ ns, revision: doc.revision })
    },
  }
}

function boot(options: { exposure?: string; localPairId?: string; settings?: string } = {}): { peer: PeerService; settings: FakeSettings } {
  const root = mkdtempSync(join(tmpdir(), 'peer-settings-'))
  roots.push(root)
  writeFileSync(join(root, 'pairings.yaml'), [
    'version: 1',
    'device: host-a',
    'pairings:',
    '  - alias: p',
    '    peer: device-b',
    `    exposure: ${options.exposure ?? 'debug'}`,
    '    sessionId: s1',
    '    insecure: true',
    ...(options.localPairId === undefined ? [] : [`    localPairId: ${options.localPairId}`]),
    ...(options.settings === undefined ? [] : [`    settings: ${options.settings}`]),
  ].join('\n'))
  const settings = fakeSettings()
  const ctx = new Context()
  contexts.push(ctx)
  ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'a', model: 'b' }) } as never)
  ctx.provide('agents', { list: () => [], get: () => undefined } as never)
  ctx.provide('sessionController', { executionState: () => undefined } as never)
  ctx.provide('sessionQuery', {
    observeSession: async () => ({ cursor: 0, events: [], projections: undefined, [Symbol.dispose]: () => {} }),
    listSessions: async () => [],
  } as never)
  ctx.provide('settings', settings as never)
  ctx.provide('llm', {
    listProviders: () => [{ id: 'route' }],
    listConfigurableProviders: () => [
      { provider: 'route', settingsNs: 'llm-pi-ai', settingsPath: [] },
      { provider: 'prof', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'prof'] },
    ],
  } as never)
  const peer = new PeerService(ctx, {
    pairingsPath: join(root, 'pairings.yaml'),
    bindingsPath: join(root, 'peer-state.json'),
    receiptsPath: join(root, 'receipts.json'),
  })
  return { peer, settings }
}

const target = { kind: 'alias' as const, alias: 'p' as never }
const participant = { kind: 'peer' as const, name: 'laptop' }

describe('peer settings control', () => {
  it('reads and changes settings on self without a bound Session, only for an in-process call', async () => {
    const { peer, settings } = boot()
    const self = { kind: 'alias' as const, alias: 'self' as never }
    const before = await withLocalPeer(() => peer.settingsGet({ target: self, participant }))
    expect(before.defaultModel).toEqual({ provider: 'a', model: 'b' })
    const value = await withLocalPeer(() => peer.settingsSet({
      target: self,
      participant,
      changes: [{ kind: 'default-model', provider: 'scripted', model: 'next' }],
    }))
    expect(value.view.defaultModel).toMatchObject({ provider: 'scripted', model: 'next' })
    expect(settings.events).toHaveLength(1)
    await expect(peer.settingsGet({ target: self, participant })).rejects.toMatchObject({ code: 'peer/forbidden' })
  })

  it('is allowed by default for a user-owned debug pair and writes the default model through settings.mutate', async () => {
    const { peer, settings } = boot({ exposure: 'debug', localPairId: 'host-a' })
    const before = await peer.settingsGet({ target, participant })
    expect(before.defaultModel).toEqual({ provider: 'a', model: 'b' })
    expect(before.providers.find(provider => provider.provider === 'route')).toMatchObject({ enabled: true, usable: true })
    const value = await peer.settingsSet({
      target,
      participant,
      changes: [{ kind: 'default-model', provider: 'scripted', model: 'next', reasoningEffort: 'high' }],
    })
    expect(value.view.defaultModel).toEqual({ provider: 'scripted', model: 'next', reasoningEffort: 'high' })
    expect(settings.docs['agent-default-model']?.value).toMatchObject({ provider: 'scripted', model: 'next', reasoningEffort: 'high' })
    expect(settings.events).toEqual([{ ns: 'agent-default-model', revision: 2 }])
  })

  it('reads a device whose default is a model group with no fixed model', async () => {
    const { peer, settings } = boot({ localPairId: 'host-a' })
    settings.docs['agent-default-model'] = { value: { chain: 'free' }, revision: 1 }
    const view = await peer.settingsGet({ target, participant })
    expect(view.defaultModel).toEqual({ provider: '', model: '', chain: 'free' })
  })

  it('toggles provider enablement, persona routes, and picker visibility', async () => {
    const { peer, settings } = boot({ localPairId: 'host-a' })
    await peer.settingsSet({
      target,
      participant,
      changes: [
        { kind: 'provider-enabled', provider: 'route', enabled: false },
        { kind: 'persona-route', persona: 'keeper', provider: 'k2', model: 'm2' },
        { kind: 'model-visibility', provider: 'p', model: 'y', hidden: true },
      ],
    })
    expect(settings.docs['llm-pi-ai']?.value).toMatchObject({ disabled: true })
    expect(settings.docs['enpoi-orchestration']?.value).toMatchObject({
      personas: { keeper: { provider: 'k2', model: 'm2' } },
      uiPreferences: { hiddenModels: { p: ['x', 'y'] } },
    })
    expect(settings.events.map(event => event.ns)).toEqual(['llm-pi-ai', 'enpoi-orchestration', 'enpoi-orchestration'])
  })

  it('refuses a non-user-owned pair at answer-only exposure', async () => {
    const { peer } = boot({ exposure: 'answer-only', localPairId: 'host-a' })
    await expect(peer.settingsGet({ target, participant }))
      .rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'settings-refused' } })
  })

  it('honors an explicit settings: allowed opt-in and settings: refused', async () => {
    const allowed = boot({ exposure: 'answer-only', settings: 'allowed' })
    await expect(allowed.peer.settingsGet({ target, participant })).resolves.toBeDefined()
    const refused = boot({ exposure: 'debug', localPairId: 'host-a', settings: 'refused' })
    await expect(refused.peer.settingsSet({ target, participant, changes: [{ kind: 'default-model', provider: 'a', model: 'b' }] }))
      .rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'settings-refused' } })
  })
})
