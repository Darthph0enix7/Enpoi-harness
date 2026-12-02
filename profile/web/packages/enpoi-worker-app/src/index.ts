/**
 * The worker app's command-line provider: it parses the worker flag family
 * (`--peer-port`, `--peer-follow-budget-ms`, `--peer-max-followers`) and
 * provides the immutable values as `workerStartup` for the carrier row.
 *
 * It also refuses an ambiguous state root: `DSH_WORKER_HOME`, when set, must
 * name the active `DSH_HOME`, and `DSH_WORKER_SOURCE_HOME` (the read-only
 * composition source) must not be the active home. Separation is a correctness
 * property, not a confinement claim.
 *
 * @module dsh-enpoi-worker-app
 */

import { Command } from 'commander'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { parseCmdline } from '@deepseek-ai/dsh-cmdline'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type {} from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { ApprovalOutcome, ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'
import type {} from '@deepseek-ai/dsh-user-questions/types'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Durable hub-supplied per-session prompt additions. */
    'peer/session-context': { readonly systemAppend?: string, readonly persona?: string }
  }
}

/** Stable Cordis plugin name. */
export const name = 'worker-startup'

/** Services required before the flags can be resolved. */
export const inject = ['cmdlineArgs']

/** Service provided by this plugin and injected by the carrier row. */
export const WORKER_STARTUP_SERVICE = 'workerStartup'

/** Immutable worker invocation values. */
export interface WorkerStartupValues {
  /** Loopback peer port; `0` asks the OS for one. */
  readonly port: number
  /** Concurrent follow streams. */
  readonly maxFollowers: number
  /** One follow stream's lifetime bound. */
  readonly followBudgetMs: number
}

/** The worker flag family, as commander parsed it. */
interface WorkerOptions {
  peerPort?: string
  peerMaxFollowers?: string
  peerFollowBudgetMs?: string
}

/** Parse a decimal flag and reject non-integers and out-of-range values. */
function integerFlag(program: Command, value: string | undefined, name: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback
  if (!/^\d+$/u.test(value)) program.error(`error: ${name} must be a non-negative integer, got ${JSON.stringify(value)}`)
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    program.error(`error: ${name} must be between ${String(min)} and ${String(max)}, got ${JSON.stringify(value)}`)
  }
  return parsed
}

/** This app's command, flags, and help text. */
function workerCommand(): Command {
  return new Command()
    .name('dsh --profile worker')
    .description('Run the headless Enpoi worker: the operator Web composition without a UI, serving only the authenticated peer API on loopback.')
    .helpOption('-h, --help', 'show this help')
    .option('--peer-port <port>', 'loopback peer port; pass 0 to let the OS pick a free one', '0')
    .option('--peer-max-followers <count>', 'concurrent peer.follow streams (default 4)')
    .option('--peer-follow-budget-ms <ms>', 'maximum lifetime of one peer.follow stream (default 180000)')
    .addHelpText('after', `
Examples:
  dsh --profile worker --peer-port 3091
  dsh --profile worker --peer-port 0 --peer-follow-budget-ms 600000

The profile must be seeded from the operator's Web profile; run
  node profile/web/scripts/seed-worker-profile.mjs --home <worker-home>
and launch with DSH_HOME=<worker-home>.
`)
}

/**
 * Parse and provide the worker invocation as an ordinary Cordis service.
 * @param ctx - plugin context carrying the command line.
 */
export function apply(ctx: Context): void {
  const program = workerCommand()
  program.action(() => {
    const options = program.opts<WorkerOptions>()
    const home = resolveDshHome()
    const declaredHome = process.env.DSH_WORKER_HOME
    if (declaredHome !== undefined && declaredHome !== '' && declaredHome !== home) {
      program.error(`error: DSH_WORKER_HOME (${declaredHome}) must equal the active DSH_HOME (${home})`)
    }
    const sourceHome = process.env.DSH_WORKER_SOURCE_HOME
    if (sourceHome !== undefined && sourceHome !== '' && sourceHome === home) {
      program.error('error: DSH_WORKER_SOURCE_HOME must differ from the worker DSH_HOME')
    }
    const port = integerFlag(program, options.peerPort, '--peer-port', 0, 65535, 0)
    const maxFollowers = integerFlag(program, options.peerMaxFollowers, '--peer-max-followers', 1, 64, 4)
    const followBudgetMs = integerFlag(program, options.peerFollowBudgetMs, '--peer-follow-budget-ms', 1000, 86_400_000, 180_000)
    ctx.provide(WORKER_STARTUP_SERVICE, { port, maxFollowers, followBudgetMs } satisfies WorkerStartupValues)
  })
  // Park every human interaction until the authenticated hub answers. This
  // listener must stay non-premature: the peer registry (prepend) mints the
  // ask first; this provider then holds the local chain open. The registry's
  // askParkTimeoutMs expires the ask; nothing here auto-answers.
  const park = (signal?: AbortSignal): Promise<never> => new Promise((_resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return }
    signal?.addEventListener('abort', () => { reject(signal.reason) }, { once: true })
  })
  ctx.on('approval/request', (request: { signal?: AbortSignal }) => park(request.signal))
  ctx.on('user-questions/request', (request: { signal?: AbortSignal }) => park(request.signal))

  // A job-scoped always-allow is checked before the ask registry. It never
  // creates a grant; the peer answer does, and the registry verifies the live
  // job/fence on every use.
  ctx.on('approval/request', (request: ApprovalRequestEvent, next: () => Promise<ApprovalOutcome>) => {
    const grants = ctx.get('peerJobGrants') as {
      isGranted?: (sessionId: string, toolName: string) => boolean
    } | undefined
    if (grants?.isGranted?.(request.agent.session.id, request.toolName) === true) {
      return Promise.resolve<ApprovalOutcome>('allowed-once')
    }
    return next()
  }, { prepend: true })

  // Per-session prompt additions are applied by the agent-plane preset mount
  // (which owns the scoped systemPrompt service); this host service only
  // dispatches and records the durable event for resume.
  type SessionContextHandler = (
    agent: Agent,
    fields: { systemAppend?: string, persona?: string },
    record: boolean,
  ) => Promise<unknown>
  const sessionHandlers = (): Map<string, SessionContextHandler> | undefined => {
    const registry = (globalThis as Record<symbol, unknown>)[Symbol.for('dsh.enpoi.peerSessionContext')] as
      | WeakMap<object, Map<string, SessionContextHandler>>
      | undefined
    const root = ((ctx as unknown as Record<symbol, object | undefined>)[Context.root] ?? ctx) as object
    return registry?.get(root)
  }
  const dispatchSessionContext = async (
    agent: Agent,
    fields: { systemAppend?: string, persona?: string },
    record: boolean,
  ): Promise<void> => {
    const preset = typeof agent.session.header.agentPreset === 'string' ? agent.session.header.agentPreset : 'orchestrator'
    const handler = sessionHandlers()?.get(preset)
    if (handler === undefined) throw new Error(`no session-context control is mounted for preset ${JSON.stringify(preset)}`)
    await handler(agent, fields, record)
  }
  ctx.provide('peerSessionContext', {
    apply: async (agent: Agent, fields: { systemAppend?: string, persona?: string }) => {
      if (fields.systemAppend === undefined && fields.persona === undefined) return
      await dispatchSessionContext(agent, fields, true)
    },
  })
  // Local child questions are denied by the core service unless a forwarder
  // is mounted. The worker forwards them to the nearest live root agent; the
  // root ask is the same authenticated peer ask, and the origin names the
  // child session and call. The plain Web profile mounts no forwarder.
  const labelOf = (agent: Agent): { label?: string, depth?: number } => {
    const header = agent.session.header as { readonly delegationDepth?: unknown } | undefined
    const depth = typeof header?.delegationDepth === 'number' && Number.isSafeInteger(header.delegationDepth)
      ? header.delegationDepth
      : undefined
    let label: string | undefined
    for (const event of (agent.session as { ownEvents?: () => readonly { type?: string, data?: Record<string, unknown> }[] }).ownEvents?.() ?? []) {
      if (event.type !== 'subagent/descriptor') continue
      if (typeof event.data?.label === 'string' && event.data.label.trim() !== '') label = event.data.label.trim()
      break
    }
    return { ...(label === undefined ? {} : { label }), ...(depth === undefined ? {} : { depth }) }
  }
  const findLiveRoot = (agent: Agent): Agent | undefined => {
    const agents = ctx.get('agents') as { get?: (id: string) => Agent | undefined } | undefined
    if (agents?.get === undefined) return undefined
    let current: Agent | undefined = agent
    const seen = new Set<string>()
    while (current !== undefined) {
      const id = current.session.id
      if (seen.has(id)) return undefined
      seen.add(id)
      const parentId = (current.session.header as { readonly parentSession?: unknown }).parentSession
      if (typeof parentId !== 'string' || parentId === '') return current
      const parent = agents.get(parentId)
      if (parent === undefined) return undefined
      current = parent
    }
    return undefined
  }
  ctx.provide('userQuestionForwarder', {
    ask: async (request: {
      readonly questions: readonly unknown[]
      readonly agent: Agent
      readonly signal?: AbortSignal
      readonly sourceCallId?: string
      readonly origin?: { readonly childSessionId: string }
    }) => {
      const root = findLiveRoot(request.agent)
      if (root === undefined || root.id === request.agent.id) {
        throw new Error('no live root agent is available for the child question')
      }
      const userQuestions = ctx.get('userQuestions') as {
        ask?: (next: Record<string, unknown>) => Promise<unknown>
      } | undefined
      if (userQuestions?.ask === undefined) throw new Error('the user-questions service is not composed')
      return await userQuestions.ask({
        questions: request.questions,
        agent: root,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        origin: {
          childSessionId: request.origin?.childSessionId ?? request.agent.session.id,
          ...labelOf(request.agent),
          ...(request.sourceCallId === undefined ? {} : { callId: request.sourceCallId }),
        },
      })
    },
  })

  ctx.on('agent/created', ({ agent }: { agent: Agent }) => {
    const events = (agent.session as { ownEvents?: () => readonly { type?: string, data?: { systemAppend?: unknown, persona?: unknown } }[] })
      .ownEvents?.() ?? []
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type !== 'peer/session-context') continue
      const systemAppend = typeof event.data?.systemAppend === 'string' ? event.data.systemAppend : undefined
      const persona = typeof event.data?.persona === 'string' ? event.data.persona : undefined
      if (systemAppend !== undefined || persona !== undefined) {
        const fields: { systemAppend?: string, persona?: string } = {}
        if (systemAppend !== undefined) fields.systemAppend = systemAppend
        if (persona !== undefined) fields.persona = persona
        void dispatchSessionContext(agent, fields, false).catch((error: unknown) => {
          ctx.logger?.warn(`peer session context reapply failed: ${String(error)}`)
        })
      }
      return
    }
    return undefined
  })

  // Host-level tool-group control: preset mounts register their seat handler
  // through a process-global registry, so peer create can apply a selection
  // before the first turn without making a preset-provided service.
  ctx.provide('toolGroupControl', {
    apply: async (agent: Agent, selection: { readonly attach?: readonly string[], readonly detach?: readonly string[] }) => {
      const registry = (globalThis as Record<symbol, unknown>)[Symbol.for('dsh.enpoi.toolGroupControl')] as
        | WeakMap<object, Map<string, (agent: Agent, selection: { readonly attach?: readonly string[], readonly detach?: readonly string[] }) => Promise<{ attached: readonly string[] } | undefined>>>
        | undefined
      const root = ((ctx as unknown as Record<symbol, object | undefined>)[Context.root] ?? ctx) as object
      const preset = typeof agent.session.header.agentPreset === 'string' ? agent.session.header.agentPreset : 'orchestrator'
      const handler = registry?.get(root)?.get(preset)
      if (handler === undefined) throw new Error(`no tool-group control is mounted for preset ${JSON.stringify(preset)}`)
      return handler(agent, selection)
    },
  })

  parseCmdline(ctx, program)
}
