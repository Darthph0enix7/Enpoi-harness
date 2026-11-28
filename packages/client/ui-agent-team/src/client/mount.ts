/** Source-safe task-board browser registration. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { TeamDisableConfirmation, type TeamDisableConfirmationInjected, type TeamDisableRequest } from './TeamDisableConfirmation.tsx'
import { TeamBoard, TeamProgress, type TeamModeActions } from './TeamBoard.tsx'
import { createTeamBoardStore } from './team-board-store.ts'
import { TeamCommandRow } from './TeamCommandRow.tsx'
import { en, ja, es, fr, de, ru, pt, NS, zh, type TeamKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Shared task-board copy. */
    'agent-team': TeamKey
  }
}

/** Required browser services for slots and localized copy. */
export const inject = ['slots', 'locale']

/**
 * Register the task-board dictionaries and the Session panel's shared tasks section.
 * The section reads the root Session’s `agentTeam` projection through standard Session hooks.
 * @param ctx - Client Context carrying the injected locale and slot services.
 */
export function registerAgentTeamUi(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'client-ui-agent-team: dictionaries')
  const t = ctx.locale.bind(NS)
  // The disable confirmation is reached from the Shared tasks header switch; the
  // store lives with the plugin so a panel rerender cannot orphan a pending ask.
  const disableRequest = createSnapshotStore<TeamDisableRequest | null>(null)
  ctx.effect(() => () => { disableRequest.set(null) }, 'client-ui-agent-team: disable request lifetime')
  const selectTeamMode = async (sessionId: SessionId, enabled: boolean): Promise<string | null> => {
    const remote = ctx.get('remote') as ClientContext['remote'] | undefined
    if (remote?.agentTeams === undefined) return t('unavailable')
    const response = await remote.agentTeams.setEnabled(sessionId, enabled)
    return response.ok ? null : response.error.message
  }
  ctx.slots.inject('conversation.chat.commandview', () => ctx.slots.register({
    name: 'conversation.chat.commandview', key: 'team', locale: NS,
  }, TeamCommandRow))
  ctx.inject(['remote', 'remote.agentTeams'], (scope) => {
    scope.slots.inject('shell.overlay', function* () {
      yield scope.slots.register({
        name: 'shell.overlay', id: 'agent-team.disable', locale: NS,
        inject: (): TeamDisableConfirmationInjected => ({
          hooks: { disableRequest },
          cancelDisable: (sessionId) => {
            if (disableRequest.getSnapshot()?.sessionId === sessionId) disableRequest.set(null)
          },
          disableTeam: sessionId => selectTeamMode(sessionId, false),
        }),
      }, TeamDisableConfirmation)
    })
  })
  ctx.slots.inject('conversation.session.panel.section', function* () {
    yield ctx.slots.register({
      name: 'conversation.session.panel.section',
      id: 'shared-tasks',
      // After subagents (200), before background jobs (300).
      order: 250,
      label: () => t('tasks'),
      locale: NS,
      store: createTeamBoardStore(),
      inject: (sessionId): TeamModeActions => ({
        selectTeamMode: enabled => selectTeamMode(sessionId, enabled),
        requestDisableConfirmation: () => { disableRequest.set({ sessionId }) },
      }),
    }, TeamBoard)
    yield ctx.slots.register({
      name: 'conversation.session.panel.section.actions',
      key: 'shared-tasks',
      locale: NS,
    }, TeamProgress)
  })
}
