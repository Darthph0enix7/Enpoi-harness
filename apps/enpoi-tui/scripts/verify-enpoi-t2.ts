/**
 * T2 gate: Host settings page vocabulary, admin helpers and command routing.
 * Runs without a Host; the live mutations are exercised by the PTY harness.
 */
import assert from 'node:assert/strict'
import { HOST_SETTINGS_PAGES, isHostSettingsPage } from '../src/adapter/enpoi-admin-pages.ts'
import {
  HostUnavailableError,
  currentAttach,
  attachAvailable,
  orchestrationValue,
  recordField,
} from '../src/adapter/enpoi-admin.ts'
import { LOCAL_COMMANDS, localCommandRequirement } from '../src/commands.ts'

assert.equal(HOST_SETTINGS_PAGES.length, 9)
assert.deepEqual(HOST_SETTINGS_PAGES.map(page => page.id), [
  'permissions', 'models', 'capabilities', 'tool-groups',
  'skills', 'mcp', 'plugins', 'theme', 'update',
])
assert.equal(isHostSettingsPage('roles'), false)
assert.equal(isHostSettingsPage('permissions'), true)
assert.equal(isHostSettingsPage('settings'), false)

const previous = process.env.ENPOI_HOST_URL
process.env.ENPOI_HOST_URL = 'http://127.0.0.1:4321/base/?token=abc'
try {
  assert.equal(attachAvailable(), true)
  const attach = currentAttach()
  assert.equal(attach?.baseUrl, 'http://127.0.0.1:4321/base/')
  assert.equal(attach?.token, 'abc')
} finally {
  if (previous === undefined) delete process.env.ENPOI_HOST_URL
  else process.env.ENPOI_HOST_URL = previous
}

const missing = new HostUnavailableError()
assert.equal(missing.code, 'host-unavailable')
assert.match(missing.message, /not available from this Host/u)

assert.deepEqual(orchestrationValue({ value: { permissions: { tools: { bash: 'ask' } } } }), {
  permissions: { tools: { bash: 'ask' } },
})
assert.deepEqual(orchestrationValue({ value: [] }), {})
assert.deepEqual(recordField({ a: { b: 1 }, c: [] }, 'a'), { b: 1 })
assert.deepEqual(recordField({ a: { b: 1 } }, 'c'), {})

for (const name of ['capabilities', 'fleet', 'toolgroups', 'files', 'whiteboard', 'usage']) {
  assert.ok(LOCAL_COMMANDS.some(command => command.name === name), `${name} command missing`)
  assert.equal(localCommandRequirement(name), 'any')
}

console.log('verify-enpoi-t2: OK (pages, attach resolution, admin helpers, command routing)')
