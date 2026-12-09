# Native remote execution (`peer.exec.*`)

Mode A of the peer-to-peer vision: a paired device's agent can use another
device's **terminal, filesystem, and OS facts as if they were local** — build,
test, inspect, and diagnose across machines — without turning the session API
into a generic shell passthrough. This is a separate, explicitly-policied host
surface; the session share (`peer.*`) is unchanged.

## What a device serves

Every harness host that loads `@deepseek-ai/dsh-api-peer` also mounts
`PeerExecService` (wire namespace `peer.exec`). It exposes:

| Method | Purpose |
| --- | --- |
| `peer.exec.handshake` | Caller's resolved policy: mode, workspace roots, output/timeout caps, host facts. |
| `peer.exec.run` | **Streamed** command: `started`, `stdout`/`stderr` chunks, then one `exit` frame. Cancellable; timeouts; byte cap with a truncation marker. |
| `peer.exec.exec` | Buffered convenience (same policy/approval/audit) for callers that do not need streaming. |
| `peer.exec.fsRead` | Byte-range read; UTF-8 or binary-safe `base64`; reports size/truncation. |
| `peer.exec.fsWrite` | Write text or base64 bytes; mode; optional parent creation. |
| `peer.exec.fsList` / `fsStat` | Bounded directory listing, no-follow stat. |
| `peer.exec.fsGlob` | Recursive glob (`*`, `**`, `?`) under a workspace directory. |
| `peer.exec.fsGrep` | Search with `ripgrep` when present on the peer, otherwise a bounded JS walk. |
| `peer.exec.sysinfo` | OS/arch/release, shell, `PATH`, which common tools and package managers exist, harness/Node version, CPU/memory, home/user. |
| `peer.exec.answer` | Answer a forwarded `ask` (only when the pair sets `forwardAsk: true`). |

The caller bridge (`dsh-enpoi-peer-bridge`) registers model-facing tools:
`peer_exec`, `peer_fs_read`, `peer_fs_write`, `peer_fs_list`, `peer_fs_stat`,
`peer_fs_grep`, and `peer_sysinfo`. They take `device` (the pairing alias) and
ride the same credential, seal, and endpoint failover as the session tools.

## Pairing policy (data-driven)

Add an optional `exec` block to the pairing entry on the **serving** device
(the device whose terminal/files are used):

```yaml
pairings:
  - alias: server
    peer: mainpc
    exposure: answer-only
    inboundToken: …            # or tokenHash / symmetric pair
    create: { freshOnly: true }
    exec:
      mode: ask                # off | ask | allow — default ask
      workspaceRoots:            # absolute; empty/absent = home directory
        - /home/adam/projects
        - /data
      denyPatterns:              # substring, or /regex/flags
        - "/\\bsystemctl\\s+disable/"
        - "rm -rf /data/prod"
      allowedTools: []           # optional argv[0] allowlist; empty = any
      forwardAsk: false          # let the calling agent answer asks too
      maxOutputBytes: 1048576
      maxTimeoutMs: 120000
```

A user-owned symmetric pair carries no `exec` block and therefore defaults to
**`ask`**. Unknown keys and wrong types fail host load rather than silently
widening native access.

### Modes

- **`off`** — `run` and `fsWrite` are refused (`peer/forbidden`,
  `reason: exec-off`). Read-only `fs*` and `sysinfo` remain available so a
  caller can inspect the device and decide whether to ask the owner to enable
  execution.
- **`ask`** (default) — each command and write raises an approval on the
  **target** device through the normal approval waterfall: the host provides
  `peerExecApproval`, which raises a standard `approval/request` on an attached
  Agent's scope so the ordinary client approval card appears without inventing
  a turn. A human confirms in their own UI. If the pair sets `forwardAsk: true`,
  a `run` stream emits an `{type:'ask'}` frame and parks until
  `peer.exec.answer(askId, …)`; this lets the calling agent decide. Without an
  attached session or answerer the call **fails closed**
  (`approval-unavailable`).
- **`allow`** — no prompt. Still subject to roots, deny list, tool allowlist,
  and audit.

### Workspace-root allowlist

Every path is resolved with `fs.realpath` (the target, or its nearest existing
ancestor for a create) and proven inside a real `workspaceRoots` entry, so a
symlink inside a root cannot escape it and `..` traversal cannot either.
Relative paths resolve against the first root. Commands' `cwd` is held to the
same rule. The default root is the target's home directory; production pairs
should narrow it to real workspace paths.

### Deny list

The harness fork had **no reusable bash danger classifier** (searched
`tool-bash`, `bash-local`, `permission-presets`: none expose command
classification). `remote-exec/policy.ts` therefore ships a built-in table for
catastrophic effects that escape a workspace root (recursive delete of `/` or
`~`, `mkfs`/`wipefs`, `dd`/redirect to block devices, power state changes, fork
bombs, recursive chmod/chown on a system root, `curl | sh`), plus the pair's
`denyPatterns`. Custom patterns are literal substrings unless written
`/pattern/flags`. This is **defence in depth, not a sandbox**.

## Remote-connection gate

`peer.exec.*` calls the same `remoteAllowed` gate as the session API: when the
**Remote connection** switch is off, a remote call is refused
(`reason: remote-connection-off`). Lane b hardens the transport; this service
only reuses the check.

## Audit

Every run and write, plus every denied/blocked attempt, appends one JSON line
to `$DSH_HOME/connections/exec-audit.jsonl`:

```json
{"at":1730000000000,"kind":"exec","caller":"mainpc","alias":"server","command":"pnpm test","cwd":"/home/adam/proj","outcome":"ok","exitCode":0,"durationMs":4200,"stdoutBytes":8123,"stderrBytes":0,"policy":"ask"}
```

The log is bounded: once the next line would exceed the budget (default 2 MiB)
it rotates to `exec-audit.jsonl.1`, so at most two files exist. File contents
and stdin are **never** recorded.

## Security model (summary)

1. **Pairing token** authenticates every call on the same document and
   re-key grace window the session API uses. A bearer selects the pair; a
   forwarded alias only disambiguates.
2. **Remote switch** gates all device-to-device traffic.
3. **Per-pair policy** (`off`/`ask`/`allow`) is the primary user control.
4. **Workspace roots** bound every path; **deny list** blocks catastrophic
   commands; **tool allowlist** optionally narrows `argv[0]`.
5. **Approvals** default to a human on the target; forwarded asks can be
   answered by the calling agent only when the pair opts in.
6. **Audit** makes every action attributable to a caller device.
7. **Output caps** bound cost; oversized output is truncated with a marker.

This surface grants real native capability. Treat `allow` as equivalent to
giving the paired device's owner a shell: only pair devices you trust, keep
`workspaceRoots` narrow, and prefer `ask`.

## Limitations

- A TTY is not allocated; interactive/full-screen programs are unsupported.
  Use non-interactive commands.
- `ask` writes require the host approval seam; forwarded asks are only exposed
  on the streamed `run` path (a buffered write cannot stream an ask back).
- Windows code paths exist (shell selection, path checks) but are exercised on
  Linux/macOS first.
- The audit is policy evidence, not tamper-proof storage.

## Human approval of a remote ask

An exec/fs-write ask raised on a device with no open Session is shown by the
frame-wide pending-ask card (see `peer-engagement.md`, "W40"). It names the
calling device and the command or path and offers Allow once / Deny; answering
settles the same `approval/request` waterfall the local cards use, so the first
answer wins across every open window. The `reason` string built by
`installExecApprovalSeam` is what the card displays.
