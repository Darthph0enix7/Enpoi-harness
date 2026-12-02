# WAVE 8A — Host Providers / Model groups parity in the TUI

Date: 2026-12-01
Fork: `/data/enpoi-merge-20261127/work/tui-fork-spike`
Worktree: `wt-8a` branch `enpoi/8a` from `enpoi/wave7` (`858619a0`)
Host source (read-only authority): `implementation-20261129/host-tui-src`
Verification Host: `ENPOI_TRYIT_RT=$HOME/tui-8a-rt ENPOI_TRYIT_PORT=3196 ENPOI_TryIT_HTTPS_PORT=8448 ENPOI_TUI_WT=<wt-8a> bash wt-w7/try-it/real-up.sh`

This document records the Web implementation each TUI surface must mirror.
It is written before implementation so every TUI edit has a named owner call.

## 1. Web Models settings page (owner: `packages/client/ui-settings-models`)

### 1.1 Provider directory + configured state

`src/client/store.ts` (`ModelsSettingsStore.read`) joins:

- `llm/listProviders()` — live registered routes (`active`).
- `llm/listConfigurableProviders()` — declared configurable directory
  (`settingsNs`, `settingsPath`, `displayName`, `nativeAuth`, `defaultBaseURL`).
- `settings.describe` namespaces.

`configured` is **not** “the route is registered”:

```ts
const namespace = namespaces.get(entry.settingsNs)
const configured = namespace !== undefined
  && (entry.settingsPath.length === 0
      || schema.getPath(namespace.value, entry.settingsPath) !== undefined)
```

A registered-only route (`settingsNs: ''`, `settingsPath: []`) has no
namespace → `configured: false`. The provider sidebar
(`ModelsSection.tsx`, `configuredRows`) renders exactly
`state.rows.filter(row => row.configured)`, then splits mainstream vs heavy
using `resolveHeavyManifest(id)`. Unconfigured presets are only reachable
through Add Provider. `+ Add provider` is a pinned row in that list.

The models page also parses
`enpoi-orchestration.uiPreferences.providerCatalog` overrides (hidden /
keyless / popular) — `provider-overrides.ts`.

### 1.2 Add Provider catalog

`AddProviderModal.tsx` + `provider-templates.ts` + `provider-presets.ts`:

- Mainstream catalog = generated models.dev mirror (`provider-presets.ts`,
  212 rows) with `id, name, env, protocol, baseURL, doc, dashboard,
  sessionHeader, keyless, popular`.
- Heavy/self-hosted providers come from the live Host manifest table
  (`enpoiHeavy.manifests`, fallback `FALLBACK_HEAVY_PROVIDER_MANIFESTS`):
  `freellmapi`, `antigravity`, `commandcode`, `meridian`, `cliproxyapi`.
- Groups, in listing order: **Popular** (by `popular` rank), **All providers**
  (non-heavy), **Self-hosted / heavy**. Search flattens all groups.
- A heavy row carries `manifest.summary` as its description and its own
  `label`, `protocol`, `reuse.baseURL`, `docsUrl`, `auth.keyless`.
- Detection: `enpoiHeavy.status({id})` →
  `{ configured, mode, installedByHarness, setupKind, endpoint,
  detectedEndpoint, detectedPort, health, preflight, unsupported, job }`.
- Install lifecycle (same owner calls the Web uses):
  - `enpoiHeavy.reuse({id,key?,baseURL?})` — use a detected instance.
  - `enpoiHeavy.install({id,key?})` — start the local install job.
  - `enpoiHeavy.job({id})` — poll the job (`state: running|succeeded|failed`).
  - `enpoiHeavy.remove({id,uninstall})` — remove route + owned local install.
- Provider-sync (refresh models without re-adding):
  `providerSync.refreshRoute({route})` and
  `providerSync.refreshRoutes({routes?})`.

### 1.3 Model visibility

`hidden-models.ts` is the single writer:

- `enpoi-orchestration.uiPreferences.hiddenModels[provider]` = manual hidden.
- `enpoi-orchestration.uiPreferences.shownModels[provider]` = manual shown.
- Effective state (`model-visibility.ts` `modelVisibility`) precedence:
  1. manual hidden pin;
  2. manual shown pin;
  3. published `catalogRules.resolved` decision (rules + gated/paid);
  4. row’s own `gated` / `isFree:false` marker;
  5. default visible.
- Toggle semantics (`toggleModelVisibility(provider, model, currentlyHidden)`):
  - show: remove from hidden, **add to shown**;
  - hide: remove from shown, **add to hidden**.
  The same two maps are written by the Web and read by the picker/Models page.

### 1.4 Model groups

`ModelGroupsRow.tsx` + `model-groups.ts`:

- Source of truth: `enpoi-orchestration.chains`; the resolved projection is
  published at `modelChains.resolved`.
- Reads: label, explicit `links[]`, `selectors[]` (`{when, adopt, label?}`),
  `attempts`, `onCut`, `disabled`, source (`settings` | `builtin`).
- Creation: `+ New` writes a whole `chains.<id>` spec (`groupWriteOps`).
- Rename / add link / remove link / reorder links / attempts / onCut:
  leaf patches (`groupEditOps`), so `selectors` and unknown fields survive.
- Enable/disable: `chains.<id>.disabled` leaf patch.
- Delete: `unset chains.<id>` (a built-in returns to its shipped form).
- A selector-backed group is valid with no explicit link; the Web has no
  selector editor and preserves the stored selector rules on every edit.

## 2. Owner Remotes used by the TUI (no Host changes needed)

| Purpose | Remote | Payload |
| --- | --- | --- |
| provider directory | `llm/listProviders`, `llm/listConfigurableProviders` | `{}` |
| settings read/write | `settings/describe`, `settings/describeNamespace`, `settings/mutate` | as `enpoi-admin.ts` |
| visibility rules | `settings/describeArtifact` key `catalogRules.resolved` | `{key}` |
| credentials | `credentials/describe|set|unset` | as Web |
| discovery/test | `llm/discoverModels` | `{ns, provider, baseURL?, api?, apiKey?}` |
| heavy manifests/detect | `enpoiHeavy/manifests`, `enpoiHeavy/status` | `{}`, `{request:{id}}` |
| heavy add | `enpoiHeavy/reuse`, `enpoiHeavy/install`, `enpoiHeavy/job` | `{request:{id,...}}` |
| heavy remove | `enpoiHeavy/remove` | `{request:{id,uninstall}}` |
| model refresh | `providerSync/refreshRoute` | `{request:{route}}` |

All of these are the same owner-scoped calls the Web makes; none is a
Web-private route that needs a new Host endpoint.

## 3. TUI gaps found before implementation

1. `/provider` and `/providers` both appear in the palette/help.
2. Host settings has no navigation stack: General → Providers → Esc closes
   settings instead of returning to General; `/providers` must still close to
   chat.
3. Providers page lists every configurable route (33+ rows), not the configured
   set (`kilo` only), and has no `+ Add provider` row.
4. Add Provider renders the 212 mainstream presets only, flat, with no heavy
   providers, groups, summaries, detection or install/reuse/uninstall.
5. Kilo detail shows all 462 models “visible / 0 hidden” while the picker shows
   only the free group: the detail reads `uiPreferences.hiddenModels` only,
   not `catalogRules.resolved`, and the toggle writes only `hiddenModels`.
6. Model groups: `a` is guarded behind an existing row; `x` is intercepted by
   the global secondary action so delete never runs; there is no member
   reorder, no selector-rule add/remove, and the footer advertises keys that
   do not apply to every page.
7. No `?` key-help overlay on Host settings pages; footers are fixed strings
   and clip on narrow terminals.

## 4. Implementation record

### 4.1 One command
`src/commands.ts` keeps only `/providers` in `LOCAL_COMMANDS`; `/provider` moved to
`HIDDEN_COMMANDS` (recognized when typed, never in the palette/Help). Tips and the
three i18n strings now name `/providers`. Palette shows exactly one row.

### 4.2 Esc navigation
`HostAdvanced` keeps a page stack: `navigate(page)` remembers the current page,
`back()` pops it and otherwise closes to chat. General → Providers → Esc returns
General; `/providers` mounts with an empty stack so Esc returns chat. Nested
dialogs (Add, detail, editor, choice, confirm, picker) still close to the page
that opened them. `HostSettings` keeps its permissions detail Esc → list.

### 4.3 Configured providers only
`readProviderRows` now matches the Web store exactly: a registered-only route
(`settingsNs: ''`, no profile path) is `active` but **not** `configured`.
`HostAdvanced` renders `providerRows.filter(row => row.configured)` plus a pinned
`+ Add provider` row; the General page counts configured rows. A fresh real Host
shows the keyless Kilo route alone.

### 4.4 Web catalogue, including heavy providers
- `src/adapter/enpoi-heavy.ts` (new) mirrors the `enpoiHeavy` Remote namespace:
  `manifests`, `status`, `reuse`, `install`, `job`, `remove`, with the shipped
  five-manifest fallback for a Host whose plugin is disabled (the try-it
  overlay disables it by design). It also parses the live manifest/status
  fields and exposes the detection line.
- `ProviderAddDialog` now renders the Web's three groups — Popular, All
  providers, Self-hosted / heavy — and search flattens them. Heavy rows carry
  the Host label/summary/protocol/endpoint plus detection (`configured`,
  `detected instance`, `installed locally`, `not installed`, `unsupported`).
- Heavy actions call the same owner methods the Web uses: reuse detected/vendor
  endpoint, local install (polled with `enpoiHeavy/job`), custom instance URL,
  and removal (`uninstall: true`). The CLIProxyAPI installer keeps its
  self-keying rule. A refused/duplicated install reports the Host's reason and
  keeps the form open instead of closing.
- The Add list is exactly the Web template catalog (212 mainstream presets +
  5 heavy = 217). `node scripts/gen-provider-catalog.mjs --check` pins it.
- Provider-sync: `providerSync/refreshRoute` is preferred for "Discover /
  refresh models"; its answer is persisted with the Web's replace semantics and
  plain `llm/discoverModels` remains the fallback.

### 4.5 Model visibility
`enpoi-providers` re-exports the shared visibility decision type and adds
`readCatalogVisibility()` (`catalogRules.resolved`), `effectiveModelHidden`
and `effectiveModelHiddenReason`, with the Web precedence: manual hidden →
manual shown → published decision → row gate (`gated`/`isFree:false`) →
visible. The detail page now shows the picker's real state (fresh Host: 462
models, 449 hidden, with reasons) and `setProviderModelHidden` writes **both**
`uiPreferences.hiddenModels` and `uiPreferences.shownModels` exactly like
`hidden-models.ts` (show removes hidden and pins shown; hide does the reverse).
The fleet hide toggle uses the same two-map write through
`setFleetModelHidden`.

### 4.6 Model groups
`HostAdvanced` model-groups page now:
- `a` creates a group even with no row selected.
- `Enter`/`l` adds an explicit member via the shared model picker.
- `s` adds a selector rule (Free/tools/vision/reasoning/no-training/≥64k/custom
  JSON), writing `chains.<id>.selectors[]`; selector rows are listed and `x`
  removes them.
- `e` renames, `d` enables/disables, `x` on a group deletes (built-ins reset).
- `x` on a link removes it; `[` / `]` reorder explicit links.
- `enpoi-fleet` gained `moveFleetChainLink`, `addFleetChainSelector`,
  `removeFleetChainSelector`, all fenced whole/leaf writes that preserve
  selectors and attempt/onCut fields.

### 4.7 Key audit, `?` overlay, scaled footer
`src/screens/settingsKeys.tsx` (new) provides `fitKeyHints` (greedy,
most-important-first) and `KeyHelpOverlay`. Every Host settings page declares
its real keys; `?` opens the overlay on HostAdvanced pages, HostSettings pages,
Provider detail and Add Provider. Footers drop the least important hints as the
terminal narrows but always keep `?`. Removed the non-working `e`/`m`/`n`
advertisement from HostSettings; provider `u`/`d` now explain a missing
credential reference / non-removable whole-section route instead of doing
nothing.

## 5. Verification

Runtime: `ENPOI_TRYIT_RT=$HOME/tui-8a-rt ENPOI_TRYIT_PORT=3196
ENPOI_TRYIT_HTTPS_PORT=8448 ENPOI_TUI_WT=<wt-8a> bash wt-w7/try-it/real-up.sh`
(launchers untouched; the parallel lane owns `wt-7/try-it`).

### 5.1 tmux PTY (120x40 and 80x24)
- `/provider` palette: `commands · 1 items` → only `/providers`.
- `/providers` → Providers page: `Configured providers (1)` + Kilo only;
  `+ Add provider` is the first row. Add dialog: `217 known · 1 configured`,
  groups Popular / All providers / Self-hosted / heavy.
- Kilo detail on a fresh Host: `Models · 462 explicit · 449 hidden`;
  `kilo-auto/efficient — hidden in pickers · sign-in required`.
- Toggle a model: TUI writes `uiPreferences.shownModels` (show) or
  `hiddenModels` (hide); `catalogRules.resolved` flips to
  `{state:'visible', source:'manual'}` and back.
- Model groups: created `w8a-test` from an empty selection with `a`, added an
  explicit member, added the Free selector rule, deleted the group with `x`
  (confirm); end-to-end gate also reordered links `a,b,c → a,c,b → c,a,b`,
  added/removed a selector, and verified the links survived.
- Esc: Providers→chat; General→Providers→General; Add→Providers;
  detail→Providers; permissions detail→list.
- 80x24: tab strip collapses to `Providers 3/7`, footer keeps
  `↑/↓ Enter ? a k u`, and `?` overlay lists all 16 keys.
- Heavy Host path (private runtime with the try-it overlay's heavy disable
  removed, then removed): `enpoiHeavy.manifests` returned the five live rows
  (including `Claude Code (Meridian)`), status detected FreeLLMAPI/CLIProxyAPI,
  `reuse` added a FreeLLMAPI route; the Providers list and the Web Models page
  both showed `FreeLLMAPI (detected)` under `SELF-HOSTED / HEAVY`. A duplicate
  `install` was refused by the Host and the TUI kept the form open with the
  Host reason. The install **job poller** was exercised with a mocked
  running→running→succeeded reader (no download/install was run).
- No owner/Remote additions were needed: every call is an existing owner
  method the Web already uses, so `host-tui-src.patch` is unchanged.

### 5.2 Web (headless Chromium, private lane toolchain)
Screenshots:
- `WAVE8A-web-providers.png` — Models page: Kilo + `FreeLLMAPI (detected)`,
  `SELF-HOSTED / HEAVY` group, 2 providers.
- `WAVE8A-web-add-provider.png` — Add Provider modal: POPULAR, ALL PROVIDERS,
  and the heavy group.
- `WAVE8A-web-model-visibility.png` — Kilo grid after a TUI hide action:
  `kilo-auto/free` carries `modelCardHidden`, `kilo-auto/efficient` stays
  hidden by its rule, the free ERNIE row is visible.

### 5.3 Gates
| Gate | Result |
| --- | --- |
| `npm run compile:src` | pass |
| `npm run typecheck` | pass |
| `verify-adapter-boundary` | pass |
| `gen:provider-catalog:check` | pass (212 presets up to date) |
| `verify-enpoi-providers` | pass (visibility precedence, heavy catalogue/detection, poller) |
| `verify-enpoi-fleet` | pass |
| `verify-i18n` | pass |
| `verify-provider-wizard` | pass |
| `npm run verify:build` | 13/101 fail — identical to the `enpoi/wave7` baseline (`verify:cli`, `oauth`, `plugin-grants`, `plugin-feed`, `plugin-lifecycle`, `theme-hotswap`, `initial-prompt`, `image-preview`, `composer-image-tokens`, `approval-visibility`, `channel-ui`, `migrate-sessions`, `btw`); `verify-provider-model-editor` also fails identically on wave7 (inline 92x34 harness assert). No new failure. |

All verification used a private `$HOME/tui-8a-rt`; the Host/TUI were stopped and
the runtime directory removed. No live harness files were changed.
