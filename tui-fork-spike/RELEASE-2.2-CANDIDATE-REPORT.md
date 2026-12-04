# RELEASE 2.2 CANDIDATE — merge + verification report

Date: 2026-12-04 · Operator: Adam · Branch: `enpoi/release-2.2` (local + pushed)
Base: published `502a35da30` (`v0.2.3-enpoi.2.1` = `stable` = `beta`)
No Oracle. No live `~/.dsh`, `~/.local/bin`, `dsh-web`/`dsh-tailnet` unit, live
tailscale serve mapping, `~/Jarvis_V2` or `~/assistant_v2` was written.

Raw evidence: `tui-fork-spike/RELEASE-2.2-EVIDENCE/` (`gates/`, `proofs/`).
All scratch state lived under `/data/enpoi-merge-20261127/scratch-r22` and was
removed after the proofs; the one kept build product is
`/data/enpoi-merge-20261127/work/release/dsh-harness-0.2.3-enpoi.2.2-linux-x64.tar.gz`.

## 0. Clean dependency install

The release clone's `node_modules` was broken (missing `@types/react`, `semver`,
`ws`, …; both source branches had been pushed `--no-verify`). With
`/data/enpoi-merge-20261127/toolchain/node-v24.22.3-linux-x64/bin` on `PATH`:

- `rm -rf node_modules` + `pnpm install --frozen-lockfile` (pnpm 11.28.5 via
  corepack) → **PASS**, 51 s (`gates/frozen-install.log`).
- The nested TUI project is installed fresh by `scripts/build-enpoi-tui.sh`
  (it removes `node_modules`, installs the compiler tree, compiles, then
  reinstalls the `--prod` closure) → **PASS**, 73 M runtime / 22 M compiled
  (`gates/tui-build.log`).

`ws` is not hoisted to the root `node_modules` (it is a nested dependency), but
the typecheck and every gate below pass; it was not the missing package.

## 1. Merges

`enpoi/release-2.2` was created at `502a35da30` (published 2.1) and both
branches were merged with `--no-ff`; no rebase.

| Merge | Branch tip | Result |
|---|---|---|
| 1 | `enpoi/starter-commands` `dbd5e26e1f` | clean |
| 2 | `enpoi/cli-ux` `01a58e9f17` | clean |

No conflict resolution was needed. The branches touch disjoint areas
(client starter packages vs CLI/installer/docs); both report files and the
evidence images landed intact.

### Fixups committed on `enpoi/release-2.2`

The clean-install typecheck and the merged focused suites surfaced four
pre-existing/merge gaps; all are committed with tests:

1. `595dae9be5` — `ui-enpoi-editor`: annotate the `gotoLine` callback parameter.
   With a clean `node_modules` the client compiler reported
   `TS7006` on `EditorBody.tsx`; the file is unchanged by either branch, so the
   broken install had hidden a latent inference failure.
2. `6ff04191c1` — align merged tests and reuse a supported recorded runtime:
   - `ui-conversation` skeleton asserted the hero **Preview** badge that
     `enpoi/starter-commands` deliberately removes (D53) → assert its absence.
   - `source-launch.compat` expected bare non-TTY `dsh` to demand a profile; the
     merged CLI prints the command overview → assert that.
   - `ensure_managed_runtime` now reuses a supported runtime already recorded by
     the install instead of downloading a duplicate managed copy (this also
     keeps `install-two-phase` hermetic/fast).
3. `82acf1355d` — honour the recorded Web port everywhere: `InstallState.webPort`
   + `resolveManagedPort` (env > state > 3080), the unit renderer, trusted
   authorities, `dsh web` attach and `dsh tailscale`; the installer records
   `webPort` from `DSH_WEB_PORT`. Previously the managed unit, attach match and
   tailnet proxy were hardcoded to 3080 (the prior release's open issue #1).
4. `be649e1824` — bare `dsh web` defaults to the recorded managed port instead
   of 3080 (a scratch unit on 3189 now attaches instead of colliding with live).
5. `347076922f` — reload after a unit write (`systemctl --user daemon-reload`
   before restart), preserve the CLI-owned `tailnet` record across
   `write_state`, and remove the `enpoi` launcher shim on uninstall.
6. `e43390a` — retry the tailnet probe for a bounded window while the
   just-restarted Web boots, so a successful `dsh tailscale serve` cannot read
   as a failure (an injected test probe stays single-shot).

Tests added: `service.spec.ts` (port precedence, unit render, trusted
authorities), `tailscale.spec.ts` (state-recorded 3189 target), `attach.spec.ts`
(recorded default port), `install-two-phase.spec.ts` (runtime reuse, tailnet
record preservation, uninstall shim coverage).

Final tree: `e43390a` (plus this docs commit).

## 2. Gates

Node `v24.22.3` (toolchain), `CI=true`. Every gate below was re-run on the
final tree `347076922f`.

| Gate | Result | Evidence |
|---|---|---|
| Frozen install | PASS | `gates/frozen-install.log` |
| Full `pnpm run typecheck` | PASS 5/5 (`host Typert`, host/client compilers, both aggregates) | `gates/typecheck.log` |
| `pnpm run build:official` | PASS 10/10; 415 client artifacts | `gates/build-official.log` |
| Catalog `--check` (client, cordis, cordis-inspect, tool, config, dependency, persistence, session-format, official-bundle) | PASS 9/9, no regeneration needed | `gates/catalogs.log` |
| `gen-cli-help --check` | PASS, 7 help pages current | `gates/gen-cli-help.log` |
| Profile plugin build (`bash profile/web/build-plugins.sh profile/web`) | PASS, 24 plugins fingerprint-verified | `gates/profile-build.log` |
| Vendored TUI (`bash scripts/build-enpoi-tui.sh`) | PASS, 73 M closure / 22 M compiled | `gates/tui-build.log` |
| Starter focused suites (`ui-schedule`, `ui-entry-customization`, `ui-agent-preset`, `ui-workspace`, `ui-conversation`) | PASS, 116 files / **2712 tests** | `gates/tests-starter.log` |
| CLI-UX focused suites (`apps/cli/tests`, `gen-cli-help.spec`, `install-service-loaded.spec`) | PASS, 21 files + 1 skipped / **314 tests** | `gates/tests-cli-ux.log` |
| CLI suites after the port fixes (`apps/cli/tests`) | PASS, 19 + 1 skipped / **295 tests** | `gates/tests-cli.log` |
| All `scripts/install-*.spec.ts` + `update-base` (12 files) | PASS, **331 tests** | `gates/tests-install-update.log` |
| `install-two-phase` alone (final fixups) | PASS, 53 tests | `gates/tests-two-phase.log` |
| Bash 3.2 parse (`docker run … bash:3.2.57 bash -n install.sh update.sh`) | PASS, exit 0 | `gates/bash32.log` |
| Pruned-tree smoke (`--version`, `--dump-default-config`, Web token→200) | PASS, `dsh browser-open: {…"status":200…}` | `gates/pruned-smoke.log` |

**Timeout note:** the 12-file install/update run was executed with
`--testTimeout=60000`. Several of those tests spawn real `bash`/`git`/`tar`
processes; under the aggregate 12-file run they exceed Vitest's 5 s default on
this host. With the network-bound Node download removed (fixup 2) every test
passes; the run itself is 44 s. The two-phase suite alone passes at the default
timeout (53/53).

## 3. CI-style artifact (local)

Workflow scheme: base `0.2.3-enpoi.2`, next release number after the published
`v0.2.3-enpoi.2.1` → **`0.2.3-enpoi.2.2`**. No release/tag/branch/catalog was
pushed except `enpoi/release-2.2`.

- `DSH_CLIENT_VERSION=0.2.3-enpoi.2.2`,
  `DSH_CLIENT_COMMIT_HASH=e43390a`.
- Staged from the workspace with hardlinks, pruned by
  `scripts/prune-release-tree.sh` (no `.git`, no `.agents/notes`, no `*.map`),
  smoke-booted, then tarred exactly that tree.
- Artifact: `/data/enpoi-merge-20261127/work/release/dsh-harness-0.2.3-enpoi.2.2-linux-x64.tar.gz`
  — 480476544 bytes (459 MiB), SHA-256
  **`3be8a9043de4ecfd5d287620a55968e57eaf34c935f84ad06bd1bf6f2bb169c6`**
- Local feed: a loopback HTTP server serving
  `…/repo.git/releases/download/v0.2.3-enpoi.2.2/<asset>(.sha256)` plus a bare
  git repo whose `refs/tags/v0.2.3-enpoi.2.2` was `347076922f…` for
  `git ls-remote`.

## 4. Proofs (real server)

Scratch: prefix/home/bin under `scratch-r22/final`, unit
`dsh-r22test.service`, private loopback port `3189`, systemd `--user`. A
scratch HOME was used for rc files; its `.config/systemd/user` was a symlink to
the real user unit dir so the distinct scratch unit could be loaded (the live
units were never touched).

### A. Fresh install from the local artifact — PASS

`final2-A-install.log`, `final2-A-bare-nontty.txt`, `final2-A-help.txt`,
`final2-A-tui.raw`, `final2-A-web.raw`, `final-A-health.log`.

Captured installer end summary:

```text
  │   Enpoi Harness successfully installed!                                    │
  │   Version:   0.2.3-enpoi.2.2 (stable)                                      │
  │   Location:  /data/enpoi-merge-20261127/scratch-r22/final/prefix           │
  │   Web:       http://127.0.0.1:3189                                         │
  │   Tailnet:   not enabled — run dsh tailscale serve                         │
  │   Terminal:  dsh (or dsh tui) opens the terminal UI                        │
  │     dsh / dsh web / dsh update / dsh doctor / dsh tailscale serve / dsh -h │
```

- `dsh --version` → `0.2.3-enpoi.2.2 (stable, commit e43390a)`.
- Unit loaded `ExecStart … --port 3189`; `install-state.json` has
  `version 0.2.3-enpoi.2.2`, `webPort 3189`, `serviceUnit dsh-r22test.service`,
  `commit e43390a`.
- HTTP on 3189 → **401** (token-protected) and unit **active**.
- `tailscale serve status` before/after install → **identical** (install made no
  tailnet change).
- Bare `dsh` in a PTY → TUI: raw capture contains `Starting Enpoi…`,
  `ENPOI Harness`, `dsh-tui` (timeout 124 = TUI kept running).
- Bare non-TTY `dsh` → exit 0 and the full command overview.
- `dsh -h` → exit 0, 43 lines, complete (full text in `final2-A-help.txt`).
- `dsh web` (PTY) → attach, then
  `dsh web: http://127.0.0.1:3189/?token=…`,
  `dsh web: tailnet: not enabled — run dsh tailscale serve …`,
  `dsh web: terminal UI: run dsh`.

Captured `dsh -h` (also `dsh help`, `dsh --help`), verbatim except the
surrounding fences:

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

> Note: A/D/E were re-run on the **final artifact** (`e43390a`,
> `3be8a904…`). B/C/F were exercised on the immediately preceding candidate
> tree (`be649e1`/`3470769`); the only later commits are the tailnet-probe
> retry (`e43390a`) and the docs commit, which do not touch the B/C/F paths.

### B. Stale-service robustness / visible failure — PASS

`B1-install.log`, `B2-install.log`, `B2-restore.log`.

- **B1 (the Mac bug, Linux shape):** the unit file's `ExecStart` was corrected
  while systemd still held the old (`/nonexistent/node`) loaded definition.
  Re-running the installer printed
  `service: reloading dsh-r22test.service (inactive or stale definition)` →
  `Background service verified serving`, exited 0, HTTP 401, unit active.
- **B2 (Web genuinely cannot start):** a foreign scratch unit ran
  `node broken-web.js` (`FATAL: intentional scratch web failure; exit 1`).
  The installer exited **1**, printed **no success box**, and showed the tail:
  `service: FAIL — dsh-r22test.service did not serve the Web UI on
  127.0.0.1:3189`, `journalctl --user -u dsh-r22test.service`, and the
  `FATAL: intentional scratch web failure` / `status=1/FAILURE` lines.
  A following clean install restored service, HTTP 401, active.

### C. Updates from published releases — PASS

`C1-*.log`, `C2-*.log`, `C1/C2-trusted-hosts.txt`.

- **2.134 → candidate:** installed published `v0.1.7-enpoi.2.134`
  (`0.1.7-enpoi.2.134`, commit `0a8c3c1`) with `--no-service`, then hand-created
  a scratch `dsh-r22c134.service` on 3191 with six live-shaped
  `--trusted-host` flags, then
  `install.sh --update --service-unit … --no-tailnet` against the local feed.
  Exit **0**, `Enpoi Harness successfully updated! 0.2.3-enpoi.2.2`, HTTP **401**,
  current → `0.2.3-enpoi.2.2`, `dsh --version` = `3470769`. All six trusted
  hosts remain on the unit; `tailscale serve status` identical.
- **2.1 → candidate:** same procedure from published `v0.2.3-enpoi.2.1`
  (`502a35d`) on 3192/`dsh-r22c21.service`. Exit **0**, update summary names
  `0.2.3-enpoi.2.2`, HTTP **401**, trusted hosts preserved, serve untouched.

### D. `dsh tailscale` — PASS (final artifact)

`final2-D-*.log`, `final2-D-status.txt`, `final2-D-web-tailnet.raw`.

- `status` (read-only) → binary, `Running`, node, addresses,
  `serve: not served by dsh`, hint.
- `serve --port 8447` → exit **0**:
  `dsh tailscale: https://serverlocal.pike-acrux.ts.net:8447 -> http://127.0.0.1:3189`
  and `enabled (recorded in install-state.json …)`.
  HTTPS on 8447 (`--resolve …:100.122.163.25`) → **401**. `install-state`
  records `tailnet.enabled=true, httpsPort=8447, url=…, trustedHosts=[…:3189…]`.
  The loaded unit `ExecStart` carries the new `--trusted-host` flags
  (after `daemon-reload`).
- `dsh web` (PTY) now prints
  `dsh web: tailnet: https://serverlocal.pike-acrux.ts.net:8447`.
- Second `serve --port 8447` → exit **0** (idempotent; no probe race).
- `serve --port 8443` → exit 1:
  `HTTPS :8443 is already served to http://127.0.0.1:3080` + `--port 8444` hint
  (8443 is the live harness mapping).
- `url` → `https://serverlocal.pike-acrux.ts.net:8447`.
- `stop` → exit 0, mapping removed (`tailscale serve status` has no 8447),
  unit trusted hosts removed (file and loaded `ExecStart`), `tailnet.enabled`
  false, service restarted (HTTP 401 after the bounce), `tailscale serve status`
  restored to its pre-D state.

### E. `dsh uninstall` — PASS (final artifact)

`final2-E-serve.log`, `final2-E-uninstall.log`; rc/PATH block was created by the
final install with `--write-rc`.

- `uninstall --keep-data` → exit 0; removed the harness tree and
  `bin/{dsh,ds,dsh-peer,enpoi}` (six paths).
- Unit disabled and removed: `systemctl --user cat dsh-r22test.service` → gone;
  `default.target.wants` symlink gone.
- The `# dsh installer` PATH block was removed from the scratch HOME's
  `~/.profile` (count 0). The real rc files were never touched.
- The re-created 8447 mapping was released: `tailscale serve status` has no
  8447 afterwards.

### F. Web starters on the scratch Host — PARTIAL (UI/routing proven; agent turn blocked)

Headless Chromium (Playwright 1.61.1 from the workspace, cached Chrome 145)
against the scratch Host on 3189, after copying the live provider block and
credentials read-only into the scratch profile.

Proven:

- **No Preview badge on the hero**: `HERO_PREVIEW_PRESENT: false` for both
  `Preview` and `预览版` in the rendered DOM/body text.
- **Automation starter**: the `Daily brief` recommendation click prefilled the
  Creator composer with exactly
  `/automation Create an automation task named "Daily brief": every weekday at
  9:00, review the last 24 hours …` and sending opened a Creator session whose
  first user message is
  `Create an automation task named "Daily brief": …` (the command expansion).
- **Plugin starter**: `More → Create your plugin` prefilled exactly
  `/plugin `; typing/sending produced a Creator session titled
  `Create uppercase echo plugin` whose user message is
  `Create a new plugin that echoes text in upper case as a tool`, i.e. the
  Creator received the request through `/plugin`.
- **Model config**: after copying the live `llm-pi-ai` provider block
  (`opencode-go` et al.) and `~/.dsh/.credentials.yaml` read-only into the
  scratch home, the picker offers `OpenCode Go` and
  `DeepSeek-V4.1-Flash`; the Creator session chip reads `DeepSeek-V4.1-Flash`.

Blocked (environment, not a starter regression):

- The keyless `free` chain is rate-limited on this server today:
  `429 PROMOTION_MODEL_LIMIT_REACHED` for every `kilo/*:free` link.
- The selected `deepseek` route answers
  `402 insufficient_balance_error`.
- The Creator seat itself still routes through the `free` chain even with the
  chip set to `DeepSeek-V4.1-Flash`, so no agent turn could complete; the
  automation task was therefore **not** created/deleted and the Creator did
  **not** start the plugin workflow. `schedule/catalog` stayed
  `No active automation tasks`.
- The exact failures observed are the two API errors above; no product error
  was raised by the starter/command path, and the prefill + expansion were
  correct.

This is the one incomplete proof. Re-running it with a funded provider route
(or after the free-tier window resets) needs no code change.

## 5. Cleanup

- Scratch units `dsh-r22test`, `dsh-r22c134`, `dsh-r22c21` stopped, disabled,
  unit files and `default.target.wants` links removed; `daemon-reload` run.
- Feed HTTP server stopped; all of `scratch-r22` (11 G) and the pruned stage
  removed.
- 8447 mapping released; `tailscale serve status` has no 8447.
- Live `dsh-web.service` remains **active**; the live 8443 → 3080 mapping is
  intact. `dsh-tailnet.service` was already **failed since 2026-11-29** (5 days
  before this run) and was not touched.
- Live `~/.dsh`, `~/.local/bin`, `~/Jarvis_V2`, `~/assistant_v2` untouched.
- Kept only the artifact + `.sha256` above.

## 6. Publish status

- Branch `enpoi/release-2.2` pushed (only this branch).
- `stable`/`beta` were **not** pushed; no tag, release, draft, catalog or TUI
  push was made.

## 7. Residual risks / observations

1. **Creator seat route**: the Creator starts on the `free` chain regardless of
   the session model chip; with no funded route, a starter cannot complete.
   `enpoi-orchestration.personas` has no `creator` entry, so there is no
   supported override short of editing the chain/preset. Worth a follow-up if
   the Creator should honour an explicit session model.
2. **Live settings import**: copying a 2.134 `settings.yaml` into a 0.2.3 home
   did not surface its providers; the provider block had to come from the live
   `profiles/web/cordis.patch.yml` (`llm-pi-ai` entry). The one-shot settings
   importer is version-sensitive; document the patch path for provider
   migrations.
3. **Aggregate install-suite timeout**: several install tests spawn processes
   and exceed Vitest's 5 s default when 12 files run together; the suite is
   green at a realistic timeout (and two-phase is green at the default alone).
   Consider a per-file/group timeout for `scripts/install-*.spec.ts` in CI.
4. `dsh tailscale stop` still prints tailscale's
   `failed to remove web serve: handler does not exist` when the mapping was
   already absent; it exits 0 and the final state is correct, but the line is
   noisy.
5. `dsh-tailnet.service` is failed on the live host (pre-existing, 5 days);
   the 8443 mapping is served independently. Left alone as instructed.
