/** Stable React identities for the two grouping reference kinds. */
import { shallowEqual } from '@deepseek-ai/dsh-client-store'
import type { ConversationGroupedView, GroupKey, NodeReference, RenderEntry } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { ProcessGroupData } from '../contract/process-groups.ts'

/** A render reference keeps its projected key even when some group members are masked. */
export type ChatRenderEntry = NodeReference | {
  readonly kind: 'group'
  readonly key: GroupKey
  readonly visibleMembers?: readonly NodeReference[]
}

/**
 * Mask grouped references without moving visible members to different parents.
 * @param grouped - published Chat grouping.
 * @param visibleKeys - Chat order after applying the session's visibility mask.
 * @returns render entries with only partially visible groups carrying member overrides.
 */
export function maskChatEntries(
  grouped: ConversationGroupedView<ProcessGroupData>, visibleKeys: ReadonlySet<string>,
): readonly ChatRenderEntry[] {
  return grouped.entries.flatMap<ChatRenderEntry>((entry) => {
    if (entry.kind === 'node') return visibleKeys.has(entry.key) ? [entry] : []
    const members = grouped.groupSource(entry.key).getSnapshot()?.members
    if (members === undefined) return []
    const visibleMembers = members.filter(member => visibleKeys.has(member.key))
    if (visibleMembers.length === 0) return []
    return visibleMembers.length === members.length ? [entry] : [{ ...entry, visibleMembers }]
  })
}

/**
 * Keep the masked root list stable across content-only publications.
 * @param left - previously selected entries, if grouping was available.
 * @param right - newly selected entries, if grouping is available.
 * @returns whether the rendering positions and member overrides are unchanged.
 */
export function sameChatEntries(
  left: readonly ChatRenderEntry[] | undefined, right: readonly ChatRenderEntry[] | undefined,
): boolean {
  return left === right || (left !== undefined && right !== undefined && left.length === right.length
    && left.every((entry, index) => {
      const other = right[index]
      return entry === other || (entry.kind === 'group' && other?.kind === 'group'
        && entry.key === other.key && shallowEqual(entry.visibleMembers, other.visibleMembers))
    }))
}

/**
 * Identify a rendering position independently of presentation mode.
 * @param entry - mode-independent rendering reference.
 * @returns its collision-free React key.
 */
export function chatRenderKey(entry: RenderEntry): string {
  switch (entry.kind) {
    case 'node': return JSON.stringify(['node', entry.key, entry.groupPart ?? null])
    case 'group': return JSON.stringify(['group', entry.key])
    default: return assertNever(entry)
  }
}
