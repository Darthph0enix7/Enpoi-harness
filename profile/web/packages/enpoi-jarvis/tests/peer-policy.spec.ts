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
  // Destructive commands and peer update/restart ask with the userConfirmed hint.
  const destructive = decidePeerTool('peer_exec', { device: 'pc', cwd: '~/work', command: 'rm -rf build' }, restricted, home)
  expect(destructive).toMatchObject({ kind: 'ask' })
  expect(destructive?.reason).toContain('userConfirmed: true')
  expect(decidePeerTool('peer_exec', { device: 'pc', cwd: '~/work', command: 'pip uninstall foo' }, restricted, home)).toMatchObject({ kind: 'ask' })
  expect(decidePeerTool('peer_exec', { device: 'pc', cwd: '~/work', command: 'rm -rf build', userConfirmed: true }, restricted, home)).toMatchObject({ kind: 'allow' })
  expect(decidePeerTool('peer_update', { alias: 'self' }, restricted, home)).toMatchObject({ kind: 'ask' })
  expect(decidePeerTool('peer_update', { alias: 'self', userConfirmed: true }, restricted, home)).toMatchObject({ kind: 'allow' })
  expect(decidePeerTool('peer_restart', { alias: 'self' }, restricted, home)).toMatchObject({ kind: 'ask' })
  expect(decidePeerTool('peer_restart', { alias: 'self', userConfirmed: true }, restricted, home)).toMatchObject({ kind: 'allow' })
  // Device tools use their own userConfirmed gate; the policy adds no question.
  expect(decidePeerTool('device_approve', { name: 'new-laptop' }, restricted, home)).toMatchObject({ kind: 'allow' })
  expect(decidePeerTool('device_approve', { name: 'new-laptop', userConfirmed: true }, restricted, home)).toMatchObject({ kind: 'allow' })
  expect(decidePeerTool('device_refuse', { requestId: 'r1' }, restricted, home)).toMatchObject({ kind: 'allow' })
  expect(decidePeerTool('device_revoke', { deviceId: 'unknown-id' }, restricted, home)).toMatchObject({ kind: 'allow' })
  expect(decidePeerTool('device_sharing_set', { deviceId: 'unknown-id', action: 'set-paired-providers' }, restricted, home)).toMatchObject({ kind: 'allow' })
  expect(decidePeerTool('device_mode_set', { device: 'pc', mode: 'allow' }, restricted, home)).toMatchObject({ kind: 'allow' })
  expect(decidePeerTool('device_mode_set', { device: 'macbook', mode: 'allow' }, restricted, home)).toMatchObject({ kind: 'ask' })
  // peer_settings_set asks only when it widens access.
  expect(decidePeerTool('peer_settings_set', { alias: 'self', changes: [{ kind: 'default-model', provider: 'p', model: 'm' }] }, restricted, home)).toMatchObject({ kind: 'allow' })
  expect(decidePeerTool('peer_settings_set', { alias: 'self', changes: [{ kind: 'provider-enabled', provider: 'p', enabled: true }] }, restricted, home)).toMatchObject({ kind: 'ask' })
  expect(decidePeerTool('peer_settings_set', { alias: 'self', changes: [{ kind: 'provider-enabled', provider: 'p', enabled: true }], userConfirmed: true }, restricted, home)).toMatchObject({ kind: 'allow' })
  expect(decidePeerTool('peer_settings_set', { alias: 'self', changes: [{ kind: 'model-visibility', provider: 'p', model: 'm', hidden: false }] }, restricted, home)).toMatchObject({ kind: 'ask' })
  expect(decidePeerTool('peer_settings_set', { alias: 'self', changes: [{ kind: 'model-visibility', provider: 'p', model: 'm', hidden: true }] }, restricted, home)).toMatchObject({ kind: 'allow' })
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

it('recognizes destructive commands across Windows, macOS and Linux without obvious false positives', () => {
  const { pairingsPath, home } = fixture()
  const policy = resolvePeerPolicy({ allowedDevices: ['pc'], allowedWorkspaces: ['~/work'] }, { pairingsPath, home })
  const destructive = [
    'rm file.txt',
    'rm -rf build',
    'sudo rm -r /tmp/x',
    'Remove-Item -Recurse C:\\temp',
    'Remove-Item -Force file.txt',
    'ri -Recurse C:\\temp',
    'del /s /q C:\\temp',
    'rd /s /q C:\\temp',
    'Clear-Disk -Number 1',
    'Format-Volume -DriveLetter D',
    'diskpart',
    'diskutil eraseDisk APFS Disk /dev/disk2',
    'find . -name "*.tmp" -delete',
    'docker compose down -v',
    'docker-compose down -v',
    'git reset --hard HEAD~1',
    'psql -c "DROP DATABASE prod"',
    'sqlite3 db "DROP TABLE users"',
    'pip uninstall foo',
    'npm uninstall foo',
    'apt-get purge foo',
    'dd if=/dev/zero of=/dev/sda',
    'mkfs.ext4 /dev/sdb1',
    'shred -u secret.txt',
    'truncate -s 0 file',
    'format C:',
  ]
  for (const command of destructive) {
    expect(decidePeerTool('peer_exec', { device: 'pc', cwd: '~/work', command }, policy, home), command).toMatchObject({ kind: 'ask' })
  }
  const safe = [
    'echo uninstall',
    'grep -r truncate .',
    'npm run format',
    'ls -la',
    'git status',
    'docker compose up -d',
    'git reset --soft HEAD~1',
    'echo "rm -rf is dangerous"',
  ]
  for (const command of safe) {
    expect(decidePeerTool('peer_exec', { device: 'pc', cwd: '~/work', command }, policy, home), command).toMatchObject({ kind: 'allow' })
  }
  // argv list and stdin script are inspected too.
  expect(decidePeerTool('peer_exec', { device: 'pc', cwd: '~/work', args: ['rm', '-rf', 'build'] }, policy, home)).toMatchObject({ kind: 'ask' })
  expect(decidePeerTool('peer_exec', { device: 'pc', cwd: '~/work', command: 'bash', stdin: 'rm -rf build' }, policy, home)).toMatchObject({ kind: 'ask' })
})

it('parses simple commands, wrappers, substitutions and nested shells for destructive commands', () => {
  const { pairingsPath, home } = fixture()
  const policy = resolvePeerPolicy({ allowedDevices: ['pc'], allowedWorkspaces: ['~/work'] }, { pairingsPath, home })
  const destructive = [
    'cd /tmp\nrm -rf x',
    'if true; then rm -rf x; fi',
    '/bin/rm -rf x',
    'bash -c "rm -rf x"',
    'ls | xargs rm -f',
    '$(rm x)',
    '`rm x`',
    'dsh uninstall',
    'sudo -u root /bin/rm -rf x',
    'doas rm -rf x',
    'env VAR=x rm -rf x',
    'VAR=x rm -rf x',
    'nohup rm -rf x &',
    'time -p rm -rf x',
    'command rm -rf x',
    'exec rm -rf x',
    'xargs -0 rm -rf',
    'sh -c \'rm -rf x\'',
    'zsh -lc "rm -rf x"',
    'fish -c "rm -rf x"',
    'cmd /c "del /s x"',
    'powershell -Command "Remove-Item -Recurse x"',
    'pwsh -Command "Clear-Disk -Number 1"',
    'echo "rm -rf x" | sh',
    'printf "rm -rf x" | bash',
    'sh <<EOF\nrm -rf x\nEOF',
    'sh <<< "rm -rf x"',
    'cat <<EOF | sh\nrm -rf x\nEOF',
    'psql -c "DROP DATABASE prod"',
    'sqlite3 db "DROP TABLE users"',
    'psql <<EOF\nDROP TABLE users;\nEOF',
    'echo "DROP TABLE users" | psql',
    'Remove-Item -Recurse C:\\temp',
    'ri -Force file.txt',
    'del /s /q C:\\temp',
    'rd /s /q C:\\temp',
    'Clear-Disk -Number 1',
    'Format-Volume -DriveLetter D',
    'diskpart',
    'diskutil eraseDisk APFS Disk /dev/disk2',
    'find . -name "*.tmp" -delete',
    'docker compose down -v',
    'docker-compose down -v',
    'git reset --hard HEAD~1',
    'git clean -fd',
    'npm uninstall foo',
    'winget uninstall foo',
  ]
  for (const command of destructive) {
    expect(decidePeerTool('peer_exec', { device: 'pc', cwd: '~/work', command }, policy, home), command).toMatchObject({ kind: 'ask' })
  }
  const safe = [
    'echo "rm -rf is dangerous"',
    'echo uninstall',
    'grep -r truncate .',
    'npm run format',
    'git status',
    'git commit -m "drop table support"',
    'grep "DROP TABLE" x.sql',
    'cat <<EOF\nrm -rf x\nEOF',
    'cat <<< "rm -rf x"',
    'echo "rm -rf x" | cat',
    'bash -c "echo uninstall"',
    'bash -c "npm run format"',
    'bash -c "git commit -m \\"drop table support\\""',
    'bash -c "grep \\"DROP TABLE\\" x.sql"',
    'command -v rm',
    'rm --help',
    'git reset --soft HEAD~1',
    'docker compose up -d',
    'diskutil list',
  ]
  for (const command of safe) {
    expect(decidePeerTool('peer_exec', { device: 'pc', cwd: '~/work', command }, policy, home), command).toMatchObject({ kind: 'allow' })
  }
  // stdin is a shell script only when fed to a shell.
  expect(decidePeerTool('peer_exec', { device: 'pc', cwd: '~/work', command: 'sh', stdin: 'rm -rf x' }, policy, home)).toMatchObject({ kind: 'ask' })
  expect(decidePeerTool('peer_exec', { device: 'pc', cwd: '~/work', command: 'cat', stdin: 'rm -rf x' }, policy, home)).toMatchObject({ kind: 'allow' })
  expect(decidePeerTool('peer_exec', { device: 'pc', cwd: '~/work', command: 'bash -c "cat"', stdin: 'rm -rf x' }, policy, home)).toMatchObject({ kind: 'allow' })
  // 100 KB input stays linear and does not hang.
  const huge = `echo ${'a'.repeat(100_000)}`
  expect(decidePeerTool('peer_exec', { device: 'pc', cwd: '~/work', command: huge }, policy, home)).toMatchObject({ kind: 'allow' })
  const hugeDestructive = `rm -rf ${'a'.repeat(100_000)}`
  expect(decidePeerTool('peer_exec', { device: 'pc', cwd: '~/work', command: hugeDestructive }, policy, home)).toMatchObject({ kind: 'ask' })
})

it('covers wrapper value options, ssh, git/docker global options and raw-device redirects', () => {
  const { pairingsPath, home } = fixture()
  const policy = resolvePeerPolicy({ allowedDevices: ['pc'], allowedWorkspaces: ['~/work'] }, { pairingsPath, home })
  const destructive = [
    'ls | xargs -0 -n 1 rm',
    'ls | xargs -n1 rm',
    'ls | xargs --max-args=1 rm',
    'timeout 5 rm x',
    'timeout -s KILL 5 rm x',
    'timeout --signal=KILL 5 rm x',
    'timeout -k 2 5 rm x',
    'nice -n 5 rm x',
    'nice -n5 rm x',
    'nice --adjustment=5 rm x',
    'ionice -c 2 -n 5 rm x',
    'stdbuf -oL rm x',
    'setsid rm x',
    'ssh host rm -rf x',
    'ssh -p 22 host rm -rf x',
    'ssh -o StrictHostKeyChecking=no host rm -rf x',
    'ssh host "rm -rf x"',
    'ssh host bash -c "rm -rf x"',
    'git -C /x reset --hard',
    'git -c core.pager=cat reset --hard',
    'git --git-dir=/x reset --hard',
    'git --work-tree /x reset --hard',
    'docker --context prod compose down -v',
    'docker -H tcp://host rm x',
    'docker --context=prod rm x',
    'echo ok > /dev/sda',
    'echo ok >> /dev/sda',
    'echo ok >| /dev/sda',
    'echo ok >/dev/sda',
    'echo ok 2>/dev/sda',
    'echo ok > /dev/nvme0n1',
    'echo ok > /dev/hda',
    'echo ok > /dev/vda',
    'echo ok > /dev/mmcblk0',
    'echo ok > /dev/disk/by-id/foo',
    'echo ok > /dev/rdisk2',
    'echo ok > \\\\.\\PhysicalDrive0',
    'echo ok | tee /dev/sda',
    'tee -a /dev/sda',
  ]
  for (const command of destructive) {
    expect(decidePeerTool('peer_exec', { device: 'pc', cwd: '~/work', command }, policy, home), command).toMatchObject({ kind: 'ask' })
  }
  const safe = [
    'timeout 5 ls',
    'nice -n 5 make',
    'ssh host uptime',
    'ssh host "echo rm -rf x"',
    'ls | xargs -n 1 echo',
    'git -C /x status',
    'git -c core.pager=cat status',
    'docker --context prod ps',
    'echo ok > /dev/null',
    'echo rm > notes.txt',
    'ls 2>/dev/null',
    'echo ok | tee /dev/null',
    'tee notes.txt',
  ]
  for (const command of safe) {
    expect(decidePeerTool('peer_exec', { device: 'pc', cwd: '~/work', command }, policy, home), command).toMatchObject({ kind: 'allow' })
  }
  // Linear-time stress inputs.
  const stress = [
    '('.repeat(100_000),
    '`'.repeat(100_000),
    'a;'.repeat(50_000),
    'timeout 5 '.repeat(10_000),
  ]
  for (const command of stress) {
    expect(decidePeerTool('peer_exec', { device: 'pc', cwd: '~/work', command }, policy, home), command.slice(0, 20)).toMatchObject({ kind: 'allow' })
  }
})

it('treats short options as case-sensitive when skipping wrapper values', () => {
  const policy = resolvePeerPolicy({} as never)
  const kind = (command: string) => decidePeerTool('peer_exec', { alias: 'self', command }, policy)?.kind
  for (const command of ['sudo -H rm x', 'sudo -h host rm x', 'docker -H tcp://host rm x', 'ls | xargs -p rm', 'ls | xargs -i rm {}', 'ls | xargs -I {} rm {}', 'env -C /tmp rm x', '{ rm x; }', 'f() { rm x; }', 'find . -exec rm {} +', 'rm a{b,c}', 'echo ok >| /dev/sda']) {
    expect(kind(command), command).toBe('ask')
  }
  for (const command of ['sudo -H ls', 'docker -H tcp://host ps', 'ls | xargs -I {} echo {}']) {
    expect(kind(command), command).toBe('allow')
  }
})
