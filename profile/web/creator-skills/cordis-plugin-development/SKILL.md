---
name: cordis-plugin-development
description: Develop, configure, debug, or repair a profile plugin in the Enpoi Harness using the real Creator tool surface. Use when the task is writing or changing a plugin under $REPO/profile/web/packages, adding or mounting a profile bundle, changing live settings, registering custom tools/roles/councils, authoring a preset, or operating the opt-in Jarvis plugin. Reads and writes go through cordis_inspect, plugin_manager, settings_describe/settings_mutate, tool_groups, council_register, schedule_*, preset-authoring remotes, and the Jarvis owner remote — never through removed dynamic Cordis mutation tools.
---

# Develop and configure Harness plugins

The harness is a Cordis plugin tree built from TypeScript packages. There is **no** model-facing dynamic-plugin runtime: no `cordis_define`, `cordis_run`, `cordis_stop`, `cordis_undefine`, `cordis_inspect_self`, `cordis_mount`, or `cordis_unmount` exists in this fork. A capability ships as a package under `$REPO/profile/web/packages/<name>` (or an upstream `packages/*` package) composed into a profile bundle or preset row. The Creator changes the harness with the tools listed below, then rebuilds and verifies.

First read `$REPO/docs/creator/00-index.md` and the one topical deep file it names. Code and gates are authoritative; cite `path:line` for behavioral claims.

## The real Creator tool surface

| Tool | What it is | Limits / policy |
| --- | --- | --- |
| `cordis_inspect` | Read-only runtime API and composition discovery. With no `query`, lists Host/Client providers and methods from the Cordis Inspect registry. With `query: { platform: 'host'\|'client', provider, method, input? }`, reads exact declarations, live tool schemas (the `harness` provider), the live Loader Config entries (`Config.listConfigs` on Host), one entry's projected Config JSON Schema, or the running DSH version (`Runtime.getVersion`). | Cannot invoke business Service methods, configure plugins, mutate the runtime, or execute generated code. Client queries need a connected page. |
| `plugin_manager` | Persistent profile plugin/bundle management over the same service as Web controls. Actions: `list_plugins`, `list_bundles`, `set_plugin`, `set_bundle`, `install_bundle`, `remove_bundle`, `list_version_exemptions`, `set_version_exemption`. | Each action requires `danger-full-access` or an approval card; approval does not change the session mode. `installed agent-preset rows are read-only to Plugin Manager`; install scripts need a separate explicit approval. Read the result's `application`/`nextStep`; `restart-required` means tell the operator to restart. |
| `settings_describe` | Read any settings namespace or path from the live profile document (redacted). Omit namespace to list namespaces, revisions, and declared secret slots; pass namespace and optional path, optionally `includeSchema` for the derived form schema/user/base layers. | Every read uses `redactSecrets: true`. A schema-declared secret path reports only `{ redacted: true, secret: true, set }`, never its value. |
| `settings_mutate` | Revision-fenced path edits through the same `settings.mutate` the Settings UI calls: `namespace`, `expectedRevision` from `settings_describe`, and `ops: [{op:'set', path, value}\|{op:'unset', path}]`. Returns the scope summary (namespace, paths, affected sessions/seats), new revision, and redacted read-back. | Policy is **`ask`** by default so the operator sees the summary; requires approval. Credential namespaces/paths and schema-declared secret paths (including ancestors/descendants) are refused. Applies live and persists in the profile patch. |
| `tool_groups` | `list` / `attach` / `detach` for on-demand tool-group families in this session. Durable (`tool-groups/change`) and applied at the next turn boundary. | Presentation only; every member keeps its own permission row and seat guard. Disabled groups cannot attach; seat-restricted groups refuse other seats. |
| `council_register` / `council_list` | Validate and persist one declarative council (`roundtable`/`chorus` or custom seats), or list the registry. | `council_register` writes the shared registry and ships `ask`. Registered councils hot-register one tool per council id. |
| `schedule_create` / `schedule_list` / `schedule_view` / `schedule_edit` | Host-wide automation tasks (scheduled prompt delivered to a target Session). Mounted only on the Creator preset through the `automation` group. | `schedule_create`/`schedule_edit` ship `allow` but guidance requires an explicit operator request. Delete does not retract a queued message; a normal `ask` can stop an unattended run. |
| Custom tools | Operator-authored command tools stored as `enpoi-orchestration.customTools` records; each registers a real `custom_<id>` tool and hot-reloads on settings updates. | Authored in Settings → Dynamic → Skills & tools → Tools, or by `settings_mutate` on `enpoi-orchestration.customTools`. The command runs through the same shell/baseline guard as `bash`; the default policy is `ask`. |
| Role registry | Plugin-owned roles register through `ctx.subagentRoles.register` (lifecycle, not a model tool); operator rows live in `enpoi-orchestration.roles`; `enpoiRoles.list` is the read-only effective-role Remote. Child allowlists live in `permissions.agents.<role>.available`. | A role descriptor carries id/source/persona/label/group/seat/spawnable/`tools.available`, not per-role model/skill/MCP fields. New model-facing role authoring needs code, not a remote mutation. |
| Preset authoring | `agentPresetAuthoring` Remote (`list`, `get`, `create`, `update`, `delete`) and the loopback-fenced `/sidebar/presets` HTTP route/UI. `create` clones a base preset composition byte-for-byte and rewrites only metadata/persona suffix; `update` edits user-preset name/description/suffix; `delete` removes a user preset. | Shipped/built-in presets stay read-only/protected. Writes use the canonical `configEditor` (profile lock, validation, atomic write, reconcile, rollback). This is an owner Remote + Settings UI surface, not a model tool. |
| Jarvis plugin admin | Opt-in `dsh-enpoi-jarvis` plugin. Its owner Remote `enpoiJarvis` exposes `status`, `describe`, `mutate`, `resetPrompt`, `seatGroups`, `seatGroupsSet`, `mcpServers*`, `skills*`, `tools*`, `memory*`, and `credentialRefs`; the Web/TUI Jarvis settings tab drives the same methods. | The plugin is not enabled in the shipped profile. Owned MCP/skills/tools/memory are scoped to the `jarvis` preset; seat group toggles write `enpoi-orchestration.toolGroups.seats.jarvis.groups`. Only the explicit `jarvis_skill_write` helper is model-facing inside Jarvis — the admin CRUD is an owner Remote. |

## Pick the right mutation path

1. **Configuration value already in the profile document** → `settings_describe` then `settings_mutate` with the expected revision. Do not hand-edit `settings.yaml` or `cordis.patch.yml` for a value the settings service owns (sessions, providers, permissions, tool groups, custom tools, personas, chains, catalog rules, power/idle sleep, Jarvis settings).
2. **Installed bundle/plugin enablement or install** → `plugin_manager` (persistent, approval-gated; read `nextStep`; restart when the result says `restart-required`). Do not edit `node_modules`.
3. **New or changed code** → edit the owning package under `$REPO/profile/web/packages/<name>/src` or harness `packages/**`; rebuild the owning artifact; run the gates. A profile plugin bundle is built with `(cd profile/web && HARNESS_ROOT=$PWD/../.. bash build-plugins.sh .)` and its `lib/` + `.bundle-fingerprints.json` commit together.
4. **Composition row** (a new preset row, bundle row, isolate group) → edit the owning profile package's `cordis.patch.yml`, the shipped profile `cordis.patch.yml`, or a bundle's patch, then rebuild/recompose; enable/disable rows through `plugin_manager` where it owns the row. Never edit the generated profile `cordis.yml`.
5. **Preset creation/edit** → use the Settings → Agent Presets authoring surface or the `agentPresetAuthoring` owner Remote; shipped presets are protected and user presets are cloned from a base with the shared persona prefix intact.
6. **Session tool visibility** → `tool_groups` attach/detach for the current session; operator-wide membership/seats/auto-detach live in `enpoi-orchestration.toolGroups` and are edited with `settings_mutate` or the Settings UI.

## Plugin package shape (what actually runs)

- A profile package is a plain TypeScript package in `$REPO/profile/web/packages/<dir>` with `package.json` (`name: dsh-enpoi-*`, `main: lib/index.js`, optional `dsh.bundle.patch`), `src/`, `lib/`, `tests/`, and `tsconfig.json`.
- Cordis plugins export `name`, `inject`, and `apply(ctx, config?)`. Services/effects register on `ctx`; `ctx.effect(...)` owns disposers; `ctx.tools.register(...)` contributes model tools; `ctx.on(...)` listens to events. Follow the package's existing tests and build script.
- Host-plane vs preset-plane is a real boundary: registries (`tools`, `systemPrompt`, agents, sessions, storage, settings, credentials, sandbox/approval, model routes, subagent registry) stay in the Host composition; a preset contributes only per-session tool/persona/compaction rows. A service a preset owns must sit inside an `isolate` realm; a host capability a preset merely consumes stays outside. Never move a host provider into a preset.
- A profile bundle is listed in `$PROFILE/package.json` → `dsh.profile.bundles`; a preset-only plugin is referenced by a row `name` in the preset declaration. `scripts/verify-profile-plugins.ts` fails `pnpm release:preflight` when a profile package is neither mounted nor explicitly classified in `profile/web/plugin-mounts.json` (with a kind and reason).
- Fork removals are enforced: `fork-removals.json` + `scripts/verify-fork-removals.mjs` fail the preflight if a removed package/row/tool returns (currently D57 removes the model-facing `workflow` tool and its UI). Never re-add a removed surface on an upstream merge.
- Client pieces are registered through the package's client entry/slots; validate with the client build/tests (`pnpm typecheck`, relevant `packages/client/*` suites) and `pnpm build:official` as needed.

## Verification gates (quote command + output)

- `pnpm typecheck` — host/client TypeScript programs.
- `pnpm release:preflight` — official build, forced clean compilers, profile-bundle verify, plugin-mount guard, fork-removal guard, catalogs, touched checks.
- `pnpm verify-profile-bundles` / `pnpm verify-profile-plugins` — focused profile bundle/fingerprint and mount checks.
- Profile tests: `cd profile/web && node node_modules/vitest/vitest.mjs run <paths>` (or `pnpm --dir profile/web exec vitest ...`).
- `cd profile/web && HARNESS_ROOT=$PWD/../.. bash build-plugins.sh .` after any profile package source change; commit `lib/*` and `.bundle-fingerprints.json`.
- Never restart the web service from inside a turn; schedule `dsh restart --after-turn` (or use the detached mechanism only from a non-session shell) and tell the operator what still needs a restart.
- Read `$REPO/docs/creator/11-troubleshooting.md` for diagnostics, doctor, and failure tables; keep the affected `docs/creator/` file in the same change.

## Failure checks

| Symptom | Check |
| --- | --- |
| `cordis_inspect` unknown provider/method | Call it with no query first; provider names come from the live directory. Client queries need a connected page. |
| `settings_mutate` returns `settings_conflict` | Re-run `settings_describe`, use the new `revision`; never guess revisions. |
| `settings_mutate` returns `settings_secret_path` | The path is credential material or a schema-declared secret slot; manage it through credentials, not settings. |
| `plugin_manager` says `restart-required` | Read `nextStep`/`restartReason`; tell the operator which restart applies. Do not claim it is live. |
| Tool missing on a seat | Check `tool_groups list` (on-demand detached), capability toggle, seat restriction (`seats`, `unlisted: deny`), child fence, or whether the preset row is mounted. |
| Profile plugin fails to mount | Read startup diagnostic; check bundle is in `dsh.profile.bundles` or a preset row, `dsh.bundle.patch` valid, fingerprint fresh; run `verify-profile-plugins`. |
| Preset row ignores a change | Live preset declarations are inline in `$PROFILE/cordis.patch.yml` (or a user preset under `.agent-presets`); the `presets/` directory in the repo is a non-runtime snapshot. Re-run `standingKeyFor`/dump-config and parity tests. |
