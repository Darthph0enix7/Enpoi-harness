# MERGE-REPORT — Enpoi fork: Lane A + Lane B

Date: 2026-11-30 · Branch: `enpoi/main` · Worktree:
`/data/enpoi-merge-20261127/work/tui-fork-spike/wt-main`

## Result

`enpoi/base` (Lane A: Enpoi-only kernel, min-size gate, /mouse, probe guards,
branding, 9 commits) + `enpoi/adapter` (Lane B: the full Host attach backend)
are merged and green. The merged build runs as `enpoi-tui@0.1.0-enpoi.1` via
`bin/dsh-tui.js` (Node 22) against a private Host, in tmux and on a plain PTY
over an SSH-like environment.

Commits on `enpoi/main`:

| Commit | What |
|---|---|
| `fe0cc6f8` | Lane A tip (`enpoi/base`) |
| `c0bd6313` | Lane B adapter cherry-picked on top |
| `2e1364e8` | Merge fixes (this report) |

## Merge mechanics

- Worktree `wt-main` created from `enpoi/base`; `8cefa0ce` (the adapter commit
  on `enpoi/adapter`) cherry-picked.
- Conflicts: the five `src/backends/enpoi/*` add/add files and
  `backends.generated.ts`.
  - The adapter files won (Lane A only touched the seed's `backend.ts` import);
    `backend.ts` now imports `SessionSummary`/`PreviewEntry` from
    `../../agent/backend.js`, preserving Lane A's `724fa6a3` re-export change.
  - `backends.generated.ts` regenerated: **one** entry (`enpoi`), matching the
    removed kernels.
  - `src/commands.ts` auto-merged: Lane A's kernel-command removals plus the
    adapter's `/preset` requirement (`presets`).
- `tsc -p tsconfig.typecheck.json` → 0; `npm run compile:src` → 0.

## Fixes

### 1. BLOCKER — `$events` asked for every session

`src/backends/enpoi/session.ts` now accepts a forwarded waterfall only when:

- `frame.agentId === boundSessionId`, or
- the request's `origin.rootSessionId === boundSessionId` (a child approval
  forwarded to this root), or
- `origin.childSessionId` / `agentId` is a known descendant (tracked from
  `session/digest`).

Everything else is dropped. Verified with two live sessions on one Host: an
approval parked in A (`session-3b0a…`) never appeared in B (`session-ffec…`);
B stayed on its own composer while A showed the card and answered
`approval/decided {outcome:"allowed-once"}`.

### 2. Stop semantics — matched the Web, with evidence

The Web's Stop button calls `stop(sessionId)` whose default intent is
`'detach'` (`packages/client/ui-conversation/src/client/apply.ts:301`); the
separate “Stop all agents” menu calls `stop(sessionId, 'stop-all')`
(`apply.ts:629`). The Host label for Web Stop **is** `detach`. The adapter
matches it exactly:

- `cancel('user')` (Stop) → `session/cancel { intent: 'detach' }`.
- `cancel('interrupt')` (Stop-all / Esc with queued input) →
  `session/cancel { intent: 'stop-all' }`, then removes the Host inbox copies
  with `session/updateQueue` (the Host keeps the inbox across cancel).
- `cancel('switch'|'dispose')` → **no RPC**; closing/switching only detaches.

Durable evidence (merged build): parent
`turn/end {kind:"aborted",reason:{kind:"user",intent:"detach"}}` for Stop and
`…{kind:"user",intent:"stop-all"}` for Stop-all; the child
`turn/end {kind:"aborted",reason:{kind:"parent"}}`.

### 3. Pre-attach approvals/questions — gateway replay path

The Host gateway replays `pendingRemoteEvents` to a newly connecting owner
client (`packages/api/gateway/src/index.ts`, `events()`), before the ready
frame is consumed. The adapter already opens `$events`; with the strict filter
above, it now surfaces those replayed asks and answers them through
`$events/result` (approvals) and `$events/result` + `userQuestions/answer`
(questions).

Verified by prompting a session from a headless client that did **not** open
`$events` (approval/question parked), then attaching the TUI with `--resume`:

- approval card appeared; answering wrote `approval/decided {allowed-once}`;
- 3-question card appeared; the tool result carried
  `{scope: Backend only, extras: [Jobs, Subagents], notes: "replayed answer"}`.

No Host change was needed, so this is not a HOST-API-GAPS entry anymore.

### 4. Chain-row highlight + killed-job terminal

- Chain groups are listed under their member's **real** provider/model (the
  group label is the row), so the picker's current-row match keeps the selected
  **Free** row highlighted. `resolveRef` adds the group's `chain` id for a
  member route; effort selections keep the chain. Evidence:
  `/model` showed `❯ Free / Lane Mock 1`, and selecting it wrote
  `model/selection {provider:"mocksrv",model:"mock-1",chain:"free"}`;
  `/effort` then wrote `…,"chain":"free","reasoningEffort":"medium"`.
- `task.end` from the journal is stored in wire vocabulary (`stopped` →
  `killed`), so `job/list` no longer emits a second terminal event for the same
  killed job.

### 5. Kernel chip/picker hidden; obsolete launchpad cases retargeted

- The launchpad action row no longer includes the Kernel chip; Chat no longer
  passes kernel rows/callback, so the right-bottom kernel plate is gone. `/kernel`
  was already removed with the kernels; the picker is unreachable.
- Deleted the obsolete `scripts/verify-kernel-catalog.ts`,
  `verify-kernel-commands.tsx`, `verify-kernel-picker.tsx` and their
  `run-ci-group.mjs` / timings entries.
- Retargeted `verify-launchpad.tsx` (350 checks, all pass),
  `verify-launchpad-onboarding-chat.tsx` (250 checks, all pass) and
  `verify-splash-brand.tsx` (Enpoi wordlist/theme) to the single-kernel build.
- Removed the obsolete `verify:claude-contract`, `verify:codex-contract`,
  `verify:claude-live`, `verify:claude-headless` package scripts/files, and the
  now-dead i18n keys. `verify:i18n` passes (2246 entries).

### 6. Updater disabled

`src/update.ts` exports `SELF_UPDATE_DISABLED = true`; `checkForTuiUpdate()`
returns `undefined` without a fetch, `resolveTuiUpdateTarget()` returns
`latest`, and `resolveUpdatePlan()` returns a settled plan without any registry
or GitHub lookup. `/update` reports `update-disabled-fork` instead of starting
an installer. The corner plate shows the fork's own version
(`Enpoi TUI v0.1.0-enpoi.1`); no upstream npm/GitHub access.

## Verification matrix (merged build)

Host: built candidate `integrated-src/apps/cli/lib/bin.js --profile web` with
`enpoi-offline.patch.yml`, a fresh `0700` `DSH_HOME`, the shipped profile
(read-only `node_modules` link), loopback mock. TUI: `wt-main/bin/dsh-tui.js`
on Node 22.

| Check | Result |
|---|---|
| tmux 120×40 launch, footer/brand | `Enpoi TUI v0.1.0-enpoi.1`, no Kernel chip |
| Plain PTY, `SSH_TTY`/`SSH_CONNECTION` set | alive at 120×40, 80×24, 40×12; **DECRQM 0**, DA1/DA2/XTVERSION/OSC 0 → no `p` |
| Copy | `/mouse` present (`Toggle mouse capture (on/off) — off lets the terminal …`); SSH default off → terminal-native selection |
| Resize | survives 80×24 and 40×12 (min-size gate/compact launchpad) |
| `/resume` | sessions grouped under `lane-b`; open/new/rename/fork work |
| Models + Free + effort | picker shows provider + `Free / Lane Mock 1`; chain + effort durable |
| `/preset` | Orchestrator/Sysadmin/Creator; `agent-preset/selected` |
| Questions | 3 questions, multi-select + free text; exact tool result |
| Approvals | allow-once, allow-always, reject each wrote the matching `approval/decided` |
| Jobs | `job/registered`/`job/settled`, job row; allow-always run |
| Sub-agent | `/agents` shows `Fixer: lane-b stop fixture running`; digest tree |
| Stop | `turn/end {intent:"detach"}` |
| Stop-all | parent `{intent:"stop-all"}`; child `{reason:{kind:"parent"}}` |
| Reattach | user-message count unchanged (3 → 3); transcript painted once |
| Close-only-detaches | TUI killed after approval; Host turn 1 and job-notification turn 2 both `completed` with no client |
| Cross-session isolation | A's approval never shown in B; B journal untouched |
| Pre-attach approval/question replay | both answered after attach |
| Owner authority / one prompt | `user/message` seq 8 `authority:"owner"`; exactly one real prompt |

## Gates run

- `tsc -p tsconfig.typecheck.json` → 0
- `npm run compile:src` → 0
- `npm run verify:boundary` → OK
- `npm run verify:i18n` → OK (2246 entries)
- `npm run verify:adapter-kernel-runtime` → OK (24 checks)
- `npm run verify:agent-capabilities` → OK (67 checks)
- `npm run verify:agent-domain` → OK (18 checks; retargeted after the Claude/Codex translators were removed)
- `npm run verify:adapter-channel`, `verify:adapter-channel-conformance`, `verify:adapter-descriptor`, `verify:adapter-detection`, `verify:adapter-ports`, `verify:adapter-skeleton`, `verify:manifest-deps`, `verify:source-hygiene`, `verify:minimal-ui-naming`, `verify:permission-roster`, `verify:selection-resize`, `verify:terminal-size-source` → OK
- `scripts/verify-launchpad.tsx` → 350/350
- `scripts/verify-launchpad-onboarding-chat.tsx` → 250/250
- `scripts/verify-splash-brand.tsx` → OK

## Known leftovers (pre-existing, outside the launchpad/merge scope)

- `verify:cli`, `verify:cli-subcommands`, `verify:cli:runtime` exercise the old
  launcher's `--print` / `--stream-json` / backend-protocol surface. The Enpoi
  fork's launcher is the thin `bin/dsh-tui.js` (attach only), so those cases no
  longer describe this product; they were not retargeted. The launcher itself is
  covered by the merged-build runs and by `verify:adapter-kernel-runtime`.
- `verify:package`, `verify:installer-bundle`, `verify:bun-package` are upstream
  packaging gates and still assume the pre-fork package layout; they fail
  independently of the adapter merge.
- `verify:agent-domain` was retargeted (Claude/Codex translator checks removed)
  and passes. The standalone `scripts/verify-claude-*` / `verify-codex-*` files
  are not npm scripts and were deleted with the kernels where they referenced
  them; remaining fixture-only files are inert.
- The `verify:build` GATES list no longer references the deleted
  `verify:contract` / `verify:claude-contract` / `verify:codex-contract`; every
  listed gate name resolves to a package script.

## Cleanup

All merged-demo Hosts, mock providers and tmux servers were stopped; the
`try-it` demo is a single command and cleans up on exit. Runtime state is under
`lane-b/` and `~/tui-spike-home` only. No `integrated-src` writes; no live
`~/.dsh`; no external network.
