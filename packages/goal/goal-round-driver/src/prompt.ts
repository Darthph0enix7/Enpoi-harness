/** Model-visible continuation prompt for one same-session goal round. */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { GoalView } from '@deepseek-ai/dsh-goal'

/**
 * Render the complete goal-round instruction retained in session history.
 * @param goal - exact active goal revision being admitted.
 * @param round - next positive round number.
 * @returns a fresh one-block prompt for `Agent.followup()`.
 */
export function renderGoalRoundPrompt(goal: GoalView, round: number): ContentBlock[] {
  return [{
    type: 'text',
    text: '<goal_round>\n'
      + `Objective: ${JSON.stringify(goal.objective)}\n`
      + `Round: ${round}/${goal.maxGoalRounds}\n\n`
      + 'Continue working toward the objective in this same session. Treat the current workspace, '
      + 'tool results, and durable session state as authoritative; inspect them instead of assuming '
      + 'earlier narration is still current. Make concrete progress and verify the result. If the '
      + 'objective is fully achieved, read the current goal and mark it complete before ending the '
      + 'turn. If work remains, make concrete progress this round: a round that ends without any '
      + 'tool call is treated as no progress and pauses the goal automatically. Never start a round '
      + 'only to wait or poll for delegated work; end the turn and let settlement wake you. '
      + 'Follow the configured goal-tool policy before reporting a blocker.\n'
      + '</goal_round>',
  }]
}
