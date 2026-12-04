/**
 * Pure worker-capacity slot accounting.
 *
 * A live lease always holds a slot. A closed (revoked or expired) lease releases
 * only after authoritative quiescence; otherwise it stays held and the refusal
 * is labelled awaiting reconciliation. This module has no scheduler and no I/O.
 *
 * @module @deepseek-ai/dsh-api-peer/capacity
 */

/** One persisted worker lease plus the host's quiescence observation. */
export interface WorkerSlotInput {
  readonly revoked?: boolean
  readonly expiresAt: number
  /** Native latch/jobs/inbox/subagent evidence for this session. */
  readonly quiescent: boolean
  /**
   * Boot or hub reconciliation proved this lease no longer runs. A settled
   * lease never holds a slot, even when quiescence could not be observed.
   */
  readonly settled?: boolean
}

/** Capacity result for one lease. */
export interface WorkerSlotState {
  /** Whether this session consumes one of the active-root slots. */
  readonly held: boolean
  /** True when the lease is closed but quiescence is not proven. */
  readonly awaitingReconciliation: boolean
}

/** Decide whether one persisted lease occupies a capacity slot. */
export function workerSlotState(input: WorkerSlotInput, now: number): WorkerSlotState {
  if (input.settled === true) return { held: false, awaitingReconciliation: false }
  const live = input.revoked !== true && input.expiresAt > now
  if (live) return { held: true, awaitingReconciliation: false }
  if (input.quiescent) return { held: false, awaitingReconciliation: false }
  return { held: true, awaitingReconciliation: true }
}

/** One capacity observation captured while a closed lease was awaited. */
export interface CapacityObservation {
  readonly sessionId: string
  readonly revoked?: boolean
  readonly expiresAt: number
  readonly quiescent: boolean
  readonly settled?: boolean
}

/** One current persisted lease read immediately before admission. */
export interface CapacityCurrent {
  readonly sessionId: string
  readonly revoked?: boolean
  readonly expiresAt: number
  readonly settled?: boolean
}

/** Reconcile observations against the current store snapshot without guessing. */
export function reconcileCapacity(
  current: readonly CapacityCurrent[],
  observed: ReadonlyMap<string, CapacityObservation>,
  now: number,
): { readonly held: ReadonlySet<string>; readonly awaiting: number } {
  const held = new Set<string>()
  let awaiting = 0
  for (const binding of current) {
    // Settled leases (boot or hub reconciliation) never hold a slot and never
    // await: the record stays for replay, not for capacity.
    if (binding.settled === true) continue
    const observation = observed.get(binding.sessionId)
    // A root that appeared or changed while awaiting is conservatively held
    // without a fresh observation; it is never omitted as stale.
    if (observation === undefined
      || observation.revoked !== binding.revoked
      || observation.expiresAt !== binding.expiresAt
      || observation.settled !== binding.settled) {
      held.add(binding.sessionId)
      awaiting += 1
      continue
    }
    const state = workerSlotState(observation, now)
    if (!state.held) continue
    held.add(binding.sessionId)
    if (state.awaitingReconciliation) awaiting += 1
  }
  return { held, awaiting }
}

/** Decide admission from the reconciled held set plus in-flight reservations. */
export function decideWorkerAdmission(input: {
  readonly cap: number
  readonly reservations: number
  readonly held: number
  readonly awaiting: number
}): { readonly admit: true; readonly used: number }
  | { readonly admit: false; readonly used: number; readonly awaiting: number; readonly retryable: boolean } {
  const used = input.held + input.reservations
  if (used < input.cap) return { admit: true, used }
  return { admit: false, used, awaiting: input.awaiting, retryable: input.awaiting === 0 }
}
