# 20 — Connections and selective sync

Everything about paired devices, the remote listener, and what each category copies between two
equal devices. Source of truth: `packages/api/peer/src/connections/` (pairing + sync engine),
`packages/host/connections/` (remote switch/status), `packages/api/connections-contract/` (wire
types), `profile/web/packages/enpoi-tool-groups/src/catalog.ts` (the `connections` group), and
`profile/web/packages/enpoi-connections-tools/` (creator tools).

## 1. Remote connection, pairing, and the two planes

- **Remote switch** (`connections.remote.enabled`, default **off**) opens a LAN listener beside the
  loopback listener and needs a managed restart. Tailscale serve is independent; when it is active
  the tailnet HTTPS URL ranks first. `dsh connections status` / the Connections page read one Host
  status record (`connections.status`); `dsh remote on|off` is the CLI switch.
- **Pairing is symmetric** — no primary. Device A creates a single-use `enpoi-pair:v1:` code
  (10 min); B posts a signed join; A must **accept** before anything is written. Accept/deny shows
  B's device name and fingerprint. Pair entries live in `$DSH_HOME/connections/pairs/<deviceId>.yaml`
  (0600) and are merged over `pairings.yaml`; `dsh update` never rewrites them.
- **Transport**: tailnet HTTPS, or AES-256-GCM sealed request/response bodies on plain LAN HTTP.
  The bearer never travels in clear. Loopback is unchanged.
- **Cross-device approvals** are enabled for confirmed pairs; the approval card names the origin
  device. Worker mode stays fail-closed.
- **`peer_*` / `device_*` tools** use the same pair entries. They are the documented way to
  dispatch a prompt or approval to another paired device; the `sessions` and `devices` tool
  groups are on demand (split from the old `peer` group; 05 §1). `peer_read`/`peer_peek`/
  `peer_rename`/`peer_archive`/`peer_dispatch`/`peer_result` and the `device_*` pairing/sharing/
  mode tools are listed in 05 §11.
- **Tailscale auto-discovery.** The Devices list merges paired devices and USB sticks and offers
  devices on the same Tailscale user automatically (`packages/api/peer/src/connections/tailnet.ts`,
  `service.ts:645-693`; `tailnetFound`/`tailnetApprove`). Being on the tailnet never grants access:
  the accepting device verifies the caller's tailnet identity before it accepts.
- **Per-device exec mode.** Each paired device carries an `execMode` (`allow`/`ask`/`off`), set with
  `device_mode_set`; ordinary commands/edits/renames follow it without an extra question, while
  destructive commands, approving/revoking a device, sharing more models, or widening access need
  the user's yes first. The shared destructive-command parser is
  `packages/api/peer/src/remote-exec/shell-policy.ts` (also used by Jarvis).

## 2. Selective sync model

Per pair, per category: `off | send | receive | both` (default **off**). Per item: a **pin**
("this device only") blocks both directions. State lives at
`$DSH_HOME/connections/sync-state.json` (0600, atomic writes under a cross-process lock) with a
content hash and version vector per item, tombstones, conflicts, pending deletions, and a bounded
log. Settings revisions are process-local and are never stored there.

- Additions and edits apply when one vector dominates.
- Concurrent edits of different content open a **conflict** and overwrite nothing; resolve with
  Keep mine / Take theirs / Keep both (both is meaningful for providers and model groups).
- **Deletions ask**: the receiver records a pending deletion; Apply removes it, Keep pins it.
- An applied value records the incoming hash/vector, so a sync never echoes back.
- Apply is always through `settings.mutate(ns, ops, expectedRevision)` (fenced, retried on
  `SETTINGS_CONFLICT`) or the credentials record API — never a raw settings/credential file write.
- Triggers: relevant `settings/document-updated` events, credential record updates, pair accept, a
  5-minute pull, and `Sync now`. Skills/plugin manifests have no settings event, so the periodic
  pass also pushes.
- **Bidirectional policy mirroring (`/api/connections/pair/sync-policy`)**: setting a category on
  one device automatically mirrors the opposite direction to the peer (`send ↔ receive`,
  `both ↔ both`, `off ↔ off`). The route uses the sealed peer channel, requires a confirmed
  full-access (`exposure === 'debug'`, `sessionAccess === 'all'`, not stick/worker) pairing (403
  `peer/forbidden` otherwise), and logs a `warn` row naming the caller on both sides for
  `provider-keys`, `withKeys`, or `withGrants` changes.
  - `provider-keys` is a single control: any active mode turns `withKeys` on for both sides (Web
    shows one inline confirmation first); `off` clears both immediately.
  - `permissions` syncs non-grant rules (`defaults`, `tools`, `bashPatterns`, `agents`) even when
    `withGrants` is off — `effectiveFlow` reports the real flow and the Web UI labels it
    `(rules only)`. Turning `withGrants` on uses an inline switch under the `permissions` row with
    one confirmation; `off` clears it on both sides.
  - Bulk `All categories` sets/mirrors all non-sensitive categories and never turns on
    `provider-keys` or `withGrants`; picking `off` clears them safely on both sides.
  - Offline peers queue bounded latest-per-category `pendingPolicy` entries (delivered on the next
    sync, surfaced as `peerPending`). Older peers (404) or non-full-access pairs (403) keep the
    local change, stop retrying remaining entries in a bulk batch, and surface
    `peerPolicyIssue: 'unsupported' | 'forbidden'`.
  - `withKeys` and `withGrants` default to `false` on new pairings.
  - `mirrorPolicy` records the peer's mirrored mode in `peerModes` immediately on success so the
    UI does not flash `peer off` before the next manifest exchange.

## 3. Categories — what syncs and what stays local

| Category | Storage | Syncs | Stays local |
|---|---|---|---|
| `providers` | `llm-pi-ai.providers` | every provider row, union by id; removals never auto-cut | — |
| `provider-keys` | credential records for LLM/search/fetch scopes | values only when the pair's **keys** toggle is on; nested-sealed with the pair key | off by default |
| `search` | `web.searchProvider` / `web.fetchProvider` | the selected search and fetch provider | their keys follow `provider-keys` |
| `groups` | `enpoi-orchestration.chains` | model groups/chains | — |
| `catalog` | `enpoi-orchestration.catalogRules`, `uiPreferences` | visibility/catalog rules and hidden/shown models | device UI layout not stored here |
| `default-model` | `agent-default-model` | provider, model, chain, reasoning effort | — |
| `skills` | `$DSH_HOME/skills` (all) and `<profile>/skills` (user-added or edited) | a file tree per skill, text UTF-8 + binary base64, per-file and total size caps | shipped profile skills whose files still match `<profile>/.shipped-files.tsv`; symlinks and `.system` |
| `plugins` | plugin-manager bundle inventory (`package.json` deps + profile bundle selection) | id, source, version, enabled | packages are installed by the receiver for its own OS; `file:`/`link:`/local paths are reported "can't sync (local path)" |
| `mcp` | `enpoi-orchestration.mcpServers` | URL transport, URL, non-secret headers, timeout, mode | local `command`/`args`/`cwd`/path-valued `env`: arrives as a disabled placeholder with "configure on this device" unless the command exists on the receiver; secret headers follow the **keys** toggle |
| `roles` | `enpoi-orchestration.roles`, `personas` | role/persona rows, including per-role model assignments | — |
| `councils` | `enpoi-orchestration.councils` | council records | runtime council state |
| `presets` | `agent-presets` | default, selected default, hide-system, and operator overrides | shipped preset compositions are code/profile, not this category |
| `tool-groups` | `enpoi-orchestration.toolGroups` | `groups.<id>` and `seats.<id>` overrides, including custom groups | the shipped group catalog is code |
| `permissions` | `enpoi-orchestration.permissions` | `defaults`, `tools`, `bashPatterns`, `agents` — rules only | `grants` (standing allow-always) never travel unless the pair's **grants** toggle is explicitly on (`withGrants`, `packages/api/peer/src/connections/sync/engine.ts:1618,1651,1716,3399`; a grants item is blocked with reason `grants-off` when the toggle is off) |
| `settings` | allowlisted namespaces + `enpoi-orchestration.parameters` | `ui-settings-general`, `ui-settings-models`, `ui-theme`, `skin-background`, `skin-wallpaper`, `dsh-better-sidebar`, `task-board`, and orchestration `parameters` | device-specific keys (`listener`, `remote`, `paths`, `terminal`, `tui`, `device`, `workspace`, `cwd`, `port`, `host`) are filtered out; listener/remote/paths/terminal/TUI namespaces are not in the allowlist |

Never synced: KeyPool runtime pools, sessions, logs/caches, install state, pairing secrets,
whiteboard, custom command tools, and any pinned item.

**Plugins install asynchronously.** The receiver calls the plugin-manager service after the sync
transaction commits. A failure is written to the sync log and never blocks the sync call; a local
path is refused with a log line. A receiver that already has the bundle only has its enable state
changed.

**Skills write atomically.** The receiver writes into `$DSH_HOME/skills` through a temporary
sibling and a rename; a size cap (1 MiB/file, 4 MiB/tree, 200 files) rejects an oversized tree.

## 4. Surfaces and CLI

- **Web**: Settings → Connections → Sync. The matrix lists every category with single-control
  `provider-keys` (inline confirm before enabling) and inline `Include standing permissions` under
  `permissions` (no duplicate `withKeys`/`withGrants` switches in Advanced); pins are grouped per
  category; conflicts and pending deletions are listed with resolve/apply/keep; the last 50 log rows
  are shown.
- **TUI**: Host Settings → Connections appends the same matrix. Enter cycles a category
  `off → send → receive → both`; the keys/grants rows toggle; conflicts Enter=keep mine,
  `d`=take theirs; pending Enter=apply, `d`=keep.
- **CLI**:
  ```text
  dsh connections status|invite|join <code>|pending|accept <id>|deny <id>|list
  dsh connections remove <deviceId>|rename <deviceId> <name>|rekey <deviceId>
  dsh connections sync status|now [deviceId]|conflicts|pending|log
  dsh connections sync set <deviceId> <category> <off|send|receive|both>
  dsh connections sync keys <on|off> <deviceId>
  dsh connections sync grants <on|off> <deviceId>
  dsh connections sync pin <category> <itemId>
  dsh connections sync resolve <id> mine|theirs|both
  dsh connections sync apply <id>|keep <id>
  ```
  Read-only commands read `sync-state.json` directly; mutations queue
  `connections/commands.json` for the running Host (same as accept/deny). `pin` has no unpin
  command today; unpin is in Web/TUI.

## 5. Creator tools

Tool group `connections` (`enpoi-tool-groups`), pre-attached to the **creator** seat only. Other
seats see it only after the operator assigns it: clear `seats` and add the group to that seat's
`preAttach` in `enpoi-orchestration.toolGroups`:

```yaml
toolGroups:
  groups:
    connections:
      seats: []
  seats:
    orchestrator:
      preAttach: [connections]
```

| Tool | Reads/writes |
|---|---|
| `connections_status` | device identity, endpoints, pairs, remote status |
| `connections_pending` | join requests and fingerprints |
| `connections_sync_status` | matrix, pins, conflicts, pending, log |
| `connections_invite` | create a single-use code |
| `connections_join` | join with a code |
| `connections_accept` / `connections_deny` | settle a pending join (**approval card names device + fingerprint**) |
| `connections_remove` / `connections_rename` | local pair lifecycle |
| `connections_sync_set` | category direction, optional keys/grants toggle |
| `connections_sync_now` | pull then push |
| `connections_sync_resolve` | conflict resolution |
| `connections_remote_set` | LAN remote switch (needs managed restart) |

Permission defaults: `connections_status`, `connections_pending`,
`connections_sync_status` = **allow**; every other tool = **ask**. The shipped defaults are in
`profile/web/packages/enpoi-capabilities/src/policy.ts`; override them in
`enpoi-orchestration.permissions.tools`. Accept/deny additionally call `ctx.approval.request`
inside the tool, so even an "allow" override still surfaces the device and fingerprint before the
pair is committed. A pairing code alone never grants access.

## 6. Safety and failure modes

- **Do not** edit the live `$DSH_HOME` pairs/state by hand; use the CLI/Remote APIs.
- **Do not** bind a wildcard listener. The remote switch adds concrete LAN addresses only.
- A sync state file that is malformed starts empty with one warning; it does not take the Host down.
- A dead first endpoint produces one `peer/target-unreachable`; the pair keeps its ordered endpoint
  list for the next attempt.
- A bundle install failure is a log row, not a sync failure; retry after fixing the registry or the
  package. A local-path bundle cannot sync by design.
- A command-based MCP server only runs where its command exists; the placeholder is disabled so a
  missing binary cannot break boot.
- Standing permission grants are powerful; leave the grants toggle off unless the operator asks.

### Sharing a Session and 3+ device sync

- The Session row menu has **one** share toggle (not two entries). It reads the
  current state from `api/peerShare/list` and writes `api/peerShare/set`; a
  `sessionAccess: shared` pairing discovers exactly the shared Sessions plus the
  bound one.
- With three or more equal devices, a change relayed `A→B→C` keeps its origin
  version vector across pair states, so `C` treats it as already known and does
  not echo it back as a new edit; zero-conflict convergence is covered by the
  three-host loopback test.
- **Sessions viewer (shipped).** Each device row in the Connections Devices list has a
  **Sessions** button that calls `connections.pairs/peerSessions` (`packages/api/peer/src/connections/service.ts:820-834`;
  `packages/client/remote-connection/src/client/ConnectionsDevices.tsx:601-685`) and shows the
  read-only list of sessions visible to that device (empty state "No sessions visible to this
  device."). It is a read-only viewer, not an attach/follow control.

### Private USB stick

A portable harness on a USB stick (`apps/usb/`, `scripts/usb/`, `packages/bundle/usb-app/`):

- **One-time enrolment.** The owner writes `enrol.json` to the stick folder; the stick proves its
  public card with an HMAC keyed from the secret (`packages/api/stick-access/src/enrol.ts`). Mode
  0600, 7-day expiry (`ENROL_TTL_MS = 7 * 24 * 60 * 60 * 1000`), HMAC bound to protocol version,
  relay host, owner device id, and card text; the file is deleted after enrolment and a second
  stick with the same `enrol.json` is refused. The relay negotiates protocol v2 (`packages/api/relay/src/protocol.ts:15-18`,
  `link.ts:933-940`).
- **DeepSeek sharing lease.** `packages/llm/llm-shared/src/lease.ts`: idle timeout 30 min
  (`LEASE_IDLE_TIMEOUT_MS`), hard idle limit 2 h (`LEASE_HARD_IDLE_LIMIT_MS`), 60 s tick with a
  rotating resume key; the owner device serves shared models while a lease is active.
- **Web search relay.** The stick asks the owner device to run web searches for the active lease
  (`op: 'search'`, `packages/llm/llm-shared/src/stick.ts:1024-1034`); a lease without search
  capability refuses with "web search is not available without an active sharing lease".
- **Local attach channel.** The stick writes `attach.json` (no secret: pid, data dir, workspace,
  endpoint) into the run's temp folder; the terminal client proves the stick password by deriving
  the vault data key from `key.json` and answering a random challenge with an HMAC
  (`apps/usb/src/attach-protocol.ts`). `attach.json` is restored after a failed finish.
- **Slim profile.** The stick runs the `usb` profile with the single `@deepseek-ai/dsh-usb-app`
  bundle (an explicit allow-list over an empty root; not mounted: Jarvis, council, office,
  accounts, telemetry, feedback, updater, plugin manager, goals, teams, code mode). The smoke test
  asserts the removed pages (`ui-settings-models`, `ui-agent-preset`, `ui-plugin-manager`,
  `mcp-manager`, `ui-settings-shell`, `ui-settings-agent-loop`, `ui-settings-subagent`,
  `ui-settings-web-search`, `ui-entry-customization`, `ui-sidebar-browser`) are absent and the
  kept pages (`ui-chat`, `ui-sidebar-files`, `ui-brand-enpoi`, `remote-connection`, `ui-subagent`,
  `ui-model-selection`) are present (`scripts/usb/smoke.mjs:578-600`).
