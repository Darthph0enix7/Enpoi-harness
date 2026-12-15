# Jarvis worker protocol v1

Normative wire contract between the Jarvis hub (Go) and the Jarvis harness plugin.
One JSON Schema file per message in `~/dsh-migration/93-jarvis-worker-plugin-spec.md` §6.1/§6.2,
plus `status`, `ack` and `stream.ack`. Everything a message carries is listed here: the Go
types in `hub/jworker/protocol` and the hub-side client are checked against these files.

Rules that are not expressible in JSON Schema and are enforced in code:

- `requestId` is an idempotency key: repeating a request returns the original result.
- `fence` is an attempt identity: the plugin rejects a stale fence (lower than the accepted one).
- A `done` result must state `effects`; the hub will not present an unstated effect as success.
- `tools.refresh` asks the plugin to re-list the hub's MCP tool roster. It is hub-wide
  (`type`, `requestId` only — no `jobId` or `fence`, because the plugin fetches the roster
  before any job is bound) and is answered with an `ack` (`accepted`). The hub sends it
  when its tool roster changes, at least once after the hub listener is serving; the
  plugin also re-lists at every job start. It is a request, not a stream event.
- Stream events are acknowledged with `stream.ack`; the plugin replays everything above `seq`.
- Credentials never travel in a message. The bearer is read from a credential file.
- `seq` is required (integer ≥ 1) on `job.progress` and `job.activity`, because those two
  are the only events whose schema requires a cursor. It is **optional and documented** on
  `job.accepted`, `ask.open`, `ask.closed` and `job.result`: the schemas omit the member, the
  Go types decode it when present (`omitempty`) and a plugin may send it so every stream
  event can be resumed consistently. This is intentional, not schema drift — the schemas are
  left byte-for-byte unchanged; harness-side vendored copies need no change.
- `ask.closed.outcome` is `answered|timeout|expired|cancelled` from the plugin. `changed` is
  additionally tolerated for a superseded ask (the hub's ask router uses that word); it is
  not a new plugin outcome. Allow/deny lives only in `ask.answer`, never here.
- `ask.closed.by` is the answerer when known (`operator|fast-agent|local|hub`) and `plugin`
  when the plugin itself closed the ask (timeout or cancellation).

Vectors live in `vectors/` as `{schema, valid, data}` wrappers, the same convention as
`contracts/fixtures/`. `scripts/validate_contracts.py` validates them against these schemas
with a real JSON Schema implementation, and `hub/jworker/protocol` validates the same vectors
against the Go types the hub actually decodes, so schema drift fails the build on both sides.
