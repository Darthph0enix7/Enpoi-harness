import { defineContentToolFixture, executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { mountWorkingDirectoryFixture } from '../../subagent/tests/working-directory-fixture.ts'
import { afterEach } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/types'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import { Session, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import * as mock from './scripted-provider.ts'
import type { Config as toolConfig } from '../src/index.ts'
import * as tool from '../src/index.ts'
import SubagentModelSelectionConfig from '../src/model-selection-settings.ts'

const contexts = new Set<Context>()
afterEach(async () => {
  for (const ctx of contexts) await ctx.fiber.dispose()
  contexts.clear()
})

/** Register a test context for awaited teardown. */
export function ownContext(ctx: Context): Context {
  contexts.add(ctx)
  return ctx
}

/** Shared non-aborted tool signal for package-local integration tests. */
export const testToolSignal = new AbortController().signal

/** Mount the real tool and service stack around one scripted subagent provider. */
const setupAgents = new WeakMap<Context, Agent>()
const setupProviders = new WeakMap<Context, Awaited<ReturnType<typeof mock.mountScriptedProvider>>>()
let setupAgentCounter = 0

/** Test-only opt-in translated to the real Host setting and Session path. */
type SetupConfig = toolConfig & {
  withModelSelection?: boolean
  /** Host setting sampled by a `withModelSelection` setup; defaults to enabled. */
  hostSelectionEnabled?: boolean
  parentAgentOptions?: AgentOptions
  /** Optional seed for the setup parent Session. */
  parentSeed?: readonly SessionEvent[]
  /** Test-only `enpoi-orchestration` document served through a stub Settings handle. */
  settingsDocument?: Record<string, unknown>
  /** Test-only stub Settings handle; takes precedence over {@link settingsDocument}. */
  settingsHandle?: tool.OrchestrationSettingsHandle
  /** Omit the whiteboard/compressor stubs, simulating a profile that mounts neither. */
  withoutKeepTools?: boolean
  /** Extra global tool stubs mounted after the defaults. */
  extraTools?: readonly string[]
}

/** Stub globals the availability specs audit against the live registry. */
export const TEST_REGISTERED_TOOLS = [
  'bash', 'read', 'grep', 'edit', 'write',
  'board_read', 'board_write', 'compressor_retrieve',
  'ctx_search', 'ctx_expand', 'run_session_script',
] as const

/** The keep-list stubs within {@link TEST_REGISTERED_TOOLS}. */
export const TEST_KEEP_TOOLS = [
  'board_read', 'compressor_retrieve', 'ctx_search', 'ctx_expand', 'run_session_script',
] as const

function registerStubTools(ctx: Context, withoutKeepTools: boolean, extraTools: readonly string[]): void {
  const defaults = withoutKeepTools
    ? TEST_REGISTERED_TOOLS.filter(name => !(TEST_KEEP_TOOLS as readonly string[]).includes(name))
    : TEST_REGISTERED_TOOLS
  for (const name of [...defaults, ...extraTools]) {
    ctx.tools.register(defineContentToolFixture({
      name,
      description: `stub ${name}`,
      parameters: {},
      execute: () => Promise.resolve([]),
    }))
  }
}

/** Build one parent Agent identity for scope-level composition tests. */
export function fakeAgent(id = 'parent-1'): Agent {
  const sessionId = brandString<SessionId>(id)
  return { id: sessionId, options: {}, session: Session.create(sessionId) } as unknown as Agent
}

const TEST_ALLOWED_MODELS = [
  'allowed-model', 'child-model', 'configured-model', 'current-model', 'fast-model',
  'other-model', 'parent-model', 'selected-model', 'unlisted-model',
].flatMap(model => [
  { provider: 'alpha', model },
  { provider: 'current-provider', model },
  { provider: 'missing', model },
])

export async function setup(toolConfig: SetupConfig, mockConfig: Partial<mock.Config> = {}): Promise<Context> {
  const ctx = ownContext(new Context())
  const {
    withModelSelection, hostSelectionEnabled = true, parentAgentOptions, parentSeed,
    settingsDocument, settingsHandle, withoutKeepTools, extraTools, ...config
  } = toolConfig
  if (settingsHandle !== undefined) {
    ctx.reflect.provide('settings', settingsHandle)
  } else if (settingsDocument !== undefined) {
    ctx.reflect.provide('settings', {
      describe: () => [{ ns: 'enpoi-orchestration', value: settingsDocument }],
    })
  }
  await mountAgentLoopTestDependencies(ctx)
  registerStubTools(ctx, withoutKeepTools === true, extraTools ?? [])
  if (withModelSelection === true) {
    await ctx.plugin(SubagentModelSelectionConfig, {
      enabled: hostSelectionEnabled,
      allowedModels: TEST_ALLOWED_MODELS,
    })
    await ctx.plugin(AgentLoop, { agents: [] })
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    const provider = await mock.mountScriptedProvider(ctx, { name: 'mock', ...mockConfig })
    setupProviders.set(ctx, provider)
    const handle = await ctx.agents.create({
      sessionId: brandString<SessionId>(`model-selection-setup-${++setupAgentCounter}`),
      ...parentSeed === undefined ? {} : { seed: parentSeed },
      ...parentAgentOptions !== undefined ? { agentOptions: parentAgentOptions } : {},
      setup: async (agentCtx) => {
        const fiber = agentCtx.inject(tool.inject, (runtimeCtx) => {
          tool.apply(runtimeCtx, { ...config, modelSelection: true, modelDiscovery: true })
        })
        await fiber.await()
      },
    })
    setupAgents.set(ctx, handle.agent)
    return ctx
  }
  await ctx.plugin(AgentLoop, { agents: [] })
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(SubagentRuntime)
  const provider = await mock.mountScriptedProvider(ctx, { name: 'mock', ...mockConfig })
  setupProviders.set(ctx, provider)
  await ctx.plugin(tool, config)
  const handle = await ctx.agents.create({
    sessionId: brandString<SessionId>(`tool-setup-${++setupAgentCounter}`),
    ...parentSeed === undefined ? {} : { seed: parentSeed },
    ...parentAgentOptions === undefined ? {} : { agentOptions: parentAgentOptions },
  })
  setupAgents.set(ctx, handle.agent)
  return ctx
}

/** Dispose the scripted provider mounted by {@link setup}. */
export async function disposeSetupProvider(ctx: Context): Promise<void> {
  const provider = setupProviders.get(ctx)
  if (provider === undefined) throw new Error('context has no setup provider')
  setupProviders.delete(ctx)
  await provider.dispose()
}

/** Return the real Agent created for a settings-controlled setup. */
export function modelSelectionSetupAgent(ctx: Context): Agent {
  const agent = setupAgents.get(ctx)
  if (agent === undefined) throw new Error('context has no model-selection setup Agent')
  return agent
}

let callCounter = 0

/** Execute the registered subagent tool through the real ToolRuntime pipeline. */
export async function callSubagent(
  ctx: Context,
  args: unknown,
  over: { agent?: Agent | undefined; signal?: AbortSignal } = {},
) {
  // Distinguish "no override" (use a default agent) from an explicit
  // `{ agent: undefined }` (test the no-agent path). Under
  // exactOptionalPropertyTypes the key is omitted rather than set to undefined.
  const agent = 'agent' in over ? over.agent : setupAgents.get(ctx)
    ?? (await ctx.agents.create({ sessionId: brandString<SessionId>(`tool-call-parent-${++setupAgentCounter}`) })).agent
  // Role is mandatory at the tool boundary; a call without an explicit role
  // defaults to `fixer` for these specs. Refusal specs opt out with the
  // test-only `inferRole: true` marker (stripped before execution).
  const delegated = ((): unknown => {
    if (typeof args !== 'object' || args === null) return args
    const { inferRole, ...rest } = args as Record<string, unknown>
    if (inferRole === true) return rest
    return Object.hasOwn(args, 'role') ? args : { role: 'fixer', ...args }
  })()
  return executeToolFixture(ctx, {
    signal: testToolSignal,
    callId: brandString<ToolCallId>(`call-${++callCounter}`),
    name: 'subagent',
    arguments: delegated,
    ...agent ? { agent } : {},
    ...over.signal ? { signal: over.signal } : {},
  })
}

/** Join text blocks from one rendered tool result. */
export function text(result: { content: readonly { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}
