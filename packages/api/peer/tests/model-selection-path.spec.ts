/**
 * `peer.selectModel` and create-time routing take the same
 * `sessionController.selectModel` path the user's own picker uses, so the
 * durable `model/selection` event the target's picker/badge/header listen to
 * is emitted exactly once per applied change, attributed to the peer.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { PeerService } from '../src/host.ts'
import type { PeerModelSelection, PeerRoutingPolicy, PeerRoutingService, PeerRoutingVerdict } from '../src/types.ts'

const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

class FixedRouting implements PeerRoutingService {
  async evaluate(_policy: PeerRoutingPolicy, selection: PeerModelSelection): Promise<PeerRoutingVerdict> {
    return { allowed: true, selection }
  }
  async discover(): Promise<never> {
    throw new Error('not used')
  }
}

interface Harness {
  readonly peer: PeerService
  readonly selections: Array<{ readonly provider: string; readonly model: string; readonly persistDefault?: boolean }>
  readonly events: Array<{ readonly type: string; readonly provider: string; readonly model: string }>
}

function boot(): Harness {
  const root = mkdtempSync(join(tmpdir(), 'peer-model-path-'))
  roots.push(root)
  writeFileSync(join(root, 'pairings.yaml'), [
    'version: 1',
    'device: host-a',
    'pairings:',
    '  - alias: routed',
    '    peer: device-b',
    '    exposure: debug',
    '    sessionId: s1',
    '    insecure: true',
    '    create: {}',
    '    allowedWorkspaces:',
    `      - ${root}`,
    '    routing:',
    '      allowSwitch: idle-only',
    "      allowModels: ['scripted/*']",
  ].join('\n'))
  const selections: Harness['selections'] = []
  const events: Harness['events'] = []
  const ctx = new Context()
  contexts.push(ctx)
  ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'scripted', model: 'default' }) } as never)
  ctx.provide('agents', { list: () => [], get: () => undefined } as never)
  ctx.provide('sessionController', {
    executionState: () => undefined,
    create: async () => ({ sessionId: 'created-1' }),
    selectModel: async (request: { provider: string; model: string; persistDefault?: boolean }) => {
      selections.push({
        provider: request.provider,
        model: request.model,
        ...(request.persistDefault === undefined ? {} : { persistDefault: request.persistDefault }),
      })
      // The real controller appends this durable event; the UI's picker, chat
      // badge, and session header all derive from it.
      events.push({ type: 'model/selection', provider: request.provider, model: request.model })
      return { selected: { provider: request.provider, model: request.model } }
    },
  } as never)
  ctx.provide('sessionQuery', {
    observeSession: async () => ({ header: { id: 's1', cwd: root }, cursor: 0, events: [], projections: undefined, [Symbol.dispose]: () => {} }),
    listSessions: async () => [],
  } as never)
  ctx.provide('peerRouting', new FixedRouting() as never)
  const peer = new PeerService(ctx, {
    pairingsPath: join(root, 'pairings.yaml'),
    bindingsPath: join(root, 'peer-state.json'),
    receiptsPath: join(root, 'receipts.json'),
  })
  return { peer, selections, events }
}

describe('peer model selection uses the user picker path', () => {
  it('emits the durable model/selection event exactly once and attributes it', async () => {
    const { peer, selections, events } = boot()
    const value = await peer.selectModel({
      target: { kind: 'alias', alias: 'routed' as never },
      participant: { kind: 'peer', name: 'laptop' },
      requestId: 'sw-path' as never,
      provider: 'scripted',
      model: 'switched',
    })
    expect(value.accepted).toBe(true)
    expect(value.selected).toEqual({ provider: 'scripted', model: 'switched' })
    // One call, same controller path, and no deployment-default write.
    expect(selections).toEqual([{ provider: 'scripted', model: 'switched', persistDefault: false }])
    expect(events).toEqual([{ type: 'model/selection', provider: 'scripted', model: 'switched' }])
    const state = await peer.state({ target: { kind: 'alias', alias: 'routed' as never } })
    expect(state.state.lastParticipantAction).toMatchObject({
      action: 'model-change',
      actor: { kind: 'peer', name: 'laptop' },
      detail: 'scripted/switched',
    })
  })

  it('never touches the deployment default when create-time routing applies', async () => {
    const { peer, selections } = boot()
    await peer.create({
      alias: 'routed' as never,
      participant: { kind: 'peer', name: 'laptop' },
      provider: 'scripted',
      model: 'created-route',
    })
    expect(selections).toEqual([{ provider: 'scripted', model: 'created-route', persistDefault: false }])
  })
})
