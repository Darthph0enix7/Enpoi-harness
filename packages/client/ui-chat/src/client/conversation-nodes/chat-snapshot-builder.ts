import type { Context } from '@deepseek-ai/cordis'
import { notifySubscribers, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type {
  ConversationLocation, ConversationNode, ConversationTimelineSnapshot, ConversationViewBuilder,
  ConversationViewDefinition, ConversationGroupInput, GroupNodePosition, NodeChange, NodeKey, PartialAssistant, RunningToolCall,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatConversationViewNode, ChatNode, ChatNodeDataMap, ChatNodeKind } from '../contract/chat-nodes.ts'
import { isRunningTool } from '../contract/chat-nodes.ts'
import { isVisibleChatNode } from '../contract/chat-visibility.ts'
import type {
  ChatLocationNodeIndex, ChatNodeProcessSource, ChatNodeSource, ChatNodeStore, ChatSnapshot,
  ChatTurnNavigationIndex, ChatTurnProcessPresentation, LegacyConversationSlice, TurnNavigationItem,
} from '../contract/snapshot.ts'
import { isAtOrOutside } from '../contract/group-tree.ts'
import { locationCoordinates } from './common.ts'
import { sessionRecallLabels, skillInvocationName } from './event-projection.ts'
import { GroupTreeSegments } from './group-tree-segments.ts'
import { sameTurnNavigationItem, turnNavigationItem } from './turn-navigation.ts'
import { ChatTurnProcessProjector } from './turn-process-presentation.ts'

const EMPTY_KEYS: readonly string[] = []
const EMPTY_TURNS: readonly number[] = []
const EMPTY_ITEMS: readonly TurnNavigationItem[] = []
const EMPTY_LIST: readonly never[] = []

function sameReferences<T>(left: readonly T[], right: readonly T[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function cachedSource<Key, Source>(
  sources: Map<Key, Source>,
  key: Key,
  create: () => Source,
): Source {
  let source = sources.get(key)
  if (source === undefined) {
    source = create()
    sources.set(key, source)
  }
  return source
}

/* jscpd:ignore-start -- Chat Node sources keep publication state inside the keyed Chat store. */
class MutableChatSource<Value> {
  private readonly listeners = new Set<() => void>()
  private published: Value

  /** @returns how many seats currently observe this source. */
  get listenerCount(): number {
    return this.listeners.size
  }

  constructor(
    private readonly read: () => Value,
    private readonly label: string,
  ) {
    this.published = read()
  }

  readonly getSnapshot = (): Value => this.read()

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  publish(): void {
    const next = this.getSnapshot()
    if (this.published === next) return
    this.published = next
    notifySubscribers(this.listeners, this.label)
  }
}
/* jscpd:ignore-end */

/** Membership is indexed on write; ordered arrays are materialized only for observed collections. */
class TurnKindNodes {
  private readonly nodes = new Map<string, ChatConversationViewNode>()
  private current: readonly unknown[] = EMPTY_LIST
  private dirty = false
  private observable: MutableChatSource<readonly unknown[]> | undefined

  source(): ObservableSnapshot<readonly unknown[]> {
    return this.observable ??= new MutableChatSource(() => this.read(), '[ui-chat] turn kind nodes')
  }

  set(node: ChatConversationViewNode): void {
    const previous = this.nodes.get(node.key)
    this.nodes.set(node.key, node)
    if (previous !== undefined && previous.data === node.data && previous.anchorSeq === node.anchorSeq) return
    this.dirty = true
  }

  delete(key: string): void {
    this.nodes.delete(key)
    this.dirty = true
  }

  publish(): void {
    this.observable?.publish()
  }

  private read(): readonly unknown[] {
    if (this.dirty) {
      this.current = [...this.nodes.values()].sort((a, b) => a.anchorSeq - b.anchorSeq).map(node => node.data)
      this.dirty = false
    }
    return this.current
  }
}

class MutableChatNodeStore implements ChatNodeStore {
  private readonly byKey = new Map<string, ChatConversationViewNode>()
  private readonly turnProcesses = new ChatTurnProcessProjector()
  private readonly sources = new Map<string, MutableChatSource<ChatConversationViewNode | undefined>>()
  private readonly processSources = new Map<string, MutableChatSource<ChatTurnProcessPresentation | undefined>>()
  private readonly bottomSources = new Map<string, MutableChatSource<boolean>>()
  /** Bottom membership: the latest loaded exchange. */
  private readonly exchanges = new GroupTreeSegments('exchange')
  private readonly dirtyKeys = new Set<string>()
  private readonly dirtyBottomKeys = new Set<string>()
  private readonly dirtyProcessKeys = new Set<string>()
  private readonly turnKinds = new Map<number, Map<string, TurnKindNodes>>()
  private readonly dirtyTurnKinds = new Set<TurnKindNodes>()
  private valuesCache: readonly ChatConversationViewNode[] = EMPTY_LIST
  private valuesDirty = false

  get(key: string): ChatConversationViewNode | undefined {
    return this.byKey.get(key)
  }

  source(key: string): ChatNodeSource {
    return cachedSource(this.sources, key, () => new MutableChatSource(
      () => this.get(key),
      `[ui-chat] node source ${key}`,
    ))
  }

  release(key: string): void {
    const source = this.sources.get(key)
    if (source !== undefined && source.listenerCount === 0) this.sources.delete(key)
    const process = this.processSources.get(key)
    if (process !== undefined && process.listenerCount === 0) this.processSources.delete(key)
    const bottom = this.bottomSources.get(key)
    if (bottom !== undefined && bottom.listenerCount === 0) this.bottomSources.delete(key)
  }

  bottomSource(key: string): ObservableSnapshot<boolean> {
    return cachedSource(this.bottomSources, key, () => new MutableChatSource(() => {
      const node = this.get(key) as ChatNode | undefined
      return node !== undefined && isVisibleChatNode(node)
        && this.exchanges.inLatest(locationCoordinates(node.location).turn)
    }, `[ui-chat] node bottom source ${key}`))
  }

  /**
   * Settle the latest exchange for the loaded Turns and mark the Nodes of
   * Turns that entered or left it.
   * @param turnOrder - loaded Turns in ascending timeline order.
   * @param locations - current Chat Location index.
   */
  settleBottom(turnOrder: readonly number[], locations: ChatLocationNodeIndex): void {
    for (const turn of this.exchanges.settle(turnOrder)) {
      for (const key of locations.getTurn(turn)) this.dirtyBottomKeys.add(key)
    }
  }

  turnDataSource<Kind extends ChatNodeKind>(turn: number, kind: Kind): ObservableSnapshot<readonly ChatNodeDataMap[Kind][]> {
    return this.turnKind(turn, kind).source() as ObservableSnapshot<readonly ChatNodeDataMap[Kind][]>
  }

  private turnKind(turn: number, kind: string): TurnKindNodes {
    const kinds = cachedSource(this.turnKinds, turn, () => new Map<string, TurnKindNodes>())
    return cachedSource(kinds, kind, () => new TurnKindNodes())
  }

  private updateTurnKind(previous: ChatConversationViewNode | undefined, next: ChatConversationViewNode | undefined): void {
    const before = previous === undefined ? undefined : locationCoordinates(previous.location).turn
    const after = next === undefined ? undefined : locationCoordinates(next.location).turn
    if (previous !== undefined && before !== undefined && (before !== after || previous.kind !== next?.kind)) {
      const collection = this.turnKind(before, previous.kind)
      collection.delete(previous.key)
      this.dirtyTurnKinds.add(collection)
    }
    if (next !== undefined && after !== undefined) {
      const collection = this.turnKind(after, next.kind)
      collection.set(next)
      this.dirtyTurnKinds.add(collection)
    }
  }

  processSource(key: string): ChatNodeProcessSource {
    return cachedSource(this.processSources, key, () => new MutableChatSource(
      () => this.process(key),
      `[ui-chat] node process source ${key}`,
    ))
  }

  process(key: string): ChatTurnProcessPresentation | undefined {
    return this.turnProcesses.get(this.get(key) as ChatNode | undefined)
  }

  values(): readonly ChatConversationViewNode[] {
    if (this.valuesDirty) {
      this.valuesCache = [...this.byKey.values()]
      this.valuesDirty = false
    }
    return this.valuesCache
  }

  replace(nodes: readonly ChatConversationViewNode[]): void {
    const previous = new Map(this.byKey)
    this.byKey.clear()
    for (const node of nodes) {
      this.byKey.set(node.key, node)
      if (previous.get(node.key) !== node) {
        this.updateTurnKind(previous.get(node.key), node)
        this.exchanges.track(previous.get(node.key), node)
        this.dirtyKeys.add(node.key)
        this.dirtyProcessKeys.add(node.key)
      }
      previous.delete(node.key)
    }
    for (const key of previous.keys()) {
      this.updateTurnKind(previous.get(key), undefined)
      this.exchanges.track(previous.get(key), undefined)
      this.dirtyKeys.add(key)
      this.dirtyProcessKeys.add(key)
    }
    this.valuesCache = [...this.byKey.values()]
    this.valuesDirty = false
  }

  upsert(nodes: readonly ChatConversationViewNode[]): void {
    let changed = false
    for (const node of nodes) {
      if (this.byKey.get(node.key) === node) continue
      this.updateTurnKind(this.byKey.get(node.key), node)
      this.exchanges.track(this.byKey.get(node.key), node)
      this.byKey.set(node.key, node)
      this.dirtyKeys.add(node.key)
      this.dirtyProcessKeys.add(node.key)
      changed = true
    }
    if (changed) this.valuesDirty = true
  }

  touchProcesses(turns: ReadonlySet<number>, locations: ChatLocationNodeIndex): void {
    for (const turn of turns) {
      for (const key of locations.getTurn(turn)) this.dirtyProcessKeys.add(key)
    }
  }

  replaceProcesses(order: readonly string[], locations: ChatLocationNodeIndex): void {
    this.touchProcesses(this.turnProcesses.replace(order, locations, this), locations)
  }

  updateProcesses(turns: ReadonlySet<number>, locations: ChatLocationNodeIndex): void {
    this.touchProcesses(this.turnProcesses.update(turns, locations, this), locations)
  }

  publish(): void {
    const dirty = [...this.dirtyKeys]
    const dirtyBottom = new Set([...this.dirtyBottomKeys, ...dirty])
    const dirtyProcesses = [...this.dirtyProcessKeys]
    const dirtyTurnKinds = [...this.dirtyTurnKinds]
    this.dirtyKeys.clear()
    this.dirtyBottomKeys.clear()
    this.dirtyProcessKeys.clear()
    this.dirtyTurnKinds.clear()
    for (const key of dirty) this.sources.get(key)?.publish()
    for (const key of dirtyBottom) this.bottomSources.get(key)?.publish()
    for (const key of dirtyProcesses) this.processSources.get(key)?.publish()
    for (const collection of dirtyTurnKinds) collection.publish()
  }
}

class MutableChatLocationIndex implements ChatLocationNodeIndex {
  private turns = new Map<number, readonly string[]>()
  private steps = new Map<string, readonly string[]>()
  private positions = new Map<string, GroupNodePosition>()

  getTurn(turn: number): readonly string[] {
    return this.turns.get(turn) ?? EMPTY_KEYS
  }

  getStep(turn: number, step: number): readonly string[] {
    return this.steps.get(stepKey(turn, step)) ?? EMPTY_KEYS
  }

  getPosition(key: string): GroupNodePosition | undefined {
    return this.positions.get(key)
  }

  rebuild(order: readonly string[], store: ChatNodeStore): readonly number[] {
    const turns = new Map<number, string[]>()
    const steps = new Map<string, string[]>()
    const positions = new Map<string, GroupNodePosition>()
    const changedTurns = new Set<number>()
    for (const [index, key] of order.entries()) {
      const location = store.get(key)?.location
      if (location === undefined) continue
      const coordinates = locationCoordinates(location)
      const previous = this.positions.get(key)
      const position: GroupNodePosition = {
        turn: coordinates.turn,
        previous: order[index - 1] as NodeKey | undefined,
        next: order[index + 1] as NodeKey | undefined,
      }
      const unchanged = previous !== undefined && previous.turn === position.turn
        && previous.previous === position.previous && previous.next === position.next
      positions.set(key, unchanged ? previous : position)
      if (!unchanged) {
        if (previous?.turn !== undefined) changedTurns.add(previous.turn)
        if (position.turn !== undefined) changedTurns.add(position.turn)
      }
      if (coordinates.turn === undefined) continue
      const turnKeys = turns.get(coordinates.turn) ?? []
      turnKeys.push(key)
      turns.set(coordinates.turn, turnKeys)
      if (coordinates.step === undefined) continue
      const step = stepKey(coordinates.turn, coordinates.step)
      const stepKeys = steps.get(step) ?? []
      stepKeys.push(key)
      steps.set(step, stepKeys)
    }
    for (const [key, position] of this.positions) {
      if (!positions.has(key) && position.turn !== undefined) changedTurns.add(position.turn)
    }
    this.positions = positions
    this.turns = updateIndex(this.turns, turns)
    this.steps = updateIndex(this.steps, steps)
    return [...changedTurns]
  }

  /** Invalidate aggregate readers when member data changes without moving. */
  touch(nodes: readonly ChatConversationViewNode[]): void {
    const turns = new Set<number>()
    const steps = new Set<string>()
    for (const node of nodes) {
      const coordinates = locationCoordinates(node.location)
      if (coordinates.turn === undefined || !this.turns.get(coordinates.turn)?.includes(node.key)) continue
      turns.add(coordinates.turn)
      if (coordinates.step !== undefined) steps.add(stepKey(coordinates.turn, coordinates.step))
    }
    for (const turn of turns) {
      const keys = this.turns.get(turn)
      if (keys === undefined) continue
      this.turns.set(turn, [...keys])
    }
    for (const step of steps) {
      const keys = this.steps.get(step)
      if (keys === undefined) continue
      this.steps.set(step, [...keys])
    }
  }
}

function updateIndex<Key>(
  previous: ReadonlyMap<Key, readonly string[]>,
  nextMutable: ReadonlyMap<Key, string[]>,
): Map<Key, readonly string[]> {
  const next = new Map<Key, readonly string[]>()
  const keys = new Set([...previous.keys(), ...nextMutable.keys()])
  for (const key of keys) {
    const before = previous.get(key) ?? EMPTY_KEYS
    const candidate = nextMutable.get(key) ?? EMPTY_KEYS
    const value = sameReferences(before, candidate) ? before : candidate
    if (candidate.length > 0) next.set(key, value)
  }
  return next
}

/**
 * Loaded-Turn rail projection accumulated alongside the node store: a
 * structural change re-derives the Turn set, a content-only upsert re-derives
 * only the Turns whose nodes moved, and the published array keeps its identity
 * until an item actually changes. Renderers therefore consume final Turn data
 * instead of scanning the loaded window per frame.
 */
class MutableTurnNavigationIndex implements ChatTurnNavigationIndex {
  private current: readonly TurnNavigationItem[] = EMPTY_ITEMS
  private byTurn = new Map<number, TurnNavigationItem>()

  items(): readonly TurnNavigationItem[] {
    return this.current
  }

  /** Re-derive the whole Turn set; runs only when the loaded structure moves. */
  rebuild(
    timeline: ConversationTimelineSnapshot,
    locations: ChatLocationNodeIndex,
    nodes: ChatNodeStore,
  ): void {
    const next: TurnNavigationItem[] = []
    const byTurn = new Map<number, TurnNavigationItem>()
    for (const turn of timeline.turnOrder) {
      const derived = turnNavigationItem(turn, locations, nodes)
      if (derived === undefined) continue
      const previous = this.byTurn.get(turn)
      const item = previous !== undefined && sameTurnNavigationItem(previous, derived) ? previous : derived
      next.push(item)
      byTurn.set(turn, item)
    }
    this.byTurn = byTurn
    const unchanged = next.length === this.current.length
      && next.every((item, index) => item === this.current[index])
    if (!unchanged) this.current = next
  }

  /** Re-derive only the Turns a content-only upsert touched. */
  touch(
    turns: ReadonlySet<number>,
    locations: ChatLocationNodeIndex,
    nodes: ChatNodeStore,
  ): void {
    if (turns.size === 0) return
    const next = this.current.map((item) => {
      if (!turns.has(item.turn)) return item
      const derived = turnNavigationItem(item.turn, locations, nodes)
      if (derived === undefined || sameTurnNavigationItem(item, derived)) return item
      this.byTurn.set(item.turn, derived)
      return derived
    })
    if (next.some((item, index) => item !== this.current[index])) this.current = next
  }
}

function stepKey(turn: number, step: number): string {
  return `${turn}:${step}`
}

function locationTurnStatus(location: ConversationLocation): string | undefined {
  return location.kind === 'turn' || location.kind === 'step' ? location.turn.status : undefined
}

function processPresentationInputChanged(
  previous: ChatNode | undefined,
  next: ChatNode,
  structural: boolean,
): boolean {
  if (structural || previous === undefined) return true
  if (locationTurnStatus(previous.location) !== locationTurnStatus(next.location)) return true
  if (previous.kind === 'turn-process' && next.kind === 'turn-process') {
    return previous.data !== next.data
  }
  return previous.kind === 'assistant-step'
    && next.kind === 'assistant-step'
    && previous.data.step !== next.data.step
}

interface TurnProcessPresentation {
  readonly control?: ChatNode<'turn-process'>
  readonly openingInputAnchor?: number
  readonly earliestProcessAnchor?: number
}

function turnProcessPresentations(
  nodes: readonly ChatConversationViewNode[],
): ReadonlyMap<number, TurnProcessPresentation> {
  const presentations = new Map<number, TurnProcessPresentation>()
  for (const raw of nodes) {
    const node = raw as ChatNode
    if (node.kind === 'turn-process') {
      presentations.set(node.data.turn, { ...presentations.get(node.data.turn), control: node })
    }
  }
  for (const raw of nodes) {
    const node = raw as ChatNode
    const location = node.location
    if (location.kind !== 'turn' && location.kind !== 'step') continue
    const current: TurnProcessPresentation = presentations.get(location.turn.turn) ?? {}
    const controlAnchor = current.control?.data.controlAnchorSeq
    if (isAtOrOutside(node, 'input')
      && controlAnchor !== undefined
      && (controlAnchor === location.turn.start?.seq || node.anchorSeq < controlAnchor)) {
      presentations.set(location.turn.turn, {
        ...current,
        openingInputAnchor: Math.max(current.openingInputAnchor ?? node.anchorSeq, node.anchorSeq),
      })
      continue
    }
    if (isAtOrOutside(node, 'turn')) continue
    presentations.set(location.turn.turn, {
      ...current,
      earliestProcessAnchor: Math.min(current.earliestProcessAnchor ?? node.anchorSeq, node.anchorSeq),
    })
  }
  return presentations
}

interface PresentationPosition {
  readonly anchor: number
  readonly rank: number
  readonly originalAnchor: number
}

function presentationPosition(
  raw: ChatConversationViewNode,
  presentations: ReadonlyMap<number, TurnProcessPresentation>,
): PresentationPosition {
  const node = raw as ChatNode
  const location = node.location
  if (location.kind !== 'turn' && location.kind !== 'step') {
    return { anchor: node.anchorSeq, rank: 0, originalAnchor: node.anchorSeq }
  }
  const presentation = presentations.get(location.turn.turn)
  if (presentation === undefined) {
    return { anchor: node.anchorSeq, rank: 0, originalAnchor: node.anchorSeq }
  }
  const openingInputAnchor = presentation.openingInputAnchor
  if (openingInputAnchor !== undefined
    && node.anchorSeq < openingInputAnchor
    && !isAtOrOutside(node, 'turn')) {
    return { anchor: openingInputAnchor, rank: 2, originalAnchor: node.anchorSeq }
  }
  if (presentation.control !== undefined && node.key === presentation.control.key) {
    return openingInputAnchor === undefined
      ? {
        anchor: presentation.earliestProcessAnchor ?? node.anchorSeq,
        rank: -1,
        originalAnchor: node.anchorSeq,
      }
      : { anchor: openingInputAnchor, rank: 1, originalAnchor: node.anchorSeq }
  }
  return { anchor: node.anchorSeq, rank: 0, originalAnchor: node.anchorSeq }
}

/**
 * Order visible Chat Nodes without changing existing relative order as process
 * eligibility changes. Opening input precedes process candidates, while
 * each synthetic process control sits between them.
 * @param nodes - currently materialized Chat Nodes.
 * @returns visible Nodes in presentation order.
 */
export function orderedVisibleChatNodes(
  nodes: readonly ChatConversationViewNode[],
): ChatConversationViewNode[] {
  const visible = nodes.filter(node => isVisibleChatNode(node as ChatNode))
  const presentations = turnProcessPresentations(visible)
  return visible.sort((left, right) => {
    const leftPosition = presentationPosition(left, presentations)
    const rightPosition = presentationPosition(right, presentations)
    return leftPosition.anchor - rightPosition.anchor
      || leftPosition.rank - rightPosition.rank
      || leftPosition.originalAnchor - rightPosition.originalAnchor
      || left.key.localeCompare(right.key)
  })
}

/** Compare two presentation positions, then the Node key. */
function comparePositions(
  left: PresentationPosition,
  leftKey: string,
  right: PresentationPosition,
  rightKey: string,
): number {
  return left.anchor - right.anchor
    || left.rank - right.rank
    || left.originalAnchor - right.originalAnchor
    || leftKey.localeCompare(rightKey)
}

function samePosition(left: PresentationPosition, right: PresentationPosition): boolean {
  return left.anchor === right.anchor
    && left.rank === right.rank
    && left.originalAnchor === right.originalAnchor
}

/**
 * Ordering-relevant identity of one visible Node: every Node property
 * `orderedVisibleChatNodes` reads through `turnProcessPresentations` and
 * `presentationPosition`. A content-only publication leaves it unchanged.
 */
function orderSignature(node: ChatConversationViewNode): string {
  const candidate = node as ChatNode
  const location = node.location
  const coordinates = locationCoordinates(location)
  const startSeq = location.kind === 'turn' || location.kind === 'step'
    ? location.turn.start?.seq
    : undefined
  const control = candidate.kind === 'turn-process'
    ? `${String(candidate.data.turn)}:${String(candidate.data.controlAnchorSeq)}`
    : ''
  return `${node.anchorSeq}\u0000${candidate.kind}\u0000${node.groupTree ?? ''}\u0000${location.kind}`
    + `\u0000${coordinates.turn ?? ''}\u0000${coordinates.step ?? ''}\u0000${startSeq ?? ''}\u0000${control}`
}

/** The Turn whose opening/process placement a Node joins, if it has one. */
function anchorTurnOf(node: ChatConversationViewNode): number | undefined {
  const location = node.location
  return location.kind === 'turn' || location.kind === 'step' ? location.turn.turn : undefined
}

/** The Turn whose process control a synthetic control Node owns, if it is one. */
function controlTurnOf(node: ChatConversationViewNode): number | undefined {
  const candidate = node as ChatNode
  return candidate.kind === 'turn-process' ? candidate.data.turn : undefined
}

function samePresentation(
  left: TurnProcessPresentation | undefined,
  right: TurnProcessPresentation | undefined,
): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  return left.control?.key === right.control?.key
    && left.openingInputAnchor === right.openingInputAnchor
    && left.earliestProcessAnchor === right.earliestProcessAnchor
}

function makePresentation(
  control: ChatNode<'turn-process'> | undefined,
  openingInputAnchor: number | undefined,
  earliestProcessAnchor: number | undefined,
): TurnProcessPresentation {
  return {
    ...control !== undefined ? { control } : {},
    ...openingInputAnchor !== undefined ? { openingInputAnchor } : {},
    ...earliestProcessAnchor !== undefined ? { earliestProcessAnchor } : {},
  }
}

function isEmptyPresentation(presentation: TurnProcessPresentation): boolean {
  return presentation.control === undefined
    && presentation.openingInputAnchor === undefined
    && presentation.earliestProcessAnchor === undefined
}

function addMember(members: Map<number, Set<string>>, turn: number, key: string): void {
  let set = members.get(turn)
  if (set === undefined) {
    set = new Set()
    members.set(turn, set)
  }
  set.add(key)
}

function removeMember(members: Map<number, Set<string>>, turn: number, key: string): void {
  const set = members.get(turn)
  if (set === undefined) return
  set.delete(key)
  if (set.size === 0) members.delete(turn)
}

interface OrderChange {
  readonly key: string
  readonly previous?: PresentationPosition
  readonly next?: PresentationPosition
}

/**
 * Visible Chat presentation order maintained incrementally.
 *
 * `orderedVisibleChatNodes` is a pure full sort: filtering, the per-Turn
 * process presentation, and a comparison over the whole list. Running it on
 * every structural append is quadratic over a long transcript. This keeps the
 * same order incrementally:
 *
 * - every visible Node carries its order signature and presentation position;
 * - per-Turn presentation aggregates (control Node, opening-input anchor,
 *   earliest process anchor) are refreshed only for Turns an upsert touches;
 * - a monotone append updates the aggregate directly (max/min), so the common
 *   streaming append costs one position lookup and a binary-search splice;
 * - any real reordering re-sorts only the contiguous span whose old or new
 *   anchor lies between the changed positions (and only then).
 *
 * `replace` (history reload, branch adoption, revert) still performs the full
 * sort, which is the structural rewrite case.
 */
class IncrementalVisibleOrder {
  private current: readonly string[] = EMPTY_KEYS
  private readonly visible = new Map<string, ChatConversationViewNode>()
  private readonly signatures = new Map<string, string>()
  /** Store insertion rank, the tie-breaker the full sort uses for a control Node. */
  private readonly ordinals = new Map<string, number>()
  private readonly positions = new Map<string, PresentationPosition>()
  private readonly anchorMembers = new Map<number, Set<string>>()
  private readonly controlMembers = new Map<number, Set<string>>()
  private readonly presentations = new Map<number, TurnProcessPresentation>()
  private nextOrdinal = 0

  /** @returns the current visible order; identity is stable while it does not move. */
  keys(): readonly string[] {
    return this.current
  }

  /** Rebuild from a complete Node set (the structural-rewrite path). */
  reset(nodes: readonly ChatConversationViewNode[]): readonly string[] {
    this.visible.clear()
    this.signatures.clear()
    this.ordinals.clear()
    this.positions.clear()
    this.anchorMembers.clear()
    this.controlMembers.clear()
    this.presentations.clear()
    this.nextOrdinal = 0
    const visibleNodes: ChatConversationViewNode[] = []
    for (const node of nodes) {
      // Ordinals mirror the store's key insertion order, the full sort's
      // tie-break for competing control Nodes, even while a node is hidden.
      this.assignOrdinal(node.key)
      if (!isVisibleChatNode(node as ChatNode)) continue
      this.attach(node)
      visibleNodes.push(node)
    }
    const presentations = turnProcessPresentations(visibleNodes)
    this.presentations.clear()
    for (const [turn, presentation] of presentations) this.presentations.set(turn, presentation)
    const order = orderedVisibleChatNodes(visibleNodes).map(node => node.key)
    for (const node of visibleNodes) {
      this.positions.set(node.key, presentationPosition(node, this.presentations))
    }
    this.current = order
    return order
  }

  /**
   * Fold one upsert batch into the visible order.
   * @param nodes - the Nodes the builder just installed in its store.
   * @returns whether the published order identity moved.
   */
  update(nodes: readonly ChatConversationViewNode[]): boolean {
    if (nodes.length === 0) return false
    const rescanTurns = new Set<number>()
    const aggregateTurns = new Set<number>()
    const removed = new Set<string>()
    let mutated = false
    for (const node of nodes) {
      const key = node.key
      this.assignOrdinal(key)
      const previous = this.visible.get(key)
      const visibleNow = isVisibleChatNode(node as ChatNode)
      if (previous === undefined && !visibleNow) continue
      const previousSignature = previous === undefined ? undefined : this.signatures.get(key)
      const nextSignature = visibleNow ? orderSignature(node) : undefined
      if (previousSignature === nextSignature) continue
      mutated = true
      if (previous === undefined) {
        // A pure addition can only widen the Turn aggregate, so max/min move
        // without rescanning the Turn.
        this.attach(node)
        const controlTurn = controlTurnOf(node)
        if (controlTurn !== undefined) {
          // A new control changes the gating of every member's placement.
          rescanTurns.add(controlTurn)
          const anchorTurn = anchorTurnOf(node)
          if (anchorTurn !== undefined) rescanTurns.add(anchorTurn)
        } else {
          const turn = this.bumpAggregate(node)
          if (turn !== undefined) aggregateTurns.add(turn)
        }
        continue
      }
      this.detach(previous, rescanTurns)
      if (visibleNow) this.attach(node, rescanTurns)
      else removed.add(key)
    }
    if (!mutated) return false

    const recomputed = new Set<number>([...aggregateTurns])
    for (const turn of rescanTurns) {
      if (this.recomputePresentation(turn)) recomputed.add(turn)
    }

    const candidates = new Set<string>()
    for (const turn of recomputed) {
      for (const key of this.anchorMembers.get(turn) ?? EMPTY_KEYS) candidates.add(key)
    }
    for (const node of nodes) {
      if (this.visible.has(node.key)) candidates.add(node.key)
    }
    const changes: OrderChange[] = []
    for (const key of candidates) {
      const node = this.visible.get(key)
      if (node === undefined) continue
      const next = presentationPosition(node, this.presentations)
      const previous = this.positions.get(key)
      if (previous === undefined) changes.push({ key, next })
      else if (!samePosition(previous, next)) changes.push({ key, previous, next })
    }
    for (const key of removed) {
      const previous = this.positions.get(key)
      if (previous !== undefined) changes.push({ key, previous })
    }
    if (changes.length === 0) return false

    let low = Infinity
    let high = -Infinity
    const changedPositions = new Map<string, PresentationPosition>()
    for (const change of changes) {
      if (change.previous !== undefined) {
        if (change.previous.anchor < low) low = change.previous.anchor
        if (change.previous.anchor > high) high = change.previous.anchor
      }
      if (change.next !== undefined) {
        if (change.next.anchor < low) low = change.next.anchor
        if (change.next.anchor > high) high = change.next.anchor
        changedPositions.set(change.key, change.next)
      }
    }
    const start = this.lowerBound(low)
    const end = this.upperBound(high)
    const span: string[] = []
    for (let index = start; index < end; index += 1) {
      const key = this.current[index]
      if (key === undefined || removed.has(key)) continue
      span.push(key)
    }
    for (const change of changes) {
      if (change.previous === undefined && change.next !== undefined) span.push(change.key)
    }
    const positionOf = (key: string): PresentationPosition => {
      const position = changedPositions.get(key) ?? this.positions.get(key)
      // Every ordered key had a stored position before this update.
      if (position === undefined) throw new Error(`chat order lost the position of "${key}"`)
      return position
    }
    span.sort((left, right) => comparePositions(
      positionOf(left), left, positionOf(right), right,
    ))
    const previousOrder = this.current
    const nextOrder = [...this.current.slice(0, start), ...span, ...this.current.slice(end)]
    if (!sameReferences(nextOrder, previousOrder)) this.current = nextOrder
    for (const [key, position] of changedPositions) this.positions.set(key, position)
    for (const key of removed) this.positions.delete(key)
    return this.current !== previousOrder
  }

  private assignOrdinal(key: string): void {
    if (this.ordinals.has(key)) return
    this.ordinals.set(key, this.nextOrdinal)
    this.nextOrdinal += 1
  }

  private attach(node: ChatConversationViewNode, affected?: Set<number>): void {
    const key = node.key
    this.visible.set(key, node)
    this.signatures.set(key, orderSignature(node))
    this.assignOrdinal(key)
    const anchorTurn = anchorTurnOf(node)
    if (anchorTurn !== undefined) {
      addMember(this.anchorMembers, anchorTurn, key)
      affected?.add(anchorTurn)
    }
    const controlTurn = controlTurnOf(node)
    if (controlTurn !== undefined) {
      addMember(this.controlMembers, controlTurn, key)
      affected?.add(controlTurn)
    }
  }

  private detach(node: ChatConversationViewNode, affected: Set<number>): void {
    const key = node.key
    this.visible.delete(key)
    this.signatures.delete(key)
    const anchorTurn = anchorTurnOf(node)
    if (anchorTurn !== undefined) {
      removeMember(this.anchorMembers, anchorTurn, key)
      affected.add(anchorTurn)
    }
    const controlTurn = controlTurnOf(node)
    if (controlTurn !== undefined) {
      removeMember(this.controlMembers, controlTurn, key)
      affected.add(controlTurn)
    }
  }

  /** Fold one added Node into its Turn presentation without a member scan. */
  private bumpAggregate(node: ChatConversationViewNode): number | undefined {
    const turn = anchorTurnOf(node)
    if (turn === undefined) return undefined
    const location = node.location
    if (location.kind !== 'turn' && location.kind !== 'step') return undefined
    const presentation = this.presentations.get(turn)
    const controlAnchor = presentation?.control?.data.controlAnchorSeq
    if (isAtOrOutside(node as ChatNode, 'input') && controlAnchor !== undefined
      && (controlAnchor === location.turn.start?.seq || node.anchorSeq < controlAnchor)) {
      const openingInputAnchor = Math.max(presentation?.openingInputAnchor ?? node.anchorSeq, node.anchorSeq)
      if (openingInputAnchor === presentation?.openingInputAnchor) return undefined
      this.presentations.set(turn, makePresentation(
        presentation?.control, openingInputAnchor, presentation?.earliestProcessAnchor,
      ))
      return turn
    }
    if (isAtOrOutside(node as ChatNode, 'turn')) return undefined
    const earliestProcessAnchor = Math.min(presentation?.earliestProcessAnchor ?? node.anchorSeq, node.anchorSeq)
    if (earliestProcessAnchor === presentation?.earliestProcessAnchor) return undefined
    this.presentations.set(turn, makePresentation(
      presentation?.control, presentation?.openingInputAnchor, earliestProcessAnchor,
    ))
    return turn
  }

  /** Recompute one Turn's presentation from its members; @returns whether it moved. */
  private recomputePresentation(turn: number): boolean {
    const previous = this.presentations.get(turn)
    const control = this.controlFor(turn)
    const controlAnchor = control?.data.controlAnchorSeq
    let openingInputAnchor: number | undefined
    let earliestProcessAnchor: number | undefined
    for (const key of this.anchorMembers.get(turn) ?? EMPTY_KEYS) {
      const node = this.visible.get(key) as ChatNode | undefined
      if (node === undefined) continue
      const location = node.location
      if (location.kind !== 'turn' && location.kind !== 'step') continue
      if (isAtOrOutside(node, 'input') && controlAnchor !== undefined
        && (controlAnchor === location.turn.start?.seq || node.anchorSeq < controlAnchor)) {
        openingInputAnchor = Math.max(openingInputAnchor ?? node.anchorSeq, node.anchorSeq)
        continue
      }
      if (isAtOrOutside(node, 'turn')) continue
      earliestProcessAnchor = Math.min(earliestProcessAnchor ?? node.anchorSeq, node.anchorSeq)
    }
    const next = makePresentation(control, openingInputAnchor, earliestProcessAnchor)
    if (isEmptyPresentation(next)) {
      if (previous === undefined) return false
      this.presentations.delete(turn)
      return true
    }
    if (previous === undefined) {
      this.presentations.set(turn, next)
      return true
    }
    const changed = !samePresentation(previous, next)
    this.presentations.set(turn, next)
    return changed
  }

  private controlFor(turn: number): ChatNode<'turn-process'> | undefined {
    let winner: ChatNode<'turn-process'> | undefined
    let winnerOrdinal = -Infinity
    for (const key of this.controlMembers.get(turn) ?? EMPTY_KEYS) {
      const node = this.visible.get(key)
      if (node === undefined || (node as ChatNode).kind !== 'turn-process') continue
      const ordinal = this.ordinals.get(key) ?? -Infinity
      if (ordinal >= winnerOrdinal) {
        winnerOrdinal = ordinal
        winner = node as ChatNode<'turn-process'>
      }
    }
    return winner
  }

  private lowerBound(anchor: number): number {
    let low = 0
    let high = this.current.length
    while (low < high) {
      const middle = (low + high) >>> 1
      const position = this.positions.get(this.current[middle] as string)
      if (position !== undefined && position.anchor < anchor) low = middle + 1
      else high = middle
    }
    return low
  }

  private upperBound(anchor: number): number {
    let low = 0
    let high = this.current.length
    while (low < high) {
      const middle = (low + high) >>> 1
      const position = this.positions.get(this.current[middle] as string)
      if (position !== undefined && position.anchor <= anchor) low = middle + 1
      else high = middle
    }
    return low
  }
}

function referenceMessageSeq(node: ChatConversationViewNode): number | undefined {
  const candidate = node as ChatNode
  return candidate.kind === 'user' || candidate.kind === 'steering'
    ? candidate.data.seq
    : undefined
}

function followingRecall(node: ChatConversationViewNode): {
  readonly messageSeq: number
  readonly labels: readonly string[]
} | undefined {
  const candidate = node as ChatNode
  if (candidate.kind !== 'context') return undefined
  return {
    messageSeq: candidate.data.seq - 1,
    labels: sessionRecallLabels(candidate.data.source),
  }
}

function withReferenceLabels(
  node: ChatConversationViewNode,
  labels: readonly string[],
): ChatConversationViewNode {
  const candidate = node as ChatNode
  if (candidate.kind !== 'user' && candidate.kind !== 'steering') return node
  const current = candidate.data.referenceLabels ?? EMPTY_KEYS
  const hasLabels = Object.hasOwn(candidate.data, 'referenceLabels')
  if (sameReferences(current, labels) && hasLabels === (labels.length > 0)) return node
  const data: Record<string, unknown> = { ...candidate.data }
  if (labels.length === 0) delete data.referenceLabels
  else data.referenceLabels = labels
  return { ...candidate, data }
}

/** Associates a direct message with the sourced recall event that immediately follows it. */
class ReferenceLabelProjector {
  private readonly messagesBySeq = new Map<number, string>()
  private readonly labelsByMessageSeq = new Map<number, readonly string[]>()

  replace(nodes: readonly ChatConversationViewNode[]): readonly ChatConversationViewNode[] {
    this.messagesBySeq.clear()
    this.labelsByMessageSeq.clear()
    for (const node of nodes) {
      const messageSeq = referenceMessageSeq(node)
      if (messageSeq !== undefined) this.messagesBySeq.set(messageSeq, node.key)
      const recall = followingRecall(node)
      if (recall !== undefined && recall.labels.length > 0) {
        this.labelsByMessageSeq.set(recall.messageSeq, recall.labels)
      }
    }
    return nodes.map((node) => {
      const messageSeq = referenceMessageSeq(node)
      return messageSeq === undefined
        ? node
        : withReferenceLabels(node, this.labelsByMessageSeq.get(messageSeq) ?? EMPTY_KEYS)
    })
  }

  apply(
    upserts: readonly ChatConversationViewNode[],
    store: ChatNodeStore,
  ): readonly ChatConversationViewNode[] {
    const byKey = new Map(upserts.map(node => [node.key, node]))
    const affected = new Set<number>()
    for (const node of upserts) {
      const messageSeq = referenceMessageSeq(node)
      if (messageSeq !== undefined) {
        this.messagesBySeq.set(messageSeq, node.key)
        affected.add(messageSeq)
      }
      const recall = followingRecall(node)
      if (recall === undefined) continue
      const current = this.labelsByMessageSeq.get(recall.messageSeq)
      if (recall.labels.length === 0) this.labelsByMessageSeq.delete(recall.messageSeq)
      else {
        this.labelsByMessageSeq.set(
          recall.messageSeq,
          current !== undefined && sameReferences(current, recall.labels) ? current : recall.labels,
        )
      }
      affected.add(recall.messageSeq)
    }
    for (const messageSeq of affected) {
      const key = this.messagesBySeq.get(messageSeq)
      if (key === undefined) continue
      const node = byKey.get(key) ?? store.get(key)
      if (node === undefined) continue
      byKey.set(key, withReferenceLabels(node, this.labelsByMessageSeq.get(messageSeq) ?? EMPTY_KEYS))
    }
    return [...byKey.values()]
  }
}

function withSkillNames(
  node: ChatConversationViewNode,
  names: readonly string[],
): ChatConversationViewNode {
  const candidate = node as ChatNode
  if (candidate.kind !== 'user' && candidate.kind !== 'steering') return node
  const current = candidate.data.skillNames ?? EMPTY_KEYS
  const hasNames = Object.hasOwn(candidate.data, 'skillNames')
  if (sameReferences(current, names) && hasNames === (names.length > 0)) return node
  const data: Record<string, unknown> = { ...candidate.data }
  if (names.length === 0) delete data.skillNames
  else data.skillNames = names
  return { ...candidate, data }
}

/** What skill-name batches are made of; every other Node is transparent. */
type SlashEntryKind = 'message' | 'skill' | 'boundary'

interface SlashEntry {
  readonly key: string
  readonly seq: number
  readonly kind: SlashEntryKind
  /** The injected skill name of a `skill` entry. */
  readonly name: string | null
}

/**
 * Classify one Node for batching: a direct message, a `skill-invocation`
 * context, or a boundary of any other kind. A context that injects no skill
 * (workspace rules, the catalog, a recall) is transparent and yields null.
 */
function slashEntryOf(node: ChatConversationViewNode): SlashEntry | null {
  const candidate = node as ChatNode
  if (candidate.kind === 'user' || candidate.kind === 'steering') {
    return { key: node.key, seq: node.anchorSeq, kind: 'message', name: null }
  }
  if (candidate.kind === 'context') {
    const name = skillInvocationName(candidate.data.source)
    return name === null ? null : { key: node.key, seq: node.anchorSeq, kind: 'skill', name }
  }
  return { key: node.key, seq: node.anchorSeq, kind: 'boundary', name: null }
}

function sameSlashEntry(left: SlashEntry, right: SlashEntry): boolean {
  return left.seq === right.seq && left.kind === right.kind && left.name === right.name
}

/**
 * Attaches each direct message's step-loaded skill names to its Node.
 *
 * A step's `skill-invocation` injections follow the direct messages the host
 * scanned for `/name` gestures and precede the step's first Node of any other
 * kind, so every non-message, non-context Node closes a batch. Every ended
 * Turn publishes its `turn-tail` Node on `turn/end` whatever the reason, so a
 * batch never spans Turns, and `step/start` precedes the direct message in
 * the log, so no boundary separates a message from its injections. Names
 * attach to every direct message of the batch: the bubble decorates only the
 * tokens its own text carries.
 *
 * The index holds only messages, skill injections, and boundaries, ordered by
 * `anchorSeq`. An apply re-reads just the batches around the Nodes whose
 * classification changed and never scans the store, so an assistant
 * streaming frame costs nothing here (the append hot path never scans the
 * Chat Nodes).
 */
export class SkillNameProjector {
  private readonly entries = new Map<string, SlashEntry>()
  /** Every indexed entry in `anchorSeq` order. */
  private sorted: SlashEntry[] = []

  /**
   * Rebuild the index from a whole Node set and attach names to its messages.
   * @param nodes - every materialized Chat Node, in any order.
   * @returns the same Nodes, direct messages carrying their batch's names.
   */
  replace(nodes: readonly ChatConversationViewNode[]): readonly ChatConversationViewNode[] {
    this.entries.clear()
    this.sorted = []
    for (const node of nodes) {
      const entry = slashEntryOf(node)
      if (entry === null) continue
      this.entries.set(entry.key, entry)
      this.sorted.push(entry)
    }
    this.sorted.sort((left, right) => left.seq - right.seq)
    const names = new Map<string, readonly string[]>()
    for (let index = 0; index < this.sorted.length; index++) {
      if (this.sorted[index]?.kind === 'boundary') continue
      const end = this.runEnd(index)
      this.assignRun(index, end, names)
      index = end
    }
    return nodes.map(node => withSkillNames(node, names.get(node.key) ?? EMPTY_KEYS))
  }

  /**
   * Fold one incremental upsert set: re-read only the batches around the
   * Nodes whose classification changed.
   * @param upserts - the changed Nodes.
   * @param store - the resident Nodes, read by key for the messages of an affected batch.
   * @returns the upserts plus any resident message whose names changed.
   */
  apply(
    upserts: readonly ChatConversationViewNode[],
    store: ChatNodeStore,
  ): readonly ChatConversationViewNode[] {
    const dirty: number[] = []
    for (const node of upserts) {
      const next = slashEntryOf(node)
      const previous = this.entries.get(node.key)
      if (previous !== undefined) {
        if (next !== null && sameSlashEntry(previous, next)) {
          // A rebuilt message Node carries Definition state only, never the
          // names a previous apply attached: re-read its batch.
          if (next.kind === 'message') dirty.push(next.seq)
          continue
        }
        this.remove(previous)
        dirty.push(previous.seq)
      }
      if (next === null) continue
      this.insert(next)
      dirty.push(next.seq)
    }
    if (dirty.length === 0) return upserts
    const names = new Map<string, readonly string[]>()
    for (const seq of dirty) this.collectAround(seq, names)
    const byKey = new Map(upserts.map(node => [node.key, node]))
    for (const [key, list] of names) {
      const node = byKey.get(key) ?? store.get(key)
      if (node === undefined) continue
      const next = withSkillNames(node, list)
      if (next !== node || byKey.has(key)) byKey.set(key, next)
    }
    return [...byKey.values()]
  }

  private insert(entry: SlashEntry): void {
    this.sorted.splice(this.lowerBound(entry.seq), 0, entry)
    this.entries.set(entry.key, entry)
  }

  private remove(entry: SlashEntry): void {
    this.sorted.splice(this.sorted.indexOf(entry), 1)
    this.entries.delete(entry.key)
  }

  /** First index whose seq is at least `seq`. */
  private lowerBound(seq: number): number {
    let low = 0
    let high = this.sorted.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if ((this.sorted[middle]?.seq ?? Number.POSITIVE_INFINITY) < seq) low = middle + 1
      else high = middle
    }
    return low
  }

  /** Last index of the boundary-free run containing `index`. */
  private runEnd(index: number): number {
    let end = index
    while (end + 1 < this.sorted.length && this.sorted[end + 1]?.kind !== 'boundary') end++
    return end
  }

  /** First index of the boundary-free run containing `index`. */
  private runStart(index: number): number {
    let start = index
    while (start - 1 >= 0 && this.sorted[start - 1]?.kind !== 'boundary') start--
    return start
  }

  /** Record the names every message of the run `[start, end]` carries. */
  private assignRun(start: number, end: number, names: Map<string, readonly string[]>): void {
    const list: string[] = []
    for (let index = start; index <= end; index++) {
      const entry = this.sorted[index]
      if (entry?.kind === 'skill' && entry.name !== null && !list.includes(entry.name)) list.push(entry.name)
    }
    for (let index = start; index <= end; index++) {
      const entry = this.sorted[index]
      if (entry?.kind === 'message') names.set(entry.key, list)
    }
  }

  /**
   * Re-read the run(s) around one changed seq: the run holding a message or
   * skill entry, or — for a boundary, or a seq that left the index — the runs
   * on both sides of that position.
   */
  private collectAround(seq: number, names: Map<string, readonly string[]>): void {
    const at = this.lowerBound(seq)
    const here = this.sorted[at]
    if (here !== undefined && here.seq === seq && here.kind !== 'boundary') {
      this.assignRun(this.runStart(at), this.runEnd(at), names)
      return
    }
    if (at - 1 >= 0 && this.sorted[at - 1]?.kind !== 'boundary') {
      this.assignRun(this.runStart(at - 1), at - 1, names)
    }
    const right = here !== undefined && here.seq === seq ? at + 1 : at
    if (right < this.sorted.length && this.sorted[right]?.kind !== 'boundary') {
      this.assignRun(right, this.runEnd(right), names)
    }
  }
}

interface LegacyContribution {
  readonly anchorSeq: number
  readonly nodes: readonly ConversationNode[]
  readonly partial: PartialAssistant | null
  readonly running: RunningToolCall | null
}

const EMPTY_CONTRIBUTION: LegacyContribution = {
  anchorSeq: 0,
  nodes: EMPTY_LIST,
  partial: null,
  running: null,
}

function legacyContribution(raw: ChatConversationViewNode): LegacyContribution {
  const node = raw as ChatNode
  // Content-free settled Assistants remain in the finalized compatibility
  // stream so the composer stats pills keep their pre-assembly step counts;
  // hidden running attempts have no final Node to contribute.
  if (raw.visibility !== 'visible' && node.kind !== 'assistant-step') return EMPTY_CONTRIBUTION
  switch (node.kind) {
    case 'user':
    case 'steering':
    case 'context':
    case 'command':
    case 'turn-error':
    case 'turn-max-tokens':
    case 'max-tokens-continuation':
    case 'unknown':
      return { anchorSeq: node.anchorSeq, nodes: [node.data], partial: null, running: null }
    case 'compaction':
      return node.data.kind === 'compaction-progress' ? EMPTY_CONTRIBUTION
        : { anchorSeq: node.anchorSeq, nodes: [node.data], partial: null, running: null }
    case 'assistant-step': {
      const data = node.data
      if (data.status === 'running') {
        if (raw.visibility !== 'visible') return EMPTY_CONTRIBUTION
        return {
          anchorSeq: node.anchorSeq,
          nodes: EMPTY_LIST,
          partial: { turn: data.turn, step: data.step, blocks: data.blocks },
          running: null,
        }
      }
      return {
        anchorSeq: node.anchorSeq,
        nodes: data.finalNode === undefined ? EMPTY_LIST : [data.finalNode],
        partial: null,
        running: null,
      }
    }
    case 'tool-call': {
      const root = node.data.root
      return isRunningTool(root)
        ? { anchorSeq: node.anchorSeq, nodes: EMPTY_LIST, partial: null, running: root }
        : { anchorSeq: node.anchorSeq, nodes: [root], partial: null, running: null }
    }
    case 'manual-compaction': {
      const data = node.data
      return {
        anchorSeq: node.anchorSeq,
        nodes: data.compaction === null ? [data.command] : [data.command, data.compaction],
        partial: null,
        running: null,
      }
    }
    case 'model-retry':
      return {
        anchorSeq: node.anchorSeq,
        nodes: node.data.attempts,
        partial: null,
        running: null,
      }
    case 'turn-tail':
    case 'system-prompt':
      // These known Chat rows intentionally make no legacy timeline contribution.
      return EMPTY_CONTRIBUTION
    default:
      return EMPTY_CONTRIBUTION
  }
}

function sameContribution(left: LegacyContribution | undefined, right: LegacyContribution): boolean {
  return left !== undefined
    && left.anchorSeq === right.anchorSeq
    && left.partial?.blocks === right.partial?.blocks
    && left.partial?.turn === right.partial?.turn
    && left.partial?.step === right.partial?.step
    && left.running === right.running
    && sameReferences(left.nodes, right.nodes)
}

/** Incremental compatibility projection for the composer stats pills and legacy top-level snapshot fields. */
class LegacySliceBuilder {
  private readonly contributions = new Map<string, LegacyContribution>()
  private readonly finalizedContributions = new Map<string, LegacyContribution>()
  private readonly runningContributions = new Map<string, LegacyContribution>()
  private readonly partialContributions = new Map<string, LegacyContribution>()
  private finalized: readonly ConversationNode[] = EMPTY_LIST
  private runningCalls: readonly RunningToolCall[] = EMPTY_LIST
  private partial: PartialAssistant | null = null
  private timeline: ConversationTimelineSnapshot | undefined
  private turnTimings: LegacyConversationSlice['turnTimings'] = new Map()
  private turnEnds: LegacyConversationSlice['turnEnds'] = new Map()

  replace(
    nodes: readonly ChatConversationViewNode[],
    timeline: ConversationTimelineSnapshot,
  ): LegacyConversationSlice {
    this.contributions.clear()
    this.finalizedContributions.clear()
    this.runningContributions.clear()
    this.partialContributions.clear()
    for (const node of nodes) {
      const contribution = legacyContribution(node)
      this.contributions.set(node.key, contribution)
      this.indexContribution(node.key, contribution)
    }
    this.rebuildFinalized()
    this.rebuildRunning()
    this.rebuildPartial()
    this.updateTimeline(timeline)
    return this.snapshot()
  }

  apply(
    upserts: readonly ChatConversationViewNode[],
    timeline: ConversationTimelineSnapshot,
  ): LegacyConversationSlice {
    let finalizedChanged = false
    let runningChanged = false
    let partialChanged = false
    for (const node of upserts) {
      const contribution = legacyContribution(node)
      const previous = this.contributions.get(node.key)
      if (sameContribution(previous, contribution)) continue
      finalizedChanged ||= finalizedContributionChanged(previous, contribution)
      runningChanged ||= runningContributionChanged(previous, contribution)
      partialChanged ||= partialContributionChanged(previous, contribution)
      this.contributions.set(node.key, contribution)
      this.indexContribution(node.key, contribution)
    }
    if (finalizedChanged) this.rebuildFinalized()
    if (runningChanged) this.rebuildRunning()
    if (partialChanged) this.rebuildPartial()
    this.updateTimeline(timeline)
    return this.snapshot()
  }

  private indexContribution(key: string, contribution: LegacyContribution): void {
    updateContributionIndex(this.finalizedContributions, key, contribution, contribution.nodes.length > 0)
    updateContributionIndex(this.runningContributions, key, contribution, contribution.running !== null)
    updateContributionIndex(this.partialContributions, key, contribution, contribution.partial !== null)
  }

  private rebuildFinalized(): void {
    const finalized = [...this.finalizedContributions.values()]
      .flatMap(value => value.nodes)
      .sort((left, right) => left.seq - right.seq)
    if (!sameReferences(this.finalized, finalized)) this.finalized = finalized
  }

  private rebuildRunning(): void {
    const runningCalls = [...this.runningContributions.values()]
      .sort((left, right) => left.anchorSeq - right.anchorSeq)
      .flatMap(value => value.running === null ? [] : [value.running])
    if (!sameReferences(this.runningCalls, runningCalls)) this.runningCalls = runningCalls
  }

  private rebuildPartial(): void {
    const partial = [...this.partialContributions.values()]
      .sort((left, right) => left.anchorSeq - right.anchorSeq)
      .findLast(value => value.partial !== null)?.partial ?? null
    if (this.partial?.blocks !== partial?.blocks
      || this.partial?.turn !== partial?.turn
      || this.partial?.step !== partial?.step) this.partial = partial
  }

  private updateTimeline(timeline: ConversationTimelineSnapshot): void {
    if (this.timeline === timeline) return
    this.timeline = timeline
    const turnTimings = new Map<number, { startTime: number; endTime?: number }>()
    const turnEnds = new Map<number, number>()
    for (const turn of timeline.turns.values()) {
      if (turn.start !== undefined) {
        turnTimings.set(turn.turn, {
          startTime: turn.start.time,
          ...turn.end === undefined ? {} : { endTime: turn.end.time },
        })
      }
      if (turn.end !== undefined) turnEnds.set(turn.turn, turn.end.seq)
    }
    this.turnTimings = turnTimings
    this.turnEnds = turnEnds
  }

  private snapshot(): LegacyConversationSlice {
    return {
      nodes: this.finalized,
      turnTimings: this.turnTimings,
      turnEnds: this.turnEnds,
      partial: this.partial,
      runningCalls: this.runningCalls,
    }
  }
}

function updateContributionIndex(
  index: Map<string, LegacyContribution>,
  key: string,
  contribution: LegacyContribution,
  present: boolean,
): void {
  if (present) index.set(key, contribution)
  else index.delete(key)
}

function finalizedContributionChanged(
  previous: LegacyContribution | undefined,
  next: LegacyContribution,
): boolean {
  const previousNodes = previous?.nodes ?? EMPTY_LIST
  return !sameReferences(previousNodes, next.nodes)
    || ((previousNodes.length > 0 || next.nodes.length > 0) && previous?.anchorSeq !== next.anchorSeq)
}

function runningContributionChanged(
  previous: LegacyContribution | undefined,
  next: LegacyContribution,
): boolean {
  return previous?.running !== next.running
    || ((previous.running !== null || next.running !== null)
      && previous.anchorSeq !== next.anchorSeq)
}

function partialContributionChanged(
  previous: LegacyContribution | undefined,
  next: LegacyContribution,
): boolean {
  return previous?.partial?.blocks !== next.partial?.blocks
    || previous?.partial?.turn !== next.partial?.turn
    || previous?.partial?.step !== next.partial?.step
    || (((previous?.partial ?? null) !== null || next.partial !== null)
      && previous?.anchorSeq !== next.anchorSeq)
}

/** Incremental keyed Chat builder registered under the `chat` target. */
export class ChatSnapshotBuilder implements ConversationViewBuilder<ChatConversationViewNode, ChatSnapshot> {
  private readonly store = new MutableChatNodeStore()
  private readonly locations = new MutableChatLocationIndex()
  private readonly navigation = new MutableTurnNavigationIndex()
  private readonly legacy = new LegacySliceBuilder()
  private readonly referenceLabels = new ReferenceLabelProjector()
  private readonly skillNames = new SkillNameProjector()
  private readonly visibleOrder = new IncrementalVisibleOrder()
  private order: readonly string[] = EMPTY_KEYS
  private latestGroupInput: ConversationGroupInput<ChatConversationViewNode>
  private readonly readGroupNode = (key: NodeKey): ChatConversationViewNode | undefined => this.store.get(key)
  private readonly readGroupTurn = (turn: number): readonly NodeKey[] => this.locations.getTurn(turn) as readonly NodeKey[]
  private readonly readGroupPosition = (key: NodeKey): GroupNodePosition | undefined => this.locations.getPosition(key)
  /** Last published timeline: a Turn boundary can land without a new node. */
  private timeline: ConversationTimelineSnapshot | null = null
  readonly empty: ChatSnapshot

  constructor() {
    this.empty = this.snapshot({ turnOrder: EMPTY_TURNS, turns: new Map() })
    this.latestGroupInput = {
      kind: 'replace',
      order: this.order as readonly NodeKey[],
      readNode: this.readGroupNode,
      readTurn: this.readGroupTurn,
      readPosition: this.readGroupPosition,
      timeline: this.empty.timeline,
    }
  }

  replace(input: {
    readonly nodes: readonly ChatConversationViewNode[]
    readonly timeline: ConversationTimelineSnapshot
  }): ChatSnapshot {
    const nodes = this.skillNames.replace(this.referenceLabels.replace(input.nodes))
    this.store.replace(nodes)
    this.order = this.visibleOrder.reset(nodes)
    this.locations.rebuild(this.order, this.store)
    this.store.replaceProcesses(this.order, this.locations)
    this.store.settleBottom(input.timeline.turnOrder, this.locations)
    this.navigation.rebuild(input.timeline, this.locations, this.store)
    this.timeline = input.timeline
    this.latestGroupInput = {
      kind: 'replace',
      order: this.order as readonly NodeKey[],
      readNode: this.readGroupNode,
      readTurn: this.readGroupTurn,
      readPosition: this.readGroupPosition,
      timeline: input.timeline,
    }
    const snapshot = this.snapshot(input.timeline, this.legacy.replace(nodes, input.timeline))
    return snapshot
  }

  apply(input: {
    readonly upserts: readonly ChatConversationViewNode[]
    readonly timeline: ConversationTimelineSnapshot
    readonly changedTurns?: readonly number[]
  }): ChatSnapshot {
    const upserts = this.skillNames.apply(this.referenceLabels.apply(input.upserts, this.store), this.store)
    const processTurns = new Set<number>()
    let structural = false
    const contentOnly: ChatConversationViewNode[] = []
    const changes: NodeChange<ChatConversationViewNode>[] = []
    for (const node of upserts) {
      const previous = this.store.get(node.key)
      if (previous !== node) changes.push({ previous, current: node })
      const nodeStructural = previous === undefined
        || previous.kind !== node.kind
        || previous.anchorSeq !== node.anchorSeq
        || previous.visibility !== node.visibility
        || previous.groupTree !== node.groupTree
        || locationIdentity(previous.location) !== locationIdentity(node.location)
      structural ||= nodeStructural
      if (!nodeStructural) contentOnly.push(node)
      if (processPresentationInputChanged(previous as ChatNode | undefined, node as ChatNode, nodeStructural)) {
        const previousTurn = previous === undefined ? undefined : locationCoordinates(previous.location).turn
        const nextTurn = locationCoordinates(node.location).turn
        if (previousTurn !== undefined) processTurns.add(previousTurn)
        if (nextTurn !== undefined) processTurns.add(nextTurn)
      }
    }
    this.store.upsert(upserts)
    const previousOrder = this.order
    this.visibleOrder.update(upserts)
    this.order = this.visibleOrder.keys()
    let changedTurnOrders: readonly number[] = EMPTY_TURNS
    if (structural || this.order !== previousOrder) {
      changedTurnOrders = this.locations.rebuild(this.order, this.store)
    }
    this.locations.touch(contentOnly)
    this.store.updateProcesses(processTurns, this.locations)
    this.store.settleBottom(input.timeline.turnOrder, this.locations)
    if (structural || input.timeline !== this.timeline) {
      this.navigation.rebuild(input.timeline, this.locations, this.store)
    } else {
      this.navigation.touch(turnsOf(contentOnly), this.locations, this.store)
    }
    this.timeline = input.timeline
    this.latestGroupInput = {
      kind: 'apply',
      changes,
      order: this.order as readonly NodeKey[],
      readNode: this.readGroupNode,
      readTurn: this.readGroupTurn,
      readPosition: this.readGroupPosition,
      timeline: input.timeline,
      changedTurns: input.changedTurns ?? EMPTY_TURNS,
      changedTurnOrders,
    }
    const snapshot = this.snapshot(input.timeline, this.legacy.apply(upserts, input.timeline))
    return snapshot
  }

  groupInput(): ConversationGroupInput<ChatConversationViewNode> {
    return this.latestGroupInput
  }

  publish(): void {
    this.store.publish()
  }

  private snapshot(
    timeline: ConversationTimelineSnapshot,
    legacy = this.legacy.replace(EMPTY_LIST, timeline),
  ): ChatSnapshot {
    return {
      order: this.order,
      nodes: this.store,
      locations: this.locations,
      navigation: this.navigation,
      timeline,
      legacy,
    }
  }
}

/** Turns owning the given nodes, for the content-only navigation update. */
function turnsOf(nodes: readonly ChatConversationViewNode[]): ReadonlySet<number> {
  const turns = new Set<number>()
  for (const node of nodes) {
    const turn = locationCoordinates(node.location).turn
    if (turn !== undefined) turns.add(turn)
  }
  return turns
}

function locationIdentity(location: ConversationLocation): string {
  const coordinates = locationCoordinates(location)
  return `${location.kind}:${coordinates.turn ?? ''}:${coordinates.step ?? ''}`
}

/** Chat target factory contributed to the Conversation view registry. */
export const chatViewDefinition: ConversationViewDefinition<ChatConversationViewNode, ChatSnapshot> = {
  target: 'chat',
  create: () => new ChatSnapshotBuilder(),
  isActive: snapshot => snapshot.order.some(key => snapshot.nodes.get(key)?.kind !== 'command'),
}

/**
 * Register the incremental Chat target builder.
 * @param ctx - owning UI Conversation context.
 */
export function registerChatConversationView(ctx: Context): void {
  ctx.uiConversation.views.register(chatViewDefinition)
}
