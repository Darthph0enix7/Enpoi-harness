/**
 * verify-onboarding-parity — pure contract checks for the first-run guide's
 * parity steps and the group-only model selection:
 *   - modelGroupsOf exposes a resolved model group by its Host label ("Free"),
 *     never as a raw `chain:<id>` row, and preselects it when it is current;
 *   - a group selection sends `{ provider: '', model: '', chain: '<id>' }`
 *     with no pinned member; a single model saves only itself;
 *   - the blank group-only default / a member of the default group adopts its
 *     chain; a concrete route outside it is never re-bound;
 *   - the intelligence step writes enabled helper seats as the free group and
 *     leaves a disabled helper's seat alone;
 *   - the server completion marker parse matches the shared Web version.
 *
 * Run: node --import tsx/esm scripts/verify-onboarding-parity.ts
 */
import { resolve } from 'node:path'
import { modelGroupsOf, selectedModelGroupIndex, helperChoiceOf, helperStateFromOrchestration, intelligenceWriteOps, ONBOARDING_FREE_CHAIN } from '../src/components/onboardingModel.js'
import {
  currentRefOf, displayModelOf, groupSelection, isGroupOnly, representativeSelection,
  selectionEventProvider, withDefaultChain,
} from '../src/backends/enpoi/modelSelection.js'
import { SERVER_ONBOARDING_FIELD, SERVER_ONBOARDING_VERSION, serverOnboardingCompleted } from '../src/onboardingServer.js'

let failed = 0
function check(name: string, ok: boolean, detail = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === '' ? '' : `  (${detail})`}`)
  if (!ok) failed += 1
}

const catalog = [
  { provider: 'chain:free', id: 'm1', name: 'Free', group: 'free', groupLabel: 'Free', chainHead: true },
  { provider: 'kilo', id: 'm1', name: 'Free / M1', group: 'free', groupLabel: 'Free' },
  { provider: 'kilo', id: 'm2', name: 'Free / M2', group: 'free', groupLabel: 'Free' },
  { provider: 'kilo', id: 'paid', name: 'Kilo / Paid' },
]
const groups = modelGroupsOf(catalog, [])
check('modelGroupsOf exposes the Free group by its label', groups[0]?.label === 'Free' && groups[0]?.chain === true && groups[0]?.provider === 'chain:free')
check('chain members live inside the group, not a duplicate provider row', groups[0]?.models.length === 2 && groups[0]?.count === 2)
check('plain provider rows still follow', groups[1]?.provider === 'kilo' && groups[1]?.models.some(model => model.id === 'paid'))
check('selectedModelGroupIndex preselects the current chain group', selectedModelGroupIndex(groups, 'chain:free', 'm1') === 0)
check('selectedModelGroupIndex finds the current single model group', selectedModelGroupIndex(groups, 'kilo', 'paid') === 1)

const groupOnly = groupSelection('free')
check('groupSelection sends blank provider/model + chain', isGroupOnly(groupOnly)
  && groupOnly.provider === '' && groupOnly.model === '' && groupOnly.chain === 'free')

const rows = [{ id: 'free', label: 'Free', links: [], disabled: false, members: [
  { provider: 'kilo', model: 'm1' },
  { provider: 'kilo', model: 'm2' },
] }]
const blankDefault = { provider: '', model: '', chain: 'free' }
check('withDefaultChain completes a blank group-only default',
  withDefaultChain({ provider: '', model: '' }, blankDefault, rows).chain === 'free')
check('withDefaultChain keeps a single-model pick that is also a group member',
  withDefaultChain({ provider: 'kilo', model: 'm2' }, blankDefault, rows).chain === undefined)
check('withDefaultChain leaves a concrete route outside the group alone',
  withDefaultChain({ provider: 'other', model: 'x' }, blankDefault, rows).chain === undefined)
check('currentRefOf highlights chain:<id> and the group head member',
  currentRefOf(groupOnly, rows).provider === 'chain:free' && currentRefOf(groupOnly, rows).model === 'm1')
check('displayModelOf resolves the group head to a non-empty id', displayModelOf(groupOnly, rows) === 'm1')
check('selectionEventProvider reports chain:<id>', selectionEventProvider(groupOnly, 'enpoi') === 'chain:free')
const rep = representativeSelection(groupOnly, rows)
check('representativeSelection fills provider/model for metadata only',
  rep?.provider === 'kilo' && rep?.model === 'm1' && rep?.chain === 'free')

const allOnStored = helperStateFromOrchestration({ personas: {} })
const allOn = intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true }, allOnStored)
check('an unchanged Keeper with no stored seat writes nothing (an absent seat resolves the Free group)',
  allOn.length === 0, JSON.stringify(allOn))
const turnedOn = intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true }, helperStateFromOrchestration({
  capabilities: { tools: { keeper: false } },
  parameters: { context: { keeper: { enabled: false } } },
  personas: {},
}))
const seat = { provider: '', model: '', chain: ONBOARDING_FREE_CHAIN }
check('an explicit Keeper on fills the missing seat as free-group leaf writes',
  turnedOn.some(op => JSON.stringify(op) === JSON.stringify({ op: 'set', path: ['personas', 'keeper', 'provider'], value: seat.provider }))
  && turnedOn.some(op => JSON.stringify(op) === JSON.stringify({ op: 'set', path: ['personas', 'keeper', 'model'], value: seat.model }))
  && turnedOn.some(op => JSON.stringify(op) === JSON.stringify({ op: 'set', path: ['personas', 'keeper', 'chain'], value: seat.chain }))
  && turnedOn.every(op => !(op.path.length === 2 && op.path[0] === 'personas' && op.path[1] === 'keeper'))
  && turnedOn.every(op => !(op.path[0] === 'personas' && op.path[1] === 'compaction')),
  JSON.stringify(turnedOn))
const allOnUnchanged = helperStateFromOrchestration({
  capabilities: { tools: { keeper: true } },
  parameters: { context: { keeper: { enabled: true } } },
  toolGroups: { groups: { board: { enabled: true } } },
  personas: {
    compaction: { provider: '', model: '', chain: 'free' },
    keeper: { provider: '', model: '', chain: 'free' },
  },
})
check('intelligenceWriteOps writes nothing when nothing changed',
  intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true }, allOnUnchanged).length === 0)
const compactionOff = intelligenceWriteOps({ compaction: false, keeper: true, whiteboard: false }, allOnStored)
check('a disabled helper seat is left alone and compaction off writes the mode switch',
  compactionOff.length === 2
  && compactionOff.some(op => JSON.stringify(op) === JSON.stringify({ op: 'set', path: ['parameters', 'compaction', 'mode'], value: 'mechanical' }))
  && compactionOff.every(op => op.path[0] !== 'personas' || op.path[1] !== 'compaction'))
check('whiteboard off still writes its own toggle',
  compactionOff.some(op => JSON.stringify(op.path) === JSON.stringify(['toolGroups', 'groups', 'board', 'enabled']) && op.value === false))
check('keeper off writes both the legacy and v2 fold switches',
  intelligenceWriteOps({ compaction: true, keeper: false, whiteboard: true }, allOnUnchanged)
    .filter(op => op.path[0] === 'capabilities' || op.path[0] === 'parameters').length === 2)

// Point 3: mixed switch state means one Keeper implementation still runs.
const mixedKeeper = helperStateFromOrchestration({
  capabilities: { tools: { keeper: true } },
  parameters: { context: { keeper: { enabled: false } } },
  personas: { keeper: { provider: 'owner', model: 'own' } },
})
check('a mixed Keeper state is shown as running (OR of the two switches)', mixedKeeper.keeper === true)
check('leaving a mixed Keeper state untouched writes nothing',
  intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true }, mixedKeeper).length === 0)
const mixedOff = intelligenceWriteOps({ compaction: true, keeper: false, whiteboard: true }, mixedKeeper)
check('an explicit off from a mixed Keeper state disables the switch still on',
  mixedOff.some(op => JSON.stringify(op) === JSON.stringify({ op: 'set', path: ['capabilities', 'tools', 'keeper'], value: false }))
  && !mixedOff.some(op => op.path[0] === 'personas'),
  JSON.stringify(mixedOff))
const bothOff = helperStateFromOrchestration({
  capabilities: { tools: { keeper: false } },
  parameters: { context: { keeper: { enabled: false } } },
  personas: { keeper: { provider: '', model: '', chain: 'free' } },
})
const bothOn = intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true }, bothOff)
check('an explicit on from both off enables both switches',
  bothOn.some(op => JSON.stringify(op) === JSON.stringify({ op: 'set', path: ['capabilities', 'tools', 'keeper'], value: true }))
  && bothOn.some(op => JSON.stringify(op) === JSON.stringify({ op: 'set', path: ['parameters', 'context', 'keeper', 'enabled'], value: true })),
  JSON.stringify(bothOn))

// Point 2: only the user's changed choices are applied, against the latest document.
const baselineAllOn = helperStateFromOrchestration({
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
check('a Keeper pick made elsewhere while the guide is open is not overwritten',
  intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true }, baselineAllOn, freshOwnerPick).length === 0,
  JSON.stringify(intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true }, baselineAllOn, freshOwnerPick)))
check('changing only whiteboard leaves a concurrent Keeper pick untouched',
  JSON.stringify(intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: false }, baselineAllOn, freshOwnerPick))
    === JSON.stringify([{ op: 'set', path: ['toolGroups', 'groups', 'board', 'enabled'], value: false }]),
  JSON.stringify(intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: false }, baselineAllOn, freshOwnerPick)))
// Keeper was turned off elsewhere while the user changed only the whiteboard:
// after that save, going back and continuing must not turn Keeper on again.
const savedElsewhere = {
  capabilities: { tools: { keeper: false } },
  parameters: { context: { keeper: { enabled: false } } },
  toolGroups: { groups: { board: { enabled: false } } },
}
const savedState = helperStateFromOrchestration(savedElsewhere)
check('continuing again after a save leaves a change made elsewhere alone',
  intelligenceWriteOps(helperChoiceOf(savedState), savedState, savedElsewhere).length === 0
  && intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: false }, savedState, savedElsewhere).length > 0)
const freshPartialSeat = {
  capabilities: { tools: { keeper: false } },
  parameters: { context: { keeper: { enabled: false } } },
  personas: { keeper: { reasoningEffort: 'high' } },
}
const partialFill = intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true }, bothOff, freshPartialSeat)
check('filling a partial Keeper seat uses leaf writes and preserves sibling fields',
  partialFill.every(op => !(op.path.length === 2 && op.path[0] === 'personas' && op.path[1] === 'keeper'))
  && partialFill.some(op => JSON.stringify(op) === JSON.stringify({ op: 'set', path: ['personas', 'keeper', 'chain'], value: 'free' })),
  JSON.stringify(partialFill))
const staleSandbox = { defaultPreset: 'danger-full-access' }
const sandboxPlanner = await import('../src/components/onboardingModel.js') as unknown as Record<string, unknown>
check('sandbox planner does not overwrite an external pick when the user did not change it',
  typeof sandboxPlanner['sandboxWriteOps'] === 'function'
  && (sandboxPlanner['sandboxWriteOps'] as (fresh: unknown, choice: unknown) => unknown[])(staleSandbox, {
    mode: 'workspace-write', baseline: 'workspace-write', storedPresent: false,
  }).length === 0)

check('server marker parse matches the shared Web version',
  serverOnboardingCompleted({ [SERVER_ONBOARDING_FIELD]: SERVER_ONBOARDING_VERSION })
  && !serverOnboardingCompleted({ [SERVER_ONBOARDING_FIELD]: 'old' })
  && !serverOnboardingCompleted(null)
  && !serverOnboardingCompleted([]))

// The Web wizard's marker version is the other half of the shared contract;
// read it from the sibling package when this checkout carries it.
try {
  const { readFileSync } = await import('node:fs')
  const text = readFileSync(resolve('../../packages/client/ui-settings-models/src/client/welcome-wizard.ts'), 'utf8')
  const match = /export const WIZARD_VERSION = '([^']+)'/u.exec(text)
  check('server marker version equals the Web wizard version', match?.[1] === SERVER_ONBOARDING_VERSION, match?.[1])
} catch {
  // The TUI is a self-contained project; the cross-package read is advisory.
}

process.exit(failed === 0 ? 0 : 1)
