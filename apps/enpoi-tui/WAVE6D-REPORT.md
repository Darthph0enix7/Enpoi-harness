# WAVE 6D — many terminals on one Enpoi Host session

Date: 2026-12-01
Branch: `enpoi/6d` (worktree `wt-6d`, from `enpoi/wave5`)
Code commit: `99d3bb5e` (`fix(enpoi): allow many clients to attach one Host session`)

## 1. Bug and root cause

Opening a session another TUI terminal had open produced
`Held by another TUI terminal (pid N) — cannot enter`.

The refusal is inherited upstream dsh-TUI machinery, not the Enpoi backend:
`src/sessionMounts.ts` (a cross-process `~/.dsh-tui/session-mounts.json` ledger),
`src/dsh-adapter/session-mount-heartbeat.ts` (publishes this process's mounted
set), and the mount reservations in the launch path, `/resume`, `/new`, fork,
rewind, background and tree actions. That model is correct for the in-process
DSH kernel, where each TUI process owns the session's writer lease and two
writers would interleave one append-only log.

For the Enpoi backend the Host owns the session. Web tabs and any number of TUI
terminals attach to the same live session and see the same transcript, turns
and approvals (Host prompt queue + `gateway pendingRemoteEvents`). There is no
per-terminal writer lease to defend, so the ledger must not block attachment.

## 2. Fix

### Shared-ownership mount policy

- `BackendManifest.sharedSessions?: boolean` (`src/agent/backend-manifest.ts`)
  declares that the session is owned outside the TUI and any number of clients
  may attach. `src/backends/enpoi/manifest.ts` sets `sharedSessions: true`.
- `src/sessionMounts.ts` gains a process-wide mode (`setSharedSessionMounts` /
  `sharedSessionMounts`). The TUI serves one backend per process, so one flag is
  sufficient. In shared mode:
  - `reserveMount` / `claimMount` succeed without reading or writing the ledger;
  - `publishMounts`, `releaseMount`, `clearOwnMounts` are no-ops (so there is
    **no heartbeat record and no `session-mounts.lock` file**);
  - `reserveNewSession` inherits the no-op reservation.
- `src/dsh-adapter/backends.ts` selects the mode from the manifest in
  `prepareBackendStartup`, before `start()` claims anything, so launch-time
  `--resume` uses it too. `src/dsh-adapter/plugin.ts` resets it to exclusive if
  a remembered backend fails and the boot falls back to the DSH kernel.
- `src/dsh-adapter/session-mount-heartbeat.ts` returns a no-op disposer in
  shared mode (registered on the same teardown funnel).

### No occupied refusal in the UI / actions

The cold-reading pre-filters still consult the ledger for exclusive backends,
but are skipped in shared mode so a peer client is never shown as an occupant:

- `src/screens/sessionSupervisor/useSessionSupervisor.ts` — `holderOf` returns
  undefined, so the session browser shows no red ⊘ / “held by pid” row and
  Enter, delete, archive, fork and the other row actions are not blocked.
- `src/dsh-adapter/channel/session-resume.ts` — `/resume` / attach-to-agent
  skip the occupancy toast.
- `src/dsh-adapter/channel/core/sessions.ts` — deleting a stored session skips
  the peer-holder refusal.
- The core `/new`/`/resume` transaction (`session-switch.ts`) already goes
  through `reserveMount`, which is now a no-op, and its announce/release calls
  are no-ops too.

Presence was deliberately not kept: a presence record is itself the heartbeat
lock file the requirement forbids, and a stale record could make a DSH terminal
see a phantom holder. The Host/Web remains the place to see who is attached.

### Other single-mount assumptions (races)

`~/.dsh-tui` “current session” markers and standing preferences were plain
`writeFileSync`. Concurrent terminals can now all write them, and two writers
could interleave/truncate the JSON. All of them now use the shared atomic
replace (`src/backends/shared/atomic-file.ts`: same-directory temp + rename,
0600):

- `src/sessionHistory.ts` — `resume.txt`, `last-used.json`,
  `agent-view-sessions.json` (current-session / MRU markers).
- `src/modelPrefs.ts`, `src/permissionPrefs.ts`, `src/effortPrefs.ts`,
  `src/presetPrefs.ts`, `src/modelRecents.ts` — model / permission / effort /
  preset / recent-model writes.
- `src/backends/enpoi/backend.ts` — the backend’s own
  `backends/enpoi/sessions.json` last-session marker.

These are last-writer-wins user defaults (as before); atomic commit removes the
truncation/corruption failure mode. Live session model/permission changes for
the Enpoi backend go to the Host, not these files, so clients stay in sync.

## 3. Verification

### Automated gates (worktree `wt-6d`, Node 22.22.2)

Green:

- `tsc -p tsconfig.typecheck.json`
- `verify:session-mounts` (including a new shared-ownership group: publishing is
  a no-op and writes nothing, a live peer no longer refuses claim/reservation,
  release/clear are no-ops, and leaving shared mode restores the exclusive
  refusal)
- `verify:adapter-boundary`, `verify:agent-domain`, `verify:adapter-skeleton`,
  `verify:adapter-ports`, `verify:session-extraction`,
  `verify:adapter-channel`, `verify:channel-composition`
- `verify:session-supervisor` has the same 4 pre-existing failures as
  `enpoi/wave5` (`registered directory starts without a history label`,
  `successful removal…`, `120 cols: the notice is never silently clipped`,
  `the DSH hints name the Tab key`), re-run on both trees.
- `verify:build` reports 13/101 failing; every sampled failing gate (`btw`,
  `approval-visibility`, `plugin-grants`, `theme-hotswap`, `initial-prompt`,
  `image-preview`, `migrate-sessions`, `composer-image-tokens`, `plugin-feed`,
  `plugin-lifecycle`, plus `cli`/`oauth`) also fails on `enpoi/wave5`; none touch
  this change. `channel-ui` passes when run on its own (the pooled run can be
  flaky).

### PTY test (tmux, 120x40, private Host, mock provider)

Setup: `ENPOI_TRYIT_RT=/home/adam/tui-6d-rt`, `ENPOI_TUI_WT=…/wt-6d`,
`ENPOI_TRYIT_PORT=3196`; owner `try-it/merged-up.sh`; two extra windows
`try-it/attach.sh mock`. Owner created a session, both other terminals opened
the **same** session through `/resume` (no refusal, no occupied badge).

Observed with all three TUI windows on one session:

- **Open same session simultaneously** — all three show the same transcript;
  no “Held by another TUI terminal”.
- **Prompts from any client appear in all** — a prompt sent from window 2
  appeared in windows 1 and 3, followed by the same assistant turn.
- **Streaming deltas in all** — a throttled mock stream (`SLOWSTREAM_6D`) was
  visibly painted as the same partial assistant text in all three windows.
- **Stop from any** — pressing Esc in window 2 while window 1’s turn streamed
  aborted the turn for every client: all three showed the same
  `Interrupted · What should Enpoi do instead?` and the streamed reply never
  completed (`SLOWSTREAM-END` absent everywhere).
- **Draft stays local** — text typed in window 1 appeared only there; windows 2
  and 3 stayed empty.
- **Reattach paints once** — quitting window 3 and reattaching a new client,
  then `/resume`, showed each marker (`BOOT-…`, `SYNC-…`) exactly once, not
  duplicated by replay.
- **Approval** — the Host approval waterfall is unchanged and shared: each
  client subscribes to the same `approval/request` and the first answer removes
  the pending item Host-side (the same path the Web uses). The try-it fixture
  auto-approves its escalation tool under the default Workspace Write policy,
  so no approval panel could be forced without changing the fixture; the
  background-job turn did exercise the tool/approval path and reached all
  clients.
- **No TUI mount ledger files** — after the run `find` found no
  `session-mounts.json` / `session-mounts.lock` under the test HOME. The only
  `session.lock` files are the Host’s own durable session locks under
  `dsh-home/sessions/` (one Host process holding its own logs, not one per
  terminal).
- **Web** — the same private Host printed its Web URL and served it; Web is
  simply another client of that Host. No headless browser is installed in this
  environment, so the interaction pass was done across the three TUIs rather
  than driving a browser page.

The temporary throttled mock branch used for the streaming/stop probe was
reverted; the committed tree has no fixture changes.

## 4. Cleanup

All tmux sessions, the private Host, mock provider and MCP servers were
stopped; no TUI, Host or mock process is left running. The test runtime
(`/home/adam/tui-6d-rt`) was removed. No live service or live `~/.dsh` was
touched.
