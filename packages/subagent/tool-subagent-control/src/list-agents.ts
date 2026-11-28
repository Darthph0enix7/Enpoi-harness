/** Discover the caller's entire subagent tree; the control plugin owns registration. */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { ROOT_AGENT_NAME } from '@deepseek-ai/dsh-subagent'
import type { SubagentDescendantListEntry } from '@deepseek-ai/dsh-subagent'


type ListAgentsStatus = 'running' | 'inactive' | 'corrupt' | 'unsupported' | 'unavailable'

/** One model-facing tree member; unreadable branches report their failure as status. */
interface ListAgentsEntry {
  readonly name: string
  readonly status: ListAgentsStatus
  readonly description?: string
}

/** Report turn activity without exposing whether the child is loaded. */
function statusOf(agents: { get(id: SessionId): Agent | undefined }, id: SessionId): 'running' | 'inactive' {
  return agents.get(id)?.status === 'running' ? 'running' : 'inactive'
}

/** Project one service row into the model-facing entry, or omit a one-shot or external child. */
function project(
  agents: { get(id: SessionId): Agent | undefined },
  entry: SubagentDescendantListEntry,
): ListAgentsEntry | undefined {
  const name = entry.path ?? entry.id
  if (entry.kind === 'diagnostic') {
    return {
      name,
      status: entry.reason,
      // An unreadable branch still has the label its creator recorded; keep it
      // so the model sees which child this diagnostic belongs to.
      ...entry.label === undefined ? {} : { description: entry.label },
    }
  }
  // One-shot children cannot be continued by send_message, so the model
  // never selects them; discovery still traversed them for descendants.
  if (entry.mode !== 'continuable') return undefined
  return { name, status: statusOf(agents, entry.id), description: entry.label }
}

/**
 * Register the `list_agents` tool.
 * @param ctx - context carrying the tool registry, subagent service, and live Agent registry.
 * @returns the registered definition for scoped availability checks.
 */
export function registerListAgents(ctx: Context): ToolDefinition {
  const definition = defineTool({
    name: 'list_agents',
    description:
      'List your entire subagent tree: the root agent and all reachable continuable descendants, including yourself. '
      + 'Shared capacity reports running/limit; do not spawn more agents when capacity is limited. '
      + 'Rows carry names, descriptions, and status. A descendant\'s name is its path from the root, such as reviewer/checker. '
      + 'You can message any other agent in the subagent tree. '
      + 'running means it is working; inactive means no turn is executing; it does not indicate task completion, success, or failure. '
      + 'corrupt, unsupported, or unavailable means this row\'s own descendants could not be read; the row itself is '
      + 'still a member you can message. '
      + 'While you remain active, you will be notified when a direct child finishes; there is no need to keep checking its status. '
      + 'Use send_message to continue the conversation.',
    parameters: {
      status: {
        type: 'string',
        enum: ['running', 'inactive'],
        description: 'Only rows in this state. Diagnostic rows carry no state and are omitted by a status filter.',
      },
      query: {
        type: 'string',
        description: 'Case-insensitive substring match over the agent name (path) and description.',
      },
      limit: {
        type: 'number',
        description: 'Maximum rows to return (default 50, max 100).',
      },
      offset: {
        type: 'number',
        description: 'Rows to skip before the returned page (default 0).',
      },
    },
    // Catalog observations are read-only and release their Session handles.
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          running: { type: 'integer', required: true },
          limit: { type: 'integer', required: true },
          agents: {
            type: 'array', required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                status: { type: 'string', required: true, enum: ['running', 'inactive', 'corrupt', 'unsupported', 'unavailable'] },
                description: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: [
          `Subagent capacity: running=${value.running}, limit=${value.limit}`,
          ...value.agents.map(entry =>
            `${entry.name} [${entry.status}]${entry.description === undefined ? '' : ` — ${entry.description}`}`),
        ].join('\n'),
      }],
    },
    async execute(args, exec) {
      const parent = exec.agent
      if (!parent) {
        // Non-agent callers have no session whose children could be listed.
        throw new ToolContextUnavailableError('list_agents requires a calling agent (exec.agent was undefined)')
      }
      const root = ctx.subagents.rootOf(parent)
      const entries = await ctx.subagents.listDescendants(root.id, exec.signal)
      const all: ListAgentsEntry[] = [
        { name: ROOT_AGENT_NAME, status: statusOf(ctx.agents, root.id), description: 'root agent' },
        ...entries
          .map(entry => project(ctx.agents, entry))
          .filter(entry => entry !== undefined),
      ]
      const status = args.status === 'running' || args.status === 'inactive' ? args.status : undefined
      const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
      const matching = all.filter(entry =>
        (status === undefined || entry.status === status)
        && (query === ''
          || entry.name.toLowerCase().includes(query)
          || (entry.description?.toLowerCase().includes(query) ?? false)))
      const requestedLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.trunc(args.limit) : 50
      const limit = Math.min(Math.max(requestedLimit, 1), 100)
      const requestedOffset = typeof args.offset === 'number' && Number.isFinite(args.offset) ? Math.trunc(args.offset) : 0
      const offset = Math.max(requestedOffset, 0)
      return {
        ...ctx.subagents.capacityOf(parent),
        agents: matching.slice(offset, offset + limit),
      }
    },
  })
  ctx.tools.register(definition)
  return definition
}
