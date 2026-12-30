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
import { MAX_APPROVAL_TEXT_CHARS, sanitizeApprovalText } from './approval-text.ts'
import type { PeerExecApprovalDecision, PeerExecApprovalPage, PeerExecApprovalRequest, PeerExecApprovalSeam } from './types.ts'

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

/**
 * Every attached Agent, in registration order. A host-level exec ask has no
 * Agent turn of its own, so raising it on exactly one arbitrary Agent (the
 * most recently attached, which may be a peer-created Session no human is
 * looking at) hides the card. Dispatching to all attached Agents lets every
 * open session window show it; the first decisive answer wins and the shared
 * settle signal withdraws the rest.
 */
function agentsOf(ctx: Context): readonly Agent[] {
  const registry = (ctx as unknown as { get?: (key: string) => unknown }).get?.('agents') as AgentSource | undefined
  return registry?.list?.() ?? []
}

/** Typed access to an optional Cordis service without importing its module. */
function contextService(ctx: Context, key: string): unknown {
  const get = (ctx as unknown as { get?: (key: string) => unknown }).get
  if (typeof get !== 'function') return undefined
  return get.call(ctx, key)
}

/** Build the human-facing reason for one exec/write ask. */
function reasonOf(request: PeerExecApprovalRequest): string {
  // Never a raw device UUID on a human card: the pair alias is the name the
  // operator gave this device on their own side.
  const caller = sanitizeApprovalText(request.caller.name)
  if (request.kind === 'write') return `Remote device ${caller} wants to write ${sanitizeApprovalText(request.path ?? 'a file')}`
  const command = sanitizeApprovalText(request.command ?? request.reason)
  return `Remote device ${caller} wants to run: ${command}`
}

/** Whether any displayed field exceeds the shared approval text ceiling. */
function tooLarge(request: PeerExecApprovalRequest): boolean {
  const limit = (value: string | undefined): boolean => value !== undefined && value.length > MAX_APPROVAL_TEXT_CHARS
  return limit(request.command) || limit(request.path) || limit(request.cwd) || limit(request.reason)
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
      if (signal.aborted) return 'unavailable'
      if (tooLarge(request)) return 'too-large'
      const page = contextService(ctx, 'peerExecApprovalPage') as PeerExecApprovalPage | undefined
      if (page === undefined) return 'unavailable'
      // Normal hosts use only the host-wide page (plus the calling device,
      // handled by the exec service). Dispatching approval/request on attached
      // Agents would duplicate the card in Web/TUI and let unrelated answerers
      // (deciders, PeerAskRegistry) answer it. The stick keeps its own page and
      // its TUI Agent cards, but marks the request so no other pairing can see
      // or answer it.
      if (page.stickPage !== true) return await page.request(request, signal)
      const agents = agentsOf(ctx)
      const reason = reasonOf(request)
      const toolName = request.kind === 'write' ? 'peer.exec.fsWrite' : 'peer.exec.run'
      // One settle signal shared by every Agent dispatch and the page seam:
      // the first decisive answer aborts the others so no stale card survives.
      const settled = new AbortController()
      return await new Promise<PeerExecApprovalDecision>((resolve) => {
        let remaining = agents.length + 1
        let done = false
        const finish = (decision: PeerExecApprovalDecision): void => {
          if (done) return
          done = true
          signal.removeEventListener('abort', onAbort)
          if (decision !== 'unavailable') settled.abort()
          resolve(decision)
        }
        function onAbort(): void { finish('unavailable') }
        signal.addEventListener('abort', onAbort, { once: true })
        const combined = AbortSignal.any([signal, settled.signal])
        for (const agent of agents) {
          void ctx.waterfall(
            scopeTarget(agent, agent),
            'approval/request',
            {
              agent,
              toolName,
              reason,
              signal: combined,
              peerExec: true,
            } as never,
            () => Promise.resolve<ApprovalOutcome>('unavailable'),
          ).then((outcome) => {
            const decision = decisionOf(outcome)
            if (decision !== 'unavailable') finish(decision)
            else if (--remaining === 0) finish('unavailable')
          }, () => {
            if (--remaining === 0) finish('unavailable')
          })
        }
        void page.request(request, combined).then((decision) => {
          if (decision !== 'unavailable') finish(decision)
          else if (--remaining === 0) finish('unavailable')
        }, () => {
          if (--remaining === 0) finish('unavailable')
        })
      })
    },
  }
  ctx.provide('peerExecApproval', seam)
  return true
}
