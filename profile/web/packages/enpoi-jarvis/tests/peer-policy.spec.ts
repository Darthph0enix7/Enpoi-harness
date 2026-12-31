import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createPeerSessionWorkspaceResolver, decidePeerTool, decidePeerToolAsync, resolvePeerPolicy, type PeerSessionWorkspaceResolver } from '../src/peer-policy.ts'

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
  // Ordinary commands, edits and renames follow the device's own mode.
  expect(decidePeerTool('peer_exec', { device: 'pc', cwd: '~/work', command: 'ls' }, restricted, home)).toMatchObject({ kind: 'allow' })
  expect(decidePeerTool('peer_fs_write', { device: 'pc', path: '~/work/a' }, restricted, home)).toMatchObject({ kind: 'allow' })
  expect(decidePeerTool('peer_fs_edit', { device: 'pc', path: '~/work/a' }, restricted, home)).toMatchObject({ kind: 'allow' })
  expect(decidePeerTool('peer_rename', { alias: 'pc', sessionId: 's1', title: 'x' }, restricted, home)).toMatchObject({ kind: 'allow' })
  expect(decidePeerTool('peer_settings_set', { alias: 'self', changes: [] }, restricted, home)).toMatchObject({ kind: 'allow' })
  // Destructive commands, device approval/revocation, sharing and widening access ask.
  expect(decidePeerTool('peer_exec', { device: 'pc', cwd: '~/work', command: 'rm -rf build' }, restricted, home)).toMatchObject({ kind: 'ask' })
  expect(decidePeerTool('peer_exec', { device: 'pc', cwd: '~/work', command: 'pip uninstall foo' }, restricted, home)).toMatchObject({ kind: 'ask' })
  expect(decidePeerTool('device_approve', { device: 'pc' }, restricted, home)).toMatchObject({ kind: 'ask' })
  expect(decidePeerTool('device_refuse', { device: 'pc' }, restricted, home)).toMatchObject({ kind: 'ask' })
  expect(decidePeerTool('device_revoke', { device: 'pc' }, restricted, home)).toMatchObject({ kind: 'ask' })
  expect(decidePeerTool('device_sharing_set', { device: 'pc' }, restricted, home)).toMatchObject({ kind: 'ask' })
  expect(decidePeerTool('device_mode_set', { device: 'pc', mode: 'allow' }, restricted, home)).toMatchObject({ kind: 'ask' })
  expect(decidePeerTool('peer_update', { alias: 'self' }, restricted, home)).toMatchObject({ kind: 'ask' })
  expect(decidePeerTool('peer_restart', { alias: 'self' }, restricted, home)).toMatchObject({ kind: 'ask' })
  const optedIn = resolvePeerPolicy({ allowedDevices: ['pc'], allowedWorkspaces: ['~/work'], allowDestructive: true }, { pairingsPath, home })
  expect(decidePeerTool('peer_exec', { device: 'pc', cwd: '~/work', command: 'rm -rf build' }, optedIn, home)).toMatchObject({ kind: 'allow' })
  // Non-peer tools are outside this policy.
  expect(decidePeerTool('read', {}, restricted, home)).toBeUndefined()
})


describe('caller-side existing-session workspace resolution (W113 follow-up)', () => {
  it('bounds pathless session operations by the resolved existing session workspace', async () => {
    const { pairingsPath, home } = fixture()
    const policy = resolvePeerPolicy({}, { pairingsPath, home })
    const resolver: PeerSessionWorkspaceResolver = async () => ({ status: 'exists', cwd: '/home/operator/work/project', source: 'peer_sessions' })
    await expect(decidePeerToolAsync('peer_ask', { alias: 'pc', message: 'hi' }, policy, { home, resolveSessionWorkspace: resolver }))
      .resolves.toMatchObject({ kind: 'allow' })
    const denied = await decidePeerToolAsync('peer_read', { alias: 'pc', sessionId: 'sess-1' }, policy, { home, resolveSessionWorkspace: resolver })
    expect(denied?.kind).toBe('allow')

    const outsideResolver: PeerSessionWorkspaceResolver = async () => ({ status: 'exists', cwd: '/etc/ssl', source: 'peer_sessions' })
    const deniedOutside = await decidePeerToolAsync('peer_ask', { alias: 'pc', message: 'hi' }, policy, { home, resolveSessionWorkspace: outsideResolver })
    expect(deniedOutside).toMatchObject({ kind: 'ask' })
    expect(deniedOutside?.reason).toContain('outside the Jarvis peer allowedWorkspaces')

    const unknownResolver: PeerSessionWorkspaceResolver = async () => ({ status: 'unknown', source: 'unknown' })
    expect((await decidePeerToolAsync('peer_read', { alias: 'pc' }, policy, { home, resolveSessionWorkspace: unknownResolver }))?.kind).toBe('ask')
    const absentResolver: PeerSessionWorkspaceResolver = async () => ({ status: 'absent', source: 'peer_sessions' })
    expect((await decidePeerToolAsync('peer_ask', { alias: 'pc', message: 'hi' }, policy, { home, resolveSessionWorkspace: absentResolver }))?.kind).toBe('allow')
  })

  it('treats peer_archive as ordinary and still checks the resolved workspace', async () => {
    const { pairingsPath, home } = fixture()
    const policy = resolvePeerPolicy({}, { pairingsPath, home })
    const okResolver: PeerSessionWorkspaceResolver = async () => ({ status: 'exists', cwd: '~/work', source: 'peer_sessions' })
    expect((await decidePeerToolAsync('peer_archive', { alias: 'pc', sessionId: 's1' }, policy, { home, resolveSessionWorkspace: okResolver }))?.kind).toBe('allow')
    const badResolver: PeerSessionWorkspaceResolver = async () => ({ status: 'exists', cwd: '/etc', source: 'peer_sessions' })
    expect((await decidePeerToolAsync('peer_archive', { alias: 'pc', sessionId: 's1' }, policy, { home, resolveSessionWorkspace: badResolver }))?.kind).toBe('ask')
  })

  it('resolves adapter session create without a path only when adopting', async () => {
    const { pairingsPath, home } = fixture()
    const policy = resolvePeerPolicy({}, { pairingsPath, home })
    const resolver: PeerSessionWorkspaceResolver = async () => ({ status: 'exists', cwd: '/etc', source: 'peer_state' })
    // New-session peer_create names no existing session; the target enforces its create scope.
    expect((await decidePeerToolAsync('peer_create', { device: 'pc' }, policy, { home, resolveSessionWorkspace: resolver }))?.kind).toBe('allow')
    // Adopting an existing session resolves that session's workspace and asks when outside.
    expect((await decidePeerToolAsync('peer_create', { device: 'pc', sessionId: 's1' }, policy, { home, resolveSessionWorkspace: resolver }))?.kind).toBe('ask')
  })

  it('resolves self sessions through the mounted local peer service', async () => {
    const { pairingsPath } = fixture()
    const resolver = createPeerSessionWorkspaceResolver({
      pairingsPath,
      localService: () => ({
        state: async () => ({ target: { sessionId: 'self-session' } }),
        sessions: async (request: unknown) => {
          expect(request).toMatchObject({ alias: 'self', query: 'self-session' })
          return { sessions: [{ sessionId: 'self-session', cwd: '/home/operator/work', bound: true }] }
        },
      }),
    })
    await expect(resolver({ alias: 'self', sessionId: 'self-session' })).resolves.toMatchObject({
      status: 'exists', cwd: '/home/operator/work', source: 'peer_sessions',
    })
  })

  it('resolves remote sessions through peer.sessions over the carrier', async () => {
    const { pairingsPath } = fixture()
    const seen: string[] = []
    const resolver = createPeerSessionWorkspaceResolver({
      pairingsPath,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        seen.push(new URL(url).pathname)
        const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string }
        expect(body.method).toBe('peer/sessions')
        return new Response(JSON.stringify({
          result: { ok: true, value: { sessions: [{ sessionId: 'sess-remote', cwd: '/home/operator/remote-work', bound: false }] } },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }) as typeof fetch,
    })
    await expect(resolver({ alias: 'pc', sessionId: 'sess-remote' })).resolves.toMatchObject({
      status: 'exists', cwd: '/home/operator/remote-work', source: 'peer_sessions',
    })
    expect(seen).toEqual(['/api/peer/sessions'])
  })
})
