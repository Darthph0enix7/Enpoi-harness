/**
 * Shared messaging, inbox waiting, interruption, and child discovery tools.
 * They perform no lifecycle routing of their own —
 * residency, cold resume, and interrupt authorization belong to the subagent
 * service — and they live apart from the provider-bound
 * `@deepseek-ai/dsh-tool-subagent` instances so multiple delegation tools share
 * one control API.
 * @module @deepseek-ai/dsh-tool-subagent-control
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { ROOT_AGENT_NAME } from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-agent-team'
import { registerChildQuestionTools } from './child-question-tools.ts'
import { registerListAgents } from './list-agents.ts'
import { registerWaitAgent } from './wait-agent.ts'

export const name = 'tool-subagent-control'
export const inject = ['tools', 'subagents', 'agents', 'systemPrompt']

/** Optional subagent control tools. */
export interface Config {
  /** Register `interrupt_agent`. Defaults to true; false leaves the service API available. */
  interrupt?: boolean
}

/** Loader schema for optional subagent control tools. */
export const Config: z<Config> = z.object({
  interrupt: z.boolean().default(true),
})

/**
 * Register the shared subagent control and discovery tools.
 * @param ctx - context carrying tools, subagents, live Agents, and prompt assembly.
 * @param config - optional tool registration settings.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const interrupt = config.interrupt !== false
  const listAgents = registerListAgents(ctx)
  registerWaitAgent(ctx)
  registerChildQuestionTools(ctx)
  ctx.tools.register(defineTool({
    name: 'switch_child_model',
    description:
      'Switch the model route of a live child subagent, for example one waiting for a provider quota reset. '
      + 'ONLY call this when the user asked for the switch or explicitly permitted changing the child\'s model; '
      + 'otherwise ask the user how to continue. '
      + 'The parent must NOT switch a child\'s model on its own by default.',
    parameters: {
      agent: {
        type: 'string',
        required: true,
        description: 'The name of the child agent (or its session id).',
      },
      model: {
        type: 'string',
        description: 'New route as "provider/model". Mutually exclusive with chain.',
      },
      chain: {
        type: 'string',
        description: 'Model-group id to route the child through (its first link is selected and the group stays attached). Mutually exclusive with model.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          childId: { type: 'string', required: true },
          provider: { type: 'string', required: true },
          model: { type: 'string', required: true },
          chain: { type: 'string' },
          restarted: { type: 'boolean', required: true },
        },
      },
      render: (args, value) => [{
        type: 'text',
        text: `child ${args.agent} switched to ${value.provider}/${value.model}`
          + `${value.chain === undefined ? '' : ` (group ${value.chain})`}`
          + `${value.restarted ? '; parked wait cancelled and task continued' : ''}`,
      }],
    },
    async execute(args, exec) {
      const caller = exec.agent
      if (!caller) throw new ToolContextUnavailableError('switch_child_model requires a calling agent (exec.agent was undefined)')
      const hasModel = typeof args.model === 'string' && args.model.trim().length > 0
      const hasChain = typeof args.chain === 'string' && args.chain.trim().length > 0
      if (hasModel === hasChain) throw new Error('switch_child_model requires exactly one of model ("provider/model") or chain')
      const targetId = await ctx.subagents.resolveName(caller, args.agent, exec.signal)
      let route: { provider: string; model: string; chain?: string }
      if (hasChain) {
        const chainId = String(args.chain ?? '').trim()
        const chains = ctx.get('modelChains') as
          | { resolve?: (id: string) => { links?: readonly { provider: string; model: string }[] } | undefined }
          | undefined
        let resolved = chains?.resolve?.(chainId)
        if ((resolved?.links?.length ?? 0) === 0 && chains !== undefined && 'resolveWhenReady' in chains) {
          type ReadyChains = {
            resolveWhenReady: (id: string, o?: unknown) => Promise<{ links?: readonly { provider: string; model: string }[] } | undefined>
          }
          resolved = await (chains as unknown as ReadyChains)
            .resolveWhenReady(chainId, { timeoutMs: 10_000, signal: exec.signal })
        }
        const link = resolved?.links?.[0]
        if (link === undefined) throw new Error(`model group "${chainId}" is unknown or has no usable links`)
        route = { provider: link.provider, model: link.model, chain: chainId }
      } else {
        const raw = String(args.model ?? '').trim()
        const slash = raw.indexOf('/')
        if (slash <= 0 || slash === raw.length - 1) throw new Error('model must be supplied as "provider/model"')
        route = { provider: raw.slice(0, slash), model: raw.slice(slash + 1) }
      }
      const result = await ctx.subagents.switchChildModel(caller, targetId, route)
      return {
        childId: result.childId,
        provider: result.provider,
        model: result.model,
        ...result.chain === undefined ? {} : { chain: result.chain },
        restarted: result.restarted,
      }
    },
  }))
  const sendMessage = defineTool({
    name: 'send_message',
    description:
      'Send a follow-up into an existing child session by id. Recovery only: when a background child stopped before its '
      + 'end result, its settlement notice names the session id and the stop reason — inspect that session, then continue '
      + 'it here instead of re-briefing a fresh child. A working child receives it at its next step; an idle child resumes '
      + 'with its full history. Returns delivery confirmation, not the child\'s answer. New work is always a fresh subagent '
      + 'dispatch.',
    parameters: {
      agent: {
        type: 'string',
        required: true,
        description: 'The name of another agent in your subagent tree, as shown by list_agents.',
      },
      message: {
        type: 'string',
        required: true,
        description: 'The message to deliver to the agent.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          messageId: { type: 'string', required: true },
        },
      },
      render: (args, _value) => [{
        type: 'text',
        text: `message delivered to agent ${args.agent}`,
      }],
    },
    async execute(args, exec) {
      const sender = exec.agent
      if (!sender) {
        throw new ToolContextUnavailableError('send_message requires a calling agent (exec.agent was undefined)')
      }
      const message: ContentBlock[] = [{ type: 'text', text: args.message }]
      const targetId = await ctx.subagents.resolveName(sender, args.agent, exec.signal)
      const messageId = await ctx.subagents.sendMessage(sender, targetId, message, { signal: exec.signal })
      return { messageId }
    },
  })
  ctx.tools.register(sendMessage)
  ctx.systemPrompt.context({
    name: 'subagent:identity',
    order: ctx.systemPrompt.getContextOrder('SUBAGENT_DELEGATION'),
    required: true,
    interpolate: false,
    text: ({ agent, scope, toolSet }) => {
      if (agent === undefined) return ''
      try {
        const names = ctx.subagents.namesOf(agent)
        let identity = names.parent === undefined
          ? `You are the root agent. Your name is ${JSON.stringify(names.self)}.`
          : `You are a subagent delegated by agent ${JSON.stringify(names.parent)}.\n`
            + `Your name is ${JSON.stringify(names.self)}.\n`
            + `The root agent of your collaboration tree is ${JSON.stringify(ROOT_AGENT_NAME)}.`
        const guidance: string[] = []
        if (ctx.tools.get(sendMessage.name, scope, toolSet) === sendMessage) {
          guidance.push('To message other agents, use send_message({ agent: "<agent-name>", message: "..." }).')
          // Team mode coordinates results through shared tasks, so only plain delegation asks for a report.
          if (names.parent !== undefined && ctx.get('agentTeams')?.isEnabled(agent) !== true) {
            guidance.push('When you finish, use send_message to send a self-contained result to the agent that delegated you. '
              + 'Message any agent as soon as a finding changes what it should do next; sending a message does not end your turn.')
          }
        }
        if (ctx.tools.get(listAgents.name, scope, toolSet) === listAgents) {
          guidance.push('Use list_agents({}) to find your collaborator agents and their names.')
        }
        if (guidance.length > 0) identity += '\n\n' + guidance.join('\n')
        return identity
      } catch (error: unknown) {
        const rootUnavailable = typeof error === 'object' && error !== null
          && 'name' in error && error.name === 'SubagentError'
          && 'code' in error && error.code === 'UNAUTHORIZED'
        if (!rootUnavailable) throw error
        return `Your agent id is ${JSON.stringify(agent.id)}. Your subagent tree root is unavailable. `
          + 'Continue independent work; subagent discovery and messaging require an active root.'
      }
    },
  })
  if (!interrupt) return
  ctx.tools.register(defineTool({
    name: 'interrupt_agent',
    description:
      'Ask a subagent to stop its current work. This call returns without waiting for it to stop. '
      + 'You can continue a local subagent\'s conversation later with send_message. '
      + 'External executions stop permanently and cannot receive follow-ups. Subagents it started will keep running.',
    parameters: {
      agent: {
        type: 'string',
        required: true,
        description: 'The name of an agent created under you: your direct child or a deeper descendant.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          accepted: { type: 'boolean', required: true },
        },
      },
      render: (args, _value) => [{
        type: 'text',
        text: `interrupt requested for agent ${args.agent}`,
      }],
    },
    async execute(args, exec) {
      const caller = exec.agent
      if (!caller) {
        // Ancestor authority requires an exact live calling agent.
        throw new ToolContextUnavailableError('interrupt_agent requires a calling agent (exec.agent was undefined)')
      }
      const targetId = await ctx.subagents.resolveName(caller, args.agent, exec.signal)
      // The service authorizes the exact live caller against the target's
      // recorded lineage; the tool adds no authority of its own.
      ctx.subagents.interrupt(targetId, { kind: 'ancestor', agent: caller })
      return { accepted: true }
    },
  }))
}
