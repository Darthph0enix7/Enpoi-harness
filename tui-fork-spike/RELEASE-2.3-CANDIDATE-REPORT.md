# Release 2.3 candidate

Branch: `enpoi/release-2.3`, created from `enpoi/stable` (`3ce59bea55`,
`v0.2.3-enpoi.2.2`). Candidate commit `1e133dff2e`. Nothing was pushed except
the release branch; no tag, release, catalog, `stable`, or `beta` push.

## 1. Merge

Both hotfixes merged `--no-ff` with no conflicts:

- `2f12aa8046` merge `enpoi/hotfix-compaction` (`994670c8ba`)
- `5a66da8cba` merge `enpoi/hotfix-install` (`3e349a7491`)

They touch disjoint sets (compaction/llm-pi-ai/client policy vs install,
workflow, auth profile, wizard), so no hunk overlapped. The `wt-install` worktree
was removed first; `enpoi/hotfix-install` was left intact.

## 2. Review findings addressed

### a. Misleading step-2 pnpm version

`scripts/install.sh` no longer prints a pnpm version before the release tree
exists. Step 2 now says `Corepack pnpm: enabled`; the pin is reported once the
tree declares it (`pnpm pinned to 11.28.5` before the profile install). A fresh
install summary therefore cannot show corepack's 12.x default. The
`_pnpm_display_version` helper and its test remain (used by the standalone
probe test).

### b. Release gate and a developer skin mirror

`.github/workflows/harness-release.yml` sets
`DSH_SKIN_MIRROR: /nonexistent/dsh-release-skin-mirror` on the branding step, so
the `dsh-rebrand.mjs --check` contrast guard skips a local `~/dotfiles` mirror on
a runner or self-hosted builder. The guard still runs when the mirror is
explicitly configured.

While exercising the gate we found the built `ui-layout` productTitle is a
template literal (``const productTitle=`DeepSeek Harness`;``) on this toolchain,
while the rebrand only replaced a double-quoted literal and the check only
warned. `dsh-rebrand.mjs` now matches either quote style (any spacing) and
`--check` fails on any remaining upstream title bake. Verified:
`[rebrand] PASS: … runtime title …` with the built client containing
``const productTitle=`Enpoi Harness`;``.

### c. Loopback trust requires a loopback TCP peer

`packages/host/authentication-token/src/browser-auth.ts`:

- New `isLoopbackPeer()` accepts `127.0.0.0/8`, `::1`, and `::ffff:127.x`.
- `isTrustedAuthority` trusts a loopback `Host` only when `trustLoopback` is on
  **and** `request.socket.remoteAddress` is loopback. A non-loopback Host still
  uses the tailnet rule, so a tailscale-serve request from 127.0.0.1 with a
  `*.ts.net` Host stays trusted on the tailnet path. An absent socket address is
  not trusted.
- `ConnectionTrustRequest.socket` now carries the optional `remoteAddress`.

The failure that made this non-trivial: the remote-connection root route is an
anonymous `WebResource`, so it re-authenticates from the Fetch `Request`, which
has no socket. `WebResource` now receives the original `WebAuthRequest` as an
optional third argument (webserver `serveResource` passes it; in-process
`readResource` omits it), and `remote-connection.readRoot` forwards
`wire.socket` into that re-authentication. Without this, every real loopback
root visit returned 401.

Tests added: forged `Host: localhost` / `127.0.0.1` / `[::1]` from non-loopback
peers is not trusted (and no socket is not trusted); a real loopback root
request is served the app; the tailnet-proxy case stays trusted. Documented in
`profile/web/cordis.patch.yml`: shared multi-user machines can set
`trustLoopback: false`.

### d. Wizard Delete key turns web search off when it is the active provider

`packages/client/ui-settings-models/src/client/WelcomeWebStep.tsx`: deleting the
stored key of the currently active search provider also applies the explicit off
state (`search: null`, `toolToggles.search: false`). Deleting a non-active
provider's key leaves the current selection alone. Both paths are tested.

### Merge-surfaced test drift

`scripts/install-self-restart.spec.ts` expected the delegated restart sequence
without the install hotfix's `maybe_open_browser_when_up` call between the
summary and JSON output; updated to the shipped order.

## 3. Gates (final tree `1e133dff2e`)

Node `v24.22.3` (toolchain), `CI=true` where relevant.

| Gate | Result |
| --- | --- |
| Frozen install (`pnpm install --frozen-lockfile`) | PASS |
| Full `pnpm run typecheck` | PASS 5/5 |
| `pnpm run build:official` | PASS 10/10, 415 client artifacts |
| Catalogs `--check` (client, cordis, cordis-inspect, tool, config, dependency, persistence, session-format, official-bundle) | PASS 9/9 |
| `gen-cli-help --check` | PASS, 7 pages current |
| Profile plugin build | PASS (fingerprints verified) |
| Vendored TUI build | PASS, 73 M closure / 22 M compiled |
| `scripts/install-*.spec.ts` + `update-base` + `profile-build-freshness` + `locale-dictionary-parity` | **354/354**, 14 files (`--testTimeout=60000`) |
| `scripts/install-update-maintenance.spec.ts` alone | 35/35 |
| Browser auth (`browser-auth.host.spec.ts`) | 20/20 |
| Remote root page + webserver + browser auth | 64/64 |
| Wizard step (`welcome-wizard-view.client.spec.tsx`) | 58/58 |
| Compaction-basic + llm-pi-ai + agent-loop + web-setup | 1781 passed; one known pre-existing failure (below) |
| Bash 3.2 parse (`bash:3.2.57 bash -n install.sh update.sh`) | PASS exit 0 |
| Pruned-tree smoke (`--version`, `--dump-default-config`, token→200) | PASS (`dsh browser-open: {…"status":200…}`) |

Known pre-existing failure: `packages/compaction/compaction-basic/tests/runtime-context-admission.spec.ts > retains required cwd in the first request after proactive compaction…` (`shadowedSeqs` expected 6, got 5). It fails on `3ce59bea55` and on the compaction hotfix commit per
`HOTFIX-COMPACTION-REPORT.md`; unrelated to this release.

## 4. Artifact

`/data/enpoi-merge-20261127/work/release/dsh-harness-0.2.3-enpoi.2.3-linux-x64.tar.gz`

- 480,529,454 bytes (459 MiB)
- SHA-256 `50f267c8fd754a55be200ddb6719d23d10d0efcdacb7007f7a5672e6f2741566`
- Built with `DSH_CLIENT_VERSION=0.2.3-enpoi.2.3`,
  `DSH_CLIENT_COMMIT_HASH=1e133df`; staged with hardlinks, pruned by
  `scripts/prune-release-tree.sh` (no `.git`, no `.agents/notes`, no `*.map`),
  smoke-booted, then tarred exactly that stage.

Local feed for the proofs: a static server on `127.0.0.1:8891` served a bare
`repo.git` (dumb HTTP, `update-server-info`) with tags
`v0.2.3-enpoi.2.2`/`v0.2.3-enpoi.2.3` and the two release assets under
`repo.git/releases/download/<tag>/`. The 2.2 asset is the **real published**
`dsh-harness-0.2.3-enpoi.2.2-linux-x64.tar.gz` (checksum verified); the 2.3
asset is the candidate above.

## 5. Scratch proofs

Scratch prefix/home/bin under `scratch-r23`, unit `dsh-r23test.service` (scratch
HOME, `.config/systemd/user` linked to the user unit dir), port `3192`. Live
`~/.dsh`, `~/.local/bin`, `dsh-web`, tailscale serve, `~/Jarvis_V2`, and
`~/assistant_v2` were not written.

### A. Fresh install from a deleted cwd inside the scratch DSH_HOME — PASS

The installer was sourced inside a shell that removed its own cwd (the new
`bash` process starts before the directory is unlinked, so no shell-startup
`getcwd` noise is possible), then ran `--prefix … --dsh-home … --service-unit
dsh-r23test.service --no-tailnet` against the local feed.

```text
[2/6] Preparing Node.js runtime & Corepack
  ✓ Corepack pnpm: enabled
[4/6] Building core harness & dependencies
  ✓ Prebuilt tree installed (no build required)
[5/6] … ✓ pnpm pinned to 11.28.5
  ✓ Installing Enpoi profile dependencies (pnpm install)
  ✓ Verifying Enpoi profile plugins
[6/6] ✓ Background service installed and started (dsh-r23test.service)
  Enpoi Harness successfully installed!  Version: 0.2.3-enpoi.2.3 (stable)
```

- `getcwd` / `chdir` / `shell-init` occurrences in install output and log: **0**.
- No `Installing workspace dependencies`; no source build.
- `profiles/web/node_modules/{vitest,esbuild,@types/node,@rolldown/binding}`:
  **absent**.
- Service active; `ExecStart … --port 3192`; `dsh --version` →
  `0.2.3-enpoi.2.3 (stable, commit 1e133df)`.
- Fake opener: `maybe_open_browser_when_up` captured
  `http://127.0.0.1:3192/?token=…`, byte-equal to
  `state/web-url.json` and to `dsh web --no-open --port 3192` output.
- Loopback `GET http://127.0.0.1:3192/` without a token → **200**,
  `<title>Enpoi Harness</title>`, `data-dsh-skin="summer-liquid-glass"`.
- Forged loopback Hosts from a non-loopback peer: a foreground listener bound
  to the tailnet IP `100.122.163.25:3192` (the CLI refuses `--host 0.0.0.0`)
  answered `Host: 100.122.163.25:3192` → **200** (tailnet rule), while
  `Host: 127.0.0.1:3192`, `Host: localhost:3192`, and `Host: [::1]:3192` from
  the same tailnet peer → **401** (`Connect to this Host`). This is the live
  analogue of the unit test.

### B. Update from published `v0.2.3-enpoi.2.2` to the candidate — PASS

Installed the real 2.2 asset with **2.2's own installer** so the legacy profile
hook was present (`profile/web/package.json` had
`"postinstall": "node scripts/dsh-rebrand.mjs"`; unit ExecStart pointed at the
scratch B prefix). Then ran the candidate `scripts/install.sh --update` targeting
`v0.2.3-enpoi.2.3`.

```text
health: identity PASS — current=0.2.3-enpoi.2.3 marker=… state=… cli=…
health: web      PASS (HTTP 401 on 127.0.0.1:3192)
health: service  PASS (dsh-r23test.service)
health: profile  PASS (…/B/dshhome/profiles/web)
health: shim     PASS (…/B/bin/dsh --version)
health: PASS
Enpoi Harness successfully updated!  Version: 0.2.3-enpoi.2.3 (stable)
```

- Profile postinstall: **removed** by the update.
- Unit ExecStart rewritten to the B prefix; service active.
- `dsh --version` → `0.2.3-enpoi.2.3 (stable, commit 1e133df)`.
- After the service finished booting (`state/web-url.json` live pid), loopback
  `GET /` without a token → **200**, `<title>Enpoi Harness</title>`.
- `getcwd`/`chdir`/`shell-init` in the update output/log: **0**.

### C. Compaction on the 1,024,000 / 921,600 model — PASS

Mock OpenAI-completions provider on loopback with one model:
`contextWindow: 1024000`, `maxTokens: 921600` (the incident entry), reached
through a `--patch` overlay on the headless profile. The mock returns ~135k
characters of text plus a `read` tool call for three rounds, then a final answer.
Task: 200,052 characters (~50k tokens).

Result (`session.v5.jsonl.zstd` decompressed):

- `request/header` request cap `maxTokens: 128000` (bounded from the 921,600
  capability), context window `1024000`.
- `compaction/start` events: **0**.
- Step `totalTokens`: 34,750 per assistant step across three rounds; fabricated
  final surface ≈154k tokens, well above the legacy 36,864 threshold, so zero
  compactions is real relief, not a smaller session.

Real Free-group sanity (no rate limit encountered): headless `kilo` /
`baidu/ernie-5.5-flash-preview:free` short task answered exactly
`real-free-ok`; its session also has `compaction/start: 0` and the request cap
`128000`.

## 6. Residual / notes

- `runtime-context-admission.spec.ts` remains the known pre-existing failure.
- The loopback bypass is intentionally single-user: a shared multi-user host
  should set `trustLoopback: false`.
- `dsh web --host 0.0.0.0` is refused by the CLI; the forged-peer proof binds the
  concrete tailnet address instead.
- `maybe_open_browser_when_up` only opens when the tokenized state record is
  already live. On a very fast install the service may still be booting when the
  summary prints, in which case the installer correctly logs the `dsh web`
  hand-off instead of opening an untokenized URL; the opener proof above calls
  the same function against the live record. (The tokenized URL is never
  guessed.)

## 7. Cleanup

Scratch prefix/home/bin, sessions, mock provider, local feed, staging tree, and
smoke tree were removed; the scratch unit `dsh-r23test.service` was stopped and
its unit file deleted with a `daemon-reload`. Only the artifact and its
`.sha256` were kept under `work/release/`.
