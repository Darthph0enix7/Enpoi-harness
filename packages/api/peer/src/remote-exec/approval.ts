/**
 * Host-level human approval seam for `peer.exec` `ask` mode.
 *
 * A native remote execution has no Agent turn of its own, so the session
 * `approval` service (which requires an open turn for its durable audit pair)
 * cannot carry the question. Instead this seam raises the standard
 * `approval/request` waterfall on an already-attached target Agent's scope: the
 * normal client approval card renders it, the human decides on the target
 * device, and the answer is returned to the exec service. Choosing an attached
 * Agent is what makes delivery possible without inventing a turn; if the target
 * has no attached session, the ask fails closed (`unavailable`) exactly like a
 * missing answerer.
 *
 * @module @deepseek-ai/dsh-api-peer/remote-exec/approval
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval/types'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import type { PeerExecApprovalDecision, PeerExecApprovalRequest, PeerExecApprovalSeam } from './types.ts'

/** Narrow structural view of the optional agent registry. */
interface AgentSource {
  list?(): readonly Agent[]
}

/** Convert the service's approval vocabulary to the exec seam's closed set. */
function decisionOf(outcome: ApprovalOutcome): PeerExecApprovalDecision {
  if (outcome === 'allowed-once' || outcome === 'allowed-always' || outcome === 'allowed-always-broad') return 'allowed-once'
  if (outcome === 'rejected') return 'rejected'
  return 'unavailable'
}

/** Pick the Agent whose session the target UI is most likely showing. */
function pickAgent(ctx: Context): Agent | undefined {
  const registry = (ctx as unknown as { get?: (key: string) => unknown }).get?.('agents') as AgentSource | undefined
  const agents = registry?.list?.() ?? []
  // `list()` is registration order; the last attached agent is the most recent
  // and therefore the best default for a host-level card.
  return agents.length === 0 ? undefined : agents[agents.length - 1]
}

/** Build the human-facing reason for one exec/write ask. */
function reasonOf(request: PeerExecApprovalRequest): string {
  const caller = request.caller.device
  if (request.kind === 'write') return `Remote device ${caller} wants to write ${request.path ?? 'a file'}`
  const command = request.command ?? request.reason
  return `Remote device ${caller} wants to run: ${command}`
}

/**
 * Build the host-level approval seam. Installation is idempotent: an operator
 * that mounts its own `peerExecApproval` keeps it.
 * @param ctx - host context providing agents and the event waterfall.
 * @returns whether a seam is now provided.
 */
export function installExecApprovalSeam(ctx: Context): boolean {
  const existing = (ctx as unknown as { get?: (key: string) => unknown }).get?.('peerExecApproval')
  if (existing !== undefined) return true
  const seam: PeerExecApprovalSeam = {
    async request(request, signal) {
      const agent = pickAgent(ctx)
      if (agent === undefined) return 'unavailable'
      try {
        const outcome = await ctx.waterfall(
          scopeTarget(agent, agent),
          'approval/request',
          {
            agent,
            toolName: request.kind === 'write' ? 'peer.exec.fsWrite' : 'peer.exec.run',
            reason: reasonOf(request),
            signal,
          },
          () => Promise.resolve<ApprovalOutcome>('unavailable'),
        )
        return decisionOf(outcome)
      } catch {
        return 'unavailable'
      }
    },
  }
  ctx.provide('peerExecApproval', seam)
  return true
}
