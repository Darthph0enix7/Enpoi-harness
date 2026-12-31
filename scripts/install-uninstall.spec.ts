/**
 * Unix lifecycle safety: uninstall confirmation ordering, purge completeness,
 * dry-run purity, repeatability, process scoping, and macOS launchd enable.
 *
 * Every test runs against a throwaway HOME/prefix with stub systemctl,
 * launchctl, tailscale and socat on PATH. Nothing touches the real HOME,
 * ~/.dsh, ~/.local/bin, port 3080 or the real user service manager.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, it } from 'vitest'

const installSh = join(dirname(fileURLToPath(import.meta.url)), 'install.sh')
const win32 = process.platform === 'win32'
const cleanups: string[] = []
const children: ReturnType<typeof spawn>[] = []

afterEach(() => {
  for (const child of children.splice(0)) {
    try { child.kill('SIGKILL') } catch { /* gone */ }
  }
})

afterAll(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-uninstall-'))
  cleanups.push(dir)
  return dir
}

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function write(file: string, content: string, mode = 0o644): string {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
  chmodSync(file, mode)
  return file
}

function stub(dir: string, name: string, body: string): void {
  write(join(dir, name), `#!/bin/sh\n${body}\n`, 0o755)
}

interface Fixture {
  root: string
  home: string
  prefix: string
  dshHome: string
  binDir: string
  stubs: string
  log: string
  version: string
}

const VERSION = '0.1.7-enpoi.2.85'
const UNIT = 'dsh-web.service'
const FISH_FN = 'function ds; dsh "$argv"; end\n'
const FISH_COMP = 'complete -c ds -w dsh\n'

function setup(options: { legacyForwarder?: boolean } = {}): Fixture {
  const root = scratch()
  const home = join(root, 'home')
  const prefix = join(root, 'prefix')
  const dshHome = join(home, '.dsh')
  const binDir = join(home, '.local', 'bin')
  const stubs = join(root, 'stubs')
  const log = join(root, 'stub.log')
  const tree = join(prefix, 'harness', VERSION)
  mkdirSync(tree, { recursive: true })
  mkdirSync(home, { recursive: true })
  mkdirSync(binDir, { recursive: true })
  mkdirSync(stubs, { recursive: true })
  write(join(tree, 'package.json'), `{"version":"${VERSION}"}\n`)
  write(join(tree, '.dsh-install-complete'), `{"version":"${VERSION}","commit":"","installedAt":"2026-01-01T00:00:00Z"}\n`)
  write(join(tree, 'apps/cli/lib/bin.js'), `console.log('${VERSION}')\n`)
  symlinkSync(VERSION, join(prefix, 'harness', 'current'))
  write(join(prefix, 'harness', 'install-state.json'), `${JSON.stringify({
    prefix, version: VERSION, harnessDir: VERSION, commit: '', channel: 'stable', ref: 'stable',
    source: '', sourceUrl: '', profile: 'web', profileSource: '', profileRef: '', profileRefDerived: false,
    binDir, dshHome, node: process.execPath, nodeOrigin: 'test', pnpm: '',
    serviceUnit: UNIT, serviceInstall: true, webPort: 3080,
    tailnet: { enabled: true, httpsPort: 8443 },
    updatedAt: '2026-01-01T00:00:00Z',
  }, null, 2)}\n`)
  for (const name of ['dsh', 'ds', 'dsh-peer', 'enpoi']) write(join(binDir, name), '#!/bin/sh\nexit 0\n', 0o755)
  write(join(home, '.config/systemd/user', UNIT), [
    '[Unit]', 'Description=Enpoi Harness Web', '[Service]',
    `ExecStart=/usr/bin/node ${prefix}/harness/current/apps/cli/lib/bin.js web`, '',
  ].join('\n'))
  mkdirSync(join(home, '.config/systemd/user/default.target.wants'), { recursive: true })
  symlinkSync(`../${UNIT}`, join(home, '.config/systemd/user/default.target.wants', UNIT))
  write(join(home, '.config/fish/functions/ds.fish'), FISH_FN)
  write(join(home, '.config/fish/functions/ds.fish.dsh-seeded'), `${sha256(FISH_FN)}\n${sha256(FISH_FN)}\n`)
  write(join(home, '.config/fish/completions/ds.fish'), FISH_COMP)
  write(join(home, '.config/fish/completions/ds.fish.dsh-seeded'), `${sha256(FISH_COMP)}\n${sha256(FISH_COMP)}\n`)
  write(join(home, '.config/fish/config.fish'), `set -gx USER_SETTING 1\n\n# dsh installer\nfish_add_path "${binDir}"\n`)
  write(join(home, '.bashrc'), `export USER_SETTING=1\n\n# dsh installer\nexport PATH="${binDir}:$PATH"\n`)
  write(join(home, '.dsh-tui', 'state.json'), '{"tui":true}\n')
  if (options.legacyForwarder !== false) {
    write(join(home, '.config/systemd/user/dsh-tailnet.service'), [
      '[Unit]',
      'Description=DSH tailnet forwarder (Tailscale IP :3080 -> 127.0.0.1:3080)',
      'After=dsh-web.service network-online.target',
      'PartOf=dsh-web.service',
      'Wants=dsh-web.service',
      '[Service]',
      'Type=simple',
      'ExecStart=/usr/bin/socat TCP-LISTEN:3080,bind=100.64.0.5,fork,reuseaddr TCP:127.0.0.1:3080',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n'))
  }
  stub(stubs, 'systemctl', `printf 'systemctl %s\\n' "$*" >> "$STUB_LOG"
case "$1 $2" in
  "--user cat") cat "$HOME/.config/systemd/user/$3" 2>/dev/null; exit 0;;
esac
case "$*" in
  *list-units*) exit 0;;
  *list-unit-files*) echo "${UNIT} enabled"; exit 0;;
  *is-enabled*) echo enabled; exit 0;;
  *is-active*) echo active; exit 0;;
esac
exit 0`)
  stub(stubs, 'tailscale', `printf 'tailscale %s\\n' "$*" >> "$STUB_LOG"
case "$1" in
  serve)
    case "$2" in
      status) printf 'https://box.tail.ts.net:8443 (tailnet only)\\n|-- / proxy http://127.0.0.1:3080\\n'; exit 0;;
    esac
    exit 0;;
  ip) echo 100.64.0.5; exit 0;;
  status) echo '{"Self":{"DNSName":"box.tail.ts.net."}}'; exit 0;;
esac
exit 0`)
  stub(stubs, 'launchctl', `printf 'launchctl %s\\n' "$*" >> "$STUB_LOG"
case "$1" in
  print) exit 1;;
esac
exit 0`)
  stub(stubs, 'socat', 'printf \'socat %s\\n\' "$*" >> "$STUB_LOG"\nexit 0')
  return { root, home, prefix, dshHome, binDir, stubs, log, version: VERSION }
}

function run(f: Fixture, args: string[], options: { input?: string; env?: Record<string, string>; path?: string } = {}) {
  const result = spawnSync('bash', [installSh, ...args], {
    encoding: 'utf8',
    input: options.input ?? '',
    env: {
      ...process.env,
      HOME: f.home,
      XDG_CONFIG_HOME: join(f.home, '.config'),
      XDG_DATA_HOME: join(f.home, '.local', 'share'),
      XDG_CACHE_HOME: join(f.home, '.cache'),
      XDG_STATE_HOME: join(f.home, '.local', 'state'),
      PATH: options.path ?? `${f.stubs}:${process.env.PATH ?? ''}`,
      STUB_LOG: f.log,
      DSH_WEB_PORT: '1',
      ...options.env,
    },
  })
  return { status: result.status ?? -1, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

function uninstallArgs(f: Fixture, extra: string[] = []): string[] {
  return ['--uninstall', ...extra, '--prefix', f.prefix, '--dsh-home', f.dshHome, '--bin-dir', f.binDir]
}

/** Snapshot every path under the given roots: type + content hash / link target. */
function snapshot(roots: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (path: string): void => {
    let st
    try { st = lstatSync(path) } catch { return }
    const key = relative('/', path)
    if (st.isSymbolicLink()) { out[key] = `link:${readlinkSync(path)}`; return }
    if (st.isDirectory()) {
      out[key] = 'dir'
      for (const name of readdirSync(path).sort()) walk(join(path, name))
      return
    }
    out[key] = `file:${sha256(readFileSync(path))}`
  }
  for (const root of roots) walk(root)
  return out
}

function stubLog(f: Fixture): string {
  return existsSync(f.log) ? readFileSync(f.log, 'utf8') : ''
}

const CHANGING = new RegExp([
  'systemctl --user (stop|disable|enable|start|restart|daemon-reload|reset-failed)',
  'tailscale serve --https=\\S+ off',
  'tailscale serve --bg',
  'launchctl (bootout|bootstrap|kickstart|enable|disable)',
  '^socat ',
].join('|'), 'mu')

describe.skipIf(win32)('uninstall confirmation and purge', () => {
  it('asks for the typed word before changing anything; a declined purge leaves the install intact', () => {
    const f = setup()
    const before = snapshot([f.home, f.prefix])
    const declined = run(f, uninstallArgs(f, ['--purge']), { input: '' })
    expect(declined.status).not.toBe(0)
    expect(declined.output).toContain('nothing was removed')
    expect(snapshot([f.home, f.prefix])).toEqual(before)
    expect(stubLog(f)).not.toMatch(CHANGING)

    const wrong = run(f, uninstallArgs(f, ['--purge']), { input: 'yes\n' })
    expect(wrong.status).not.toBe(0)
    expect(snapshot([f.home, f.prefix])).toEqual(before)
    expect(stubLog(f)).not.toMatch(CHANGING)
  })

  it('purge removes every harness-created leftover after the typed word', () => {
    const f = setup()
    const result = run(f, uninstallArgs(f, ['--purge']), { input: 'purge\n' })
    expect(result.status, result.output).toBe(0)
    expect(existsSync(f.prefix)).toBe(false)
    expect(existsSync(f.dshHome)).toBe(false)
    expect(existsSync(join(f.home, '.dsh-tui'))).toBe(false)
    expect(existsSync(join(f.binDir, 'dsh'))).toBe(false)
    expect(existsSync(join(f.home, '.config/systemd/user', UNIT))).toBe(false)
    expect(existsSync(join(f.home, '.config/systemd/user/default.target.wants', UNIT))).toBe(false)
    expect(existsSync(join(f.home, '.config/systemd/user/dsh-tailnet.service'))).toBe(false)
    expect(existsSync(join(f.home, '.config/fish/functions/ds.fish'))).toBe(false)
    expect(existsSync(join(f.home, '.config/fish/functions/ds.fish.dsh-seeded'))).toBe(false)
    expect(existsSync(join(f.home, '.config/fish/completions/ds.fish'))).toBe(false)
    expect(readFileSync(join(f.home, '.bashrc'), 'utf8')).toBe('export USER_SETTING=1\n')
    expect(readFileSync(join(f.home, '.config/fish/config.fish'), 'utf8')).toBe('set -gx USER_SETTING 1\n')
    // The summary must not claim the PATH/fish lines are outside traces.
    expect(result.output).not.toContain('shell rc PATH line')
    expect(result.output).not.toContain('fish function/completions')
    expect(stubLog(f)).toContain('systemctl --user stop')
    expect(stubLog(f)).toContain('systemctl --user reset-failed')
    expect(stubLog(f)).toContain('tailscale serve --https=8443 off')
  })

  it('keeps an edited fish file and names it, removes its seed companions', () => {
    const f = setup()
    const edited = 'function ds; echo mine; end\n'
    write(join(f.home, '.config/fish/completions/ds.fish'), edited)
    write(join(f.home, '.config/fish/completions/ds.fish.dsh-shipped-20260101-000000'), FISH_COMP)
    const result = run(f, uninstallArgs(f, ['--purge']), { input: 'purge\n' })
    expect(result.status, result.output).toBe(0)
    expect(readFileSync(join(f.home, '.config/fish/completions/ds.fish'), 'utf8')).toBe(edited)
    expect(result.output).toContain('kept edited fish file')
    expect(result.output).toContain('completions/ds.fish')
    expect(existsSync(join(f.home, '.config/fish/completions/ds.fish.dsh-seeded'))).toBe(false)
    expect(existsSync(join(f.home, '.config/fish/completions/ds.fish.dsh-shipped-20260101-000000'))).toBe(false)
    expect(existsSync(join(f.home, '.config/fish/functions/ds.fish'))).toBe(false)
  })

  it('keeps an operator-managed forwarder unit and other tools in the bin dir', () => {
    const f = setup({ legacyForwarder: false })
    const operator = '[Unit]\nDescription=my own forwarder\n[Service]\nExecStart=/usr/bin/socat TCP-LISTEN:3080 TCP:127.0.0.1:3080\n'
    write(join(f.home, '.config/systemd/user/dsh-tailnet.service'), operator)
    write(join(f.binDir, 'othertool'), '#!/bin/sh\necho other\n', 0o755)
    const result = run(f, uninstallArgs(f, ['--purge']), { input: 'purge\n' })
    expect(result.status, result.output).toBe(0)
    expect(readFileSync(join(f.home, '.config/systemd/user/dsh-tailnet.service'), 'utf8')).toBe(operator)
    expect(result.output).toContain('kept operator-managed tailnet forwarder')
    expect(existsSync(join(f.binDir, 'othertool'))).toBe(true)
    expect(readFileSync(join(f.home, '.bashrc'), 'utf8')).toContain('# dsh installer')
    expect(result.output).toContain('kept the dsh PATH block')
    expect(result.output).not.toContain('shell rc PATH line')
  })

  it('keeps a tailnet serve mapping that belongs to another service', () => {
    const f = setup()
    stub(f.stubs, 'tailscale', `printf 'tailscale %s\\n' "$*" >> "$STUB_LOG"
case "$1" in
  serve)
    case "$2" in
      status) printf 'https://box.tail.ts.net:8443 (tailnet only)\\n|-- / proxy http://127.0.0.1:9999\\n'; exit 0;;
    esac
    exit 0;;
esac
exit 0`)
    const result = run(f, uninstallArgs(f, ['--purge']), { input: 'purge\n' })
    expect(result.status, result.output).toBe(0)
    expect(result.output).toContain('kept tailnet HTTPS :8443')
    expect(stubLog(f)).not.toContain('tailscale serve --https=8443 off')
  })

  it('keeps a legacy-looking unit that has an extra ExecStart line', () => {
    const f = setup({ legacyForwarder: false })
    const suspicious = [
      '[Unit]',
      'Description=DSH tailnet forwarder (Tailscale IP :3080 -> 127.0.0.1:3080)',
      'After=dsh-web.service',
      '[Service]',
      'ExecStart=/usr/bin/socat TCP-LISTEN:3080,bind=100.64.0.5,fork,reuseaddr TCP:127.0.0.1:3080',
      'ExecStartPre=/usr/bin/echo operator-added',
      '',
    ].join('\n')
    write(join(f.home, '.config/systemd/user/dsh-tailnet.service'), suspicious)
    const result = run(f, uninstallArgs(f, ['--purge']), { input: 'purge\n' })
    expect(result.status, result.output).toBe(0)
    expect(existsSync(join(f.home, '.config/systemd/user/dsh-tailnet.service'))).toBe(true)
  })
})

describe.skipIf(win32)('paths with spaces and a bare HOME', () => {
  it('purges an install whose prefix, home and bin dir contain spaces', () => {
    const root = scratch()
    const home = join(root, 'my home')
    const prefix = join(root, 'my prefix')
    const dshHome = join(home, 'my dsh')
    const binDir = join(home, 'my bin')
    const stubs = join(root, 'stubs')
    const log = join(root, 'stub.log')
    mkdirSync(join(prefix, 'harness', VERSION), { recursive: true })
    mkdirSync(binDir, { recursive: true })
    mkdirSync(stubs, { recursive: true })
    write(join(prefix, 'harness', VERSION, 'package.json'), `{"version":"${VERSION}"}\n`)
    write(join(prefix, 'harness', VERSION, '.dsh-install-complete'), `{"version":"${VERSION}"}\n`)
    symlinkSync(VERSION, join(prefix, 'harness', 'current'))
    write(join(prefix, 'harness', 'install-state.json'), `${JSON.stringify({
      prefix, version: VERSION, harnessDir: VERSION, binDir, dshHome, profile: 'web',
      serviceUnit: null, serviceInstall: false, updatedAt: '2026-01-01T00:00:00Z',
    })}\n`)
    write(join(binDir, 'dsh'), '#!/bin/sh\nexit 0\n', 0o755)
    write(join(home, '.config/fish/functions/ds.fish'), FISH_FN)
    write(join(home, '.config/fish/functions/ds.fish.dsh-seeded'), `${sha256(FISH_FN)}\n${sha256(FISH_FN)}\n`)
    write(join(home, '.bashrc'), `export USER_SETTING=1\n\n# dsh installer\nexport PATH="${binDir}:$PATH"\n`)
    stub(stubs, 'systemctl', 'printf \'systemctl %s\\n\' "$*" >> "$STUB_LOG"\nexit 0')
    stub(stubs, 'tailscale', 'printf \'tailscale %s\\n\' "$*" >> "$STUB_LOG"\nexit 0')
    stub(stubs, 'launchctl', 'printf \'launchctl %s\\n\' "$*" >> "$STUB_LOG"\nexit 0')
    stub(stubs, 'socat', 'printf \'socat %s\\n\' "$*" >> "$STUB_LOG"\nexit 0')
    const f: Fixture = { root, home, prefix, dshHome, binDir, stubs, log, version: VERSION }
    const result = run(f, uninstallArgs(f, ['--purge']), { input: 'purge\n' })
    expect(result.status, result.output).toBe(0)
    expect(existsSync(prefix)).toBe(false)
    expect(existsSync(dshHome)).toBe(false)
    expect(existsSync(join(binDir, 'dsh'))).toBe(false)
    expect(existsSync(join(home, '.config/fish/functions/ds.fish'))).toBe(false)
    expect(readFileSync(join(home, '.bashrc'), 'utf8')).not.toContain('# dsh installer')
  })

  it('does not create shell rc files on a HOME that has none', () => {
    const f = setup()
    for (const name of ['.bashrc', '.profile', '.bash_profile', '.bash_login', '.zshrc', '.zprofile']) {
      rmSync(join(f.home, name), { force: true })
    }
    rmSync(join(f.home, '.config/fish'), { recursive: true, force: true })
    const result = run(f, uninstallArgs(f, ['--purge']), { input: 'purge\n' })
    expect(result.status, result.output).toBe(0)
    for (const name of ['.bashrc', '.profile', '.bash_profile', '.bash_login', '.zshrc', '.zprofile']) {
      expect(existsSync(join(f.home, name))).toBe(false)
    }
    expect(existsSync(join(f.home, '.config/fish'))).toBe(false)
  })
})

describe.skipIf(win32)('uninstall robustness', () => {
  it('is safe to repeat and tolerates missing state, broken current and missing systemctl', () => {
    const f = setup()
    expect(run(f, uninstallArgs(f, ['--purge']), { input: 'purge\n' }).status).toBe(0)
    const again = run(f, uninstallArgs(f, ['--purge']), { input: 'purge\n' })
    expect(again.status, again.output).toBe(0)

    const g = setup()
    rmSync(join(g.prefix, 'harness', 'install-state.json'))
    rmSync(join(g.prefix, 'harness', 'current'))
    symlinkSync('missing-tree', join(g.prefix, 'harness', 'current'))
    // A PATH with every system tool except the service managers.
    const safe = join(g.root, 'safe-bin')
    mkdirSync(safe, { recursive: true })
    for (const dir of ['/usr/bin', '/bin']) {
      let names: string[] = []
      try { names = readdirSync(dir) } catch { continue }
      for (const name of names) {
        if (['systemctl', 'launchctl', 'tailscale', 'socat'].includes(name)) continue
        const target = join(dir, name)
        const link = join(safe, name)
        if (existsSync(link)) continue
        try { symlinkSync(target, link) } catch { /* ignore */ }
      }
    }
    const result = run(g, uninstallArgs(g, ['--purge']), { input: 'purge\n', path: safe })
    expect(result.status, result.output).toBe(0)
    expect(existsSync(g.prefix)).toBe(false)
    expect(existsSync(join(g.home, '.config/systemd/user', UNIT))).toBe(false)
    expect(existsSync(join(g.binDir, 'dsh'))).toBe(false)
  })

  it('stops processes of this prefix and only those', async () => {
    const f = setup()
    const ours = spawn('bash', ['-c', `exec -a "${f.prefix}/harness/fake/node" sleep 300`], { stdio: 'ignore' })
    const other = spawn('sleep', ['300'], { stdio: 'ignore' })
    children.push(ours, other)
    await new Promise(resolve => setTimeout(resolve, 300))
    const result = run(f, uninstallArgs(f, ['--purge']), { input: 'purge\n' })
    expect(result.status, result.output).toBe(0)
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(ours.exitCode !== null || ours.signalCode !== null).toBe(true)
    expect(other.exitCode).toBeNull()
  })
})

describe.skipIf(win32)('dry-run changes nothing', () => {
  const cases: Array<{ name: string; args: (f: Fixture) => string[]; env?: Record<string, string> }> = [
    { name: 'install', args: f => ['--dry-run', '--prefix', f.prefix, '--dsh-home', f.dshHome, '--bin-dir', f.binDir] },
    {
      name: 'update',
      args: f => ['--update', '--dry-run', '--prefix', f.prefix, '--dsh-home', f.dshHome, '--bin-dir', f.binDir],
      env: { DSH_RELEASE_TAG: `v${VERSION}`, DSH_GITHUB_URL: '/nonexistent-dsh-url' },
    },
    { name: 'repair', args: f => ['--repair', '--dry-run', '--prefix', f.prefix, '--dsh-home', f.dshHome, '--bin-dir', f.binDir] },
    { name: 'clean', args: f => ['--clean', '--dry-run', '--prefix', f.prefix, '--dsh-home', f.dshHome, '--bin-dir', f.binDir] },
    { name: 'uninstall', args: f => uninstallArgs(f, ['--dry-run']) },
    { name: 'uninstall purge', args: f => uninstallArgs(f, ['--purge', '--dry-run']) },
  ]
  for (const entry of cases) {
    it(`${entry.name} --dry-run leaves HOME and prefix byte-identical and makes no changing stub call`, () => {
      const f = setup()
      const before = snapshot([f.home, f.prefix])
      const result = run(f, entry.args(f), { env: entry.env })
      // repair --dry-run is --check: a finding makes it exit 1 without writing.
      if (entry.name === 'repair') expect([0, 1]).toContain(result.status)
      else expect(result.status, result.output).toBe(0)
      expect(snapshot([f.home, f.prefix])).toEqual(before)
      expect(stubLog(f)).not.toMatch(CHANGING)
    })
  }
})

describe.skipIf(win32)('macOS launchd enable', () => {
  function darwinFixture(): Fixture {
    const f = setup()
    const label = 'com.enpoi.dsh-web'
    write(join(f.home, 'Library/LaunchAgents', `${label}.plist`), [
      '<?xml version="1.0"?>', '<plist version="1.0"><dict>',
      '<!-- Generated by dsh service install -->',
      '<key>ProgramArguments</key><array><string>/usr/bin/node</string>',
      `<string>${f.prefix}/harness/current/apps/cli/lib/bin.js</string></array>`,
      '</dict></plist>', '',
    ].join('\n'))
    write(join(f.prefix, 'harness', 'install-state.json'), `${JSON.stringify({
      prefix: f.prefix, version: VERSION, harnessDir: VERSION, commit: '', channel: 'stable', ref: 'stable',
      source: '', sourceUrl: '', profile: 'web', profileSource: '', profileRef: '', profileRefDerived: false,
      binDir: f.binDir, dshHome: f.dshHome, node: process.execPath, nodeOrigin: 'test', pnpm: '',
      serviceUnit: label, serviceInstall: true, webPort: 3080, updatedAt: '2026-01-01T00:00:00Z',
    }, null, 2)}\n`)
    stub(f.stubs, 'uname', 'case "$1" in -s) echo Darwin;; -m) echo x86_64;; *) echo Darwin;; esac')
    stub(f.stubs, 'sw_vers', 'echo 15.0')
    return f
  }

  it('uninstall boots out and enables the label, never disables it', () => {
    const f = darwinFixture()
    const result = run(f, uninstallArgs(f, ['--purge']), { input: 'purge\n' })
    expect(result.status, result.output).toBe(0)
    const log = stubLog(f)
    expect(log).toContain('launchctl bootout gui/')
    expect(log).toContain('launchctl enable gui/')
    expect(log).not.toContain('launchctl disable')
    expect(existsSync(join(f.home, 'Library/LaunchAgents/com.enpoi.dsh-web.plist'))).toBe(false)
  })

  it('restart_service and ensure_service_loaded enable the label before kickstart', () => {
    const f = darwinFixture()
    const label = 'com.enpoi.dsh-web'
    stub(f.stubs, 'launchctl', `printf 'launchctl %s\\n' "$*" >> "$STUB_LOG"
case "$1" in
  print) case "$2" in gui/*/*) exit 0;; gui/*) exit 0;; esac;;
esac
exit 0`)
    const script = [
      'export DSH_INSTALL_LIB_ONLY=1',
      '. "$INSTALL_SH" 2>/dev/null',
      'OS=darwin', `SERVICE_UNIT=${label}`, 'LOG_FILE=/dev/null', 'DSH_HEALTH_SKIP_HTTP=1',
      'restart_service',
      'ensure_service_loaded',
    ].join('\n')
    const result = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: { ...process.env, INSTALL_SH: installSh, HOME: f.home, PATH: `${f.stubs}:${process.env.PATH ?? ''}`, STUB_LOG: f.log },
    })
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0)
    const log = stubLog(f)
    expect(log).toContain('launchctl enable gui/')
    expect(log).toContain('launchctl kickstart')
  })
})
