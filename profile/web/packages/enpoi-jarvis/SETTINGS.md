# Jarvis plugin settings

Namespace `jarvis`, rendered by the normal harness settings form (Web and TUI).
Every value is a setting; no provider, model, path or limit is hard-coded in
the implementation. Every field is volatile/live: routes, limits, debug, asks,
guard, effects and the hub credential take effect on the next use; `prompt`,
`roles`, `hub.url`/`hub.mcpUrl` and `browser.url` re-register the preset and
roles in place (the orchestrator session is recycled at the next idle turn);
`enabled`, `workdir`, `listen.port` and visibility reload only this plugin's
Cordis fiber (never the harness).

| Key | Type | Default | Meaning |
|---|---|---|---|
| `enabled` | bool | `true` | Master switch; `false` composes nothing |
| `workdir` | path | `~/jarvis-work` | Jarvis workspace cwd; created on enable |
| `hub.url` | url | `http://127.0.0.1:7700` | Hub base URL (loopback only) |
| `hub.credential` | credential ref | empty | Reference holding the hub bearer; never the token text. Empty falls back to `DSH_JARVIS_HUB_BEARER` |
| `hub.mcpUrl` | url | `http://127.0.0.1:7700/v1/worker-tools` | Hub MCP endpoint (canonical `/v1/worker-tools`); empty derives `<hub.url>/v1/worker-tools` |
| `listen.port` | int | `3291` | Loopback protocol port; `0` asks the OS |
| `browser.url` | url | `http://127.0.0.1:17746/mcp` | Browser gateway MCP endpoint |
| `orchestrator.route` | route | `opencode-go/deepseek-v4.1-flash` | Orchestrator route, or `default` to follow the harness |
| `subagents.route` | route | `inherit` | Sub-agent route, or `inherit` |
| `subagents.roles.<role>` | route | inherit | Advisory per-role override; write `enpoi-orchestration.personas.<role>` until a role-route seam exists |
| `hubRouteOverride` | bool | `true` | Let the hub request a route per job within `allowedRoutes` |
| `allowedRoutes` | list | empty | Routes the hub may request; empty means every harness-visible route |
| `prompt` | text | shipped prompt | `jarvis` preset prompt; editable and resettable by restoring the shipped text |
| `visibility.hideSessions` | bool | `false` | D7; applied when the W66 visibility seam exists |
| `debug` | bool | `true` now, `false` at release | D8; when off no `job.activity` events are emitted |
| `memory.searchOtherStores` | bool | `false` | Reserved for D9; the Jarvis store is separate today |
| `memory.keepOnRemove` | bool | `true` | Keep the memory store when the plugin is disabled/removed |
| `limits.defaultTokens` | int | `0` | Operator default token ceiling (0 = none) |
| `limits.defaultWallMs` | int | `0` | Operator default wall-time ceiling |
| `limits.defaultToolCalls` | int | `0` | Operator default tool-call ceiling |
| `limits.maxTokens` | int | `0` | Ceiling on any per-job token limit (0 = none) |
| `limits.maxWallMs` | int | `0` | Ceiling on wall time |
| `limits.maxToolCalls` | int | `0` | Ceiling on tool calls |
| `limits.maxConcurrentSubagents` | int | `4` | D6/§5; applied when the W66 sub-agent seam exists |
| `asks.timeoutMs` | int | `1800000` | Deadline for forwarded approvals/questions; then deny / no answer |
| `fullAccess` | bool | `true` | Full-access Jarvis preset: new orchestrator sessions are seeded `danger-full-access` + approval `never`, so own tools/shell/files/internal probes raise no local asks; hub-side approvals stay hub decisions and forwarding still works if an ask arises |
| `roles.errand` / `roles.organizer` | text | shipped personas | Plugin-owned role texts; edited live and re-registered in place |
| `effects.readOnlyTools` | list | shipped read-only patterns | Exact or `*` wildcard tool-name patterns treated as side-effect free; any other call reports `effects: unknown` |
| `guard.shellTimeoutMs` | int | `120000` | Shell call deadline in Jarvis sessions; expiry aborts the signal (the shell kills the process) |
| `guard.maxShellCallsPerJob` | int | `16` | Shell calls per job before the stuck guard denies further shell calls (`0` = no cap) |
| `resume.afterRestart` | bool | `false` | `false`: a plugin/harness restart ends an in-flight job `interrupted` (hub resubmits fence+1). `true`: the job is re-queued instead, for a harness that resumes turns in place after restart |

Effective per-job budget: the hub request wins when non-zero, otherwise the
operator default; `limits.max*` clamps both. Tokens are cumulative across the
orchestrator and all sub-agents and include cache reads/writes.

Reset: every field is a normal settings value; clearing a route back to
`default`/`inherit` and restoring the prompt text returns the shipped
behaviour without reinstalling the plugin.
