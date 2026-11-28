import { describe, expect, it } from 'vitest'
import type {
  ConversationGroupedView, GroupKey, GroupSnapshot, NodeKey, NodeReference, RenderEntry,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ProcessGroupData } from '../src/client/contract/process-groups.ts'
import {
  isMountedAtTranscriptTail, maskChatEntries,
} from '../src/client/chat/render-entry.ts'

function reference(key: string): NodeReference {
  return { kind: 'node', key: key as NodeKey }
}

function groupedView(
  members: readonly NodeReference[] | undefined,
  entries: readonly RenderEntry[],
): ConversationGroupedView<ProcessGroupData> {
  return {
    entries,
    groupSource: (key: GroupKey) => ({
      getSnapshot: (): GroupSnapshot<ProcessGroupData> | undefined => members === undefined
        ? undefined
        : { key, data: {} as unknown as ProcessGroupData, members },
      subscribe: () => () => {},
    }),
  }
}

describe('maskChatEntries', () => {
  it('keeps a group whose snapshot has not published yet instead of dropping its members', () => {
    const entry: RenderEntry = { kind: 'group', key: 'group:1' as GroupKey }
    expect(maskChatEntries(groupedView(undefined, [entry]), new Set(['a']))).toEqual([entry])
  })

  it('drops only the members a revert range hides', () => {
    const entry: RenderEntry = { kind: 'group', key: 'group:1' as GroupKey }
    const [masked] = maskChatEntries(
      groupedView([reference('a'), reference('b')], [entry]),
      new Set(['a']),
    )
    expect(masked).toEqual({ ...entry, visibleMembers: [reference('a')] })
  })

  it('keeps a fully visible group as its original reference and hides a fully masked one', () => {
    const entry: RenderEntry = { kind: 'group', key: 'group:1' as GroupKey }
    expect(maskChatEntries(groupedView([reference('a')], [entry]), new Set(['a']))).toEqual([entry])
    expect(maskChatEntries(groupedView([reference('a')], [entry]), new Set(['b']))).toEqual([])
  })
})

describe('isMountedAtTranscriptTail', () => {
  const entries: readonly RenderEntry[] = ['a', 'b', 'c', 'd'].map(key => reference(key))

  it('is true for the plain list and for a window that reaches the tail', () => {
    expect(isMountedAtTranscriptTail(entries, entries)).toBe(true)
    expect(isMountedAtTranscriptTail(entries, entries.slice(2))).toBe(true)
    expect(isMountedAtTranscriptTail([], [])).toBe(true)
  })

  it('is false for a window scrolled away from the tail', () => {
    expect(isMountedAtTranscriptTail(entries, entries.slice(0, 2))).toBe(false)
    expect(isMountedAtTranscriptTail(entries, [])).toBe(false)
  })
})
