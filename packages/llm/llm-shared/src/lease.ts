/**
 * Owner-side in-memory sharing leases.
 *
 * A lease is bound to one stick, machine id, grant id, and stick run id. It is
 * never written to disk. Timeouts use a monotonic clock so a wall-clock change
 * cannot extend or shorten a lease. A lost link keeps the lease resumable for
 * 60 s with a rotating random resume key. The idle timeout is 30 min without a
 * request while no task is running; because the server must not depend only on
 * the stick's word, a hard limit of 2 h without any request ends the lease even
 * while the stick reports a running task.
 *
 * @module @deepseek-ai/dsh-llm-shared/lease
 */

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { SecureLink } from '@deepseek-ai/dsh-api-relay/link'
import type { LeaseEndReason } from './protocol.ts'
import type { ResolvedLeaseModel } from './sharing.ts'

/** Default idle timeout without a request while no task is running: 30 min. */
export const LEASE_IDLE_TIMEOUT_MS = 30 * 60 * 1000

/** Hard limit without any request, even while a task is running: 2 h. */
export const LEASE_HARD_IDLE_LIMIT_MS = 2 * 60 * 60 * 1000

/** Time a lost link may be resumed: 60 s. */
export const LEASE_LINK_LOSS_GRACE_MS = 60 * 1000

/** Default timer tick for idle and link-loss checks. */
export const LEASE_TICK_MS = 5 * 1000

/** One active sharing lease. */
export interface Lease {
  readonly leaseId: string
  readonly stickId: string
  readonly machineId: string | null
  readonly grantId: string
  readonly runId: string
  resumeKey: string
  models: readonly ResolvedLeaseModel[]
  readonly createdAt: number
  lastRequestAt: number
  taskRunning: boolean
  link: SecureLink
  linkLostAt: number | undefined
  ended: boolean
  endedReason: LeaseEndReason | undefined
  activeRequests: number
}

/** Input for creating a lease. */
export interface CreateLeaseInput {
  readonly stickId: string
  readonly machineId: string | null
  readonly grantId: string
  readonly runId: string
  readonly link: SecureLink
  readonly models: readonly ResolvedLeaseModel[]
}

/** Input for resuming a lease. */
export interface ResumeLeaseInput {
  readonly stickId: string
  readonly machineId: string | null
  readonly grantId: string
  readonly runId: string
  readonly resumeKey: string
  readonly link: SecureLink
}

/** Result of a resume attempt. */
export type ResumeLeaseResult =
  | { readonly ok: true; readonly lease: Lease }
  | { readonly ok: false; readonly code: 'resume-failed' }

/** Options for {@link LeaseManager}. */
export interface LeaseManagerOptions {
  /** Monotonic clock in milliseconds; default `performance.now`. */
  readonly monoNow?: () => number
  /** Idle timeout without a request while no task is running. */
  readonly idleTimeoutMs?: number
  /** Hard limit without any request, even while a task is running. */
  readonly hardIdleLimitMs?: number
  /** Time a lost link may be resumed. */
  readonly linkLossGraceMs?: number
  /** Timer tick; 0 disables the timer (tests call {@link LeaseManager.tick}). */
  readonly tickMs?: number
  /** Resume key factory; default 32 random bytes as base64url. */
  readonly resumeKeyFactory?: () => string
  /** Called once when a lease ends. */
  readonly onEnded?: (lease: Lease, reason: LeaseEndReason) => void
  /** Called when the lease set or a lease's link state changes. */
  readonly onChanged?: () => void
}

function defaultResumeKey(): string {
  return randomBytes(32).toString('base64url')
}

function keysEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  if (a.byteLength !== b.byteLength) return false
  return timingSafeEqual(a, b)
}

/**
 * In-memory lease manager. One lease per stick.
 */
export class LeaseManager {
  private readonly monoNow: () => number
  private readonly idleTimeoutMs: number
  private readonly hardIdleLimitMs: number
  private readonly linkLossGraceMs: number
  private readonly resumeKeyFactory: () => string
  private readonly onEnded: ((lease: Lease, reason: LeaseEndReason) => void) | undefined
  private readonly onChanged: (() => void) | undefined
  private readonly leases = new Map<string, Lease>()
  private timer: NodeJS.Timeout | undefined
  private disposed = false

  /**
   * @param options - clocks, timeouts, key factory, and callbacks.
   */
  constructor(options: LeaseManagerOptions = {}) {
    this.monoNow = options.monoNow ?? (() => performance.now())
    this.idleTimeoutMs = options.idleTimeoutMs ?? LEASE_IDLE_TIMEOUT_MS
    this.hardIdleLimitMs = options.hardIdleLimitMs ?? LEASE_HARD_IDLE_LIMIT_MS
    this.linkLossGraceMs = options.linkLossGraceMs ?? LEASE_LINK_LOSS_GRACE_MS
    this.resumeKeyFactory = options.resumeKeyFactory ?? defaultResumeKey
    this.onEnded = options.onEnded
    this.onChanged = options.onChanged
    const tickMs = options.tickMs ?? LEASE_TICK_MS
    if (tickMs > 0) {
      this.timer = setInterval(() => { this.tick() }, tickMs)
      this.timer.unref()
    }
  }

  /** Stop the timer. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  /**
   * Create a lease, replacing any lease for the same stick.
   * @param input - stick, machine, grant, run, link, and resolved models.
   * @returns the new lease.
   */
  create(input: CreateLeaseInput): Lease {
    this.end(input.stickId, 'replaced')
    const now = this.monoNow()
    const lease: Lease = {
      leaseId: randomUUID(),
      stickId: input.stickId,
      machineId: input.machineId,
      grantId: input.grantId,
      runId: input.runId,
      resumeKey: this.resumeKeyFactory(),
      models: input.models,
      createdAt: now,
      lastRequestAt: now,
      taskRunning: false,
      link: input.link,
      linkLostAt: undefined,
      ended: false,
      endedReason: undefined,
      activeRequests: 0,
    }
    this.leases.set(lease.stickId, lease)
    this.watchLink(lease, input.link)
    this.onChanged?.()
    return lease
  }

  /**
   * Resume a lease after a lost or replaced link.
   * @param input - stick, machine, grant, run, resume key, and new link.
   * @returns the lease with a rotated resume key, or a failure.
   */
  resume(input: ResumeLeaseInput): ResumeLeaseResult {
    const lease = this.leases.get(input.stickId)
    if (lease === undefined || lease.ended) return { ok: false, code: 'resume-failed' }
    if (lease.machineId !== input.machineId || lease.grantId !== input.grantId || lease.runId !== input.runId) {
      return { ok: false, code: 'resume-failed' }
    }
    if (!keysEqual(lease.resumeKey, input.resumeKey)) return { ok: false, code: 'resume-failed' }
    const now = this.monoNow()
    if (lease.linkLostAt !== undefined && now - lease.linkLostAt > this.linkLossGraceMs) {
      return { ok: false, code: 'resume-failed' }
    }
    lease.resumeKey = this.resumeKeyFactory()
    lease.link = input.link
    lease.linkLostAt = undefined
    this.watchLink(lease, input.link)
    this.onChanged?.()
    return { ok: true, lease }
  }

  /**
   * Current lease for one stick.
   * @param stickId - stick device id.
   * @returns the lease, or undefined.
   */
  get(stickId: string): Lease | undefined {
    const lease = this.leases.get(stickId)
    return lease !== undefined && !lease.ended ? lease : undefined
  }

  /**
   * Lease that may serve this grant on this link. A new link must sign in or
   * resume first, so a restarted stick never inherits the lease of an old run.
   * @param grant - verified access grant.
   * @param link - link the request arrived on.
   * @returns the matching lease, or undefined.
   */
  findForGrant(
    grant: { readonly stickId: string; readonly machineId: string | null; readonly grantId: string },
    link: SecureLink,
  ): Lease | undefined {
    const lease = this.leases.get(grant.stickId)
    if (lease === undefined || lease.ended) return undefined
    if (lease.machineId !== grant.machineId || lease.grantId !== grant.grantId) return undefined
    if (lease.linkLostAt !== undefined || lease.link !== link) return undefined
    return lease
  }

  /**
   * Record a request on the lease.
   * @param stickId - stick device id.
   */
  touchRequest(stickId: string): void {
    const lease = this.leases.get(stickId)
    if (lease !== undefined && !lease.ended) lease.lastRequestAt = this.monoNow()
  }

  /**
   * Record whether the stick reports a running task.
   * @param stickId - stick device id.
   * @param running - true while an agent turn or model request is running.
   */
  setTaskRunning(stickId: string, running: boolean): void {
    const lease = this.leases.get(stickId)
    if (lease !== undefined && !lease.ended) lease.taskRunning = running
  }

  /**
   * Record a model request the server itself is serving for a lease.
   * @param leaseId - lease id.
   */
  beginRequest(leaseId: string): void {
    for (const lease of this.leases.values()) {
      if (lease.leaseId === leaseId && !lease.ended) {
        lease.activeRequests += 1
        return
      }
    }
  }

  /**
   * Record the end of a model request the server was serving for a lease.
   * @param leaseId - lease id.
   */
  endRequest(leaseId: string): void {
    for (const lease of this.leases.values()) {
      if (lease.leaseId === leaseId && !lease.ended) {
        lease.activeRequests = Math.max(0, lease.activeRequests - 1)
        // A long answer counts as use until it ends.
        lease.lastRequestAt = this.monoNow()
        return
      }
    }
  }

  /**
   * End one stick's lease.
   * @param stickId - stick device id.
   * @param reason - why it ended.
   * @returns the ended lease, or undefined.
   */
  end(stickId: string, reason: LeaseEndReason): Lease | undefined {
    const lease = this.leases.get(stickId)
    if (lease === undefined || lease.ended) return undefined
    lease.ended = true
    lease.endedReason = reason
    this.leases.delete(stickId)
    this.onEnded?.(lease, reason)
    this.onChanged?.()
    return lease
  }

  /**
   * End every lease.
   * @param reason - why they ended.
   */
  endAll(reason: LeaseEndReason): void {
    for (const stickId of [...this.leases.keys()]) this.end(stickId, reason)
  }

  /**
   * End leases bound to one grant.
   * @param grantId - grant id.
   * @param reason - why they ended.
   */
  endForGrant(grantId: string, reason: LeaseEndReason): void {
    for (const lease of [...this.leases.values()]) {
      if (lease.grantId === grantId) this.end(lease.stickId, reason)
    }
  }

  /**
   * End leases for one stick.
   * @param stickId - stick device id.
   * @param reason - why they ended.
   */
  endForStick(stickId: string, reason: LeaseEndReason): void {
    this.end(stickId, reason)
  }

  /**
   * End every lease matching a predicate.
   * @param predicate - lease filter.
   * @param reason - why they ended.
   */
  endWhere(predicate: (lease: Lease) => boolean, reason: LeaseEndReason): void {
    for (const lease of [...this.leases.values()]) {
      if (predicate(lease)) this.end(lease.stickId, reason)
    }
  }

  /**
   * Replace the resolved model list on every active lease.
   * @param models - new resolved models.
   */
  updateAllModels(models: readonly ResolvedLeaseModel[]): void {
    let changed = false
    for (const lease of this.leases.values()) {
      if (lease.ended) continue
      lease.models = models
      changed = true
    }
    if (changed) this.onChanged?.()
  }

  /**
   * Every active lease, without resume keys.
   * @returns safe lease summaries.
   */
  list(): readonly {
    readonly leaseId: string
    readonly stickId: string
    readonly machineId: string | null
    readonly grantId: string
    readonly runId: string
    readonly models: readonly string[]
    readonly taskRunning: boolean
    readonly linkLost: boolean
  }[] {
    return [...this.leases.values()].map(lease => ({
      leaseId: lease.leaseId,
      stickId: lease.stickId,
      machineId: lease.machineId,
      grantId: lease.grantId,
      runId: lease.runId,
      models: lease.models.map(model => model.model),
      taskRunning: lease.taskRunning || lease.activeRequests > 0,
      linkLost: lease.linkLostAt !== undefined,
    }))
  }

  /** Check link-loss grace and idle limits. */
  tick(): void {
    if (this.disposed) return
    const now = this.monoNow()
    for (const lease of [...this.leases.values()]) {
      if (lease.ended) continue
      if (lease.linkLostAt !== undefined && now - lease.linkLostAt > this.linkLossGraceMs) {
        this.end(lease.stickId, 'link-lost')
        continue
      }
      const idle = now - lease.lastRequestAt
      if (idle > this.hardIdleLimitMs) {
        this.end(lease.stickId, 'idle')
        continue
      }
      const taskRunning = lease.taskRunning || lease.activeRequests > 0
      if (!taskRunning && idle > this.idleTimeoutMs) {
        this.end(lease.stickId, 'idle')
      }
    }
  }

  private watchLink(lease: Lease, link: SecureLink): void {
    void link.closed.then(() => {
      if (lease.ended || lease.link !== link) return
      lease.linkLostAt = this.monoNow()
      this.onChanged?.()
    })
  }
}
