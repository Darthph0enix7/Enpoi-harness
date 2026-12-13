/**
 * `ctx_search` and `ctx_expand` tools (D3 §7). Registered in the static
 * "Context" tool group. `memory_search` is exposed as an alias routing to
 * `ctx_search` with `source=memory` when the deployment does not already own
 * that tool name.
 *
 * @module @deepseek-ai/dsh-context-recall/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { RecallSource } from './documents.ts'
import type { ExpandRequest, ExpandResult } from './expand.ts'
import type { SearchResult } from './retrieval.ts'

/** Runtime the tools call; the plugin builds it over one project store. */
export interface RecallToolRuntime {
  /** Hybrid search scoped to the caller. */
  search(query: string, callerSessionId: string | undefined, source?: RecallSource): Promise<SearchResult>
  /** Exact-event expansion; `callerSessionId` scopes a bare seq range. */
  expand(request: ExpandRequest, callerSessionId?: string): Promise<ExpandResult>
}

/** Registration options. */
export interface RegisterToolOptions {
  /** Register the `memory_search` alias when that name is free. */
  readonly memoryAlias?: boolean
  /** Quoted snippet length (characters) in rendered results. */
  readonly snippetChars?: number
}

const SOURCES: readonly RecallSource[] = ['ledger', 'compartment', 'board', 'keeper', 'user-message', 'report', 'trace', 'memory']

/**
 * Register the recall tools on one context.
 * @param ctx - context whose tool registry receives the tools.
 * @param runtime - per-session/project runtime.
 * @param options - alias registration.
 */
export function registerRecallTools(ctx: Context, runtime: RecallToolRuntime, options: RegisterToolOptions = {}): void {
  ctx.tools.register(defineTool({
    name: 'ctx_search',
    description: [
      'Search earlier project context before re-deciding or re-implementing: user messages, reports, decisions, changes, compartments, keeper state, board, and durable memory, with keyword + semantic retrieval.',
      'Results are time-aware — absolute date and age, session/turn, actor, CURRENT vs superseded, whether you authored a hit, and git state for change hits.',
      'Query with concrete identifiers (a path, commit SHA, error string, or "why did we choose X"); narrow with `source` only when you know the family. Read-only; use ctx_expand for exact events, and read/grep for current file contents.',
    ].join(' '),
    parameters: {
      query: { type: 'string', description: 'Natural-language or identifier query.' },
      scope: { type: 'string', enum: ['session', 'project'], description: 'Search the current session first or the whole project. Defaults to the project (session hits are boosted).' },
      limit: { type: 'integer', description: 'Maximum hits, 1–30. Defaults to 10.' },
      source: { type: 'string', enum: [...SOURCES], description: 'Optional source-family filter.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const input = args as { query: string; scope?: string; limit?: number; source?: RecallSource }
      const result = await runtime.search(input.query, exec.agent?.session?.id, input.source)
      const { renderSearch } = await import('./retrieval.ts')
      const limited: SearchResult = input.limit === undefined
        ? result
        : { ...result, hits: result.hits.slice(0, Math.max(1, Math.min(30, input.limit))) }
      const renderOptions = options.snippetChars === undefined ? undefined : { snippetChars: options.snippetChars }
      return renderSearch(limited, exec.agent?.session?.id, renderOptions)
    },
    presentCall: args => ({ card: 'generic', title: 'Recall context', kind: 'read', rawInput: args }),
  }))

  ctx.tools.register(defineTool({
    name: 'ctx_expand',
    description: [
      'Return the exact original events (user, assistant, and tool bodies) behind a compartment, ledger entry, or seq range — use it when a ctx_search hit or a fold card is not enough.',
      'Results are appended at the tail and bounded; when truncated, continue from the returned seq. Read-only; not for reading files on disk (use read).',
    ].join(' '),
    parameters: {
      compartment: { type: 'string', description: 'Compartment id to expand.' },
      ledgerId: { type: 'string', description: 'Ledger entry id whose cited seq range to expand.' },
      seqFrom: { type: 'integer', description: 'First seq to include.' },
      seqTo: { type: 'integer', description: 'Last seq to include.' },
      sessionId: { type: 'string', description: 'Session to read for a bare seq range.' },
      maxTokens: { type: 'integer', description: 'Approximate output token budget. Defaults to 4000.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const input = args as ExpandRequest
      const result = await runtime.expand(input, exec.agent?.session?.id)
      return result.text
    },
    presentCall: args => ({ card: 'generic', title: 'Expand context', kind: 'read', rawInput: args }),
  }))

  if (options.memoryAlias === true) {
    ctx.tools.register(defineTool({
      name: 'memory_search',
      description: 'Alias for ctx_search scoped to durable memory facts. Use it for a saved rule, architecture fact, constraint, or config value; use ctx_search for conversation and project history.',
      parameters: {
        query: { type: 'string', description: 'What to recall from durable memory.' },
        limit: { type: 'integer', description: 'Maximum hits, 1–20. Defaults to 5.' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      isConcurrencySafe: () => true,
      execute: async (args, exec) => {
        const input = args as { query: string; limit?: number }
        const result = await runtime.search(input.query, exec.agent?.session?.id, 'memory')
        const { renderSearch } = await import('./retrieval.ts')
        const renderOptions = options.snippetChars === undefined ? undefined : { snippetChars: options.snippetChars }
        return renderSearch(
          { ...result, hits: result.hits.slice(0, input.limit ?? 5) },
          exec.agent?.session?.id,
          renderOptions,
        )
      },
      presentCall: args => ({ card: 'generic', title: 'Search memory', kind: 'read', rawInput: args }),
    }))
  }
}
