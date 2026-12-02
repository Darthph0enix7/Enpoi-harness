# WAVE 5 MERGE — `enpoi/wave5`

Branch `enpoi/wave5` · worktree `wt-w5` · created from `enpoi/wave4`
(`b5538aad`, includes 5C launcher commits `8a10f833`, `b5538aad`) and merged:
- `enpoi/5a` (`a5980748`) → merge `12854e01`
- `enpoi/5b` (`b922d8e2`) → merge `e7812f50` (this report)

No textual conflicts. One semantic seam needed work: 5B based its
`HostAdvanced` changes on wave4, while 5A had replaced the 5 s poll with the
Host settings subscription. The auto-merge kept both, so the reload was
re-gated (below).

## 1. Root wrappers and default worktree

`tui-fork-spike/try-it/{real-up,merged-up,attach,web-url}.sh` now `exec` the
`wt-w5` equivalents, and the wt-w5 launchers default `WT` to `$SPIKE/wt-w5`.
The stale-build guard still runs first and was tested by touching
`src/screens/Chat.tsx`: the root command refused with
`STALE TUI BUILD … Rebuild before launching`, then passed after a rebuild.

## 2. Launcher robustness

- **Pid-stamped, self-healing owner lock**: `$RT.owner.lock/pid` holds the
  owner shell pid. A lock whose pid is dead is removed and reclaimed before
  starting; a live owner is still waited on and attached to. Verified with a
  stale lock containing pid `999999` under an isolated runtime: the Host was
  up in the normal startup window and the lock then held the new owner's bash
  pid.
- **Node path independent of overridden HOME**: `NODE22` is resolved from the
  invoking user's real home via `getent passwd $(id -u)`, with `command -v
  node` fallback, before any `HOME` override. Verified by attaching with
  `HOME=/tmp/w5-fakehome` and an explicit runtime: the TUI started and
  attached.
- **Lane-isolated runtime**: `ENPOI_TRYIT_RT` (real) and
  `ENPOI_TRYIT_RT_MOCK` (mock; falls back to `ENPOI_TRYIT_RT`) override `RT`
  in all four scripts. `DSH_TRYIT_RT` is exported to `host-real.mjs` /
  `host-merged.mjs` (they previously derived RT from `homedir()`), so the
  isolated runtime really owns settings/state. Verified end-to-end on
  `/tmp/w5-lock`.

## 3. Web SubagentCatalogAction loading state

First read no longer says “Subagent list is temporarily unavailable.” The
pending branch renders the existing neutral `loading.label` (“Loading
subagents…”); the unavailable state remains for a ready-but-empty catalog.

Host changes:
- `npm run build:lib:client` → 0
- `npm run build:web` → 0
- `packages/client/ui-subagent/tests/browser-plugin.client.spec.ts` → 4/4
- `tui-fork-spike/host-tui-src.patch` regenerated (64 files) and
  `tui-fork-spike/web-reverts.patch` regenerated (15 files); both
  `patch -p1 --dry-run` against `integrated-src` → 0.

## 4. 5B provider fixes + subscription refresh

- `readProviderRows()` no longer swallows `llm/listProviders`,
  `llm/listConfigurableProviders` or `settings/describe` failures. A failed
  directory read rejects, the page shows `not available from this Host: …`,
  and the Add dialog shows `provider directory unavailable from this Host: …`
  instead of an empty catalog.
- Add dialog header always reports the **total** known count
  (`N known · M configured`), plus `· K match` only while searching.
- Key-pool identity status: any non-401/403 HTTP status now renders
  `error: HTTP <status>` with error tone; only a clean status can read
  `ready`.
- `HostAdvanced` refreshes on `settings/document-updated` (5A) and on a 30 s
  fallback, but **not while `ProviderDetailPanel` / `ProviderAddDialog` owns
  the screen**; the detail panel still calls `onChanged` after its own writes
  and reloads itself.

## 5. Verification with Adam's root commands

In tmux at 120×40:

1. `bash /data/enpoi-merge-20261127/work/tui-fork-spike/try-it/real-up.sh`
   — owner Host on 3190, footer `Enpoi TUI v0.1.0-enpoi.1 · enpoi/wave5
   12854e01`, preview chip `Baidu: ERNIE-5.5-Flash-Preview (free)`.
2. A second tmux window running the **same** `real-up.sh` — attached a second
   TUI (two `dsh-tui` processes, one `host-real.mjs`); only loopback
   `8444`/docker and the owner record were present.
3. `bash …/try-it/web-url.sh real` — printed
   `https://serverlocal.pike-acrux.ts.net:8444/`, tailnet and MagicDNS forms,
   and the loopback token URL.
4. `curl --resolve serverlocal.pike-acrux.ts.net:8444:100.122.163.25`:
   `GET /` → 200, `<title>Enpoi Harness`; `POST /api/session/list` with no
   cookie → `ok:true` and a session row (tokenless tailnet authority works).
5. Model group: `/model` → Free → Enter; chip `Free`; after a prompt the
   transcript rendered `01:07 PM · Free → kilo/particle-ai/particle-1:free`.
6. Hidden models: set `uiPreferences.hiddenModels.kilo=["kilo-auto/free"]`;
   `/model` search did not list it and showed `alt+h show 1 hidden`; Alt+H
   revealed `Auto Free (hidden)`.
7. Sidebar/footer: `▸ Ctrl+B` at 120 columns; clicking it opened the panel and
   flipped the label to `◂ Ctrl+B`; the tab is absent at 80/40 and the footer
   stays on one line with single ` · ` separators.
8. Copy: Alt+Y → `Copied reply (2 chars) · tmux buffer`, buffer `OK`;
   drag-select copied `Let me know what you ne…`; `/select` showed
   `Native selection · reply` and Esc returned. In a `TERM_PROGRAM=
   Apple_Terminal` attach window Alt+Y reported
   `Copied to the tmux buffer … cannot set the system clipboard (no OSC 52) — hold Fn…`.
9. Settings → Providers: list rendered Host routes; Add dialog header
   `223 known · 1 configured`; opened a configured custom provider
   (`w5mock`, dummy key `sk-dummy-w5`), added pool key `key1` with a dummy
   secret; reload showed `Key pool · 1 keys` and `#1 key1 … ready`.
10. Live sync:
    - TUI↔TUI: attach TUI changed the default permission mode; the owner TUI's
      Permission-mode page updated without a manual reload.
    - TUI↔Web: a tokenless curl `settings/mutate` changed the same default;
      the owner page updated immediately from `settings/document-updated`.
11. Multi-terminal lifecycle: killing the attached window left the owner and
    Host running; `/quit` on the owner printed
    `Owner launcher stopping the try-it Host (process group …)` /
    `Any attached TUI clients will lose their Host now.` and stopped 3190 /
    the tailscale 8444 handler.

The multi-terminal owner/attach proof used the exact root commands. The fake-
HOME/NODE22 and stale-lock proofs used isolated runtimes/ports as described.

## Gates

`npm run compile:src`, `tsc -p tsconfig.typecheck.json`,
`verify:wave5a`, `verify:enpoi-providers`, `verify:boundary`,
`verify:enpoi-fleet`, `verify:settings` all green on `wt-w5`.
Host: `build:lib:client`, `build:web`, ui-subagent browser test green.

## Cleanup

No Host/TUI/mock/fixture processes remain. `ss -ltn` has no
3190/3191/3192/3193/3194/3299 listener. `tailscale serve status` has no
8444/8445 handler. The `127.0.0.1:8444` listener is the pre-existing Docker
proxy (`docker-proxy`, PID 4700), not tailscale serve; it bound only loopback,
so it did not conflict with tailscale's tailnet 8444 and no 8446/8447 move was
needed. Live services and `/data` inputs were untouched.
