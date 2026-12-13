# 21 — The Jarvis worker plugin

`dsh-enpoi-jarvis` turns the operator's normal harness into Jarvis's worker.
It replaces the separate `~/.dsh-worker` composition once live acceptance
passes; the old worker stays untouched until the operator deletes it.

The binding product decisions are in
`/home/adam/dsh-migration/93-jarvis-worker-plugin-spec.md` (D1–D15). The hub
side plan is `~/Jarvis_V2/docs/design/WORKER_PLUGIN.md`, and the shared wire
contract is described in
`/home/adam/dsh-migration/95-jarvis-worker-protocol-v1.md`.

## What it is

A profile plugin, not a second harness. Inside the operator's harness it adds:

- the `Jarvis` workspace at `~/jarvis-work`;
- the `jarvis` agent preset, with a Jarvis prompt the operator can edit in
  Settings → Jarvis and reset to the shipped text;
- the `errand` and `organizer` roles;
- the `jarvis-hub` and browser-gateway MCP mounts (hub tools get the job id and
  fence headers per call);
- a loopback protocol endpoint (`/v1/rpc`, `/v1/events`) for the hub;
- one long-lived orchestrator session that receives jobs as queued prompts;
- approval/question forwarding, per-job budgets, progress/activity/result
  projection and a Jarvis-owned memory store.

Removing the plugin disposes all of it. The memory store is kept by default.

## Not enabled by default

The package ships built (`lib/index.js` plus the bundle fingerprint) but the
profile does not compose it. To enable:

```yaml
- insert:
    - id: enpoi-jarvis
      name: 'dsh-enpoi-jarvis'
```

Set `jarvis.hub.credential` to a credential reference for the hub bearer (or
export `DSH_JARVIS_HUB_BEARER` for pairing). Every setting is documented in
[`profile/web/packages/enpoi-jarvis/SETTINGS.md`](../../../profile/web/packages/enpoi-jarvis/SETTINGS.md).

## Model and role behaviour

The orchestrator follows `orchestrator.route` (default
`opencode-go/deepseek-v4.1-flash` for testing) or the harness default when set
to `default`. Sub-agents inherit by default; per-role overrides are settings.
The hub can request a per-job route only within `allowedRoutes` when
`hubRouteOverride` is on.

The orchestrator does the reasoning itself and dispatches sub-agents for
substantial or parallel work. It chooses among `errand` (browser/devices),
`organizer` (calendar, Tasks, rules, automations), `librarian` (research) and
the harness roles `fixer`, `explorer`, `designer`.

## Memory

The Jarvis store is separate from coding memory by default
(`$DSH_HOME/jarvis/memory.db`). The hub adds, confirms and rescinds facts over
the protocol; hub facts carry trust `jarvis-hub`, and a rescinded fact is never
returned.

## Restart and update

`job.submit` is durable before it is acknowledged. After a planned restart,
accepted-but-unstarted jobs survive and resume; a running job ends
`interrupted` and the hub re-submits with a new fence. Open asks close.

## Verification

The plugin test suite is a fake hub against the real endpoint with a scripted
executor:

```sh
cd profile/web
../../node_modules/.bin/vitest run packages/enpoi-jarvis/tests --config vitest.config.ts
```

It covers the automatable acceptance steps (§11 1, 2, 4, 5, 6, 7): registration
surfaces (protocol/core unit level), model changes on the next job, both ask
answers, two jobs with cancel, the budget terminal and restart/stale-fence
resume. Step 3 (the live RWTH feed → Google calendar task) is a live acceptance
test with the real hub and operator.

## Harness seams

The plugin consumes the generic seams lane W66 added: `ctx.subagentRoles`
(roles), `ctx.workspaceRegistry.createOwned` (owned/tagged/hidden workspace),
`ctx.mcpScopes.registerHeaders` (per-call job/fence headers and credential
references), `ctx.sessionBudgets` (hard tree budgets), `ctx.contextScopes`
(scoped v2 engine) and `ctx.hostStatus` (doctor/status row). Each has a
capability check, so the plugin also loads on an older 2.43 composition.

Two items are still not seams: a global sub-agent concurrency cap (the harness
limit applies) and a per-job route override beyond the orchestrator route
(`hubRouteOverride`/`allowedRoutes`/per-role routes are read but fully enforced
only once a route seam exists).
