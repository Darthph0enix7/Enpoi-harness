# Release 2.4 — integration, polish, and proof report

Branch: `enpoi/release-2.4` (worktree `/data/enpoi-merge-20261127/work/release/wt-r24`)
Base: `1a01e6e049` · Node 24.22.3 / pnpm 11.28.5 · no Oracle.
Artifact: `/data/enpoi-merge-20261127/work/release/dsh-harness-0.2.3-enpoi.2.4-linux-x64.tar.gz`
**sha256 `6dbee5a07a138f173c6de9ff6b6b22db514c7059f5abcbeb3b4e4bc64e27c5c1`**
(+ `.sha256`). Screenshots: `tui-fork-spike/RELEASE-2.4-FINAL-EVIDENCE/`.

Nothing was pushed to `stable` or `beta`. All hosts, installs, units, state, and
ports were scratch; a PATH `systemctl` wrapper refused `dsh-web.service` and
`enpoi-worker.service` for the whole run. The live `~/.dsh`, `~/.dsh-worker`,
live units, `tailscale serve`, `~/Jarvis_V2`, and `~/assistant_v2` were not
modified (the live diagnostics DB and skin state kept their pre-run mtimes).

## Merges (never rebased)

| order | branch | merge commit |
|---|---|---|
| 1 | `enpoi/connections-ui` (`f5bc999173`) | `4df88e83fe` |
| 2 | `enpoi/connections-p45` (`b39b72b818`, includes p3 `5db70df514`) | `21c0af9f38` |
| 3 | `enpoi/capabilities-dropdowns` (`4ad9fdb6aa`) | `fe5ac56fda` |

Conflicts were confined to `packages/client/remote-connection/src/client/{index,slots,connections-locales}.ts`.
Resolution kept the UI branch's single-owner shape and routed the sync RPC through
it: the Phase-1 `connections` Host service now exposes `connections/sync.*` and
delegates to the peer engine; the peer service keeps only the pair methods and
the peer-to-peer sync gates. The Web/TUI/CLI sync call sites therefore keep the
`connections/sync.*` wire names. The duplicate `@Remote('sync.*')` methods were
removed from the peer service.

## Polish fixes

1. **Primary address ranking.** The served MagicDNS row is now derived from
   `tailscale.dnsName` + the serve HTTPS port (`https://<node>.ts.net:<port>/`),
   not from a possibly-loopback serve origin. It is ranked first and
   `bestAddress` makes it primary whenever Tailscale is served. IPv6 tailnet
   rows are emitted only for valid literals (and hidden when unreachable).
2. **Card semantics.** The chip is now `Local only | LAN | Tailscale | LAN + Tailscale`.
   The switch is labelled **LAN access** with helper text stating it only adds the
   LAN listener. A Tailscale row shows **Served / Not served**, the MagicDNS URL,
   or the `dsh tailscale serve` hint. No Serve/Stop RPC exists in this tree, so
   no buttons were invented; the hint is the documented route.
3. **Sync labels.** `ConnectionsSync` now consumes the `connections` locale
   namespace; all sync keys are translated in the 8 shipped locales. The TUI
   gained the per-category device-local pins list with an unpin action.
4. **Sync mutex.** Pull/push runs are serialized per pair at the engine level
   (`serialize(deviceId, …)`); background debounce, the periodic pass, and
   `syncNow` for the same device cannot overlap. `autoStart` remains only a test
   timer seam, not a correctness dependency.
5. **Settings field filter.** The substring `DEVICE_FIELD` regex was replaced by
   exact-key global and per-namespace device-field sets. `showHost`/`pathStyle`
   are no longer dropped; the named device fields still are.
6. **MCP placeholder schema.** `OrchestrationMcpServer` now declares
   `command/args/cwd/env/enabled/deviceLocal/note`, matching what the sync engine
   writes for a received command-only server.
7. **Capabilities wire shape.** `skills.list` is called as
   `{ payload: { args: { request: { sessionId, invocation: 'model' } } } }`; the
   generated boundary now includes `invocation`, `userInvocable`, and `source`.
   On the installed artifact this returns the model catalog (see proof B).
   Minimal-profile tool/role/group 404s remain honest fail-open errors; the
   shipped profile loads every list.

## Gates

| Gate | Result |
|---|---|
| Frozen offline install (root/profile/TUI) | PASS |
| `pnpm run typecheck` (5 gates) | **5/5 PASS** |
| `pnpm run build:official` (10 gates) | **10/10 PASS** |
| `gen-cli-help --check` | PASS |
| `gen-cordis-catalog --check` | PASS |
| `gen-client-catalog --check` | PASS |
| `gen-tool-catalog --check` | PASS |
| `gen-config-catalog --check` | PASS |
| `gen-official-bundle-catalog --check` | PASS |
| Profile plugins (`build-plugins.sh profile/web`) | **39/39 bundles** |
| Profile template check | PASS |
| Mounted-packages resolution | PASS (244 names / 682 entries) |
| TUI release build | PASS (73M runtime, 22M compiled) |
| Bash 3.2 parse (`bash -n`) on changed scripts | PASS (`install.sh`, `build-plugins.sh`) |
| Merged suites (connections, peer-sync, capabilities, jobs/subagents, session skills, install/update, locale parity) | **254/256** in the combined run; the two failures were `EADDRINUSE 3197` from the scratch hosts, and the two-host sync suite passes **2/2** alone. |

## A. Fresh scratch installs and the Connections page

Artifact installs: A `127.0.0.1:3197`, B `127.0.0.2:3198`, separate scratch
`DSH_HOME`/`DSH_INSTALL_STATE`, local feed (`DSH_GITHUB_URL` + `DSH_RELEASE_TAG`).

Screenshots (`RELEASE-2.4-FINAL-EVIDENCE/`), 1440 + 390, dark + light:

| State | files |
|---|---|
| off (`Local only`) | `off-1440-{dark,light}.png`, `off-390-{dark,light}.png` |
| LAN (bound `192.168.188.139`) | `lan-1440-{dark,light}.png`, `lan-390-{dark,light}.png` |
| tailnet served (fake `tailscale`) | `tailnet-1440-{dark,light}.png`, `tailnet-390-{dark,light}.png` |

The tailnet state shows the MagicDNS HTTPS URL as the primary row
(`https://serverlocal.tailnet.ts.net:8443/?token=…`), then the tailnet IP, then
loopback; the chip reads `Tailscale`; the switch reads `LAN access`; the
Tailscale row reads `Served`.

Pairing: A invite → B join → A accept via the CLI bindings (the same Host
methods the Web sheet calls). A and B list each other. `paired-1440-dark.png`.
Sync: `sync-1440-dark.png` shows the compact 15-category matrix, keys/grants
toggles, pins, conflicts, pending deletions, last-sync, and log.

Real A→B skill sync on the installed artifact: A `home/skills/sync-proof/SKILL.md`
arrived at B after A `skills=both` and B `skills=receive`; both state files
record the pair. Provider keys, conflicts, pending deletion, MCP URL/command
placeholder, roles/councils/presets, permission rules and grants-off are covered
by the two-host sealed-HTTP integration suite **2/2**.

Creator tools: the installed Host mounts the `connections` group
(`connections_status`, `connections_sync_set`, …); `enpoi-connections-tools`
tools spec is **3/3**, including the `ask` policy for mutations.

## B. Capabilities drawer on the installed artifact

`caps-1440-dark.png` and `caps-tools-1440-dark.png` were captured from the
installed artifact with a real created session:

- Skills: **5/5 custom** (dsh-doc, research, tier1/2/3) + **2/2 bundled
  model-only** (`official-plugins`, `personalized-pages`). **Office is absent.**
- `skills.list` with `invocation:'model'` over HTTP on the installed artifact
  returns exactly: `dsh-doc, official-plugins, personalized-pages, research,
  tier1-workflow, tier2-workflow, tier3-workflow` (`office` false).
- Tool groups: **10/12**, including the `Peer interconnect` on-demand group; the
  drawer toggles static and on-demand groups through `toolGroups.list/set`.
- MCP suites and permissions render their honest empty states on the fresh
  profile. `mcp__*`/plugin tools render from the live registry.

Dropdown ordering is pinned by `job-list-action.client.spec.tsx` and
`conversation-ui.client.spec.tsx` (running-first then newest); a live
screenshot would require a real LLM turn, which the offline release lane omits.

## C. Update proof (published 2.3 → candidate 2.4)

Scratch install C used the **published `dsh-harness-0.2.3-enpoi.2.3` tarball**
(the copy already in the release directory) from a local feed, then
`install.sh --update` to `v0.2.3-enpoi.2.4`:

- `current` switched atomically to `0.2.3-enpoi.2.4`; self-check and post-update
  health passed (identity, profile, shim).
- Profile refresh/merge completed without conflict; the live profile keeps
  `skill-office: disabled: true` and the shipped `retired-capabilities.txt`
  names `office-kit`, `workspace-dependencies`, `skill-office`.
- The shipped Linux unit uses `Restart=always` (`apps/cli/src/service.ts`).
- Cross-home guard: `dsh service start` with `DSH_HOME=homeA` and C's install
  state refused with the explicit “recorded unit / resolves DSH_HOME” message.
- No scratch worker existed on C, so the worker record/reseed branch was not
  exercised; the worker suites stayed green.
- Sessions sidebar grouping is covered by the sidebar cwd-group suites
  (`tree.client`, `workspace-browser`) on the merged tree.

## OBSERVATIONS & BUGS

1. **Nested client namespace mount hung the whole Web boot.** Mounting the
   `connections.pairs` *client* contribution never settled
   (`MOUNT @deepseek-ai/dsh-api-peer` without `MOUNTED`), leaving the boot page at
   “Loading plugins…”. This was only visible on a freshly built artifact, not on
   the source-profile tests. Fix: the client assembly no longer mounts the peer
   typed remote; pairs stay on the authenticated HTTP seam
   (`/api/connections.pairs/*`, used by the Web pairs controller and the TUI),
   while the Host still registers the namespace. Clients that want a typed
   `remote.connections.pairs` would need a Cordis nested-namespace fix.
2. **`peer/syncManifest` was sent the wrong wire shape.** The peer client wrapped
   every call as `{ request }`, but the manifest method takes no parameter, so the
   receiver rejected it with `unexpected "request"` and every real two-host sync
   failed. Fixed: a parameterless method now sends `args: {}`. The earlier
   two-host integration suite used the direct engine seam, so it had hidden this.
3. **Sync direction is per side.** Setting A to `send`/`both` does nothing until
   B sets `receive`/`both`; the default is off on both devices. The UI helper text
   says “everything defaults to off” but not that both sides must agree. Consider
   naming the pair direction explicitly.
4. **Unreachable served MagicDNS.** A fake/edge serve origin has no route from the
   process, so `reachable:false`; the primary row is still the MagicDNS URL by
   design. The old `afterRestart` hint leaked onto unreachable tailnet IP rows;
   it is now LAN-only.
5. **`capabilities-dropdowns` shipped a TUI regression:** `panelMode` was used but
   never defined in `JobsPanel.tsx`; the TUI compile failed until restored.
6. **No Tailscale Serve/Stop RPC.** The CLI owns install-state/trusted-host/service
   mutations; the UI therefore shows Served/Not served + the `dsh tailscale serve`
   hint instead of buttons.
7. **MCP catalog shape is still `Schema.dict(Schema.any())`.** The fields are now
   typed on the interface, but a future stricter per-server schema must keep the
   four placeholder keys or received command servers lose them.
8. **`dsh --version` on the artifact reports the tree base `0.2.3-enpoi.2`** while
   the client metadata and artifact name are `.2.4`, matching the release scheme
   (tree base + sequence).
9. **Scratch ports:** the two-host integration suite cannot run while a scratch
   Host holds 3197/3198; the combined gate run hit `EADDRINUSE` once and passed
   when the hosts were stopped.
