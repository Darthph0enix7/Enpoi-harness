# Peer and sync compatibility

English | [中文](peer-compat.zh.md)

Device-to-device pairing and selective sync negotiate **three independent
numbers**. The release string is for display only and never decides whether a
call is allowed.

| Number | Where it lives | Meaning |
| --- | --- | --- |
| `wire` / `minWire` | `packages/api/peer/src/connections/sync/formats.ts` | Peer request protocol. `wire` is what this build writes; `minWire` is the oldest it accepts. |
| per-category `v` / `min` | `SYNC_FORMAT_VERSIONS` in the same module | Value format one sync category writes (`v`) and the oldest it can decode (`min`). Every category is declared in that one table. |
| release | `HARNESS_VERSION` (`packages/api/peer/src/version.ts`) | Package version string shown in the UI. Never used for negotiation. |

## Descriptor exchange

Pairing and sync payloads carry an optional `compat` descriptor:

```ts
{ wire, minWire, formats: { [category]: { v, min } }, release }
```

It travels in:

- the sealed `/api/connections/pair/verify` response,
- every sealed `/api/connections/pair/*` control body,
- `syncManifest` responses and `syncPull` / `syncPush` requests.

The peer's last descriptor is stored beside the pair entry
(`invites.json → meta[deviceId].peerCompat`) and in that pair's sync state.
`pair/list` exposes its release as `peerRelease` and the negotiated verdict as
`compat`.

## Negotiation rules

- Whole-pair wire: incompatible when `peer.wire < minWire` or `wire < peer.minWire`.
  Pairing, online state, and last-seen still work; sync and peer calls are
  refused with `peer/version-incompatible` and a human message.
- Category: `effective = min(mine.v, theirs.v)`.
  - `effective` below either side's `min` → the category is
    `paused-incompatible` and the reason names which device must update.
  - A peer that does not list a category is treated as not supporting it; that
    category is never sent.
  - Other categories keep syncing.
- A peer newer than this build yields `degraded`: both sides use the highest
  version this build can still read.
- No descriptor means a legacy peer (`wire: 1`, every category `v: 1, min: 1`),
  which keeps 2.8–2.13 devices working unchanged.

## Codec rules

`SYNC_CODECS[category].encode(value, targetVersion)` writes the shape a peer can
read; `decode(value, fromVersion)` turns a peer value into this build's shape.
Version 1 is identity.

When bumping a category:

1. Increment `v` in `SYNC_FORMAT_VERSIONS`.
2. Add an encode branch down to every still-supported version. Drop only fields
   that the target version did not understand; fields dropped for an older peer
   stay preserved locally because the local baseline is written from the full
   value.
3. Raise `min` only for a genuinely unreadable old shape. That pauses the
   category on older peers instead of sending something they cannot parse.

Incoming values are validated against the local category format *before*
`settings.mutate`. Undecodable or invalid items are quarantined in the pair's
sync state with a reason and counted in `sync.status`; they are never applied
and never stop the engine. Unknown fields on an otherwise valid item are kept
through the settings write, so they round-trip without hash ping-pong.
