/** PTC execution plugin for the mounting Agent, preset, or deployment scope. @module */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { RUN_CODE_NAME, ToolNotFoundError, projectToolSchema } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolExecutor, ToolModelInput, ToolPromptSection, ToolBatchInput, ToolBatchResult } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline, executeToolBatch, toolErrorMessage } from '@deepseek-ai/dsh-tools/pipeline'
import { createRunCodeTransport, requirePtcRuntime } from './ptc.ts'
import { renderToolsSdk } from './ts-types.ts'
import { Config } from './config.ts'
import { PtcCalls } from './ptc-calls.ts'
import { CodeResetFailedError } from './errors.ts'

const PTC_ONLY_INSTRUCTION = `\`${RUN_CODE_NAME}\` is the only tool you can call directly — a tool call naming any other tool fails. Reach every tool the SDK declares below from inside the program.`

/**
 * Options for an executor built directly rather than through the plugin row.
 * The plugin always selects the pure program-only surface; the presentation
 * selector's deprecated `both` mode constructs the direct variant.
 */
export interface PtcExecutorOptions {
  /**
   * Also present every visible capability as a direct native call beside
   * `run_code`. A direct call and a program subcall then share the same
   * guarded pipeline, so `tools/pre-execute`, approvals, scoped restrictions,
   * and the registered tool body all behave identically.
   */
  readonly directNative?: boolean
}

/** Runs programs whose nested tool calls use the shared guarded invocation pipeline. */
export class PtcExecutor implements ToolExecutor {
  readonly sections: readonly ToolPromptSection[]
  private readonly pipeline: ToolExecutionPipeline
  private readonly config: Config
  private readonly directNative: boolean
  private ptcTransport: ToolDefinition | undefined
  private readonly calls: PtcCalls

  constructor(
    private readonly ctx: Context,
    config: Partial<Config> = {},
    private readonly maxParallel: () => number = () => 10,
    options: PtcExecutorOptions = {},
  ) {
    this.config = Config(config)
    this.calls = new PtcCalls(ctx)
    this.directNative = options.directNative === true
    const tools = ctx.tools
    this.sections = [
      // The collapse rule is false in `both`: native calls execute there, so
      // stating "run_code is the only tool" would make the model avoid tools
      // the same prompt advertises. The SDK section stays in both modes.
      ...this.directNative
        ? []
        : [{
          name: 'tools:ptc-only',
          order: ctx.systemPrompt.getSectionOrder('PTC_ONLY'),
          text: PTC_ONLY_INSTRUCTION,
          interpolate: false,
          omitWhenEmpty: true,
        }],
      {
        name: 'tools:sdk',
        order: ctx.systemPrompt.getSectionOrder('TOOLS_SDK'),
        // A scoped veto of the transport removes the program surface entirely;
        // in `both` mode the SDK would otherwise describe sandboxed bindings of
        // tools the same prompt already presents as direct calls.
        text: (visible, scope) => this.directNative && scope !== undefined && this.ctx.tools.denies(RUN_CODE_NAME, scope)
          ? ''
          : this.renderSdk(visible),
        interpolate: false,
        omitWhenEmpty: true,
      },
    ]
    this.pipeline = new ToolExecutionPipeline(ctx, {
      // A scoped `tools.restrict({ deny: [run_code] })` is an executable veto of
      // the presentation transport itself: without this check the transport
      // short-circuits the registry and a denied run_code would still run.
      get: (name, scope, toolSet) => name === RUN_CODE_NAME
        ? (tools.denies(RUN_CODE_NAME, scope) ? undefined : this.requirePtcTransport())
        : tools.executable(name, scope, toolSet),
      reject: (name, nested) => !this.directNative && !nested && name !== RUN_CODE_NAME
        ? new ToolNotFoundError(name, `only \`${RUN_CODE_NAME}\` is callable directly — call \`${name}\` from inside a \`${RUN_CODE_NAME}\` program instead`)
        : undefined,
    })
  }

  /**
   * Describe the model's callable tools.
   * @param _tools - currently visible capability definitions, after scoped restrictions.
   * @param scope - viewing agent scope; the minimal core addition is to pass the
   *   assembly scope here so a denied transport is not advertised.
   * @returns the reserved transport schema, or none when the scope denies it.
   */
  describe(tools: readonly ToolDefinition[], scope?: ScopeKey): ToolModelInput {
    const transportDenied = scope !== undefined && this.ctx.tools.denies(RUN_CODE_NAME, scope)
    if (!this.directNative) {
      if (transportDenied) {
        // Keep the name in the order-validation universe so a configured
        // toolOrder naming the transport does not become an unknown-name error.
        return { schemas: [], knownNames: [RUN_CODE_NAME] }
      }
      return { schemas: [projectToolSchema(this.requirePtcTransport(), false)], knownNames: [RUN_CODE_NAME] }
    }
    // `both` keeps every native schema when the transport is vetoed; only the
    // denied `run_code` disappears. A configured toolOrder may name either form.
    const nativeNames = tools.map(definition => definition.name)
    const schemas = tools.map(definition => projectToolSchema(definition, false))
    if (transportDenied) return { schemas, knownNames: nativeNames }
    return {
      schemas: [...schemas, projectToolSchema(this.requirePtcTransport(), false)],
      knownNames: [...nativeNames, RUN_CODE_NAME],
    }
  }

  private renderSdk(tools: readonly ToolDefinition[]): string {
    const runtime = requirePtcRuntime(this.ctx)
    return renderToolsSdk(tools.map(definition => ({
      ...projectToolSchema(definition, false),
      output: definition.output.schema,
    })), runtime.programFormat)
  }

  execute(input: ToolBatchInput): Promise<ToolBatchResult> {
    return executeToolBatch(input, this.pipeline, this.maxParallel)
  }

  /**
   * Clear one Agent's retained environment without executing program code.
   * Cancellation or Agent disposal can discard the queued notice after state is cleared.
   * @param agent - Exact owner supplied to program executions.
   * @returns After process and nested-call cleanup and a queued model-visible state-loss notice.
   * @throws Error if no supported runtime is available, without changing admission.
   * @throws CodeResetFailedError if the runtime does not retain state, without changing admission;
   * or if cleanup or notice admission fails, blocking programs until a reset retry succeeds.
   */
  async reset(agent: Agent): Promise<void> {
    const runtime = requirePtcRuntime(this.ctx)
    if (!runtime.retainsState) throw new CodeResetFailedError('The PTC runtime does not retain an environment')
    try {
      await this.calls.reset(agent.session.id, () => runtime.release(agent), () => {
        agent.inject(createUserMessage({
          content: [{ type: 'text', text: 'Program environment reset; retained variables cleared. Completed tool effects remain.' }],
          source: { kind: 'ptc-mode' },
        }))
      })
    } catch (error) {
      throw new CodeResetFailedError(`Program environment reset failed: ${toolErrorMessage(error)}. State may not be cleared; retry the host reset before running more code.`)
    }
  }

  /** Keep the reserved transport outside registered capabilities and their restrictions. */
  private requirePtcTransport(): ToolDefinition {
    this.ptcTransport ??= createRunCodeTransport(this.ctx, this.pipeline, this.config, this.calls)
    return this.ptcTransport
  }
}

export { Config } from './config.ts'
export { CodeRunFailedError, CodeResetFailedError } from './errors.ts'
export type { CodeRunErrorCode } from './errors.ts'
export type { PtcDispatchLog } from './runtime-types.ts'
export type { PtcDispatchStartEventData, PtcDispatchEventData } from './types.ts'
export { jsonSchemaToTs, renderToolsSdk, type ToolSdkSchema } from './ts-types.ts'

/** Cordis plugin name. */
export const name = 'ptc-tool-executor'
/** Activate the executor only while its registry, prompt service, and runtime are available. */
export const inject = ['tools', 'systemPrompt', 'ptcRuntime']

/**
 * Select PTC execution in the mounting scope.
 * Schema projection and execution reject unsupported runtime languages.
 * @param ctx - context owning this executor's selection and lifetime.
 * @param config - timeout-based subcall allowance and concurrency limits.
 */
export function apply(ctx: Context, config: Config): void {
  ctx.tools.setExecutor(new PtcExecutor(ctx, config))
}
