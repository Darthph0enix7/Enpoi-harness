# W9 cross-peer asks — bounded design and decision brief

Status: **blocked by contract**, fail-closed guard implemented. No peer wire or
API expansion was made.

## Observed (worker-src, two loopback processes)

- Worker A called an operator-configured local Browser MCP route and transported
  a 1x1 PNG byte-exact (attachment CAS bytes and SHA-256 equal the fixture).
- Worker A's only caller-role pairing was `fixtureB`; it created a remote
  session on fixture Peer B, sent an innocuous task, followed it, and returned
  B's result. Calling the inbound-only `hub` alias was refused with an
  actionable diagnostic listing only `fixtureB`.
- Worker A and fixture Peer B used distinct homes, identities, ports, and dummy
  bearers. The seed allow-list copied neither operator pairings nor outbound
  credentials.

## Why interactive remote approval is refused

The current remote-ask path has no end-to-end binding:

1. `enpoi-peer-bridge` `runAsk` calls `client.create` with no job/fence. The
   caller worker's `peerJobBindings` never reaches the remote session. A plain
   fixture peer is not a worker and has no remote job to enforce.
2. The bridge surfaces remote asks through `ctx.approval.request` without
   reading the caller's live job binding, and does not subscribe to
   `jobUpdate`/revoke. `peer_answer` relays a local decision without a
   caller-generation check.
3. `peer_cancel` is a model tool, not an automatic hook on worker revoke.
   There is no synchronous remote revoke proof; a disconnected peer may retain
   a pending ask.
4. A model tool/caller is not an auth principal. The fact that the bridge/model
   can call `peer_answer` cannot authorize the remote effect.

Therefore a late answer after worker revoke/expiry cannot be proven not to
reach the fixture peer.

## Implemented fail-closed guard

- `enpoi-peer-bridge` has `remoteApprovals` (default `true` for ordinary Web).
- Worker overlay sets `remoteApprovals: false`.
- In worker mode, `surfacePending` creates no local approval/question card,
  records only a durable remote-ask notice, and never auto-relays a decision.
- `peer_answer` refuses with `peer/forbidden` before any remote `answer` call.
- `peer_ask` still returns `waiting_approval` with pending remote asks for
  observation; the remote ask is not answerable through this worker.
- Ordinary human/Web pairing behavior and benign paired task/result are
  unchanged.

Process negative: fixture Peer B raised an approval ask from its own policy;
worker A minted no root ask, relayed nothing; revoking A's job left B's ask
pending and B's bash tool unexecuted. Unit test covers the no-card,
no-`peer_answer` guard.

## Smallest secure design (not implemented; needs operator/Jarvis policy)

Option A — extend the existing configured worker-policy/peer job path:

1. Remote pairing declares an independent worker policy and create scope.
2. The caller sends an explicit **remote grant request** as part of the remote
   create/ask: caller job id, caller fence, caller expiry, requested tools,
   and a one-shot ask authorization reference. The remote host applies its own
   admission policy and mints a **remote job/fence**; it returns both tuples in
   create/receipts.
3. The ask receipt binds
   `{callerJob, callerFence, remoteJob, remoteFence, askId, requestId,
   expiresAt}` and a content hash. The caller's local ask, if surfaced, carries
   the same correlation; `peer_answer` must present both the remote ask id and
   the caller generation.
4. At the remote `peer.answer` commit, the remote host compares the remote
   generation and expiry, and the caller adapter compares its own generation.
   A mismatch is `stale-generation`, no effect.
5. Revoke is an async signal to the remote host. The protocol must not claim
   synchronous cancellation. If the caller cannot prove a remote revoke
   acknowledgement before a high-impact answer, it denies; alternatively the
   operator issues an explicit short-lived, per-ask, per-job authority that the
   remote host enforces by expiry.
6. Network partition: pending asks expire at both ends by a bounded deadline;
   an answer that cannot be committed with a live receipt is not treated as
   granted. No retry by assumption.

Option B — deny interactive remote asks from worker mode until Option A or an
operator broker exists. This is the current behavior.

## Rejected designs

- A second control plane or generic outbound command channel.
- Treating the model/tool caller as authenticated principal.
- Assuming every paired laptop is a worker.
- Delivering remote revoke synchronously when only an async signal exists.
- Silently auto-answering or broadening stored remote permissions.
- Copying provider keys into peer/remote config.

## Required future proof (before accepting cross-peer asks)

- Two-host process with independent admission policies and distinct synthetic
  credentials.
- Exact matching and mismatching caller/remote job+fence at answer commit.
- Revoke and expiry while the ask is pending, including a disconnected peer;
  no effect is executed.
- Duplicate/replayed answer, late answer, wrong alias, wrong generation.
- Ordinary Web behavior unchanged with `remoteApprovals: true`.
- No secret in schemas, results, logs, notices, or manifests.
