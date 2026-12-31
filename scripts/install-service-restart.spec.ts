/**
 * Installer service-restart and fleet-pairings guards from `scripts/install.sh`.
 *
 * restart_service: on macOS a plist rewrite (tailnet trusted hosts, new tree
 * paths) is invisible to `kickstart` alone — the job keeps its OLD definition
 * until it is fully reloaded — and a kickstart against a unit file that exists
 * but was never loaded fails with `Could not find service ... in domain`. The
 * restart path therefore always runs bootout -> bootstrap -> kickstart, stays
 * quiet-but-informative when the machine has no GUI domain, and keeps the
 * plain failure warning when the plist is missing or bootstrap genuinely
 * fails. The tailnet trusted-hosts write uses the same reload.
 *
 * generate_peer_pairings: runs the profile's generator fail-soft — a missing
 * generator, missing Node, or a non-zero generator never fails the caller —
 * and pairings.yaml is part of the update-time user-file backup.
 *
 * The helpers are exercised by sourcing install.sh as a library
 * (DSH_INSTALL_LIB_ONLY=1), with a fake `launchctl` on PATH and a scratch HOME.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const installSh = join(dirname(fileURLToPath(import.meta.url)), 'install.sh')

const roots: string[] = []

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-install-service-'))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface RunOptions {
  home: string
  path?: string
  env?: Record<string, string>
}

function runBash(call: string, options: RunOptions): { status: number; output: string } {
  const script = ['export DSH_INSTALL_LIB_ONLY=1', '. "$INSTALL_SH" 2>/dev/null', 'VERBOSE=1', call].join('\n')
  const result = spawnSync('bash', ['-c', script], {
    env: {
      ...process.env,
      INSTALL_SH: installSh,
      HOME: options.home,
      ...(options.path === undefined ? {} : { PATH: options.path }),
      ...options.env,
    },
    encoding: 'utf8',
  })
  return { status: result.status ?? -1, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

/** A fake `launchctl` that records its argv and answers by scenario env. */
function fakeLaunchctl(root: string): { binDir: string; log: string } {
  const binDir = join(root, 'bin')
  const log = join(root, 'launchctl.log')
  mkdirSync(binDir, { recursive: true })
  const script = `#!/bin/sh
printf '%s\\n' "$*" >> "$LAUNCHCTL_LOG"
case "$1" in
  print)
    case "$2" in
      gui/*/*) exit "\${PRINT_UNIT_EXIT:-1}";;
      gui/*) exit "\${PRINT_DOMAIN_EXIT:-1}";;
    esac
    ;;
  bootout) exit "\${BOOTOUT_EXIT:-0}";;
  kickstart) exit "\${KICKSTART_EXIT:-0}";;
  bootstrap)
    if [ "\${BOOTSTRAP_FAIL_FIRST:-0}" = 1 ] && [ ! -f "\${LAUNCHCTL_LOG}.first" ]; then
      : > "\${LAUNCHCTL_LOG}.first"
      exit 1
    fi
    exit "\${BOOTSTRAP_EXIT:-0}";;
esac
exit 1
`
  const path = join(binDir, 'launchctl')
  writeFileSync(path, script)
  chmodSync(path, 0o755)
  return { binDir, log }
}

const UNIT = 'com.enpoi.dsh-web'

function restart(overrides: Record<string, string> = {}, withPlist = true): { status: number; output: string; log: string; home: string } {
  const root = tempRoot()
  const home = join(root, 'home')
  const { binDir, log } = fakeLaunchctl(root)
  if (withPlist) {
    const plistDir = join(home, 'Library', 'LaunchAgents')
    mkdirSync(plistDir, { recursive: true })
    writeFileSync(join(plistDir, `${UNIT}.plist`), '<plist/>')
  }
  const call = `OS=darwin; SERVICE_UNIT=${UNIT}; restart_service 2>&1`
  const result = runBash(call, {
    home,
    path: `${binDir}:${process.env.PATH ?? ''}`,
    env: { LAUNCHCTL_LOG: log, ...overrides },
  })
  return {
    ...result,
    home,
    log: existsSync(log) ? readFileSync(log, 'utf8') : '',
  }
}

describe('installer restart_service on macOS', () => {
  /** Positions of each launchctl verb in the recorded argv log. */
  function order(log: string): Record<string, number> {
    const lines = log.split('\n')
    return {
      bootout: lines.findIndex(line => line.startsWith('bootout ')),
      bootstrap: lines.findIndex(line => line.startsWith('bootstrap ')),
      kickstart: lines.findIndex(line => line.startsWith('kickstart ')),
    }
  }

  it('kickstarts a loaded unit (fast path; no unload, no race)', () => {
    const result = restart({ PRINT_UNIT_EXIT: '0' })
    expect(result.status).toBe(0)
    expect(result.log).toContain('kickstart -k gui/')
    expect(result.log).not.toContain('bootout')
    expect(result.log).not.toContain('bootstrap')
    expect(result.output).toContain('kickstart')
    expect(result.output).not.toContain('service restart failed')
  })

  it('falls back to the full reload when the kickstart fails', () => {
    const result = restart({ PRINT_UNIT_EXIT: '0', KICKSTART_EXIT: '1' })
    expect(result.status).toBe(0)
    const at = order(result.log)
    expect(at.bootout).toBeGreaterThanOrEqual(0)
    expect(at.bootstrap ?? -1).toBeGreaterThan(at.bootout ?? -1)
    // The fast-path kickstart precedes the fallback; the reload's own
    // kickstart follows the bootstrap.
    const lines = result.log.split('\n')
    const kickAfterBootstrap = lines.findIndex((line, index) => index > (at.bootstrap ?? -1) && line.startsWith('kickstart '))
    expect(kickAfterBootstrap).toBeGreaterThan(at.bootstrap ?? -1)
    expect(result.output).toContain('reloaded')
  }, 20_000)

  it('waits out launchd async teardown and retries bootstrap until it lands', () => {
    const root = tempRoot()
    const home = join(root, 'home')
    const { binDir, log } = fakeLaunchctl(root)
    const plistDir = join(home, 'Library', 'LaunchAgents')
    mkdirSync(plistDir, { recursive: true })
    writeFileSync(join(plistDir, `${UNIT}.plist`), '<plist/>')
    const call = `OS=darwin; SERVICE_UNIT=${UNIT}; launchagent_reload ${UNIT} "$HOME/Library/LaunchAgents/${UNIT}.plist"; printf 'rc=%s\n' "$?"`
    const result = runBash(call, {
      home,
      path: `${binDir}:${process.env.PATH ?? ''}`,
      env: { LAUNCHCTL_LOG: log, PRINT_UNIT_EXIT: '1', BOOTSTRAP_FAIL_FIRST: '1' },
    })
    const lines = (existsSync(log) ? readFileSync(log, 'utf8') : '').split('\n')
    const bootstraps = lines.filter(line => line.startsWith('bootstrap '))
    expect(bootstraps.length).toBe(2)
    expect(result.output).toContain('rc=0')
  })

  it('bootstraps a present-but-unloaded unit through the same reload instead of failing', () => {
    const result = restart({ PRINT_UNIT_EXIT: '1', PRINT_DOMAIN_EXIT: '0', BOOTSTRAP_EXIT: '0' })
    expect(result.status).toBe(0)
    expect(result.log).toContain('bootstrap gui/')
    expect(result.log).toContain(`${UNIT}.plist`)
    expect(result.output).toContain('reloaded')
    expect(result.output).not.toContain('service restart failed')
  })

  it('reports the deferred desktop-login load when there is no GUI domain', () => {
    const result = restart({ PRINT_UNIT_EXIT: '1', PRINT_DOMAIN_EXIT: '1', BOOTSTRAP_EXIT: '1' })
    expect(result.status).toBe(0)
    expect(result.output).toContain('no GUI login session')
    expect(result.output).toContain('next desktop login')
    expect(result.output).not.toContain('service restart failed')
  })

  it('keeps the failure warning when the unit file is missing', () => {
    const result = restart({ PRINT_UNIT_EXIT: '1', PRINT_DOMAIN_EXIT: '0' }, false)
    expect(result.status).toBe(0)
    expect(result.output).toContain('does not exist')
    expect(result.log).not.toContain('bootstrap')
  })

  it('kickstarts a loaded unit whose plist is no longer on disk', () => {
    const result = restart({ PRINT_UNIT_EXIT: '0' }, false)
    expect(result.status).toBe(0)
    expect(result.log).toContain('kickstart -k gui/')
    expect(result.log).not.toContain('bootstrap')
    expect(result.output).toContain('no plist on disk')
  })

  it('warns when bootstrap fails with a GUI domain present', () => {
    const result = restart({ PRINT_UNIT_EXIT: '1', PRINT_DOMAIN_EXIT: '0', BOOTSTRAP_EXIT: '1' })
    expect(result.status).toBe(0)
    expect(result.output).toContain('service restart failed')
  })
})

describe('installer tailnet trusted-hosts reload on macOS', () => {
  it('reloads the agent after rewriting its plist instead of printing an instruction', () => {
    const root = tempRoot()
    const home = join(root, 'home')
    const { binDir, log } = fakeLaunchctl(root)
    // Shadow any real tailscale: the reload path must be exercised, not serve.
    writeFileSync(join(binDir, 'tailscale'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(binDir, 'tailscale'), 0o755)
    const plistDir = join(home, 'Library', 'LaunchAgents')
    mkdirSync(plistDir, { recursive: true })
    writeFileSync(join(plistDir, `${UNIT}.plist`), [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!-- Generated by dsh service install -->',
      '<plist version="1.0"><dict>',
      '  <key>ProgramArguments</key>',
      '  <array>',
      '    <string>/usr/bin/node</string>',
      '  </array>',
      '</dict></plist>',
      '',
    ].join('\n'))
    const call = `OS=darwin; SERVICE_UNIT=${UNIT}; ensure_tailnet_darwin 100.64.0.1 myhost 2>&1`
    const result = runBash(call, {
      home,
      path: `${binDir}:${process.env.PATH ?? ''}`,
      env: { LAUNCHCTL_LOG: log },
    })
    expect(result.status).toBe(0)
    const lines = (existsSync(log) ? readFileSync(log, 'utf8') : '').split('\n')
    const at = {
      bootout: lines.findIndex(line => line.startsWith('bootout ')),
      bootstrap: lines.findIndex(line => line.startsWith('bootstrap ')),
      kickstart: lines.findIndex(line => line.startsWith('kickstart ')),
    }
    expect(at.bootout).toBeGreaterThanOrEqual(0)
    expect(at.bootstrap ?? -1).toBeGreaterThan(at.bootout ?? -1)
    expect(at.kickstart ?? -1).toBeGreaterThan(at.bootstrap ?? -1)
    expect(result.output).toContain('reloaded')
    expect(result.output).not.toContain('load it with: launchctl bootstrap')
  })
})

describe('installer managed pairings migration', () => {
  it('moves a dsh-managed pairings.yaml into connections/pairs-backup and never recreates it', () => {
    const root = tempRoot()
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'pairings.yaml'), '# dsh-managed: true\nversion: 1\ndevice: test\npairings: []\n')
    const result = runBash(
      'DSH_HOME="$HOME"; PROFILE=web; SERVICE_UNIT=""; migrate_managed_pairings; printf "rc=%s\\n" "$?"',
      { home },
    )
    expect(result.status).toBe(0)
    expect(result.output).toContain('rc=0')
    expect(result.output).toContain('moved managed')
    expect(existsSync(join(home, 'pairings.yaml'))).toBe(false)
    const backup = join(home, 'connections', 'pairs-backup', 'pairings.yaml')
    expect(existsSync(backup)).toBe(true)
    expect(readFileSync(backup, 'utf8')).toContain('# dsh-managed: true')
  })

  it('leaves an operator-owned pairings.yaml exactly where it is', () => {
    const root = tempRoot()
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    const owned = 'version: 1\ndevice: test\npairings: []\n'
    writeFileSync(join(home, 'pairings.yaml'), owned)
    const result = runBash(
      'DSH_HOME="$HOME"; PROFILE=web; SERVICE_UNIT=""; migrate_managed_pairings; printf "rc=%s\\n" "$?"',
      { home },
    )
    expect(result.status).toBe(0)
    expect(result.output).toContain('rc=0')
    expect(result.output).toContain('operator-owned')
    expect(readFileSync(join(home, 'pairings.yaml'), 'utf8')).toBe(owned)
    expect(existsSync(join(home, 'connections', 'pairs-backup', 'pairings.yaml'))).toBe(false)

    writeFileSync(join(home, 'pairings.yaml'), '# dsh-managed: false\nversion: 1\ndevice: test\npairings: []\n')
    const optedOut = runBash(
      'DSH_HOME="$HOME"; PROFILE=web; SERVICE_UNIT=""; migrate_managed_pairings; printf "rc=%s\\n" "$?"',
      { home },
    )
    expect(optedOut.output).toContain('rc=0')
    expect(readFileSync(join(home, 'pairings.yaml'), 'utf8')).toContain('# dsh-managed: false')
  })

  it('never backs pairings.yaml up, so a rollback cannot restore it', () => {
    const root = tempRoot()
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'pairings.yaml'), '# dsh-managed: true\nversion: 1\ndevice: test\npairings: []\n')
    const backup = join(root, 'backup')
    const result = runBash(
      'DSH_HOME="$HOME"; PROFILE=web; SERVICE_UNIT=""; mkdir -p "$BACKUP"; backup_user_files "$BACKUP"; printf "rc=%s\\n" "$?"',
      { home, env: { BACKUP: backup } },
    )
    expect(result.status).toBe(0)
    expect(result.output).toContain('rc=0')
    expect(existsSync(join(backup, 'root', home.replace(/^\//u, ''), 'pairings.yaml'))).toBe(false)
  })
})

describe('installer service health and unit verification', () => {
  it('forces a full launchd reload when the plist changed this run', () => {
    const root = tempRoot()
    const home = join(root, 'home')
    const { binDir, log } = fakeLaunchctl(root)
    const plistDir = join(home, 'Library', 'LaunchAgents')
    mkdirSync(plistDir, { recursive: true })
    writeFileSync(join(plistDir, `${UNIT}.plist`), '<plist/>')
    const result = runBash(
      `OS=darwin; SERVICE_UNIT=${UNIT}; SERVICE_UNIT_CHANGED=1; restart_service 2>&1`,
      { home, path: `${binDir}:${process.env.PATH ?? ''}`, env: { LAUNCHCTL_LOG: log } },
    )
    const calls = existsSync(log) ? readFileSync(log, 'utf8') : ''
    expect(result.status).toBe(0)
    expect(calls).toContain('bootout')
    expect(calls).toContain('bootstrap')
    expect(result.output).toContain('bootout/bootstrap/kickstart')
  })

  it('flags a loaded launchd job whose program differs from the plist', () => {
    const root = tempRoot()
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    const binDir = join(root, 'bin')
    mkdirSync(binDir, { recursive: true })
    writeFileSync(join(binDir, 'launchctl'), `#!/bin/sh
if [ "$1" = print ]; then printf '\\tprogram = /opt/homebrew/bin/node\\n'; exit 0; fi
exit 0
`)
    chmodSync(join(binDir, 'launchctl'), 0o755)
    const plist = join(home, 'agent.plist')
    writeFileSync(plist, '<?xml version="1.0"?><plist><dict>\n'
      + '<key>ProgramArguments</key><array><string>/Users/me/.dsh/runtime/node/current/bin/node</string></array>\n'
      + '</dict></plist>')
    const result = runBash(
      'OS=darwin; launchagent_verify demo "$PLIST"; echo "rc=$?"',
      { home, path: `${binDir}:${process.env.PATH ?? ''}`, env: { PLIST: plist } },
    )
    expect(result.output).toContain('rc=1')
    expect(result.output).toContain('/opt/homebrew/bin/node')
    expect(result.output).toContain('/Users/me/.dsh/runtime/node/current/bin/node')
  })

  it('fails a bounded HTTP probe when the Host never answers', () => {
    const home = tempRoot()
    const result = runBash(
      String.raw`OS=linux; SERVICE_UNIT=dsh-test; DSH_WEB_PORT=39999; DSH_HEALTH_TIMEOUT=1
curl() { printf '000'; }
service_generation() { :; }
web_health_probe 1
printf 'rc=%s code=%s port=%s\n' "$?" "$WEB_HEALTH_CODE" "$WEB_HEALTH_PORT"`,
      { home },
    )
    expect(result.output).toContain('rc=1')
    expect(result.output).toContain('code=000')
    expect(result.output).toContain('port=39999')
  })

  it('accepts 401 as a live Host', () => {
    const home = tempRoot()
    const result = runBash(
      String.raw`OS=linux; SERVICE_UNIT=dsh-test; DSH_WEB_PORT=39998; DSH_HEALTH_TIMEOUT=5
curl() { printf '401'; }
service_generation() { :; }
web_health_probe 5
printf 'rc=%s code=%s\n' "$?" "$WEB_HEALTH_CODE"`,
      { home },
    )
    expect(result.output).toContain('rc=0')
    expect(result.output).toContain('code=401')
  })

  it('falls back to the user journal when the Web log is absent', () => {
    const root = tempRoot()
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    const binDir = join(root, 'bin')
    mkdirSync(binDir, { recursive: true })
    writeFileSync(join(binDir, 'journalctl'),
      '#!/bin/sh\nprintf "dsh-r2test.service: fatal load failure\\n"\n'
      + 'printf "  at async run (boot/app-boot/lib/index.js:1:1)\\n"\n')
    chmodSync(join(binDir, 'journalctl'), 0o755)
    const result = runBash(
      'OS=linux; SERVICE_UNIT=dsh-r2test.service; DSH_HOME="$HOME"; web_log_tail 5 2>&1',
      { home, path: `${binDir}:${process.env.PATH ?? ''}` },
    )
    expect(result.status).toBe(0)
    expect(result.output).toContain('journalctl --user -u dsh-r2test.service')
    expect(result.output).toContain('fatal load failure')
  })

  it('flags a systemd ExecStart that differs from the unit file', () => {
    const root = tempRoot()
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    const binDir = join(root, 'bin')
    mkdirSync(binDir, { recursive: true })
    writeFileSync(join(binDir, 'systemctl'),
      '#!/bin/sh\ncase "$*" in\n'
      + "  *\"cat\"*) printf 'ExecStart=/managed/node /app/bin.js web\\n'; exit 0;;\n"
      + "  *\"show -p ExecStart\"*) printf '{ path=/old/node ; argv[]=/old/node /app/bin.js web ; }\\n'; exit 0;;\n"
      + 'esac\nexit 0\n')
    chmodSync(join(binDir, 'systemctl'), 0o755)
    const result = runBash(
      'OS=linux; systemd_verify_execstart dsh-test; echo "rc=$?"',
      { home, path: `${binDir}:${process.env.PATH ?? ''}` },
    )
    expect(result.output).toContain('rc=1')
    expect(result.output).toContain('/old/node')
  })
})
