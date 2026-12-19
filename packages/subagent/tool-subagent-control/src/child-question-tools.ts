/**
 * Parent-side answer controls for a delegated child's waiting question.
 *
 * `answer_child` resolves the child's `ask_user_question` call with the
 * parent's own answer; `escalate_to_user` opens the normal user question card
 * for the child's original question with optional parent framing. Both speak
 * to the composed `ctx.userQuestions` service through a structural seam so
 * this plugin keeps its existing required-service list.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'

/** Structural view of the user-questions child-question methods. */
interface ChildQuestionSeam {
  answerChild(agent: Agent, childId: string, answer: string): { childId: string; role: string }
  escalateChildToUser(
    agent: Agent,
    childId: string,
    framing?: string,
    signal?: AbortSignal,
  ): Promise<{ childId: string; role: string }>
}

/** Resolve the composed user-questions child-question seam, or fail the call. */
function childQuestionSeam(ctx: Context): ChildQuestionSeam {
  const seam = (ctx as unknown as { get(key: string): unknown }).get('userQuestions') as Partial<ChildQuestionSeam> | undefined
  if (seam === undefined || typeof seam.answerChild !== 'function' || typeof seam.escalateChildToUser !== 'function') {
    throw new ToolContextUnavailableError('the user-questions service does not provide child question controls')
  }
  return seam as ChildQuestionSeam
}

/** Collapse an answer to one compact transcript line fragment. */
function compactText(text: string, limit = 200): string {
  const line = text.trim().replace(/\s+/gu, ' ')
  return line.length > limit ? `${line.slice(0, limit)}…` : line
}

/** Shared model-facing rule for deciding between answering and escalating. */
const routingRule = 'Answer implementation, codebase, and project-context questions yourself naturally as the user would; '
  + "escalate anything about the user's taste, preferences, alternatives with trade-offs, cost, or irreversible/destructive choices."

/** Register `answer_child` and `escalate_to_user` as global parent-side tools. */
export function registerChildQuestionTools(ctx: Context): void {
  ctx.tools.register(defineTool({
    name: 'answer_child',
    description: 'Answer a pending question from a child agent as the user would. '
      + 'The child\'s ask_user_question call resumes with your answer. '
      + `${routingRule} `
      + 'childId is the child\'s name or session id shown with its question.',
    parameters: {
      childId: {
        type: 'string',
        required: true,
        description: 'The waiting child: its agent name (from the question notice) or its session id.',
      },
      answer: {
        type: 'string',
        required: true,
        description: 'Your answer to the child, written naturally as the user would answer.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          childId: { type: 'string', required: true },
          role: { type: 'string', required: true },
        },
      },
      render: (args, value) => [{ type: 'text', text: `Answered ${value.role}: ${compactText(args.answer)}` }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new ToolContextUnavailableError('answer_child requires a calling agent (exec.agent was undefined)')
      }
      const receipt = childQuestionSeam(ctx).answerChild(exec.agent, args.childId, args.answer)
      return { childId: receipt.childId, role: receipt.role }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'escalate_to_user',
    description: 'Forward a pending child agent\'s question to the user instead of answering it yourself. '
      + 'The user sees the child\'s original question, optionally prefixed with your framing, on the normal question card; '
      + 'their answer is delivered to the child\'s waiting ask_user_question call. '
      + `${routingRule} `
      + 'Use this when only the user can decide; returns once the user has answered.',
    parameters: {
      childId: {
        type: 'string',
        required: true,
        description: 'The waiting child: its agent name (from the question notice) or its session id.',
      },
      framing: {
        type: 'string',
        description: 'Optional short context line prepended to the child\'s question so the user knows why they are being asked.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          childId: { type: 'string', required: true },
          role: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Asked you on behalf of ${value.role}` }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new ToolContextUnavailableError('escalate_to_user requires a calling agent (exec.agent was undefined)')
      }
      const receipt = await childQuestionSeam(ctx).escalateChildToUser(exec.agent, args.childId, args.framing, exec.signal)
      return { childId: receipt.childId, role: receipt.role }
    },
  }))
}
