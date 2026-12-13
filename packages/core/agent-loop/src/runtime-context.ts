/**
 * Durable admission state for the dynamic runtime-context snapshot.
 * @module @deepseek-ai/dsh-agent-loop/runtime-context
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed, ContextSnapshotSection } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionSeq, UserMessage } from '@deepseek-ai/dsh-session'
import { isReplacementSurfaceEvent } from '@deepseek-ai/dsh-session'
import { deepEqualJson } from '@deepseek-ai/dsh-util-values'
import type { Context } from '@deepseek-ai/cordis'
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'runtime-context': { kind: 'runtime-context' } & ContextFormed
  }
}

const SOURCE = 'runtime-context'
const CLEARED = '<system-reminder>\nCurrent runtime context: none. Earlier runtime-context snapshots no longer apply.\n</system-reminder>'

function isOwned(message: UserMessage): boolean {
  // `snapshot` is the current form; a legacy snapshot may omit it. Other
  // runtime-context forms (notice/catalog/instructions) are plugin-owned.
  return message.source.kind === SOURCE
    && (message.source.form === undefined || message.source.form === 'snapshot')
}

/** Older runtime-context messages may omit the structured snapshot contributions. */
function sectionsOf(message: UserMessage): readonly ContextSnapshotSection[] | undefined {
  return message.source.kind === SOURCE && message.source.form === 'snapshot' ? message.source.sections : undefined
}

/** Committed events from the newest backward; the restore scans stop at the first match. */
function eventsNewestFirst(session: Session): readonly SessionEvent[] {
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
  return session.snapshotEvents().toReversed()
}

/** Tracks the last retained runtime-context snapshot without owning its commit. */
export class RuntimeContextProjection {
  /** `undefined` means no snapshot ever existed; `null` means none is retained. */
  private retained: { seq: SessionSeq; sections: readonly ContextSnapshotSection[] | undefined } | null | undefined
  /** Sections of a fork-inherited parent snapshot, kept as the comparison baseline. */
  private inheritedSections: readonly ContextSnapshotSection[] | undefined
  /** Replacement intent for a proposal that supersedes the retained snapshot. */
  private readonly proposals = new WeakMap<UserMessage, SessionSeq>()

  /**
   * Restore projection state once, then follow authoritative session events.
   * @param ctx - agent-scoped event context.
   * @param session - session receiving projected messages.
   */
  constructor(ctx: Context, session: Session) {
    const surface = new Set(session.surface.nodes)
    const ownedFrom = Number(session.inheritedEventCount)
    for (const event of eventsNewestFirst(session)) {
      if (event.type !== 'user/message' || !isOwned(event.data)) continue
      if (!surface.has(event.seq)) {
        // A snapshot was shadowed by compaction: remember that one existed so
        // the next update still says it supersedes summary-retained context.
        if (Number(event.seq) >= ownedFrom && this.retained === undefined) this.retained = null
        continue
      }
      if (Number(event.seq) < ownedFrom) {
        // Never adopt or rewrite a fork-inherited parent snapshot: the child's
        // wire prefix must stay byte-identical to the parent's. Keep its
        // sections only as the no-op comparison baseline.
        this.inheritedSections = sectionsOf(event.data)
        break
      }
      this.retained = { seq: event.seq, sections: sectionsOf(event.data) }
      break
    }

    ctx.on('session/event', (subject, event) => {
      if (subject !== session) return
      if (event.type === 'user/message' && isOwned(event.data)) {
        this.retained = { seq: event.seq, sections: sectionsOf(event.data) }
      } else if (this.retained
        && isReplacementSurfaceEvent(event)
        && event.sourceEventSeqs?.includes(this.retained.seq) === true) {
        this.retained = null
      }
    })
  }

  /**
   * Create an uncommitted reminder only when the retained value differs.
   * The first snapshot omits supersession; later snapshots also override facts
   * retained in compaction summaries. Proposals do not advance committed state.
   * @param sections - named contributions that formed the current snapshot.
   * @returns a candidate user message, or `undefined` when no update is needed.
   */
  project(sections: readonly ContextSnapshotSection[]): UserMessage | undefined {
    const previous = this.retained?.sections ?? this.inheritedSections
    if (this.retained === undefined && this.inheritedSections === undefined && sections.length === 0) return
    if (previous !== undefined && deepEqualJson(previous, sections)) return
    const intro = this.retained === undefined
      ? 'The following information describes your current session:'
      : 'The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.'
    const body = sections.map(section => section.text).join('\n\n')
      .replace(/<\/system-reminder\s*>/gi, tag => `<\\${tag.slice(1)}`)
    const snapshot = sections.length === 0
      ? CLEARED
      : `<system-reminder>\n${intro}\n\n${body}\n</system-reminder>`
    const message = createUserMessage({
      content: [{ type: 'text', text: snapshot }],
      source: { kind: SOURCE, form: 'snapshot', sections },
    })
    // Replace only when every previously visible contribution still exists in
    // the new snapshot. A dropped section (for example a timeline maintenance
    // checkpoint) must stay in history, so that update appends instead.
    const previousNames = new Set((previous ?? []).map(section => section.name))
    const nextNames = new Set(sections.map(section => section.name))
    const keepsEverySection = [...previousNames].every(name => nextNames.has(name))
    if (this.retained !== null && this.retained !== undefined && keepsEverySection) {
      this.proposals.set(message, this.retained.seq)
    }
    return message
  }

  /**
   * Surface intent for a proposal: replace the retained snapshot in place so
   * stale runtime-context nodes never accumulate on the shared prefix.
   * @param message - a message returned by {@link project}.
   * @returns the replaced seq, or undefined for the first append.
   */
  replacementFor(message: UserMessage): SessionSeq | undefined {
    return this.proposals.get(message)
  }
}
