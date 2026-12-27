---
description: "USB stick access approval: stick cards, owner invites, signed access grants, machine-id hashing, comparison codes, and the owner/stick services."
kind: "package-reference"
---

# @deepseek-ai/dsh-api-stick-access

English | [中文](README.zh.md)

## Summary

Approve a USB stick's PC for remote access without giving the stick session access to the owner device. The owner registers a stick from its card, sees one pending request per stick with a short comparison code, and signs a grant bound to the stick and the PC's hashed machine id. The stick verifies the grant in memory, attaches its relay receiver only while the grant is valid, and never stores the grant on disk. Revoking deletes the grant, tells the stick, closes the link, and removes the pair entry.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount the owner service on the owner device and construct `StickAccessClient` on the stick.

### When to choose it

Choose this package when a USB stick must ask an owner device for access to the PC it is plugged into. It is not a general pairing replacement: normal device pairs keep their existing credentials and session access.

### Minimal configuration

```yaml
- id: stick-access
  plugin: "@deepseek-ai/dsh-api-stick-access"
  config:
    relayUrl: wss://relay.enpoi.vip
    storeDir: ~/.dsh/stick-access
```

| Field | Default | Meaning |
|---|---|---|
| `relayUrl` | omitted | Relay WebSocket URL; omitted keeps the relay stopped. |
| `storeDir` | `$DSH_HOME/stick-access` | Directory for sticks and grants. |
| `connectionsDir` | `$DSH_HOME/connections` | Connections state directory. |
| `identityPath` | `$DSH_HOME/connections/identity.json` | Owner identity document. |
| `pairsDir` | `<connectionsDir>/pairs` | Pair entries directory. |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-api-stick-access) is the exhaustive source for every accepted field.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`card.ts` owns the strict `enpoi-stick:v1:`, `enpoi-stick-owner:v1:`, and `enpoi-stick-invite:v1:` codecs. `grant.ts` owns the canonical domain-separated grant encoding, Ed25519 signing, verification, and the atomic 0600 grant store. `machine-id.ts` reads the OS machine id with a bounded timeout and hashes it with the stick id. `code.ts` derives the comparison code from the link id and machine id. `access-protocol.ts` owns the `access` stream header and newline-delimited answers. `owner.ts` runs the relay client and link manager, accepts only the `access` stream kind, keeps one pending request per stick, and manages grants and expiry. `stick.ts` imports the invite, opens the `access` stream, verifies grants in memory, and attaches the relay receiver only while a valid grant names the owner device.

| File | Responsibility |
|---|---|
| `src/card.ts` | Stick, owner, and invite codecs. |
| `src/grant.ts` | Signed grants and the owner grant store. |
| `src/machine-id.ts` | OS machine id read and stick-bound hash. |
| `src/code.ts` | Comparison code derivation. |
| `src/access-protocol.ts` | `access` stream header and answer codec. |
| `src/owner.ts` | Owner-side relay, pending requests, grants, revoke, block. |
| `src/stick.ts` | Stick-side invite import, grant verification, receiver lifecycle. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Relay package](../relay/README.md) — relay server, encrypted link, and carrier.
- [Peer package](../peer/README.md) — pairing store and device-to-device API.

-----

<a id="model-experience"></a>
## Model Experience

None, as this package only approves USB stick access and registers no prompt, schema, or result text.

#### KV Cache effect

No direct effect.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Model sharing is not implemented.** Grants reserve the `models` field and scope, but only `access` grants are issued.
- **The machine id is a statement by the PC.** A manipulated PC can report a false id; the stick password remains the protection against that.
- **The owner service does not open carrier requests itself.** It exposes `linkToStick` for the caller that reaches the PC; the carrier caller is separate work.
- **A stick pair entry is removed only when no grant for that stick remains.** Other PCs approved for the same stick keep their pair entry and grant.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Tests use a real `RelayServer` and real encrypted links on loopback with short timings. `packages/api/peer/tests/stick-pair.spec.ts` covers the credential-free stick pair entry and the best-effort sealed `/revoke` caller.

</details>
