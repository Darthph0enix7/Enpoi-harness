/**
 * The side chat panel's Remote face and model-route helpers.
 *
 * The panel never calls the main session's model selection: it keeps its own
 * route, defaults to the free model group, and sends only the provider/model
 * pair the Host's `sideChat.ask` accepts.
 */
import type {
  ClientRemote, ModelSelection, RemoteResult, SideChatAnswer, SideChatAskRequest, SideChatThreadView,
} from '@deepseek-ai/dsh-api-remotes/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import { modelGroupById } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** The slice of the Client Remote face the side chat panel calls. */
export type SideChatRemote = Pick<ClientRemote, 'sideChat'>

/** The panel's bound Remote operations. */
export interface SideChatFace {
  /** Ask a question, continuing a thread or starting a caller-identified new one. */
  ask(request: SideChatAskRequest): Promise<RemoteResult<SideChatAnswer>>
  /** List the in-memory threads for one session. */
  threads(sessionId: SessionId): Promise<RemoteResult<readonly SideChatThreadView[]>>
  /** Stop a running thread. */
  stop(threadId: string): Promise<RemoteResult<boolean>>
  /** Stop and remove a thread. */
  close(threadId: string): Promise<RemoteResult<boolean>>
}

/**
 * Bind the panel's operations to one Client Remote face.
 * @param remote - Client Remote carrying the `sideChat` namespace.
 * @returns the bound face.
 */
export function createSideChatFace(remote: SideChatRemote): SideChatFace {
  return {
    ask: request => remote.sideChat.ask(request),
    threads: sessionId => remote.sideChat.threads({ sessionId }),
    stop: threadId => remote.sideChat.stop({ threadId }),
    close: threadId => remote.sideChat.close({ threadId }),
  }
}

/** The model directory slice the shared picker needs. */
export interface SideChatModelDirectory {
  readonly store: SnapshotStore<ModelDirectoryState>
  load(): Promise<unknown>
}

/** Resolve the shared model directory for one session, when the service can. */
export type SideChatModelDirectoryFor = (sessionId: SessionId) => SideChatModelDirectory | undefined

/** The default route: the free model group, resolved by the Host. */
export const FREE_ROUTE: ModelSelection = Object.freeze({ provider: '', model: '', chain: 'free' })

/**
 * Turn the picker's selection into the provider/model/effort fields `ask`
 * accepts. The free group stays group-only; another group resolves to its head
 * route because `ask` carries no chain id.
 * @param selection - the picker's current selection.
 * @returns the route fields to send.
 */
export function routeRequest(selection: ModelSelection): Partial<Pick<SideChatAskRequest, 'provider' | 'model' | 'effort'>> {
  const effort = selection.reasoningEffort
  if (selection.chain !== undefined && selection.chain !== 'free') {
    const head = modelGroupById(selection.chain)?.members[0]
    if (head !== undefined) {
      const chosen = effort ?? head.effort
      return {
        provider: head.provider,
        model: head.model,
        ...chosen === undefined || chosen === '' ? {} : { effort: chosen },
      }
    }
  }
  if (selection.provider !== '' && selection.model !== '') {
    return {
      provider: selection.provider,
      model: selection.model,
      ...effort === undefined || effort === '' ? {} : { effort },
    }
  }
  return effort === undefined || effort === '' ? {} : { effort }
}
