# dsh-enpoi-power

In-process light sleep for the Enpoi Harness Web Host. The Host stays alive and listening; after an idle window it pauses background work and releases reclaimable memory, then wakes on the first request.

## Settings namespace `power`

| Field | Default | Meaning |
|---|---|---|
| `idleSleep.enabled` | `true` | Enter light sleep after the idle window. |
| `idleSleep.idleMinutes` | `10` | Idle minutes before light sleep (minimum 1). |
| `deepSleep` | `false` | Reserved for process exit with socket activation; off. |

## Behaviour

Light sleep starts only when no turn is running, no background job is running or stopping, no pending Jarvis job or ask exists, no scheduled delivery falls inside the idle window, and no WebSocket client remains connected. The Jarvis hub's persistent event stream does not count as activity: only a Jarvis protocol request or job wakes the Host.

On sleep the plugin emits `power/sleep`, which pauses the provider-catalog sync and update-check schedules, skips capability MCP probes, closes idle MCP connections, unloads the embedding sidecar, clears diagnostic run caches and client module response caches, and runs a best-effort V8 GC. On any HTTP/WS request, peer call, Jarvis request, session turn event, or explicit `power/activity`, it emits `power/wake` synchronously and re-arms the idle timer. Wake latency is bounded by the request handler itself; resumed work (catalog sync, MCP reconnect) runs in the background.

`ctx.power` exposes `status()`, `noteActivity(source)`, `wake(reason)`, `sleepIfIdle()`, and `registerBlocker(name, fn)`.
