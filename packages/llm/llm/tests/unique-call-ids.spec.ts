import { describe, expect, it } from 'vitest'
import type { StreamChunk } from '../src/types.ts'
import { uniqueCallIds } from '../src/unique-call-ids.ts'

const delta = (index: number, id: string): StreamChunk =>
  ({ type: 'tool-call-delta', index, id, name: 'read', argumentsDelta: '{}' }) as unknown as StreamChunk
const end = (index: number, id: string): StreamChunk =>
  ({ type: 'block-end', index, block: { type: 'tool-call', id, name: 'read', arguments: {} } }) as unknown as StreamChunk

async function idsOf(chunks: readonly StreamChunk[]): Promise<string[]> {
  async function* source(): AsyncGenerator<StreamChunk> { yield* chunks }
  const ids: string[] = []
  for await (const chunk of uniqueCallIds(source())) {
    if (chunk.type === 'tool-call-delta') ids.push(chunk.id)
    if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') ids.push(chunk.block.id)
  }
  return ids
}

describe('uniqueCallIds', () => {
  it('leaves distinct ids alone', async () => {
    expect(await idsOf([delta(0, 'a'), end(0, 'a'), delta(1, 'b'), end(1, 'b')])).toEqual(['a', 'a', 'b', 'b'])
  })
  it('gives a repeated id its own name in every chunk of that call', async () => {
    expect(await idsOf([delta(0, 'a'), delta(1, 'a'), delta(1, 'a'), end(0, 'a'), end(1, 'a')])).toEqual(['a', 'a_2', 'a_2', 'a', 'a_2'])
  })
  it('never picks a name another call already uses', async () => {
    expect(await idsOf([end(0, 'a_2'), end(1, 'a'), end(2, 'a')])).toEqual(['a_2', 'a', 'a_3'])
  })
  it('names calls that arrive without an id', async () => {
    expect(await idsOf([delta(0, ''), end(0, ''), end(1, '')])).toEqual(['', 'call_0', 'call_1'])
  })
})
