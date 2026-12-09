# State sources: one truth per surface

The operating rule for this repo is **one piece of state, one reader**. Every
surface that shows a value must read the same helper or the same Host Remote —
never re-parse the backing file, re-derive the value from a different field, or
keep a private cache that another surface can invalidate. This document lists
the multi-surface state, every reader, its source, and where the readers still
diverge. When adding a surface, add its reader here.

## Reader table

| State | Reader / surface | Source of truth | Divergence |
|---|---|---|---|
| **Release / version** | CLI `dsh --version` (`apps/cli/src/version-identity.ts`) | managed install: `<prefix>/harness/install-state.json` (`version`, `commit`, `channel`), then `harness/current` target, then CLI package version; source checkout: package version + git short commit | — (canonical) |
| | Web update pill/dialog (`packages/client/ui-update/src/client/controller.ts` → `UpdateIndicator`) | `updateCheck.status.current` (Host reads the same install-state) | — |
| | Web General ▸ Current version (`packages/client/ui-settings-general/src/client/CurrentVersionRow.tsx`) | **fixed:** `readClientReleaseIdentity()` published by the update controller from `updateCheck.status.current`; falls back to build-time `DSH_CLIENT_VERSION` only before the Host answers | Was build-only (`DSH_CLIENT_VERSION`), so a rolling install's Web row could lag `dsh --version` and the update dialog. Now reads the Host identity. |
| | TUI footer (`apps/enpoi-tui/src/dsh-adapter/contract.ts` → `installedHarnessReleaseVersion`) | **fixed:** install-state first (same precedence as the CLI), then `DSH_CLIENT_VERSION`, then installed kernel manifest | Was build-stamp-first, inverting the CLI precedence. |
| | Installer summary (`scripts/install.sh` → `print_summary`) | installer's own `$VERSION` / `$CHANNEL` written to install-state this run | — (same run, same record) |
| **Tailnet / remote exposure** | Web device card (`ConnectionsDeviceCard` → `connections.status`) | Host `packages/host/connections/src/index.ts` → `probeTailscale` (`@deepseek-ai/dsh-tailscale-probe`) cached probe | — |
| | TUI Host settings (`apps/enpoi-tui/src/screens/HostSettings.tsx`) | same Host `connections.status` | — |
| | CLI `dsh tailscale status` (`apps/cli/src/tailscale.ts`) | same `@deepseek-ai/dsh-tailscale-probe` (live serve mapping + reachability) | — |
| | Installer summary Tailnet row (`scripts/install.sh` → `tailnet_url_from_state`) | recorded `install-state.tailnet` (`enabled` + `url`) | **Partial:** the summary shows the *recorded* URL, not a live probe. A removed/stale serve mapping can read "Tailnet: https://…" while `dsh tailscale status` says not served (and vice versa). Documented, not fixed: the summary runs before the service is up, so it deliberately reports the intent it just recorded. Label it "recorded" if this becomes operator-confusing. |
| **Remote switch** | Web device card | `connections.status.remote` | — |
| | Installer summary LAN row (`scripts/install.sh` → `remote_switch_enabled`) | `profile/device-patches/<host>.yml` `connections.remote.enabled` | Tolerant YAML slice match; only prints the LAN row. Not a truth source. |
| **Provider readiness / status dot** | Models page provider row (`ModelsSection.tsx`) | `isConfigured` from the local settings document (is a route configured?) | Intentional distinction: this dot is *configured*, `HeavyStatusDot` is *reachable*. Both render the same visual affordance; labels must say which. |
| | Provider card live dot (`HeavyProviderStatus.tsx` → shared `heavyStatusCache`) | manifest health URL probe, TTL-cached (`HEAVY_HEALTH_TTL_MS`) | — (one cache for list + detail) |
| | Pool identity dots (`pool-extras.tsx` → `llm.poolStatus`) | Host LLM pool identity status | **fixed:** the 15 s poll now keeps the previous array when structurally equal, so an idle dot list cannot re-render the card. |
| | Inline sync rows (`ProviderSyncRow.tsx`, `SyncItemRow.tsx` → `connections/sync.pending` + `/conflicts`) | Host sync section data | **fixed:** 4 s polls diff before `setState`; unchanged rows no longer repaint the page. |
| **Model catalog / model list** | Composer + `/model` picker (`ui-model-selection` → `ModelDirectory` → `ModelCatalogDirectory`) | one Host-generation `session.modelCatalog` shared by every session picker | — (session-scoped shared store) |
| | Models settings page (`ui-settings-models/src/client/store.ts`) | same `session.modelCatalog` Remote | — (shares the Host read, own view model) |
| | TUI model picker (`apps/enpoi-tui/src/adapter/enpoi-admin.ts`) | same `session/modelCatalog` RPC | — |
| **Default model / chain label** | Picker trigger (`ModelSelect.tsx`) | `catalog.value.default` + projected `modelSelection`; chain label from `modelChains.resolved` artifact | — |
| | Chat attribution badge (`ui-chat`) | `localStorage['dsh_model_groups_v1']` mirror written by `model-groups.ts` | Deliberately cache-only (badge must not fetch settings). The mirror is written on every publication and revision-gated, so it lags only until the next publish; never a second parse of raw `chains`. |
| | Model groups editor (`ui-settings-models`) | `settings.describe` raw document; writes then re-publishes the artifact | Authoritative writer; picker reads its projection, not the raw map. |
| **Pairing online / last-seen** | Web device list (`ConnectionsDevices.tsx` → `pairOnline`) | Host `connections.pairs/list` `online` verdict when present; else local 10-minute `lastSeen` fallback | Fallback only applies to pre-verdict Hosts. Same fallback in TUI (reads Host status). |
| | TUI device list | same Host `connections.status`/pairs payload | — |
| **Connections sync section** | Settings Sync section (`sync-controller.ts`) | six `connections.sync.*` reads, event bus `connections/sync-progress` | **fixed:** the 12 s fallback poll now diffs all six values before writing; an idle section does not repaint/scroll-jump. |
| **Service / worker liveness** | Web status surfaces, TUI Host settings, CLI `dsh service status` | Host service manager / process supervisor (unit state), not a file copy | Each reader queries the supervisor (systemd/launchd) or the Host demo; no shared mutable cache. Keep it that way: do not cache unit state in a client module. |

## Fixed in this wave

1. **Re-render churn from periodic polls.** Connections status (15 s), pairs
   (3 s), sync section (12 s), provider sync rows (4 s), MCP heartbeat (15 s),
   pool identity (15 s) and the model directory/hero re-publish all wrote a new
   snapshot even when the payload was identical. Each now diffs the incoming
   value against the current snapshot (`sameJsonValue` from
   `@deepseek-ai/dsh-client-store`) and skips the write, so a timer cannot
   re-render a list, re-mount rows, or jump scroll while the operator is
   scrolling or inside the model picker.
2. **Single status loop.** The device card is the only status consumer while
   Settings is open and owns the 15 s poll; `ConnectionsController.start()`
   (a second, boot-time interval) is deliberately not started, so there is no
   double read rate. The controller's `load()` now diffs the answer, so the
   remaining poll cannot re-render an unchanged card.
3. **Release identity.** Web General version row and TUI footer now read the
   Host install record through one shared client identity
   (`packages/client/store/src/release-identity.ts`) / the same precedence the
   CLI uses, instead of the build stamp.
4. **Model picker catalog reload.** Opening the picker re-ran
   `ModelDirectory.syncInputs`; an unconditional `set` repainted the open
   picker (and could reset its scroll) even though the cached catalog had not
   moved. `commit()` now no-ops on an equal snapshot.

## Latency notes (slow calls off the hot path)

- `session.modelCatalog` is loaded once per Host generation and shared
  (`ModelCatalogDirectory.load()` single-flight + cached-until-invalidated).
- `modelChains.resolved` is primed on import and revision-gated
  (`knownRevision` → `changed: false` without a payload).
- `enpoi-orchestration` settings reads share one in-flight `describe`
  (`settings-refresh.ts`), and settings pushes / reconnect / visibility are
  debounced (50 ms) and throttled (2 s).
- The Connections status Remote is served from the Host's cached tailscale
  probe, not a per-request `tailscale` spawn.
- `updateCheck.status` is polled at 60 s while visible; the release identity is
  published from that one read, so the General version row adds no request.

## Remaining known divergences (documented, not silently patched)

- Installer summary "Tailnet" is the *recorded* exposure; live state is
  `dsh tailscale status` / the Host probe.
- Provider row green dot is "configured"; the heavy-provider dot is "reachable".
  Both are correct for their own question; copy must not call both "online".
- The chat chain badge reads the localStorage mirror, which is cache-only by
  design; it converges on the next model-groups publication.

| **Session share toggle** | Session row menu (`ui-workspace` share toggle) | Host `api/peerShare/list` (owner `peerShare` namespace reading `PeerSessionShareStore`) | — reads and writes one store; writes re-read the list so the label reflects truth. |
