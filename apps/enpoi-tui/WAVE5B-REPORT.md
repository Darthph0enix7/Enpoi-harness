# WAVE 5B — Settings → Providers, credentials and key pool at Web parity

Branch `enpoi/5b` · worktree `wt-5b` · base `enpoi/wave4` (`4ef5626e`) ·
Host source `implementation-20261129/host-tui-src` (unchanged; no Host Remote
addition was needed) · lane scope: Settings → Providers / credentials /
keypool only (5A owns picker labels/hidden-model rendering and the settings
subscription; 5C owns Host/Web and launchers).

## 1. The Web provider flow (source study)

Studied exhaustively in the Host source; the TUI reproduces the same owners,
not a local provider store.

| Web surface | Source | What it does |
|---|---|---|
| Settings → Models page | `packages/client/ui-settings-models/src/client/ModelsSection.tsx` | Joins `llm/listProviders`, `llm/listConfigurableProviders`, `settings/describe` and `credentials/describe` into one snapshot; provider rows + one editor card at a time. |
| Add model provider | `AddProviderModal.tsx`, `provider-templates.ts`, `provider-presets.ts` (212 generated presets), `heavy-providers.ts` | Searchable catalog grid grouped **Popular / All providers / Self-hosted-heavy**, plus a pinned **Custom (empty provider)** form. Cards show name, route id and the server icon. Detection and hints appear in the form (`env` list, keyless, docs). Heavy rows add install/detect/health. |
| Provider detail | `ProviderDetailPanel.tsx` | Connection card (API key masked/write-only, display name, base URL, API protocol, model list, reasoning/input/model options), model visibility, test/discovery, key pool, remove. |
| API-key editor | `ProviderEditor.tsx`, `apiKey.ts`, `store.ts` | Saved key is a Host-masked placeholder; typing replaces, Backspace stages removal, Apply commits; environment fallbacks are described from `credentials/describe` (green detected, yellow missing, unconfirmed read). |
| Key pool | `pool-extras.tsx` + `ProviderDetailPanel.tsx` pool card | `profile.pool = { strategy, identities[] }`; identity = `{id, credentialRef, priority, enabled}`. Add key (label, optional ref, secret), enable/disable, move up/down (renumbers priority), test, reset cooldown, remove; live `llm/poolStatus`; strategy `priority-sticky` / `balanced`; convert a saved key to a `primary` identity. |
| Model discovery | `AddProviderModal` `Fetch available models`, `provider-sync-rpc.ts` | `llm/discoverModels` asks the endpoint; the reply opens a picker; nothing is written until the list is updated. Configured models the endpoint omits stay; an empty explicit list means “whole catalog”. |
| Hidden models | `hidden-models.ts` / `ModelSelect` | `enpoi-orchestration.uiPreferences.hiddenModels[provider] = [modelId]`; the eye toggle writes 0 ms optimistic + serialized persistence. |
| Concurrency | `fenced-mutate.ts`, `store.ts` | Every settings write carries the card revision; `settings/conflict` re-reads, replans the draft and retries. Credentials are written after the settings commit. |

### States the Web shows (and the TUI copies)

- **Provider**: configured / dormant / active; keyless; native auth (no key
  field); catalog route vs custom endpoint; catalog error.
- **Credential**: saved (masked preview), detected environment variable,
  missing variable (warning), keyless, provider-native, unconfirmed read.
- **Key pool identity**: ready, off (disabled), cooling (`Ns`/`Nm`), auth
  failed (401/403), error text, quota percentage.
- **Model**: visible, hidden, explicit vs whole catalog, discovery-added.
- **Busy/refusal**: apply in progress, rejected save keeps the editor open,
  pending key removal, test/discovery refusal text.

### Owner Remotes used by both surfaces

`llm/listProviders`, `llm/listConfigurableProviders`, `llm/discoverModels`,
`llm/poolStatus`, `llm/poolTestIdentity`, `llm/poolResetCooldown`,
`settings/describe`, `settings/describeNamespace`, `settings/mutate`,
`credentials/describe`, `credentials/set`, `credentials/unset`.

No Web-only route blocked parity, so **no Host source change was made**;
`host-tui-src.patch` is byte-identical to the wave-4 baseline. The Add
Provider preset table is the one browser-only data set, so it is mirrored as
generated data (`src/adapter/provider-catalog.ts`) with a regeneration script;
configured/detected state still always comes from the Host.

## 2. What the TUI now does

### Provider list (`/settings providers`)

Each row joins the Host directory and settings document, with the Web
catalog's display names (rather than bare route ids), a text icon, protocol,
endpoint, model count, key state, keyless/native designation and pool size.
Detection lines: `saved key <mask>`, `detected env <REF>`, `no key · set
<REF>`, `keyless`, `provider-native authentication`.

### Add Provider (`a`)

Searchable list of **224 known providers** (212 Web presets + Host-only
routes, including self-hosted/vendor routes) plus the pinned **Custom
(OpenAI/Anthropic-compatible)** entry. Search matches id, display name,
environment variable, endpoint and description. Every row shows the same
detection line as the Web card. Enter on an already configured provider opens
its detail page; Enter elsewhere starts the Web field sequence:

1. Provider id (custom only; same lowercase rule as the Web)
2. Display name (custom only; blank = id)
3. Base URL (custom only; `http`/`https` required)
4. API protocol (OpenAI Chat Completions / Responses / Anthropic Messages /
   Gemini API — same four the Web stores)
5. API key (write-only; blank = environment/native auth)
6. Endpoint discovery; choose **Use all N discovered models** or enter model
   ids by hand (a failed discovery falls back to manual ids, never a silent
   write)
7. `llm-pi-ai.providers.<id>` profile + derived `<ROUTE>_API_KEY` credential

Known-preset adds reuse the preset endpoint/protocol and write the derived
reference exactly like the Web (a keyless preset keeps its reference so a
later BYOK key works, and a routing-affinity `sessionHeader` is carried).
Custom adds require at least one model and refuse to overwrite an existing
route id; pick the configured row instead.

### Provider detail (Enter on a row)

- **Connect / disconnect**: a dormant catalog route writes a reference-free
  profile (native auth) or stores the typed key; disconnect/remove unsets the
  user profile and removes the stored key **only** when it is the route's own
  derived `<ROUTE>_API_KEY` and no other route/profile uses it (the Web's
  narrow cleanup rule).
- **API key**: masked saved preview as the editor hint; typing replaces the
  whole key; a separate confirmed action removes the stored key and names the
  environment fallback. Whole-section providers (e.g. DeepSeek) expose the key
  but refuse profile removal, exactly as Web rows do.
- **Display name / base URL / API protocol**: targeted path ops
  (`settings/mutate`), preserving unmodelled fields such as headers,
  retryPolicy and timeouts.
- **Environment detection**: every `nativeAuth.env` ref with
  detected/missing state.
- **Test connection / Discover / refresh models**: `llm/discoverModels`;
  discovered ids are appended to the explicit list while existing tuned rows
  keep their fields (`mergeDiscoveredModels`).
- **Models**: per-model hide/show through
  `enpoi-orchestration.uiPreferences.hiddenModels` (the exact map the Web
  picker reads), remove an explicit row, add a model id.
- **Key pool**: create a pool from the saved key as `primary`; toggle strategy
  (`priority-sticky` ↔ `balanced`); add key (label → optional reference →
  write-only secret); per-key menu with enable/disable, move up/down
  (priority renumbered from 1), test, reset cooldown, remove. Live status is
  polled every 15 s and after each write: ready / off / cooling / auth failed /
  error with quota percentage.
- **Remove provider** with a confirmation that states the key blast radius.

All writes go through `mutateFenced`, which re-reads the namespace, derives
the ops from the fresh document and retries `settings/conflict` up to four
times. Credential writes are the same `credentials/set|unset` the Web uses.

## 3. Files changed

| File | Change |
|---|---|
| `src/adapter/enpoi-providers.ts` | Provider rows now carry icon/description, model ids/entries, hidden models, pool config, key source and writability; added known-provider search, discovery merge, model visibility, connect/remove cleanup, and the complete key-pool read/write/test/reset surface. Existing exports kept. |
| `src/adapter/provider-catalog.ts` | Generated mirror of the Web Add Provider preset data (212 rows). |
| `scripts/gen-provider-catalog.mjs` | Reproducible generator (`--from <host-src>`), including `sessionHeader` for affinity routes. |
| `src/screens/ProviderPanels.tsx` | `ProviderDetailPanel` and searchable `ProviderAddDialog`. |
| `src/screens/HostAdvanced.tsx` | Providers page opens the detail panel on Enter and the add dialog on `a`; provider input is gated while a panel owns the screen; page help updated. |
| `scripts/verify-enpoi-providers.ts` | Headless derivations test (catalog join/search, detection, hidden/pool parsing, reorder edges, discovery merge, key refs). |
| `package.json` | `verify:enpoi-providers`, `gen:provider-catalog`. |
| `tui-evidence/wave5b-*.txt`, `tui-evidence/wave5b-host-remotes.json` | PTY captures and the exact Host Remote state the Web reads. |

## 4. Verification

Private Host + TUI via the wave-4 try-it launcher (unmodified):
`ENPOI_TUI_WT=wt-5b`, `HOME=/tmp/wt5b-home`, mock profile on port 3191, then a
loopback `/v1/models` fixture on `127.0.0.1:3199`. Dummy keys only; no live
`~/.dsh` read or write.

| Check | Result |
|---|---|
| `/settings providers` list | 43 Host routes with Web display names, detection lines, protocols, endpoints and pool counts (`wave5b-provider-list-120x40.txt`) |
| Add dialog search | `mocksrv` → 1 known provider; `wt5b` → configured WT5B Mock; 224 known total (`wave5b-add-search-120x40.txt`) |
| Custom add end-to-end | create `wt5b-mock` → discovery found `mock-alpha`/`mock-beta` → profile + `WT5B_MOCK_API_KEY` written; Host re-read shows `configured: true`, `active: true`, 2 models, `keySource: saved` |
| Masked key | detail shows `saved key ••••••••••••`; secret never rendered |
| Hidden models | Enter on `mock-alpha` → Host `uiPreferences.hiddenModels = {"wt5b-mock":["mock-alpha"]}`; detail immediately shows `hidden in pickers` |
| Key pool | created by adding `key2`; add `key1`; disabled `key2`; moved `key1` up → Host pool `[key1 #1 enabled, key2 #2 disabled]`; `llm/poolStatus` returns the same identities and `ready` for `key1` (`wave5b-host-remotes.json`) |
| 80×24 | detail/status/key-pool rows readable, focused row kept in view (`ProviderDetailPanel` capture in the 80×24 run) |
| Web parity | No headless Chromium is installed in this environment. Confirmed through the exact Remotes the Web Models page reads: `llm/listConfigurableProviders`, `settings/describe`, `credentials/describe`, `enpoi-orchestration.uiPreferences.hiddenModels`, `llm/poolStatus` (`wave5b-host-remotes.json`). The Web URL was live during the run; the same documents are its source. |
| Processes | TUI/Host/mock fixture stopped; ports 3191/8445 and the `127.0.0.1:3199` fixture released (the pre-existing `:3190` real lane was left untouched). |

Gates run on `wt-5b`:

```
npm run compile:src          # green
npm run typecheck            # green
npm run verify:boundary      # green (same allowlist warning as base)
npm run verify:enpoi-fleet   # green
npm run verify:enpoi-providers # green
npm run verify:settings      # green
node --import tsx/esm scripts/verify-provider-wizard.mjs  # green
```

Host build/catalogs were not run because no Host file changed; the Host
source tree and `host-tui-src.patch` are unchanged.

## 5. Known gaps / follow-ups

- **Heavy provider install lifecycle** (FreeLLMAPI / Antigravity / Command
  Code / Meridian install, detect, health, local-uninstall) remains the Web's
  heavy-provider flow (and lane 5C's Host/Web work). The TUI lists and edits
  their routes/keys/pool once present, but does not start or remove a local
  service.
- **OAuth sign-in** stays in the existing `/provider` wizard and the Web
  account surface; the new Settings detail page does not duplicate the OAuth
  flow.
- **Icons** are deterministic text initials, not the Web SVGs; **dashboard /
  docs links** are not opened from the terminal.
- The **provider preset mirror** is a generated snapshot (212 rows). It is
  data only, and `scripts/gen-provider-catalog.mjs` regenerates it from the
  Web source; a Web catalog change is not picked up until it is re-run.
- An **unconfirmed** `credentials/describe` read is reported as “no key”
  rather than the Web's separate “unconfirmed” state; a failed read does not
  block editing.
- **Model refresh is additive.** The TUI appends ids a discovery returns and
  never prunes endpoint-retired ids; the Web's authoritative membership pass
  (`providerSync.refreshRoute`) is a browser-side RPC with shrink guards, so
  full convergence remains a Web action.
- **Test connection** is the discovery request (the Web's own test path); it
  is not a separate health probe, and a whole-section provider whose adapter
  reads a different credential variable than the derived `<ROUTE>_API_KEY`
  still needs its reference set in `cordis.patch.yml` (the TUI writes the
  ref the profile already names, or the derived one when it names none).
- **Hidden-model rendering** in the model picker belongs to lane 5A; this
  lane only writes the shared map.
- Deleting a pool identity keeps its stored secret, matching the Web (the
  credential can be reused by another identity/route).
