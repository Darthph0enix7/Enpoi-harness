# Hotfix — install experience (fresh device, no build tools)

Branch: `enpoi/hotfix-install` (created from `enpoi/stable` = `3ce59bea55`, `v0.2.3-enpoi.2.2`).
Scope: installer, release packaging, loopback auth, welcome-wizard web step.
No stable/beta push. Live `~/.dsh`, `~/.local/bin`, `dsh-web`, tailscale serve, `~/Jarvis_V2`,
`~/assistant_v2` were never written. Adam's Mac was treated as read-only evidence.

## What was wrong (from the Mac 2.2 install)

1. The profile `pnpm install` pulled **devDependencies** (vitest/@vitest, @types/node,
   esbuild, @rolldown/binding) and built `esbuild`; the profile package also ran a
   `postinstall` (`dsh-rebrand.mjs`) that patched the harness tree at install time.
2. `curl | bash` from inside `~/.dsh` left the shell/children on a deleted cwd:
   `shell-init: error retrieving current directory` / `chdir: error retrieving …`.
3. `Corepack pnpm: ?` — version detection failed; a fresh install could also let
   corepack default to a newer pnpm major before the release pin was known.
4. The installer opened the **untokenized** `http://127.0.0.1:3080/`, landing on the
   remote-pairing page, while `dsh web` opens the tokenized URL from
   `$DSH_HOME/state/web-url.json`.
5. A hand-typed same-machine `127.0.0.1` visit still showed the pairing gate.
6. Wizard → Web search: a verified key looked empty again after Back → Next.

## Changes

### 1. Install is prebuilt/runtime-only (`scripts/install.sh`, `profile/web/package.json`, `.github/workflows/harness-release.yml`)

- `profile_install` now runs `pnpm install --prod --reporter=append-only …`: no
  devDependencies, no esbuild/vitest build on the device.
- Removed the profile `postinstall` from `profile/web/package.json`. The rebrand is now
  a build step: the release workflow applies **and verifies**
  `profile/web/scripts/dsh-rebrand.mjs` after `build:official`; an explicit source build
  applies the same transform from the installer (`apply_build_rebrand`). No install-time
  patching of a shared harness tree.
- `strip_profile_postinstall` removes the legacy `dsh-rebrand.mjs` hook from an
  already-installed/upgraded live profile (only the known hook; an operator's own
  postinstall is kept), before the dependency hash is taken.
- Non-actionable pnpm output stays in `install.log`; `--reporter=append-only` keeps the
  terminal to step lines (default `run_logged` already logs stdout/stderr).
- pnpm version: new `pnpm_version`/`_pnpm_display_version` run with an explicit existing
  cwd and never render `?` (falls back to the resolved pin). `activate_pnpm_pin` is now
  also called from `profile_install` once the release tree (and its pin) exists, so a
  fresh install does not drift to the corepack default major.
- Reuse: Node reuse is unchanged (supported PATH/managed -> reused; unsupported -> managed).
  pnpm now reuses an ambient copy **only when its version equals the declared pin**; with
  no pin yet it uses corepack, so no wrong-major ambient pnpm is adopted and no duplicate
  prefix shim is created when a compatible one already exists.
- Bloat check on the packaged tree: source maps 0; committed tests/Agent Notes/dep
  READMEs already pruned by `prune-release-tree.sh`; `node_modules` test files total
  2.7 MB (left in place — removal risk outweighs the size). `typescript` (24 MB) is part
  of the deliberately shipped full closure (`--prod` prune is documented as unusable).

### 2. cwd safety (`scripts/install.sh`)

`ensure_safe_cwd()` runs once after `$PREFIX`/`$DSH_HOME` are resolved (main body, before
any mode dispatch): if `getcwd` fails or the cwd is inside `$PREFIX`/`$DSH_HOME`, it
`cd`s to `$HOME` (or `/`). Every child step already runs with an explicit workdir via
`run_logged`.

### 3. Opener = `dsh web` URL (`scripts/install.sh`)

`web_state_open_url()` reads `$DSH_HOME/state/web-url.json` (the same record `dsh web`
uses), requires a live pid and a serving HTTP surface, and returns the **tokenized**
URL. `maybe_open_browser_when_up` opens only that URL (install and update); with no live
record it prints the `dsh web` hand-off instead of opening the untokenized page.

### 4. Loopback cold page (`profile/web/cordis.patch.yml`)

The Enpoi profile now sets `trustLoopback: true` for `authentication-token`. A
same-machine loopback visit auto-authenticates (the API trust fence already treats a
loopback Host as the operator's machine), so it shows the app, not remote pairing.
Non-loopback authorities keep the launch-token/cookie flow. The launcher still opens the
tokenized URL; this only covers a hand-typed localhost address.

### 5. Wizard web step (`packages/client/ui-settings-models/src/client/WelcomeWebStep.tsx`)

- A successful **Verify** now persists the candidate with `search` still off
  (`persistVerified`), so re-entering the step reads the host status as configured
  instead of showing an empty "enter API key" field. Continue still performs the full
  enable in one apply.
- When a stored key is configured and writable, the panel shows the stored/masked state
  (`keyStored` placeholder + configured badge) and a **Delete** action that unsets the
  vault credential (`removeCredential`) and re-reads status. Typing a new value replaces.
- Other wizard secret surfaces audited: the provider step adds credentials through the
  persistent Add Provider modal and re-reads the provider list on re-entry; no reset.

## Verification

Environment: worktree `/data/enpoi-merge-20261127/work/release/wt-install`, Node
`v24.22.3`, pnpm `11.28.5` via corepack, frozen `pnpm install --frozen-lockfile`.

| Gate | Result |
| --- | --- |
| `pnpm run typecheck` | **5/5 gates PASS** |
| `pnpm run build:official` | **10/10 gates PASS**; 415 client artifacts |
| `vitest scripts/install-update-maintenance.spec.ts` | 35/35 (one 5 s repair test timed out only under a concurrent install; passes alone) |
| `vitest scripts/install-profile-deps.spec.ts scripts/install-two-phase.spec.ts web-setup/tests` | 158/158 |
| `vitest scripts/install-profile-merge.spec.ts scripts/profile-build-freshness.spec.ts scripts/locale-dictionary-parity.spec.ts` | 100/100 |
| `vitest packages/client/ui-settings-models/tests/welcome-wizard-view.client.spec.tsx` | 57/57, including the new `re-reads a verified key as configured after Back then Next` and `offers Remove…` |
| `node profile/web/scripts/verify-profile-template.mjs` | clean |
| CI-style artifact | `dsh-harness-0.2.3-enpoi.2.99-linux-x64.tar.gz` 386 MB (staged tree 1.6 GB), sha256 `a4e406352705ab54ac380dde650e7a266c539557bfd2ad72f401a009e6d4bf73` |

New installer tests cover: cwd inside the prefix / deleted cwd, pnpm version probe never
`?`, ambient pnpm reuse only on a pin match, the tokenized opener URL (and stale-pid
rejection), `--prod` + postinstall stripping.

### Fresh scratch install (prebuilt, from a deleted cwd)

Scratch `$PREFIX`, `$HOME`, `$BIN_DIR`, `--no-service`, port 3191 hint; the release was
served from a local static mirror with `DSH_GITHUB_URL=http://127.0.0.1:8891` and
`DSH_RELEASE_TAG=v0.2.3-enpoi.2.99`. The shell started **inside** the managed `$DSH_HOME`
(the Mac `curl|bash` case).

Observed:

```
[3/6] Fetching release archive (stable)
  ✓ Prebuilt release v0.2.3-enpoi.2.99 installed (linux-x64)
[4/6] Building core harness & dependencies
  ✓ Prebuilt tree installed (no build required)
[5/6] Configuring Enpoi profile & plugins
  ✓ pnpm pinned to 11.28.5
  ✓ Installing Enpoi profile dependencies (pnpm install) (14s)   # log: Done in 13.4s using pnpm v11.28.5
  ✓ Verifying Enpoi profile plugins (2s)                          # fingerprints verified, no build
[6/6] …
  ✓ System self-check passed
```

- `getcwd` / `chdir` / `shell-init` occurrences in `install.out` and `install.log`: **0**.
- No `Installing workspace dependencies`, no `Building core harness` step.
- `profiles/web/node_modules/{vitest,esbuild,@types/node,@rolldown/binding}`: **absent**.
- Terminal warning lines: **0** (pnpm output is in `install.log`).

### Opener == `dsh web` (fake opener on PATH)

Booted the scratch install (`dsh web --foreground --port 33191`) so it recorded
`state/web-url.json`, then:

- `dsh web --port 33191 --no-open` under a PTY printed
  `http://127.0.0.1:33191/?token=-AWYN…` — equal to the state record.
- The installer's `maybe_open_browser_when_up` with a fake `xdg-open` captured exactly the
  same URL. `dsh web == state: PASS`, `OPENER == dsh web: PASS`.

### Loopback cold page

Against the same running scratch server:

- `GET http://127.0.0.1:33191/` (no token) → **200**, `<title>Enpoi Harness</title>`, skin
  binding present (auto-auth, no pairing page).
- `GET /` with `Host: evil.example` (no token) → **403 forbidden** (non-loopback gate
  unchanged).

## Residual / not run

- **Headless-Chromium e2e for the wizard was not run in this lane.** The Playwright
  Chromium binaries exist, but the browser wizard's Verify canary needs a live provider;
  a hermetic browser run needs a mock provider server wired into the e2e scaffold. The
  reported Back → Next reset is covered by the component integration test (real
  `WelcomeWebStep` + operations seams) added in
  `welcome-wizard-view.client.spec.tsx`, which walks verify → Back → Next and asserts the
  configured/masked state and Delete action.
- `Corepack pnpm:` in step 2 still prints the shim's pre-pin version (12.26.0) because the
  release pin is not known until the tree is fetched; the actual profile install is pinned
  (`pnpm pinned to 11.28.5`, `Done in … using pnpm v11.28.5`). A future refinement could
  defer that summary line until after staging.
- The `dsh-rebrand --check` gate also checks a developer `~/dotfiles` skin mirror; in CI
  that mirror is absent (the check skips), so the workflow step is clean.

## Files

- `scripts/install.sh`
- `scripts/install-update-maintenance.spec.ts`
- `profile/web/package.json`
- `profile/web/cordis.patch.yml`
- `.github/workflows/harness-release.yml`
- `packages/client/ui-settings-models/src/client/WelcomeWebStep.tsx`
- `packages/client/ui-settings-models/tests/welcome-wizard-view.client.spec.tsx`
- `tui-fork-spike/HOTFIX-INSTALL-REPORT.md`
