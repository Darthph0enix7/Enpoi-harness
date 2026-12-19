import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { decidePeerTool, resolvePeerPolicy } from '../src/peer-policy.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

const PAIRINGS = `version: 1
device: serverlocal
pairings:
  - alias: pc
    peer: mainpc
    endpoint: http://100.98.71.68:3080
  - alias: macbook
    peer: macbook
    endpoint: https://macbook.example:8443
`

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-peer-policy-'))
  roots.push(root)
  const pairingsPath = join(root, 'pairings.yaml')
  writeFileSync(pairingsPath, PAIRINGS)
  return { pairingsPath, home: '/home/operator' }
}

it('defaults to self plus every paired device and the home workspace', () => {
  const { pairingsPath, home } = fixture()
  const policy = resolvePeerPolicy({}, { pairingsPath, home })
  expect(policy.allowedDevices).toEqual(['self', 'pc', 'macbook'])
  expect(policy.allowedWorkspaces).toEqual(['/home/operator'])
  expect(decidePeerTool('peer_status', { alias: 'self' }, policy, home)).toMatchObject({ kind: 'allow' })
  expect(decidePeerTool('peer_status', { alias: 'pc' }, policy, home)).toMatchObject({ kind: 'allow' })
  expect(decidePeerTool('peer_sessions', { device: 'mainpc' }, policy, home)).toMatchObject({ kind: 'allow' })
  expect(decidePeerTool('peer_status', { alias: 'unknown-device' }, policy, home)).toMatchObject({ kind: 'ask' })
  expect(decidePeerTool('peer_create', { device: 'pc', cwd: '~/work/project' }, policy, home)).toMatchObject({ kind: 'allow' })
  expect(decidePeerTool('peer_create', { device: 'pc', cwd: '/etc' }, policy, home)).toMatchObject({ kind: 'ask' })
})

it('honors operator device/workspace lists and destructive opt-in', () => {
  const { pairingsPath, home } = fixture()
  const restricted = resolvePeerPolicy({ allowedDevices: ['self', 'pc'], allowedWorkspaces: ['~/work'] }, { pairingsPath, home })
  expect(decidePeerTool('peer_status', { alias: 'pc' }, restricted, home)).toMatchObject({ kind: 'allow' })
  expect(decidePeerTool('peer_status', { alias: 'macbook' }, restricted, home)).toMatchObject({ kind: 'ask' })
  expect(decidePeerTool('peer_fs_read', { device: 'pc', path: '~/work/a.txt' }, restricted, home)).toMatchObject({ kind: 'allow' })
  expect(decidePeerTool('peer_fs_read', { device: 'pc', path: '~/secrets/a.txt' }, restricted, home)).toMatchObject({ kind: 'ask' })
  // Destructive peer-admin stays ask even for an allowed device/workspace.
  expect(decidePeerTool('peer_exec', { device: 'pc', cwd: '~/work', command: 'ls' }, restricted, home)).toMatchObject({ kind: 'ask' })
  expect(decidePeerTool('peer_fs_write', { device: 'pc', path: '~/work/a' }, restricted, home)).toMatchObject({ kind: 'ask' })
  expect(decidePeerTool('peer_settings_set', { alias: 'self', changes: [] }, restricted, home)).toMatchObject({ kind: 'ask' })
  expect(decidePeerTool('peer_update', { alias: 'self' }, restricted, home)).toMatchObject({ kind: 'ask' })
  expect(decidePeerTool('peer_restart', { alias: 'self' }, restricted, home)).toMatchObject({ kind: 'ask' })
  const optedIn = resolvePeerPolicy({ allowedDevices: ['pc'], allowedWorkspaces: ['~/work'], allowDestructive: true }, { pairingsPath, home })
  expect(decidePeerTool('peer_exec', { device: 'pc', cwd: '~/work', command: 'ls' }, optedIn, home)).toMatchObject({ kind: 'allow' })
  // Non-peer tools are outside this policy.
  expect(decidePeerTool('read', {}, restricted, home)).toBeUndefined()
})
