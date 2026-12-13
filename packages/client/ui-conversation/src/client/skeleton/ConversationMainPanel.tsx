import type { ConversationSlotProps } from '../contract/slots.ts'
import { conversationPhase } from '../contract/snapshot.ts'
import { ConversationWidthControls } from './ConversationWidthControls.tsx'
import css from './ConversationRoot.module.css'

const CONTENT_SLOTS = { widthControls: ConversationWidthControls }

/**
 * Render the existing main Conversation frame around the extracted content.
 * @param props - the original `main.conversation` Slot props.
 * @returns the unchanged root, Header, content, and width-control subtree.
 */
export function ConversationMainPanel(props: ConversationSlotProps) {
  const { sessionId, useSession, useSessions, useConversation, renderSlot, renderFactorySlot, openWorkspace, t } = props
  const session = useSession(s => s)
  const conversation = useConversation(s => s)
  const shellPhase = session === undefined || conversation === undefined
    ? 'blank'
    : conversationPhase(session, conversation)
  const openState = session?.openState
  const summaryBlank = useSessions(s => sessionId === undefined ? undefined : s.byId[sessionId]?.blank)

  // While a session is still replaying (loading + blank) the hero/docked
  // choice is unknowable — render the composer hidden instead of flashing
  // the centered hero and snapping to the docked bar (or vice versa).
  // A known summary settles placement immediately: blank uses the hero
  // even before open; non-blank docks while its first page is loading.
  const settling = sessionId !== undefined
    && shellPhase === 'blank' && openState === 'loading' && summaryBlank === undefined
  const hero = sessionId === undefined
    || (shellPhase === 'blank' && (openState === 'open' || summaryBlank === true))
  const phase = settling ? 'settling' : hero ? 'hero' : 'active'
  // A listed session whose cached summary said "not blank" but whose loaded
  // log has no turn at all is an abandoned empty session, not a fresh New
  // Session. Showing the Hero here would lie about what was clicked, so an
  // explicit notice replaces the composer. A provisional blank created by the
  // New Session flow has `summaryBlank === true` and still gets the Hero.
  const staleBlank = sessionId !== undefined
    && shellPhase === 'blank' && openState === 'open' && summaryBlank === false

  return (
    <div className={css.root} data-phase={phase}>
      {renderSlot('conversation.header', {})}
      {staleBlank
        ? (
          <div className={css.emptySession} role="status" data-empty-session={sessionId}>
            <div className={css.emptySessionTitle}>{t('emptySession.title')}</div>
            <p className={css.emptySessionBody}>{t('emptySession.body')}</p>
          </div>
        )
        : renderFactorySlot('conversation.content', {
          variant: 'main',
          phase,
          hero,
          onWorkspaceSelected: openWorkspace,
        }, {
          slots: CONTENT_SLOTS,
        })}
    </div>
  )
}
