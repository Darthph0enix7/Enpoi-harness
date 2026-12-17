/**
 * One frame-wide pending-ask list for asks raised outside the Session pane.
 *
 * A remote-device `peer.exec` ask, a forwarded peer ask, or a forwarded
 * user-question can arrive while the browser has no Session open — or while a
 * *different* Session is open. The Session-scoped approval/question cards have
 * no home then, so this store backs a compact app-shell card instead: it holds
 * every ask awaiting an answer and settles the shared waterfall from whichever
 * card is answered first (the Host cancels the rest).
 *
 * Approvals settle with allow/reject; questions carry a compact form (options,
 * free text, submit) and settle with the structured answer batch.
 *
 * @module @deepseek-ai/dsh-client-ui-approval/global-ask
 */

/** One option a question asker offered. */
export interface GlobalAskQuestionOption {
  readonly label: string
  readonly description?: string
}

/** One question in a frame-wide question ask. */
export interface GlobalAskQuestion {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly detail?: string
  readonly multiSelect?: boolean
  readonly options?: readonly GlobalAskQuestionOption[]
}

/** The structured answer batch a question card submits. */
export interface GlobalQuestionAnswer {
  readonly answers: readonly {
    readonly id: string
    readonly selected: string[]
    readonly custom?: string
  }[]
}

/** One approval awaiting a human answer outside any Session pane. */
export interface GlobalApprovalAsk {
  readonly kind: 'approval'
  readonly id: string
  /** Tool that raised the ask (`peer.exec.run`, `peer.exec.fsWrite`, …). */
  readonly toolName: string
  /** Human summary: names the device and the command or path. */
  readonly title: string
  /** Optional longer reason from the request. */
  readonly description?: string
}

/** One question batch awaiting a human answer outside any Session pane. */
export interface GlobalQuestionAsk {
  readonly kind: 'question'
  readonly id: string
  /** The first question, used as the card's summary line. */
  readonly title: string
  /** Optional origin label (`from <device>`), when the caller knows one. */
  readonly source?: string
  /** Session that raised the ask, when it belongs to a Session this window is not showing. */
  readonly sourceSessionId?: string
  /** Human-facing title of the asking Session, shown as the notification's source line. */
  readonly sourceTitle?: string
  readonly questions: readonly GlobalAskQuestion[]
}

/** Any ask the frame-wide card can render. */
export type GlobalAsk = GlobalApprovalAsk | GlobalQuestionAsk

/** Minimal snapshot source (the slots renderer accepts any getSnapshot/subscribe pair). */
interface SnapshotSource<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

/** Store face a component subscribes to and answers through. */
export interface GlobalAskStore extends SnapshotSource<readonly GlobalAsk[]> {
  /**
   * Register one approval ask and resolve it when a card answers.
   * @param ask - the display facts.
   * @param answer - settles the shared waterfall with the decision; called once.
   * @returns unregister, used on abort/settle.
   */
  add(ask: GlobalApprovalAsk, answer: (allowed: boolean) => void): () => void
  /**
   * Answer one approval by id. A stale id (already withdrawn elsewhere) is a no-op.
   * @param id - ask to settle.
   * @param allowed - allow-once when true, reject when false.
   */
  decide(id: string, allowed: boolean): void
  /**
   * Register one question ask and resolve it when a card submits.
   * @param ask - the question batch.
   * @param answer - settles the shared waterfall with the answers; called once.
   * @returns unregister, used on abort/settle.
   */
  addQuestion(ask: GlobalQuestionAsk, answer: (answer: GlobalQuestionAnswer | undefined) => void): () => void
  /**
   * Answer one question by id. A stale id (already withdrawn elsewhere) is a no-op.
   * @param id - ask to settle.
   * @param answer - the structured batch.
   */
  answerQuestion(id: string, answer: GlobalQuestionAnswer): void
  /**
   * Hide one ask locally without answering or cancelling it. The underlying
   * request keeps waiting and stays answerable in its Session or from another
   * device; later settlement calls the registration cleanup as usual.
   * @param id - ask to hide.
   */
  dismiss(id: string): void
}

/** The provider face `ui-user-questions` uses to place a forwarded question. */
export interface GlobalQuestionPanels {
  /**
   * Add one question ask.
   * @param ask - the question to place.
   * @param answer - called with the structured answer, or undefined when withdrawn.
   * @returns withdraws the ask when invoked.
   */
  addQuestion(ask: GlobalQuestionAsk, answer: (answer: GlobalQuestionAnswer | undefined) => void): () => void
  /**
   * Submit one answer; ignored when the ask was withdrawn.
   * @param id - ask to settle.
   * @param answer - the structured batch.
   */
  answerQuestion(id: string, answer: GlobalQuestionAnswer): void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Optional frame-wide question card provider. */
    globalQuestionAsks: GlobalQuestionPanels
  }
}

/** Create one store for the lifetime of this client plugin. */
export function createGlobalAskStore(): GlobalAskStore {
  const listeners = new Set<() => void>()
  const approvalAnswers = new Map<string, (allowed: boolean) => void>()
  const questionAnswers = new Map<string, (answer: GlobalQuestionAnswer | undefined) => void>()
  const entries = new Map<string, GlobalAsk>()
  let snapshot: readonly GlobalAsk[] = []
  const emit = (): void => { for (const listener of [...listeners]) listener() }
  const rebuild = (): void => {
    snapshot = [...entries.keys()].flatMap((id) => {
      const entry = entries.get(id)
      return entry === undefined ? [] : [entry]
    })
  }
  const remove = (id: string): void => {
    approvalAnswers.delete(id)
    questionAnswers.delete(id)
    if (entries.delete(id)) {
      rebuild()
      emit()
    }
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    add(ask, answer) {
      entries.set(ask.id, ask)
      approvalAnswers.set(ask.id, answer)
      rebuild()
      emit()
      return () => { remove(ask.id) }
    },
    decide(id, allowed) {
      const answer = approvalAnswers.get(id)
      if (answer === undefined) return
      remove(id)
      answer(allowed)
    },
    addQuestion(ask, answer) {
      entries.set(ask.id, ask)
      questionAnswers.set(ask.id, answer)
      rebuild()
      emit()
      return () => { remove(ask.id) }
    },
    answerQuestion(id, answer) {
      const settle = questionAnswers.get(id)
      if (settle === undefined) return
      remove(id)
      settle(answer)
    },
    dismiss(id) {
      approvalAnswers.delete(id)
      questionAnswers.delete(id)
      if (entries.delete(id)) {
        rebuild()
        emit()
      }
    },
  }
}
