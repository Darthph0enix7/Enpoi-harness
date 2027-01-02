# 01 — Architecture: process, durability, plugins, profiles, disk

Read this file to answer "how does a dsh machine fit together"; read `02-install-and-update.md` for install, update, channels, overlay, restart, rollback. Every behavioural claim cites a source file; run the checks in the commands given, never guess. `$DSH_HOME` resolves as explicit path > `$DSH_HOME` > `~/.dsh` (`packages/util/home-paths/src/index.ts:84-91`), and every path below is relative to it.

## 1. Process model — the service hosts sessions, the browser is a client

- `dsh <profile>` boots exactly one long-lived Node process per profile: an empty root config patched by ordered layers into a Cordis plugin tree (`docs/architecture.md:17-27`).
- The web surface runs `@deepseek-ai/dsh-host-webserver`, a plain `node:http` server. The shipped web bundle defaults `host: 127.0.0.1` and `port: 3080` (the bare webserver package example shows 3000) (`packages/bundle/web-app/cordis.patch.yml:191`; `packages/host/webserver/README.md:12,33-39`); `0.0.0.0` is deliberate exposure and carries no TLS, authentication, or origin policy of its own.
- Sessions live in that process (`ctx.sessions`, `docs/architecture.md:63`). The browser follows durable events over the session-controller RPC and streams; its echoes, drafts, and live frames are client memory only, and a reload rebuilds the conversation from the durable log (`packages/api/session-controller/README.md`, "Use this package").
- Only a tree that provides the `webServer` service installs the restart-after-turn watcher; headless, sdk, sdk-minimal, and acp surfaces never act on a restart marker (`apps/cli/src/profile-boot.ts:320-327`).
- Signals: SIGTERM exits 0, SIGINT exits 130 (`apps/cli/src/profile-boot.ts:278-282`). Uncaught failures are fail-loud, never silently swallowed (`packages/boot/app-boot/src/index.ts:644`).
- Failure mode: killing the process kills live turns and any unmaterialized tail; committed log data survives (§2). Never restart the service from inside a turn — use `dsh restart` (file 02 §5).

## 2. Durability — append-only session logs, format v4, projections

- A session is an append-only `SessionEvent` log plus an in-memory store; the log is the source of model history (`docs/architecture.md:63,121`).
- The writer constant is `SESSION_FORMAT_VERSION = 5` (`packages/core/session/src/types.ts:91`); v4 is finalized with an accepted compatibility baseline, and v3 is the latest *released* format (`docs/session-format-status.md:31-33,44-49`). Only structural changes bump it; ordinary new event types are covered by the per-event `ignorable` guard.
- Storage (`@deepseek-ai/dsh-session-persistence-jsonl`): one directory per session under `<root>/--<normalized-cwd>--/<encoded-id>/`, files `session.vN.jsonl[.zstd]`; zstd frames by default, `compression: 'none'` for raw newline-delimited JSONL (`packages/session/session-persistence-jsonl/README.md:45-70`). Root comes from the base bundle: `dshHomePath('sessions')` (`packages/bundle/base/cordis.patch.yml:133`).
- Append semantics: a session materializes lazily on its first append, which writes and `fsync`s the header plus first batch; every later batch appends and `fsync`s before resolving; a caught write/fsync failure rolls the file back to its prior length (`README.md:76`).
- Immutability: committed generations are never renamed, replaced, or deleted; migration is adjacent-only (N→N+1), a read open never publishes a successor, a write open publishes one beside the unchanged source (`README.md:82-84`; `docs/session-format-status.md:35`).
- Crash recovery: an interrupted final turn stays; the resuming reader appends synthetic closers through its write handle. An incomplete final raw line is discarded; a torn zstd frame contributes its complete decoded records only. Corruption inside a complete committed frame rejects (`README.md:76`). An open `tool/call` is closed with a definite "not executed" result when its durable approval audit proves the gate never granted execution — `TOOL_APPROVAL_NOT_DECIDED` (ask never decided), `TOOL_APPROVAL_DENIED` (`rejected`), or `TOOL_APPROVAL_EXPIRED` (`cancelled`/`unavailable`) — instead of the older unknown-outcome result; a granting decision (`allowed-once`/`allowed-always`/`allowed-always-broad`) still yields `TOOL_OUTCOME_UNKNOWN`, because the call may have executed (`packages/core/session/src/repair.ts:28-46,128-166`).
- One live writer per session: in-process claim plus a kernel lock (`flock(2)` on `session.lock`; a named semaphore on Windows). A crashed holder's lock dies with its process (`README.md:164`).
- Projections: `dsh-session-projection` folds committed events into typed state; host readers call `stateOf()`, carriers batch cropped client views with `snapshot()` (`docs/architecture.md:127`). The persisted projection cache is a write-behind derivative under the storage root; every durable write is fail-soft and self-heals (`packages/session/session-projection-cache/src/index.ts:2-10,96-102`). Session search uses a separate SQLite index at `cache/session-query/index.sqlite` (`packages/bundle/web-app/cordis.patch.yml:27-30`).
- Query indexes and scale: a Session's command index folds the durable log once and answers iteration/revert listings from the fold instead of rescanning (`packages/api/session-controller/src/session-command-index.ts:21-71`); the per-call cost of `revertIterations` does not scale with log length (benchmark at 10⁶ events: 60.4 ms first call, 0.204 ms mean — `packages/api/session-controller/bench/revert-iterations.bench.ts`).
- Log safety: no rotation or GC ships. The retention-pin manifest computes the never-delete set — iteration markers and every seq they name, `revert/branch` spans and their records, live surface nodes and their `sourceEventSeqs`, `image/offload` decisions and their targets, compaction shadowed seqs and checkpoint citations, `revert/state` boundaries — and `assertRemovalSafe` / `retentionGuardOf` refuses any cleanup plan that touches a pinned seq (`packages/api/session-controller/src/retention-pins.ts:167,270,285-311`). `verifyLog` / `repairLog` walk a log's invariants and rebuild derivable state without rewriting durable events (`packages/api/session-controller/src/session-verify.ts:447,554`; remotes `src/index.ts:530-543`).
- Failure modes: a future-format log is refused, not rewritten (`docs/architecture.md:123`); a corrupt session never blocks the rest of the list. Projections are derivable — when a cache stateVersion is rejected, rebuild it (backfill); never hand-edit log files.

## 3. Plugin/fiber model (Cordis)

- Everything is a plugin, including the model adapter, tool registry, session log, and agent loop; plugins contribute services, typed events, and reversible effects to one shared context. There is no privileged core to patch (`docs/architecture.md:9-13`).
- A loader **entry** mounts one plugin; its **fiber** is the lifecycle instance. Inactive entries are not fatal by default: startup warns once per entry, naming its id, package, and error (or the missing services for a fiber still `PENDING`), and leaves healthy siblings running (`packages/boot/app-boot/src/index.ts:850-855,870-883,909-914`).
- Required entries — the bootstrap Include plus the global required list — throw `StartupError` with every inactive plugin listed; the CLI prints it and exits 1 (`packages/boot/app-boot/src/index.ts:925-939`; `apps/cli/src/bin.ts:34-37`).
- Read the tree the machine actually boots with `dsh --profile <name> --dump-config` (no mount) or `--dump-default-config` (bundle layers only, no user patch); both compose exactly what the include mounts (`apps/cli/src/args.ts:178-181`; `packages/boot/app-boot/src/profile.ts:841-848`).
- Reloads: base enables config-only HMR; a patch edit is picked up without a process restart; headless/sdk/acp disable it (`docs/architecture.md:29`). The config editor writes the profile patch atomically, reconciles the tree, and on reconcile failure restores the previous file (`packages/boot/config-editor/src/index.ts:254-268`).
- Failure mode: a plugin that fails stays inactive with its error in the startup diagnostic; find it there, fix or disable its row by id, or dump the composed config to see the effective row.

## 4. Profiles and the config layers

- A profile is `$DSH_HOME/profiles/<name>/`: `package.json` (`dsh.profile.bundles` order plus out-of-tree dependencies), `cordis.patch.yml` (the user's own layer), `pnpm-workspace.yaml`, `node_modules`, and `cordis.yml` — an empty root that is rewritten on every boot and must never be edited (`packages/boot/app-boot/src/profile.ts:5-13,244-263`; `apps/cli/src/profile-boot.ts:153-174`).
- Shipped templates: `web` (base + web app), `headless`, `sdk`, `sdk-minimal`, `acp`; a missing named profile is initialized from its template once and existing files are never touched (`packages/boot/app-boot/src/profile.ts:180-196,237-263`). A custom name requires `--from-default-profile <template>` (`apps/cli/src/args.ts:177`).
- A **bundle** is an npm package whose manifest declares `dsh.bundle.patch` (one file or an ordered list); bundle names resolve installation-first, then from the profile directory (`packages/boot/app-boot/src/profile.ts:618-641`).
- Layer order, low → high (last wins): each bundle's patches in `dsh.profile.bundles` order → the profile's `cordis.patch.yml` → `$DSH_HOME/cordis.patch.yml` → `--patch <file>` overlays in argv order → the telemetry hard-disable patch when `DSH_TELEMETRY_DISABLED` is non-empty (`packages/boot/app-boot/src/profile-context.ts:63-74`; `docs/architecture.md:27`). Within a layer, edits are sparse per-entry merges.

| File | Owner | Update may overwrite? |
|---|---|---|
| bundle patch files (inside installed packages) | installation | yes — shipped with the package |
| `profiles/<name>/package.json` | user | no |
| `profiles/<name>/cordis.patch.yml` | user | no |
| `$DSH_HOME/cordis.patch.yml` | user | no |
| `profiles/<name>/cordis.yml` | launcher | rewritten every boot — never edit |
| `--patch` files | caller/transient | n/a |

- The installer's profile refresh skips `settings.yaml`, `device-patches/`, `node_modules/`, `.backup-*/`, `presets/`, `skills/`, `fish/`, `systemd/`, and (on refresh) `cordis.patch.yml`; `seed_file_once` never replaces an existing file (`scripts/install.sh:616-660`). The repo tree itself is pull-only and disposable; rollback is a symlink move (`scripts/install.sh:32-33`).
- Editor writes: `configEditor.edit()` persists a candidate only when it differs from the live config, refuses when a home patch or CLI overlay would override the effective value, and writes mode `0600` (`packages/boot/config-editor/src/index.ts:206-212,239-261`). Settings forms expose `.volatile()` config only and are revision-fenced — a stale write raises `SettingsConflictError` (`packages/settings/settings/README.md:12,33-39`; `packages/settings/settings/src/index.ts:71-85`).
- Legacy `$DSH_HOME/settings.yaml` (pre-0.1.7 store) is imported once after the Loader settles, then renamed `settings.yaml.imported` before the first write; rejected sections survive only there (`packages/settings/settings/README.md:35`; `packages/settings/settings/src/index.ts:279-285`).
- **Profile plugin-mount guard:** every package under `profile/web/packages` must be mounted — listed in the profile manifest's `dsh.profile.bundles`, referenced by a profile/preset row name, or explicitly classified with kind + reason in `profile/web/plugin-mounts.json` (library/opt-in/separate-profile). `scripts/verify-profile-plugins.ts` (wired into `pnpm release:preflight` as `verify-profile-plugins`) fails the release gate on an unmounted or unclassified package and on a mounted package missing from profile dependencies; a dead plugin bundle cannot silently ship unmounted again (the enpoi-power incident).

## 5. Where everything lives on disk

| Path under `$DSH_HOME` | Contents / owner |
|---|---|
| `profiles/<name>/` | profile manifest, patch layer, deps, `node_modules` (§4) |
| `sessions/` | append-only JSONL session logs (`packages/bundle/base/cordis.patch.yml:133`) |
| `storages/` | JSON storage domains, incl. the persisted projection cache (`packages/bundle/base/cordis.patch.yml:171`) |
| `cache/session-query/index.sqlite` | derived session-search index (`packages/bundle/web-app/cordis.patch.yml:27-30`) |
| `state/restart-after-turn.json` | safe-restart marker (file 02 §5) |
| `.credentials.yaml` | credential refs/records, mode 0600 (`packages/credentials/credentials-local/src/index.ts:61,90`) |
| `settings.yaml` / `settings.yaml.imported` | legacy settings and its one-shot import target (§4) |
| `pairings.yaml`, `peer-state.json` | peer seam documents (§7) |
| `heavy-server-overlay.json` | operator-owned heavy-provider overlay (file 02 §4) |
| `skills/`, `.agent-presets/` | seeded once by the installer; user-owned after (`scripts/install.sh:662-671`) |
| `update/pins.yaml`, `update/tombstones.txt` | update preservation controls: pinned paths are never replaced, merged, or deleted; tombstoned paths stay absent (file 02 §4; maintenance in 14) |
| `system-profile.{md,scan.json,decision}` | system analysis reports and user acceptance status (file 10 §3) |
| `.env` | launch-environment secrets (`EXA_API_KEY`), mode 0600 |
| `diagnostics/update.jsonl` | updater ledger, one row per run (`scripts/install.sh` write_diagnostics) |
| `connections/pairs/<deviceId>.yaml` | paired-device entries (0600), merged over `pairings.yaml` (20) |
| `connections/sync-state.json` | selective-sync state (0600, atomic, cross-process lock) (20) |
| `jarvis/memory.db` | Jarvis-owned memory store (21) |

- **Workspace storage** — the session's active workspace / working directory holds project files; research runs archive into `<workspace>/.research/<slug>-<timestamp>/` (`sources/` + `index.json`, `claims/`, `verification.json|md`, `dossier.md`).

## 6. Provider / session / client planes

- **Provider plane** — model adapters register on `ctx.llm` behind one message/stream vocabulary (`docs/architecture.md:69`); credentials resolve from the launch environment or `.credentials.yaml` (`packages/credentials/credentials-local/src/index.ts:2-7`); routes, pools, and model groups are settings rows, not code. The profile's `peerRouting` service resolves the catalogue, the model-chain registry, and route health for peer create and switch decisions; the peer package owns transport, pairing, and exposure, not those facts (`profile/web/packages/enpoi-peer-routing`).
- **Session plane** — `ctx.sessions` log, the persistence backend, projections, and `ctx.sessionController` (list/search/history/follow/control) (`packages/api/session-controller/README.md`).
- **Client plane** — the webserver plus the browser plugin packages. Web is pure presentation: anything model-visible must be logged first; renderers derive from raw events and persisted metadata (`docs/architecture.md:125`; `packages/client/AGENTS.md`, "Layering red lines").
- Cross-plane rule to diagnose by: if the model can see it, it is in the session log; if only the UI shows it, it is process-local and disappears on reload.

## 7. Peer / interconnect seam

- `@deepseek-ai/dsh-api-peer` exposes `ctx.peerService`, a `peer` namespace with `handshake`, `list`, `state`, `create`, `prompt`, `cancel`, `answer`, `page`, `follow`, `models`, and `selectModel`; the other device drives and observes paired Sessions (`docs/subsystems/peer.md:5-11`).
- Pairing is the addressing boundary: only Sessions named in the host's pairing table are audible; exposure filtering, participant validation, the hop ceiling, and the orphan watchdog are applied host-side (`docs/subsystems/peer.md:5,106-115`).
- Documents: `pairings.yaml` (human-edited, 0600, reloaded on mtime/size change), `peer-state.json` (machine-written bindings, atomic replace, written only by `peer.create`; each binding records the session's token ceiling and keeps replaced sessions in its `retired` list), and `peer-receipts.json` (bounded `peer.selectModel` idempotency receipts) (`docs/subsystems/peer.md:31-33,104`).
- Model control is policy-gated and opt-in per pairing: `peer.models` lists the chains and models the pairing allows, `peer.selectModel` switches an idle session for its next turn, and a create under a `routing` policy evaluates the route before any Session exists. The profile mounts `dsh-enpoi-peer-routing` as `peerRouting`; without it the handshake withholds `model-discovery`, `model-routing-at-create`, and `model-switch`, and a routing request fails closed.
- Attribution and budget: `peer.state`/`peer.follow` report the route that answered (`lastTurnEnd.ran`) plus synthetic `model-hop` records for failed attempts, and `state.budget` reports a binding's token ceiling with a `metered` flag. The ceiling watcher stops an over-budget turn through the Agent's cancel with the existing durable cause `{ kind: 'hook', reason: 'peer/budget' }` (no format bump), and `peer.prompt` refuses new peer spend at the ceiling.
- The pairing document is parsed strictly: an unknown pairing/create/routing key fails the first load, while a later rejected reload keeps the previous valid snapshot and logs one bounded warning. Step-by-step peer setup and the sandbox self-test recipe live in [07](07-agents-and-orchestration.md) §10.
- Knobs (`docs/subsystems/peer.md:15-26`): `pairingsPath` (default `$DSH_HOME/pairings.yaml`), `bindingsPath` (default `$DSH_HOME/peer-state.json`), `receiptsPath` (default `$DSH_HOME/peer-receipts.json`), `receiptLimit` (512), `modelsLimit` (100), `modelsLimitMax` (500), `watchdogMs` (default 900000 = 15 min), `harnessVersion` (default: the running package manifest's version), `schemaDigest`. Protocol constant `PEER_PROTOCOL_VERSION = 1`.
- Exposure: `answer-only` (dialogue, asks, terminals) or `debug` (adds tool/step/subagent internals and opt-in assistant-stream frames); required, no implicit default (`docs/subsystems/peer.md:55-61,99-102`).
- Failure modes: a malformed *first* pairing load throws `PeerConfigError` (loud); a later failed reload keeps the previous valid snapshot; a vanished pairing file withdraws exposure entirely (`docs/subsystems/peer.md:33`). Removing an alias while peers still call it yields resolution failures, not silent fallback.
- **Peer tool groups & approvals.** The caller-side bridge registers the on-demand `sessions` and `devices` groups (split from the old `peer` group; 05 §1). Cross-device approvals are served by the owner-only `peerApprovals` namespace (`list`/`answer`) and pushed via `peer-approvals/changed`; each card carries `needsUser`/`needsUserReason`/`requester` and the redacted command/path/summary/cwd (04 §6). Each paired device carries an `execMode` (`allow`/`ask`/`off`); the shared destructive-command parser is `packages/api/peer/src/remote-exec/shell-policy.ts`. Tailscale auto-discovery lives in `packages/api/peer/src/connections/tailnet.ts` (`tailnetFound`/`tailnetApprove`).
- **Private USB stick.** A portable harness (`apps/usb/`, `scripts/usb/`, `packages/bundle/usb-app/`) enrols once via a 0600, 7-day HMAC `enrol.json`, negotiates relay protocol v2, shares models through a DeepSeek sharing lease (`packages/llm/llm-shared/src/lease.ts`: 30 min idle, 2 h hard idle), relays web search (`op: 'search'`), and attaches a terminal through `attach.json` (no secret; password proof via vault key HMAC). See 20.

## 7a. Queue delivery and background jobs

- **Owner first.** The owner's own send is queued ahead of pending peer prompts/notices (`ownerQueuePlace`, `packages/api/session-controller/src/commands.ts`); a peer prompt keeps its place in line. Non-owner peer/dispatch notices use the `enpoi-peer-notice` source kind and `followup`/`steer` delivery instead of landing in the user queue (`profile/web/packages/enpoi-peer-bridge/src/index.ts:47,5741`). A queued row offers **Deliver now** (`queue.deliver`, `QueueDock.tsx`) when the agent is stopped, or **Steer** while a turn runs.
- **Settled background jobs.** `packages/api/job-controller/src/recent.ts` rehydrates settled jobs from the session log (last 20, `RECENT_JOBS_LIMIT`) so a finished job stays listed after a restart even when the live registry dropped it; `ui-jobs` lists running jobs first, then settled newest-first.
- **`follow-capacity` retry.** `profile/web/packages/enpoi-peer-bridge/src/peer-client.ts:1228-1231` retries a `peer/unavailable` `follow-capacity` refusal with backoff before reporting the bridge at capacity.

## 8. Power and idle light sleep

- The host process does not exit for idle: `dsh-enpoi-power` (a profile bundle, settings namespace `power`) enters **light sleep** after an idle window with no work and no visible client. Plugin `apply` config: `idleSleep.enabled` (default `true`), `idleSleep.idleMinutes` (default `10`, min 1, max 10,080), `deepSleep` (reserved, default `false`; off until cold start <= 3 s is proven) (`profile/web/packages/enpoi-power/src/index.ts:1-66`).
- Registered service `ctx.power` exposes `state` (`awake|sleeping`), `status()`, `noteActivity(source?)`, `wake(reason?)`, `sleepIfIdle()`, and `registerBlocker(name, fn)`; events `power/sleep`, `power/wake`, `power/activity` (`src/index.ts:74-103`).
- **Sleep effect:** pauses periodic background work across the host — capability probes, update-check, provider-sync, file-revert GC, Jarvis core timers, diagnostics boot maintenance (resumes on wake) — unmounts capability MCPs, closes MCP connections (they reconnect on demand), unloads the embedding sidecar, releases reclaimable caches, and trims the V8 heap with GC (`src/index.ts:104-230`; `docs/creator/10-defaults-on-install.md` optional table). The Jarvis hub's persistent event stream is not activity; only its job requests (`POST /v1/protocol/request`) wake the host.
- **Blockers:** active turns, visible WebSocket clients, running jobs, pending Jarvis work, and a scheduled automation due inside the idle window keep the host awake; registered blockers can veto. Any HTTP/WS request, peer call, or Jarvis protocol request wakes synchronously and re-arms background work through `power/wake` (`src/index.ts:120-230`).
- **Read/tune:** `power` appears in `settings_describe`; change `idleSleep.*` with `settings_mutate` (revision-fenced); `status()` reports state/enabled/idleMinutes/idleForMs/visibleClients/activeTurns/sleepCount/wakeCount/lastWakeReason/lastSleepAt/lastWakeAt/deepSleep. Tuning applies live on the next check.
- Failure mode: if light sleep never triggers, check blockers (active turn/job, visible client, pending Jarvis work, due schedule) and `idleSleep.enabled`; the idle check timer is unref'd and re-armed on activity (`src/index.ts:127-178`).

## Deeper sources

- [`../architecture.md`](../architecture.md) — the ordered composition map; [`../subsystems/persistence.md`](../subsystems/persistence.md) — persistence semantics.
- [`../subsystems/session-projection.md`](../subsystems/session-projection.md), [`../subsystems/settings.md`](../subsystems/settings.md), [`../subsystems/web-server.md`](../subsystems/web-server.md), [`../subsystems/peer.md`](../subsystems/peer.md).
- [`../cordis-primer.md`](../cordis-primer.md) — Cordis service/effect/fiber semantics; [`../session-format-status.md`](../session-format-status.md) — version and release authority.
- [`../../packages/boot/app-boot/README.md`](../../packages/boot/app-boot/README.md), [`../../packages/boot/config-editor/README.md`](../../packages/boot/config-editor/README.md), [`../../packages/session/session-persistence-jsonl/README.md`](../../packages/session/session-persistence-jsonl/README.md) — package-level contracts.
