# 17 — The Enpoi Harness TUI (vendored terminal front door)

Read this when the terminal experience, its launcher, its state, its Host attach,
or a TUI/Web parity question is in front of you. The Web remains the full surface;
the TUI is the fast terminal front door for sessions, models, settings and updates.

## Where it lives

- **Release tree:** `$REPO/apps/enpoi-tui/` (vendored source; `dsh tui` routes here).
- **Fork source of truth:** the separate TUI checkout (`enpoi/wave7` branch of the
  TUI fork). A TUI change is committed there first, then re-imported into
  `apps/enpoi-tui/src` (see §Re-import).
- **Launcher:** `apps/enpoi-tui/bin/dsh-tui.js`; `dsh tui` resolves the installed
  release, never a registry copy. The app builds through
  `scripts/build-enpoi-tui.sh` (the release workflow runs it before packaging).
- **Validated engine line:** `src/dsh-adapter/contract.ts` pins
  `UPSTREAM_VALIDATED_VERSION = '0.2.3-enpoi.1'` and accepts the
  `0.2.3-enpoi.N` patch line; host-provided packages outside the vendored app's
  static closure are optional at runtime. A real missing package still reports.

## How it attaches

1. Reads `$DSH_HOME/state/web-url.json` (or the `--resume`/`DSH_TUI_*` overrides)
   to find the running Host.
2. Exchanges the launch token for the session cookie, then opens the multiplexed
   Typert Remote stream at `/api/remote.mux`.
3. Runs the same owner-scoped Remote calls as the Web: `settings/*`,
   `session/*`, `modelCatalog`, `llm/*`, `updateCheck/*`, `remoteConnection/status`,
   and `pluginManager/*`.

The Host is not restarted by the TUI; `/quit` only detaches. `dsh restart
--after-turn` is the safe update/restart path from inside a hosted turn.

## State lives in `~/.dsh-tui` (not `$DSH_HOME`)

Preferences and local caches are terminal-local: `settings.json`, `history.jsonl`,
`usage.json`, `model.json`, `agent-preset.json`, `permission.json`,
`session-mounts.json`, `theme.json`, `lang.json`, `onboarding.json`, `crash.log`,
plus `backends/<id>/`. Harness data (sessions, profiles, credentials, pools) stays
under `$DSH_HOME`. An isolated Host does not move the TUI's own state directory.

## Screens and commands

- **Launchpad:** branded wordmark, Recent/Archived sessions, New Session, resume.
  Wave 12 scales the wordmark before the plain fallback and removes the narrow
  side-panel drawer; a cold start holds the launchpad until the Enpoi session is
  adopted (never flashes a second empty screen).
- **Chat:** message stream, tool cards, subagent/job panels, Stop/Stop-all,
  approvals, goals, queue/steer, trajectory view.
- **Host settings** (`/settings <page>` or the Settings screen's Host tab):
  Permissions, Models, Capabilities, Tool groups, Skills, MCP, Plugins, Theme,
  Update, **Remote**, and the advanced pages (General, Fleet, Providers, Model
  groups, Presets, Orchestration, Permission mode). The **Remote** page is a
  read-only mirror of the Web's Remote connection card: advertised access address,
  availability (`reachable and trusted`, `untrusted-host`, `loopback-only`), token
  login state, current invitation state, and a pointer to Web for QR/pairing.
- **Model groups/chains:** `/model` uses the same group/chain registry. A bounded
  chain retry renders the durable `llm/chain-waiting` event as a `WAIT` trajectory
  row with the wait message, round and wait time.
- **Updates:** `/update` and the Host settings Update page use the same
  `updateCheck/*` Remote as Web; prepare/apply/restart semantics are shared.
- **Subcommands:** `dsh-tui update`, `doctor`, `safe` (`safe --rescue`), `version`,
  `help`. `doctor` checks the engine/profile/launcher alignment and API-key
  presence without printing secrets.

## Re-import (TUI change → release)

1. Commit the tested change on `enpoi/wave7` in the TUI checkout.
2. Copy the changed `src/**` files into `$REPO/apps/enpoi-tui/src/**`. Preserve the
   release-only files that are not in the TUI checkout: `src/dsh-adapter/contract.ts`
   (validated line/optional package closure), the `llm/chain-waiting` fold in
   `trajectory/{guards,projection}.ts`, and `adapter/channel/session-projection.ts`
   (event allowlist).
3. Rebuild with `bash scripts/build-enpoi-tui.sh` and typecheck the app.
4. Commit as `sync(tui): re-import …`.

## Known gaps (deliberate)

- **Automation tasks / Schedule** are Web-only. The Host Schedule service and the
  `schedule_*` tools are shared, but the TUI has no task-manager page; manage
  tasks in Web → Automation tasks.
- **QR login and browser pairing** need a camera and a browser; the TUI Remote
  page shows state only.
- **Integrated terminal** (the owner's fish/conda profile, xterm WebSocket) is a
  Web surface (`enpoi-terminal` host + `ui-brand-enpoi` client). The TUI is itself
  the terminal front door.
