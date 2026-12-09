/**
 * One frame-wide pending-ask list for approvals raised with no Session pane.
 *
 * A remote-device `peer.exec` ask or a forwarded peer ask can arrive while the
 * browser has no Session open. The Session-scoped approval card has no home
 * then, so this store backs a compact app-shell card instead: it holds the asks
 * awaiting an answer and settles the shared waterfall from whichever card is
 * clicked first.
 *
 * @module @deepseek-ai/dsh-client-ui-approval/global-ask
 */

/** One approval awaiting a human answer outside any Session pane. */
export interface GlobalAsk {
  readonly id: string
  /** Tool that raised the ask (`peer.exec.run`, `peer.exec.fsWrite`, …). */
  readonly toolName: string
  /** Human summary: names the device and the command or path. */
  readonly title: string
  /** Optional longer reason from the request. */
  readonly description?: string
}

/** Minimal snapshot source (the slots renderer accepts any getSnapshot/subscribe pair). */
interface SnapshotSource<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

/** Store face a component subscribes to and answers through. */
export interface GlobalAskStore extends SnapshotSource<readonly GlobalAsk[]> {
  /**
   * Register one ask and resolve it when a card answers.
   * @param ask - the display facts.
   * @param answer - settles the shared waterfall with the decision; called once.
   * @returns unregister, used on abort/settle.
   */
  add(ask: GlobalAsk, answer: (allowed: boolean) => void): () => void
  /**
   * Answer one ask by id. A stale id (already withdrawn elsewhere) is a no-op.
   * @param id - ask to settle.
   * @param allowed - allow-once when true, reject when false.
   */
  decide(id: string, allowed: boolean): void
}

/** Create one store for the lifetime of this client plugin. */
export function createGlobalAskStore(): GlobalAskStore {
  const listeners = new Set<() => void>()
  const answers = new Map<string, (allowed: boolean) => void>()
  let snapshot: readonly GlobalAsk[] = []
  const emit = (): void => { for (const listener of [...listeners]) listener() }
  const rebuild = (): void => {
    snapshot = [...answers.keys()].flatMap((id) => {
      const entry = entries.get(id)
      return entry === undefined ? [] : [entry]
    })
  }
  const entries = new Map<string, GlobalAsk>()
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    add(ask, answer) {
      entries.set(ask.id, ask)
      answers.set(ask.id, answer)
      rebuild()
      emit()
      return () => {
        if (answers.delete(ask.id)) {
          entries.delete(ask.id)
          rebuild()
          emit()
        }
      }
    },
    decide(id, allowed) {
      const answer = answers.get(id)
      if (answer === undefined) return
      answers.delete(id)
      entries.delete(id)
      rebuild()
      emit()
      answer(allowed)
    },
  }
}
