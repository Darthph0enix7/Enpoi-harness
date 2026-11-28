/** Per-session Conversation store shared by the shell body and header. */
import { defineStore, type EngineStoreHandle } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RestoredDraftAttachment } from './contract/input.ts'
import { bindDraftSync, clearDraftSync, type DraftSyncTarget } from './draft-sync.ts'
import type { ConversationStoreState } from './contract/views.ts'
import type { DraftInput, DraftSnapshot } from './contract/draft-editor.ts'
import { parseStoredDraft } from './draft.ts'

const CONVERSATION_STORE_KEY = 'dsh.conversation'

/** Declared write set for the Conversation shell. */
type ConversationActions = {
  setDraft: (
    draft: ConversationStoreState,
    text: DraftInput,
    attachments?: readonly RestoredDraftAttachment[],
    incomplete?: boolean,
  ) => void
  setView: (draft: ConversationStoreState, view: string) => void
  openView: (draft: ConversationStoreState, view: string, focus: string) => void
  completeViewRequest: (draft: ConversationStoreState) => void
}

/** Optional store wiring owned by the plugin assembly. */
export interface ConversationStoreOptions {
  /** Called when one Session's draft push drops references beyond the device-sync cap. */
  onDraftAttachmentOverflow?: ((sessionId: SessionId) => void) | undefined
}

/**
 * Declare per-session draft persistence and View selection.
 *
 * enpoi: each session-scoped instance also mirrors its draft to the server
 * (`enpoiUiState`), so the unsent prompt follows the operator across devices.
 * The store's own localStorage persistence stays the synchronous render source.
 * @param options - optional assembly callbacks.
 * @returns the store handle.
 */
export function createConversationStore(
  options: ConversationStoreOptions = {},
): EngineStoreHandle<ConversationStoreState, ConversationActions> {
  const handle = defineStore({
    init: (): ConversationStoreState => ({ draft: '', draftAttachments: [], view: null, viewRequest: null }),
    persist: CONVERSATION_STORE_KEY,
    actions: {
      setDraft: (d, text: DraftInput, attachments: readonly RestoredDraftAttachment[] = [], incomplete = false) => {
        d.draft = text
        d.draftAttachments = [...attachments]
        if (incomplete) d.draftAttachmentsIncomplete = true
        else delete d.draftAttachmentsIncomplete
      },
      setView: (d, view: string) => { d.view = view },
      openView: (d, view: string, focus: string) => {
        d.view = view
        d.viewRequest = { view, focus }
      },
      completeViewRequest: (d) => { d.viewRequest = null },
    },
  })
  return {
    ...handle,
    create(scopeKey?: string) {
      const instance = handle.create(scopeKey)
      if (scopeKey === undefined) return instance
      const syncTarget: DraftSyncTarget = {
        getSnapshot: () => {
          const snapshot = instance.getSnapshot()
          return {
            draft: typeof snapshot.draft === 'string' ? snapshot.draft : snapshot.draft.text,
            draftAttachments: snapshot.draftAttachments,
            draftAttachmentsIncomplete: snapshot.draftAttachmentsIncomplete,
          }
        },
        actions: {
          setDraft: (text, attachments, incomplete) => {
            const current = instance.getSnapshot().draft
            const nextDraft: DraftInput = typeof current !== 'string' && current.text === text ? current : text
            instance.actions.setDraft(nextDraft, attachments, incomplete)
          },
        },
        subscribe: listener => instance.subscribe(listener),
      }
      const stopSync = bindDraftSync(syncTarget, scopeKey, {
        ...options.onDraftAttachmentOverflow === undefined
          ? {}
          : { onAttachmentOverflow: () => options.onDraftAttachmentOverflow?.(scopeKey as SessionId) },
      })
      return {
        ...instance,
        // A pruned session's server draft is not explicitly deleted here: the
        // namespace has no delete and the record dies with the session.
        clearPersisted: () => {
          instance.clearPersisted()
          clearDraftSync(scopeKey)
          stopSync()
        },
      }
    },
  }
}

/**
 * Read a Session's draft before its input source is published to React.
 * @param sessionId - Session-scoped persistence suffix.
 * @returns saved semantic content, or an empty document when storage is absent or invalid.
 */
export function readConversationDraft(sessionId: SessionId): DraftSnapshot {
  return readConversationDraftState(sessionId).draft
}

/**
 * Read a Session's persisted semantic draft and durable restored attachments
 * before its input source is published to React.
 * @param sessionId - Session-scoped persistence suffix.
 * @returns saved semantic draft, durable attachments, and sync-incompleteness flag.
 */
export function readConversationDraftState(sessionId: SessionId): {
  readonly draft: DraftSnapshot
  readonly attachments: readonly RestoredDraftAttachment[]
  readonly incomplete: boolean
} {
  const empty: DraftSnapshot = { text: '', references: [] }
  if (typeof localStorage === 'undefined') return { draft: empty, attachments: [], incomplete: false }
  try {
    const raw = localStorage.getItem(`${CONVERSATION_STORE_KEY}.${sessionId}`)
    if (raw === null) return { draft: empty, attachments: [], incomplete: false }
    const stored: unknown = JSON.parse(raw)
    if (typeof stored !== 'object' || stored === null) return { draft: empty, attachments: [], incomplete: false }
    const draft = 'draft' in stored ? parseStoredDraft(stored.draft) ?? empty : empty
    const rawAttachments = 'draftAttachments' in stored && Array.isArray(stored.draftAttachments)
      ? stored.draftAttachments
      : []
    const attachments: RestoredDraftAttachment[] = []
    for (const entry of rawAttachments) {
      if (typeof entry !== 'object' || entry === null) continue
      const candidate = entry as { kind?: unknown; attachment?: unknown }
      if ((candidate.kind === 'image' || candidate.kind === 'file')
        && typeof candidate.attachment === 'object' && candidate.attachment !== null
        && 'attachmentId' in candidate.attachment) {
        attachments.push(entry as RestoredDraftAttachment)
      }
    }
    const incomplete = 'draftAttachmentsIncomplete' in stored && stored.draftAttachmentsIncomplete === true
    return { draft, attachments, incomplete }
  } catch (_error: unknown) {
    // Unavailable browser storage or malformed JSON has no usable saved draft.
    return { draft: empty, attachments: [], incomplete: false }
  }
}

/**
 * Read the persisted View preference before the Slot store is materialized.
 * @param sessionId - Session-scoped persistence suffix.
 * @returns the preferred View id, or null when storage has no usable value.
 */
export function readConversationViewPreference(sessionId: SessionId): string | null {
  if (typeof localStorage === 'undefined') return null
  try {
    const raw = localStorage.getItem(`${CONVERSATION_STORE_KEY}.${sessionId}`)
    if (raw === null) return null
    const stored: unknown = JSON.parse(raw)
    if (typeof stored !== 'object' || stored === null || !('view' in stored)) return null
    return typeof stored.view === 'string' ? stored.view : null
  } catch {
    return null
  }
}
