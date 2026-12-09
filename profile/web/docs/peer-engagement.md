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

## 3. Settings control

`peer_settings_get` / `peer_settings_set` are policy-gated per pair:

- **default**: allowed only when the pair is user-owned (`localPairId`) at
  `debug` exposure (the connections store's posture);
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
