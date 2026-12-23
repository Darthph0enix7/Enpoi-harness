/**
 * Regression checks for the first-run review findings (W139 follow-up):
 *  1. a single-model pick that is also a group member keeps itself — only a
 *     blank provider/model selection adopts the shipped default chain, and an
 *     effort change after a single pick stays on that model;
 *  2. a Host `model/selection` for a group keeps the group provider in the
 *     channel projection instead of flipping the label to a member;
 *  4/5. the background-helper step starts from stored values and writes only
 *     what changed (or a missing seat), never over an owner's own assignment.
 *
 * Run: node --import tsx/esm scripts/verify-first-run-review.ts
 */
import {
  currentRefOf, displayModelOf, groupSelection, resolveModelRef, withDefaultChain, withReasoningEffort,
} from '../src/backends/enpoi/modelSelection.js'
import {
  helperStateFromOrchestration, intelligenceWriteOps, ONBOARDING_FREE_CHAIN,
} from '../src/components/onboardingModel.js'
import { onboardingOfferBlocked } from '../src/onboardingOffer.js'
import { translateJournalEvent } from '../src/backends/enpoi/translate.js'
import { createProjectorHarness } from './lib/projector-harness.js'
import { boardEnabled } from '../../../profile/web/packages/enpoi-whiteboard/src/index.js'
import { resolveToolGroups } from '../../../profile/web/packages/enpoi-tool-groups/src/catalog.js'
import { helperStateFromOrchestration as webHelperStateFromOrchestration } from '../../../packages/client/ui-settings-models/src/client/welcome-wizard.js'

let failed = 0
function check(name: string, ok: boolean, detail = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === '' ? '' : `  (${detail})`}`)
  if (!ok) failed += 1
}
const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

const rows = [{ id: 'free', label: 'Free', links: [], disabled: false, members: [
  { provider: 'kilo', model: 'a:free' },
  { provider: 'kilo', model: 'b:free' },
] }]
const defaultGroup = { provider: '', model: '', chain: 'free' }
const pick = { provider: 'kilo', model: 'b:free' }

// ── 1. single pick vs default group ────────────────────────────────────────
{
  const kept = withDefaultChain(pick, defaultGroup, rows)
  check('1.1 a single pick of a group member does NOT adopt the default chain',
    kept.chain === undefined, JSON.stringify(kept))
  const blank = withDefaultChain({ provider: '', model: '' }, defaultGroup, rows)
  check('1.2 only a blank provider/model selection adopts the default chain',
    blank.chain === 'free', JSON.stringify(blank))
  const concrete = withDefaultChain({ provider: 'kilo', model: 'b:free', chain: 'free' }, defaultGroup, rows)
  check('1.3 an explicit chain selection is unchanged', concrete.chain === 'free')
  const resolvedPick = resolveModelRef(pick, undefined, defaultGroup)
  check('1.4 resolving a single-model ref saves only provider/model',
    eq(resolvedPick, pick), JSON.stringify(resolvedPick))
  const resolvedGroup = resolveModelRef({ provider: 'chain:free', model: 'a:free' }, undefined, defaultGroup)
  check('1.5 resolving a group ref sends the group-only shape',
    eq(resolvedGroup, groupSelection('free')), JSON.stringify(resolvedGroup))
  const effortPick = withReasoningEffort(pick, 'high')
  check('1.6 an effort change after a single pick keeps that single model (no chain)',
    eq(effortPick, { provider: 'kilo', model: 'b:free', reasoningEffort: 'high' }), JSON.stringify(effortPick))
  const effortGroup = withReasoningEffort(groupSelection('free'), 'high')
  check('1.7 an effort change on a group selection keeps the group-only shape',
    eq(effortGroup, { provider: '', model: '', chain: 'free', reasoningEffort: 'high' }), JSON.stringify(effortGroup))
}

// ── 2. projection label after a model/selection event ─────────────────────
{
  const translated = translateJournalEvent({
    seq: 1, time: 1, type: 'model/selection',
    data: { provider: 'kilo', model: 'b:free', chain: 'free' },
  } as never)
  const changed = translated.find(event => event.type === 'model.changed') as { provider?: string; chain?: string | null } | undefined
  check('2.1 model/selection carries the chain on the translated model.changed event',
    changed?.chain === 'free', JSON.stringify(changed))
  const harness = createProjectorHarness({ model: 'a:free' })
  harness.state.provider = 'chain:free'
  harness.state.model = 'a:free'
  harness.apply(translated)
  check('2.2 a session on Free keeps the group provider after model/selection',
    harness.state.provider === 'chain:free', `provider=${harness.state.provider} model=${harness.state.model}`)

  const single = translateJournalEvent({
    seq: 2, time: 2, type: 'model/selection',
    data: { provider: 'kilo', model: 'b:free' },
  } as never)
  const singleChanged = single.find(event => event.type === 'model.changed') as { provider?: string; chain?: string | null } | undefined
  check('2.3 a single-model selection clears the chain (null) and names its provider',
    singleChanged?.provider === 'kilo' && singleChanged?.chain === null, JSON.stringify(singleChanged))
  harness.apply(single)
  check('2.4 the projection shows the single model after an explicit single pick',
    harness.state.provider === 'kilo' && harness.state.model === 'b:free', JSON.stringify({ provider: harness.state.provider, model: harness.state.model }))
}

// ── 3/4/5. helper state and write-only-changed ──────────────────────────────
{
  const storedDoc = {
    capabilities: { tools: { keeper: false } },
    parameters: { context: { keeper: { enabled: false } } },
    toolGroups: { groups: { board: { enabled: false } } },
    personas: {
      compaction: { provider: 'owner', model: 'paid-model', reasoningEffort: 'high' },
      keeper: { provider: 'owner', model: 'owner-keeper' },
    },
  }
  const stored = helperStateFromOrchestration(storedDoc)
  check('3.1 stored keeper off is read from the switches',
    stored.keeper === false, JSON.stringify(stored))
  check('3.2 stored whiteboard off is read from the board group toggle', stored.whiteboard === false)
  check('3.3 stored compaction seat assignment keeps the owner route',
    stored.compaction === true && stored.compactionSeatPresent === true)
  const empty = helperStateFromOrchestration(undefined)
  check('3.4 nothing stored uses the shipped defaults (all on, no seats)',
    empty.compaction && empty.keeper && empty.whiteboard && !empty.compactionSeatPresent && !empty.keeperSeatPresent)

  const unchanged = helperStateFromOrchestration({
    capabilities: { tools: {} },
    parameters: { context: { keeper: { enabled: true } } },
    toolGroups: { groups: { board: { enabled: true } } },
    personas: {
      compaction: { provider: 'owner', model: 'paid-model', reasoningEffort: 'high' },
      keeper: { provider: '', model: '', chain: 'free', reasoningEffort: 'low' },
    },
  })
  const noOps = intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true }, unchanged)
  check('4.1 re-running with nothing changed writes nothing', noOps.length === 0, JSON.stringify(noOps))

  const ownerKept = intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true }, stored)
  check('5.1 an existing owner seat is never overwritten by an unchanged step',
    !ownerKept.some(op => op.path[0] === 'personas'), JSON.stringify(ownerKept))
  check('5.2 stored-off switches are turned on only when the user enables them',
    ownerKept.some(op => eq(op, { op: 'set', path: ['capabilities', 'tools', 'keeper'], value: true }))
    && ownerKept.some(op => eq(op, { op: 'set', path: ['parameters', 'context', 'keeper', 'enabled'], value: true })),
    JSON.stringify(ownerKept))

  const turnedOff = intelligenceWriteOps({ compaction: true, keeper: false, whiteboard: true }, unchanged)
  check('3.5 keeper off writes both the legacy and the v2 fold switches',
    turnedOff.some(op => eq(op, { op: 'set', path: ['capabilities', 'tools', 'keeper'], value: false }))
    && turnedOff.some(op => eq(op, { op: 'set', path: ['parameters', 'context', 'keeper', 'enabled'], value: false })),
    JSON.stringify(turnedOff))
  check('3.6 keeper off never touches the owner seat',
    !turnedOff.some(op => op.path[0] === 'personas'))

  const whiteboardOff = intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: false }, unchanged)
  check('3.7 whiteboard off writes the canonical board group toggle',
    whiteboardOff.some(op => eq(op, { op: 'set', path: ['toolGroups', 'groups', 'board', 'enabled'], value: false })),
    JSON.stringify(whiteboardOff))

  const missingSeats = helperStateFromOrchestration({ personas: {} })
  const unchangedMissing = intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true }, missingSeats)
  check('5.3 an unchanged Keeper with a missing seat writes nothing (absent seat resolves the Free group)',
    unchangedMissing.length === 0, JSON.stringify(unchangedMissing))
  const explicitOn = intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true }, helperStateFromOrchestration({
    capabilities: { tools: { keeper: false } },
    parameters: { context: { keeper: { enabled: false } } },
    personas: {},
  }))
  check('5.4 an explicit Keeper on fills the missing seat as free-group leaf writes',
    explicitOn.filter(op => op.op === 'set' && op.path[0] === 'personas').length === 3
    && !explicitOn.some(op => op.path[0] === 'personas' && op.path[1] === 'compaction')
    && explicitOn.some(op => eq(op, { op: 'set', path: ['personas', 'keeper', 'provider'], value: '' }))
    && explicitOn.some(op => eq(op, { op: 'set', path: ['personas', 'keeper', 'model'], value: '' }))
    && explicitOn.some(op => eq(op, { op: 'set', path: ['personas', 'keeper', 'chain'], value: ONBOARDING_FREE_CHAIN })),
    JSON.stringify(explicitOn))

  const compactionOff = intelligenceWriteOps({ compaction: false, keeper: true, whiteboard: true }, unchanged)
  check('3.8 compaction off leaves the owner seat intact (never unsets it)',
    !compactionOff.some(op => op.path[0] === 'personas'))
}

// ── review round 2 ──────────────────────────────────────────────────────────
{
  // 1. blank model + chain from a group pick must still switch the label.
  const blank = translateJournalEvent({
    seq: 3, time: 3, type: 'model/selection',
    data: { provider: '', model: '', chain: 'free' },
  } as never)
  const changed = blank.find(event => event.type === 'model.changed') as { provider?: string; model?: string; chain?: string | null } | undefined
  check('R1.1 blank model + chain emits model.changed with the group provider',
    changed?.provider === 'chain:free' && changed?.chain === 'free', JSON.stringify(changed))
  check('R1.2 display/currentRef resolve a blank-model group selection to the group head and chain row',
    displayModelOf(groupSelection('free'), rows) === 'a:free'
    && eq(currentRefOf(groupSelection('free'), rows), { provider: 'chain:free', model: 'a:free' }),
    JSON.stringify(currentRefOf(groupSelection('free'), rows)))
  const h = createProjectorHarness({ model: 'b:free' })
  h.state.provider = 'kilo'
  h.state.model = 'b:free'
  h.apply(blank)
  check('R1.3 the projection switches provider to the group and clears the stale member id',
    h.state.provider === 'chain:free' && h.state.model === '',
    JSON.stringify({ provider: h.state.provider, model: h.state.model }))
}
{
  // 2. mixed switches: one implementation still runs, so the guide shows on;
  // leaving it untouched writes nothing, an explicit off disables the live switch.
  const partialKeeper = helperStateFromOrchestration({
    capabilities: { tools: { keeper: true } },
    parameters: { context: { keeper: { enabled: false } } },
    personas: {
      compaction: { provider: '', model: '', chain: 'free' },
      keeper: { provider: 'owner', model: 'm' },
    },
  })
  check('R2.1 mixed keeper switches show as running (OR of the two switches)', partialKeeper.keeper === true)
  check('R2.2 continuing with a mixed keeper untouched writes nothing',
    intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true }, partialKeeper).length === 0,
    JSON.stringify(intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true }, partialKeeper)))
  const partialKeeperReverse = helperStateFromOrchestration({
    capabilities: { tools: { keeper: false } },
    parameters: { context: { keeper: { enabled: true } } },
    personas: {
      compaction: { provider: '', model: '', chain: 'free' },
      keeper: { provider: 'owner', model: 'm' },
    },
  })
  check('R2.3 the reverse mismatch is also shown on and writes nothing unchanged',
    partialKeeperReverse.keeper === true
    && intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true }, partialKeeperReverse).length === 0)
  check('R2.4 an explicit off from a mixed keeper disables the switch still on',
    eq(intelligenceWriteOps({ compaction: true, keeper: false, whiteboard: true }, partialKeeper),
      [{ op: 'set', path: ['capabilities', 'tools', 'keeper'], value: false }]),
    JSON.stringify(intelligenceWriteOps({ compaction: true, keeper: false, whiteboard: true }, partialKeeper)))
  const bothOff = helperStateFromOrchestration({
    capabilities: { tools: { keeper: false } },
    parameters: { context: { keeper: { enabled: false } } },
    personas: {
      compaction: { provider: '', model: '', chain: 'free' },
      keeper: { provider: 'owner', model: 'm' },
    },
  })
  check('R2.5 an explicit on from both off enables both switches',
    eq(intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true }, bothOff), [
      { op: 'set', path: ['capabilities', 'tools', 'keeper'], value: true },
      { op: 'set', path: ['parameters', 'context', 'keeper', 'enabled'], value: true },
    ]),
    JSON.stringify(intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true }, bothOff)))
}
{
  // 3. compaction mode controls the switch; the owner persona is never touched.
  const mechanical = helperStateFromOrchestration({
    parameters: { compaction: { mode: 'mechanical' } },
    personas: { compaction: { provider: 'owner', model: 'paid' }, keeper: { provider: '', model: '', chain: 'free' } },
  })
  check('R3.1 stored compaction mode mechanical reads as summarizer off', mechanical.compaction === false)
  check('R3.2 mechanical unchanged writes nothing',
    intelligenceWriteOps({ compaction: false, keeper: true, whiteboard: true }, mechanical).length === 0)
  const offFromLlm = intelligenceWriteOps({ compaction: false, keeper: true, whiteboard: true }, helperStateFromOrchestration({
    parameters: { compaction: { mode: 'llm' } },
    personas: { compaction: { provider: 'owner', model: 'paid' }, keeper: { provider: '', model: '', chain: 'free' } },
  }))
  check('R3.3 turning summarizer off writes parameters.compaction.mode=mechanical only',
    eq(offFromLlm, [{ op: 'set', path: ['parameters', 'compaction', 'mode'], value: 'mechanical' }]),
    JSON.stringify(offFromLlm))
  const onFromMechanical = intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true }, mechanical)
  check('R3.4 turning summarizer on writes parameters.compaction.mode=llm only and never the seat',
    eq(onFromMechanical, [{ op: 'set', path: ['parameters', 'compaction', 'mode'], value: 'llm' }]),
    JSON.stringify(onFromMechanical))
  const missingAll = intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true }, helperStateFromOrchestration({ personas: {} }))
  check('R3.5 the summarizer guide never writes personas.compaction',
    !missingAll.some(op => op.path[0] === 'personas' && op.path[1] === 'compaction'),
    JSON.stringify(missingAll))
}
{
  // 5. deferred offer activity gate.
  const idle = { typed: false, sent: false, working: false, dialogOpen: false, screenOpen: false, resumed: false, pending: false }
  check('R5.1 an idle first frame is not blocked', onboardingOfferBlocked(idle) === false)
  for (const key of ['typed', 'sent', 'working', 'dialogOpen', 'screenOpen', 'resumed', 'pending'] as const) {
    check(`R5.2 ${key} blocks the blocking guide offer`, onboardingOfferBlocked({ ...idle, [key]: true }) === true)
  }
}

// ── point 2: baseline vs fresh document rule (shared by TUI and Web) ─────────
{
  const baseline = helperStateFromOrchestration({
    capabilities: { tools: { keeper: true } },
    parameters: { context: { keeper: { enabled: true } } },
    toolGroups: { groups: { board: { enabled: true } } },
    personas: {},
  })
  const freshOwnerPick = {
    capabilities: { tools: { keeper: true } },
    parameters: { context: { keeper: { enabled: true } } },
    toolGroups: { groups: { board: { enabled: true } } },
    personas: { keeper: { provider: 'owner', model: 'own', chain: '' } },
  }
  check('P2.1 a Keeper pick made elsewhere is not overwritten by an unchanged step',
    intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true }, baseline, freshOwnerPick).length === 0,
    JSON.stringify(intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true }, baseline, freshOwnerPick)))
  check('P2.2 changing only whiteboard writes only that leaf against the fresh document',
    eq(intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: false }, baseline, freshOwnerPick),
      [{ op: 'set', path: ['toolGroups', 'groups', 'board', 'enabled'], value: false }]),
    JSON.stringify(intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: false }, baseline, freshOwnerPick)))
  const bothOff = helperStateFromOrchestration({
    capabilities: { tools: { keeper: false } },
    parameters: { context: { keeper: { enabled: false } } },
    personas: {},
  })
  const freshPartial = {
    capabilities: { tools: { keeper: false } },
    parameters: { context: { keeper: { enabled: false } } },
    personas: { keeper: { reasoningEffort: 'high' } },
  }
  const partialOps = intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true }, bothOff, freshPartial)
  check('P2.3 filling a partial Keeper seat writes leaves and preserves sibling fields',
    partialOps.every(op => !(op.path.length === 2 && op.path[0] === 'personas' && op.path[1] === 'keeper'))
    && partialOps.some(op => eq(op, { op: 'set', path: ['personas', 'keeper', 'chain'], value: 'free' }))
    && !partialOps.some(op => op.path[0] === 'personas' && op.path[1] === 'keeper' && op.path[2] === 'reasoningEffort'),
    JSON.stringify(partialOps))
  const web = await import('../../../packages/client/ui-settings-models/src/client/welcome-wizard.js') as unknown as Record<string, unknown>
  check('P2.4 Web and TUI helpers agree on mixed-state truth and fresh-document planning',
    (web['helperStateFromOrchestration'] as (value: unknown) => { keeper: boolean })({
      capabilities: { tools: { keeper: true } },
      parameters: { context: { keeper: { enabled: false } } },
    }).keeper === true
    && typeof web['sandboxWriteOps'] === 'function'
    && typeof web['providerDefaultOps'] === 'function'
    && (web['providerDefaultOps'] as (value: unknown, choice: unknown) => unknown[])(
      { provider: 'owner', model: 'own' }, { chain: 'free', baselineBlank: true },
    ).length === 0
    && (web['sandboxWriteOps'] as (value: unknown, choice: unknown) => unknown[])(
      { defaultPreset: 'danger-full-access' }, { mode: 'workspace-write', baseline: 'workspace-write', storedPresent: false },
    ).length === 0)
}

// ── point 4: boardEnabled agrees across whiteboard, tool-groups, TUI and web ──
{
  const cases: Array<{ name: string; doc: Record<string, unknown>; expected: boolean }> = [
    { name: 'board only off', doc: { toolGroups: { groups: { board: { enabled: false } } } }, expected: false },
    { name: 'legacy only off', doc: { toolGroups: { groups: { whiteboard: { enabled: false } } } }, expected: false },
    { name: 'both, board wins on', doc: { toolGroups: { groups: { board: { enabled: true }, whiteboard: { enabled: false } } } }, expected: true },
    { name: 'both, board wins off', doc: { toolGroups: { groups: { board: { enabled: false }, whiteboard: { enabled: true } } } }, expected: false },
    { name: 'board entry without enabled + legacy off', doc: { toolGroups: { groups: { board: {}, whiteboard: { enabled: false } } } }, expected: true },
    { name: 'legacy entry without enabled', doc: { toolGroups: { groups: { whiteboard: {} } } }, expected: true },
    { name: 'nothing stored defaults on', doc: {}, expected: true },
  ]
  for (const row of cases) {
    const whiteboard = boardEnabled(row.doc)
    const tool = resolveToolGroups(row.doc).byId.get('board')?.enabled
    const tui = helperStateFromOrchestration(row.doc).whiteboard
    const web = webHelperStateFromOrchestration(row.doc).whiteboard
    check(`P4 ${row.name}: whiteboard/tool-groups/TUI/web all ${String(row.expected)}`,
      whiteboard === row.expected && tool === row.expected && tui === row.expected && web === row.expected,
      JSON.stringify({ whiteboard, tool, tui, web, expected: row.expected }))
  }
}

process.exit(failed === 0 ? 0 : 1)
