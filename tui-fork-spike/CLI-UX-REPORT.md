# CLI UX — tailscale opt-in, default TUI, help, service health, installer polish

Branch: `enpoi/cli-ux` (from stable `502a35da30`, published `v0.2.3-enpoi.2.1`).
Worktree: `/data/enpoi-merge-20261127/work/release/cli-wt` (node_modules symlinked to the release clone; removed after verification).
No Oracle used. No live `~/.dsh`, `~/.local/bin`, `dsh-web`/`dsh-tailnet` service, or `tailscale serve` config was changed.
The only live tailnet mutation was a private-port claim on **8447**, released immediately:

```
$ tailscale serve --bg --https=8447 http://127.0.0.1:3189
$ tailscale serve status
https://serverlocal.pike-acrux.ts.net:8447/
|-- proxy http://127.0.0.1:3189
$ tailscale serve --https=8447 off
# 8447 absent from `tailscale serve status` afterwards
```

## What changed

### 1. CLI entry
- Bare `dsh` → TUI (`dsh tui`). On a non-TTY stdout it prints the command overview instead of hanging.
- `dsh help`, `dsh -h`, `dsh --help` → one complete overview.
- `dsh web` keeps the attach/start/open behavior.
- `ds` remains a shim symlink to `dsh`; the launcher shim still intercepts `update|repair|uninstall|doctor|clean`.
- `dsh tailscale …` is routed before any profile boot.

### 2. Help
The overview lists every implemented command (`tui`, `web`, `headless`, profiles, `update`, `doctor`, `repair`, `uninstall`, `clean`, `service`, `restart`, `tailscale`, `plugin`), a short Advanced flag section, environment, and examples. Generated references refreshed (`docs/cli-help.md`, `docs/cli-help.zh.md`).

### 3. Tailscale
- Install and update no longer claim serve ports, inject trusted hosts, or install `dsh-tailnet`.
- `dsh tailscale status|serve|stop|restart|repair|url` implemented in `apps/cli/src/tailscale.ts`.
  - Detects the binary from `DSH_TAILSCALE_BIN`, `$PATH`, the macOS app bundle, and common prefixes.
  - `serve [--port N]` checks login/state, refuses a port owned by another target with a `--port` hint, writes the trusted hosts into the generated unit, reloads the service, claims the port, probes the tailnet URL, and records `tailnet` in `install-state.json`.
  - `stop` removes only the recorded serve mapping and the trusted hosts this command added.
  - `restart`/`repair` re-apply idempotently; `url` prints the recorded URL.
- Exit guidance covers: not installed, not logged in, operator permission, port conflict, HTTPS disabled.
- Existing installs: an update leaves a pre-existing serve mapping alone. If a legacy unit already carries `--trusted-host` flags and `install-state.json` has no `tailnet` record, a unit rewrite preserves them. An explicit `tailnet.enabled: false` (from `tailscale stop`) drops them.
- Note: the host already trusts `100.64.0.0/10` / `*.ts.net` through `__dshTrustedNetworkClassifiers`, so the flags are defence-in-depth for older/other installs; they are kept consistent with the existing service renderer.

### 4. Web/install summary
`dsh web` (attach path) now prints the tailnet URL when enabled, otherwise the one-line `dsh tailscale serve` hint, plus the TUI hint. Install and update end with the same summary block: Version, Location, Web URL, Tailnet URL (or hint), Terminal, and the six commands (`dsh`, `dsh web`, `dsh update`, `dsh doctor`, `dsh tailscale serve`, `dsh -h`).

### 5. Installer/updater look
- Consistent 76-column box, colour with `NO_COLOR`/non-TTY fallback (unchanged styling gate).
- Update prints the same banner as install (`System Updater`).
- Portable box rule (no multibyte `tr`), aligned summary rows.

### 6. Service freshness / macOS bug
- `ensure_service_loaded` (install.sh) now:
  - macOS: compares the loaded job with the plist, reloads via bootout → bootstrap → kickstart when stale or unloaded, verifies, probes HTTP; one retry, then log tail + visible failure. A headless/SSH-only Mac returns a deferral (starts at next login), never a false success.
  - Linux: daemon-reload, enable, restart when inactive or ExecStart stale, probe HTTP, retry, then journal/log tail + failure.
- Fresh install/update calls it for an existing or freshly installed unit. `do_install` now fails before the success summary if the Web does not answer.
- `dsh uninstall` now also removes the `# dsh installer` PATH block (and the guarded line) from bash/zsh/fish startup files, and releases the recorded `dsh tailscale` serve mapping. It already stopped/disabled/removed the unit and booted out the plist.

## Captures

### `dsh -h` (also `dsh help`, `dsh --help`)
```text
Usage: dsh [command] [options] [app-args...]

Open the terminal UI when run with no command. Commands:

  tui                   open the terminal UI (default for a bare `dsh`)
  web                   attach to the Web UI, or start/open it (`dsh web --help` for options)
  headless <task...>    answer one task, print the result, and exit
  <profile>             boot another profile (e.g. sdk, acp, rescue); `--profile <name>`
  update                update this install to the newest published release
  doctor                print system diagnostics
  repair [--check]      verify the install and fix safe breaks
  uninstall [--purge]   remove the install (keeps data unless --purge)
  clean                 remove failed builds and temporary staging files
  service <command>     manage the background Web service (install, uninstall,
                        start, stop, restart, status, logs); `dsh service help`
  restart <command>     restart the Web service safely (--after-turn, --now, --cancel)
  tailscale <command>   expose the Web UI over the tailnet: status (default),
                        serve [--port N], stop, restart, repair, url
  plugin --profile <name> <pnpm args...>
                        manage a profile's plugin dependencies
  -V, --version         print the version
  -h, --help            print this help

Advanced:
  --profile <name>                 profile under $DSH_HOME/profiles to boot
  --from-default-profile <name>    recreate a profile from a shipped template
  --patch <path>                   extra patch-list overlay (repeatable)
  --dump-config | --dump-default-config | --dump-config-schema
                                   print a profile tree or schema without booting

Environment:
  DSH_HOME              harness home (default: $HOME/.dsh)
  DSH_TAILNET_PORT      tailnet HTTPS port owned by `dsh tailscale serve` (default 8443)

Examples:
  dsh                                   open the terminal UI
  dsh web                               attach to (or start and open) the Web UI
  dsh headless "run the tests"          one task, then exit
  dsh tui --resume <session>            arguments after launcher flags reach the app
  dsh web --help                        the web app's own flags and help
  dsh tailscale serve                   expose the Web UI on this tailnet
  dsh service install                   install + start the background web service
  dsh update                            update to the newest published release
```

### Bare non-TTY `dsh`
```text
Usage: dsh [command] [options] [app-args...]

Open the terminal UI when run with no command. Commands:

  tui                   open the terminal UI (default for a bare `dsh`)
  web                   attach to the Web UI, or start/open it (`dsh web --help` for options)
  headless <task...>    answer one task, print the result, and exit
  <profile>             boot another profile (e.g. sdk, acp, rescue); `--profile <name>`
  update                update this install to the newest published release
  doctor                print system diagnostics
  repair [--check]      verify the install and fix safe breaks
  uninstall [--purge]   remove the install (keeps data unless --purge)
  clean                 remove failed builds and temporary staging files
  service <command>     manage the background Web service (install, uninstall,
                        start, stop, restart, status, logs); `dsh service help`
  restart <command>     restart the Web service safely (--after-turn, --now, --cancel)
  tailscale <command>   expose the Web UI over the tailnet: status (default),
                        serve [--port N], stop, restart, repair, url
  plugin --profile <name> <pnpm args...>
                        manage a profile's plugin dependencies
  -V, --version         print the version
  -h, --help            print this help

Advanced:
  --profile <name>                 profile under $DSH_HOME/profiles to boot
  --from-default-profile <name>    recreate a profile from a shipped template
  --patch <path>                   extra patch-list overlay (repeatable)
  --dump-config | --dump-default-config | --dump-config-schema
                                   print a profile tree or schema without booting

Environment:
  DSH_HOME              harness home (default: $HOME/.dsh)
  DSH_TAILNET_PORT      tailnet HTTPS port owned by `dsh tailscale serve` (default 8443)

Examples:
  dsh                                   open the terminal UI
  dsh web                               attach to (or start and open) the Web UI
  dsh headless "run the tests"          one task, then exit
  dsh tui --resume <session>            arguments after launcher flags reach the app
  dsh web --help                        the web app's own flags and help
  dsh tailscale serve                   expose the Web UI on this tailnet
  dsh service install                   install + start the background web service
  dsh update                            update to the newest published release
```

### `dsh tailscale help`
```text
Usage: dsh tailscale <command> [options]

Commands:
  status                show the binary, login state, node, serve mapping, and health
  serve [--port N]      claim the tailnet HTTPS port, trust the tailnet hosts in the
                        service unit, reload it, verify, and print the URL (default port 8443)
  stop                  remove only this command's serve mapping and trusted hosts
  restart               re-apply the recorded exposure idempotently
  repair                same as restart
  url                   print the recorded tailnet URL
  help                  show this help

Environment:
  DSH_TAILNET_PORT      default HTTPS port for serve (8443)
  DSH_TAILSCALE_BIN     explicit path to the tailscale CLI

On macOS the Tailscale app bundle at
/Applications/Tailscale.app/Contents/MacOS/Tailscale is detected automatically.
```

### `dsh tailscale status` (scratch install-state, live read-only tailscale)
```text
dsh tailscale: /usr/bin/tailscale
  tailnet:     Running
  node:        serverlocal.pike-acrux.ts.net
  addresses:   100.122.163.25, fd7a:115c:a1e0::e633:a319
  serve:       not served by dsh
  hint:        run `dsh tailscale serve` to expose the Web UI
```

### Install end summary
```text
  ╭────────────────────────────────────────────────────────────────────────────╮
  │   Enpoi Harness — System Installer                                         │
  │   Channel: stable                                                          │
  ╰────────────────────────────────────────────────────────────────────────────╯

  ╭────────────────────────────────────────────────────────────────────────────╮
  │   Enpoi Harness successfully installed!                                    │
  │                                                                            │
  │   Version:   0.2.3-enpoi.2.1 (stable)                                      │
  │   Location:  /home/adam/.dsh                                               │
  │                                                                            │
  │   Web:       http://127.0.0.1:3080                                         │
  │   Tailnet:   not enabled — run dsh tailscale serve                         │
  │   Terminal:  dsh (or dsh tui) opens the terminal UI                        │
  │                                                                            │
  │   Commands:                                                                │
  │     dsh                    terminal UI                                     │
  │     dsh web                open or attach to the Web UI                    │
  │     dsh update             update to the newest release                    │
  │     dsh doctor             system diagnostics                              │
  │     dsh tailscale serve    expose the Web UI on this tailnet               │
  │     dsh -h                 all commands and options                        │
  ╰────────────────────────────────────────────────────────────────────────────╯


```

### Update end summary
```text
  ╭────────────────────────────────────────────────────────────────────────────╮
  │   Enpoi Harness — System Updater                                           │
  │   Channel: stable                                                          │
  ╰────────────────────────────────────────────────────────────────────────────╯

  ╭────────────────────────────────────────────────────────────────────────────╮
  │   Enpoi Harness successfully updated!                                      │
  │                                                                            │
  │   Version:   0.2.3-enpoi.2.1 (stable)                                      │
  │   Location:  /home/adam/.dsh                                               │
  │                                                                            │
  │   Web:       http://127.0.0.1:3080                                         │
  │   Tailnet:   not enabled — run dsh tailscale serve                         │
  │   Terminal:  dsh (or dsh tui) opens the terminal UI                        │
  │                                                                            │
  │   Commands:                                                                │
  │     dsh                    terminal UI                                     │
  │     dsh web                open or attach to the Web UI                    │
  │     dsh update             update to the newest release                    │
  │     dsh doctor             system diagnostics                              │
  │     dsh tailscale serve    expose the Web UI on this tailnet               │
  │     dsh -h                 all commands and options                        │
  ╰────────────────────────────────────────────────────────────────────────────╯


```

## Verification

- `npx vitest run apps/cli/tests/args.spec.ts apps/cli/tests/tailscale.spec.ts apps/cli/tests/service.spec.ts apps/cli/tests/attach.spec.ts scripts/gen-cli-help.spec.ts scripts/install-service-loaded.spec.ts` → **153 passed**.
- `npx vitest run` over all `scripts/install-*.spec.ts` + `scripts/update-base.spec.ts` → **242 passed**.
- `npx tsc -p apps/cli/tsconfig.json --noEmit` → no errors outside pre-existing TS6305 (unbuilt project references).
- `bash -n scripts/install.sh` → OK.
- `docker run --rm -v scripts:/s:ro bash:3.2.57 bash -n /s/install.sh` → **OK**.
- `npx tsx scripts/gen-cli-help.ts --check` → all outputs current.

### Live scratch check
- Scratch state/prefix under `/tmp/dsh-cli-ux-check` (deleted); no live files touched.
- `dsh -h`, bare non-TTY, `tailscale help`, and `tailscale status` exercised against the source CLI with Node 24.22.3.
- Private 8447 serve claim/release exercised directly with `tailscale`; mapping removed.
- A full scratch install into a scratch prefix was not run because the only available artifact is the 3.5 GB release tree and `/data` had ~6.8 GB free; the installer/service paths were covered by the shell suites with fake unit managers instead.

## OBSERVATIONS & BUGS
- `tailscale serve status` has no stable JSON contract across versions; the parser handles the current human format and an inline form, but a future format change would report "not served". Status is advisory; `serve` still fails visibly.
- `dsh tailscale serve` requires a managed unit (`dsh service install`). On a machine that deliberately runs `dsh web` only in the foreground there is no unit to trust/host; the command says so instead of inventing one.
- macOS headless installs write/load at next login and return a deferral; the installer therefore does not prove HTTP in that one case by design.
- The attach tests print the tailnet hint lines to the real stdout on the serve fallback; tests that inject a sink are unaffected, but this is slightly noisy in captured test output.
- `install.sh` retains the legacy `ensure_tailnet_*` helpers for old `dsh-tailnet` cleanup; they are no longer called from install/update. Removing them entirely would also drop legacy uninstall cleanup, so they stay.
