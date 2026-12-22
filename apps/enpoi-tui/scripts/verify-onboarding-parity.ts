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
import { modelGroupsOf, selectedModelGroupIndex, intelligenceWriteOps, ONBOARDING_FREE_CHAIN } from '../src/components/onboardingModel.js'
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
check('withDefaultChain adopts the chain for a default-group member',
  withDefaultChain({ provider: 'kilo', model: 'm2' }, blankDefault, rows).chain === 'free')
check('withDefaultChain leaves a concrete route outside the group alone',
  withDefaultChain({ provider: 'other', model: 'x' }, blankDefault, rows).chain === undefined)
check('currentRefOf highlights chain:<id> and the group head member',
  currentRefOf(groupOnly, rows).provider === 'chain:free' && currentRefOf(groupOnly, rows).model === 'm1')
check('displayModelOf resolves the group head to a non-empty id', displayModelOf(groupOnly, rows) === 'm1')
check('selectionEventProvider reports chain:<id>', selectionEventProvider(groupOnly, 'enpoi') === 'chain:free')
const rep = representativeSelection(groupOnly, rows)
check('representativeSelection fills provider/model for metadata only',
  rep?.provider === 'kilo' && rep?.model === 'm1' && rep?.chain === 'free')

const allOn = intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true })
check('intelligenceWriteOps writes four ops when all helpers are on', allOn.length === 4)
const seat = { provider: '', model: '', chain: ONBOARDING_FREE_CHAIN }
check('enabled helper seats are the free group, never a pinned model',
  JSON.stringify(allOn[2]) === JSON.stringify({ op: 'set', path: ['personas', 'compaction'], value: seat })
  && JSON.stringify(allOn[3]) === JSON.stringify({ op: 'set', path: ['personas', 'keeper'], value: seat }))
const compactionOff = intelligenceWriteOps({ compaction: false, keeper: true, whiteboard: false })
check('a disabled helper seat is left alone', compactionOff.length === 3
  && compactionOff.every(op => op.path[0] !== 'personas' || op.path[1] !== 'compaction'))
check('whiteboard off still writes its own toggle',
  compactionOff.some(op => JSON.stringify(op.path) === JSON.stringify(['toolGroups', 'groups', 'whiteboard', 'enabled']) && op.value === false))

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
