/**
 * Surface-restriction guard: the per-step tool surface must be upstream's
 * selection (not an assemble-pass list the model can still see around).
 *
 * Upstream's `PromptPresentation` carries no tool list, so the capabilities
 * policy is expressed as a scoped `tools.restrict()` deny set. These tests pin
 * both halves for every deny source:
 *   1. the request's tool list (the system-prompt assembly and its step
 *      admission) omits the hidden tool; and
 *   2. the hidden tool is refused at execution (UNKNOWN_TOOL), including on the
 *      nested-program admission path (`toolSet.view` → `tools.executable`),
 *      which is what `run_code` uses for subcalls.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { createScope, type Scope, type ScopeKey } from '@deepseek-ai/dsh-scope'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ToolRuntime, { defineTool, type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { stripUnavailableToolGuidance } from '../src/prompt-honesty'
import { surfaceDenySet, type SurfaceDenyInput } from '../src/surface'

/** A trivial registered capability. */
function tool(name: string) {
  return defineTool({
    name,
    description: `fixture ${name}`,
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
    },
    async execute() {
      return name
    },
  })
}

async function setup() {
  const ctx = new Context()
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  // The prompt-text scrub is the enpoi-capabilities `system-prompt/assemble`
  // waterfall (index.ts): mount that exact listener over the REAL exported
  // filter. Mounting the whole plugin here would also install its pre-execute
  // policy, which runs before registry lookup and would mask the UNKNOWN_TOOL
  // refusal this spec pins.
  await ctx.plugin({
    name: 'test:capabilities-prompt-honesty',
    inject: ['tools', 'systemPrompt'],
    apply(inner: Context): void {
      inner.on('system-prompt/assemble', (async (_assembly: unknown, context: unknown, next: () => Promise<unknown>) => {
        const assembled = (await next()) as {
          sections?: Array<{ name: string; order: number; text: string; interpolate?: boolean }>
        }
        if (!Array.isArray(assembled.sections)) return assembled
        const assembleContext = context as {
          scope?: unknown
          toolSet?: Parameters<typeof inner.tools.definitions>[1]
        } | undefined
        const advertised = new Set(inner.tools.definitions(
          assembleContext?.scope as never, assembleContext?.toolSet,
        ).map(tool => tool.name))
        const vocabulary = new Set(inner.tools.definitions().map(tool => tool.name))
        return { ...assembled, sections: stripUnavailableToolGuidance(assembled.sections, advertised, vocabulary) }
      }) as never)
    },
  } as never)
  return ctx
}

/** Mint a live agent scope the way AgentLoop does (an opaque key + its ctx). */
async function mintScope(ctx: Context, id: string): Promise<{ key: ScopeKey; scope: Scope }> {
  const key = { agentId: id } as ScopeKey
  let scope: Scope | undefined
  await ctx.plugin(Object.assign((inner: Context) => {
    scope = createScope(inner, key)
  }, { inject: ['tools', 'systemPrompt'] }))
  if (scope === undefined) throw new Error('scope was not created')
  return { key, scope }
}

/** Dispatch one raw call through the selected executor. */
async function executeOne(ctx: Context, agent: ScopeKey, name: string): Promise<ToolExecutionResult> {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: ToolCallId(`call-${name}`), name, arguments: '{}' }],
    signal: new AbortController().signal,
    agent: agent as unknown as Agent,
  })
  return batch.results[0]!.result
}

const UNIVERSE = ['bash', 'write', 'edit', 'plugin_manager', 'peer_switch_model', 'read', 'glob'] as const

describe('surfaceDenySet', () => {
  const base: SurfaceDenyInput = { universe: UNIVERSE, capabilityTools: {}, config: {} }

  it('removes a capability-disabled tool but never a PROTECTED one', () => {
    const deny = surfaceDenySet({ ...base, capabilityTools: { bash: false, read: false } })
    expect(deny).toContain('bash')
    expect(deny).not.toContain('read')
  })

  it('removes a policy-denied tool and keeps an answerable ask visible', () => {
    const deny = surfaceDenySet({
      ...base,
      universe: ['edit', 'write'],
      config: { tools: { edit: 'deny', write: 'ask' } },
    })
    expect(deny).toContain('edit')
    expect(deny).not.toContain('write')
  })

  it('vetoes mutations (incl. peer_*) in a read-only session', () => {
    const deny = surfaceDenySet({ ...base, sandboxMode: 'read-only' })
    for (const name of ['bash', 'write', 'edit', 'peer_switch_model']) expect(deny).toContain(name)
    expect(deny).not.toContain('read')
  })

  it('applies the worker/child role deny list', () => {
    const deny = surfaceDenySet({
      ...base,
      role: 'fixer',
      seatToolDenyDocument: { fixer: ['write', 'plugin_manager'] },
    })
    expect(deny).toEqual(expect.arrayContaining(['write', 'plugin_manager']))
  })

  it('applies the shipped SHIPPED_SEAT_TOOL_DENY when no override names the seat', () => {
    const deny = surfaceDenySet({ ...base, role: 'orchestrator' })
    expect(deny).toEqual(expect.arrayContaining(['plugin_manager', 'cordis_inspect_list', 'cordis_inspect_query']))
    // The creator seat keeps the group (the attach rule lives in tool-groups).
    expect(surfaceDenySet({ ...base, role: 'creator' })).not.toContain('plugin_manager')
  })

  it('removes tools of an MCP server outside the session world', () => {
    const deny = surfaceDenySet({
      ...base,
      universe: ['mcp__demo__mutate', 'mcp__kept__read', 'read'],
      mcpHiddenServers: new Set(['demo']),
    })
    expect(deny).toContain('mcp__demo__mutate')
    expect(deny).not.toContain('mcp__kept__read')
  })
})

interface Scenario {
  readonly title: string
  readonly deny: (universe: readonly string[]) => string[]
  readonly hidden: string
  readonly kept: string
}

const SCENARIOS: readonly Scenario[] = [
  {
    title: 'capability-disabled tool',
    hidden: 'bash',
    kept: 'read',
    deny: universe => surfaceDenySet({ universe, capabilityTools: { bash: false }, config: {} }),
  },
  {
    title: 'policy-deny tool',
    hidden: 'write',
    kept: 'read',
    deny: universe => surfaceDenySet({ universe, capabilityTools: {}, config: { tools: { write: 'deny' } } }),
  },
  {
    title: 'read-only session veto',
    hidden: 'edit',
    kept: 'read',
    deny: universe => surfaceDenySet({ universe, capabilityTools: {}, config: {}, sandboxMode: 'read-only' }),
  },
  {
    title: 'worker/child role deny',
    hidden: 'plugin_manager',
    kept: 'read',
    deny: universe => surfaceDenySet({
      universe,
      capabilityTools: {},
      config: {},
      role: 'fixer',
      seatToolDenyDocument: { fixer: ['plugin_manager'] },
    }),
  },
]

describe.each(SCENARIOS)('$title', scenario => {
  it('is absent from the request tool list and refused at execution', async () => {
    const ctx = await setup()
    try {
      for (const name of UNIVERSE) ctx.tools.register(tool(name))
      const { key, scope } = await mintScope(ctx, scenario.title)
      // 1d: prompt TEXT must not name a tool the final surface hides.
      scope.ctx.systemPrompt.section({
        name: 'test:surface-guide',
        order: 5000,
        text: `Call \`${scenario.hidden}\` for this fixture.\n\nKeep \`read\` available.`,
        interpolate: false,
      })
      const deny = scenario.deny(UNIVERSE)
      expect(deny).toContain(scenario.hidden)
      const lift = scope.ctx.tools.restrict({ deny })
      try {
        const assembly = await ctx.systemPrompt.assemble({ scope: key })
        const names = assembly.tools.map(candidate => candidate.name)
        expect(names).toContain(scenario.kept)
        expect(names).not.toContain(scenario.hidden)
        const guide = assembly.sections.find(section => section.name === 'test:surface-guide')
        expect(guide?.text ?? '').not.toContain(scenario.hidden)
        expect(guide?.text ?? '').toContain('read')

        const refused = await executeOne(ctx, key, scenario.hidden)
        expect(refused.isError).toBe(true)
        expect(refused.error?.info).toMatchObject({ code: 'UNKNOWN_TOOL' })

        const allowed = await executeOne(ctx, key, scenario.kept)
        expect(allowed.isError).toBe(false)

        // The nested-program path (`run_code` subcalls) resolves the SAME step
        // admission, so a hidden capability is not executable there either.
        const toolSet = await ctx.tools.resolve({
          agent: key as unknown as Agent,
          modelSelection: {} as never,
          signal: new AbortController().signal,
        })
        try {
          expect(ctx.tools.executable(scenario.hidden, key, toolSet)).toBeUndefined()
          expect(ctx.tools.executable(scenario.kept, key, toolSet)).toBeDefined()
        } finally {
          toolSet.dispose()
        }
      } finally {
        lift()
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
