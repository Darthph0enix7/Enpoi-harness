/**
 * Focused Wave-3A checks: the session-manager command/shortcut surface and the
 * deterministic preset identity. Pure derivations only, so this runs headless.
 *
 * Run: `node --import tsx/esm scripts/verify-wave3a.ts`
 */
import assert from 'node:assert/strict'
import { LOCAL_COMMANDS, isLocalCommandName, localCommandRequirement } from '../src/commands.js'
import { SHORTCUT_ACTIONS, effectiveComboString } from '../src/utils/keymap.js'
import { presetAccent, presetLabel } from '../src/presetColors.js'
import { ARCHIVED_RAIL_ID, menuActionsFor, type RailEntry } from '../src/screens/sessionSupervisor/model.js'

const names = new Set(LOCAL_COMMANDS.map(command => command.name))
for (const name of ['sessions', 's', 'resume', 'new', 'export', 'attach']) {
  assert.ok(names.has(name), `/${name} is a local command`)
  assert.ok(isLocalCommandName(`/${name}`), `/${name} resolves as a local command`)
}
assert.equal(localCommandRequirement('sessions'), 'resume')
assert.equal(localCommandRequirement('s'), 'resume')

const shortcuts = new Map(SHORTCUT_ACTIONS.map(action => [action.id, action.defaults]))
assert.deepEqual(shortcuts.get('sessions'), ['alt+x'])
assert.deepEqual(shortcuts.get('feedbackUp'), ['alt+g'])
assert.deepEqual(shortcuts.get('feedbackDown'), ['alt+h'])
assert.equal(effectiveComboString('sessions'), 'alt+x')
assert.equal(effectiveComboString('presetCycle'), 'alt+p')

const first = presetAccent('standard')
assert.ok(first !== undefined && /^#[0-9A-F]{6}$/iu.test(first))
assert.equal(presetAccent('standard'), first, 'same preset -> same accent')
assert.notEqual(presetAccent('standard'), presetAccent('ptc'), 'different presets differ')
assert.equal(presetLabel('ptc'), 'Ptc')
assert.equal(presetLabel('my-agent_2'), 'My Agent 2')
assert.equal(presetLabel('standard', 'Standard'), 'Standard')

const archived = { id: ARCHIVED_RAIL_ID, path: ARCHIVED_RAIL_ID, title: 'Archived', present: true, sessionCount: 1, from: 'archived' } satisfies RailEntry
assert.deepEqual(menuActionsFor(archived), ['edit'], 'Archived is a view, not a workspace registration')

console.log('verify-wave3a: OK (commands, shortcuts, preset identity, archived rail)')
