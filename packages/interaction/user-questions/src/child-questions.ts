/**
 * Pure helpers for routing a delegated child's question through its dispatching
 * parent agent: notice text, parent-side answer encoding, user-card framing, and
 * the child display identity derived from the durable descriptor label.
 *
 * @module @deepseek-ai/dsh-user-questions/child-questions
 */

import type {
  AskUserQuestionAnswer, AskUserQuestionAnswerItem, AskUserQuestionItem,
} from './types.ts'

/** Default seconds a parent has to answer or escalate a child question before the user is asked. */
export const DEFAULT_PARENT_TIMEOUT_SEC = 120

/** Display identity of one asking child, shown in the parent notice and tool receipts. */
export interface ChildQuestionIdentity {
  /** Model-facing child name (its tree path) or its session id when unnamed. */
  readonly name: string
  /** Role label shown to the parent and the user. */
  readonly role: string
  /** Short task title, absent when the descriptor label carries no role prefix. */
  readonly title?: string
}

/**
 * Split a durable descriptor label into the child's display role and task title.
 * The delegation tool writes `Role: description`; a label whose description
 * already names the role keeps the description as its product string.
 * @param name - model-facing child name used when no label exists.
 * @param label - durable `subagent/descriptor` label, when the child has one.
 * @returns the identity used in the parent notice.
 */
export function childQuestionIdentity(name: string, label: string | undefined): ChildQuestionIdentity {
  const trimmed = name.trim()
  const fallbackName = trimmed === '' ? 'subagent' : trimmed
  if (label !== undefined && label.trim() !== '') {
    const text = label.trim()
    const match = /^([^:]{1,48}):\s+(.+)$/u.exec(text)
    if (match !== null) {
      const role = match[1]?.trim()
      const title = match[2]?.trim()
      if (role !== undefined && role !== '' && title !== undefined && title !== '') {
        return { name: fallbackName, role, title }
      }
    }
    return { name: fallbackName, role: text }
  }
  return { name: fallbackName, role: fallbackName }
}

/**
 * Render the parent-visible notice for one waiting child question batch.
 * @param input - child identity and its original questions.
 * @returns a concise model-readable message starting `Question from <role> (<title>): ...`.
 */
export function renderChildQuestionNotice(input: {
  readonly identity: ChildQuestionIdentity
  readonly questions: readonly AskUserQuestionItem[]
}): string {
  const { identity, questions } = input
  const heading = identity.title === undefined
    ? `Question from ${identity.role}:`
    : `Question from ${identity.role} (${identity.title}):`
  const lines: string[] = []
  questions.forEach((question, index) => {
    const prefix = questions.length === 1 ? '' : `${String(index + 1)}. `
    const header = question.header === undefined || question.header.trim() === ''
      ? ''
      : `${question.header.trim()} — `
    if (index === 0) lines.push(`${heading} ${prefix}${header}${question.question}`)
    else lines.push(`${prefix}${header}${question.question}`)
    if (question.options !== undefined && question.options.length > 0) {
      for (const option of question.options) {
        lines.push(`- ${option.label}${option.description === undefined ? '' : ` — ${option.description}`}`)
      }
      if (question.multiSelect === true) lines.push('(Select any that apply)')
    }
  })
  lines.push(`Answer with answer_child({ childId: ${JSON.stringify(identity.name)}, answer: "..." }) `
    + 'or forward it with escalate_to_user({ childId, framing }).')
  return lines.join('\n')
}

/**
 * Encode a parent's natural-language answer as the structured batch the child's
 * `ask_user_question` call expects. One question reuses an exact option label
 * when the answer names one; otherwise the answer is the free-text `custom`
 * value for every question in the batch.
 * @param questions - the child's original questions.
 * @param answer - the parent's answer text.
 * @returns a complete answer batch, one item per question id.
 */
export function answerBatchFromText(
  questions: readonly AskUserQuestionItem[],
  answer: string,
): AskUserQuestionAnswer {
  const text = answer.trim()
  const answers: AskUserQuestionAnswerItem[] = questions.map((question) => {
    const options = question.options ?? []
    const label = options.find(option => option.label === text)
      ?? options.find(option => option.label.toLowerCase() === text.toLowerCase())
    if (label !== undefined) return { id: question.id, selected: [label.label] }
    return { id: question.id, selected: [], custom: text }
  })
  return { answers }
}

/**
 * Prefix the child's original batch with the parent's optional framing before
 * it opens the normal user question card. Question ids and options stay intact
 * so the user's answer routes back to the child unchanged.
 * @param questions - the child's original questions.
 * @param framing - optional parent-provided lead-in.
 * @returns the batch to present to the user.
 */
export function frameQuestionsForUser(
  questions: readonly AskUserQuestionItem[],
  framing: string | undefined,
): AskUserQuestionItem[] {
  const prefix = framing?.trim() ?? ''
  return questions.map((question, index) => {
    if (prefix === '' || index > 0) return { ...question, ...(question.options === undefined ? {} : { options: question.options.map(option => ({ ...option })) }) }
    return {
      ...question,
      question: `${prefix}\n${question.question}`,
      ...(question.options === undefined ? {} : { options: question.options.map(option => ({ ...option })) }),
    }
  })
}
