# HOTFIX-POLISH — release numbering, preview notice, dead-model recovery

Date: 2026-12-03
Branch: `enpoi/hotfix-polish` (from `590087d900`)
Commit: `6949296977 fix(release): version by release count, hide preview notice, recover dead-model sends`
Worktree: `/data/enpoi-merge-20261127/work/release/polish-wt`
Node: `/data/enpoi-merge-20261127/toolchain/node-v24.22.3-linux-x64/bin/node` (v24.22.3)
Mac: `dartphoenix_mac@100.97.227.64` — **offline during this lane** (see §2).

## Outcome

- Release versions are now `<package.json version>.<N>`, where N is one more
  than the count of existing `v<base>.*` GitHub releases. A commit that already
  has a release (draft or published) reuses that exact tag, so re-dispatches and
  the catalog self-heal never invent a second tag for one build.
- The tree base is `0.2.3-enpoi.2`, so the first new release is
  `0.2.3-enpoi.2.1`.
- Enpoi no longer presents upstream's first-run "Preview Notice". A fork-owned
  `ui-settings-general.welcomeNoticeEnabled` switch defaults to off when absent;
  the shipped fresh settings write it as `false`. Upstream acknowledgement
  version bumps and upgrades from 2.134 that never wrote the switch stay hidden.
- A prompt accepted by the Host but failed before admission (notably
  `NO_ADAPTER` sessions whose provider was removed) now returns its text to the
  composer draft and asks the model picker to open. The durable turn error names
  the dead `provider/model` and offers the same picker recovery, so the operator
  sees exactly why the send failed and can pick a live model before resending.

---

## 1. Preview Notice hidden by a fork-owned switch

### Design

The notice is upstream's product copy in
`packages/client/ui-settings-models/src/client/locales.ts` (`welcomeTitle` /
`welcomeBody`). It re-appears whenever `WELCOME_NOTICE_VERSION
('2026-09-28.1')` moves. Editing that copy would be re-lost on the next sync, so
the fork now gates the surface with its own config field:

- `packages/client/ui-settings-general/src/index.ts`
  - `Config.welcomeNoticeEnabled: Volatile<boolean | undefined>`
  - schema: `welcomeNoticeEnabled: z.boolean().volatile()`
- `packages/client/ui-settings-models/src/onboarding-copy.ts`
  - `WELCOME_NOTICE_ENABLED_FIELD = 'welcomeNoticeEnabled'`
- `packages/client/ui-settings-models/src/client/welcome-store.ts`
  - `enabled = scope.value?.welcomeNoticeEnabled === true`
  - `acknowledged = !enabled || ack === WELCOME_NOTICE_VERSION`

Absence means off. That is what makes it survive an upstream ack bump and an
upgrade from a settings document that predates the field. An operator can still
restore the upstream notice with `ui-settings-general.welcomeNoticeEnabled:
true`.

`profile/web/fresh-settings.yaml` now ships:

```yaml
ui-settings-general:
  welcomeNoticeEnabled: false
```

### Evidence

Fresh-home seed, using the installer's real `copy_profile_tree` +
`seed_profile_home` in a throwaway `DSH_HOME`:

```
$ ... copy_profile_tree "$STAGE" "$DSH_HOME/profiles/web" seed
$ ... seed_profile_home "$STAGE"
dsh-install: seeded /tmp/opencode/polish-seed/dsh/settings.yaml

$ sed -n '1,6p' /tmp/opencode/polish-seed/dsh/settings.yaml
ui-settings-general:
  # Fork-owned switch: ...
  welcomeNoticeEnabled: false
```

Client tests:

- `packages/client/ui-settings-models/tests/welcome-store.client.spec.ts`
  - new: hidden with the switch absent, stale, or matching (fresh and 2.134
    shaped documents);
  - new: shown again only when explicitly enabled.
- `packages/client/ui-settings-models/tests/welcome-notice.client.spec.tsx`
  - new: a stale upstream acknowledgement still renders no dialog when the
    switch is absent;
  - existing exact-ack and re-acknowledgement cases still pass with the switch
    enabled.

Run result: `2 files, 16 tests passed`.

`profile/web/tests/fresh-home-boot.spec.ts` (real installer seed path) ran
`6 passed / 1 failed`; the failure is unrelated to this lane
(`ROLE_CHILD_ALLOW` now includes `explorer` while the spec still expects five
roles). The seed stage itself completed and assertions about the profile patch
passed.

D53 remains the recorded divergence note. This lane did not edit
`ENPOI-DIVERGENCES.md` to avoid colliding with the sessions lane; the source
change implements D53's decision rather than adopting upstream's ack version.

---

## 2. `NO_ADAPTER` sessions — no silent text loss

### Failure shape (live Mac data already captured)

`/tmp/opencode/mac/antigravity.json` (captured from the Mac by the sessions
lane) shows the exact first-step failure this lane handles:

```
request/header seq 11  antigravity / gemini-3.8-flash-tiered
turn/end     seq 17  { kind: 'error', error: {
  code: 'NO_ADAPTER',
  message: 'no adapter registered for provider "antigravity"',
  provider: 'antigravity',
  model: 'gemini-3.8-flash-tiered' } }
```

The claim splice (`agent/inbox/spliced`, `removedCount: 1`) is the first-step
inbox claim; the optimistic echo retires around `request/header`/`turn/end`.
The failure facts already carry both route fields, so the UI can name the dead
route exactly.

### Source changes

- `packages/client/ui-conversation/src/client/service.ts`
  - when an **accepted** submission retires as `failed` (never admitted), the
    composer draft is restored through
    `input.requestDraftInitialization(binding, { prompt: text,
    whenDraftExists: 'append' })`;
  - a `dsh:model-picker-open` window event is emitted after the draft restore;
  - rejected-before-acceptance sends keep the existing behaviour (the draft was
    never cleared), so no duplicate append.
- `packages/client/ui-model-selection/src/client/index.ts`
  - a small fork-owned bridge listens for `dsh:model-picker-open` and opens the
    live composer's existing `[data-model-trigger]` (focus + click) unless it
    is disabled or already expanded. This deliberately leaves the sessions
    lane's `ModelSelect.tsx` untouched.
- `packages/client/ui-chat/src/client/conversation-nodes/turn-error.ts` +
  `packages/client/ui-conversation/src/client/contract/records.ts`
  - `turn-error` nodes now carry the failure's `provider` and `model`.
- `packages/client/ui-chat/src/client/chat/MessageItem.tsx`
  - for `NO_ADAPTER` the row renders:
    **“The model `provider/model` of this session is no longer available —
    pick another model.”**
    plus a `Pick another model` action that emits the same picker event; the raw
    `NO_ADAPTER` code pill/clamp is suppressed.
- `packages/client/ui-chat/src/client/locale.ts`
  - `message.turnError.modelUnavailable` and `message.turnError.pickModel` in
    all eight dictionaries.

### Tests

- `packages/client/ui-conversation/tests/service-orchestration.client.spec.ts`
  - new: an accepted prompt retired `failed` puts its text back in the draft and
    fires the picker event.
- `packages/client/ui-chat/tests/conversation-node-definitions.client.spec.ts`
  - new: a `NO_ADAPTER` turn/end carries `provider` and `model` into the node.
- Result: `55 passed` (service) and `175 passed` (ui-chat + model-selection).
  The picker bridge itself is a DOM-level synthetic click over the existing
  trigger, so it has no separate component test after `ModelSelect.tsx` was
  restored to the sessions lane's file.

### Mac verification — BLOCKED

The Mac was offline for the whole lane:

```
$ tailscale status | grep macbook
100.97.227.64  macbook  ...  offline, last seen 13m ago
$ ssh -o BatchMode=yes -o ConnectTimeout=8 dartphoenix_mac@100.97.227.64 ...
ssh: connect to host 100.97.227.64 port 22: Connection timed out
```

LAN probing found no reachable host accepting the lane key either
(`192.168.188.37`, `.139` returned `Permission denied (publickey)`; the Mac was
not among the reachable SSH hosts). No Mac file, session backup, live harness
lib, or launchd service was touched by this lane — nothing needs rolling back.

Ready-to-run verification when the Mac returns (same method as the sessions
lane; back up first):

1. Seed a scratch `DSH_HOME`, copy one of `6bd9f340`, `90fe6e1d`, `af4bd709`
   under `~/.dsh/sessions/...`, and start a cloned harness (not the live 3080
   service).
2. Send a prompt through the Web at `https://macbook.pike-acrux.ts.net:8443`
   (or Host API `session/prompt` + `session/events`).
3. Expect `request/header`/`turn/end` with `NO_ADAPTER` and the recorded
   `antigravity/<model>`; in the browser expect the inline copy above, the
   composer still holding the sent text, and the model picker open. Pick a live
   model, resend, and expect a normal turn.
4. Only if live verification needs a compiled patch: back up the installed
   `packages/client/ui-chat/lib/client.js` and
   `packages/client/ui-conversation/lib/client.js` (plus the model-selection
   client bundle) exactly as the sessions lane backed up
   `agent-loop/lib/index.js`, record the backup names here, and restart only
   `gui/$UID/com.enpoi.dsh-web`.

---

## 3. Version scheme `<base>.<N>`

### Workflow

`.github/workflows/harness-release.yml` prepare step now:

1. reads `BASE` from the tree `package.json`;
2. lists releases via the GitHub API (`gh api --paginate .../releases`);
3. if this `GITHUB_SHA` already has any release (draft or published), reuses its
   exact tag/version;
4. otherwise `N = (# tags starting with vBASE.) + 1` and `VERSION = BASE.N`.

The existing dedupe step is unchanged: a published release with `SHA256SUMS`
for this commit still sets `skip=true`. The create step still reuses an existing
draft tag. The catalog job therefore receives the real tag on a re-dispatch.

### Bumped tree

- Root `package.json` and every `packages/*/*/package.json` /
  `apps/*/package.json` dsh manifest: `0.2.3-enpoi.1 -> 0.2.3-enpoi.2`
  (422 manifests).
- `profile/web/compatibility.json` now accepts `0.2.3-enpoi.2` for the shipped
  `dsh-compressor@0.1.0` and `dsh-fast@0.2.14` rows.
- TUI upstream contract `UPSTREAM_VALIDATED_VERSION` and its verification
  script/documentation now name `0.2.3-enpoi.2`.
- The TUI package's own `0.1.0-enpoi.N` release line is intentionally unchanged.

### TUI footer

`apps/enpoi-tui/src/dsh-adapter/contract.ts` adds
`installedHarnessReleaseVersion()`:

1. `DSH_CLIENT_VERSION` when the build exports it;
2. otherwise `<prefix>/harness/install-state.json`'s `version` (the exact
   release tag version, e.g. `0.2.3-enpoi.2.1`);
3. otherwise the installed kernel manifest (source checkout).

`apps/enpoi-tui/src/screens/Chat.tsx` uses it for the launchpad/footer corner
and `/version` instead of `installedTuiVersion()`. Verified through the env
path:

```
$ DSH_CLIENT_VERSION=0.2.3-enpoi.2.1 node --import tsx ... \
    -e "import('./src/dsh-adapter/contract.ts').then(m => console.log(m.installedHarnessReleaseVersion()))"
0.2.3-enpoi.2.1
```

### Semver ordering proof

Exact comparators in use:

```
$ source <install.sh ver_lt>
PASS install.sh ver_lt: 0.2.3-enpoi.2.1 is NOT less than 0.2.3-enpoi.1.137
PASS install.sh ver_lt: 0.2.3-enpoi.1.137 < 0.2.3-enpoi.2.1

$ node --import tsx -e "... compareVersions('0.2.3-enpoi.2.1','0.2.3-enpoi.1.137')"
enpoi-update-check compareVersions = 1 PASS (>0)
```

`dsh update` is the same engine as `install.sh` (`scripts/update.sh` ->
`install.sh --update`), so it uses the same `ver_lt` result. The TUI's
`UPSTREAM_VALIDATED_LINE` already accepts `enpoi.2.1`
(`/^0\.2\.3-enpoi\.\d+(?:\.\d+)*$/`).

---

## Tests run

| Command | Result |
| --- | --- |
| `vitest run .../welcome-store.client.spec.ts .../welcome-notice.client.spec.tsx` | 2 files, 16 passed |
| `vitest run .../conversation-node-definitions.client.spec.ts .../chat-view.client.spec.tsx .../service-orchestration.client.spec.ts .../model-select.client.spec.tsx` | 4 files, 429 passed |
| `vitest run .../conversation-node-definitions... .../model-select...` (after NO_ADAPTER additions) | 2 files, 175 passed |
| `vitest run .../service-orchestration.client.spec.ts` | 55 passed |
| `vitest run packages/client/ui-settings-general/tests/config.host.spec.ts` | passed |
| `vitest run profile/web/tests/fresh-home-boot.spec.ts --config profile/web/vitest.config.ts` | 6 passed, 1 unrelated `explorer` role expectation |
| pre-commit lefthook (staged lint/whitespace/pi-ai/vendor guard) | passed |

Full `tsc -b` for the client packages is blocked in this fresh worktree by
missing generated Remote declaration artifacts (the same limitation the
sessions lane reported): errors are `ClientRemote` missing `credentials`/`llm`/
`settings`/`session`/`workspaceFiles`, plus `never` route unions — none point at
the files changed here, and the focused vitest suites type-strip and run them.
The TUI's nested `tsconfig.typecheck.json` likewise cannot run without
`scripts/build-enpoi-tui.sh` linking its workspace closure; its contract check
ran to the final missing-link drift gate, with all version assertions passing.

## Lane boundaries

- Not touched: `scripts/install.sh`, `ui-update`, `packages/core/agent-loop/
  src/agent.ts`, `packages/client/ui-model-selection/src/client/ModelSelect.tsx`,
  goal packages, live `~/.dsh`, `dsh-web`, `~/Jarvis_V2`, `~/assistant_v2`.
- `ModelSelect.tsx` was briefly modified for the picker event and then fully
  restored; the bridge lives in the model-selection plugin index instead.
- No Mac patch or live service change was made.
