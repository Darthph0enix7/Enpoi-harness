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
import type { ModelDirectoryState, ModelGroup } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import { modelGroupById } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** The slice of the Client Remote face the side chat panel calls. */
export type SideChatRemote = Pick<ClientRemote, 'sideChat'>

/** The panel's bound Remote operations. */
export interface SideChatFace {
  /** The Host's configured default route for new side chats, when readable. */
  defaultRoute?(): Promise<string | undefined>
  /** Make a picked model the default for side chats that have no pick of their own. */
  saveDefaultRoute?(selection: ModelSelection): Promise<void>
  /** Ask a question, continuing a thread or starting a caller-identified new one. */
  ask(request: SideChatAskRequest): Promise<RemoteResult<SideChatAnswer>>
  /** List the in-memory threads for one session. */
  threads(sessionId: SessionId): Promise<RemoteResult<readonly SideChatThreadView[]>>
  /** Stop a running thread. */
  stop(threadId: string): Promise<RemoteResult<boolean>>
  /** Stop and remove a thread. */
  close(threadId: string): Promise<RemoteResult<boolean>>
}

/** The settings calls behind the default route. */
export interface SideChatSettingsRemote {
  describe(): Promise<
    | { ok: true; value: { namespaces: readonly { ns: string; value: unknown; revision: number }[] } }
    | { ok: false }
  >
  mutate(ns: string, ops: { op: 'set'; path: string[]; value: string }[], revision: number): Promise<unknown>
}

/** The Host's spelling of a picked route: a group id or `provider/model`. */
function routeName(selection: ModelSelection): string {
  if (selection.chain !== undefined) return selection.chain
  return selection.provider === '' || selection.model === '' ? 'free' : `${selection.provider}/${selection.model}`
}

/**
 * Bind the panel's operations to one Client Remote face.
 * @param remote - Client Remote carrying the `sideChat` namespace.
 * @param settings - settings calls that read and store the default route.
 * @returns the bound face.
 */
export function createSideChatFace(
  remote: SideChatRemote,
  settings?: SideChatSettingsRemote,
): SideChatFace {
  return {
    defaultRoute: async () => {
      if (settings === undefined) return undefined
      try {
        const result = await settings.describe()
        if (!result.ok) return undefined
        const row = result.value.namespaces.find(namespace => namespace.ns === 'side-chat')
        const raw = row?.value
        if (raw !== null && typeof raw === 'object' && 'defaultRoute' in raw && typeof (raw as { defaultRoute?: unknown }).defaultRoute === 'string') {
          return (raw as { defaultRoute: string }).defaultRoute
        }
      } catch { /* fall through */ }
      return undefined
    },
    saveDefaultRoute: async (selection) => {
      try {
        const result = await settings?.describe()
        if (settings === undefined || result?.ok !== true) return
        const row = result.value.namespaces.find(namespace => namespace.ns === 'side-chat')
        if (row !== undefined) await settings.mutate('side-chat', [{ op: 'set', path: ['defaultRoute'], value: routeName(selection) }], row.revision)
      } catch { /* The pick still applies to this chat. */ }
    },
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

/** Result of turning a picker selection into an `ask` route. */
export type RouteRequestResult =
  | { readonly ok: true; readonly fields: Partial<Pick<SideChatAskRequest, 'provider' | 'model' | 'effort' | 'group'>> }
  | { readonly ok: false; readonly code: 'side-chat/route-unavailable'; readonly message: string }

/** What the picker's current selection will actually send. */
export type RouteHint =
  | { readonly kind: 'free' }
  | { readonly kind: 'head'; readonly group: string; readonly provider: string; readonly model: string }
  | { readonly kind: 'unavailable'; readonly group: string }

/**
 * Describe what a picker selection will send, so the panel can say when a
 * non-free group is reduced to its first model or no longer resolves.
 * @param selection - the picker's current selection.
 * @param lookup - group lookup, injectable for tests.
 * @returns the route hint.
 */
export function routeHint(
  selection: ModelSelection,
  lookup: (id: string) => ModelGroup | undefined = modelGroupById,
): RouteHint {
  if (selection.chain === undefined || selection.chain === 'free') return { kind: 'free' }
  const group = lookup(selection.chain)
  const head = group?.members[0]
  if (group === undefined || head === undefined) return { kind: 'unavailable', group: selection.chain }
  return { kind: 'head', group: group.label === '' ? group.id : group.label, provider: head.provider, model: head.model }
}

/**
 * Turn the picker's selection into the provider/model/effort fields `ask`
 * accepts. The free group stays group-only; another group resolves to its head
 * route because `ask` carries no chain id. A missing or empty group is a typed
 * error instead of silently falling back to the free group.
 * @param selection - the picker's current selection.
 * @param lookup - group lookup, injectable for tests.
 * @returns the route fields or a typed route-unavailable error.
 */
export function routeRequest(
  selection: ModelSelection,
  lookup: (id: string) => ModelGroup | undefined = modelGroupById,
): RouteRequestResult {
  const effort = selection.reasoningEffort
  if (selection.chain === 'free') {
    return { ok: true, fields: { group: 'free', ...effort === undefined || effort === '' ? {} : { effort } } }
  }
  if (selection.chain !== undefined) {
    const group = lookup(selection.chain)
    const head = group?.members[0]
    if (group === undefined || head === undefined) {
      return {
        ok: false,
        code: 'side-chat/route-unavailable',
        message: `Model group "${selection.chain}" is no longer available.`,
      }
    }
    const chosen = effort ?? head.effort
    return {
      ok: true,
      fields: {
        group: selection.chain,
        provider: head.provider,
        model: head.model,
        ...chosen === undefined || chosen === '' ? {} : { effort: chosen },
      },
    }
  }
  if (selection.provider !== '' && selection.model !== '') {
    return {
      ok: true,
      fields: {
        provider: selection.provider,
        model: selection.model,
        ...effort === undefined || effort === '' ? {} : { effort },
      },
    }
  }
  return { ok: true, fields: effort === undefined || effort === '' ? {} : { effort } }
}
