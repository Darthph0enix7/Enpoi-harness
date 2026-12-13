---
description: "Scoped MCP mounts that stay alive only for matching sessions, plus per-call HTTP headers resolved from live session metadata and credential references."
kind: "package-reference"
---

# @deepseek-ai/dsh-mcp-scopes

English | [中文](README.zh.md)

## Summary

A worker plugin can mount an MCP server only while a session matching its scope is alive, and can attach headers to each outbound call from that session's metadata (`jobId`, `fence`, tags, preset). Header values name a credential reference instead of a secret, so nothing sensitive enters plugin Config, a tool schema, the session log, or error text.

`ctx.mcpScopes` supplies `ctx.mcpHeaderProvider`, the transport's existing per-request header seam.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

```ts
ctx.effect(() => ctx.mcpScopes.mountScoped({
  id: 'jarvis-hub',
  name: 'jarvis-hub',
  entry: { transport: 'streamable-http', url: 'http://127.0.0.1:7700/mcp' },
  match: session => session.workspace === jarvisWorkspaceId,
  headers: session => ({ 'x-job-id': sessionIdJob(session), authorization: { credential: 'cred:jarvis-hub' } }),
}))
```

`registerHeaders` contributes headers without owning a mount. Both return disposers.

### When to choose it

Choose it for workers whose credentials and job identity change per call, or whose MCP server must exist only while their sessions do.

### When not to use it

Do not use it for static credentials; configure `headers` with a `${credential:…}` template on the manager entry instead. Tool visibility is server-wide while mounted, so do not rely on scope to hide tools from other live sessions.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

- One service supplies `mcpHeaderProvider`; the Streamable HTTP transport calls it for every request, including SSE and DELETE.
- Credential references resolve per call through `ctx.credentials`; a missing reference drops that header.
- `mountScoped` mounts through `ctx.mcpManager.register` when at least one matching session exists and unmounts when none remain.
- Scope views carry id, cwd, workspace id, preset, tags, and origin.

-----

<a id="further-exploration"></a>
## Further Exploration

- [MCP group](../README.md) — the manager and client this seam plugs into.
- [Worker harness seams](../../../dsh-migration/94-worker-harness-seams.md) — the lane contract.

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

A mounted server's tools are visible to every live agent, not only matching sessions. Hide tools per role or use one server name per isolated scope when that matters.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The transport already resolves `ctx.mcpHeaderProvider` per request; this package only aggregates providers. It never stores resolved values.

</details>
