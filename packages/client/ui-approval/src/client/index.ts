/** Browser approval consumer over the existing scoped Remote Event waterfall. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type { ComposerChainProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { PendingInteractionPublisher } from '@deepseek-ai/dsh-client-ui-session/client'
import type { TypertClientEventListener } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import { ApprovalCard } from './ApprovalCard.tsx'
import { ApprovalPanel } from './ApprovalPanel.tsx'
import { GlobalAskCard } from './GlobalAskCard.tsx'
import { createGlobalAskStore, type GlobalAskStore, type GlobalQuestionPanels } from './global-ask.ts'
import { PendingApproval } from './contract/slots.ts'
import { en, ja, es, fr, de, ru, pt, zh } from './locales.ts'

export type {
  ApprovalCardInput,
  ApprovalComposerProps,
  ApprovalDecision,
  ApprovalDetailOwnerProps,
  ApprovalPresentationRequest,
  ApprovalRecommendation,
  PendingApproval,
} from './contract/slots.ts'
export type { ApprovalKey } from './locales.ts'
export type {
  GlobalAsk, GlobalApprovalAsk, GlobalQuestionAnswer, GlobalQuestionAsk, GlobalAskQuestion,
  GlobalAskQuestionOption, GlobalQuestionPanels,
} from './global-ask.ts'

/** Required services: Agent scopes, Remote Events, Session UI, Slot registry, and copy. */
export const inject = ['sessions', 'remote', 'uiSession', 'slots', 'locale']

const NS = 'approval'

type ApprovalListener = TypertClientEventListener<'approval/request'>
type ClientApprovalRequest = Parameters<ApprovalListener>[0]
type ClientApprovalNext = Parameters<ApprovalListener>[1]
type ClientApprovalOutcome = Awaited<ReturnType<ApprovalListener>>

/**
 * Show a frame-wide card only while its Session is not the open one.
 * A card the operator dismissed stays dismissed.
 * @returns stops following and removes the card.
 */
function mirrorWhileAway(
  ctx: ClientContext, sessionId: SessionId, globalAsks: GlobalAskStore, show: () => () => void, id: string,
): () => void {
  const current = ctx.get('uiSession')?.adapter.current
  let hide: (() => void) | undefined
  let dismissed = false
  const update = (): void => {
    const away = (current?.getSnapshot().key ?? sessionId) !== sessionId
    if (hide !== undefined && !globalAsks.getSnapshot().some(ask => ask.id === id)) dismissed = true
    if (away && hide === undefined && !dismissed) hide = show()
    else if (!away && hide !== undefined) { hide(); hide = undefined }
  }
  update()
  const unsubscribe = current?.subscribe(update)
  return () => { unsubscribe?.(); hide?.() }
}

/* jscpd:ignore-start -- Approval and Question intentionally mirror one Remote waterfall lifecycle. */
/** Present one request until the user answers or its lifetime ends. */
async function answerApproval(
  ctx: ClientContext,
  owner: ClientContext,
  request: ClientApprovalRequest,
  next: ClientApprovalNext,
  registerPendingInteraction: PendingInteractionPublisher<PendingApproval>,
  globalAsks: GlobalAskStore,
): Promise<ClientApprovalOutcome> {
  const sessionId = ctx.sessions.scopeOf(owner)
  // A forwarded child ask (including one dispatched while the root sits
  // between turns) reaches the operator through the desktop notification
  // center too, when that UI is composed and the preference is on.
  if (request.origin !== undefined) {
    const notifier = ctx.get?.('approvalNotifications') as {
      notifyApproval?: (event: { id: string; sessionId: string; toolName: string; role?: string }) => void
    } | undefined
    const rootId = request.origin.rootSessionId ?? sessionId
    if (typeof rootId === 'string' && rootId !== '') {
      notifier?.notifyApproval?.({
        id: `${request.origin.sessionId}:${request.originCallId ?? request.callId ?? request.reason ?? request.toolName}`,
        sessionId: rootId,
        toolName: request.toolName,
        ...(request.origin.label === undefined ? {} : { role: request.origin.label }),
      })
    }
  }
  const title = request.reason ?? request.toolName
  if (sessionId === undefined) {
    // No Session owns this ask (a remote-device exec/fs-write ask): only the
    // frame-wide card can show it. The outcome rides the shared waterfall, so
    // whichever window answers first settles it for all.
    const settled = Promise.withResolvers<ClientApprovalOutcome>()
    const remove = globalAsks.add({
      kind: 'approval', id: `global-${globalThis.crypto.randomUUID()}`, toolName: request.toolName, title,
    }, (allowed) => { settled.resolve(allowed ? 'allowed-once' : 'rejected') })
    const onAbort = (): void => { settled.resolve('unavailable') }
    request.signal?.addEventListener('abort', onAbort, { once: true })
    if (request.signal?.aborted === true) onAbort()
    try {
      return await settled.promise
    } finally {
      request.signal?.removeEventListener('abort', onAbort)
      remove()
    }
  }
  const pending = new PendingApproval(sessionId, {
    toolName: request.toolName,
    ...(request.callId === undefined
      ? {}
      : { callId: request.callId }),
    ...(request.reason === undefined ? {} : { reason: request.reason }),
    ...(request.displayReason === undefined ? {} : { displayReason: request.displayReason }),
    ...(request.broadAllow === undefined ? {} : { broadAllow: request.broadAllow }),
    ...(request.recommendation === undefined ? {} : { recommendation: request.recommendation }),
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  })
  const completed = Promise.withResolvers<void>()
  const remove = registerPendingInteraction(pending, async () => {
    pending.delegate()
    await completed.promise
  })
  // The composer card belongs to the Session and appears whenever it is open.
  // While another Session (or none) is open, the frame-wide card stands in; it
  // follows the open Session, because the operator may switch after the ask.
  const stopMirror = mirrorWhileAway(ctx, sessionId, globalAsks, () => globalAsks.add({
    kind: 'approval', id: `global-${pending.key}`, toolName: request.toolName, title,
  }, (allowed) => { void pending.answer(allowed ? 'allowed-once' : 'rejected').catch(() => {}) }), `global-${pending.key}`)
  try {
    try {
      return await pending.result
    } catch (error) {
      if (pending.isDelegation(error)) return await next()
      throw error
    }
  } finally {
    stopMirror()
    remove()
    completed.resolve()
  }
}
/* jscpd:ignore-end */

/**
 * Install approval copy and the scoped waterfall consumer.
 * @param ctx - Client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-approval: dictionaries')
  ctx.inject(['shortcuts'], (scope) => {
    const t = ctx.locale.bind(NS)
    scope.effect(() => scope.shortcuts.registerFixed({
      id: 'approval.allow' as ShortcutCommandId, label: () => t('allow'), keys: ['Enter'], bindings: [{ code: 'Enter', modifiers: [] }], group: 'approval',
    }), 'ui-approval: fixed allow reference')
    scope.effect(() => scope.shortcuts.registerFixed({
      id: 'approval.reject' as ShortcutCommandId, label: () => t('reject'), keys: ['Esc'], bindings: [{ code: 'Escape', modifiers: [] }], group: 'approval',
    }), 'ui-approval: fixed reject reference')
  })
  const registerPendingInteraction = ctx.uiSession.registerPendingInteraction<PendingApproval>(
    () => 0,
  )
  const globalAsks = createGlobalAskStore()
  // `ui-user-questions` places a forwarded question here when the window is
  // showing another Session (or none): the frame-wide card is the only seat
  // both ask kinds share, and the shared waterfall still makes first answer win.
  const disposeGlobalQuestions = ctx.reflect.provide('globalQuestionAsks', {
    addQuestion: (ask, answer) => globalAsks.addQuestion(ask, answer),
    answerQuestion: (id, answer) => globalAsks.answerQuestion(id, answer),
  } satisfies GlobalQuestionPanels)
  ctx.effect(() => disposeGlobalQuestions, 'ui-approval: global question asks')
  // `shell.overlay` is declared by ui-layout's client augmentation; this plugin
  // is not a consumer of ui-layout's slot types, so name the seat through the
  // runtime string (the same additive overlay seat ui-workspace uses).
  const overlayName = 'shell.overlay' as never
  ctx.slots.inject(overlayName, function* () {
    yield ctx.slots.register({
      name: overlayName, id: 'approval.global-ask', locale: NS,
      inject: () => ({
        hooks: { asks: globalAsks },
        decide: (id: string, allowed: boolean) => { globalAsks.decide(id, allowed) },
        answerQuestion: (id: string, answer: Parameters<GlobalAskStore['answerQuestion']>[1]) => {
          globalAsks.answerQuestion(id, answer)
        },
        dismiss: (id: string) => { globalAsks.dismiss(id) },
        openSession: (sessionId: string) => {
          const workspace = ctx.get('uiWorkspace') as { openSession?: (id: SessionId) => void } | undefined
          workspace?.openSession?.(sessionId as SessionId)
        },
      }),
    } as never, GlobalAskCard as never)
  })
  ctx.slots.registerFactory({
    name: 'conversation.approval.card', scope: 'session', locale: NS,
    children: { 'conversation.approval.detail': { kind: 'single', scope: 'session' } },
  }, ApprovalCard)
  ctx.slots.inject('conversation.composer', () => ctx.slots.register({
    name: 'conversation.composer',
    priority: 1,
    select: ({ pendingInteraction }: ComposerChainProps): PendingApproval | null =>
      pendingInteraction instanceof PendingApproval ? pendingInteraction : null,
    locale: NS,
    inject: () => ({
      resolveReason: (reason: NonNullable<PendingApproval['displayReason']>) => ctx.locale.resolveText(reason),
    }),
  }, ApprovalPanel))
  ctx.remote.$on('approval/request', function (request, next) {
    return answerApproval(ctx, this, request, next, registerPendingInteraction, globalAsks)
  })
}
