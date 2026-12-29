/**
 * Keep tool call ids unique inside one model answer.
 * @module @deepseek-ai/dsh-llm/unique-call-ids
 */

import type { StreamChunk } from './types.ts'

/**
 * Some providers give two tool calls of one answer the same id, or none, and
 * consumers that key calls by id then merge or refuse them. The first call
 * keeps its id; later ones get their own, which the history uses from then on.
 * @param chunks - one answer's chunks as the adapter produced them.
 * @returns the same chunks with one distinct id per tool call block.
 */
export async function* uniqueCallIds(chunks: AsyncIterable<StreamChunk>): AsyncGenerator<StreamChunk> {
  const byIndex = new Map<number, string>()
  const used = new Set<string>()
  const idFor = <T extends string>(index: number, id: T): T => {
    const known = byIndex.get(index)
    if (known !== undefined) return known as T
    const base = id === '' ? `call_${String(index)}` : id
    let own: string = base
    for (let count = 2; used.has(own); count += 1) own = `${base}_${String(count)}`
    byIndex.set(index, own)
    used.add(own)
    return own as T
  }
  for await (const chunk of chunks) {
    if (chunk.type === 'tool-call-delta' && (chunk.id as string) !== '') {
      yield { ...chunk, id: idFor(chunk.index, chunk.id) }
    } else if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
      yield { ...chunk, block: { ...chunk.block, id: idFor(chunk.index, chunk.block.id) } }
    } else {
      // A delta without an id stays as it is; the id is decided once it is known.
      yield chunk
    }
  }
}
