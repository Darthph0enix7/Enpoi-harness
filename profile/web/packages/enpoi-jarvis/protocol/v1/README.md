# Jarvis worker protocol v1

Normative wire contract between the Jarvis hub (Go) and the Jarvis harness plugin.
One JSON Schema file per message in `~/dsh-migration/93-jarvis-worker-plugin-spec.md` §6.1/§6.2,
plus `status`, `ack` and `stream.ack`. Everything a message carries is listed here: the Go
types in `hub/jworker/protocol` and the hub-side client are checked against these files.

Rules that are not expressible in JSON Schema and are enforced in code:

- `requestId` is an idempotency key: repeating a request returns the original result.
- `fence` is an attempt identity: the plugin rejects a stale fence (lower than the accepted one).
- A `done` result must state `effects`; the hub will not present an unstated effect as success.
- Stream events are acknowledged with `stream.ack`; the plugin replays everything above `seq`.
- Credentials never travel in a message. The bearer is read from a credential file.

Vectors live in `vectors/` as `{schema, valid, data}` wrappers, the same convention as
`contracts/fixtures/`. `scripts/validate_contracts.py` validates them against these schemas
with a real JSON Schema implementation, and `hub/jworker/protocol` validates the same vectors
against the Go types the hub actually decodes, so schema drift fails the build on both sides.
