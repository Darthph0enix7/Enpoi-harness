/**
 * Focused Host fleet/provider/permission derivations (no Host, no renderer).
 *
 * Pins the Web-parity model: roles + live councils + persona-only seats +
 * the always-present compaction seat produce the same groups; the picker puts
 * model groups first and hides hidden models unless pinned; a built-in Free
 * group's selector member is visible read-only; permission labels and scope
 * copy come from one place.
 *
 * Run: node --import tsx/esm scripts/verify-enpoi-fleet.ts
 */
import assert from 'node:assert/strict'
import {
  buildFleetCategories,
  buildFleetRouteRows,
  chainMemberSelection,
  fleetEfforts,
  fleetRouteLabel,
  type FleetData,
} from '../src/adapter/enpoi-fleet.ts'
import { deriveProviderKeyRef } from '../src/adapter/enpoi-providers.ts'
import { permissionModeLabel, permissionModeNeedsConfirm, permissionScopeNote } from '../src/adapter/enpoi-permission.ts'
import { ADVANCED_HOST_SETTINGS_PAGES, isAdvancedHostSettingsPage, isHostSettingsPage } from '../src/adapter/enpoi-admin-pages.ts'

const data: FleetData = {
  view: undefined,
  roles: [
    { id: 'oracle', label: 'The Oracle', group: 'supervision', seat: true, builtin: true, spawnable: true, available: [] },
    { id: 'fixer', label: 'Fixer', group: 'specialists', seat: true, builtin: true, spawnable: true, available: [] },
    { id: 'skeptic', label: 'Skeptic', group: 'council', seat: true, builtin: true, spawnable: true, available: [] },
  ],
  councils: [
    {
      id: 'roundtable',
      label: 'Architecture Roundtable',
      seats: [{ id: 'skeptic', label: 'Skeptic' }, { id: 'architect', label: 'Architect' }],
      arbiters: ['referee', 'chair'],
      enabled: true,
    },
  ],
  personas: {
    oracle: { provider: 'kilo', model: 'ernie', reasoningEffort: 'high' },
    compaction: null,
    analyst: { provider: 'kilo', model: 'free-1' },
  },
  chains: [
    { id: 'free', label: 'Free', links: [], members: [{ provider: 'kilo', model: 'free-1' }], selectors: [{ when: { zeroPrice: true } }], disabled: false, source: 'builtin', overridesBuiltin: false },
    { id: 'stable', label: 'Stable', links: [{ provider: 'kilo', model: 'paid' }], members: [{ provider: 'kilo', model: 'paid' }], selectors: [], disabled: false, source: 'settings', overridesBuiltin: false },
  ],
  favorites: [{ provider: 'kilo', model: 'free-1' }],
  hidden: { kilo: ['hidden-1'] },
  catalog: {
    groups: [
      { id: 'kilo', name: 'Kilo', models: [
        { id: 'free-1', name: 'Free 1', contextWindow: 65536, reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } },
        { id: 'paid', name: 'Paid' },
        { id: 'hidden-1', name: 'Hidden' },
      ] },
    ],
  },
}

const categories = buildFleetCategories(data)
assert.deepEqual(categories.map(category => category.key), ['supervision', 'specialists', 'council:roundtable', 'council', 'ungrouped'])
assert.deepEqual(categories[0]?.seats.map(seat => seat.id), ['oracle', 'compaction'])
assert.deepEqual(categories[2]?.seats.map(seat => seat.id), ['skeptic', 'architect'])
assert.deepEqual(categories[3]?.seats.map(seat => seat.id), ['referee', 'chair'])
assert.deepEqual(categories[4]?.seats.map(seat => seat.id), ['analyst'])
assert.equal(categories[0]?.seats[1]?.defaultLabel, 'inherit session model')
assert.equal(fleetRouteLabel(data.personas['oracle']!), 'kilo/ernie · high')

const rows = buildFleetRouteRows(data)
assert.equal(rows[0]?.kind, 'header')
assert.match(rows[0]?.label ?? '', /Model group · Free/)
assert.ok(rows.some(row => row.kind === 'route' && row.chain === 'free' && row.model === 'free-1'))
assert.ok(!rows.some(row => row.model === 'hidden-1'), 'hidden model is not in the picker')
const pinned = buildFleetRouteRows(data, '', { favoritesOnly: true })
assert.ok(pinned.every(row => row.kind === 'header' || row.model === 'free-1'))
const searched = buildFleetRouteRows(data, 'hidden')
assert.ok(!searched.some(row => row.model === 'hidden-1'), 'a hidden model stays hidden even when searched')
assert.deepEqual(fleetEfforts(data, 'kilo', 'free-1').map(effort => effort.id), ['low', 'high'])
assert.deepEqual(chainMemberSelection({ provider: 'kilo', model: 'free-1', effort: 'low' }, 'free'), {
  provider: 'kilo', model: 'free-1', chain: 'free', reasoningEffort: 'low',
})

assert.equal(deriveProviderKeyRef('my-route'), 'MY_ROUTE_API_KEY')
assert.equal(permissionModeLabel('read-only'), 'Read Only')
assert.equal(permissionModeLabel('danger-full-access'), 'Full access')
assert.equal(permissionModeNeedsConfirm('danger-full-access'), true)
assert.equal(permissionModeNeedsConfirm('auto'), true)
assert.equal(permissionModeNeedsConfirm('workspace-write'), false)
assert.match(permissionScopeNote('default'), /new sessions/)
assert.match(permissionScopeNote('session'), /this session only/)

assert.equal(ADVANCED_HOST_SETTINGS_PAGES.length, 7)
assert.equal(isAdvancedHostSettingsPage('fleet'), true)
assert.equal(isAdvancedHostSettingsPage('permissions'), false)
assert.equal(isHostSettingsPage('fleet'), true)
assert.equal(isHostSettingsPage('permissions'), true)

console.log('verify-enpoi-fleet: OK (fleet groups, picker precedence, permission labels, provider key refs)')
