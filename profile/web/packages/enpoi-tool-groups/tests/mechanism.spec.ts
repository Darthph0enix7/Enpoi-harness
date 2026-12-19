/**
 * Real-composition check (no live session, no HTTP): the built plugin against
 * the REAL `ToolRuntime` + `SystemPrompt` services. Proves the two load-bearing
 * facts the live mount depends on:
 *   1. a restriction installed through a scope tagged with the agent key hides
 *      inherited tools from `tools.schemas(agent)` and lifts cleanly;
 *   2. the plugin hides exactly the 13 on-demand members, keeps static tools,
 *      and reveals a group only after `attach` + `turn/end`.
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { createScope } from '@deepseek-ai/dsh-scope'
import { apply } from '../src/index.js'

const PEER = ['peer_status', 'peer_sessions', 'peer_find', 'peer_read', 'peer_create', 'peer_archive', 'peer_ask', 'peer_asks', 'peer_answer', 'peer_cancel', 'peer_dispatch', 'peer_result']
const DEBUG = ['diagnostics_report', 'session_debug', 'session_event_trace', 'session_trace']
const RECALL = ['session_event_read', 'session_event_search', 'session_search']

function fixtureTool(name: string) {
  return {
    name,
    description: `${name} fixture`,
    parameters: {},
    output: { schema: { type: 'string' }, render: () => [] },
    execute: async () => 'ok',
  }
}

/**
 * Structural Session for the merge's projection registry: the real
 * `SessionProjectionRegistry` folds `session/event` emissions and reads the
 * Session header, inherited count and snapshot, so a bare append list is not
 * enough at a turn boundary.
 */
function fakeAgentSession(id: string) {
  const events: Array<{ type: string; data?: unknown; seq: number }> = []
  return {
    id,
    header: { id },
    inheritedEventCount: 0,
    get seq() { return events.length },
    eventAt: (seq: number) => events[seq],
    snapshotEvents: () => [...events],
    append: (type: string, data: Record<string, unknown>) => {
      const event = { type, data, seq: events.length }
      events.push(event)
      return event
    },
  }
}

async function setup() {
  const ctx = new Context()
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  for (const name of [...PEER, ...DEBUG, ...RECALL, 'read', 'bash', 'synthetic_ungrouped']) ctx.tools.register(fixtureTool(name) as never)
  return ctx
}

describe('real composition: scope filter + plugin', () => {
  it('hides and restores an inherited tool through a scope tagged with the agent', async () => {
    const ctx = await setup()
    try {
      const agentKey = { id: 'agent-mechanism' }
      let scope: ReturnType<typeof createScope> | undefined
      await ctx.plugin({
        name: 'raw-probe',
        inject: ['tools'],
        apply(probeCtx: any) { scope = createScope(probeCtx, agentKey) },
      } as never)
      expect(ctx.tools.schemas(agentKey).map(tool => tool.name)).toContain('peer_ask')
      const lift = scope!.ctx.tools.restrict({ deny: ['peer_ask'] })
      expect(ctx.tools.schemas(agentKey).map(tool => tool.name)).not.toContain('peer_ask')
      lift()
      expect(ctx.tools.schemas(agentKey).map(tool => tool.name)).toContain('peer_ask')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('a direct-call admission token never exposes a hidden tool to a concurrent model step', async () => {
    const ctx = await setup()
    try {
      const session = fakeAgentSession('session-direct-race')
      const agent = { id: 'agent-direct-race', session }
      const projections = { stateOf: () => undefined }
      const settings = { get: () => undefined }
      await ctx.plugin({
        name: 'tool-groups-direct-race',
        inject: ['tools', 'systemPrompt'],
        apply(probeCtx: any) { apply(probeCtx, { seat: 'orchestrator' }, { projections, settings, log: () => {} }) },
      } as never)
      const definition = ctx.tools.get('tool_groups')
      expect(definition).toBeDefined()
      await definition!.execute({ action: 'list' }, { agent } as never)
      expect(ctx.tools.schemas(agent).map(tool => tool.name)).not.toContain('peer_status')

      const call = (callId: string) => executeModelToolFixture(ctx, {
        signal: new AbortController().signal,
        callId: callId as never,
        name: 'peer_status',
        arguments: {},
        agent: agent as never,
      })

      // A hidden tool is refused for the model step before any direct call.
      expect((await call('c-model-before')).isError).toBe(true)

      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      let entered!: () => void
      const inside = new Promise<void>(resolve => { entered = resolve })
      const direct = ctx.tools.withToolAdmission(['peer_status'], async () => {
        entered()
        await gate
        return await call('c-direct')
      })
      await inside
      // While the direct call is parked inside its admission token, a concurrent
      // model step on the same agent still cannot see or execute the tool.
      expect(ctx.tools.schemas(agent).map(tool => tool.name)).not.toContain('peer_status')
      expect((await call('c-model-concurrent')).isError).toBe(true)
      release()
      const directResult = await direct
      expect(directResult.isError, JSON.stringify(directResult.content)).toBe(false)
      // After the direct call the shared model surface is unchanged.
      expect(ctx.tools.schemas(agent).map(tool => tool.name)).not.toContain('peer_status')
      expect((await call('c-model-after')).isError).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('hides exactly the on-demand members and reveals an attached group at the turn boundary', async () => {
    const ctx = await setup()
    try {
      const appended: Array<{ type: string; data: any }> = []
      const projected = { attached: null as string[] | null }
      const session = fakeAgentSession('session-plugin')
      const append = session.append
      session.append = (type: string, data: Record<string, unknown>) => {
        const event = append(type, data)
        appended.push({ type, data })
        if (type === 'tool-groups/change') projected.attached = data.attached as string[] | null
        return event
      }
      const agent = { id: 'agent-plugin', session }
      const projections = { stateOf: () => ({ attached: projected.attached }) }
      const settings = {
        get: (ns: string) => (ns === 'enpoi-orchestration'
          ? { toolGroups: { seats: { orchestrator: { preAttach: [] } } } }
          : undefined),
      }
      await ctx.plugin({
        name: 'tool-groups-probe',
        inject: ['tools', 'systemPrompt'],
        apply(probeCtx: any) { apply(probeCtx, { seat: 'orchestrator' }, { projections, settings, log: () => {} }) },
      } as never)

      const definition = ctx.tools.get('tool_groups')
      expect(definition).toBeDefined()
      await definition!.execute({ action: 'list' }, { agent } as never)
      const base = ctx.tools.schemas(agent).map(tool => tool.name)
      expect([...PEER, ...DEBUG].every(name => !base.includes(name))).toBe(true)
      expect(['read', 'bash'].every(name => base.includes(name))).toBe(true)
      // C5: the recall family is static — never hidden, attached or not.
      expect(RECALL.every(name => base.includes(name))).toBe(true)
      // The ungrouped tool is not a group member: it must stay present.
      expect(base).toContain('synthetic_ungrouped')

      await definition!.execute({ action: 'attach', group: 'peer' }, { agent } as never)
      expect(appended.at(-1)).toEqual({ type: 'tool-groups/change', data: { attached: ['peer'], v: 2 } })

      // Before the boundary the peer tool is not callable: the call must carry
      // the next-turn hint, not a bare UNKNOWN_TOOL.
      const execute = (callId: string, name: string) => executeModelToolFixture(ctx, {
        signal: new AbortController().signal,
        callId: callId as never,
        name,
        arguments: {},
        agent: agent as never,
      })
      const pending = await execute('c-pending', 'peer_status')
      expect(pending.isError).toBe(true)
      expect(JSON.stringify(pending.content)).toContain('End your turn now')
      // P1 regression: the discovery listing follows the SAME schema and
      // executor guard; an attach this turn must not leave it callable.
      expect(base).not.toContain('peer_sessions')
      const pendingSessions = await execute('c-pending-sessions', 'peer_sessions')
      expect(pendingSessions.isError).toBe(true)
      expect(JSON.stringify(pendingSessions.content)).toContain('End your turn now')

      ctx.emit('session/event', agent.session as never, { type: 'turn/end', data: { turn: 1 }, seq: agent.session.seq } as never)
      const after = ctx.tools.schemas(agent).map(tool => tool.name)
      expect(PEER.every(name => after.includes(name))).toBe(true)
      expect(DEBUG.every(name => !after.includes(name))).toBe(true)
      expect(after).toContain('synthetic_ungrouped')
      expect(RECALL.every(name => after.includes(name))).toBe(true)

      const settled = await execute('c-settled', 'peer_status')
      expect(settled.isError).toBe(false)
      const settledSessions = await execute('c-settled-sessions', 'peer_sessions')
      expect(settledSessions.isError).toBe(false)

      // Detach is durable at the next boundary but MUST NOT shrink `tools[]`
      // mid-epoch: the schema stays presented (append-only cache prefix) while
      // the executor refuses the call with an explicit re-attach hint.
      await definition!.execute({ action: 'detach', group: 'peer' }, { agent } as never)
      ctx.emit('session/event', agent.session as never, { type: 'turn/end', data: { turn: 2 }, seq: agent.session.seq } as never)
      const detached = ctx.tools.schemas(agent).map(tool => tool.name)
      expect(PEER.every(name => detached.includes(name))).toBe(true)
      const refused = await execute('c-refused-sessions', 'peer_sessions')
      expect(refused.isError).toBe(true)
      expect(JSON.stringify(refused.content)).toContain('detached;')

      // The compaction cut is the epoch boundary: there the presented set is
      // rebuilt compactly and the detached family leaves the schema list.
      ctx.emit('session/event', agent.session as never, { type: 'compaction/end', data: { compactionId: 'c1' }, seq: agent.session.seq } as never)
      const compacted = ctx.tools.schemas(agent).map(tool => tool.name)
      expect(PEER.every(name => !compacted.includes(name))).toBe(true)
      expect(DEBUG.every(name => !compacted.includes(name))).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('a mid-session seat switch lifts the previous seat filter instead of intersecting it', async () => {
    const ctx = await setup()
    const scopes: Array<ReturnType<typeof createScope>> = []
    try {
      const session = fakeAgentSession('session-seat-switch')
      const agent = { id: 'agent-seat-switch', session }
      ctx.provide('agents', { get: (id: string) => id === session.id ? agent : undefined } as never)
      const projections = { stateOf: () => undefined }
      const settings = { get: () => undefined }
      for (const name of ['plugin_manager', 'cordis_inspect']) ctx.tools.register(fixtureTool(name) as never)
      const mountSeat = async (seat: 'orchestrator' | 'creator') => {
        const scope = createScope(ctx, {})
        scopes.push(scope)
        await scope.ctx.plugin({
          name: `tool-groups-seat-${seat}`,
          inject: ['tools', 'systemPrompt'],
          apply(probeCtx: any) { apply(probeCtx, { seat }, { projections, settings, log: () => {} }) },
        } as never)
      }
      // Production retains one instance per preset generation. Start on the
      // orchestrator generation, whose filter must hide the creator group.
      await mountSeat('orchestrator')
      ctx.emit('agent/created', { agent } as never)
      expect(ctx.tools.schemas(agent).map(tool => tool.name)).not.toContain('plugin_manager')

      // The switch rebinds the agent to the (already retained) creator
      // generation, whose instance installs its own filter; the previous
      // generation's filter must be LIFTED, never intersected.
      await mountSeat('creator')
      ctx.emit('session/event', session as never, { type: 'agent-preset/selected', data: { agentPreset: 'creator' }, seq: 1 } as never)
      const after = ctx.tools.schemas(agent).map(tool => tool.name)
      // The creator seat's own authoring group is present...
      expect(after).toContain('plugin_manager')
      expect(after).toContain('cordis_inspect')
      // ...and the previous orchestrator filter (which denied it) was lifted,
      // while the creator filter still hides the peer family.
      expect(after).not.toContain('peer_ask')
    } finally {
      for (const scope of scopes) await scope.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('applies an operator-defined custom group through the real registry', async () => {
    const ctx = await setup()
    try {
      const appended: Array<{ type: string; data: any }> = []
      const projected = { attached: null as string[] | null }
      const session = fakeAgentSession('session-custom')
      const append = session.append
      session.append = (type: string, data: Record<string, unknown>) => {
        const event = append(type, data)
        appended.push({ type, data })
        if (type === 'tool-groups/change') projected.attached = data.attached as string[] | null
        return event
      }
      const agent = { id: 'agent-custom', session }
      const projections = { stateOf: () => ({ attached: projected.attached }) }
      const settings = {
        get: (ns: string) => (ns === 'enpoi-orchestration'
          ? { toolGroups: { groups: { house: { purpose: 'owner tools', members: ['synthetic_ungrouped'] } } } }
          : undefined),
      }
      await ctx.plugin({
        name: 'tool-groups-custom-probe',
        inject: ['tools', 'systemPrompt'],
        apply(probeCtx: any) { apply(probeCtx, { seat: 'orchestrator' }, { projections, settings, log: () => {} }) },
      } as never)

      // The custom on-demand group owns the previously ungrouped fixture tool:
      // detached, it is denied like any other on-demand member. The `list`
      // call drives the plugin's ensure for this agent (no `agent/created`
      // event exists in this harness).
      const definition = ctx.tools.get('tool_groups')
      await definition!.execute({ action: 'list' }, { agent } as never)
      const base = ctx.tools.schemas(agent).map(tool => tool.name)
      expect(base).not.toContain('synthetic_ungrouped')

      const attached = await definition!.execute({ action: 'attach', group: 'house' }, { agent } as never) as { ok: boolean }
      expect(attached.ok).toBe(true)
      expect(appended.at(-1)).toEqual({ type: 'tool-groups/change', data: { attached: ['house'], v: 2 } })

      ctx.emit('session/event', agent.session as never, { type: 'turn/end', data: { turn: 1 }, seq: agent.session.seq } as never)
      expect(ctx.tools.schemas(agent).map(tool => tool.name)).toContain('synthetic_ungrouped')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('real composition: per-action meta-tool policy ordering', () => {
  it('list short-circuits a pre-registered ask layer; an undeclared attach reaches it', async () => {
    const ctx = await setup()
    try {
      // Simulates the capability policy layer, registered BEFORE the plugin
      // mounts (the production order). `prepend` must put the plugin's allow
      // ahead of it or the ask would win for every action.
      let asked = 0
      ctx.on('tools/pre-execute', (_exec: unknown, _next: unknown) => {
        asked += 1
        return Promise.resolve({ kind: 'ask', reason: 'unconfigured tool tool_groups requires approval (default)' })
      })
      const projections = { stateOf: () => ({ attached: null }) }
      const settings = {
        get: (ns: string) => (ns === 'enpoi-orchestration'
          ? { toolGroups: { seats: { broker: { preAttach: ['debug'] } } } }
          : undefined),
      }
      await ctx.plugin({
        name: 'tool-groups-policy-probe',
        inject: ['tools', 'systemPrompt'],
        apply(probeCtx: any) { apply(probeCtx, { seat: 'orchestrator' }, { projections, settings, log: () => {} }) },
      } as never)
      const session = fakeAgentSession('session-policy')
      session.append = () => ({ type: 'noop', data: {}, seq: session.seq })
      const agent = {
        id: 'agent-policy',
        session: {
          ...session,
          ownEvents: () => [{ type: 'subagent/descriptor', data: { label: 'roundtable seat: pragmatist' } }],
        },
      }
      const call = (callId: string, args: Record<string, unknown>) => executeModelToolFixture(ctx, {
        signal: new AbortController().signal,
        callId: callId as never,
        name: 'tool_groups',
        arguments: args,
        agent: agent as never,
      })

      const listed = await call('c-list', { action: 'list' })
      expect(listed.isError).toBe(false)
      expect(asked).toBe(0)

      const attached = await call('c-attach', { action: 'attach', group: 'peer' })
      expect(asked).toBe(1)
      expect(attached.isError).toBe(true)
      expect(JSON.stringify(attached.content)).toContain('unconfigured tool tool_groups requires approval')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
