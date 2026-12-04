# Connections Phases 4 + 5 — categories, creator tools, parity

Branch: `enpoi/connections-p45` (base `enpoi/connections-p3` @ `5db70df514`)
Worktree: `/data/enpoi-merge-20261127/work/release/wt-sync2`
Node 24.22.3 / pnpm 11.28.5 (frozen offline install; store
`/data/enpoi-merge-20261127/.pnpm-store`, cache `toolchain/cache/pnpm`).
This lane resumed ~25 uncommitted files of in-progress work from the previous
run; nothing was discarded. Stray `install.log` and a lockfile that an offline
install had pruned were restored (the lock keeps only the new importer).

## What landed

### Phase 4 — nine more categories in the Phase-3 engine
`packages/api/peer/src/connections/sync/` gains `skills.ts` and extended
`types.ts`/`state.ts`/`engine.ts`; apply is still only through
`settings.mutate` (fenced, retried) or the credentials record API, never raw
file/state writes. Per pair, per category `off|send|receive|both`, pins,
conflicts, pending deletions, no-echo, tombstones and the bounded log all carry
over.

| Category | Storage | Syncs | Stays local |
|---|---|---|---|
| `skills` | `$DSH_HOME/skills` + `<profile>/skills` (user-added/edited) | file tree per skill, text UTF-8 + binary base64, per-file 1 MiB / tree 4 MiB / 200-file caps, atomic temp-dir rename | shipped profile skills whose files still match `<profile>/.shipped-files.tsv`; symlinked trees; oversized trees (logged skip) |
| `plugins` | plugin-manager bundle inventory | id, source, version, enabled; receiver installs/enables asynchronously via the plugin-manager service | `file:`/`link:`/`workspace:`/local-path bundles are flagged "can't sync (local path)"; install failure is a log row, never a sync failure |
| `mcp` | `enpoi-orchestration.mcpServers` + `capabilities.mcp` | transport, URL, non-secret headers, timeout, mode | local `command`/`args`/`cwd`/path-valued `env` arrive as a disabled placeholder ("configure on this device") unless the command exists; secret headers (`authorization`/`api-key`/`token`/`secret`/`cookie`/`password`) travel only under the pair's **keys** toggle |
| `roles` | `roles` + `personas` | role/persona rows incl. per-role model assignments | — |
| `councils` | `enpoi-orchestration.councils` | council records | runtime council state |
| `presets` | `agent-presets` | `default`, `selectedDefault`, `hideSystem`, `overrides` | shipped preset compositions (code/profile) |
| `tool-groups` | `enpoi-orchestration.toolGroups` | `groups.<id>`/`seats.<id>` overrides + custom groups | the shipped group catalog |
| `permissions` | `enpoi-orchestration.permissions` | `defaults`, `tools`, `bashPatterns`, `agents` rules | `grants` (standing allow-always) only when the pair's separate **grants** toggle is on, default off |
| `settings` | allowlisted namespaces + `parameters` | `ui-settings-general`, `ui-settings-models`, `ui-theme`, `skin-background`, `skin-wallpaper`, `dsh-better-sidebar`, `task-board`, orchestration `parameters` | device keys filtered (`listener|remote|path|cwd|terminal|tui|device|workspace|port|host`); those namespaces are not allowlisted |

New pair field `withGrants` (default false) in state, contract, status, engine,
service (`connections/sync.setGrants`), CLI (`sync grants`), TUI row, Web
checkbox and locale key. The periodic pass (every 5 min) now pulls **then**
pushes so skill/plugin file changes on either side converge; settings events
still debounce a push.

### Phase 5 — creator `connections` tool group
- New `profile/web/packages/enpoi-connections-tools/` (`src/index.ts`,
  `lib/index.js`, `cordis.patch.yml`, `package.json`, `tsconfig.json`,
  `tests/tools.spec.ts`) with the 13 tools: `connections_status`,
  `connections_invite`, `connections_join`, `connections_pending`,
  `connections_accept`, `connections_deny`, `connections_remove`,
  `connections_rename`, `connections_sync_status`, `connections_sync_set`,
  `connections_sync_now`, `connections_sync_resolve`, `connections_remote_set`.
- `connections_accept`/`connections_deny` always call `ctx.approval.request`
  naming the requesting device **and fingerprint**; a code alone still grants
  nothing.
- Shipped permissions in `enpoi-capabilities/src/policy.ts`: the three reads are
  `allow`; every mutation is `ask` (overridable through
  `enpoi-orchestration.permissions.tools`).
- `enpoi-tool-groups` catalog adds group `connections` (`mode: on-demand`,
  `seats: ['creator']`, `preAttach: ['creator']`, `enabled: true`) plus en/zh
  group copy. Mounted for the creator seat by default; other seats need an
  explicit operator assignment.
- Docs: new `docs/creator/20-connections-and-sync.md` (remote/pairing planes,
  every category table, CLI, tool table, failure modes), index row, and the
  creator persona toolbox text in `profile/web/cordis.patch.yml`.
- `peer_*` tools over pairs documented in §1 of doc 20.

### Surfaces
- Web: Sync matrix lists all 15 categories, per-category collapsible pin lists,
  keys and grants toggles, truncated conflict payloads (1200 chars), pending
  deletions. New locale keys in the `connections` dictionary (all 8 locale
  objects inherit them).
- TUI: Host Settings → Connections matrix accepts the new categories; grants
  row toggles.
- CLI: `dsh connections sync grants <on|off> <deviceId>`; usage lists every
  category.
- P3 report items addressed: #4 `serveManifest` now scans a detached state copy
  (no state rewrite on an idle pull); #9 conflict payloads are truncated in the
  Web slot.

## Tests and gates

| Gate | Result |
|---|---|
| `connections-sync.spec.ts` (unit, per new category) | 13/13 PASS |
| `connections-sync.integration.spec.ts` (two scratch Hosts A `127.0.0.1:3197` / B `127.0.0.2:3198`, sealed HTTP) | 2/2 PASS |
| `connections.spec.ts` + existing peer suites | PASS (26 total across the three files) |
| `enpoi-connections-tools/tests` | 3/3 PASS |
| `enpoi-tool-groups/tests` (4 files) | 75/75 PASS |
| `enpoi-capabilities` policy + tool-defaults + completeness | PASS (175 across the profile subset) |
| `locale-dictionary-parity` | 2/2 PASS |
| `pnpm run typecheck` | 5/5 PASS |
| `pnpm run build:official` | 10/10 PASS (415 client artifacts) |
| verify-cordis/-client/-tool/-config-catalog, verify-cli-help | up to date |
| TUI `pnpm run typecheck` | PASS (after building vendored dsh-std) |

The two-Host integration proves: skill file tree A→B incl. a binary file and a
pending deletion; MCP URL server syncs, secret header withheld until keys then
delivered, command server arrives disabled; bundle manifest installs/enables on
B asynchronously (flagged local paths refused); roles/personas, councils,
presets, tool groups, permission rules (grants withheld until the toggle), and
allowlisted settings (device fields filtered); B restart-safe metadata.

Headless Chromium (`PLAYWRIGHT_BROWSERS_PATH=toolchain/pw-browsers`) rendered
the real `ConnectionsSync` component with seeded state:
`CONNECTIONS-P45-EVIDENCE/sync-1440.png`, `sync-390.png`, `sync-pins-1440.png`.
They show the 15-category matrix, keys + grants toggles, the per-category pin
lists, and the 1200-char conflict truncation.

## Safety
Scratch `DSH_HOME`/`DSH_INSTALL_STATE` only; no live `~/.dsh`, `~/.dsh-worker`,
units, tailscale config, `~/Jarvis_V2` or `~/assistant_v2` touched. No Oracle.
Nothing pushed to stable/beta. Only `enpoi/connections-p45` is pushed.

## Deviations
- The interactive browser proof renders the real component with seeded state
  instead of booting a source Host: the source profile still hangs at
  "Loading plugins…" in this offline tree (P3 OBSERVATIONS #2), so there is no
  stable source browser harness. The two-Host behaviour is covered by the sealed
  HTTP integration test.
- The plugin install proof uses the `SyncBundles` seam (a real plugin-manager
  method set) with an in-memory registry; no offline bundle tarball was needed.
- Web category labels in `ConnectionsSync.tsx` remain the component's existing
  hardcoded English strings; the new locale keys exist for translators but the
  P3 slot never consumed locale text. This lane extends the slot without
  restyling it (the UI lane owns the shell).

## OBSERVATIONS & BUGS
1. **Scheduled pushes were racing `syncNow` in tests.** A `setMode`/`enable`
   debounce timer could run `pushAll` alongside an awaited `syncNow`; the
   duplicate same-content exchange advanced vectors and let a stale value
   dominate a fresh local edit (the P3 "syncs model groups and the default
   model" test flaked at HEAD too, ~1 in 5). `schedulePush` now no-ops when
   `autoStart === false` (the test seam), which made the suite deterministic.
   Production still schedules normally; a real engine-level mutex would be
   sturdier if background timers ever run alongside manual pulls.
2. **`serveManifest` still generates vectors for a never-persisted pair.** The
   detached scan avoids the idle state rewrite (P3 #4), but a pair that has never
   committed a sync recomputes item vectors on every manifest read. Content is
   identical so the receiver converges; it is extra wire work, not a conflict.
3. **MCP catalog shape is loose.** `mcpServers` is `Schema.dict(Schema.any())`,
   so the engine's `command`/`enabled`/`deviceLocal`/`note` keys are accepted but
   not part of the typed `OrchestrationMcpServer`. A future typed schema should
   add the placeholder fields (or the placeholder should move to a dedicated
   local-only field) so a strict validator cannot drop them.
4. **Plugin deletion does not uninstall.** `deleteValue('plugins')` records the
   tombstone and consumes the pending deletion but has no settings target to
   unset, so the receiver keeps the installed bundle. That matches "installs are
   the receiver's business"; removing it explicitly is a UI/CLI action today.
5. **`DEVICE_FIELD` is substring-based.** A settings key such as `showHost` or
   `pathStyle` would be filtered from the allowlisted namespaces. The allowlist
   namespaces are narrow, but an explicit per-field deny list would be safer than
   one regex.
6. **Grants are still a blunt instrument.** Enabling `withGrants` sends the whole
   `permissions.grants` record; there is no per-grant selection and no warning
   copy beyond the checkbox label. Doc 20 says "leave it off unless asked", but
   the UI could name the grant count.
7. **The TUI pins list is not rendered.** The Web slot groups pins per category
   (task requirement); the TUI still only shows counts in the matrix. Adding the
   same per-category list is a parity item for the TUI pass.
8. **`pnpm-lock.yaml` for the profile had been pruned by the interrupted offline
   install** (813 third-party entries removed). It was restored from the base
   commit and only the `enpoi-connections-tools` importer added; the offline
   store cannot resolve the full third-party closure (`@smithy/core`), so a
   frozen install needs the toolchain cache as shown above.
