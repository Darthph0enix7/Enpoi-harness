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
  groupSelection, resolveModelRef, withDefaultChain, withReasoningEffort,
} from '../src/backends/enpoi/modelSelection.js'
import {
  helperStateFromOrchestration, intelligenceWriteOps, ONBOARDING_FREE_CHAIN,
} from '../src/components/onboardingModel.js'
import { translateJournalEvent } from '../src/backends/enpoi/translate.js'
import { createProjectorHarness } from './lib/projector-harness.js'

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
  const enabledMissing = intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true }, missingSeats)
  check('5.3 a missing helper seat is filled with the free group when enabled',
    enabledMissing.filter(op => op.op === 'set' && op.path[0] === 'personas').length === 2
    && enabledMissing.some(op => eq(op, { op: 'set', path: ['personas', 'compaction'], value: { provider: '', model: '', chain: ONBOARDING_FREE_CHAIN } }))
    && enabledMissing.some(op => eq(op, { op: 'set', path: ['personas', 'keeper'], value: { provider: '', model: '', chain: ONBOARDING_FREE_CHAIN } })),
    JSON.stringify(enabledMissing))

  const compactionOff = intelligenceWriteOps({ compaction: false, keeper: true, whiteboard: true }, unchanged)
  check('3.8 compaction off leaves the owner seat intact (never unsets it)',
    !compactionOff.some(op => op.path[0] === 'personas'))
}

process.exit(failed === 0 ? 0 : 1)
