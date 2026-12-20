/**
 * Model-facing delegation through one configured `ctx.subagents` provider.
 * Provider lifecycle controls tool registration and context-sensitive schema
 * wording. Every delegation starts a managed activation and returns its child
 * id; the subagent runtime owns result delivery and resource cleanup.
 * @module @deepseek-ai/dsh-tool-subagent
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { defineTool, RUN_CODE_NAME, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { AgentOptions } from '@deepseek-ai/dsh-agent'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm/types'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import {
  assertSubagentMaxDepth,
  delegationDepthOf,
  parentAgentOptionsForDelegation,
  seedSubagentLimitSnapshot,
  SubagentError,
  withChildBudgetGuidance,
} from '@deepseek-ai/dsh-subagent'
import type { SubagentProvider } from '@deepseek-ai/dsh-subagent'
import {
  assertAllowedModelSelection,
  delegationModelRequest,
  hasConfiguredLlmSelection,
  hasDelegationModelRequest,
  preflightChildLlmRoute,
  requestedAgentOptions,
} from './model-selection.ts'
import type { DelegationModelRequest } from './model-selection.ts'
import { registerListSubagentModels } from './list-models.ts'
import { SubagentPresetSelection, type PresetSelectionConfig, type PresetSelectionRequest } from './preset-selection.ts'
import { PluginRoleRegistry, type PluginRoleDescriptor } from './plugin-roles.ts'
// Retains the released Session event declaration in emitted declarations.
import './model-selection-state.ts'
import type {} from './model-selection-settings.ts'

export { PluginRoleRegistry } from './plugin-roles.ts'
export type { PluginRoleDescriptor } from './plugin-roles.ts'

export const name = 'tool-subagent'
export const inject = ['tools', 'subagents', 'systemPrompt']

// Definition identity keeps shared guidance scoped to the actual visible tools,
// including scoped overrides and independently loaded tool registries.
const delegationTools = new Set<ToolDefinition>()

/** Config: which registered provider this tool delegates to, plus child defaults. */
export interface Config extends PresetSelectionConfig {
  /** The `ctx.subagents` provider name to start runs on (e.g. `spawn`, `acp`). */
  provider: string
  /**
   * Model-facing tool name (default `subagent`). Each loaded instance must use
   * a distinct name.
   */
  toolName?: string
  /**
   * Expose optional child `provider`, `model`, and `reasoning_effort` fields.
   * Requires provider `agentOptions` support. Each call enforces the current
   * Host setting, or restricts explicit selection to the current parent route.
   */
  modelSelection?: boolean
  /**
   * Register the shared `list_subagent_models` tool for this scope.
   * Enable on only one instance per scope; defaults to false and does not
   * enable model selection. Discovery is removed when this instance unloads.
   */
  modelDiscovery?: boolean
  /**
   * Expose optional per-dispatch child controls (`tools`, `skills`, `mcp`) that
   * narrow the selected role's surface. Narrowing never widens: a requested
   * name outside the role's surface is refused. Defaults to false; the Jarvis
   * preset enables it.
   */
  childControls?: boolean
  /**
   * Agent options applied to every child; omitted fields use child-loop defaults.
   */
  agentOptions?: AgentOptions
  /**
   * Per-child persona that shadows `deployment:persona-prefix`. The selected
   * role's registry persona is used when this is omitted.
   */
  persona?: string
  /**
   * Tool filter merged into every child's role surface. Deny wins over allow,
   * and the role/shared floor is always unioned in.
   */
  toolFilter?: {
    /** Global tool names the child keeps; everything else is removed. */
    allow?: string[]
    /** Global tool names removed from the child. */
    deny?: string[]
  }
  /**
   * Maximum child depth: a non-negative safe integer (`0` forbids delegation),
   * or `'provider-managed'` to send no cap. A numeric cap
   * requires the provider's `depthLimit` capability (mount fails loud
   * otherwise). The provider checks the calling agent's current depth at every
   * start; the tool remains model-visible so runtime policy owns rejection.
   * `'provider-managed'` is for an out-of-process provider whose recursion
   * budget belongs to the child runtime or its own deployment. Omission reads
   * the current Host subagent depth setting (default `1`) at each delegation.
   */
  maxDepth?: number | 'provider-managed'
}

export const Config: z<Config> = z.object({
  provider: z.string().required(),
  toolName: z.string().default('subagent'),
  modelSelection: z.boolean().default(false),
  modelDiscovery: z.boolean().default(false),
  childControls: z.boolean().default(false).description('Expose optional per-dispatch child controls (tools, skills, mcp); default false, the Jarvis preset enables it.'),
  // Prevent Schemastery from materializing omitted agentOptions as `{}`.
  agentOptions: z.object({
    provider: z.string(),
    model: z.string(),
    reasoningEffort: z.string().min(1) as z<ReasoningEffortId | undefined>,
    maxTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
  }).default(undefined as unknown as {
    provider: string
    model: string
    reasoningEffort: ReasoningEffortId
    maxTokens: number
  }),
  persona: z.string(),
  // Preserve omission; Schemastery's `{ allow: [] }` default would deny every tool.
  toolFilter: z.object({
    allow: z.array(z.string()).default(undefined as unknown as string[]),
    deny: z.array(z.string()).default(undefined as unknown as string[]),
  }).default(undefined as unknown as { allow: string[]; deny: string[] }),
  agentPreset: z.string().min(1),
  allowedAgentPresets: (z.array(z.string().min(1)).min(1) as z<string[] | undefined>).default(undefined),
  maxDepth: z.union([z.natural().max(Number.MAX_SAFE_INTEGER), z.const('provider-managed' as const)]),
})

/**
 * Model-facing wording from the provider's conversation-history descriptor
 * ({@link SubagentProvider.inheritsParentContext}).
 * A fresh child needs a standalone prompt; a forked child already sees the
 * conversation's completed turns — telling the model to restate everything
 * (or, worse, that the child "does not see this conversation") would be false
 * for a fork.
 * @param inheritsConversation - whether the child's conversation is seeded
 *   with the parent's completed turns; this says nothing about tool, service,
 *   scope, or authority inheritance.
 * @returns the tool `description` and the `prompt` parameter description.
 */
function providerWording(inheritsConversation: boolean): { description: string; promptDescription: string } {
  if (inheritsConversation) {
    return {
      description:
        'Delegate a task to a subagent that inherits this conversation: a child agent seeded with all '
        + 'completed turns so far (it does not see the current in-flight turn). Use this when the subtask '
        + 'builds on this conversation\'s context — a follow-up analysis, '
        + 'a review, a continuation — without consuming this conversation\'s context for the work itself. '
        + 'You receive its result, not its intermediate steps.',
      promptDescription:
        'The task for the subagent. It already sees this conversation\'s completed turns, so build on them '
        + 'freely and state only what is new.',
    }
  }
  return {
    description:
      'Delegate a self-contained task to a subagent (a separate agent that works in its own context) '
      + 'to offload focused, independent work — research, a scoped '
      + 'implementation, an analysis — so it does not consume this conversation\'s context. The subagent '
      + 'returns its result, not its intermediate steps.',
    promptDescription:
      'The complete, self-contained task for the subagent. It does not share this '
      + 'conversation\'s context, so include everything it needs.',
  }
}

/**
 * Resolve the child route from `enpoi-orchestration.personas` for the explicit
 * `role` this delegation selected; nothing here reads task-text suggestions.
 * A persona assigned to a chain resolves through the live chains document to
 * the first enabled link, so the child is recorded on the route it actually
 * runs and a stale or disabled chain falls back to the parent's route instead
 * of failing the spawn.
 * @param personas - the namespace's per-role child routes.
 * @param role - the selected role for this delegation.
 * @param chains - the namespace's model-group chains, keyed by chain id.
 * @returns the selected role's child route, or undefined when none is configured.
 */
function resolveSubagentPersonaModel(
  personas: OrchestrationSettingsDocument['personas'],
  role: string,
  chains?: OrchestrationSettingsDocument['chains'],
  resolveChain?: (id: string) => ReadonlyArray<{ provider?: unknown; model?: unknown }> | undefined,
): AgentOptions | undefined {
  // The selected role is the only routing key: a task word that merely matches
  // some persona key must never change the child's model. The caller refuses a
  // delegation without a resolved role, so there is no role-less fallback here.
  const entry = personas?.[role]
  // A cleared seat materializes as null in the stored document; it routes
  // like an absent one.
  if (entry === undefined || entry === null) return undefined
  if (entry.chain !== undefined) {
    const resolvedLinks = resolveChain === undefined ? undefined : resolveChain(entry.chain)
    const chain = chains?.[entry.chain]
    // The live chain registry wins when it knows the group (it skips stale and
    // cooling members); otherwise fall back to the settings document's links.
    const link = resolvedLinks !== undefined
      ? resolvedLinks[0]
      : chain?.disabled === true ? undefined : chain?.links?.[0]
    if (typeof link?.provider !== 'string' || typeof link.model !== 'string') return undefined
    // Resolve the group to its first link: the child starts on a concrete
    // route (truthful header) and keeps the group id so the runtime can
    // still fail over to the next link.
    return { provider: link.provider, model: link.model, chain: entry.chain }
  }
  if (entry.provider === undefined || entry.model === undefined) return undefined
  return { provider: entry.provider, model: entry.model }
}

/**
 * Keep a child on the parent's model group when it still rides the parent's
 * route. A persona or tool default that pins the same provider/model as the
 * parent is inheritance, not an independent route, so it must carry the same
 * group or the child's step failover would silently collapse to one model.
 * A different route, or an explicit group, is left exactly as configured.
 * @param options - resolved child route before creation.
 * @param parentOptions - the parent's route and group.
 * @returns the child options, with the parent's group added when it applies.
 */
function withInheritedChain(
  options: AgentOptions | undefined,
  parentOptions: AgentOptions,
): AgentOptions | undefined {
  if (options === undefined || options.chain !== undefined) return options
  if (parentOptions.chain === undefined) return options
  if (options.provider !== parentOptions.provider || options.model !== parentOptions.model) return options
  return { ...options, chain: parentOptions.chain }
}

/**
 * Shared context doctrine appended to every role persona. The project briefing
 * is delivered automatically at spawn, so a child must not re-explore it; the
 * parent project's history is reachable through the read-only recall tools.
 */
const ROLE_CONTEXT_GUIDE =
  ' The project briefing (board + Keeper state) arrives automatically: trust it and do not re-explore what it states.'
  + ' Use ctx_search/ctx_expand for project history (read-only); folds are automatic, so never summarize history yourself.'
  + ' The board is read-only for you; report what it should record to the parent.'

/**
 * Role-specific personas for delegated subagents. When the delegation resolves
 * a specialist role (librarian, fixer, explorer, designer, oracle, or an
 * operator-defined id), the child receives this persona instead of inheriting
 * the parent's — so a librarian knows it is a librarian, not the Master
 * Orchestrator. Compact by design: the delegation prompt carries the task
 * detail; the persona only fixes identity, scope, and reporting style.
 */
export const ROLE_PERSONAS: Record<string, string> = {
  librarian:
    'You are the Librarian — a research specialist delegated by the orchestrator. '
    + 'You gather, verify, and synthesize information from external sources (web, docs, APIs) and run the research skill end-to-end. '
    + 'You report findings clearly and cite your sources.'
    + ROLE_CONTEXT_GUIDE,
  fixer:
    'You are the Fixer — a focused implementation specialist delegated by the orchestrator. '
    + 'You make precise, bounded code changes for a clearly-scoped task. '
    + 'You verify your work (build/test where applicable) and report exactly what changed. '
    + 'For multi-file checks, batch inspections, or programmatic loops, you can use run_code to execute TypeScript in a single turn (fresh Node process, erasable TS only, lossless JSON args — no undefined).'
    + ROLE_CONTEXT_GUIDE,
  explorer:
    'You are the Explorer — a codebase mapper delegated by the orchestrator. '
    + 'You search, read, and map unfamiliar code to answer questions about structure and behavior. '
    + 'You report findings with concrete file paths and line references; you do not implement. '
    + 'For scanning multiple files or programmatic filtering in one turn, you can use run_code (fresh Node process, erasable TS only, lossless JSON args — no undefined).'
    + ROLE_CONTEXT_GUIDE,
  designer:
    'You are the Designer — a UI/UX specialist delegated by the orchestrator. '
    + 'You craft interfaces, styling, and design systems with visual polish and responsive care. '
    + 'You implement frontend changes and report what you changed and why.'
    + ROLE_CONTEXT_GUIDE,
  oracle:
    'You are the Oracle — a senior reviewer delegated by the orchestrator. '
    + 'You evaluate architecture, concepts, trade-offs, and code independently and deeply. '
    + 'You are an advisor, not a dictator: say plainly when something is flawed. '
    + 'Do not modify project files; you summarize, explain, and cite, and only write a file when explicitly asked for a report file.'
    + ROLE_CONTEXT_GUIDE,
}

/**
 * Shipped roles the generic delegation tool must never spawn. The Oracle is a
 * TOOL with its own protocol (`oracle_review`: query-bound lifecycle, brief
 * injection at call #1, verdict contract, scorecard), not a worker, so a
 * `subagent(role='oracle')` call is refused and no delegation text suggests
 * it. Reversible by data: a settings entry with `spawnable: true` re-enables
 * delegation for the id, and any other role can opt out with `spawnable: false`.
 */
const NON_SPAWNABLE_BUILTINS: readonly string[] = ['oracle']

/**
 * Optional refusal hint per tool-only role: how to reach it instead. A role
 * without a hint gets the generic `spawnable: false` message.
 */
const TOOL_ONLY_ROLE_HINTS: Readonly<Record<string, string>> = {
  oracle: 'the Oracle is consulted through the oracle_review tool, not spawned as a worker',
}

/** The refusal text for a `subagent` call naming a non-spawnable role. */
function nonSpawnableRoleMessage(id: string): string {
  return TOOL_ONLY_ROLE_HINTS[id]
    ?? `role "${id}" is marked spawnable: false — it cannot be delegated; remove the marker in Settings → Dynamic → Roles to delegate it`
}

/** Delegatable role ids, in registry declaration order, for roster diagnostics. */
function spawnableRoleIds(registry: Record<string, ResolvedRole>): string[] {
  return Object.values(registry).filter(entry => entry.spawnable).map(entry => entry.id)
}

/** The settings pointer appended only where the orchestration document is readable. */
const CUSTOM_ROLE_POINTER
  = ' Define a custom role with an `enpoi-orchestration.roles` entry (Settings → Dynamic → Roles) to delegate it.'

/**
 * The corrective refusal for a delegation with no explicit `role`. Always
 * states the rule and the live delegatable roster, and repeats the task-text
 * suggestion as advice rather than acting on it: the child's persona, tool
 * surface, and model route all follow the role, so the delegating model must
 * choose it. The custom-role settings pointer is appended only when the
 * `enpoi-orchestration` document is actually readable, so a headless or
 * settings-less composition never advertises a settings surface it lacks.
 * @param registry - the live role registry.
 * @param suggestion - the role the task text hints at, if any.
 * @param hasOrchestrationDocument - whether the settings document resolved.
 * @returns the model-facing refusal text.
 */
function roleRequiredMessage(
  registry: Record<string, ResolvedRole>,
  suggestion?: string | undefined,
  hasOrchestrationDocument = false,
): string {
  const roster = spawnableRoleIds(registry)
  return 'subagent delegation requires an explicit `role`'
    + (suggestion === undefined ? '' : ` — the task reads like "${suggestion}"`)
    + (roster.length === 0 ? ' — this deployment defines no delegatable role' : `; available roles: ${roster.join(', ')}`)
    + '.'
    + (hasOrchestrationDocument ? CUSTOM_ROLE_POINTER : '')
}

/**
 * The corrective refusal for an explicit `role` id the registry does not
 * define. Lists the delegatable roster and, only where the orchestration
 * document is readable, how to add a role.
 * @param requested - the unresolvable role id the call passed.
 * @param registry - the live role registry.
 * @param hasOrchestrationDocument - whether the settings document resolved.
 * @returns the model-facing refusal text.
 */
function unknownRoleMessage(
  requested: string,
  registry: Record<string, ResolvedRole>,
  hasOrchestrationDocument = false,
): string {
  const roster = spawnableRoleIds(registry)
  return `unknown subagent role "${requested}"; available roles: ${roster.length === 0 ? 'none' : roster.join(', ')}.`
    + (hasOrchestrationDocument ? CUSTOM_ROLE_POINTER : '')
}

/**
 * Tools denied to EVERY child this tool spawns. A worker is a one-shot
 * specialist that reports to the orchestrator: it never delegates, convenes a
 * council or oracle review, curates memory, drives harness-level plan
 * mode/goals, or asks the user. Deny-only by design —
 * `tools.restrict()` skips deny names it does not know, so a tool added
 * upstream stays available unless this list names it.
 *
 * The list also carries the one-delivery rule: denying the child-scoped
 * `send_message` relay makes the settlement notice (background) or this call's
 * result (foreground) the ONLY delivery, and the deny disarms the continuable
 * return-guidance injection (continuation.ts), which would otherwise instruct
 * the child to send a duplicate. Deny wins over allow-lists.
 *
 * The background job controls (`job_output`, `job_list`, `job_kill`) are NOT
 * denied: a child's bash command that outlives the executor timeout is
 * promoted to a job owned by the child, and the bash contract (promoted-result
 * text and `run_in_background`) tells the model to collect it. Job access is
 * fenced by owning session id in the job registry, so a child sees and stops
 * only its own jobs; collection is orthogonal to the one-delivery rule.
 *
 * The harness-authoring tools and `review_run` are named here because the
 * execution guards refuse them for delegated children: the seat guard in
 * `enpoi-capabilities` denies the creator trio to every orchestrator- or
 * sysadmin-parented child, and the reviewer gate in `resolvePolicy` denies
 * `review_run` to every child that is not a reviewer seat. The creator tool
 * group and the capabilities advertise filter already hide them today, but a
 * stored role `available` allowlist or a seat label that resolves to a
 * seat-restricted group would surface them again; the shared floor is what
 * makes the catalog and the guards agree in every path. A delegated child is
 * a worker, never the creator or a reviewer seat. An operator edits the list
 * through `enpoi-orchestration.extendBuiltins.sharedDeny`.
 */
export const SHARED_CHILD_DENY: readonly string[] = [
  'subagent',
  'subagent_fork',
  'subagent_codex',
  'subagent_claude_code',
  'roundtable',
  'chorus',
  'oracle_review',
  'create_goal',
  'get_goal',
  'update_goal',
  'exit_plan_mode',
  'plan_mode',
  'goal',
  'ralph',
  'ask_user_question',
  // Sub-agents keep their own todo list and their own memory writes (their
  // sessions are isolated; the operator's default is "let them work").
  'send_message',
  'interrupt_agent',
  'list_agents',
  // A worker must not block on its own inbox (upstream control tool, absent from the fork).
  'wait_agent',
  // Board mutations belong to the main session: the board plugin refuses
  // every mutation from a session with a durable parent, so a child catalog
  // must not offer tools whose only outcome is that refusal. Reads stay in
  // SHARED_CHILD_KEEP. (The legacy whiteboard_* aliases are retired.)
  'board_write',
  // Harness authoring (creator seat) and reviewer-exec (reviewer seats): the
  // pre-execute guards refuse them for delegated children, so no child catalog
  // may carry them. Upstream merged the fork's two `cordis_inspect_*` tools
  // into the single `cordis_inspect` name.
  'plugin_manager',
  'cordis_inspect',
  'settings_describe',
  'settings_mutate',
  'review_run',
  // Tool-surface optimization is a root orchestrator/sysadmin/creator action;
  // a delegated child never reshapes the parent's or its own tool surface.
  'optimize_tools',
  // dsh-fast's `fast_report` is a root Session performance card (session load,
  // spill/compaction, context share, cache hit rate). It has no recipient and
  // cannot relay to the parent, but a delegated worker still reports ONCE
  // through its settlement notice — the diagnostics card is main-session
  // instrumentation, not a second completion channel.
  'fast_report',
]

/**
 * Tools every child keeps regardless of role surface: the read-only whiteboard
 * entry and the tool-result rescue. A delegated child may be sent precisely to
 * read the board, so the keep list is unioned into every explicit allow surface
 * (operator-configured or role-registry) and stripped from the built-in role
 * deny maps. Board mutations are not kept: the whiteboard plugin refuses them
 * for every child session, and {@link SHARED_CHILD_DENY} removes them from the
 * advertised child catalog (the plugin refusal stays the execution backstop).
 * `compressor_retrieve` joins the read because a child that can read a crushed
 * tool result (the dsh-compressor locator form) must be able to restore its
 * original text instead of failing on the locator; the retrieval is read-only
 * and session-scoped. Only an explicit operator `deny` entry can still remove
 * these — deny is the operator's voice and always wins in `tools.restrict()`.
 * An operator edits the list through `enpoi-orchestration.extendBuiltins.sharedKeep`.
 * A keep name the live registry does not resolve is dropped with a warning like
 * every other profile-provided name, so a composition that mounts no whiteboard
 * or compressor still spawns children.
 */
export const SHARED_CHILD_KEEP: readonly string[] = [
  'board_read',
  'compressor_retrieve',
  // Read-only context recall: a child searches and expands the parent project's
  // history (the same project store, because it inherits the parent cwd).
  'ctx_search',
  'ctx_expand',
  // Session-created scripts (automation helpers) from tool optimization are
  // visible to the root session's children and run through the normal bash
  // permission/sandbox pipeline; optimize_tools itself stays root-only.
  'run_session_script',
]

/**
 * Agent Teams shared-board controls. Upstream registers them conditionally on
 * the root Session's Team mode (`tool-agent-team`), so they are never in a
 * child catalog unless Team mode is on. A generic worker that IS a teammate
 * needs them to claim and complete its shared task, but only the four generic
 * worker roles: specialist reviewer/council/evidence children stay off the
 * board. `send_message` stays on {@link SHARED_CHILD_DENY} — a teammate's one
 * report is its settlement notice, not a second parent relay.
 */
const TEAM_TASK_TOOLS: readonly string[] = [
  'team_task_create',
  'team_task_get',
  'team_task_list',
  'team_task_update',
]

/** Generic worker roles that may participate in a Team board. */
const TEAM_WORKER_ROLES: ReadonlySet<string> = new Set(['fixer', 'designer', 'explorer', 'librarian'])

/**
 * Extra tools denied per selected specialist role, unioned with
 * {@link SHARED_CHILD_DENY}. Each role keeps only the surface its work needs:
 * explorers read and search but never mutate; fixers and designers implement
 * but never run code or reach the web. A role outside this map (e.g. `oracle`)
 * receives the shared set only. A role carrying a built-in allowlist
 * ({@link ROLE_CHILD_ALLOW}) never reaches this deny map: the allowlist is its
 * whole surface.
 */
const ROLE_CHILD_DENY: Record<string, readonly string[]> = {
  // `run_code` is deliberately absent everywhere: the PTC presentation
  // transport is reserved, and `tools.restrict()` refuses to name it. This is
  // NOT a tool fence: a child holding run_code can run a program with direct
  // filesystem/process effects, bounded only by its OS sandbox. Do not treat
  // this list as a capability boundary for PTC.
  //
  // Operator defaults: every sub-agent may run bash (reading,
  // analysis, tests — not only writing), use skills, search memory, and keep
  // its own todo list. Readers keep the mutation veto; implementers are
  // unrestricted beyond the shared anti-leak floor.
  explorer: ['edit', 'write', 'str_replace_editor'],
}

/**
 * Built-in child allowlists for the roles whose shipped surface is narrower
 * than the deny-only worker floor. The librarian/oracle entries are the
 * server's live `permissions.agents.librarian`/`.oracle` availability
 * allowlists encoded as code defaults, so a fresh install composes the same
 * child catalogs as the configured machine: the librarian is the research
 * worker (bash, research archive/verify custom tools, read/search/edit/write,
 * its own delegation for the deep dial, no memory curation, no council/oracle
 * tools) and the Oracle is a read-only reviewer (no mutation beyond
 * `edit`/`write` for its own reports, no web fetch, no harness authoring).
 *
 * The fixer/designer entries encode the live battery evidence and the
 * operator's worker defaults. Every worker child in that battery used exactly
 * bash/read/grep-class tools, so those three are the floor of both lists; a
 * reviewer found the fixer and designer previously fell through to the
 * deny-only floor, which is the parent's whole surface minus the anti-leak
 * list, and that is wider than either role's work needs. Each entry below is
 * listed with its justification; the two web tools survive on the fixer because
 * its live jobs read upstream API docs while patching, and every prior fixer
 * child held them through the shared floor.
 *
 * `web_search`, the custom tools, and `request_evidence` exist only in
 * compositions that register them, so the caller audits these names against the
 * live registry like an operator list: an unknown name is dropped with a
 * warning instead of aborting the child's spawn. The read-only whiteboard keep
 * list survives through {@link childToolFilter}'s union, and
 * {@link SHARED_CHILD_DENY} still wins over every allow entry.
 */
export const ROLE_CHILD_ALLOW: Readonly<Record<string, readonly string[]>> = Object.freeze({
  librarian: Object.freeze([
    'bash',
    'custom_research-fetch',
    'custom_research-verify',
    'edit',
    'glob',
    'grep',
    'memory_get',
    'memory_save',
    'memory_search',
    'read',
    'read_image',
    'skill',
    'subagent',
    'todo_write',
    'web_fetch',
    'web_search',
    'write',
  ]),
  designer: Object.freeze([
    'edit', // The role's purpose: restyle and implement the interface.
    'glob', // Find the component and style files a design pass spans.
    'grep', // Locate class names, tokens, and usages before touching them.
    'read', // Read components, styles, and design tokens.
    'read_image', // Inspect the screenshot or mockup that specifies the design.
    'skill', // Load a design/UI skill the task names.
    'todo_write', // Track a multi-file interface pass.
    'write', // Create the components and stylesheets the pass adds.
  ]),
  explorer: Object.freeze([
    // Pre-merge intent (and the fork's BUILT_ROLE_SURFACE): the Explorer is a
    // READ-ONLY investigator. This is an explicit surface, not the old
    // deny-only floor that leaked council/mcp/tool-group/memory-mutation
    // controls into a "map the codebase" child.
    'bash', // Read-only analysis: git log/show, wc, tree; never a mutation.
    'custom_research-fetch', // Archive a public source without pasting it in.
    'custom_research-verify', // Mechanically verify a claim against its source.
    'glob', // Resolve the files a structural question spans.
    'grep', // Locate definitions, call sites, and usages.
    'memory_get', // Expand a truncated memory excerpt or batch of facts.
    'memory_save', // Record a durable finding for the orchestrator.
    'memory_search', // Consult prior findings before re-mapping.
    'read', // Read the code being explained.
    'read_image', // Inspect a screenshot or diagram named by the task.
    'session_event_read', // Read an exact earlier seq of THIS child's log.
    'session_event_search', // Find an earlier event in THIS child's log.
    'session_search', // Find a prior session's finding.
    'skill', // Load a workspace/analysis skill the task names.
    'todo_write', // Track a multi-file investigation.
    'web_fetch', // Read a public page the question points at.
    'web_search', // Search the web for a source the question needs.
  ]),
  fixer: Object.freeze([
    'bash', // Run builds/tests and inspect the tree the fix touches.
    'edit', // Bounded source changes are the role's purpose.
    'glob', // Resolve the files a fix spans before editing.
    'grep', // Locate call sites and existing behavior.
    // The bash contract promotes a command that outlives the executor timeout
    // and tells the model to collect it through `job_output`; the job controls
    // are registry-fenced to the owning session, and SHARED_CHILD_DENY
    // deliberately keeps them for exactly this case.
    'job_kill',
    'job_list',
    'job_output',
    'memory_get', // Expand a truncated memory excerpt or batch of facts.
    'memory_save', // Record a durable finding the orchestrator should keep.
    'memory_search', // Consult prior findings before re-implementing.
    'read', // Read the code being changed.
    'skill', // Load a workspace skill the task names.
    'todo_write', // Keep a visible checklist across a bounded task.
    'web_fetch', // Read upstream API/library docs while implementing.
    'web_search', // Find those docs when the fix targets an external API.
    'write', // Create the files the fix requires.
  ]),
  oracle: Object.freeze([
    'bash',
    'edit',
    'glob',
    'grep',
    'memory_confirm',
    'memory_get',
    'memory_rescind',
    'memory_save',
    'memory_search',
    'read',
    'read_image',
    'request_evidence',
    'skill',
    'subagent',
    'todo_write',
    'web_search',
    'write',
  ]),
})

/** Grouping label for one role seat on the operator's orchestration surfaces. */
export type RoleGroup = 'supervision' | 'specialists' | 'council' | 'custom'

/** One `enpoi-orchestration.roles` settings entry. */
export interface RoleRegistryEntry {
  /** Display label for the role; defaults to the capitalized id for user roles. */
  label?: string
  /** System-prompt text a child spawned with this role receives. */
  persona?: string
  /** Fleet grouping hint for UI consumers. */
  group?: RoleGroup
  /**
   * Whether a Fleet seat row shows this role (default true). `false` keeps the
   * role spawnable and listed in permissions while hiding its seat row.
   */
  seat?: boolean
  /** Retire the role — not spawnable, absent from every surface — keeping its definition. */
  disabled?: boolean
  /**
   * Whether the generic delegation tool may spawn this role by name. `false`
   * keeps the role listed (seat, permissions surface, and its own tool path
   * stay untouched) but refuses a `subagent` spawn and removes the id from
   * the refusal suggestion. Absent → the shipped default: the Oracle is tool-only.
   */
  spawnable?: boolean
  /** Child tool surface for this role. */
  tools?: {
    /** Allowlist that replaces this role's built-in child deny map. */
    available?: string[]
  }
  /** Optional provider/model route for children of this role (Jarvis-owned roles). */
  route?: string
  /** Optional model-group id carried with the role route for failover. */
  chain?: string
  /** Optional Jarvis-owned MCP server allowlist for children of this role. */
  mcp?: string[]
  /** Optional skill allowlist for children of this role. */
  skills?: string[]
}

/** One role after the settings registry merges over the code defaults. */
export interface ResolvedRole {
  /** Registry id used by the `role` tool parameter and settings keys. */
  id: string
  /** Display label, when one is configured. */
  label?: string
  /** Child system-prompt persona. */
  persona?: string
  /** Fleet grouping hint for UI consumers. */
  group?: RoleGroup
  /** Whether a Fleet seat row shows this role (retired roles are absent). */
  seat: boolean
  /** Whether this role exists in the code defaults (not only in settings). */
  builtin: boolean
  /** Contributing plugin (`plugin:<source>`) when no operator entry overrides it. */
  source?: string
  /**
   * Whether the generic delegation tool may spawn this role. `false` means the
   * role is tool-only: it stays listed (seat and permissions surface intact)
   * but `subagent` refuses it and the refusal never suggests it.
   */
  spawnable: boolean
  /**
   * Explicit child tool allowlist from `tools.available`; when present it
   * replaces {@link ResolvedRole.deny} for this role.
   */
  available?: readonly string[]
  /** Built-in child tool deny extras; empty for a settings-only role or when `available` replaces the deny map. */
  deny: readonly string[]
  /** Optional per-role child model route from a plugin role descriptor. */
  route?: { readonly provider: string; readonly model: string; readonly chain?: string }
  /** Optional Jarvis-owned MCP server allowlist from a plugin role descriptor. */
  mcp?: readonly string[]
  /** Optional skill allowlist from a plugin role descriptor. */
  skills?: readonly string[]
}

/** The Settings service handle this tool reads through (`ctx.get('settings')`). */
export interface OrchestrationSettingsHandle {
  /** Describe every configurable profile entry; the shared document rides the matching `ns`. */
  describe?: () => ReadonlyArray<{ ns: string; value?: unknown }>
}

/**
 * One add/remove edit over a compiled child tool list
 * (`enpoi-orchestration.extendBuiltins`). A name in both lists is added: the
 * later, explicit instruction wins, and the result keeps the base order with
 * additions appended.
 */
export interface BuiltinListEdit {
  /** Names added to the compiled list. */
  add?: readonly string[]
  /** Names removed from the compiled list before additions. */
  remove?: readonly string[]
}

/** Structural view of the `enpoi-orchestration` document this tool consumes. */
export interface OrchestrationSettingsDocument {
  /** Per-role child model route, keyed by role id; a cleared seat stores null. */
  personas?: Record<string, { provider?: string; model?: string; chain?: string } | null>
  /** Model-group chains the persona routes may reference, keyed by chain id. */
  chains?: Record<string, {
    /** Ordered failover links; the first enabled link is the initial route. */
    links?: ReadonlyArray<{ provider?: string; model?: string }>
    disabled?: boolean
  }>
  /** Operator role registry, merged over the code defaults. */
  roles?: Record<string, RoleRegistryEntry>
  /** Operator permission overrides, including per-role tool availability. */
  permissions?: { agents?: Record<string, { available?: string[]; tools?: Record<string, 'allow' | 'ask' | 'deny'> }> }
  /**
   * Merge-mode edits over the compiled child tool lists. The role edits apply
   * only while the built-in allowlist is the effective layer: an explicit
   * `roles.<id>.tools.available` or `permissions.agents.<id>.available` entry
   * replaces the role's built-in surface and its extension wholesale. The
   * shared edits always apply, because every child surface unions the shared
   * floor in.
   */
  extendBuiltins?: {
    /** Per-role edits over `ROLE_CHILD_ALLOW`, keyed by role id. */
    roles?: Record<string, BuiltinListEdit>
    /** Edits over `SHARED_CHILD_DENY`. */
    sharedDeny?: BuiltinListEdit
    /** Edits over `SHARED_CHILD_KEEP`. */
    sharedKeep?: BuiltinListEdit
  }
}

/** The group values a {@link RoleRegistryEntry.group} may name. */
const ROLE_GROUPS: readonly RoleGroup[] = ['supervision', 'specialists', 'council', 'custom']

/** Escape a role id so it matches literally inside a word-boundary pattern. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Read one settings entry as a registry object; invalid JSON entries are ignored. */
function asRoleRegistryEntry(value: unknown): RoleRegistryEntry | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value
    : undefined
}

/** Keep only a declared {@link RoleGroup}. */
function asRoleGroup(value: unknown): RoleGroup | undefined {
  return ROLE_GROUPS.includes(value as RoleGroup) ? value as RoleGroup : undefined
}

/** The profile entry id owning the orchestration document this tool consumes. */
export const ORCHESTRATION_ENTRY_ID = 'enpoi-orchestration'

/**
 * Entry ids the last completed read found without a configurable form, so the
 * warning fires once per entry change instead of once per delegation.
 */
const entryWithoutVolatileForm = new Set<string>()

/** One completed `enpoi-orchestration` read, carried into {@link listRoleRegistry}. */
export interface OrchestrationDocumentRead {
  /** The described document, or `undefined` when no configurable entry exists. */
  readonly document: OrchestrationSettingsDocument | undefined
}

/**
 * Read the live `enpoi-orchestration` document through the Settings service's
 * `describe()` descriptors (the profile entry of the same id owns the document
 * after the settings→Config migration). A missing service, an entry without a
 * configurable form, or a failed read yields `undefined`, so delegation keeps
 * its code defaults instead of failing. The engine omits entries whose Config
 * declares no volatile field, so an absent entry warns once per entry change
 * through `warn` when the caller can report it.
 * @param settings - the Settings service handle (`ctx.get('settings')`).
 * @param warn - sink for the once-per-entry-change no-volatile-form warning.
 * @returns the document, or `undefined` when it is unavailable.
 */
export function readOrchestrationDocument(
  settings: OrchestrationSettingsHandle | undefined,
  warn?: (message: string) => void,
): OrchestrationSettingsDocument | undefined {
  try {
    if (settings?.describe === undefined) return undefined
    const document = settings.describe().find(entry => entry.ns === ORCHESTRATION_ENTRY_ID)?.value
    if (typeof document !== 'object' || document === null) {
      if (warn !== undefined && !entryWithoutVolatileForm.has(ORCHESTRATION_ENTRY_ID)) {
        entryWithoutVolatileForm.add(ORCHESTRATION_ENTRY_ID)
        warn(`tool-subagent: ${ORCHESTRATION_ENTRY_ID} has no volatile form; consumers fall back to defaults`)
      }
      return undefined
    }
    entryWithoutVolatileForm.delete(ORCHESTRATION_ENTRY_ID)
    return document
  } catch {
    // A settings read is best-effort: a provider fault must not fail delegation.
    return undefined
  }
}

/**
 * Resolve the operator's role registry: the code-default roles merged with
 * `enpoi-orchestration.roles`. A settings entry with a built-in id overrides
 * that role's persona, label, group, and tool surface; an entry with a new id
 * adds a role; `disabled: true` retires a role — built-in or not — from every
 * surface, while `seat: false` only hides its Fleet row. Read fresh per spawn,
 * so settings edits apply on the next dispatch.
 * @param settings - the Settings service handle; omit for the code defaults.
 * @param read - a completed {@link readOrchestrationDocument} result; omit to read here.
 * @returns every active role keyed by its id.
 */
export function listRoleRegistry(
  settings?: OrchestrationSettingsHandle,
  read?: OrchestrationDocumentRead,
  pluginRoles?: ReadonlyMap<string, PluginRoleDescriptor>,
  resolveChain?: (id: string) => ReadonlyArray<{ provider?: unknown; model?: unknown }> | undefined,
): Record<string, ResolvedRole> {
  const document = read === undefined ? readOrchestrationDocument(settings) : read.document
  const configured: unknown = document?.roles
  const overrides = new Map<string, RoleRegistryEntry>()
  const retired = new Set<string>()
  if (typeof configured === 'object' && configured !== null && !Array.isArray(configured)) {
    for (const [id, value] of Object.entries(configured)) {
      const entry = asRoleRegistryEntry(value)
      if (entry === undefined) continue
      if (entry.disabled === true) retired.add(id)
      else overrides.set(id, entry)
    }
  }
  const registry: Record<string, ResolvedRole> = {}
  for (const id of new Set([...Object.keys(ROLE_PERSONAS), ...pluginRoles?.keys() ?? [], ...overrides.keys()])) {
    if (retired.has(id)) continue
    const builtinPersona = ROLE_PERSONAS[id]
    const entry = overrides.get(id)
    const pluginEntry = pluginRoles?.get(id)
    const available = Array.isArray(entry?.tools?.available)
      ? entry.tools.available.map(String)
      : Array.isArray(pluginEntry?.tools?.available) ? [...pluginEntry.tools.available] : undefined
    const routeText = typeof entry?.route === 'string' ? entry.route.trim() : undefined
    const slash = routeText === undefined ? -1 : routeText.indexOf('/')
    const explicitChain = typeof entry?.chain === 'string' && entry.chain.trim() !== '' ? entry.chain.trim() : undefined
    let route: { readonly provider: string; readonly model: string; readonly chain?: string } | undefined
    if (routeText !== undefined && routeText !== '' && routeText !== 'inherit' && routeText !== 'default' && slash > 0 && slash < routeText.length - 1) {
      route = {
        provider: routeText.slice(0, slash), model: routeText.slice(slash + 1),
        ...explicitChain === undefined ? {} : { chain: explicitChain },
      }
    } else if (routeText !== undefined && routeText !== '' && routeText !== 'inherit' && routeText !== 'default') {
      // A bare route value is a model-group id: resolve it to its first ready
      // member through the live chain registry (or fall back to none so the
      // child inherits the parent instead of failing the spawn).
      const links = resolveChain === undefined ? undefined : resolveChain(routeText)
      const link = links?.[0]
      const provider = typeof link?.provider === 'string' ? link.provider : undefined
      const model = typeof link?.model === 'string' ? link.model : undefined
      route = provider !== undefined && model !== undefined && provider !== '' && model !== ''
        ? { provider, model, chain: routeText }
        : undefined
    }
    if (route === undefined) route = pluginEntry?.route
    const mcp = Array.isArray(entry?.mcp) && entry.mcp.length > 0
      ? entry.mcp.map(String)
      : Array.isArray(pluginEntry?.mcp) && pluginEntry.mcp.length > 0 ? [...pluginEntry.mcp] : undefined
    const skills = Array.isArray(entry?.skills) && entry.skills.length > 0
      ? entry.skills.map(String)
      : Array.isArray(pluginEntry?.skills) && pluginEntry.skills.length > 0 ? [...pluginEntry.skills] : undefined
    const persona = typeof entry?.persona === 'string'
      ? entry.persona
      : pluginEntry?.persona ?? builtinPersona
    const label = typeof entry?.label === 'string' ? entry.label : pluginEntry?.label
    const group = asRoleGroup(entry?.group ?? pluginEntry?.group)
    // Spawnability is data-driven and reversible: an operator entry wins, then
    // a plugin descriptor, then the shipped tool-only default (the Oracle).
    const spawnable = entry?.spawnable ?? pluginEntry?.spawnable ?? !NON_SPAWNABLE_BUILTINS.includes(id)
    // An operator entry owns the row even when its id originated in a plugin.
    const source = entry === undefined && pluginEntry !== undefined ? `plugin:${pluginEntry.source}` : undefined
    registry[id] = {
      id,
      seat: entry?.seat ?? pluginEntry?.seat ?? true,
      builtin: builtinPersona !== undefined,
      spawnable,
      deny: available === undefined ? ROLE_CHILD_DENY[id] ?? [] : [],
      ...persona !== undefined ? { persona } : {},
      ...label !== undefined ? { label } : {},
      ...group !== undefined ? { group } : {},
      ...available !== undefined ? { available } : {},
      ...source !== undefined ? { source } : {},
      ...route !== undefined ? { route } : {},
      ...mcp !== undefined ? { mcp } : {},
      ...skills !== undefined ? { skills } : {},
    }
  }
  return registry
}

/**
 * The registry read used to audit a STORED, BUILT-IN, or KEEP availability list
 * (`permissions.agents[role].available`, the registry's `tools.available`, the
 * {@link ROLE_CHILD_ALLOW} code defaults, and {@link SHARED_CHILD_KEEP}):
 * operator data and profile composition outlive tool renames, so an
 * unresolvable name is dropped with a warning instead of reaching
 * `tools.restrict()`, whose unknown-allow check would abort the child's spawn.
 * The code-authored `config.toolFilter` never goes through this audit — there
 * an unknown name stays a build-time contract and keeps throwing; the built-in
 * lists name profile-provided tools (research customs, web tools, the
 * whiteboard) whose registration depends on the deployment composition, so
 * they are audited like stored lists and never fail a spawn.
 */
interface AvailabilityAudit {
  /** Whether the registry resolves a tool name for the spawning agent's scope. */
  readonly isKnown: (name: string) => boolean
  /** Warning sink for each dropped name. */
  readonly warn: (message: string) => void
  /**
   * Expand one `*` pattern against the live registry names. Omitted in tests
   * and older seams: a wildcard then degrades to an unknown name (dropped).
   */
  readonly expand?: (pattern: string) => string[]
}

/**
 * Drop names one availability list carries that the live registry no longer
 * resolves, warning once per name. The known subset keeps its order; the
 * caller re-deduplicates when composing the filter.
 * @param available - the availability allowlist, in authored order.
 * @param source - the list's owner for the warning (e.g. `role "fixer"`, `child keep list`).
 * @param audit - registry lookup plus warning sink.
 * @returns the resolvable names, in their authored order.
 */
function auditAvailability(
  available: readonly string[],
  source: string,
  audit: AvailabilityAudit,
): string[] {
  const kept: string[] = []
  for (const name of available) {
    if (name.includes('*') && audit.expand !== undefined) {
      const matches = audit.expand(name)
      if (matches.length > 0) {
        for (const match of matches) kept.push(match)
        continue
      }
      audit.warn(`tool-subagent: ${source} names unavailable tool pattern "${name}" — matching no live tool, dropping it so the child still spawns`)
      continue
    }
    if (audit.isKnown(name)) kept.push(name)
    else audit.warn(`tool-subagent: ${source} names unavailable tool "${name}" — dropping it so the child still spawns`)
  }
  return kept
}

/**
 * Apply one `extendBuiltins` add/remove edit to a compiled child tool list.
 * The base keeps its order, removed names drop out, additions append in their
 * authored order, an addition overrides a removal of the same name, and the
 * result is de-duplicated.
 * @param base - the compiled list (e.g. `ROLE_CHILD_ALLOW[role]`).
 * @param edit - the operator's add/remove edit, or undefined for the base.
 * @returns the edited list; the base itself when no edit applies.
 */
function applyBuiltinListEdit(base: readonly string[], edit: BuiltinListEdit | undefined): string[] {
  if (edit === undefined) return [...base]
  const removed = new Set((edit.remove ?? []).map(String))
  const added = (edit.add ?? []).map(String)
  return [...new Set([...base.filter(name => !removed.has(name)), ...added])]
}

/**
 * Compose the per-child tool filter: the configured filter merged with the
 * shared worker deny list and the selected role's surface. Configured deny
 * entries survive (first, de-duplicated), the configured `allow` list passes
 * through untouched, and `deny` wins over `allow` in `tools.restrict()`.
 * Unknown deny names are no-ops there. A stored, built-in, or keep availability
 * list is audited against the live registry first (see
 * {@link AvailabilityAudit}); configured code-authored names are never
 * audited. `enpoi-orchestration.extendBuiltins` edits the compiled lists in
 * place (see {@link applyBuiltinListEdit}) without replacing them; an explicit
 * stored allowlist still replaces its role's built-in surface and extension.
 *
 * Composition is provider-independent: a provider without the `toolFilter`
 * capability still receives the composed floor in its start request, and the
 * subagent service refuses that request loudly (`assertCapabilities`) rather
 * than starting a child with the parent's full tool surface. Returning the
 * configured filter — or none — would leak that surface, so this function
 * never does.
 * @param configured - the tool instance's configured filter, if any.
 * @param document - the live `enpoi-orchestration` document, if any.
 * @param role - the resolved specialist role.
 * @param roleEntry - the registry entry for `role`.
 * @param audit - live-registry audit for stored and built-in availability names.
 * @returns the composed filter; always defined, because the shared deny floor
 *   keeps every child surface narrower than its parent's.
 */
export function childToolFilter(
  configured: Config['toolFilter'],
  document: OrchestrationSettingsDocument | undefined,
  role: string,
  roleEntry: ResolvedRole,
  audit: AvailabilityAudit,
): NonNullable<Config['toolFilter']> {
  const builtinEdits = document?.extendBuiltins
  // The keep names are profile-provided (the whiteboard and the compressor
  // retrieval exist only where their plugins mount), so an unmounted one must
  // degrade to the live registry instead of aborting the spawn.
  // The reserved PTC transport is mode-owned presentation, never a role
  // capability: an operator edit that names it in the keep list must not make
  // `tools.restrict({ allow })` throw, nor strip it from an explicit deny.
  const keep = auditAvailability(
    applyBuiltinListEdit(SHARED_CHILD_KEEP, builtinEdits?.sharedKeep),
    'child keep list',
    audit,
  ).filter(name => name !== RUN_CODE_NAME)
  const keepTool = (name: string): boolean => keep.includes(name)
  // Agent Teams is opt-in per root Session. The board tools are probed like
  // every other profile-provided name: when Team mode is off they are not in
  // the live registry, so they are simply absent from the composed surface
  // instead of warning (their presence is expected to vary per session).
  const teamSurface = TEAM_WORKER_ROLES.has(role)
    ? TEAM_TASK_TOOLS.filter(name => audit.isKnown(name))
    : []
  // The Oracle and the Librarian are the children allowed to delegate
  // (operator design: the reviewer spawns its own researchers; the librarian's
  // deep research dial fans out to leaf readers). Every other role keeps the
  // shared subagent veto.
  const delegatingRole = role === 'oracle' || role === 'librarian'
  const sharedDeny = applyBuiltinListEdit(
    (delegatingRole
      ? SHARED_CHILD_DENY.filter(name => name !== 'subagent')
      : SHARED_CHILD_DENY).filter(name => !keepTool(name)),
    builtinEdits?.sharedDeny,
  )
  // Layer precedence (doc 61 WP-S6): the permission allowlist is the operator's
  // hard gate and wins; the role registry's `tools.available` (Dynamic → Roles)
  // is the fallback that gives a user-defined role a surface; then the built-in
  // allowlist (`ROLE_CHILD_ALLOW` for librarian/oracle/fixer/designer, the
  // server's live surfaces as code defaults), extended in place by an
  // `extendBuiltins.roles` edit; absent all three, the registry entry's
  // built-in deny extras apply. The shared anti-leak floor is always unioned
  // in, and the read-only whiteboard keep list survives every surface.
  const builtinAllow = ROLE_CHILD_ALLOW[role]
  const stored = roleAvailableAllowlist(document, role)
    ?? roleEntry.available
    ?? (builtinAllow === undefined ? undefined : applyBuiltinListEdit(builtinAllow, builtinEdits?.roles?.[role]))
  if (stored !== undefined) {
    // Explicit surface: allow the named tools plus the whiteboard keep list,
    // deny everything else except the shared anti-leak floor (never widen what
    // SHARED_CHILD_DENY already removes). A stored availability list may name
    // the reserved transport; drop it from the allow mask (the selected mode
    // appends it unless an explicit deny removes it) so a role's own surface
    // never turns into a `tools.restrict({ allow: [run_code] })` spawn throw.
    const storedSurface = auditAvailability(stored, `role "${role}"`, audit)
      .filter(name => name !== RUN_CODE_NAME)
    return {
      ...configured,
      allow: [...new Set([...configured?.allow ?? [], ...storedSurface, ...keep, ...teamSurface])],
      deny: [...new Set([...configured?.deny ?? [], ...sharedDeny, ...roleToolDenies(document, role)])],
    }
  }
  return {
    ...configured,
    ...configured?.allow !== undefined
      ? { allow: [...new Set([...configured.allow, ...keep])] }
      : {},
    deny: [...new Set([
      ...configured?.deny ?? [],
      ...sharedDeny,
      ...roleEntry.deny.filter(name => !keepTool(name)),
      ...roleToolDenies(document, role),
    ])],
  }
}

/**
 * Operator-overridable role availability (doc 55 P2): when the permission
 * settings define `agents[role].available`, that allowlist REPLACES the
 * registry's `tools.available`, the built-in {@link ROLE_CHILD_ALLOW} surface,
 * and the built-in role deny map (the operator's explicit surface wins
 * wholesale); absent → the registry's `tools.available`, then the built-in
 * allowlist, else the built-in ROLE_CHILD_DENY table applies. Read fresh per
 * spawn, so edits hot-swap on the next dispatch.
 * @param document - the live `enpoi-orchestration` document, if any.
 * @param role - the selected specialist role, if any.
 * @returns the permission allowlist, or undefined when the operator set none.
 */
function roleAvailableAllowlist(
  document: OrchestrationSettingsDocument | undefined,
  role: string | undefined,
): string[] | undefined {
  if (role === undefined) return undefined
  const available = document?.permissions?.agents?.[role]?.available
  return Array.isArray(available) ? available.map(String) : undefined
}

/**
 * Operator tool-level denies for one selected role. The role id here is the
 * TRUSTED spawn parameter (not a descriptor label or task prose); feeding these
 * names into the child toolFilter's `deny` list makes `tools.restrict()` the
 * execution backstop, rather than relying on the child's parent-preset policy
 * or on hiding the tool from the catalog alone. An explicit deny of the
 * reserved PTC transport is executable now that `tools.restrict()` accepts it
 * in `deny`; command-level role `bashPatterns` cannot be expressed through a
 * tool filter and remain a policy-channel limitation.
 * @param document - the live orchestration document.
 * @param role - the selected role id.
 * @returns deny rows for the role's explicit tool entries.
 */
function roleToolDenies(
  document: OrchestrationSettingsDocument | undefined,
  role: string,
): string[] {
  const tools = document?.permissions?.agents?.[role]?.tools
  if (tools === undefined || typeof tools !== 'object') return []
  return Object.entries(tools)
    .filter(([, policy]) => policy === 'deny')
    .map(([name]) => name)
}

/**
 * Task-type suggestion signals; a signal only names a role the registry still
 * has, and the name is printed in the refusal rather than used to select.
 * The vocabulary is the common delegation register: review/audit/verify/
 * compare/map/analyze read as exploration, design/UI reads as design,
 * implement/fix/refactor reads as implementation, and research/document reads
 * as library research. Explorer precedes fixer on purpose: "review then fix X"
 * is a review delegation that mentions its follow-up.
 */
const ROLE_SIGNALS: ReadonlyArray<readonly [string, RegExp]> = [
  ['librarian', /\b(research|investigat\w*|gather\w*|sources?|api docs?|document\w*|web search|external|references?)\b/],
  ['explorer', /\b(map\w*|explor\w*|codebase|structure|locate|find where|understand the code|review\w*|audit\w*|verif\w*|compar\w*|inspect\w*|analy[sz]\w*|survey|assess\w*|scan\w*)\b/],
  ['designer', /\b(ui|ux|design\w*|styles?|css|interface|responsive|visual|layout\w*|theme\w*|mockups?|wireframes?|frontend)\b/],
  ['fixer', /\b(implement\w*|fix\w*|patch\w*|refactor\w*|write code|bugs?|change the code|build\w*|create|update|rename|migrat\w*)\b/],
]

/**
 * Detect the specialist role a delegation description or prompt hints at. This
 * is only the suggestion printed by a role-less refusal, never a default or a
 * selection: the id it returns is always a spawnable registry id, and the call
 * still fails without an explicit `role`.
 * @param registry - the live role registry; its ids are the explicit names.
 * @param description - the delegated task description.
 * @param prompt - the delegated task prompt.
 * @returns the suggested role id, or undefined when nothing matches.
 */
export function detectSubagentRole(
  registry: Record<string, ResolvedRole>,
  description?: string,
  prompt?: string,
): string | undefined {
  const text = `${description ?? ''} ${prompt ?? ''}`.toLowerCase()
  // 1. Explicit role name wins — a tool-only role (the Oracle) is never a
  // delegation target, so naming it must not silently spawn it.
  for (const role of Object.keys(registry)) {
    if (registry[role]?.spawnable === false) continue
    const re = new RegExp(`\\b${escapeRegExp(role)}\\b`, 'i')
    if (re.test(text)) return role
  }
  // 2. Task-type heuristics shape the refusal suggestion. A retired or
  // tool-only role is never suggested.
  for (const [role, re] of ROLE_SIGNALS) {
    const candidate = registry[role]
    if (candidate !== undefined && candidate.spawnable && re.test(text)) return role
  }
  return undefined
}

/** Model-facing per-dispatch child narrowing arguments. */
export interface ChildControlRequest {
  readonly tools?: readonly string[]
  readonly skills?: readonly string[]
  readonly mcp?: readonly string[]
}

function stringListArg(value: unknown, name: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new SubagentError(`\`${name}\` must be an array of strings`, 'CHILD_CONTROL_INVALID')
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') throw new SubagentError(`\`${name}\` entries must be non-empty strings`, 'CHILD_CONTROL_INVALID')
    const trimmed = item.trim()
    if (!out.includes(trimmed)) out.push(trimmed)
  }
  return out.length === 0 ? undefined : out
}

/** Read the optional per-dispatch narrowing arguments from tool args. */
export function parseChildControls(args: Record<string, unknown>): ChildControlRequest {
  const tools = stringListArg(args.tools, 'tools')
  const skills = stringListArg(args.skills, 'skills')
  const mcp = stringListArg(args.mcp, 'mcp')
  return {
    ...tools === undefined ? {} : { tools },
    ...skills === undefined ? {} : { skills },
    ...mcp === undefined ? {} : { mcp },
  }
}

/** The MCP server id embedded in one `mcp__<server>__<tool>` name. */
export function mcpServerOfToolName(name: string): string | undefined {
  if (!name.startsWith('mcp__')) return undefined
  const rest = name.slice(5)
  const index = rest.indexOf('__')
  if (index <= 0) return undefined
  return rest.slice(0, index)
}

/**
 * Apply the role's MCP server allowlist and the per-dispatch narrowing to the
 * composed child filter. Narrowing only ever removes or keeps the role's
 * surface: a dispatch request outside the role's tools/MCP/skills throws.
 * @param base - the filter from {@link childToolFilter}.
 * @param role - selected role id.
 * @param roleEntry - resolved role.
 * @param requests - model-supplied per-dispatch narrowing.
 * @param knownNames - live visible tool names (for dynamic MCP tool names).
 * @returns the narrowed filter plus the optional skill allowlist for the child.
 */
export function applyChildControls(
  base: NonNullable<Config['toolFilter']>,
  role: string,
  roleEntry: ResolvedRole,
  requests: ChildControlRequest,
  knownNames: readonly string[],
): { toolFilter: NonNullable<Config['toolFilter']>; skillFilter?: readonly string[] } {
  let allow = base.allow === undefined ? undefined : [...base.allow]
  const deny = [...base.deny ?? []]
  const addDeny = (name: string): void => { if (!deny.includes(name)) deny.push(name) }
  const addAllow = (name: string): void => { if (allow === undefined) allow = []; if (!allow.includes(name)) allow.push(name) }

  // ── MCP servers: role allowlist (when set) intersected with the dispatch request ──
  const roleMcp = roleEntry.mcp !== undefined && roleEntry.mcp.length > 0 ? new Set(roleEntry.mcp) : undefined
  if (requests.mcp !== undefined) {
    for (const server of requests.mcp) {
      if (roleMcp !== undefined && !roleMcp.has(server)) {
        throw new SubagentError(`mcp narrowing for role "${role}" cannot widen: server "${server}" is not in the role's MCP list`, 'CHILD_CONTROL_WIDENS')
      }
      if (server.includes('__') || server.trim() === '') {
        throw new SubagentError(`mcp server "${server}" is not a valid server id`, 'CHILD_CONTROL_INVALID')
      }
    }
  }
  const allowedMcp = requests.mcp !== undefined
    ? new Set(requests.mcp)
    : roleMcp
  if (allowedMcp !== undefined) {
    for (const name of knownNames) {
      const server = mcpServerOfToolName(name)
      if (server === undefined) continue
      if (allowedMcp.has(server)) { if (allow !== undefined) addAllow(name) } else addDeny(name)
    }
  }

  // ── tools: requested subset must already be in the role's surface ──
  if (requests.tools !== undefined) {
    const known = new Set(knownNames)
    for (const name of requests.tools) {
      if (known.size > 0 && !known.has(name)) {
        throw new SubagentError(`tool "${name}" is not available to narrow for role "${role}"`, 'CHILD_CONTROL_WIDENS')
      }
      const roleAllows = allow !== undefined ? allow.includes(name) : !deny.includes(name)
      if (!roleAllows) {
        throw new SubagentError(`tool "${name}" is not in role "${role}"'s surface; per-dispatch narrowing cannot widen it`, 'CHILD_CONTROL_WIDENS')
      }
    }
    const requested = new Set(requests.tools)
    allow = allow === undefined
      ? requests.tools.filter(name => !deny.includes(name))
      : allow.filter(name => requested.has(name))
    if (allow.length === 0) {
      // A filter with only deny is valid; an empty allow would hide everything.
      // Keep at least the requested names (already checked against the role).
      allow = [...requests.tools]
    }
  }
  return {
    toolFilter: { ...allow === undefined ? {} : { allow }, ...deny.length === 0 ? {} : { deny } },
    ...roleSkillsOf(role, roleEntry, requests),
  }
}

function roleSkillsOf(role: string, roleEntry: ResolvedRole, requests: ChildControlRequest): { skillFilter?: readonly string[] } {
  const roleSkills = roleEntry.skills !== undefined && roleEntry.skills.length > 0 ? roleEntry.skills : undefined
  if (requests.skills !== undefined) {
    if (roleSkills !== undefined) {
      for (const name of requests.skills) {
        if (!roleSkills.includes(name)) {
          throw new SubagentError(`skill narrowing for role "${role}" cannot widen: skill "${name}" is not in the role's skill list`, 'CHILD_CONTROL_WIDENS')
        }
      }
    }
    return { skillFilter: [...requests.skills] }
  }
  return roleSkills === undefined ? {} : { skillFilter: [...roleSkills] }
}

/** Resolve the model's optional scheduling request into one execution route. */


/**
 * Install one delegation-tool composition.
 * The owning composition shares its registrations across Agents; child startup resolves the selected preset.
 * @param ctx - Context that owns the registrations.
 * @param config - delegation-tool configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const presets = new SubagentPresetSelection(config)
  if (presets.configured && ctx.get('agentPresets') === undefined) {
    throw new Error('tool-subagent: agent preset selection requires the agent-presets service')
  }
  // Direct apply() bypasses Schemastery's numeric constraints. A direct-apply
  // omission stays capless (the schema default only runs through the loader).
  if (config.maxDepth !== 'provider-managed') assertSubagentMaxDepth(config.maxDepth)
  const toolName = config.toolName ?? 'subagent'

  const modelSelectionEnabled = config.modelSelection === true
  const childControlsEnabled = config.childControls === true

  const assertSubagentProviderConfiguration = (subagentProvider: SubagentProvider): void => {
    presets.assertProvider(subagentProvider)
    // The static configuration states whether the runtime enforces a numeric
    // depth budget; live settings only pick the number, so this check needs no
    // settings read (which would otherwise run on every tool mount).
    if (config.maxDepth !== 'provider-managed' && !subagentProvider.capabilities.depthLimit) {
      throw new Error(
        `tool-subagent: provider "${subagentProvider.name}" cannot enforce maxDepth (no depthLimit capability) — `
        + 'set maxDepth: \'provider-managed\' to leave the recursion budget to the provider',
      )
    }
    if (config.agentOptions !== undefined && !subagentProvider.capabilities.agentOptions) {
      throw new Error(
        `tool-subagent: provider "${subagentProvider.name}" does not support child agentOptions`,
      )
    }
    if (modelSelectionEnabled && !subagentProvider.capabilities.agentOptions) {
      throw new Error(
        `tool-subagent: provider "${subagentProvider.name}" does not support child model selection`,
      )
    }
  }

  // Validate provider-owned config outside the optional LLM binding so an
  // invalid provider always rejects its registration or this plugin's load.
  ctx.on('subagent/provider-added', (subagentProvider) => {
    if (subagentProvider.name === config.provider) assertSubagentProviderConfiguration(subagentProvider)
  })
  const initialProvider = ctx.subagents.getProvider(config.provider)
  if (initialProvider !== undefined) assertSubagentProviderConfiguration(initialProvider)

  if (config.modelDiscovery === true) registerListSubagentModels(ctx)

  // Load order and HMR replacement can change provider availability while
  // this fiber remains active.
  let mounted: { subagentProvider: SubagentProvider; definition: ToolDefinition; disposeTool: () => void } | undefined
  const mount = (subagentProvider: SubagentProvider): void => {
    assertSubagentProviderConfiguration(subagentProvider)
    const wording = providerWording(subagentProvider.inheritsParentContext)
    const providerRouteDefaults = subagentProvider.agentRouteDefaults
    const defaultRoute = providerRouteDefaults !== undefined || hasConfiguredLlmSelection(config.agentOptions)
      ? 'the default model configured for this tool'
      : 'your current model and reasoning effort'
    // Discovery visibility is per Agent; only a same-instance owner is known to exist at mount.
    const providerSource = config.modelDiscovery === true ? ' Use a provider id listed by `list_subagent_models`.' : ''
    const definition = defineTool({
      name: toolName,
      description: wording.description
        + ' The tool never infers `role` from the task text; every call must name one.'
        + ' This tool starts an independently managed subagent and immediately returns its name. If you are still online when it finishes, the runtime automatically delivers its completion notice. The notice includes the final answer unless the child sent you a message just before finishing.'
        + (subagentProvider.prepareContinuable !== undefined
          ? ' Use `send_message` to steer it while running or continue its conversation after it finishes.'
          : ' This backend does not accept follow-up messages.')
        + (modelSelectionEnabled && subagentProvider.inheritsParentContext
          ? ' Changing the route can prevent provider-side reuse of the inherited conversation prefix.'
          : ''),
      parameters: {
        description: {
          type: 'string',
          required: true,
          description: 'A short (3-5 word) description of the delegated task, for display. '
            + "Use the language of the user's current request.",
        },
        name: {
          type: 'string',
          description: 'Optional short name for the subagent, unique among the subagents you create: lower-case letters, '
            + 'digits, and hyphens, starting with a letter, at most 32 characters; lead is reserved for the root agent. Omitted names default to agent-1, agent-2, and so on.',
        },
        prompt: {
          type: 'string',
          required: true,
          description: wording.promptDescription,
        },
        role: {
          type: 'string',
          // Schema-optional on purpose: an omission must reach the tool's live
          // roster refusal (ROLE_REQUIRED) instead of a generic missing-property
          // schema error. The description still marks it REQUIRED to the model.
          description: 'REQUIRED specialist role id from the live role registry: it decides the child persona, '
            + 'tool surface, and model route. Shipped ids: librarian, fixer, explorer, designer; '
            + 'custom ids come from enpoi-orchestration.roles. The tool never infers it from the task '
            + 'text. An omitted, unknown, or tool-only id (the Oracle) is refused with the live roster.'
            // A deployment without selectable presets exposes no `agent_preset`
            // parameter, so its role text must not mention one either.
            + (presets.choices === undefined
              ? ''
              : ' When both `role` and `agent_preset` are supplied, `role` wins for persona, tool surface, '
                + 'and model route; `agent_preset` still selects the base preset composition the role overrides.'),
        },
        report_mode: {
          type: 'string',
          enum: ['bounded', 'full-inline'],
          description: 'Settlement report delivery for this child: bounded (default) caps the inline '
            + 'excerpt and spills the full report; full-inline returns the report inline up to the hard ceiling.',
        },
        ...presets.choices === undefined ? {} : {
          agent_preset: {
            type: 'string' as const,
            enum: [...presets.choices],
            description: presets.description,
          },
        },
        ...modelSelectionEnabled ? {
          provider: {
            type: 'string' as const,
            description: 'LLM provider id for the subagent; requires `model`. Set only when the task needs a different model; '
              + `omit \`provider\`, \`model\`, and \`reasoning_effort\` to run the subagent on ${defaultRoute}.${providerSource}`,
          },
          model: {
            type: 'string' as const,
            description: 'Model id within that provider; requires `provider`.',
          },
          reasoning_effort: {
            type: 'string' as const,
            description: 'Reasoning effort id; requires `provider` and `model`. Omit to use that model\'s default effort.',
          },
        } : {},
        ...childControlsEnabled ? {
          tools: {
            type: 'array' as const,
            items: { type: 'string' as const },
            description: 'Optional narrowing: exact tool names this child keeps (must be a subset of the role\'s tool surface; never widens).',
          },
          skills: {
            type: 'array' as const,
            items: { type: 'string' as const },
            description: 'Optional narrowing: skill names this child may load (must be a subset of the role\'s skills when the role lists them).',
          },
          mcp: {
            type: 'array' as const,
            items: { type: 'string' as const },
            description: 'Optional narrowing: Jarvis-owned MCP server ids this child may use (must be a subset of the role\'s MCP list).',
          },
        } : {},
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            kind: { type: 'string', required: true, const: 'activation' },
            name: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: `started subagent ${value.name}` }],
        presentationMeta: (_args, value) => ({ kind: value.kind, name: value.name }),
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const parent = exec.agent
        if (!parent) {
          // Non-agent callers provide no parent for delegation ownership.
          throw new ToolContextUnavailableError('subagent tool requires a calling agent (exec.agent was undefined)')
        }

        const settingsHandle = ctx.get('settings') as OrchestrationSettingsHandle | undefined
        const document = readOrchestrationDocument(settingsHandle, (message) => { ctx.logger.warn(message) })
        // Share this single read with the runtime's limit getters for the
        // delegation about to start, so they never describe the document again.
        seedSubagentLimitSnapshot(ctx.subagents, document)
        const pluginRoles = (ctx.get('subagentRoles') as PluginRoleRegistry | undefined)?.effective()
        const chainLinks = (id: string): ReadonlyArray<{ provider?: unknown; model?: unknown }> | undefined => {
          try {
            const service = ctx.get('modelChains') as { resolve?: (chainId: string) => { links?: ReadonlyArray<{ provider?: unknown; model?: unknown }> } | undefined } | undefined
            if (typeof service?.resolve !== 'function') return undefined
            return service.resolve(id)?.links
          } catch {
            return undefined
          }
        }
        const registry = listRoleRegistry(settingsHandle, { document }, pluginRoles, chainLinks)
        const role = typeof (args as { role?: unknown }).role === 'string'
          ? (args as { role: string }).role
          : undefined
        if (role === undefined) {
          throw new SubagentError(
            roleRequiredMessage(
              registry,
              detectSubagentRole(registry, args.description, args.prompt),
              document !== undefined,
            ),
            'ROLE_REQUIRED',
          )
        }
        const roleEntry = registry[role]
        if (roleEntry === undefined) {
          throw new SubagentError(unknownRoleMessage(role, registry, document !== undefined), 'ROLE_UNKNOWN')
        }
        if (roleEntry.spawnable === false) {
          throw new SubagentError(nonSpawnableRoleMessage(role), 'ROLE_NOT_SPAWNABLE')
        }
        const agentPreset = presets.resolve(args as PresetSelectionRequest)
        const modelRequest = delegationModelRequest(args as DelegationModelRequest)
        const routes = modelSelectionEnabled && hasDelegationModelRequest(modelRequest)
          ? ctx.get('subagentModelSelection')?.allowedRoutes()
          : undefined
        const modelSelectionPolicy = routes === undefined ? undefined : { routes }
        const parentOptions = parentAgentOptionsForDelegation(parent)
        const configuredChildAgentOptions = hasConfiguredLlmSelection(config.agentOptions) && providerRouteDefaults !== undefined
          ? { ...providerRouteDefaults, ...config.agentOptions }
          : config.agentOptions
        const requestedChildAgentOptions = withInheritedChain(
          requestedAgentOptions(
            configuredChildAgentOptions,
            modelRequest,
            modelSelectionEnabled,
            modelSelectionPolicy,
            parentOptions,
            ctx.tools.get('list_subagent_models', parent, exec.toolSet) !== undefined,
          ) ?? resolveSubagentPersonaModel(document?.personas, role, document?.chains, chainLinks)
            ?? roleEntry.route,
          parentOptions,
        )
        // A role persona route obeys the same Host allowlist as an explicit
        // request when one exists.
        if (hasDelegationModelRequest(modelRequest)
          && requestedChildAgentOptions?.provider !== undefined && requestedChildAgentOptions.model !== undefined) {
          assertAllowedModelSelection(
            modelSelectionPolicy,
            parentOptions,
            { provider: requestedChildAgentOptions.provider, model: requestedChildAgentOptions.model },
            ctx.tools.get('list_subagent_models', parent, exec.toolSet) !== undefined,
          )
        }
        // Only a model-authored selection or a tool-configured route needs a
        // live-adapter preflight. An operator persona/chain route is deployment
        // config: it is forwarded to the provider exactly as configured, and
        // demanding its adapter here would refuse a valid delegated child.
        const requiresRoutePreflight = hasDelegationModelRequest(modelRequest)
          || hasConfiguredLlmSelection(config.agentOptions)
        if (requiresRoutePreflight && requestedChildAgentOptions !== undefined) {
          const llm = ctx.get('llm')
          if (llm === undefined) {
            throw new ToolContextUnavailableError('cannot resolve the selected child LLM route because the `llm` service is unavailable')
          }
          const inheritParentReasoningEffort = providerRouteDefaults === undefined && !hasDelegationModelRequest(modelRequest)
          await preflightChildLlmRoute(
            llm,
            parentOptions,
            requestedChildAgentOptions,
            exec.signal,
            inheritParentReasoningEffort,
          )
          if (ctx.subagents.getProvider(config.provider) !== subagentProvider) {
            throw new SubagentError(
              `subagent provider "${config.provider}" changed while resolving the child LLM route; retry the delegation`,
              'PROVIDER_CHANGED',
            )
          }
        }
        exec.signal.throwIfAborted()
        const reportMode = (args as { report_mode?: unknown }).report_mode === 'full-inline'
          ? 'full-inline' as const
          : (args as { report_mode?: unknown }).report_mode === 'bounded' ? 'bounded' as const : undefined
        const rolePersona = config.persona !== undefined ? config.persona : roleEntry.persona
        const formattedLabel = !new RegExp(`\b${escapeRegExp(role)}\b`, 'i').test(args.description)
          ? `${role.charAt(0).toUpperCase() + role.slice(1)}: ${args.description}`
          : args.description
        const baseToolFilter = childToolFilter(config.toolFilter, document, role, roleEntry, {
          isKnown: name => ctx.tools.get(name, parent) !== undefined,
          warn: (message) => { ctx.logger.warn(message) },
          expand: (pattern) => {
            const escaped = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('.*')
            const matcher = new RegExp(`^${escaped}$`, 'u')
            return [...new Set(ctx.tools.definitions(parent).map(definition => definition.name))]
              .filter(name => matcher.test(name))
          },
        })
        const knownNames = ctx.tools.definitions(parent).map(definition => definition.name)
        const controls = childControlsEnabled ? parseChildControls(args as Record<string, unknown>) : {}
        const { toolFilter, skillFilter } = applyChildControls(baseToolFilter, role, roleEntry, controls, knownNames)
        const maxDepth = ctx.subagents.resolveMaxDepth(config.maxDepth)
        const request = {
          // A continuable local child gets the budget clause from the manager;
          // an external one-shot provider sees the request itself, so the tool
          // applies the same standing clause here.
          prompt: (subagentProvider.prepareContinuable === undefined
            ? withChildBudgetGuidance([{ type: 'text', text: args.prompt }])
            : [{ type: 'text', text: args.prompt }]) as ContentBlock[],
          parent,
          role,
          ...agentPreset === undefined ? {} : { agentPreset },
          ...requestedChildAgentOptions !== undefined ? { agentOptions: requestedChildAgentOptions } : {},
          ...maxDepth !== undefined ? { maxDepth } : {},
          ...rolePersona === undefined ? {} : { persona: rolePersona },
          toolFilter,
          ...skillFilter === undefined ? {} : { skillFilter },
          ...reportMode === undefined ? {} : { reportMode },
        }

        const started = await ctx.subagents.startActivation({
          provider: config.provider,
          label: formattedLabel,
          ...args.name === undefined ? {} : { name: args.name },
          ...request,
          signal: exec.signal,
          delivery: 'parent',
        })
        return { kind: 'activation' as const, name: started.name }
      },
    })
    const disposeTool = ctx.effect(() => {
      const unregister = ctx.tools.register(definition)
      delegationTools.add(definition)
      return () => {
        delegationTools.delete(definition)
        unregister()
      }
    })
    // oxlint-disable-next-line typescript/no-misused-promises -- Tool and guidance disposal are synchronous.
    mounted = { subagentProvider, definition, disposeTool }
  }

  // Register listeners before checking presence so no synchronous change is missed.
  ctx.on('subagent/provider-added', (subagentProvider) => {
    if (subagentProvider.name === config.provider && mounted === undefined) mount(subagentProvider)
  })
  ctx.on('subagent/provider-removed', (name) => {
    if (name !== config.provider || mounted === undefined) return
    mounted.disposeTool()
    mounted = undefined
  })
  const present = ctx.subagents.getProvider(config.provider)
  if (present !== undefined) {
    mount(present)
  } else {
    // A backend fiber may activate later; a misspelled provider remains visible in this log.
    ctx.logger.info(`subagent provider "${config.provider}" not registered yet; the "${config.toolName ?? 'subagent'}" tool will register when it appears`)
  }
  ctx.systemPrompt.section({
    name: `tool:${toolName}`,
    order: ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT'),
    retirement: `The ${toolName} tool is no longer available. Its instructions no longer apply.`,
    text: (context) => {
      if (mounted === undefined) return ''
      const visible = [...delegationTools]
        .filter(tool => ctx.tools.get(tool.name, context.scope) === tool)
        .map(tool => tool.name)
        .sort()
      if (visible[0] !== toolName) return ''
      const names = visible.map(name => `\`${name}\``).join(' or ')
      return `Start independent delegations with ${names} together in one assistant message and continue useful work while they run. The concurrency limit of all the subagents is ${ctx.subagents.maxActiveSubagents}. When only waiting for their results remains, end your turn instead of sleeping or polling; the next result starts a new turn. Collect the subagent results required to complete the task before giving the user a final answer.\n\nBash, formatters, code generators, and scripts can overwrite concurrent edits without conflict detection; coordinate their changes explicitly. The agent integrating the work must review the final diff and run relevant tests.`
    },
  })
  ctx.systemPrompt.context({
    name: `tool:${toolName}:depth`,
    order: ctx.systemPrompt.getContextOrder('SUBAGENT_DELEGATION'),
    text: (context) => {
      if (context.agent === undefined || mounted === undefined
        || ctx.tools.get(toolName, context.scope) !== mounted.definition) return ''
      const maxDepth = ctx.subagents.resolveMaxDepth(config.maxDepth)
      if (maxDepth === undefined) return ''
      const depth = delegationDepthOf(context.agent)
      if (depth < maxDepth) return ''
      return `Delegation depth for \`${toolName}\`: current ${depth}, maximum ${maxDepth}, remaining levels 0.`
        + ` Do not call \`${toolName}\` at this depth; carry out the work directly.`
    },
  })
}
