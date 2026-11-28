---
description: "Enpoi fork host half of the browser terminal surfaces: the fenced PTY JSON API and its one WebSocket upgrade."
kind: "package-reference"
---

# @deepseek-ai/dsh-host-enpoi-terminal

## Summary

Fork-only host half of the browser terminals the Enpoi operator asked for: the right sidebar's `terminal` page and the collapsible bottom dock (both in [`@deepseek-ai/dsh-client-ui-brand-enpoi`](../../client/ui-brand-enpoi/README.md)) share one PTY registry behind two fenced endpoints.

## Table of Contents

- [Routes](#routes)
- [Process lifetime](#process-lifetime)
- [Configuration](#configuration)
- [Composition](#composition)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

## Routes

| Route | Wire | Behavior |
|---|---|---|
| `POST /enpoi-terminal/api/open` | `{ key, sessionId, cwd?, cols?, rows? }` | Spawns the login shell under a PTY, or reuses the live process already behind `key`. Validates `cwd` (absolute existing directory; the process cwd otherwise). Enforces the per-session cap. |
| `POST /enpoi-terminal/api/close` | `{ key }` | Kills the process and forgets it. |
| `POST /enpoi-terminal/api/list` | `{ sessionId? }` | Live (and recently exited) keys. |
| `GET /enpoi-terminal/ws?key=…` (upgrade) | server `{t:'data'\|'exit'\|'error'\|'pong'}`; client `{t:'input'\|'resize'\|'kill'\|'ping'}` | Streams output, accepts input/resize/kill, answers the browser's keepalive `ping` with `pong` at the socket layer, and replays the bounded transcript to a reattaching socket. |

Every route passes `connection.requestRejection` first — the same browser trust fence as the rest of the composition.

The per-session cap refusal renders in the host locale — `DSH_LOCALE`, then `LC_ALL`/`LC_MESSAGES`/`LANG`, falling back to `en` — with the zh/en dictionaries in [`src/locales.ts`](src/locales.ts).

## Process lifetime

One `node-pty` process per `${sessionId}:${tabId}` key (`@deepseek-ai/dsh-client-ui-brand-enpoi` mints the tab ids). A process survives socket disconnects for the disconnect grace (default 90 s), so a page reload reattaches to the same shell; the last detach starts the grace, explicit closes kill immediately, and plugin teardown kills everything. Output is retained in a bounded in-memory transcript (default 512 KiB). The browser sends an application `ping` on an idle socket because browser script cannot send a WebSocket control Ping; the host answers `pong`, so intermediaries see traffic without touching the PTY.

## Configuration

The plugin row takes a validated `Config`; every field defaults to the shipped value, so an omitted config behaves exactly as before. Wire constants stay frozen: `MAX_BODY_BYTES` (request bodies) and the 4404 unknown-key close code are protocol surface, not config.

| Field | Default | Effect |
|---|---|---|
| `maxPerSession` | `8` | Concurrent terminals per conversation; a further `open` is refused with `session-limit`. |
| `disconnectGraceMs` | `90000` | How long a process outlives its last attached socket. |
| `transcriptLimitBytes` | `524288` | Replay transcript bound per terminal; the head is dropped past it. |
| `shell` | `$SHELL` then `/bin/bash` (`COMSPEC`/`powershell.exe` on Windows) | Login shell spawned for every terminal. |

## Composition

This package is **no longer mounted** by the Enpoi composition. The browser terminals
(including the bottom dock, ported into `@deepseek-ai/dsh-client-ui-sidebar-terminal`)
now run on `@deepseek-ai/dsh-api-terminal-controller`, which adds process/screen
recovery across reloads, Agent-shared terminals and sandbox-aware shells. The
source is retained only until the fork transport is retired from the workspace.

## Model Experience

### Browser terminal transport

#### What the model sees

Nothing. The package serves the browser terminal's fenced PTY JSON API (for example `POST /enpoi-terminal/api/open`) and its WebSocket upgrade; it registers no tool, prompt section, message, or Session event, and terminal input and output never enter a model request.

#### Token effect

None; this package neither assembles nor sends a provider request.

#### KV Cache effect

None; it contributes no prompt or tool-definition text.

## Known Limitations and Deferred Work

- Sessions are process-local: they do not survive a harness restart.
- The replay transcript is bounded (`transcriptLimitBytes`, default 512 KiB) and drops the head, so a late reattach can miss earlier output.
- The dock and the sidebar page keep separate terminal tabs (one registry, two surfaces); moving a tab between surfaces is deferred.
- Routes rely on the composition's browser `connection` trust fence; the package adds no per-session authorization beyond that fence.

### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
