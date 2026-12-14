/**
 * The agent-facing `harness_restart` tool.
 *
 * A session turn must never call `systemctl --user restart dsh-web` directly:
 * the restart kills the process hosting the call, so the tool result never
 * returns. This tool owns the two safe shapes:
 *
 * - `after-turn` (default) writes the same durable marker as
 *   `dsh restart --after-turn --all`; the web Host fires it only after every
 *   live turn goes idle (including the caller's own turn, which ends when this
 *   tool returns). Nothing is mid-turn, so no automatic continuation is needed.
 * - `now-with-resume` snapshots every running turn into
 *   `state/restart-resume.json` and fires a detached process restart; after
 *   boot the recorded sessions continue with a developer note. Safe for an
 *   operator script or a session that explicitly accepts being cut.
 *
 * Permission: the tool asks by default. The `sysadmin` and `creator` presets
 * are pre-authorized because restarting and resuming the Host is their job.
 * The tool always finds `dsh` through `${DSH_BIN}` or an absolute path, never
 * through the session PATH.
 * @module @deepseek-ai/dsh/harness-restart-tool
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import {
  DEFAULT_MAX_WAIT_MS,
  DEFAULT_RESTART_PROFILE,
  DEFAULT_RESTART_UNIT,
  fireDetachedRestart,
  recordedServiceUnit,
  SERVICE_SCOPE_SESSION,
  writeRestartMarker,
  RESTART_MARKER_VERSION,
  type DetachedRestartPlan,
} from './restart-after-turn.ts'
import { resolveCliHome } from './version-identity.ts'
import { snapshotForImmediateRestart, type ResumeMarker } from './restart-resume.ts'

/** Presets allowed to restart the Host without an approval round trip. */
const PREAUTHORIZED_PRESETS: ReadonlySet<string> = new Set(['sysadmin', 'creator'])

/** The approval face the tool borrows. */
interface ApprovalFace {
  request(request: {
    agent: Agent
    toolName: string
    callId: string
    reason: string
    signal?: AbortSignal
  }): Promise<ApprovalOutcome>
}

/** The preset registry face used to decide pre-authorization. */
interface PresetFace {
  presetForSession?(session: Agent['session']): string | undefined
}

/** Options for {@link registerHarnessRestartTool}. */
export interface HarnessRestartToolOptions {
  /** Profile whose restart watcher owns the marker. */
  readonly profile?: string
  /** Harness home override (tests). */
  readonly home?: string
  /** Unit override (tests). */
  readonly unit?: string
  /** Detached-fire override (tests). */
  readonly fire?: (unit: string) => DetachedRestartPlan
  /** Clock override (tests). */
  readonly now?: () => number
}

/** One invocation's outcome, serialized as the tool's text result. */
export interface HarnessRestartResult {
  readonly scheduled?: true
  readonly restarted?: true
  readonly mode: 'after-turn' | 'now-with-resume'
  readonly unit: string
  readonly sessionId?: string
  readonly waitAll?: boolean
  readonly deadline?: string
  readonly resumedSessions?: readonly string[]
  readonly via?: DetachedRestartPlan['via']
  readonly note?: string
}

/** Whether one approval outcome granted the operation. */
function granted(outcome: ApprovalOutcome): boolean {
  return outcome === 'allowed-once' || outcome === 'allowed-always' || outcome === 'allowed-always-broad'
}

/**
 * Register `harness_restart` on a live Host context. Root registration makes
 * it visible to every agent; the per-call permission gate below asks unless the
 * session runs the sysadmin or creator preset.
 * @param ctx - active Host context carrying tools, agents, and approval.
 * @param options - profile/unit/fire overrides for tests.
 * @returns disposer removing the registration.
 */
export function registerHarnessRestartTool(ctx: Context, options: HarnessRestartToolOptions = {}): () => void {
  const profile = options.profile ?? process.env.DSH_PROFILE ?? DEFAULT_RESTART_PROFILE
  const home = options.home ?? resolveCliHome()
  const unit = options.unit ?? process.env.DSH_RESTART_UNIT ?? recordedServiceUnit() ?? DEFAULT_RESTART_UNIT
  const now = options.now ?? Date.now
  const fire = options.fire ?? ((target: string): DetachedRestartPlan => fireDetachedRestart(target))
  const tools = (ctx.get('tools') ?? ctx.tools) as {
    register(definition: ReturnType<typeof defineTool>): () => void
  }

  return tools.register(defineTool({
    name: 'harness_restart',
    description: 'Restart the harness Host safely. `after-turn` (default) waits until every live session turn is idle, including the calling turn, then restarts; nothing is mid-turn afterwards. `now-with-resume` restarts immediately and continues every running session after boot with a developer note describing the in-flight step and tools. Never run systemctl/launchctl restart for the Host from a turn: that kills this call. Approval is required unless the session runs the sysadmin or creator preset. Use `dsh` via DSH_BIN or the absolute path the tool reports, never the session PATH.',
    parameters: {
      mode: { type: 'string', enum: ['after-turn', 'now-with-resume'], description: 'Restart shape; after-turn by default.' },
      reason: { type: 'string', description: 'Short operator-facing reason recorded in the marker/log.' },
      maxWaitSec: { type: 'number', description: 'after-turn whole-service idle bound in seconds; defaults to 600.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      const mode = args.mode ?? 'after-turn'
      if (mode !== 'after-turn' && mode !== 'now-with-resume') {
        throw new ToolArgsError(['mode must be "after-turn" or "now-with-resume"'])
      }
      const maxWaitMs = args.maxWaitSec === undefined ? DEFAULT_MAX_WAIT_MS : args.maxWaitSec * 1000
      if (!Number.isFinite(maxWaitMs) || maxWaitMs <= 0) throw new ToolArgsError(['maxWaitSec must be a positive number'])
      const agent = exec.agent
      if (agent === undefined) throw new Error('harness_restart: no calling agent; the tool is session-scoped')
      const sessionId = String(agent.session.id)

      const preset = (ctx.get('agentPresets') as unknown as PresetFace | undefined)?.presetForSession?.(agent.session)
      if (!PREAUTHORIZED_PRESETS.has(preset ?? '')) {
        const approval = ctx.get('approval') as unknown as ApprovalFace | undefined
        if (approval === undefined) {
          throw new Error('harness_restart: this session has no approval channel; restart was not scheduled')
        }
        const outcome = await approval.request({
          agent,
          toolName: 'harness_restart',
          callId: String(exec.callId),
          reason: `Restart the harness (${mode})${args.reason === undefined ? '' : `: ${args.reason}`}`,
          signal: exec.signal,
        })
        if (!granted(outcome)) {
          throw new Error(`harness_restart: the user did not approve the restart (${outcome})`)
        }
      }
      exec.signal.throwIfAborted()

      if (mode === 'after-turn') {
        const requestedAt = now()
        const marker = {
          version: RESTART_MARKER_VERSION,
          sessionId: SERVICE_SCOPE_SESSION,
          unit,
          profile,
          requestedAt,
          deadline: requestedAt + maxWaitMs,
          requestedBy: `harness_restart tool (session ${sessionId})`,
          waitAll: true,
        }
        writeRestartMarker(marker, home)
        const result: HarnessRestartResult = {
          scheduled: true,
          mode,
          unit,
          sessionId,
          waitAll: true,
          deadline: new Date(marker.deadline).toISOString(),
          note: 'The Host restarts after every live turn goes idle; this turn ends normally and no turn needs continuation.',
        }
        return JSON.stringify(result)
      }

      let marker: ResumeMarker
      try {
        marker = snapshotForImmediateRestart(ctx, { profile, home, now })
      } catch {
        marker = { version: 1, profile, writtenAt: now(), sessions: [] }
      }
      const plan = fire(unit)
      const result: HarnessRestartResult = {
        restarted: true,
        mode,
        unit,
        via: plan.via,
        sessionId,
        resumedSessions: marker.sessions.map(record => record.sessionId),
        note: 'The Host restarts detached; sessions running now continue after boot with a developer restart note.',
      }
      return JSON.stringify(result)
    },
  }))
}
