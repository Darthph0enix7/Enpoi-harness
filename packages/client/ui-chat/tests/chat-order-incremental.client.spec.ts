/**
 * UI-04: the Chat transcript order is maintained incrementally. The full sort
 * (`orderedVisibleChatNodes`) stays the exact oracle: every mixed sequence of
 * appends, splits, visibility flips, control changes and structural rewrites
 * must publish the same key order it would, and appends must not re-sort.
 */
import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import type { ChatConversationViewNode } from '../src/client/contract/chat-nodes.ts'
import type { ChatGroupTree } from '../src/client/contract/group-tree.ts'
import type { ConversationTimelineSnapshot, StepLocation, TurnLocation } from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  ChatSnapshotBuilder, orderedVisibleChatNodes,
} from '../src/client/conversation-nodes/chat-snapshot-builder.ts'

type Kind = 'user' | 'context' | 'turn-tail' | 'turn-process' | 'assistant-step' | 'command'
type Where = 'turn' | 'step' | 'session'

interface NodeSpec {
  readonly key: string
  readonly kind: Kind
  readonly where: Where
  readonly turn: number
  readonly step: number
  readonly anchorSeq: number
  readonly startSeq: number | undefined
  readonly groupTree: ChatGroupTree | undefined
  readonly visibility: 'visible' | 'hidden'
  readonly controlAnchorSeq: number
}

const DATA_STORE = {
  get: () => undefined,
  source: () => ({ getSnapshot: () => undefined, subscribe: () => () => {} }),
}

function turn(index: number, startSeq: number | undefined): TurnLocation {
  const start = startSeq === undefined ? undefined : { type: 'turn/start', seq: startSeq, time: 0, data: {} }
  return {
    turn: index,
    start: start as unknown as TurnLocation['start'],
    end: undefined,
    status: 'closed',
    active: true,
    steps: [],
    data: DATA_STORE as unknown as TurnLocation['data'],
  } as TurnLocation
}

function step(index: number, stepIndex: number): StepLocation {
  return {
    turn: index,
    step: stepIndex,
    start: undefined,
    end: undefined,
    status: 'closed',
    data: DATA_STORE as unknown as StepLocation['data'],
  }
}

function dataOf(spec: NodeSpec): unknown {
  switch (spec.kind) {
    case 'user':
      return {
        kind: 'user', messageId: `message:${spec.key}`, seq: spec.anchorSeq, time: 0,
        content: [{ type: 'text', text: spec.key }], source: null,
      }
    case 'context':
      return { seq: spec.anchorSeq, source: null }
    case 'command':
      return { name: 'show', args: null, outcome: null }
    case 'turn-process':
      return { turn: spec.turn, controlAnchorSeq: spec.controlAnchorSeq }
    case 'assistant-step':
      return { status: 'settled', turn: spec.turn, step: spec.step, blocks: [], time: 0 }
    case 'turn-tail':
      return { turn: spec.turn, seq: spec.anchorSeq, time: 0, closing: null, branchUnavailable: false }
  }
}

function node(spec: NodeSpec): ChatConversationViewNode {
  const owner = turn(spec.turn, spec.startSeq)
  const location = spec.where === 'session'
    ? { kind: 'session' as const }
    : spec.where === 'step'
      ? { kind: 'step' as const, turn: owner, step: step(spec.turn, spec.step) }
      : { kind: 'turn' as const, turn: owner }
  return {
    key: spec.key,
    id: spec.key,
    kind: spec.kind,
    target: 'chat',
    anchorSeq: spec.anchorSeq,
    location,
    visibility: spec.visibility,
    ...spec.groupTree === undefined ? {} : { groupTree: spec.groupTree },
    data: dataOf(spec),
  } as unknown as ChatConversationViewNode
}

const TURN_NUMBERS = [1, 2, 3, 4] as const
const TIMELINE: ConversationTimelineSnapshot = {
  turnOrder: [...TURN_NUMBERS],
  turns: new Map(TURN_NUMBERS.map(index => [index, turn(index, undefined)])),
}

const groupTreeArb = fc.constantFrom<ChatGroupTree | undefined>(
  undefined, 'exchange', 'input', 'turn', 'process',
)

const specArb: fc.Arbitrary<NodeSpec> = fc.record({
  key: fc.integer({ min: 0, max: 11 }).map(value => `node:${String(value)}`),
  kind: fc.constantFrom<Kind>('user', 'context', 'turn-tail', 'turn-process', 'assistant-step', 'command'),
  where: fc.constantFrom<Where>('turn', 'step', 'session'),
  turn: fc.constantFrom(...TURN_NUMBERS),
  step: fc.integer({ min: 0, max: 2 }),
  anchorSeq: fc.integer({ min: 1, max: 24 }),
  startSeq: fc.option(fc.integer({ min: 1, max: 24 }), { nil: undefined }),
  groupTree: groupTreeArb,
  visibility: fc.constantFrom<'visible' | 'hidden'>('visible', 'visible', 'visible', 'hidden'),
  controlAnchorSeq: fc.integer({ min: 1, max: 24 }),
})

const opArb = fc.record({
  replace: fc.boolean(),
  specs: fc.uniqueArray(specArb, { maxLength: 5, selector: spec => spec.key }),
})

function expectedOrder(nodes: ReadonlyMap<string, ChatConversationViewNode>): string[] {
  return orderedVisibleChatNodes([...nodes.values()]).map(entry => entry.key)
}

describe('incremental Chat transcript order', () => {
  it('matches the full-sort oracle over mixed apply/replace sequences', () => {
    fc.assert(fc.property(fc.array(opArb, { minLength: 1, maxLength: 24 }), (ops) => {
      const builder = new ChatSnapshotBuilder()
      const resident = new Map<string, ChatConversationViewNode>()
      let snapshot = builder.replace({ nodes: [], timeline: TIMELINE })
      for (const op of ops) {
        const nodes = op.specs.map(node)
        if (op.replace) {
          resident.clear()
          for (const entry of nodes) resident.set(entry.key, entry)
          snapshot = builder.replace({ nodes, timeline: TIMELINE })
        } else {
          for (const entry of nodes) resident.set(entry.key, entry)
          snapshot = builder.apply({ upserts: nodes, timeline: TIMELINE })
        }
        expect(snapshot.order).toEqual(expectedOrder(resident))
      }
    }), { numRuns: 400 })
  })

  it('keeps every retained row key in place on an append', () => {
    const builder = new ChatSnapshotBuilder()
    let snapshot = builder.replace({ nodes: [], timeline: TIMELINE })
    const order: string[] = []
    for (let index = 1; index <= 60; index += 1) {
      const spec: NodeSpec = {
        key: `row:${String(index)}`, kind: 'assistant-step', where: 'step', turn: 1, step: index,
        anchorSeq: index, startSeq: undefined, groupTree: undefined,
        visibility: 'visible', controlAnchorSeq: 1,
      }
      snapshot = builder.apply({ upserts: [node(spec)], timeline: TIMELINE })
      order.push(spec.key)
      expect(snapshot.order).toEqual(order)
    }
  })

  it('places a late control and a back-dated node exactly where the full sort does', () => {
    const base: NodeSpec[] = [
      {
        key: 'question', kind: 'user', where: 'turn', turn: 1, step: 0, anchorSeq: 5,
        startSeq: 5, groupTree: 'input', visibility: 'visible', controlAnchorSeq: 5,
      },
      {
        key: 'answer', kind: 'assistant-step', where: 'step', turn: 1, step: 1, anchorSeq: 6,
        startSeq: 5, groupTree: undefined, visibility: 'visible', controlAnchorSeq: 5,
      },
    ]
    const builder = new ChatSnapshotBuilder()
    const resident = new Map(base.map(spec => [spec.key, node(spec)]))
    let snapshot = builder.replace({ nodes: [...resident.values()], timeline: TIMELINE })
    expect(snapshot.order).toEqual(expectedOrder(resident))
    const control: NodeSpec = {
      key: 'control', kind: 'turn-process', where: 'turn', turn: 1, step: 0, anchorSeq: 0.9,
      startSeq: 5, groupTree: 'turn', visibility: 'visible', controlAnchorSeq: 5,
    }
    resident.set(control.key, node(control))
    snapshot = builder.apply({ upserts: [node(control)], timeline: TIMELINE })
    expect(snapshot.order).toEqual(expectedOrder(resident))
    expect(snapshot.order).toContain('control')
    const backdated: NodeSpec = {
      key: 'backdated', kind: 'turn-tail', where: 'turn', turn: 1, step: 0, anchorSeq: 2,
      startSeq: 5, groupTree: 'turn', visibility: 'visible', controlAnchorSeq: 5,
    }
    resident.set(backdated.key, node(backdated))
    snapshot = builder.apply({ upserts: [node(backdated)], timeline: TIMELINE })
    expect(snapshot.order).toEqual(expectedOrder(resident))
    expect(snapshot.order[0]).toBe('backdated')
    const hidden: NodeSpec = {
      key: 'question', kind: 'user', where: 'turn', turn: 1, step: 0, anchorSeq: 5,
      startSeq: 5, groupTree: 'input', visibility: 'hidden', controlAnchorSeq: 5,
    }
    resident.set(hidden.key, node(hidden))
    snapshot = builder.apply({ upserts: [node(hidden)], timeline: TIMELINE })
    expect(snapshot.order).toEqual(expectedOrder(resident))
    expect(snapshot.order).not.toContain('question')
  })

  it('does not run the full sort on each streaming append', () => {
    const builder = new ChatSnapshotBuilder()
    const control: NodeSpec = {
      key: 'control', kind: 'turn-process', where: 'turn', turn: 1, step: 0,
      anchorSeq: 0.9, startSeq: 1, groupTree: 'turn', visibility: 'visible', controlAnchorSeq: 1,
    }
    let snapshot = builder.replace({ nodes: [node(control)], timeline: TIMELINE })
    const appended: ChatConversationViewNode[] = []
    for (let index = 1; index <= 5_000; index += 1) {
      appended.push(node({
        key: `step:${String(index)}`, kind: 'assistant-step', where: 'step', turn: 1, step: index,
        anchorSeq: index, startSeq: 1, groupTree: undefined, visibility: 'visible', controlAnchorSeq: 1,
      }))
    }
    // The only ordering comparator in this module is the `key.localeCompare`
    // tie-break, so counting it counts full-list sort comparisons. A single
    // full sort of these 5,000 already-ordered Nodes costs ~4,999 calls.
    const original = String.prototype.localeCompare
    let comparisons = 0
    String.prototype.localeCompare = function countingLocaleCompare(
      this: string, that: string, locales?: string | string[], options?: Intl.CollatorOptions,
    ): number {
      comparisons += 1
      return original.call(this, that, locales, options)
    }
    try {
      for (const entry of appended) snapshot = builder.apply({ upserts: [entry], timeline: TIMELINE })
    } finally {
      String.prototype.localeCompare = original
    }
    expect(snapshot.order.length).toBe(5_001)
    expect(comparisons).toBeLessThan(100)
    expect(builder.apply({ upserts: [], timeline: TIMELINE }).order).toBe(snapshot.order)
  }, 90_000)
})
