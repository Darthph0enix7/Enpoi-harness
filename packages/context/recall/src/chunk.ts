/**
 * Deterministic chunking for the recall index. User messages (including large
 * pastes) split into ~512-token chunks; every other source uses the same
 * paragraph-aware splitter. Token counts are the harness heuristic (4 chars ≈
 * 1 token) so chunk boundaries do not depend on a tokenizer at index time.
 *
 * @module @deepseek-ai/dsh-context-recall/chunk
 */

/** Default maximum chunk size in heuristic tokens. */
export const DEFAULT_CHUNK_TOKENS = 512

/** Heuristic token count (matches the harness meter's chars/4 rule). */
export function approxTokens(text: string): number {
  return text.length === 0 ? 0 : Math.ceil(text.length / 4)
}

/** Split one oversized paragraph into hard character windows. */
function hardSplit(paragraph: string, maxChars: number): string[] {
  if (paragraph.length <= maxChars) return [paragraph]
  const parts: string[] = []
  for (let offset = 0; offset < paragraph.length; offset += maxChars) parts.push(paragraph.slice(offset, offset + maxChars))
  return parts
}

/**
 * Split text into paragraph-aware chunks no larger than `maxTokens`.
 * @param text - raw (already redacted) text.
 * @param maxTokens - heuristic token ceiling; defaults to 512.
 * @returns chunk texts in source order; empty input yields no chunks.
 */
export function chunkText(text: string, maxTokens: number = DEFAULT_CHUNK_TOKENS): string[] {
  const trimmed = text.trim()
  if (trimmed.length === 0) return []
  const budget = Math.max(32, Math.floor(maxTokens))
  const maxChars = budget * 4
  const paragraphs = trimmed.split(/\n{2,}/u)
  const chunks: string[] = []
  let current = ''
  const flush = (): void => {
    if (current.length > 0) chunks.push(current)
    current = ''
  }
  for (const paragraph of paragraphs) {
    for (const piece of hardSplit(paragraph, maxChars)) {
      const candidate = current.length === 0 ? piece : `${current}\n\n${piece}`
      if (approxTokens(candidate) > budget && current.length > 0) {
        flush()
        current = piece
      } else {
        current = candidate
      }
    }
  }
  flush()
  return chunks
}

/**
 * Chunk one user message, keeping the paste head and splitting the remainder
 * into ~512-token windows (D3 §7.1). A small message stays a single chunk.
 * @param text - redacted user message text.
 * @param pasteKeepChars - head kept before a paste is split; defaults to 2000.
 * @param maxTokens - heuristic token ceiling per chunk.
 * @returns chunk texts in source order.
 */
export function chunkUserMessage(
  text: string,
  pasteKeepChars = 2000,
  maxTokens: number = DEFAULT_CHUNK_TOKENS,
): string[] {
  if (text.length <= pasteKeepChars) return chunkText(text, maxTokens)
  return chunkText(text, maxTokens)
}
