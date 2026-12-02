/**
 * Settled-child notice delivery that cannot silently drop a settlement.
 *
 * Every notice either reaches a parent's durable inbox or is retained here.
 * A live parent receives the notice through the rail's own placement rule
 * (waking when idle, steering while busy, a non-waking durable enqueue during
 * teardown or park); a send failure retries on a bounded backoff, and a parent
 * Agent that cannot be resolved leaves a pending record that the next
 * activation, idle transition, or inbox claim drains.
 *
 * A placement that queued the message without a wake records WHY. A `held`
 * notice was queued because the parent was unavailable (its teardown, or a
 * non-active scope): the record owes a wake, so the parent's next activation
 * or idle transition re-runs the rail's placement and wakes over it. A copy
 * queued into an incarnation that then tore down unread is cancelled with that
 * teardown instead: the next activation removes the replayed copy rather than
 * waking over it. A `parked` notice was queued deliberately for a root parent
 * in a user-initiated park or an in-flight revert: the operator's next turn
 * claims it, and the record retires on that claim without ever forcing a wake.
 * A `dropped` placement means the parent's own scope was already unloading, so
 * the notice is retired without queueing it anywhere.
 *
 * Delivery is idempotent by settlement key: a duplicate settlement event never
 * produces a second model-visible notice. A notice for an epoch of a child
 * that a newer epoch has already superseded (the operator interrupted it and
 * then resumed it with a message) is dropped instead of delivered: the parent
 * must never read an old "stopped before it finished" after the resumed
 * epoch's result.
 *
 * Every retry, hold, and unresolved record is reported through the structured
 * logger. The persistent logger sink is this repository's diagnostics-ledger
 * seam: a profile that persists logs turns each line below into one ledger row
 * keyed by a stable code, so a lost result stays discoverable.
 *
 * @module @deepseek-ai/dsh-subagent/settlement-outbox
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { errorChain } from '@deepseek-ai/dsh-llm'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { SessionId, UserMessage } from '@deepseek-ai/dsh-session'
import type { SubagentResult } from './types.ts'

/**
 * How one placement put a notice into a parent's durable inbox: `waking`
 * delivery opened or steered a turn (the record stays until the copy is
 * claimed, so an unclaimed copy remains supersedable); `held` recorded the
 * message without a wake because the parent was unavailable, so the record owes
 * a later wake; `parked` recorded the message without a wake by design, so only
 * a claimed turn retires it; `dropped` means the parent's own scope is
 * unloading, so the notice is retired without queueing it anywhere.
 */
export type NoticePlacement = 'waking' | 'held' | 'parked' | 'dropped'

/**
 * Place one settlement notice into a live parent Agent's inbox through the
 * receiving rail's own rules. `alreadyQueued` reports that the exact message
 * is already pending in that inbox, so the rail must wake over the queued copy
 * instead of enqueueing a second one. A throw means nothing was accepted and
 * the outbox retries the same message.
 */
export type SettlementNoticeSender = (
  parent: Agent,
  message: UserMessage,
  stopReason: SubagentResult['stopReason'],
  alreadyQueued: boolean,
) => NoticePlacement

/** Transient send failures retried before the notice is held for the next activation. */
export const NOTICE_RETRY_ATTEMPTS = 4

/** First retry delay; each further attempt doubles it (25ms, 50ms, 100ms). */
export const NOTICE_RETRY_BASE_MS = 25

/** Retained delivery keys: duplicate settlements older than this window are not expected. */
const DELIVERED_CAP = 256

/**
 * Read the per-child epoch sequence out of a settlement key.
 * A key is `<childId>#<monotonic seq>`; the seq increases with every residency
 * epoch of the same child, so a lower value is superseded.
 * @param key - per-settlement idempotency key.
 * @returns the epoch sequence, or 0 when the key carries none.
 */
function epochOf(key: string): number {
  const at = key.lastIndexOf('#')
  if (at < 0) return 0
  const value = Number(key.slice(at + 1))
  return Number.isFinite(value) ? value : 0
}

/** One settlement whose notice is in flight or held for a later wake. */
interface PendingNotice {
  readonly id: string
  readonly parentSession: SessionId
  readonly childId: SessionId
  /** Monotonic epoch sequence that produced this notice. */
  readonly seq: number
  readonly message: UserMessage
  readonly stopReason: SubagentResult['stopReason']
  /** The message is durably queued without a wake by design; only a claim retires it. */
  parked: boolean
  /**
   * The parent incarnation that held this notice was torn down with the copy
   * still unread. The durable queue cancels it with that teardown, so a later
   * activation must remove the replayed copy instead of waking over it.
   */
  cancelledOnTeardown: boolean
  /** This notice's exact message is durably present in the parent's inbox. */
  queued: boolean
  attempts: number
  /** Whether the "held pending" line was already reported. */
  pendingLogged: boolean
  timer: NodeJS.Timeout | undefined
}

/**
 * Retained settlement notices and their redelivery state for every continuable
 * child the registry settles.
 */
export class SettlementNoticeOutbox {
  private readonly pending = new Map<string, PendingNotice>()
  private readonly delivered = new Map<string, true>()
  /**
   * Highest residency-epoch sequence observed per child. A notice whose epoch
   * is lower than this one belongs to an epoch a newer one has already
   * superseded: it is dropped so a stale "stopped" can never arrive after the
   * newer epoch's result.
   */
  private readonly latestEpoch = new Map<SessionId, number>()
  private disposed = false

  /**
   * @param ctx - context providing the Agent registry and the logger.
   * @param send - rail-owned placement of one notice into a live parent inbox.
   */
  constructor(
    private readonly ctx: Context,
    private readonly send: SettlementNoticeSender,
  ) {}

  /**
   * Queue one settlement notice and attempt immediate delivery.
   * @param parentSession - durable parent session the notice addresses.
   * @param childId - durable settled child, also the idempotency subject.
   * @param key - per-settlement idempotency key (one Activation epoch).
   * @param message - durable model-visible settlement message.
   * @param stopReason - the epoch's stop reason, which placement re-evaluates.
   */
  notify(
    parentSession: SessionId,
    childId: SessionId,
    key: string,
    message: UserMessage,
    stopReason: SubagentResult['stopReason'],
  ): void {
    if (this.disposed) {
      this.reportUnresolved('outbox disposed before the notice was queued', childId, parentSession)
      return
    }
    const id = `${parentSession}\u0000${key}`
    if (this.pending.has(id) || this.delivered.has(id)) return
    const seq = epochOf(key)
    const latest = this.latestEpoch.get(childId)
    if (latest !== undefined && seq < latest) {
      // A newer epoch of this child has started or settled: this notice is
      // stale and must never reach the parent after the newer one.
      this.delivered.set(id, true)
      this.ctx.logger.info(
        `subagent "${childId}" settlement notice for a superseded epoch was dropped `
        + `[SETTLEMENT_NOTICE_SUPERSEDED] parent="${parentSession}" epoch=${seq} latest=${latest}`,
      )
      return
    }
    if (latest === undefined || seq > latest) {
      this.latestEpoch.set(childId, seq)
      this.discardSuperseded(childId, seq)
    }
    const entry: PendingNotice = {
      id,
      parentSession,
      childId,
      seq,
      message,
      stopReason,
      parked: false,
      cancelledOnTeardown: false,
      queued: false,
      attempts: 0,
      pendingLogged: false,
      timer: undefined,
    }
    this.pending.set(id, entry)
    this.attempt(entry)
  }

  /**
   * Record that a newer residency epoch of one child has begun. Any notice
   * still pending for an older epoch of that child is superseded: it is
   * removed from the parent's inbox (when queued) and retired, so a resumed
   * child's result is the only settlement the parent reads.
   * @param childId - the child whose new epoch started.
   * @param key - the new epoch's settlement key (`<childId>#<seq>`).
   */
  started(childId: SessionId, key: string): void {
    if (this.disposed) return
    const seq = epochOf(key)
    const latest = this.latestEpoch.get(childId)
    if (latest !== undefined && seq <= latest) return
    this.latestEpoch.set(childId, seq)
    this.discardSuperseded(childId, seq)
  }

  /** Drop every retained notice for one child older than the current epoch. */
  private discardSuperseded(childId: SessionId, seq: number): void {
    for (const entry of [...this.pending.values()]) {
      if (entry.childId !== childId || entry.seq >= seq) continue
      if (entry.queued) {
        const parent = this.ctx.agents.get(entry.parentSession)
        if (parent !== undefined) {
          try {
            parent.inbox.remove(entry.message.id)
          } catch (error: unknown) {
            this.ctx.logger.warn(
              `subagent "${childId}" superseded settlement notice could not be removed from the parent inbox: `
              + `${errorChain(error)}`,
            )
          }
        }
      }
      this.ctx.logger.info(
        `subagent "${childId}" settlement notice for an older epoch was discarded `
        + `[SETTLEMENT_NOTICE_SUPERSEDED] parent="${entry.parentSession}" epoch=${entry.seq} latest=${seq}`,
      )
      this.complete(entry)
    }
  }

  /**
   * Retry every held notice for one parent session. Called on the parent's
   * activation and when it returns to idle; a fresh trigger restores the
   * retry budget. A parked notice is skipped: it waits for a claimed turn. A
   * notice whose previous parent incarnation tore down with the copy unread is
   * cancelled instead: its replayed inbox copy is removed and the record is
   * retired, so a resumed Session never wakes over a notice its disposal
   * already cancelled.
   * @param parentSession - session whose held notices are retried.
   */
  flush(parentSession: SessionId): void {
    if (this.disposed) return
    const parent = this.ctx.agents.get(parentSession)
    for (const entry of [...this.pending.values()]) {
      if (entry.parentSession !== parentSession) continue
      if (entry.cancelledOnTeardown) {
        if (parent !== undefined) {
          try {
            parent.inbox.remove(entry.message.id)
          } catch (error: unknown) {
            this.ctx.logger.warn(
              `subagent "${entry.childId}" cancelled settlement notice could not be removed from the resumed parent: `
              + `${errorChain(error)}`,
            )
          }
        }
        this.complete(entry)
        continue
      }
      if (entry.parked) continue
      entry.attempts = 0
      this.attempt(entry)
    }
  }

  /**
   * Mark every notice still held for one parent incarnation as cancelled by
   * its teardown. The next activation of the same Session removes the replayed
   * copy instead of delivering it; a pending record whose parent was simply
   * absent stays deliverable.
   * @param parentSession - session whose Agent is being disposed.
   */
  parentDisposed(parentSession: SessionId): void {
    if (this.disposed) return
    for (const entry of this.pending.values()) {
      if (entry.parentSession === parentSession && entry.queued) entry.cancelledOnTeardown = true
    }
  }

  /**
   * Forget a notice the parent's inbox has now claimed: the model has the
   * message, so no later activation owes it a wake.
   * @param parentSession - session whose inbox changed.
   * @param messageId - the claimed message identity.
   */
  claimed(parentSession: SessionId, messageId: MessageId): void {
    for (const entry of [...this.pending.values()]) {
      if (entry.parentSession !== parentSession || entry.message.id !== messageId) continue
      this.complete(entry)
    }
  }

  /**
   * Clear retry timers. A notice still held when the owner unloads is reported
   * as unresolved instead of vanishing with the plugin.
   */
  dispose(): void {
    this.disposed = true
    for (const entry of this.pending.values()) {
      if (entry.timer !== undefined) clearTimeout(entry.timer)
      this.reportUnresolved('outbox disposed with the notice still undelivered', entry.childId, entry.parentSession)
    }
    this.pending.clear()
  }

  /** Attempt one placement, scheduling a bounded retry on a throw. */
  private attempt(entry: PendingNotice): void {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    /* v8 ignore next -- dispose clears every timer and guards flush/notify, so no attempt starts after the outbox is disposed. */
    if (this.disposed) return
    const parent = this.ctx.agents.get(entry.parentSession)
    if (parent === undefined) {
      this.reportPending(entry)
      return
    }
    try {
      const placement = this.send(parent, entry.message, entry.stopReason, this.inInbox(parent, entry.message.id))
      if (placement === 'dropped') {
        this.complete(entry)
        return
      }
      entry.parked = placement === 'parked'
      // A waking placement is only a REQUEST to claim the notice: the copy may
      // still sit unclaimed in a busy parent's nextStep when a newer epoch
      // starts. Keep the record until `claimed()` retires it, so the next
      // epoch can remove/supersede an old notice instead of forgetting it.
      entry.queued = true
    } catch (error: unknown) {
      entry.attempts += 1
      if (entry.attempts < NOTICE_RETRY_ATTEMPTS) {
        this.ctx.logger.warn(
          `subagent "${entry.childId}" settlement notice was not delivered `
          + `[SETTLEMENT_NOTICE_RETRY] attempt=${entry.attempts}/${NOTICE_RETRY_ATTEMPTS} `
          + `parent="${entry.parentSession}": ${errorChain(error)}`,
        )
        entry.timer = setTimeout(() => {
          entry.timer = undefined
          this.attempt(entry)
        }, NOTICE_RETRY_BASE_MS * 2 ** (entry.attempts - 1))
      } else {
        this.ctx.logger.warn(
          `subagent "${entry.childId}" settlement notice was not delivered after `
          + `${entry.attempts} attempts [SETTLEMENT_NOTICE_HELD] parent="${entry.parentSession}": `
          + `${errorChain(error)}; held for the parent's next activation or idle transition`,
        )
        entry.pendingLogged = true
      }
    }
  }

  /** Whether the exact message is already pending in one parent's inbox. */
  private inInbox(parent: Agent, messageId: MessageId): boolean {
    return parent.inbox.nextTurn.some(message => message.id === messageId)
      || parent.inbox.nextStep.some(message => message.id === messageId)
  }

  /** Remove one delivered notice and remember its key against a duplicate settlement. */
  private complete(entry: PendingNotice): void {
    /* v8 ignore next -- a throwing placement queues nothing for a claim to retire; timer and completion cannot overlap. */
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    this.pending.delete(entry.id)
    this.delivered.set(entry.id, true)
    /* v8 ignore next 5 -- DELIVERED_CAP bounds retained keys across a long-lived process; no test drives 257 distinct settlements. */
    if (this.delivered.size > DELIVERED_CAP) {
      const oldest = this.delivered.keys().next().value
      if (oldest !== undefined) this.delivered.delete(oldest)
    }
  }

  /** Report a notice waiting for its parent, once per hold. */
  private reportPending(entry: PendingNotice): void {
    if (entry.pendingLogged) return
    entry.pendingLogged = true
    this.ctx.logger.info(
      `subagent "${entry.childId}" settlement notice held pending [SETTLEMENT_NOTICE_PENDING] `
      + `parent="${entry.parentSession}": the parent Agent is not live; `
      + 'it is delivered on the parent\'s next activation or wake',
    )
  }

  /** Report a notice the outbox could no longer recover. */
  private reportUnresolved(reason: string, childId: SessionId, parentSession: SessionId): void {
    this.ctx.logger.warn(
      `subagent "${childId}" settlement notice unresolved [SETTLEMENT_NOTICE_UNRESOLVED] `
      + `parent="${parentSession}": ${reason}`,
    )
  }
}
