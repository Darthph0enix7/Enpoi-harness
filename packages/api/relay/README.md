---
description: "USB stick relay: standalone device relay, encrypted device link, and PeerClient carrier."
kind: "package-library"
---

# @deepseek-ai/dsh-api-relay

English | [中文](README.zh.md)

## Summary

`dsh-api-relay` is the relay core for the USB stick edition. It provides strict wire codecs and fixed limits, a standalone relay server with owner/node roles, one-time tickets, sign-in, forwarding, and heartbeat, an outbound relay client with reconnect, a signed ephemeral X25519 encrypted link with per-direction AES-256-GCM keys and credit-based streams, and `fetch`/WebSocket carrier functions for `PeerClient`. The relay sees device ids, connection times, and encrypted frame sizes only. The receiving carrier forwards only allow-listed paths to an explicitly supplied local handler or base URL.

## Table of Contents

- [Use this package](#use-this-package)
- [Relay server](#relay-server)
- [Encrypted link](#encrypted-link)
- [Carrier](#carrier)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The package has no Cordis plugin entry and imports no harness service. Start the relay as its own process:

```sh
dsh-relay serve --state /var/lib/dsh-relay/state.json --host 127.0.0.1 --port 8787 --relay-host relay.enpoi.vip
dsh-relay add-owner --state /var/lib/dsh-relay/state.json --device-id <id> --name <name> --public-key <base64url>
dsh-relay list --state /var/lib/dsh-relay/state.json
dsh-relay remove --state /var/lib/dsh-relay/state.json --device-id <id>
```

`serve` accepts `--trust-proxy` to read the client address from `CF-Connecting-IP`; without it the socket address is used. The state file is one JSON document written atomically with mode 0600. Owner additions happen only through `add-owner` or `RelayServer.addOwner`; node additions happen only through a signed-in owner's ticket or `device.add`.

<a id="relay-server"></a>
## Relay server

`RelayServer` exposes `listen()`, `close()`, `addOwner()`, `removeDevice()`, and `devices()`. Sign-in signs `enpoi-relay:v1:<relay host>:<challenge>:<deviceId>` with the device Ed25519 key. A one-time ticket is stored as a SHA-256 hash, expires after 10 minutes, works once, and records the inviting owner. Owners may contact every owner and node; nodes may contact every owner; node-to-node traffic is refused. Any owner may remove any node; removing an owner keeps its invited nodes. Removing a device drops its connection at once and tells peers that exchanged frames with it `peer-offline`; a second connection with the same device key replaces the first. Owner requests carry a `requestId` so parallel requests and unrelated errors do not interfere. Limits: 1 MiB per frame, 8 MiB waiting per device, 64 streams per link, 5 failed sign-ins per minute and address, 10 s to sign in, heartbeat every 20 s, idle end after 60 s, bounded unsigned-in connections, and a pruned failed-sign-in address map. `CF-Connecting-IP` is used only for a valid IP from a loopback socket when `trustProxy` is on. Logs carry ids, times, sizes, and event codes only.

<a id="encrypted-link"></a>
## Encrypted link

`RelayClient` signs in, answers heartbeats, times out a stalled connect, retries `rate-limited` after the failed-sign-in window, and reconnects after 250 ms doubling to 30 s with jitter. `initiateSecureLink` and `acceptSecureLink` exchange fresh X25519 keys signed with the Ed25519 device key over both device ids, both fresh keys, and the role. HKDF-SHA256 over the shared secret and the full handshake yields one AES-256-GCM key per direction; the nonce is a counter. Every encrypted frame carries an 8-byte link id derived from the full handshake and bound into the AAD, so late frames from an old link are ignored and frames arriving with `confirm` are buffered until the link is established. Any gap, repeat, or failed check ends the link. `SecureLink` exposes `open`, `onStream`, `close`, and `closed`; `LinkStream` exposes `header`, `send`, `end`, `cancel`, and `signal`. Credit is reserved when granted, streams complete only when both sides ended, and a lost connection fails every open stream with nothing replayed. `LinkManager` routes relay payloads by link id, replaces a pending responder handshake on a newer hello with a per-peer rate limit, and resolves simultaneous connects by device id.

<a id="carrier"></a>
## Carrier

`createRelayCarrier` returns `fetch` and `webSocket` functions for `PeerClient` over a `SecureLink`. `attachRelayReceiver` forwards only allow-listed paths (default `/api/peer/`, `/api/remote.mux`, `/api/connections/pair/`) to an explicitly supplied local handler or base URL. Absolute URLs, other origins, `..`, encoded traversal, and paths outside the allow-list are refused; hop-by-hop, cookie, host, and forwarded headers are stripped in both directions. WebSocket close codes and reasons travel as a close control frame after pending messages, the local socket pauses above 1 MiB of waiting data, and a cancelled HTTP stream aborts the local handler or fetch through `signal`.

## Model Experience

None, as this package transports encrypted bytes and registers no prompt, schema, or result text.

#### KV Cache effect

No direct invalidation: the package contributes no request tokens and never mutates a request prefix, so provider cache reuse is unaffected.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Approval and model sharing are out of scope.** `grants.ts`, the approval interface, and the model broker are separate work; this package provides only the relay, link, and carrier.
- **The relay is a rendezvous, not a store.** It forwards opaque frames between connected devices and does not queue messages for offline devices; a link attempt to an offline peer fails and the caller retries.
- **Carrier frames are capped at 8 MiB.** The relay frame limit stays 1 MiB; carrier control frames inside the encrypted link stream allow up to 8 MiB so a large WebSocket message fits.
- **The relay trusts its configured host string.** `relayHost` must be set to the public hostname in production; the default derived from the bound address is intended for local tests.
- **The carrier buffers unary HTTP bodies.** `fetch` reads the whole response body before returning; streaming responses are not supported through the carrier.

<a id="dev-note"></a>
### Dev Note

`src/protocol.ts` owns frames, codecs, and limits; `src/server.ts` owns the relay process and state file; `src/link.ts` owns the relay client, handshake, encrypted link, and link manager; `src/carrier.ts` owns the `PeerClient` carrier and receiving side; `src/bin.ts` owns the CLI. Tests live in `tests/`.
