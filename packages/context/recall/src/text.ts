/**
 * First-party content text extraction for the recall index. Mirrors the
 * session-query extraction rules: text and tool-call blocks are semantic;
 * reasoning and unknown blocks are not.
 *
 * @module @deepseek-ai/dsh-context-recall/text
 */

/** One model-facing content block (structurally typed to avoid a runtime import). */
type ContentBlockLike = {
  readonly type?: string
  readonly text?: string
  readonly name?: string
  readonly arguments?: string
}

/** Extract newline-joined text from a content block array. */
export function contentText(content: readonly unknown[], separator = '\n'): string {
  const parts: string[] = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const typed = block as ContentBlockLike
    if (typed.type === 'text' && typeof typed.text === 'string') parts.push(typed.text)
    else if (typed.type === 'tool-call') {
      if (typeof typed.name === 'string') parts.push(typed.name)
      if (typeof typed.arguments === 'string') parts.push(typed.arguments)
    }
  }
  return parts.map(part => part.trim()).filter(part => part.length > 0).join(separator)
}
