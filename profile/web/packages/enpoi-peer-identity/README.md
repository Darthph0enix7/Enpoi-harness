# dsh-enpoi-peer-identity

Read-only `peerProfileIdentity` seam for `peer.ready` / `peer.create`
attestation. It hashes the effective session preset, the actual scoped tool
schemas and the harness release, and fails closed (returns `undefined`) when a
session, preset, tool registry or schema name is missing.

It installs no tool/route/budget veto. The restricted worker keeps using
`enpoi-job-guard`; this package exists so full-permission workers can report
readiness without importing job enforcement.

## Legacy wire summary (unchanged)

`ctx.get('peerProfileIdentity')` still satisfies the narrow wire contract:

- `describe(sessionId)` → `{ hash, presetId, toolNames, configDigest }`, or
  `undefined` when the effective session cannot be attested. This is the value
  the peer host puts in `PeerProfileSummary`.

`describe()` reads **only** the live session, preset and tool registry plus the
mount-time config. It never reads settings or MCP state, so ordinary settings
editing (and process-scoped revision resets after a restart) cannot turn an
accepted idempotent `peer.create` replay into `profile-identity-changed`. The
hash and `configDigest` are byte-for-byte the pre-detail formula, including an
explicit `Config.settingsRevision` override.

## Internal detail for central W10 wiring

Use `providesIdentityDetail(service)` before calling the additive methods:

```ts
if (providesIdentityDetail(service)) {
  const detail = service.describeDetail(sessionId)
  if (detail.status === 'verified') {
    // detail.hash / configDigest / presetId / toolNames  → legacy summary facts
    // detail.effectiveSurfaceDigest → distinct diagnostic surface digest
    // detail.composition            → { status, id?, release, bundles? }
    // detail.toolNames              → exact local names (bound before publishing)
    // detail.mcp                    → observed + configured/usable/state
    // detail.settings               → revision + source + namespaces + scope
  }
  // otherwise detail.reason is one of: no-live-session, tools-unavailable,
  // tool-scope-unavailable, tool-schema-invalid, preset-unavailable.

  // Cold/unbound readiness: composition facts only, never a verified session.
  const composition = service.describeComposition() // status: 'composition-only'
}
```

Semantics:

- **No fabrication.** A missing optional collaborator is reported as
  `{ status: 'unavailable', reason }`; its value is never guessed.
- **Diagnostic surface digest.** `effectiveSurfaceDigest` is separate from the
  legacy `hash`. It folds the legacy facts, tool-schema digest, composition,
  configured/observed MCP names and the settings revision. It may move when
  settings change; the legacy hash does not.
- **Composition.** `composition.id` comes from `Config.compositionId` or the
  launcher `profileContext.name`; `release` from `Config.harnessVersion` or the
  installed runtime. `describeComposition()` never reads tools, settings or
  MCP and never claims `verified`.
- **MCP surface.** `observed` namespaces are inferred from the documented
  `mcp__<serverName>__<tool>` names in the effective tool set. `configured`
  comes from `ctx.mcpManager.list()`, which reads state without mounting,
  probing, or restarting a server. `usable` and `state` are converted from the
  manager's exported status union; raw `lastError`, endpoints, headers, args
  and env are never copied.
- **Settings revision.** When `Config.settingsRevision` is set it is used
  verbatim with `scope: { kind: 'configured-override' }`. Otherwise the native
  settings provider is read under `redactSecrets`, optionally restricted to
  `Config.settingsNamespace`; the revision is a SHA-256 of the sorted
  `{ ns, revision }` pairs. Its `scope` states that only live-editable
  namespaces are counted, counters are monotonic per process, and they reset on
  restart. No values, secret slots, endpoints or credentials are carried.
- **Raw schemas stay local.** The detail exposes only exact local `toolNames`.
  Central publishes `toPeerIdentityWireView(detail)` (or
  `PeerIdentityWireResult`), which contains hashes plus names bounded by
  `PEER_IDENTITY_LIMITS`; normalized schemas never enter the publishable view.
- **Wire preparation.** Status conversion, explicit truncation flags, and the
  default data limits are exported for the later W10 wire. This package does
  not edit the wire, host, build, or overlay.
