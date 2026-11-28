# Configure models

English | [中文](providers.zh.md)

This guide assumes you started the Web UI through the [root README](../../../README.md#run). Model changes take effect on the next request without restarting the server.

## Configure DeepSeek

Open **Settings → Models**. The DeepSeek API card exposes one API-key field; enter the key and save it.

![The Models page: the DeepSeek card, with Add model provider below it](providers-models-page.png)

Keys are write-only. The page receives a redacted descriptor after saving, never the literal secret. The key is stored in `$DSH_HOME/.credentials.yaml`, while settings retain only its credential reference.

With a key saved and the default endpoint, DeepSeek's models follow the list the DeepSeek API publishes. The list loads when the models are first needed, refreshes in the background about every ten minutes while they are in use, and falls back to the built-in models when it cannot load. Editing **Models** under **Customized settings** keeps your own list instead and stops following the published one; **Restore defaults** follows it again and reloads it. While the published list is in use, the card shows the built-in models, so a newly published model appears only in the model picker. The [API-key provider reference](../../../packages/llm/llm-deepseek-api-key/README.md) owns the listing, fallback, and gating rules.

## Add a third-party provider

Choose **Add model provider**. The card opens on **Third-party model provider**: pick a provider dsh ships with — the list shows provider ids such as `anthropic`, `openai`, `moonshotai` for Kimi, or `zai` for GLM — enter its API key, and save. The installed catalog supplies the endpoint, protocol, and model list.

The authentication **?** explains saved-credential priority and environment fallbacks. Leave the key blank to use a saved credential or try the listed environment variables. A green hint identifies a detected environment variable. A yellow hint means no credential variable was detected; enter an API key or configure the listed variable. An unconfirmed hint means the status read failed. Detection does not validate the credential or test the connection. Provider-managed credential files, including AWS profiles and Google application-default credentials, are outside this check. Providers without native key authentication, such as `openai-codex`, show no key field unless the profile explicitly names a credential reference.

A saved credential displays a masked preview in the input and a green hint that the saved key will be used. The preview retains the identifier before the first hyphen or underscore, then five leading and four trailing key characters, only when at least eight middle characters stay hidden; otherwise the entire key and identifier become dots. Counts use Unicode code points. Saved keys have no eye button and cannot be revealed, copied, cut, or partially edited; typing or pasting replaces the whole key. Backspace or Delete stages whole-key removal. Press Backspace or Delete, then **Apply**, to remove the stored override and use environment authentication. Emptying a replacement also stages deletion of the saved key. **Cancel** preserves the saved key before saving. A refused deletion leaves settings unchanged. If the key is removed but settings fail, the warning reports that deletion cannot be undone; retry **Apply** to finish settings, or **Close** to leave the partial result. Clearing a shared credential affects every feature using the same reference. Without an environment credential, the provider has no authentication after clearing. Environment fallback uses **Leave blank to use env as auth** and one detection hint while the input is empty. A replacement draft shows a reminder to apply the new key. Pending removal names the environment variable used after applying, when the route declares one. Other nonempty inputs show no authentication status text. Address configuration variables appear under **Base URL** and do not count as credentials.

An editable, nonempty key draft has an eye button. Select **Show secret** to check what you typed, and **Hide secret** to mask it again. Changing the input masks it again. Native password fields do not offer cut; select the draft and press Backspace to erase it, or reveal it before cutting. Stored credentials remain write-only.

## Add a custom model API

Switch the card to **Custom model API** for a relay, a company gateway, a self-hosted server, or any provider absent from the installed catalog. Supply a lowercase Provider ID, base URL, API protocol, credential, and at least one model. The **API protocol** must be the one your gateway speaks, and the picker offers four: OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and Gemini API, stored in the active profile's `cordis.patch.yml` as `openai-completions`, `openai-responses`, `anthropic-messages`, and `google-generative-ai`. A Gemini API base URL includes the API version, such as `https://gateway.example/v1beta`. A provider speaks one protocol, so a gateway that serves two needs two providers.

![The custom model API form: Provider ID, display name, base URL, API protocol, and API key](providers-custom-form.png)

The Provider ID is permanent because requests, saved sessions, model defaults, and credential references use it. To rename a provider, add a new provider and delete the old one. The display name, base URL, protocol, credential, and models remain editable.

### Discover models

Under **Model catalog**, choose **Fetch available models** to ask the endpoint which models it serves. The request uses the base URL, protocol, and key currently in the form, or a saved provider's stored key, and the reply opens a searchable picker: models already in the list start ticked, so search, tick the models to add, untick the ones to remove, and choose **Update list**. Configured models the endpoint does not list stay. Nothing is stored until you save or create the provider.

Discovery reads the listing formats common gateways publish, but not every endpoint answers in one of them, so treat it as a convenience rather than a guarantee: when it fails or lists nothing, add the model ids by hand and they work just the same. A built-in provider is always answered from the installed catalog, even when its base URL points at a gateway, so fetch through a custom provider to see what the gateway really serves.

## Add a self-hosted (heavy) provider

A heavy provider is a self-hosted service or a vendor-direct route the harness manages end to end: it is listed in the add-provider picker, installs nothing until you add it, then detects or installs its endpoint on this device, probes its health, writes the route and its model list, and removes the local install with the route when you ask. Four ship today: **FreeLLMAPI**, **Antigravity Proxy**, **Command Code**, and **Claude Code (Meridian)**.

Open **Settings → Models** and choose **Add model provider**; the picker's **Self-hosted / heavy** group lists the heavy cards (search finds them too). A card that is not configured reads **Listed — add to configure**, and once its route exists the provider appears in the provider list's own **Self-hosted / heavy** group with a health dot and its dashboard links.

The card's form shows the provider's summary, a health badge with **Check now**, its quirks, and the add modes. **Use a detected instance** reuses a service already running on this device — detection tries the address the route recorded, then the declared endpoint, then the default loopback port — and **Install locally** runs the manifest's install steps on the host (Docker, Podman, or Node, whichever the provider declares) with step-by-step progress. The install job runs on the host and survives closing the page: reopen the provider to reattach. A unified-key provider also shows an optional **Unified key** field; the key is stored like any other provider credential, while Antigravity needs no client key and says so instead of asking for one. The route is written only after all required steps succeed, so a failed install leaves no route or credential behind; the add stores the endpoint's model listing, or the manifest's fallback model when the endpoint lists nothing. Removing a heavy provider from the provider list opens a dialog that lists everything removal will do and offers **Also remove the local install and its data**.

### Point a service provider at a custom instance

In **Use a detected instance** mode, a service provider (Antigravity Proxy, FreeLLMAPI, or Meridian) offers a **Custom instance URL (optional)** field. Leave it empty to keep detection and the declared loopback endpoint; type an address when the instance runs somewhere detection cannot reach — another port on this machine, or another machine on your Tailscale network or LAN. The address must be an absolute `http` or `https` URL without embedded credentials, a query, or a fragment; trailing slashes are dropped. The route is written at that address and the provider's health path is probed there. An address that does not answer is still saved — the health badge reports **Unreachable** until it does, instead of blocking the add. A non-loopback address makes the route reach beyond this machine, so keep it on a trusted network. **Command Code** is a vendor-direct route and offers no custom-instance field.

### Antigravity Proxy

**Antigravity Proxy** is an Anthropic-compatible proxy in front of one or more Google Antigravity OAuth accounts. On Linux and macOS the harness installs the `antigravity-claude-proxy` npm package under `~/.local` (Node.js 18 or newer; Docker is never needed) and keeps it running as a user service: a systemd unit named `antigravity-proxy.service` on Linux, a launchd agent named `dev.enpoi.antigravity-proxy` on macOS. Windows has no supported local install; install the package yourself or point the route at a proxy running elsewhere.

The proxy answers the Anthropic Messages protocol at `http://127.0.0.1:8082` and its health check is `GET /health`. The proxy needs no client key, so the route is added keyless: no credential is stored or sent. (Earlier builds stored a `placeholder` value under `ANTIGRAVITY_API_KEY`; that value is left untouched in the credentials store and nothing reads it.) Do not add DSH key-pool identities to this route: the proxy runs its own sticky account pool with cooldowns, so the route must keep DSH pooling off. Add Google accounts in the proxy's console at `http://127.0.0.1:8082`; the console has no password, so treat it as trusted-network-only. Adding an account opens a browser OAuth flow that waits on a localhost callback, so on a headless host the printed URL must be opened on a machine that can reach that callback. Quotas are weekly windows per account and model, and `RESOURCE_EXHAUSTED … resets after 46h` is what a spent account normally reports.

**Share it with another local tool.** Any tool that speaks Anthropic Messages can use the installed proxy by pointing at `http://127.0.0.1:8082` with any placeholder key. It keeps running as the user service installed with it, and it keeps the account pool configured in the console.

**Reach it from another device.** The installed service pins `HOST=127.0.0.1`, so only this machine can reach it as installed. To serve another device over Tailscale or the LAN, change `HOST` in the unit (or the launchd plist) and reload the service, then point that device's tool at this machine's address. Never expose the proxy beyond a trusted private network: it has no authentication and it holds your Google account tokens.

**Use it from another harness machine.** On the other machine, add Antigravity Proxy with **Use a detected instance** and type this machine's address (for example `http://<host>:8082`) in **Custom instance URL (optional)**. The route is written at that address and `/health` is probed there, so the other machine's badge and route agree with the service here.

**Removal.** Removing the provider asks whether to also remove the local install. With that box ticked, the teardown stops and disables the user service, deletes the unit or plist, uninstalls the package from `~/.local` (and from any version-manager prefix an earlier setup used), and deletes `~/.config/antigravity-proxy`, which holds every Google OAuth token and the usage history. Service logs under `~/Library/Logs` on macOS are left in place. Other tools — including other harness machines pointed at this proxy — stop working, and a dotfiles repository that manages the unit file can restore it on its next sync. Without the box, removal drops only DSH-side state — the route, its stored credential, pool state, cache entry, and chain links — while the service keeps running.

### FreeLLMAPI

**FreeLLMAPI** is a self-hosted gateway that puts the free tiers of about thirty providers behind one OpenAI-compatible endpoint at `http://127.0.0.1:3002/v1`, health `GET /api/ping`, dashboard at `http://127.0.0.1:3002`. On Linux, and on any platform without a declared desktop variant, the harness clones the project to `~/freellmapi` and starts it with Docker or Podman Compose. macOS and Windows install the vendor desktop app instead and pin it to port 3002, with data in `~/Library/Application Support/FreeLLMAPI` and `%APPDATA%\FreeLLMAPI`; the Windows steps run through bash, so install Git for Windows first.

The install writes `~/freellmapi/.env` with a generated `ENCRYPTION_KEY`, `PORT=3002`, and `HOST_BIND=127.0.0.1`, keeps an existing non-empty key on a re-run, and refuses to wipe a directory that holds a `.env` but no `.git`. That key encrypts every upstream provider key stored in the dashboard, and the compose volume holds the unified key: losing the `.env` or deleting the volume makes those keys unrecoverable. The first-run setup code and the password-reset code appear only in `docker compose logs`, while upstream provider keys are added in the web dashboard. The unified key is the only client authentication the gateway checks, so never expose its port beyond the local machine.

The free-tier model catalog is a monthly snapshot, so `/v1/models` can list models that no configured key actually serves.

**Removal.** With the local-uninstall box ticked, the teardown stops the stack and deletes its data volume (`docker compose down -v`), removes the container image, deletes `~/freellmapi`, and clears the desktop app, its data directory, and the downloaded installer on macOS and Windows. The volume holds every upstream key and the unified key, so tick the box only when that data is expendable; without it, removal drops only DSH-side state.

### Command Code

**Command Code** is a vendor-direct route: no service runs on this machine. Adding it runs one setup step that links and builds the `dsh-enpoi-commandcode-provider` package inside the profile (Node.js 22), then writes the route at `https://api.commandcode.ai`, which DSH speaks through that package's adapter. The vendor refuses generic HTTP clients ("Proxy use detected"), but the package injects the Command Code CLI identity headers itself, so no proxy is required and the legacy `:8899` keypool proxy is not involved.

The route starts with one key identity (`COMMANDCODE_KEY_1`). Manage keys on the **Keys** card of the provider's detail panel: identities rotate in priority order by default, each keeps its own quota and cooldown state, and a key can be tested or its cooldown reset from that card. A `QUOTA` failure appears only when every pooled identity is spent, which is a normal weekly state rather than a routing fault. Only keys stored under the shipped reference are removed with the provider; keys added under other identities stay on the card, and vendor account state and quota live at commandcode.ai and are never touched by removal.

If you used the legacy keypool proxy at `:8899`, migrate instead of re-entering keys: from the profile root run `node packages/enpoi-commandcode-provider/scripts/import-keypool-keys.mjs`. It reads `~/.config/opencode/keypool/pools.json` (or a path given with `--pools`), prints the `pool:` block to place in the route's settings YAML and which key belongs to which identity on the Keys card, and never prints key material. A route still pointed at a loopback keypool keeps working until you switch it: set its base URL to `https://api.commandcode.ai`, add the imported identities, then retire the proxy.

The route's model list comes from the provider package's bundled catalog snapshot — capabilities, context windows, plan badges, and reasoning efforts included — which the direct vendor route resolves without a network call or a `/models` request.

### Claude Code (Meridian)

**Claude Code (Meridian)** is a local proxy that serves your Claude Pro/Max subscription through Anthropic's official Agent SDK as an Anthropic Messages-compatible endpoint at `http://127.0.0.1:3456` (requests go to `/v1/messages`), health `GET /health`, dashboard at `http://127.0.0.1:3456`. It drives the installed `claude` CLI, so billing draws from the subscription's usage windows and no OAuth token is read or replayed. Adding it writes no credential: the proxy is loopback-gated as installed.

The install checks its two prerequisites before writing anything: Node.js 22 or newer with npm, and the `@anthropic-ai/claude-code` CLI installed and signed in to the subscription (`env -u ANTHROPIC_API_KEY claude auth login --claudeai`). That login is a browser flow, and an API-key session does not count: when `auth status` reports anything but `claude.ai`, the install stops and names the login command. Keep `ANTHROPIC_API_KEY` unset for the login. On Linux the install writes `~/.config/systemd/user/meridian.service` and enables it; on macOS it writes `~/Library/LaunchAgents/dev.meridian.proxy.plist` and bootstraps the agent. Both run `node <resolved>/dist/cli.js` rather than the `meridian` bin, whose shebang does not resolve under a service's PATH, and both set `MERIDIAN_HOST=127.0.0.1`, `MERIDIAN_PORT=3456`, `MERIDIAN_PASSTHROUGH=1`, and `MERIDIAN_ENFORCE_MAX_TOKENS=1`, with the npm global bin on `PATH` so the SDK can spawn `claude`. Windows has no supported local install; the refusal names the manual commands.

The model catalog ships inside each Meridian release, so `/v1/models` answers from the build rather than from a live CLI query, while a model id newer than the release still passes through to the SDK. `MERIDIAN_ENFORCE_MAX_TOKENS=1` makes the route's `max_tokens` a hard budget. `x-session-affinity` is optional and matters only to append-only clients: without it, each request runs a fresh SDK session with the history packed into the system prompt. Upgrading is `npm install -g @rynfar/meridian@latest` followed by a service restart; re-running the shipped install does both.

**Reach it from another device.** As installed the proxy binds `127.0.0.1`. To serve the tailnet or the LAN, change `MERIDIAN_HOST` in the unit (or the plist) and reload the service, then add the provider on the other machine and type this machine's address in **Custom instance URL (optional)**. Set `MERIDIAN_API_KEY` when anything other than you can reach the port; clients then send it as an `x-api-key` header. Never bind `0.0.0.0` on a public host.

**Removal.** With the local-uninstall box ticked, the teardown stops and disables `meridian.service` (or boots out the launchd agent), deletes the unit or plist, and removes the macOS logs. It never uninstalls the npm global packages: `@rynfar/meridian` and `@anthropic-ai/claude-code` both stay installed, because the CLI is a shared tool and Meridian may be the only copy — remove them yourself with `npm uninstall -g` when nothing else uses them. `~/.config/meridian` (profiles, settings, pricing) and `~/.cache/meridian` (sessions) are left in place, and the CLI login store in `~/.claude` is never touched. Without the box, removal drops only DSH-side state.

## Select a model

Configured providers appear in the model picker. Selecting a model also makes it the default for new sessions. A session that has already sent a request retains the model recorded in its own log.

To change a provider’s model order, edit it in **Settings → Models**, open **Customized settings**, and drag a model’s three-line handle. You can also focus the handle and press the up or down arrow key. **Apply** keeps the order; **Cancel** discards it. The model picker follows the saved order within that provider.

If a saved default names a provider that was deleted, the composer displays **Select model** and blocks input until another model is selected.

## Advanced configuration

The generated [plugin configuration catalog](../../config-catalog.md) lists every supported field and default for every plugin; [`dsh-llm-pi-ai`](../../config-catalog.md#deepseek-aidsh-llm-pi-ai) is the provider section this page configures. The [`dsh-llm-pi-ai`](../../../packages/llm/llm-pi-ai/README.md) and [`dsh-llm-deepseek`](../../../packages/llm/llm-deepseek/README.md) references own direct `cordis.patch.yml` configuration, catalog resolution, reasoning controls, credentials, and adapter errors.

::: tip Additional settings
The Models page exposes the API key, display name, base URL, API protocol, and each model's id, display name, context window, max output tokens, and input types, plus the reasoning levels of a model on a built-in or custom model API provider. Configure request-compatibility switches, headers, timeouts, and retry policy in `$DSH_HOME/profiles/<profile>/cordis.patch.yml`, the same document the page writes. Edit it directly, or, when the browser runs on the same machine as the server, open it with **Open configuration file** in the Settings header; the adapters re-read it on the next request, so nothing needs a restart. The subsections below cover the fields most gateways need.

For the standard Web UI launch with `dsh web`, `<profile>` is `web`, so the path is `$DSH_HOME/profiles/web/cordis.patch.yml`. If you launch a custom profile, use the name selected at startup instead.
:::

### Image input

In **Settings → Models**, edit the provider, open **Customized settings**, and expand the model's **Model options**. **Input types** occupies its own row below the capacity fields. Select **Image** for a model that accepts images, and save. **Text** starts selected for a new custom model with no inherited image capability. At least one type must remain selected; select Image before clearing Text for an image-only model.

The checkboxes save `input` for pi-ai models and `inputModalities` for the direct DeepSeek adapter. You can also edit the model in `$DSH_HOME/profiles/<profile>/cordis.patch.yml`; for example, this custom pi-ai provider declares one text-only model and one vision model:

These examples show config fields inside a profile patch. A Cordis config override replaces the complete entry config; preserve other providers and fields when editing an existing override.

```yaml
- id: llm-pi-ai
  config:
    providers:
      my-gateway:
        apiKeyEnv: GATEWAY_API_KEY
        api: openai-completions
        baseURL: https://gateway.example/v1
        models:
          - id: legacy-chat
          - id: vision-preview
            input: [text, image]
```

Pi-ai's `input` accepts `text` and `image` and applies to that model alone. An explicit nonempty selection takes priority. An omitted or empty `input` inherits the installed catalog's input types, then the route's `defaultInput`, which defaults to `[text]`. The checkboxes display these inherited values without saving an override when you merely open the row.

DeepSeek treats an omitted `inputModalities` as text-only and rejects an empty list. Clearing Image also removes that model's `imagePixelBudget` and `imageTargetBytes`, because DeepSeek rejects image limits on a text-only model. Set those limits again if you later enable images and need custom limits.

To restore inheritance after editing the checkboxes, remove the model's `input` or `inputModalities` field from `cordis.patch.yml`. **Restore defaults** removes the entire model-catalog override, including other model edits, so use it only when you want to restore the whole catalog.

If every model you entered by hand takes images, set the fallback once on the route instead of on each of them:

```yaml
- id: llm-pi-ai
  config:
    providers:
      vision-gateway:
        apiKeyEnv: GATEWAY_API_KEY
        api: openai-completions
        baseURL: https://vision.example/v1
        defaultInput: [text, image]
        models:
          - id: first-model
          - id: second-model
```

`defaultInput` is a fallback, not an override, and defaults to `[text]`: on a built-in provider it answers only for models its catalog does not describe, so it never removes images from a catalog model that has them. Narrow one of those with that model's own `input`. When a built-in provider has no explicit `models` list, write it under `modelOverrides`, keyed by model id:

```yaml
- id: llm-pi-ai
  config:
    providers:
      anthropic:
        modelOverrides:
          claude-sonnet-4-5:
            input: [text]
```

In pi-ai configuration, every list must name at least one modality except a model's own `input`, where an empty list means the same as omitting it. An unknown modality is refused wherever it is written.

Both fields state a claim about your endpoint rather than checking it. A model that declares images its endpoint does not serve is not caught here; the provider rejects the request instead.

### DeepSeek account models

A signed-in DeepSeek account lists its models from the account service, so the Models page offers no model editor for it. Adjust a single model with `modelOverrides` in `$DSH_HOME/profiles/<profile>/cordis.patch.yml`; the fields match a DeepSeek `models` entry, and unset fields keep the listed values:

```yaml
- id: llm-deepseek-account
  config:
    modelOverrides:
      deepseek-flash:
        contextWindow: 524288
        maxTokens: 131072
```

A model that needs a newer DeepSeek Harness fails with `CLIENT_UPGRADE_REQUIRED`, which names the version to install. The [account provider reference](../../../packages/llm/llm-deepseek-account/README.md) owns the listing, fallback, and gating rules.

### Reasoning effort

The model picker offers an **Effort** menu for a model that declares reasoning levels. A built-in provider's models inherit their levels from the installed catalog, and DeepSeek's models keep the adapter's levels. A model you enter by hand declares none until you add them, so until then the Effort entry does not appear in the menu and the endpoint's own default decides whether the model thinks.

On a built-in or custom model API provider, declare the levels in **Settings → Models**: edit the provider, open **Customized settings**, expand the model's **Model options**, and turn on **Reasoning levels**. The rows start with off, low, medium, and high. Each row pairs a level with the **API value** sent for it, which defaults to the level name; change it only where the model provider's API documentation spells the level differently. Add or delete rows to match what the endpoint supports, keep at least one level besides off, and save. Levels declared for a built-in provider's model replace the ones it inherits. Turning the switch off removes the declaration, and a built-in provider's model then inherits its levels again.

The page writes `reasoningEfforts` in `$DSH_HOME/profiles/<profile>/cordis.patch.yml`, where you can also declare the levels directly:

```yaml
- id: llm-pi-ai
  config:
    providers:
      my-gateway:
        apiKeyEnv: GATEWAY_API_KEY
        api: openai-completions
        baseURL: https://gateway.example/v1
        reasoning: high
        models:
          - id: my-reasoner
            reasoningEfforts:
              off:
              high: high
              max: max
```

Each key is a level the menu offers, and its value is the spelling sent on the wire as `reasoning_effort`, so `max: xhigh` renames a level for a gateway with its own vocabulary. Only `off` may stay empty, because for most endpoints not thinking is the parameter's absence. The route's `reasoning` is the level used while a session has picked none; choosing an effort in the picker saves it, with the model, as the default for new sessions.

An `off` left empty sends nothing, which only stops a model that thinks on request; an `off` given a value sends that value as `reasoning_effort` instead. A model that thinks unless told not to — DeepSeek V4 behind an OpenAI-compatible gateway, for example — needs `compat.thinkingFormat: deepseek`, which makes `off` send `thinking: {type: disabled}` and every other level send `thinking: {type: enabled}` beside the effort:

```yaml
        models:
          - id: deepseek-v4-pro
            compat:
              thinkingFormat: deepseek
            reasoningEfforts:
              off:
              high: high
              max: max
```

A built-in provider's model whose gateway does not reason loses its levels with `reasoningEfforts: false` under `modelOverrides`; selecting an effort for it is then refused as `UNSUPPORTED_REASONING_EFFORT`. DeepSeek's own route needs none of this: its models already offer `off`, `low`, `high`, and `max`, and `llm-deepseek.reasoningEffort` sets the default the picker starts from:

```yaml
- id: llm-deepseek
  config:
    reasoningEffort: max
```

### Request compatibility

A gateway can hold a working key at a reachable address and still refuse every request. pi-ai decides the shape of a request — which role carries the system prompt, which field caps the output, how a thinking level travels — from the endpoint's URL, and an address it does not recognize is addressed as though it were OpenAI itself. Most OpenAI-compatible gateways refuse at least one thing OpenAI accepts.

Two account for most of it. A model that declares reasoning has its system prompt sent as `role: "developer"`, which many gateways reject outright, and the output cap is sent as `max_completion_tokens`, which a server that only knows `max_tokens` refuses. The form has no field for either; correct them on the route in `$DSH_HOME/profiles/<profile>/cordis.patch.yml`:

```yaml
- id: llm-pi-ai
  config:
    providers:
      my-gateway:
        apiKeyEnv: GATEWAY_API_KEY
        api: openai-completions
        baseURL: https://gateway.example/v1
        compat:
          supportsDeveloperRole: false
          maxTokensField: max_tokens
        models:
          - id: my-model
```

A route's `compat` is the default for its models, and a model's own wins field by field, so one model can be corrected without restating the route:

```yaml
        models:
          - id: my-model
          - id: my-reasoner
            compat:
              thinkingFormat: deepseek
```

What neither sets keeps the installed catalog's value for that model, and what the catalog does not describe falls to pi-ai's detection. Give every switch you name a value: a key left empty (`supportsDeveloperRole:`) is refused rather than ignored, because an empty value would erase what the catalog knows while saying nothing in its place. A name no protocol accepts is refused too, and the message lists the ones that are available.

Each switch belongs to the protocols that declare it, so a switch valid on one `api` may be refused on another — the message names what that protocol does offer. Like `input` above, a switch states a claim about your endpoint rather than checking it: setting one your gateway does not actually need simply sends a different request.

Every switch, its accepted values, and the protocols that take it are listed under `PiAiCompatProfile` in the [generated `dsh-llm-pi-ai` configuration reference](../../config-catalog.md#deepseek-aidsh-llm-pi-ai) — which is derived from the source, so it cannot fall behind what the adapter accepts.

## Troubleshooting

- **`MISSING_CREDENTIAL`** — Store the provider key through the Models page or supply the referenced environment variable.
- **`UNKNOWN_MODEL`** — Select a configured model or add the missing model to the custom provider.
- **Fetching available models returns 401** — Check the key. Model discovery calls the OpenAI-compatible `GET /models` endpoint; enter models manually for endpoints that do not provide it.
- **Fetching available models reports neither a `data` array nor a `models` object** — The endpoint's listing is in a format discovery does not read. Enter the models by hand.
- **The gateway refuses every request although the key and URL are right** — Its request shape differs from OpenAI's. Start with `compat.supportsDeveloperRole: false` and `compat.maxTokensField: max_tokens` on the route.
- **Only reasoning models fail** — pi-ai sends their system prompt as the `developer` role, which the gateway rejects. Set `compat.supportsDeveloperRole: false`.
- **The Effort menu does not appear for a model you entered by hand** — It declares no levels. Turn on **Reasoning levels** in the model's **Model options**, or add `reasoningEfforts` to the model in `cordis.patch.yml`.
- **`off` does not stop a DeepSeek model from thinking** — An empty `off` sends no reasoning field at all, and an endpoint that thinks by default keeps thinking. Set `compat.thinkingFormat: deepseek` on the model or the route.
- **A compat switch is refused as having no value** — A key written with nothing after the colon. Give it a value, or remove the key to keep the installed catalog's.
- **An image is refused before sending** — The model declares no image modality. Give a custom provider's model `input: [text, image]`; on DeepSeek's own route, select an image-capable entry from the configured catalog (`deepseek-flash` by default) and confirm that your gateway serves that model with image input.
- **The provider rejects a request carrying an image** — The model declares images its endpoint does not actually serve. Remove `image` from whichever list granted it — the model's `input`, or the route's `defaultInput` — then start a new session: the attached image stays in the session log, so the same request repeats until the session moves off it.
- **A heavy provider's health badge reads Unreachable** — The route was still written. Start the service (or correct, or clear, the **Custom instance URL**) and choose **Check now**; an unreachable instance never blocks the add.
- **A heavy install failed** — No route and no credential were stored. The form shows the failing step's log tail; fix the reported dependency and retry.
- **A heavy provider says it is available after the next restart** — Its settings namespace is not mounted in the running profile. Build the profile and restart the harness, then add the provider.
- **Command Code reports `QUOTA`** — Every pooled key is spent for its window. Add or enable a key on the Keys card, or wait for the reset the error names.
- **Antigravity account sign-in needs a browser** — The OAuth flow waits on a localhost callback. On a headless host, open the printed URL from a machine that can reach that callback.
