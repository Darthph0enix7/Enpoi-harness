/**
 * Council fiber lifecycle — ported from the pre-redesign engine and
 * generalized to seats (doc 54). Preserves the five anti-leak measures:
 *   - dual-level quiet (spec.quiet + request.quiet)  [c4726c2ad8]
 *   - send_message denied                             [335ffa7]
 *   - text-only extraction (no reasoning blocks)      [3b15d87]
 *   - I12 route pinning via personas at spawn
 *   - unconditional deny list (unknown names are no-ops)
 *
 * Evidence fencing (doc 54 §6, corrected Wave 9): the deliberation tier keeps
 * the READ-ONLY research surface (read/glob/grep/read_image plus web_search/
 * web_fetch and the custom research pair) so a seat can ground its own claims.
 * Mutation, shell, fleet control-plane, MCP, tool-group and card surfaces stay
 * denied. The broker remains available for a typed, cited NEED_EVIDENCE answer;
 * a council that must deliberate broker-only can still opt into the full
 * retrieval fence via `councilDenyList(..., { retrieval: false })`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { getBriefService } from 'dsh-enpoi-context-keeper'
import { configuredRoleToolDenies, readOrchestrationDocument, type SettingsDocumentReader } from 'dsh-enpoi-contracts'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'

/**
 * The council diagnostic log under the harness home. `$DSH_HOME` wins so an
 * isolated Host (rehearsal, worker) never appends to the live `~/.dsh`; the
 * default is the plain-install `~/.dsh`. Resolved per call.
 * @returns the absolute log path.
 */
function councilLogFile(): string {
  const configured = process.env.DSH_HOME?.trim()
  const home = configured !== undefined && configured !== '' ? configured : path.join(os.homedir(), '.dsh')
  return path.join(home, 'logs', 'enpoi-council.log')
}
/**
 * Append to the council diagnostic log without affecting the run.
 * @param msg - the diagnostic line to append.
 * @returns whether the file write succeeded.
 */
export function councilDiag(msg: string): boolean {
  try {
    const file = councilLogFile()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, `[${new Date().toISOString()}] ${msg}\n`)
    return true
  } catch (error) {
    return false
  }
}

/** Bounded wait for the demand-driven Living Brief before council start. */
export const BRIEF_WAIT_MS = 4_000

export async function ensureBriefWithin(parent: Agent, signal: AbortSignal, waitMs = BRIEF_WAIT_MS): Promise<void> {
  const brief = getBriefService()
  if (brief === null || brief === undefined) return
  const pending = brief.ensureFreshBrief(parent.session, signal).catch((error: unknown) => {
    councilDiag(`brief wait degraded: ${String(error)}`)
    return null
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs) })
  try {
    await Promise.race([pending.then(() => undefined), timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
  if (signal.aborted) throw signal.reason ?? new Error('aborted')
}

/** Extract the final report text from message blocks (reasoning excluded). */
export function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (content !== null && typeof content === 'object') {
    if ('message' in content && typeof (content as { message: unknown }).message === 'object') {
      const inner = (content as { message: { content?: unknown } }).message?.content
      if (inner !== undefined) return textOfContent(inner)
    }
    if ('text' in content && typeof (content as { text: unknown }).text === 'string') {
      return (content as { text: string }).text
    }
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part !== null && typeof part === 'object') {
          const blockType = (part as { type?: unknown }).type
          if ((blockType === 'text' || blockType === undefined)
            && 'text' in part && typeof (part as { text: unknown }).text === 'string') {
            return (part as { text: string }).text
          }
        }
        return ''
      })
      .filter((t) => t.length > 0)
      .join('\n')
  }
  return ''
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4)
}

// Base deny list for EVERY council fiber (anti-leak). Passed UNCONDITIONALLY —
// the fork's tools.restrict() skips unknown deny names safely.
// NOTE: `run_code` is deliberately absent from this base list because core
// `tools.restrict()` rejects it in `allow` but accepts it in `deny`; a role's
// explicit `run_code: deny` is merged into the child filter at spawn. This is
// NOT a claim that PTC is non-functional or tool-fenced: a seat holding
// run_code can run a program with direct filesystem/process effects, bounded
// only by its OS sandbox.
export const COUNCIL_DENIED_TOOLS = [
  // Control-plane of the parent fleet never belongs to a deliberating seat.
  // Upstream's one-row `tool-subagent-control` registers all four names, so
  // naming only `send_message` (the fork's pre-merge denial) let `list_agents`
  // and `interrupt_agent` leak into every council catalog after the merge.
  'send_message', 'wait_agent', 'interrupt_agent', 'list_agents',
  'oracle_review', 'dispatch_task', 'subagent', 'subagent_fork', 'subagent_codex',
  'subagent_claude_code', 'edit', 'write', 'str_replace_editor',
  'plan_mode', 'goal', 'roundtable', 'chorus',
  'memory_save', 'memory_rescind', 'memory_confirm',
  'ralph',
  'create_goal', 'get_goal', 'update_goal', 'exit_plan_mode',
  'job_output', 'job_list', 'job_kill',
  'skill', 'ask_user_question',
  // Councils cannot register sub-councils (amendment #10)
  'council_register',
  // Read-only registry listing is an operator surface, not a seat surface.
  'council_list',
  // Seats request evidence through the epoch broker (NEED_EVIDENCE), not the
  // synchronous request_evidence tool — one evidence ingress per seat.
  'request_evidence',
  // Harness authoring is the creator seat's own surface, and reviewer-exec is
  // a reviewer-seat capability: a council child inherits its parent's preset
  // (the pre-execute seat guard refuses the trio to every orchestrator/
  // sysadmin parent) and the capabilities advertise filter already strips
  // `review_run` from every council catalog because the agent role is the
  // parent preset. Naming all four here keeps the seat catalog honest even
  // when a seat label resolves to a seat-restricted tool group or a future
  // advertise pass turns reviewer-aware; a council seat's protocol is
  // deliberation, not workspace test execution.
  'plugin_manager',
  'cordis_inspect',
  'settings_describe',
  'settings_mutate',
  'review_run',
  // Root-session-only instrumentation, delegation answers, tool tuning and
  // Team board controls: a council seat deliberates on the shared board/prompt,
  // never on the operator's diagnostics card, a child's question loop, the
  // root optimizer's scripts or another session's Team tasks.
  'fast_report', 'answer_child', 'escalate_to_user', 'optimize_tools', 'run_session_script',
  'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  // Session/global tooling and review cards are root-session surfaces: a
  // council seat must not re-shape its own catalog (the tool_groups meta-tool
  // would let it attach peer/debug) or emit conversation cards.
  'tool_groups', 'present',
  // External MCP capabilities are not part of the deliberation protocol.
  'mcp', 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
]

/**
 * The web half of the retrieval surface. Wave 9 correction: D42 folded
 * `web_fetch` and the fork's research pair into the seat fence as "retrieval
 * holes", but deliberation MUST be able to research. The read-only web tools
 * are restored to every council seat/referee/chair; the harness policy is
 * "read-only + web_search (+ memory_search + todo)".
 */
export const WEB_RESEARCH_TOOLS = [
  'web_search', 'web_fetch', 'custom_research-fetch', 'custom_research-verify',
] as const

/**
 * The full retrieval surface. The broker child keeps all of it; it is also the
 * set a `{ retrieval: false }` council fence removes from the deliberation
 * tier. Upstream additions to retrieval belong here so the optional fence and
 * the broker stay in agreement.
 */
export const RETRIEVAL_TOOLS = [
  'read', 'glob', 'grep', 'read_image', ...WEB_RESEARCH_TOOLS,
] as const

/**
 * Tools every council fiber keeps regardless of fencing tier: the pinned
 * whiteboard. Seats are fenced off retrieval and mutation, but the board is
 * shared deliberation context — one seat records a finding the others read —
 * so it is subtracted from every deny composition (seats, referee, broker,
 * registered-council denies) and survives the seat hand-off.
 */
export const COUNCIL_KEPT_TOOLS = [
  'board_read', 'board_write',
] as const

const isKeptTool = (name: string): boolean => (COUNCIL_KEPT_TOOLS as readonly string[]).includes(name)

// Deliberation tier (seats, referee, chair) keeps the READ-ONLY research
// surface — filesystem reads and the web tools — but additionally loses
// `bash`. The operator-observed failure (2026-09-27): a referee emitted its
// JSON through a `cat <<JSON` bash heredoc — the fiber result capture reads
// assistant text only, so the pass was silently lost — and a chair spent ~3
// minutes shelling around for a ledger that never existed. Neither role has a
// legitimate shell need; `read` + `web_search` cover grounding, and the
// NEED_EVIDENCE broker stays available. A council that must not touch
// retrieval at all opts into `councilDenyList(..., { retrieval: false })`.
export const DEBATER_DENIED_TOOLS = [...COUNCIL_DENIED_TOOLS, 'bash', 'pwsh'].filter(name => !isKeptTool(name))

/**
 * The deny list for one fiber: the base list plus every REGISTERED council's
 * tool id (settings-registered councils included), so a seat can never invoke
 * another council — the static list can only name the built-ins.
 * @param registeredCouncilTools - council ids that expose a tool right now.
 * @param options - `retrieval: false` restores the strict broker-only fence
 *   (every retrieval tool denied); omitted/true keeps the read-only research
 *   surface for the deliberation tier.
 * @returns the deny names passed to the subagent toolFilter.
 */
export function councilDenyList(
  registeredCouncilTools: readonly string[],
  options: { readonly retrieval?: boolean } = {},
): string[] {
  const base = options.retrieval === false
    ? [...DEBATER_DENIED_TOOLS, ...RETRIEVAL_TOOLS]
    : DEBATER_DENIED_TOOLS
  return [...new Set([...base, ...registeredCouncilTools.filter(id => id !== 'roundtable' && id !== 'chorus')])]
    .filter(name => !isKeptTool(name))
}

// The BROKER child keeps the research surface (it is the errand boy's door).
export const BROKER_KEPT_TOOLS = [...RETRIEVAL_TOOLS]

export interface PersonaModelConfig {
  provider: string
  model: string
  reasoningEffort?: string
}

/** One resolved chain snapshot as the `modelChains` service answers it (doc 60). */
interface ChainSnapshotLink {
  provider: string
  model: string
  effort?: string
}

interface ChainSnapshot {
  id: string
  links: ChainSnapshotLink[]
  attempts?: number
  onCut?: 'failover' | 'continue'
}

/**
 * Resolve a model-chain snapshot through the `modelChains` service (provided
 * by dsh-enpoi-model-chains). Fail-open: a missing service, an unknown or
 * disabled id, a malformed payload, or any read error answers `undefined` and
 * the caller keeps its single-model behaviour.
 */
function resolveChainSnapshot(ctx: Context, id: unknown): ChainSnapshot | undefined {
  if (typeof id !== 'string' || id.trim() === '') return undefined
  try {
    const service = ctx.get('modelChains') as { resolve?: (id: string) => unknown } | undefined
    const snapshot = service?.resolve?.(id.trim())
    if (snapshot === null || typeof snapshot !== 'object') return undefined
    const record = snapshot as { id?: unknown; links?: unknown; attempts?: unknown; onCut?: unknown }
    if (!Array.isArray(record.links)) return undefined
    const links: ChainSnapshotLink[] = []
    for (const raw of record.links) {
      if (raw === null || typeof raw !== 'object') continue
      const link = raw as { provider?: unknown; model?: unknown; effort?: unknown }
      const provider = typeof link.provider === 'string' ? link.provider.trim() : ''
      const model = typeof link.model === 'string' ? link.model.trim() : ''
      if (provider === '' || model === '') continue
      const effort = typeof link.effort === 'string' && link.effort.trim() !== '' ? link.effort.trim() : undefined
      links.push({ provider, model, ...(effort !== undefined ? { effort } : {}) })
    }
    if (links.length === 0) return undefined
    const attempts = typeof record.attempts === 'number' && Number.isFinite(record.attempts) && record.attempts >= 1
      ? Math.floor(record.attempts)
      : undefined
    return {
      id: typeof record.id === 'string' && record.id !== '' ? record.id : id.trim(),
      links,
      ...(attempts !== undefined ? { attempts } : {}),
      onCut: record.onCut === 'continue' ? 'continue' : 'failover',
    }
  } catch {
    return undefined
  }
}

/** A seat's chain assignment: frozen ordered links plus the cut policy. */
export interface PersonaChainConfig {
  id: string
  links: PersonaModelConfig[]
  onCut: 'failover' | 'continue'
  /**
   * Operator-chosen effort for this seat, kept separate from each link's own
   * declared effort so the shared resolver applies it per member.
   */
  operatorEffort?: string
  /**
   * Whether the persona's ACTIVE link is the chain's head, so the fork's
   * `AgentOptions.chain` can be carried without its link resolution overriding
   * the seat's own first route (it starts at the request's named link).
   */
  carryId: boolean
}

/**
 * Resolve a persona's model chain (doc 60) into an ordered link list.
 *
 * `personas[seat].chain` names the chain; the persona's provider/model (when
 * present) is the ACTIVE link and the chain's remaining links follow in order.
 * The returned list is a detached snapshot: callers keep it for the whole
 * seat/run and never re-read settings between attempts. `chain` link `effort`
 * maps onto the existing `reasoningEffort` field so spawns stay unchanged.
 * @param ctx - owning plugin context.
 * @param persona - seat/persona id.
 * @returns the chain snapshot, or undefined (no chain/dangling/disabled/fail-open).
 */
export function resolvePersonaChain(ctx: Context, persona: string): PersonaChainConfig | undefined {
  try {
    const doc = readOrchestrationDocument(ctx.get('settings') as SettingsDocumentReader | undefined)
    const key = persona.toLowerCase().replace(/^the\s+/, '').trim()
    const entry = (doc?.personas as Record<string, { provider?: string; model?: string; reasoningEffort?: string; chain?: string } | null> | undefined)?.[key]
    const snapshot = resolveChainSnapshot(ctx, entry?.chain)
    if (snapshot === undefined) return undefined
    const toModel = (link: ChainSnapshotLink): PersonaModelConfig => ({
      provider: link.provider,
      model: link.model,
      ...(link.effort !== undefined ? { reasoningEffort: link.effort } : {}),
    })
    const chainHead = toModel(snapshot.links[0]!)
    const operatorEffort = entry?.reasoningEffort
    const active: PersonaModelConfig = entry !== undefined && entry.provider && entry.model
      ? (() => {
          const matched = snapshot.links.find(link => link.provider === entry.provider && link.model === entry.model)
          return {
            provider: entry.provider,
            model: entry.model,
            ...(matched?.effort === undefined ? {} : { reasoningEffort: matched.effort }),
          }
        })()
      : chainHead
    const links: PersonaModelConfig[] = [
      active,
      ...snapshot.links.map(toModel).filter(link => !(link.provider === active.provider && link.model === active.model)),
    ]
    const head = snapshot.links[0]!
    return {
      id: snapshot.id,
      links,
      onCut: snapshot.onCut ?? 'failover',
      ...(operatorEffort === undefined ? {} : { operatorEffort }),
      carryId: head.provider === active.provider && head.model === active.model,
    }
  } catch (err: unknown) {
    councilDiag(`resolvePersonaChain error for ${persona}: ${String(err)}`)
    return undefined
  }
}

export function resolvePersonaModel(ctx: Context, persona: string): PersonaModelConfig | undefined {
  try {
    const doc = readOrchestrationDocument(ctx.get('settings') as SettingsDocumentReader | undefined)
    const key = persona.toLowerCase().replace(/^the\s+/, '').trim()
    const entry = (doc?.personas as Record<string, { provider?: string; model?: string; reasoningEffort?: string } | null> | undefined)?.[key]
    if (entry && entry.provider && entry.model) {
      return {
        provider: entry.provider,
        model: entry.model,
        ...(entry.reasoningEffort ? { reasoningEffort: entry.reasoningEffort } : {}),
      }
    }
  } catch (err: unknown) {
    councilDiag(`resolvePersonaModel error for ${persona}: ${String(err)}`)
  }
  return undefined
}

export function applyPersonaModel(ctx: Context, childId: string, persona: string): void {
  try {
    const entry = resolvePersonaModel(ctx, persona)
    if (entry && entry.provider && entry.model) {
      const sessions = ctx.get('sessions') as { get?: (id: string) => Session } | undefined
      const childSession = sessions?.get?.(childId)
      if (childSession && typeof childSession.append === 'function') {
        childSession.append('request/header', {
          header: {
            config: {
              provider: entry.provider,
              model: entry.model,
              ...(entry.reasoningEffort ? { reasoningEffort: entry.reasoningEffort } : {}),
            },
          },
          reason: 'custom',
        })
        councilDiag(`Applied persona model header for ${persona}: ${entry.provider}/${entry.model}`)
      }
    }
  } catch (err: unknown) {
    councilDiag(`applyPersonaModel warning for ${persona}: ${String(err)}`)
  }
}

export interface SeatFiber {
  seatId: string
  label: string
  childId: SessionId
  totalTokens: number
}

/**
 * Spawn one quiet continuable fiber for a council seat.
 * `denyTools` selects the fencing tier (debater vs broker).
 */
export async function startSeatFiber(
  ctx: Context,
  parent: Agent,
  opts: {
    seatId: string
    label: string
    persona: string
    initialPrompt: string
    denyTools: readonly string[]
    /**
     * Explicit link override for chain-aware seats (doc 60). Absent = resolve
     * the persona assignment as before; present = spawn on exactly this link.
     */
    model?: PersonaModelConfig
    /**
     * Chain id carried on `AgentOptions.chain` (the fork's field) so the
     * child's own step retries can escalate pre-commit failures. Only passed
     * when the spawned link is the chain head.
     */
    chainId?: string
    /** Operator-chosen effort for this seat, separate from each link's effort. */
    operatorEffort?: string
  },
  signal: AbortSignal,
): Promise<SeatFiber> {
  const personaModel = opts.model ?? resolvePersonaModel(ctx, opts.seatId)
  // `opts.seatId` is the trusted spawn role id from the council spec (debater,
  // referee, chair, broker, curator), not a descriptor label or the parent
  // preset. Explicit operator role tool denies join the fiber's deny list.
  const roleDenies = configuredRoleToolDenies(
    readOrchestrationDocument(ctx.get('settings') as SettingsDocumentReader | undefined),
    opts.seatId,
  )
  const denyTools = [...new Set([...opts.denyTools, ...roleDenies])]
  // With a carried chain, the child's own group runtime resolves each member's
  // effort (operator intent first, then the link's own effort); only the
  // operator's effort travels in agentOptions. A single concrete route has no
  // chain lookup, so its resolved link/persona effort travels directly.
  const seatEffort = opts.chainId !== undefined
    ? opts.operatorEffort
    : opts.operatorEffort ?? personaModel?.reasoningEffort
  // A caller-delivered activation: the seat's completion notice never reaches
  // the council parent, and the council reads each seat's turn from its log.
  const started = await ctx.subagents.startActivation({
    provider: 'spawn',
    label: opts.label,
    quiet: true,
    delivery: 'caller',
    prompt: [{ type: 'text', text: opts.initialPrompt }],
    parent,
    role: opts.seatId,
    persona: opts.persona,
    toolFilter: denyTools.length > 0 ? { deny: denyTools } : undefined,
    ...(personaModel !== undefined ? {
      agentOptions: {
        provider: personaModel.provider,
        model: personaModel.model,
        ...(opts.chainId !== undefined ? { chain: opts.chainId } : {}),
        ...(seatEffort === undefined ? {} : { reasoningEffort: seatEffort }),
      },
    } : {}),
    signal,
  })
  // Model routing happens at spawn via agentOptions — no extra request/header
  // is appended (a second header duplicated the "System prompt" chip in the
  // trajectory and wrote a reason value the session validator rejects).
  return { seatId: opts.seatId, label: opts.label, childId: started.childId, totalTokens: 0 }
}

/**
 * Follow up on a seat, cancelling unaccepted delivery before a timeout can retire the seat.
 * @param ctx - context providing the subagent service.
 * @param parent - exact live parent that owns the seat.
 * @param fiber - seat receiving the follow-up.
 * @param promptText - text delivered as the next seat turn's input.
 * @param signal - cancellation of the enclosing council run.
 * @param timeoutMs - maximum wait for inbox acceptance, in milliseconds.
 * @returns after inbox acceptance; rejects when admission fails, is cancelled, or times out.
 */
export async function followupSeatFiber(
  ctx: Context,
  parent: Agent,
  fiber: SeatFiber,
  promptText: string,
  signal: AbortSignal,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = new AbortController()
  const deliverySignal = AbortSignal.any([signal, deadline.signal])
  deliverySignal.throwIfAborted()
  const { promise: cancelled, reject } = Promise.withResolvers<never>()
  const onAbort = () => reject(deliverySignal.reason)
  deliverySignal.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => {
    deadline.abort(new Error(`council followup to ${fiber.seatId} (${fiber.childId}) timed out after ${timeoutMs}ms — child activation lock stuck`))
  }, timeoutMs)
  try {
    await Promise.race([
      cancelled,
      // Deliver the next seat prompt as the turn input: an idle seat wakes for
      // its own turn, a running seat consumes it at the nearest step boundary.
      ctx.subagents.sendMessage(
        parent,
        fiber.childId,
        [{ type: 'text', text: promptText }],
        { signal: deliverySignal },
      ),
    ])
  } finally {
    clearTimeout(timer)
    deliverySignal.removeEventListener('abort', onAbort)
  }
}

/**
 * Poll a child session until its turn settles; return the extracted text.
 * Detects provider errors from turn/end immediately.
 */
export async function waitForSeatTurn(
  ctx: Context,
  childId: string,
  signal: AbortSignal,
  timeoutMs = 90_000,
): Promise<string> {
  return (await waitForSeatTurnDetailed(ctx, childId, signal, timeoutMs)).text
}

export interface SeatTurnResult {
  text: string
  /** True when the turn ended at the provider's output-token cap (max-tokens). */
  truncated: boolean
}

/** Per-probe bound: a hung persistence store must not stall the seat wait. */
const PERSISTENCE_PROBE_TIMEOUT_MS = 5_000
/** Minimum gap between persistence probes while the child is still registered. */
const PERSISTENCE_PROBE_INTERVAL_MS = 250

/** Bound one persistence call so a wedged store fails loud, not silent. */
async function withBoundedWait<T>(promise: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} timed out after ${timeoutMs}ms`)), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Read a child's persisted event log with open/read both time-bounded. */
async function readPersistedEvents(
  persistence: SessionPersistence,
  childId: SessionId,
  timeoutMs: number,
): Promise<readonly SessionEvent[]> {
  const handle = await withBoundedWait(
    persistence.open(childId, 'read'),
    timeoutMs,
    `session persistence open for ${childId}`,
  )
  try {
    const page = await withBoundedWait(
      handle.read(0, undefined),
      timeoutMs,
      `session persistence read for ${childId}`,
    )
    return page.events
  } finally {
    try { await handle.close() } catch { /* best-effort close */ }
  }
}

/**
 * Like {@link waitForSeatTurn} but also reports whether the turn ended at the
 * output-token cap — callers can resume the seat instead of arguing from a
 * silently truncated position.
 *
 * Persistence is probed when the child is gone OR while it is still registered
 * but not running. The earlier `agent === undefined` gate missed
 * SETTLED-BUT-STILL-REGISTERED children: their text was durable in persistence,
 * but the wait polled to the 90s deadline instead of reading it.
 */
export async function waitForSeatTurnDetailed(
  ctx: Context,
  childId: string,
  signal: AbortSignal,
  timeoutMs = 90_000,
): Promise<SeatTurnResult> {
  const started = Date.now()
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  signal.addEventListener('abort', onAbort, { once: true })
  let probes = 0
  let lastProbeError: string | undefined
  let lastProbeAt = 0
  try {
    for (;;) {
      if (signal.aborted) throw new Error('council deliberation aborted')
      const elapsed = Date.now() - started
      if (elapsed > timeoutMs) {
        const probeNote = probes === 0
          ? '; no persistence probe was attempted'
          : lastProbeError !== undefined
            ? `; ${probes} persistence probe(s), last failed: ${lastProbeError}`
            : `; ${probes} persistence probe(s) saw no settled turn`
        throw new Error(`council seat timed out after ${timeoutMs}ms (child ${childId} never settled a turn — no assistant text and no completed turn/end observed${probeNote})`)
      }
      const agent = ctx.agents.get(childId as SessionId)
      // Probe when the child is gone OR registered-but-not-running. `!==
      // 'running'` (not `=== 'idle'`) also covers agents whose status is
      // unobservable; a probe that finds no settled turn simply keeps polling.
      const settledOrGone = agent === undefined || (agent as { status?: string }).status !== 'running'
      if (settledOrGone && Date.now() - lastProbeAt >= PERSISTENCE_PROBE_INTERVAL_MS) {
        lastProbeAt = Date.now()
        const persistence = ctx.get('sessionPersistence') as SessionPersistence | undefined
        if (persistence !== undefined) {
          probes += 1
          let events: readonly SessionEvent[] = []
          try {
            events = await readPersistedEvents(
              persistence,
              childId as SessionId,
              Math.max(1, Math.min(PERSISTENCE_PROBE_TIMEOUT_MS, timeoutMs - elapsed)),
            )
            lastProbeError = undefined
          } catch (err) {
            lastProbeError = err instanceof Error ? err.message : String(err)
          }
          const lastUser = [...events].reverse().find(e => e.type === 'user/message')
          const since = lastUser === undefined ? 0 : lastUser.seq
          const messages = events.filter(e => e.type === 'assistant/message' && e.seq > since)
          const extracted = messages
            .map(m => {
              const data = m.data as { message?: { content?: unknown }; content?: unknown }
              return textOfContent(data.message?.content ?? data.content)
            })
            .filter(t => t.length > 0)
            .join('\n')
            .trim()
          if (extracted.length > 0) {
            // Truncation flag: the LAST turn/end before this read may be
            // max-tokens even though text exists (text-first, then cut).
            const truncated = events.some(e => e.type === 'turn/end'
              && (e.data as { reason?: { kind?: string } })?.reason?.kind === 'max-tokens')
            return { text: extracted, truncated }
          }
          // The turn settled with no usable text (reasoning-only or whitespace
          // assistant blocks). Report it IMMEDIATELY with a reason instead of
          // spinning to the deadline — a settled child is never "still working".
          // The operator-observed failure: a chair emitted 34 steps of
          // reasoning + tool calls and no text, the wait kept polling for 90s
          // past its completed turn/end, then the fail-safe respawned it.
          const turnEnd = events.find(e => e.type === 'turn/end' && e.seq > since)
          if (turnEnd !== undefined) {
            const reason = (turnEnd.data as { reason?: { kind?: string; error?: { message?: string }; failure?: { message?: string }; reason?: { kind?: string } } })?.reason
            if (reason?.kind === 'error') {
              throw new Error(`Turn failed: ${reason.error?.message ?? reason.failure?.message ?? 'Model execution failed'}`)
            }
            if (reason?.kind === 'aborted') {
              throw new Error(`Turn was aborted (${reason.reason?.kind ?? 'cancelled'})`)
            }
            return { text: '[NO_OUTPUT: seat settled without text content]', truncated: reason?.kind === 'max-tokens' }
          }
        }
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

export interface SeatTurn {
  seatId: string
  text: string
  tokens: number
  error?: string
}

/**
 * Stop and release seat activations without deleting their session history.
 * @param ctx - context providing the subagent service.
 * @param parent - exact live parent that started these children.
 * @param fibers - seats no longer owned by the council phase or run.
 * @returns after release settles; failures are logged without replacing the run outcome.
 */
export async function disposeSeatFibers(ctx: Context, parent: Agent, fibers: readonly Pick<SeatFiber, 'childId'>[]): Promise<void> {
  const childIds = fibers.map(fiber => fiber.childId)
  if (childIds.length === 0) return
  try {
    await ctx.subagents.drainContinuableChildren(parent, childIds)
  } catch (error) {
    const message = `seat release failed for parent ${parent.session.id}, children ${childIds.join(', ')}: ${String(error)}`
    if (!councilDiag(message)) {
      try { ctx.logger.warn(message) } catch (logError) { /* A failing log exporter must not replace the run outcome. */ }
    }
  }
}

/** Read the Living Brief projection snapshot for context injection. */
export function getLivingBriefText(ctx: Context, parent: Agent): string {
  try {
    const projections = ctx.get('sessionProjections') as
      { snapshot?: (s: Session) => { values?: { livingBrief?: { goal?: string; prose?: { text?: string }; decisions?: Array<{ text: string }>; goalSeq?: number } } } } | undefined
    const snap = projections?.snapshot?.(parent.session)
    const lb = snap?.values?.livingBrief
    if (lb) {
      const goal = lb.goal ? `Goal: ${lb.goal}` : ''
      const prose = lb.prose?.text ?? ''
      const decisions = lb.decisions && lb.decisions.length > 0
        ? `Decisions:\n${lb.decisions.map(d => `• ${d.text}`).join('\n')}`
        : ''
      return [goal, prose, decisions].filter(Boolean).join('\n\n')
    }
  } catch {
    /* no living brief */
  }
  return ''
}
