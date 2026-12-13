# Jarvis worker protocol v1

The contract between the Jarvis hub (Go) and the harness plugin `enpoi-jarvis`.
It is transport-minimal on purpose: two loopback endpoints, bearer auth, JSON
messages, and one resumable event stream.

| File | Content |
|---|---|
| [`schema/envelope.schema.json`](schema/envelope.schema.json) | Shared scalar definitions (`protocolVersion`, `requestId`, `jobId`, `fence`, `seq`) |
| [`schema/requests.schema.json`](schema/requests.schema.json) | Hub → plugin requests (`job.submit`, `job.steer`, `job.cancel`, `ask.answer`, `memory.add/confirm/rescind`, `status.get`, `stream.ack`) |
| [`schema/events.schema.json`](schema/events.schema.json) | Plugin → hub events (`job.accepted`, `job.progress`, `job.activity`, `ask.open`, `ask.closed`, `job.result`, `status`) |
| [`schema/stream.schema.json`](schema/stream.schema.json) | WebSocket frames (`stream.hello`, `stream.ready`, `stream.ack`, `stream.event`, `stream.heartbeat`) |
| [`vectors/`](vectors/) | Conformance vectors: `valid/` must validate, `invalid/` must be rejected. `vectors/manifest.json` names the schema for every file. |

Draft: JSON Schema 2020-12. `additionalProperties: false` everywhere, so an
unknown field is a protocol error rather than a silent extension.

## Transport

- Base URL: `http://127.0.0.1:<listen.port>` (default `3291`). Loopback only:
  the listener rejects a non-loopback `Host` and any `Origin` header.
- Unary: `POST /v1/rpc` with one request message; response is
  `{ "ok": true, "result": <value> }` or `{ "ok": false, "error": { "code": string, "message": string, "details"?: object } }`.
- Stream: `GET /v1/events` upgraded to WebSocket (the same bearer). Exactly one
  hub stream is expected; a second connection is refused with
  `stream/busy` so two consumers cannot ack each other's cursor.
- Auth: `Authorization: Bearer <hub bearer>` on every HTTP request and on the
  WebSocket upgrade. The bearer is a credential reference in plugin settings
  (`hub.credential`), resolved per request; it is never stored in config text.
  A missing/unresolvable credential fails closed with `auth/unavailable`.

## Requests, idempotency and fences

- Every request carries `requestId`. The plugin keeps the original response for
  each `(requestId)` for the process lifetime and for 24 h across a restart.
  Repeating the identical request returns the original result; reusing a
  `requestId` with a different body is `protocol/request-conflict`.
- Every job-scoped request carries `jobId` and `fence`. `fence` is the hub's
  retry generation. The plugin records the highest fence per `jobId` and
  rejects a lower one with `protocol/stale-fence`. A higher fence adopts the
  new generation: a running job is cancelled as `interrupted` and the new
  submission is queued.
- `job.submit` is durable before it returns `{ "accepted": true, "jobId": ... }`.
  A restart keeps accepted-but-unstarted jobs; a running job ends
  `interrupted` and the hub re-submits with a new fence.
- Accepted but unknown/expired request ids may be retried safely: the hub is
  the source of truth for its own mapping.

## Events, sequence and resume

- Plugin events carry a strictly increasing `seq` (per plugin process;
  persisted so a restart does not reuse a value).
- The plugin retains unacknowledged events. The hub acks with `stream.ack`
  (`ackSeq`) or the request form; the plugin may then drop `seq <= ackSeq`.
- On reconnect the hub sends `stream.hello` with `cursor` = last acked seq.
  The plugin answers `stream.ready` (`cursor` = last emitted seq) and replays
  retained events with `seq > cursor` in order, then live events. A cursor
  older than the retained window yields `event: stream.gap` semantics: the hub
  calls `status.get` and re-drives jobs it cannot account for.
- Event payloads are self-contained; the hub never needs the request log to
  interpret an event.

## Job lifecycle

```
submit -> accepted -> queued -> running -> result(done|failed|cancelled|budget|interrupted)
```

- One long-lived orchestrator session handles jobs. A submit while it is busy
  is queued; the orchestrator is expected to dispatch substantial or parallel
  work to sub-agents.
- `job.steer` is a correction to the running turn. It is accepted only for the
  job whose turn is active; otherwise `job/not-running`.
- `job.cancel` stops the job's turn and its sub-agents; the terminal event is
  `job.result status=cancelled`.
- `job.result` always follows the terminal `job.accepted` for that job/fence.
  `usage.tokens` is cumulative across the orchestrator and all sub-agents and
  includes cache reads/writes.
- `budget` terminal: a token/wall/tool-call ceiling was hit; the plugin stops
  the work and reports what was done.

## Asks

- `ask.open` carries `kind` (`approval` or `question`), display `text`,
  `options` (`id` + `label`), optional `tool`/`effect`, and `expiresAt`.
- `ask.answer` carries the same `askId`, `jobId`, `fence`, `answeredBy`
  (`operator` or `fast-agent`). Approval answers are exactly `allow-once` or
  `deny`; question answers are `{ answers: [{ id, selected, custom? }] }`.
- First answer wins. A local Web/TUI answer closes the ask with `by=local`;
  a timeout closes approvals as `deny` / questions as `timeout`. A late answer
  after settlement is `ask/already-settled`.
- The plugin never answers its own ask.

## Status

`status.get` returns the same snapshot as the periodic `status` event: plugin
and protocol version, orchestrator session id/state, queued/running jobs, open
asks, active sub-agents, current routes, total usage, last error.

## Memory

- `memory.add` writes a fact to the Jarvis workspace memory store with trust
  label `jarvis-hub`; the response carries the durable `factId`.
- `memory.confirm` commits a tentative fact; `memory.rescind` tombstones it.
  Rescinded facts are never returned by search or injected into context.
- The store is separate from coding memory by default.
