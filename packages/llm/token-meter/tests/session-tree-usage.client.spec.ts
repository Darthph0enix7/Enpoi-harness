import { describe, expect, it } from 'vitest'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import { sessionTreeUsage } from '../src/session-tree-usage.ts'

type SessionId = string
const ROOT = 'root'
const CHILD = 'child'
const GRAND = 'grand'
const OTHER = 'other'

function usage(uncachedInputTokens: number, outputTokens: number, cacheReadTokens = 0) {
  return { uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens: 0 }
}

function summary(id: SessionId, parentId?: SessionId, projectionValues: Record<string, unknown> = {}) {
  return {
    id,
    displayTitle: String(id),
    running: false,
    retainedBy: {},
    blank: false,
    updatedAt: 0,
    ...(parentId === undefined ? {} : { parentId, origin: 'subagent' as const }),
    ...(Object.keys(projectionValues).length === 0 ? {} : { projectionValues }),
  }
}

describe('sessionTreeUsage', () => {
  it('sums own and all descendant usage with per-child rows', () => {
    const state = {
      ids: [ROOT],
      byId: {
        [ROOT]: summary(ROOT, undefined, { tokenUsage: usage(10, 5, 20) }),
        [CHILD]: summary(CHILD, ROOT, { tokenUsage: usage(100, 50, 200) }),
        [GRAND]: summary(GRAND, CHILD, { tokenUsage: usage(1_000, 500, 2_000) }),
        [OTHER]: summary(OTHER, undefined, { tokenUsage: usage(9_999, 9_999) }),
      },
      phase: 'ready',
      projectionsBySession: {
        [ROOT]: {
          state: 'ready',
          error: null,
          values: {
            subagentCatalog: [{ id: CHILD, seq: SessionSeq(0), createdAt: 1, mode: 'continuable', label: 'worker' }],
          },
        },
      },
    }
    const tree = sessionTreeUsage(state, ROOT)
    expect(tree.own).toEqual(usage(10, 5, 20))
    expect(tree.total).toEqual({
      uncachedInputTokens: 1_110,
      outputTokens: 555,
      cacheReadTokens: 2_220,
      cacheWriteTokens: 0,
    })
    expect(tree.children).toEqual([
      { sessionId: CHILD, label: 'child', parentSessionId: ROOT, depth: 1, usage: usage(100, 50, 200) },
      { sessionId: GRAND, label: 'grand', parentSessionId: CHILD, depth: 2, usage: usage(1_000, 500, 2_000) },
    ])
  })

  it('returns own-only rows when no child catalog or descendant exists', () => {
    const state = {
      ids: [ROOT],
      byId: { [ROOT]: summary(ROOT, undefined, { tokenUsage: usage(3, 4) }) },
      phase: 'ready',
      projectionsBySession: {},
    }
    expect(sessionTreeUsage(state, ROOT)).toEqual({
      sessionId: ROOT,
      own: usage(3, 4),
      total: usage(3, 4),
      children: [],
    })
  })
})
