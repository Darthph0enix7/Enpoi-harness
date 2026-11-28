import { useLayoutEffect, useRef } from 'react'
import type { DraftInput } from '../contract/draft-editor.ts'
import type { RestoredDraftAttachment } from '../contract/input.ts'
import type { ConversationSessionSlotProps } from '../contract/slots.ts'
import { conversationPhase } from '../contract/snapshot.ts'
import { resolveActiveView } from '../view-selection.ts'
import css from './ConversationRoot.module.css'

const NO_ATTACHMENTS: readonly RestoredDraftAttachment[] = []

interface StoredDraft {
  draft: DraftInput
  attachments: readonly RestoredDraftAttachment[]
  incomplete: boolean
}

function draftTextOf(draft: DraftInput): string {
  return typeof draft === 'string' ? draft : draft.text
}

function sameRestoredAttachments(
  left: readonly RestoredDraftAttachment[],
  right: readonly RestoredDraftAttachment[],
): boolean {
  if (left.length !== right.length) return false
  return left.every((entry, index) => {
    const other = right[index]
    return other !== undefined
      && other.kind === entry.kind
      && String(other.attachment.attachmentId) === String(entry.attachment.attachmentId)
  })
}

/**
 * Renders the active Session view inside the resident scrollport and keeps
 * the input draft persisted while blank Hero chrome is visible.
 * @param props - Strict Session input/store, view ledger, and render shares.
 * @returns the active view area, or null while the Session remains blank.
 */
export function DefaultConversationViews({
  view, useSession, useConversation, useConversationViews, useInput, inputActions, useStore, actions,
  renderSlot, bindDraftPersistence, openView, useInspectCall,
}: ConversationSessionSlotProps) {
  const tabs = useConversationViews(value => value)
  const inspectCall = useInspectCall(value => value)
  const selectedId = useStore(s => s.view)
  const active = resolveActiveView(tabs, selectedId)
  const session = useSession(s => s)
  const conversation = useConversation(s => s)
  const inputState = useInput(s => s)
  const storedDraft = useStore(s => s.draft)
  const storedAttachments = useStore(s => s.draftAttachments ?? NO_ATTACHMENTS)
  const storedIncomplete = useStore(s => s.draftAttachmentsIncomplete === true)
  const viewRequest = useStore(s => s.viewRequest ?? null)
  const lastAligned = useRef<StoredDraft | null>(null)
  const applyingSeed = useRef(false)

  // The mount seed and a later server-side adoption (a draft synced from
  // another device) both fill an empty composer or one aligned to its last
  // persisted value. The sync binding has already decided which revision won.
  // Do not replace browser picks that are not represented in that binding.
  useLayoutEffect(() => {
    if (inputState.restoringDraftAttachments === true
      || inputState.phase === 'adjudicating' || inputState.phase === 'submitting' || inputState.phase === 'sending') return
    const next = { draft: storedDraft, attachments: storedAttachments, incomplete: storedIncomplete }
    const aligned = lastAligned.current
    const matches = (value: StoredDraft): boolean => inputState.draft === draftTextOf(value.draft)
      && inputState.attachmentIds.length === value.attachments.length
      && (inputState.incompleteDraftAttachments === true) === value.incomplete
    if (aligned?.draft === storedDraft && sameRestoredAttachments(aligned.attachments, storedAttachments)
      && aligned.incomplete === storedIncomplete) return
    if (aligned === null && matches(next)) {
      lastAligned.current = next
      return
    }
    const emptyComposer = inputState.draft === '' && inputState.attachmentIds.length === 0
    if (!emptyComposer && (aligned === null || !matches(aligned))) return
    lastAligned.current = next
    applyingSeed.current = true
    try {
      inputActions.restoreDraft(storedDraft, storedAttachments, { incompleteAttachments: storedIncomplete })
    } finally {
      applyingSeed.current = false
    }
  }, [
    storedDraft,
    storedAttachments,
    storedIncomplete,
    inputState.draft,
    inputState.attachmentIds.length,
    inputState.incompleteDraftAttachments,
    inputState.phase,
    inputState.restoringDraftAttachments,
    inputActions,
  ])

  useLayoutEffect(() => {
    const unbindDraftPersistence = bindDraftPersistence((draft, attachments = NO_ATTACHMENTS, incomplete = false) => {
      if (applyingSeed.current) return
      lastAligned.current = { draft, attachments, incomplete }
      actions.setDraft(draft, attachments, incomplete)
    })
    inputActions.persistDraft()
    return () => { unbindDraftPersistence() }
    // The Session input owns content before this persistence writer is attached.
  }, [inputActions])

  if (session.blank && conversationPhase(session, conversation) === 'blank') return null
  const viewId = view ?? active?.id
  // The active View identity rides the DOM so the skeleton's CSS can react to
  // who owns the scrollport (the composer seat hides on non-Chat Views).
  return (
    <div className={css.viewArea} data-active-view={viewId}>
      {viewId !== undefined && renderSlot('conversation.view', {
        inspectCall,
        viewRequest,
        openView,
        completeViewRequest: actions.completeViewRequest,
      }, { only: viewId })}
    </div>
  )
}
