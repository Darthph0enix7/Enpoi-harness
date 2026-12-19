# Peer engagement windows, settlements, settings control, and worker parity

This document describes the caller-side lifecycle contract implemented by
`profile/web/packages/enpoi-peer-bridge` (with host support in
`packages/api/peer`). Peer control is meant to feel like the owner operating
the remote device: the same model/settings paths, the same live UI updates,
and a structured report whenever automated work stops.

## 1. Engagement window

One *engagement* is keyed by caller session + pairing alias + target session.

| Event | Effect |
|---|---|
| `peer_ask` (including `sessionId` attach-with-prompt) | opens a window |
| `peer_dispatch` | opens a window |
| followed turn settles | exactly one settlement delivered, window closes |
| caller cancels / detaches / follow ends | window closes without further notices |
| a later `peer_ask` | opens a fresh window (a still-open one is superseded) |

While the window is open, the caller session receives:

- one **settlement** for the followed turn (see §2);
- interim **steer** / **interrupt** notices when a human on the target types
  into or stops the followed turn, naming the turn.

After it closes, the follow generation is torn down and no notice is queued:
the human continuing to use the target session produces **zero** caller
notifications and no outbox rows. `peer_ask` returns its settlement
synchronously as the tool result; `peer_dispatch` delivers it once as a
notification (the durable `notified` flag makes that exactly-once, including
boot redelivery from the W35 outbox).

The journal is `peer-bridge/engagements.json` beside `dispatches.json`; both
are bounded. The dispatch outbox records the settlement kind so `peer_result`
still works after a reload.

## 2. Failure classes and settlements

Every class below produces exactly one settlement notice to the caller while
the engagement is active. The classifier is pure
(`src/engagement.ts:classifyPeerSettlement`).

| Class | Signal | Settlement |
|---|---|---|
| Completed | `turn/end{completed}` | `completed` |
| Human/target stop | `turn/end{aborted}` | `cancelled` |
| Target restart or interruption | synthesized `turn/end{interrupted}` on boot | `interrupted` |
| Token ceiling | `turn/end{aborted}` with the durable `peer/budget` cancel marker | `budget` |
| Model output limit | `turn/end{max-tokens}` | `max-tokens` |
| Policy block | `turn/end{blocked}` | `blocked` |
| Provider / compaction failure | `turn/end{error}` or a structured `remoteError` | `failed` (code/message preserved) |
| Follow transport drop | reconnect + `peer.page` repair | still follows |
| Target unreachable past the bounded window | reachability probe fails after `probeIntervalMs` | `target-unreachable` (remote turn NOT cancelled) |
| Remote switched off mid-dispatch | `peer/remote-off` | `remote-off` |
| Dispatch / ask expiry | no terminal before `waitMs` (or a pending ask past the deadline) | `timeout` / `ask-timeout` |
| Binding disappeared | follow `end{target-detached}` | `detached` |
| Waiting for an approval/question | `status: waiting_approval` | keeps the window open (no settlement) |

A target Host restart is safe: the session format synthesizes an
`interrupted` closer on boot, the follow reconnects, and the caller sees an
`interrupted` settlement rather than silence.

## 2b. Control scope vs debug access

The pairing exposes two independent knobs, so a paired device is useful
without being transparent:

- **`exposure`** is the *control* scope. `debug` is the historical full-control
  value (kept on the wire for older peers); `answer-only` narrows it. Full
  control lets the pair's agent use settings, models, sessions, follow, asks,
  exec, and sync. Connections mints new user pairs with full control.
- **`debug`** is a separate per-pair transparency flag, **default `false`**.
  Only the debug read surfaces require it: `peer.debugDigest`,
  `peer.debugSnapshot` (including raw request bodies), `peer.debugDiagnostics`,
  `peer.debugFollowChild`, assistant-stream extras in `peer.follow`, and the
  debug-only durable event types.

A full-control pair with debug off still works for everything except those
surfaces; it is filtered exactly like `answer-only` for durable-event
transparency. Existing pairs were force-migrated before the split, so a
one-time migration stamps `debug: false` (and `debugMigrated: 1`); a later
owner choice of `debug: true` is preserved. Enable it per device in
**Connections → <device> → Advanced → Debug access**, with
`dsh connections debug <device> on|off`, or in the TUI's Connections editor.
`peer_debug` refuses with `debug access is off on <device>; enable it under
Connections → <device> → Advanced` (reason `debug-disabled`).

## 3. Settings control

`peer_settings_get` / `peer_settings_set` are policy-gated per pair:

- **default**: allowed only when the pair is user-owned (`localPairId`) at
  full-control `exposure: debug` (the connections store's posture);
- `settings: allowed` opts any other pair in;
- `settings: refused` always refuses (reason `settings-refused`).

Writes use the **same `settings.mutate` path the Settings UI uses**, so the
target's picker, chat badge, and session header update live via
`settings/document-updated`, and the connections sync engine treats the write
as a normal user edit. Supported change kinds:

- `default-model` → `agent-default-model.{provider,model,chain,reasoningEffort}`
- `persona-route` → `enpoi-orchestration.personas.<seat>` (or `clear`)
- `provider-enabled` → a whole-section provider's `disabled` flag; a profile
  route can be disabled, while re-enabling requires a stored profile
  (`provider-profile-required`)
- `model-visibility` → `enpoi-orchestration.uiPreferences.{hiddenModels,shownModels}.<provider>`

`peer_providers` is a compact read of provider enablement + usability.

## 4. Model switching and create-time routing

`peer_switch_model`, `peer.selectModel`, and create-time routing all call the
**same `sessionController.selectModel`** the user's own picker calls (with
`persistDefault: false`), so the target emits the durable `model/selection`
event its picker/badge/header derive from, exactly once per applied change, and
the in-memory participant action attributes it (`changed by <device> agent`).

## 5. Worker parity

The headless worker's per-job fields are accepted on a normal host by
`peer_ask` / `peer_dispatch` create paths and validated identically:

| Worker field | Peer mapping |
|---|---|
| `preset` | `peer.create.agentPreset` |
| `provider` / `model` / `chain` | `peer.create` routing |
| `cwd` | `peer.create.cwd` |
| `limits.maxTotalTokens` | `peer.create.maxTotalTokens` (enforced ceiling) |
| `limits.maxSteps` / `maxToolCalls` / `maxWallMs` | worker job only; refused on an ordinary host with a clear message |

A host refuses a ceiling it cannot meter, and the bridge requires the
`token-ceiling` capability when it sends one.

## W40 — frame-wide asks and the share toggle

Two caller/owner surfaces were added on top of the engagement lifecycle:

- **Global pending-ask card.** An ask that arrives with no Session pane to
  render it (a `peer.exec`/fs-write ask from another device, or a forwarded peer
  ask) used to show only a pending-count badge. The client now renders one
  compact card in the app shell (`ui-approval` → `GlobalAskCard`, slot
  `shell.overlay`). It names the device and the command/path (the request
  `reason`) and offers **Allow once** / **Deny**. Answering returns the normal
  `approval/request` waterfall outcome, so the first window to answer settles
  the shared ask for every other window (the gateway sends the cancel frame and
  the other cards withdraw).
- **One share toggle.** The Session row menu no longer shows the two entries
  "Share with devices" / "Stop sharing"; it shows a single toggle whose label
  reflects the current state read from the Host HTTP seam (`api/peerShare/list`)
  and writes through `api/peerShare/set`. Both use the existing locale keys.

Remaining: browsing a paired device's shared/visible Sessions and attaching a
read-only follow view is not yet in the Connections UI (see doc 70 §12).

## Co-worker model and ask arbitration (W41)

A controlling agent on another paired device is a **live co-worker inside this
harness**, not an external RPC client. Everything it creates or touches is a
real Session in the user's list and behaves like a user session:

- `peer_create` (and the create path inside `peer_ask`/`peer_dispatch`) calls
  the same `sessionController.create` the Web/TUI new-session action calls, so
  the Workspace is derived from the cwd with the user's own rules, the title is
  generated from the first prompt, and `sessionStatus` / `workspace` follow
  events fire on the target immediately. A peer-created Session therefore
  appears in the normal sidebar/TUI list, not under "Other sessions", and the
  session row carries a participant badge ("by <device> agent") from the
  durable `user/message` participant tag.
- `peer_find` searches the visible Sessions by title/cwd/workspace/preset and
  `running`, so the agent can attach to the Session the user means; the access
  rule is the pair control scope (full-control pairs see all, answer-only pairs
  only shared Sessions).
- A followed turn streams to every open target Web/TUI exactly as a local run:
  messages, tool calls, and the model badge are the normal Session frames.
  Each participant message carries the attribution text
  `from <device> agent`.

### Asks are co-decided; the user wins

Every approval or question raised in a peer-driven Session reaches both sides
at once:

1. the target's normal popup/card (the Session window and the W40 global ask
   card, including a window that has another Session open), and
2. the controlling agent as a forwarded ask it can settle with `peer_answer`.

**First answer wins.** The losing side is never silently dropped:

- The user answers first → the controlling agent's pending `peer_answer`
  returns `peer/conflict` carrying `answered by user on <device>: <choice>`.
- The agent answers first → the user's card closes and is replaced by a toast
  `<device> agent chose <choice>`.
- **User priority.** For a short, configurable window (default 2 s) after the
  agent answered and before the tool ran, a user answer overrides the agent's
  choice. After that the user can still interrupt or steer, and the agent is
  notified under the W37 engagement rules.

A concurrent user prompt and agent prompt are processed user-first: the user's
message is admitted, the agent's is queued, and the agent is told the user is
active.

## Local self target, transcript tail, archive, and completion events (doc 120 C1)

The caller bridge also addresses **this host's own harness** through the same
`peer_*` tools without a pairing entry or network hop:

- `alias: "self"` (or `"local"`) resolves to a synthetic local pairing in
  `packages/api/peer` (`withLocalPeer` AsyncLocalStorage marker; unreachable
  over HTTP). Approvals, questions, guards, and policy run exactly as for a
  remote caller; `self` bindings stay in memory and are never persisted.
- `peer_read` returns a bounded transcript tail (`limit` 1–100, default 20;
  `maxChars` 64–65536, default 4000) plus normalized `status`
  (`idle`/`running`/`waiting_for_user`/`failed`), `lastAssistantText`, and
  `pendingQuestion` (host `peer.transcript`, capability `transcript-tail`).
- `peer_archive` archives the resolved Session in the target's Workspace
  registry (`stopActivity` for an active Session; host `peer.archive`,
  capability `session-archive`).
- `peer_status` returns `status`/`lastAssistantText`/`pendingQuestion` and,
  with no alias, the device list (`id`, `name`, `online`, `workspaces`,
  `lastSeen`). An unreachable device yields `error.code: "device_offline"` with
  `reason: "peer/target-unreachable"` and `lastSeen`.
- `peer_create` accepts an optional `title` for a freshly created Session.
- After every followed turn settles or parks the bridge emits the cordis
  event `peer/session-changed`; `enpoi-jarvis` forwards it to the hub stream as
  `session.changed` only when `protocolExtensions.sessionChanged` is enabled
  (default off for strict hub decoders).
- The `peer` group is marked `directCall: true` in the tool-group catalog so
  `tools.list`/`tool.call` can list and invoke its tools while the group stays
  attached only on demand for model sessions.
