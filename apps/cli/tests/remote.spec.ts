import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readRemoteEnabled, runRemote, writeRemoteEnabled } from '../src/remote.ts'

const roots: string[] = []
function fixture(document = '- id: other\n  name: x\n'): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-remote-'))
  roots.push(dir)
  writeFileSync(join(dir, 'cordis.patch.yml'), document)
  return dir
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('dsh remote', () => {
  it('defaults off and round-trips the switch without disturbing other rows', async () => {
    const profileDir = fixture()
    expect(readRemoteEnabled({ profileDir })).toBe(false)
    await writeRemoteEnabled(true, { profileDir })
    expect(readRemoteEnabled({ profileDir })).toBe(true)
    const text = readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8')
    expect(text).toContain('id: other')
    expect(text).toMatch(/id: connections[\s\S]*enabled: true/)
    await writeRemoteEnabled(false, { profileDir })
    expect(readRemoteEnabled({ profileDir })).toBe(false)
  })

  it('reads a row inserted by a bundle patch', async () => {
    const profileDir = fixture([
      '- insert:',
      '    - id: connections',
      '      name: "@deepseek-ai/dsh-host-connections"',
      '      config:',
      '        remote:',
      '          enabled: true',
      '',
    ].join('\n'))
    expect(readRemoteEnabled({ profileDir })).toBe(true)
  })

  it('prints ranked loopback, LAN and tailnet addresses', async () => {
    const profileDir = fixture()
    const lines: string[] = []
    const code = await runRemote(['status'], {
      profileDir,
      state: { webPort: 3193 } as never,
      env: {},
      stdout: { write: (chunk: string) => { lines.push(chunk); return chunk } },
      probe: async () => ({ installed: true, running: true, loggedIn: true, ips: ['100.64.0.9'], served: true, url: 'https://box.tail.ts.net:8443', reachable: true }),
      lan: () => ({ ipv4: ['192.168.1.50'], ipv6: [] }),
    })
    expect(code).toBe(0)
    const text = lines.join('')
    expect(text).toContain('dsh remote: off')
    expect(text).toContain('loopback:  http://127.0.0.1:3193')
    expect(text).toContain('tailnet:   https://box.tail.ts.net:8443')
  })
})
