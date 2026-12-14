/**
 * W66 approval-decider adapter.
 *
 * The harness decider seam (`ctx.approvals.registerDecider`) starts the local
 * Web/TUI chain first and races it against this decider; the first answer wins.
 * Jarvis forwards only asks for its own sessions to the hub. A local answer
 * closes the hub ask through {@link WorkerCore.closeFromLocal}; a hub answer
 * becomes the decider answer. No answer abstains and leaves the local chain in
 * charge, so a broken hub can never auto-allow.
 */
import type { WorkerCore } from './core.ts'
import type { AskAnswerValue, AskKind } from './protocol/types.ts'
import type { SessionExecutor } from './session-executor.ts'

/** Structural subset of the harness decider session. */
interface DeciderSession {
  readonly id: string
  readonly cwd?: string
  readonly preset?: string | null
  readonly tags: readonly string[]
}

/** Structural subset of a harness question. */
interface DeciderQuestion {
  readonly id: string
  readonly question: string
  readonly detail?: string
  readonly options?: readonly { readonly label: string }[]
}

/** Structural decider ask. */
type DeciderAsk =
  | {
    readonly kind: 'approval'
    readonly askId: string
    readonly session: DeciderSession
    readonly toolName: string
    readonly reason?: string
  }
  | {
    readonly kind: 'question'
    readonly askId: string
    readonly session: DeciderSession
    readonly questions: readonly DeciderQuestion[]
  }

/** Closed report the seam emits. */
interface DeciderClosed {
  readonly askId: string
  readonly kind: 'approval' | 'question'
  readonly by: 'decider' | 'local' | 'timeout' | 'none'
  readonly outcome: string
}

/** Decider answer vocabulary. */
type DeciderAnswer =
  | { readonly kind: 'approval'; readonly outcome: 'allow-once' | 'deny' }
  | { readonly kind: 'question'; readonly answers: readonly { readonly id: string; readonly selected: readonly string[]; readonly custom?: string }[] }

/** One decider registration the seam accepts. */
export interface ApprovalDecider {
  readonly id: string
  readonly priority?: number
  match(session: DeciderSession): boolean
  onAsk(ask: DeciderAsk): Promise<DeciderAnswer | undefined>
  onClosed?(closed: DeciderClosed): void
  readonly timeoutMs: number
  readonly timeoutOutcome: 'defer'
}

export interface JarvisDeciderOptions {
  readonly executor: SessionExecutor
  readonly core: WorkerCore
  readonly workdir: string
  readonly timeoutMs: number
}

/** Build the scoped decider the plugin registers. */
export function makeJarvisDecider(options: JarvisDeciderOptions): ApprovalDecider {
  const { executor, core, workdir } = options
  /** decider ask id → plugin ask id, so a local winner can close the hub ask. */
  const opened = new Map<string, string>()
  return {
    id: 'enpoi-jarvis',
    priority: 10,
    timeoutMs: options.timeoutMs,
    timeoutOutcome: 'defer',
    match(session) {
      return executor.tracks(session.id)
        || session.preset === 'jarvis'
        || session.tags.includes('jarvis')
        || session.cwd === workdir
    },
    async onAsk(ask) {
      const job = executor.jobForSession(ask.session.id)
      if (job === undefined) return undefined
      if (ask.kind === 'approval') {
        const pending = core.hooks.ask(
          job.jobId,
          'approval',
          ask.reason ?? `Allow ${ask.toolName}?`,
          [{ label: 'Allow once' }, { label: 'Deny' }],
          ask.toolName,
        )
        opened.set(ask.askId, pending.askId)
        const answer = await pending.answer
        opened.delete(ask.askId)
        if (answer === undefined) return undefined
        return { kind: 'approval', outcome: answer === 'allow-once' ? 'allow-once' : 'deny' }
      }
      const text = ask.questions
        .map(question => question.detail === undefined ? question.question : `${question.question}\n${question.detail}`)
        .join('\n\n')
      const choices = ask.questions.flatMap(question =>
        (question.options ?? []).map(option => ({ label: option.label })))
      const pending = core.hooks.ask(job.jobId, 'question', text, choices.length === 0 ? undefined : choices)
      opened.set(ask.askId, pending.askId)
      const answer = await pending.answer
      opened.delete(ask.askId)
      if (answer === undefined || typeof answer === 'string') return undefined
      const selections = answer.selections ?? []
      const firstId = ask.questions[0]?.id ?? 'reply'
      const answers = selections.length > 0
        ? selections.map((item, index) => {
            const id = ask.questions.some(question => question.id === item.id) ? item.id : (ask.questions[index]?.id ?? item.id)
            return { id, selected: [...item.selected], ...item.custom === undefined ? {} : { custom: item.custom } }
          })
        : answer.reply === undefined ? [] : [{ id: firstId, selected: [], custom: answer.reply }]
      if (answers.length === 0) return undefined
      return { kind: 'question', answers }
    },
    onClosed(closed) {
      if (closed.by === 'decider') return
      const askId = opened.get(closed.askId)
      if (askId === undefined) return
      opened.delete(closed.askId)
      const outcome: 'allow-once' | 'deny' | 'answered' = closed.kind === 'approval'
        ? closed.outcome === 'allow-once' ? 'allow-once' : 'deny'
        : 'answered'
      core.closeFromLocal(askId, outcome)
    },
  }
}

/** Ask kinds this adapter forwards (kept as a re-export for tests). */
export type JarvisAskKind = AskKind

/** Answer values the adapter can hand back (kept as a re-export for tests). */
export type JarvisAskAnswer = AskAnswerValue
