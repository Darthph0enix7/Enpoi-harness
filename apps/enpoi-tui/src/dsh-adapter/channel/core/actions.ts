/**
 * The channel's single action install. Every `ChannelUi` action resolves
 * through these layers, later ones overriding earlier ones:
 *
 *   1. unavailable: `capability-unavailable-backend` plus the contract's
 *      failure value (`createUnavailableActionDelegates`);
 *   2. a typed session capability, looked up on the bound session at every
 *      call since a `/new` may land on a session with other capabilities. A
 *      rejecting capability is reported and returns the action's failure
 *      value instead of an unhandled rejection;
 *   3. the backend-neutral core actions (local rows, shell, files,
 *      completions, `/doctor`, `/export`, `/new`);
 *   4. the extension's delegates (the DSH extensions).
 *
 * The readiness cell installs the merged table once, after every layer
 * exists, so no construction-time placeholder is ever callable.
 */
import type { AgentSession } from '../../../agent/session.js'
import { conversationRecapPrompt, parseRecapResponse, sideQuestionPrompt } from '../../../channel/side-prompts.js'
import { t } from '../../../i18n.js'
import { nearestLowerEffort } from '../../../effortPrefs.js'
import { createUnavailableActionDelegates, type ChannelActionDelegates, type createChannelActionReadiness } from '../action-readiness.js'
import type { ChannelOwner } from '../owner.js'
import type { ChannelState } from '../types.js'

export function createCapabilityDelegates(deps: {
  owner: Pick<ChannelOwner, 'current'>
  session(): AgentSession
  state: () => Pick<ChannelState, 'provider' | 'model' | 'backendCapabilities' | 'emit' | 'planActive' | 'planPending'>
  notify: ChannelState['notify']
  unavailable(name: string): void
  unavailableLines(name: string): string[]
  guarded<T>(name: string, fallback: T, run: () => Promise<T>): Promise<T>
}): Partial<ChannelActionDelegates> {
  const { notify, unavailable, guarded } = deps
  const caps = (): AgentSession['capabilities'] => deps.session().capabilities
  return {
    compact: () => {
      const compact = caps().compact
      if (compact === undefined) { unavailable('compact'); return }
      void compact.run().catch((error: unknown) => {
        notify(t('compact-failed', { err: error instanceof Error ? error.message : String(error) }), { color: 'error' })
      })
    },
    cycleMode: () => guarded('mode', undefined, async () => {
      const modes = caps().modes
      if (modes === undefined) { unavailable('mode'); return }
      // The reflex key walks the backend's declared cycle surface when it is
      // narrower than the roster (Claude keeps `bypassPermissions`
      // picker-only); a backend that declares none cycles the full list.
      const list = modes.cycle?.() ?? modes.list()
      if (list.length === 0) return
      const index = list.findIndex(mode => mode.id === modes.current())
      await modes.set(list[(index + 1) % list.length]!.id)
    }),
    setPlanMode: on => guarded('plan', false, async () => {
      const plan = caps().plan
      if (plan === undefined) { unavailable('plan'); return false }
      await plan.set(on)
      deps.state().planActive = plan.active()
      deps.state().planPending = plan.pending()
      deps.state().emit()
      return true
    }),
    stageAttachment: (data, name, mediaType) => guarded('attachments', false, async () => {
      const attachments = caps().attachments
      if (attachments === undefined) { unavailable('attachments'); return false }
      await attachments.stage({ data, name, ...(mediaType === undefined ? {} : { mediaType }) })
      deps.state().emit()
      return true
    }),
    stagedAttachments: () => caps().attachments?.list() ?? [],
    removeAttachment: id => {
      const attachments = caps().attachments
      if (attachments === undefined) return
      attachments.remove(id)
      deps.state().emit()
    },
    listProviders: async () => {
      const models = caps().models
      if (models === undefined) return []
      try {
        const list = await models.list()
        const ids = [...new Set(list.map(model => model.provider ?? deps.state().provider))]
        return ids.map(id => ({ id, name: id }))
      } catch {
        return []
      }
    },
    listModels: () => guarded('model', [], async () => {
      const session = deps.session()
      const models = session.capabilities.models
      if (models === undefined) { unavailable('model'); return [] }
      // One provider: the backend itself; `/model <id>` needs no provider segment.
      const provider = deps.state().provider
      const list = await models.list()
      if (deps.owner.current() && deps.session() === session) deps.state().emit()
      return list.map(model => ({
        provider: model.provider ?? provider,
        id: model.id,
        name: model.label,
        ...(model.description === undefined ? {} : { description: model.description }),
        ...(model.group === undefined ? {} : { group: model.group }),
        ...(model.groupLabel === undefined ? {} : { groupLabel: model.groupLabel }),
        ...(model.chainHead === true ? { chainHead: true } : {}),
        ...(model.hidden === true ? { hidden: true } : {}),
      }))
    }),
    switchModel: (provider, model) => guarded('model', false, async () => {
      const models = caps().models
      if (models === undefined) { unavailable('model'); return false }
      const state = deps.state()
      // A chain route (`chain:<id>`) is never "our own" provider: passing it
      // through is what tells the backend to select the group itself rather
      // than the bare model the head row points at.
      const own = provider === '' || (!provider.startsWith('chain:')
        && (provider === state.backendCapabilities.backendLabel || provider === state.provider))
      const outcome = await models.set({ ...(own ? {} : { provider }), model })
      if (outcome.kind === 'refused') {
        notify(outcome.reason, { color: 'warning' })
        return false
      }
      // The backend's own `current()` knows the REAL route (a chain selection
      // reports its synthetic chain provider; a provider-owning backend may
      // omit one). Sync the channel state so the picker's current-row match
      // and the footer never compare against a stale backend label.
      const current = models.current?.()
      if (current !== undefined) {
        const nextProvider = current.provider ?? state.provider
        const changed = nextProvider !== state.provider || current.model !== state.model
        state.provider = nextProvider
        state.model = current.model
        if (changed) state.emit()
      }
      return true
    }),
    listEfforts: route => {
      const effort = caps().effort
      if (route !== undefined) {
        const state = deps.state()
        const preview = effort?.forModel?.(route)
        const live = route.provider === state.provider && route.model === state.model
        return Promise.resolve({
          efforts: (preview?.levels ?? (live ? effort?.levels() : undefined) ?? []).map(level => ({ id: level.id, name: level.label })),
          defaultEffort: preview?.defaultEffort ?? (live ? effort?.current() : undefined),
          ...((preview?.levelsFallback ?? (live ? effort?.levelsFallback : undefined)) === true ? { levelsFallback: true as const } : {}),
        })
      }
      if (effort === undefined) { unavailable('effort'); return Promise.resolve({ efforts: [], defaultEffort: undefined }) }
      const levels = effort.levels()
      // The slider relies on this call to explain why it cannot open (Chat
      // returns silently for <= 1 tiers), so a route with zero or one effort
      // tier gets the same warning the DSH extension shows.
      if (levels.length === 0) notify(t('effort-unsupported'), { color: 'warning' })
      else if (levels.length === 1) notify(t('effort-single-tier', { name: levels[0]!.label }), { color: 'warning' })
      // levelsFallback is passed on when the backend marks the ladder as the
      // CLI-standard fallback (the model row declares no tiers of its own), so
      // the slider can say so instead of presenting them as the model's tiers.
      return Promise.resolve({ efforts: levels.map(level => ({ id: level.id, name: level.label })), defaultEffort: effort.current(), ...(effort.levelsFallback === true ? { levelsFallback: true as const } : {}) })
    },
    setDefaultEffort: id => {
      const effort = caps().effort
      if (id !== undefined && effort?.levelsAvailable === false) return false
      void guarded('effort', undefined, async () => {
        if (effort === undefined) return
        const applied = id === undefined ? undefined : nearestLowerEffort(id, effort.levels().map(level => level.id))
        await effort.set(applied ?? null)
        if (!deps.owner.current() || id === undefined || applied === id) return
        notify(applied === undefined
          ? t('effort-preference-unsupported', { preferred: id })
          : t('effort-preference-downgraded', { preferred: id, applied }), { color: 'warning' })
      })
    },
    setEffort: id => guarded('effort', false, async () => {
      const effort = caps().effort
      if (effort === undefined || !effort.levels().some(level => level.id === id)) { unavailable('effort'); return false }
      await effort.set(id)
      return true
    }),
    // `/btw`: the Host's shared side-chat service when the backend has it
    // (Enpoi attach), otherwise the backend's own tool-less side call.
    sideQuestion: async (question, options) => {
      const sideChat = caps().sideChat
      if (sideChat !== undefined) {
        try {
          const answer = await sideChat.ask({
            sessionId: deps.session().ref.sessionId,
            question,
            ...options?.threadId === undefined ? {} : { threadId: options.threadId },
            ...options?.newThreadId === undefined ? {} : { newThreadId: options.newThreadId },
            ...options?.provider === undefined ? {} : { provider: options.provider },
            ...options?.model === undefined ? {} : { model: options.model },
            ...options?.effort === undefined ? {} : { effort: options.effort },
            ...options?.signal === undefined ? {} : { signal: options.signal },
          })
          return {
            answer: answer.answer,
            threadId: answer.threadId,
            provider: answer.provider,
            model: answer.model,
            truncated: answer.truncated,
            asOfSeq: answer.asOfSeq,
            asOf: answer.asOf,
          }
        } catch (error) {
          if (options?.signal?.aborted === true) return { answer: null }
          const code = (error as { readonly code?: unknown } | null)?.code
          const preThread = code === 'side-chat/no-free-model' || code === 'side-chat/invalid-route'
            || code === 'side-chat/route-unavailable' || code === 'side-chat/busy'
          const threadId = options?.threadId ?? options?.newThreadId
          return {
            answer: null,
            error: error instanceof Error ? error.message : String(error),
            ...typeof code === 'string' ? { errorCode: code } : {},
            ...preThread || threadId === undefined ? {} : { threadId },
          }
        }
      }
      const side = caps().sideQuery
      if (side === undefined) {
        unavailable('btw')
        return { answer: null, error: deps.unavailableLines('btw').join(' ') }
      }
      try {
        return { ...await side.ask(sideQuestionPrompt(question), options) }
      } catch (error) {
        return { answer: null, error: error instanceof Error ? error.message : String(error) }
      }
    },
    sideChatDefaultRoute: async () => {
      try {
        return await caps().sideChat?.defaultRoute() ?? 'free'
      } catch {
        return 'free'
      }
    },
    sideChatThreads: async () => {
      const sideChat = caps().sideChat
      if (sideChat === undefined) return []
      try {
        return await sideChat.threads(deps.session().ref.sessionId)
      } catch {
        return []
      }
    },
    sideChatStop: async threadId => {
      const sideChat = caps().sideChat
      if (sideChat === undefined) return false
      try {
        return await sideChat.stop(threadId)
      } catch {
        return false
      }
    },
    sideChatClose: async threadId => {
      const sideChat = caps().sideChat
      if (sideChat === undefined) return false
      try {
        return await sideChat.close(threadId)
      } catch {
        return false
      }
    },
    // `/recap`: the same side call over the conversation itself, read back
    // as a one-line summary plus a proposed title.
    recapRecent: async options => {
      const sideChat = caps().sideChat
      if (sideChat !== undefined) {
        try {
          const answer = await sideChat.ask({
            sessionId: deps.session().ref.sessionId,
            question: conversationRecapPrompt(),
            ...options?.signal === undefined ? {} : { signal: options.signal },
          })
          const parsed = parseRecapResponse(answer.answer)
          return { summary: parsed.summary, ...(parsed.title === undefined ? {} : { title: parsed.title }) }
        } catch (error) {
          return { summary: null, error: error instanceof Error ? error.message : String(error) }
        }
      }
      const side = caps().sideQuery
      if (side === undefined) {
        unavailable('recap')
        return { summary: null, error: deps.unavailableLines('recap').join(' ') }
      }
      try {
        const outcome = await side.ask(conversationRecapPrompt(), options)
        if (outcome.answer === null) return { summary: null, ...(outcome.error === undefined ? {} : { error: outcome.error }) }
        const parsed = parseRecapResponse(outcome.answer)
        return { summary: parsed.summary, ...(parsed.title === undefined ? {} : { title: parsed.title }) }
      } catch (error) {
        return { summary: null, error: error instanceof Error ? error.message : String(error) }
      }
    },
    renameSession: title => {
      const rename = caps().rename
      if (rename === undefined) { unavailable('rename'); return }
      void rename.rename(title).catch((error: unknown) => {
        if (deps.owner.current()) notify(t('rename-failed', { err: error instanceof Error ? error.message : String(error) }), { color: 'error', timeoutMs: 8000 })
      })
    },
    setSessionColor: color => {
      const accent = caps().color
      if (accent === undefined) { unavailable('color'); return }
      try {
        accent.set(color)
      } catch (error) {
        notify(t('capability-failed', { name: 'color', err: error instanceof Error ? error.message : String(error) }), { color: 'error', timeoutMs: 8000 })
      }
    },
    // A backend that owns a preset roster (the Enpoi Host) serves `/preset`
    // itself; the DSH extension still wins for the in-process DSH kernel.
    listPresets: () => {
      const presets = caps().presets
      if (presets === undefined) { unavailable('preset'); return Promise.resolve([]) }
      return presets.list().catch(() => [])
    },
    switchPreset: presetId => guarded('preset', false, async () => {
      const presets = caps().presets
      if (presets === undefined) { unavailable('preset'); return false }
      if (presets.current() === presetId) return true
      await presets.select(presetId)
      return true
    }),
  }
}

/** Merge the layers and install them (`replace`: the adoption-window reinstall, core/compose.ts). */
export function installChannelActions(
  readiness: ReturnType<typeof createChannelActionReadiness>,
  layers: {
    unavailable(name: string): void
    unavailableLines(name: string): string[]
    capability: Partial<ChannelActionDelegates>
    core: Partial<ChannelActionDelegates>
    extension: Partial<ChannelActionDelegates> | undefined
  },
  replace = false,
): void {
  readiness[replace ? 'reinstall' : 'install']({
    ...createUnavailableActionDelegates(layers.unavailable, layers.unavailableLines),
    ...layers.capability,
    ...layers.core,
    ...layers.extension,
  })
}
