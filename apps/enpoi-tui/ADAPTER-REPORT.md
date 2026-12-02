# ADAPTER-REPORT — Enpoi terminal client, Lane B

> **Superseded by `MERGE-REPORT.md`** for the merged `enpoi/main` build. The
> Lane B findings below are the pre-merge adapter; the merge report records the
> corrected Stop semantics, the gateway-replayed pre-attach asks, and the
> chain-highlight/job fixes.

Date: 2026-11-30 · Branch: `enpoi/adapter` · Worktree:
`/data/enpoi-merge-20261127/work/tui-fork-spike/wt-adapter`
Base: `bf8a23c7` (the spike's pinned `ccch1mneyyy/dsh-TUI` commit), plus the
spike's untracked `src/backends/enpoi/` seed copied in.

Scope: **Lane B only** — `src/backends/enpoi/**` plus the minimal
session-browser / light-kernel glue needed to serve Enpoi. Terminal probes,
resize, copy and branding were left to Lane A.

## Result

The 857-LOC spike adapter is now a **2,314-LOC** attach backend that wires the
Enpoi Host's public Remote API to the fork's neutral `AgentSession` /
`SessionCapabilities` / `AgentEvent` contract. It attaches to a running Host
(no in-process kernel), keeps the Host as the owner of every turn, and detaches
on switch/close without cancelling work.

Verified end-to-end against a private Host from the built candidate with a
fresh `0700` `DSH_HOME`, the shipped custom Enpoi profile (read-only
`node_modules` link) and a loopback mock provider.

## Files

| File | LOC | What it is |
|---|---:|---|
| `src/backends/enpoi/host.ts` | 388 | Typed thin wrappers over `session/*`, `settings/*`, `agentPresets/*`, `userQuestions/*`, `subagents/*`, `job/*`; model-group parsing. |
| `src/backends/enpoi/session.ts` | 1,075 | The live `AgentSession`: journal history + follow, projection/state/job streams, execution latch/digest polling, approvals, questions, models/effort, presets, context, tasks, rename/fork, queue mirror, Stop/Stop-all. |
| `src/backends/enpoi/translate.ts` | 326 | Journal/stream → `AgentEvent`: transcript, tool cards, turns, title/cwd/color, model selection, presets, todos, jobs, context capacity, compaction, approvals/questions views. |
| `src/backends/enpoi/backend.ts` | 216 | `detect` / `open`, a scope-aware catalog (`list` with partial pages, `preview`, `rename`, `delete`, `snapshotKey`), workspace rows synthesized from `cwd`. |
| `src/backends/enpoi/client.ts` | 274 | Attach discovery, token→cookie exchange, HTTP RPC, WS mux; stream `args` wrapping; `$events/result` answer/reject. |
| `src/backends/enpoi/manifest.ts` | 25 | Capability declaration. |
| `src/backends/enpoi/contract.ts` / `index.ts` | 10 | Constants + barrel. |
| **Total backend** | **2,314** | |

Light-kernel glue (small, additive):

| File | Δ | Why |
|---|---:|---|
| `src/agent/capabilities.ts` | +22 | Optional `presets` capability + `PresetOptionView`. |
| `src/channel/capabilities.ts` | +1 | `presets` flag. |
| `src/commands.ts` | +3/−1 | `/preset` requirement is `presets`, not `dsh`. |
| `src/dsh-adapter/channel/core/actions.ts` | +14 | Serve `listPresets`/`switchPreset` from the typed capability (the DSH extension still wins for DSH). |
| `src/dsh-adapter/backends.generated.ts` | +6/−2 | Regenerated registry includes `enpoi`. |

## Feature matrix (Lane B brief)

| # | Feature | Status | How it is wired |
|---|---|---|---|
| 1 | Session browser: list / open / new / rename / fork / titles / live updates | **Works** | `session/list` paginated, `session/create`, `session/rename`, `session/fork`; cwd-synthesized workspace rows; title from the `title` projection and `session/title` events. |
| 2 | Model picker with groups + effort + current selection | **Works** | `session/modelCatalog` + `settings/describeArtifact('modelChains.resolved')` (provider + chain groups, incl. the dynamic **Free** group once its selector resolves) + `session/selectModel`; `modelSelection` projection; effort tiers from the catalog row. The picker showed `Free / Lane B Mock 1 · group free · mocksrv/mock-1` and `/model chain:free/mock-1` recorded `{provider:"mocksrv",model:"mock-1",chain:"free",reasoningEffort:"high"}`. |
| 3 | Agent/preset switch mid-session | **Works** | `agentPresets/list` + `agentPresets/select`; `/preset` picker; durable `agent-preset/selected`. |
| 4 | Tool groups attach/detach | **Read + model-tool path** | `toolGroups` projection consumed and updated from `tool-groups/change`; a UI-driven per-session mutation has no Remote API (the Host's `tool_groups` model tool works and was verified) → `HOST-API-GAPS.md` §1. |
| 5 | Questions / plan review / approvals (allow-once / always / reject) | **Works** | `$events` waterfalls; answers through `$events/result` and `userQuestions/answer`; the `userQuestions` projection covers timed asks on reattach; approval options match the Web card (`allowed-once`, `allowed-always`, optional broad allow, `rejected`). |
| 6 | Background jobs / sub-agent tree / todos / context / cost | **Works / partial** | `job/list` + `job/kill` + `job/follow` (read output); `session/digest` subagent tree; `todo/write`; `request/context` + usage; cost is a Host gap. |
| 7 | Steer vs queue, Stop and Stop-all | **Works** | `session/prompt` mode `queue`/`steer`; `session/cancel` intent `detach` (Stop) / `stop-all` (Stop-all); queue mutation through `session/updateQueue`. |
| 8 | Councils / roundtable output | **Readable** | Rendered as tool cards (call + text result), not a dedicated council panel. |

## Invariants kept

- **switch/close/dispose only detach.** `cancel('switch'|'dispose')` returns
  without an RPC; the Host keeps working. Only `cancel('user')` and
  `cancel('interrupt')` send `session/cancel`.
- **The Host owns the turn.** No session writer, no provider, no local cancel
  on dispose.
- **No phantom prompt.** A prompt is sent once; a reattach opens `session/follow`
  with `afterSeq` = the journal cursor.
- **Credentials.** Token read from `$DSH_HOME/state/web-url.json`; exchanged
  once for the browser Cookie held in memory; never on argv or in a log.

## Verification

Host: `/data/enpoi-merge-20261127/work/implementation-20261129/integrated-src/apps/cli/lib/bin.js --profile web`
with `lane-b/scripts/enpoi-offline.patch.yml`, a fresh `0700`
`lane-b/runtime/dsh-home`, the shipped `profile/web` copied in with a read-only
`node_modules` symlink, and `packages/test-support/llm-mock-server` on loopback.

TUI: the fork's compiled `lib/types/dsh-adapter/host-entry.js` with
`DSH_TUI_BACKEND=enpoi` in tmux 3.4 (`120×40`), raw PTY captured.

### Durable journal evidence

**Core turn (approval allow-always + job + markdown).**
`session-ffc293fb…`:
- seq 8 `user/message` `source.kind="user"`, `authority="owner"`, **one** real
  prompt (seq 9/10 are runtime/skill context; seq 30 is a `tool-jobs` notice).
- seq 16 `approval/asked` (bash, danger-full-access) → seq 17
  `approval/decided {outcome:"allowed-always"}` after pressing “2”.
- seq 18 `job/registered` → seq 25 `job/settled` (exit 0); the TUI rendered the
  job row and the streamed markdown/table.
- seq 24 / 33 `turn/end {kind:"completed"}`.

**Model + effort.** `model/selection {provider:"mocksrv",model:"mock-1",
reasoningEffort:"medium"}` then `…:"high"` after the `/effort` slider; footer
showed `Lane B Mock 1 · high`. With the Free group resolved, the picker showed
`Free / Lane B Mock 1` and `/model chain:free/mock-1` wrote
`{provider:"mocksrv",model:"mock-1",chain:"free",reasoningEffort:"high"}`.

**Agent preset.** `agent-preset/selected {agentPreset:"sysadmin"}` after
`/preset` → Sysadmin; the picker listed Orchestrator (default), Sysadmin,
Creator with descriptions.

**Tool groups.** The model-facing `tool_groups {action:"attach",group:"debug"}` call wrote `tool-groups/change {attached:["debug"]}` (seq 16); the adapter consumed the `toolGroups` projection. A user-facing attach/detach picker is the documented gap.

**Questions (multi-question / multiselect / free text).**
`ask_user_question` tool result:
`{"answers":[{"id":"scope","selected":["Backend only"]},
{"id":"extras","selected":["Jobs","Subagents"]},
{"id":"notes","selected":[],"custom":"keep it minimal"}]}`.
The TUI showed `Question 1/3` … `3/3`, Space multi-select, and a custom row.

**Session browser / rename / fork.** `/resume` listed both sessions under the
synthesized `lane-b` workspace; `Ctrl+R` wrote `session/title
{source:"user"}`; `/fork` produced `session-a7c0ec15…` and stayed in the
original session.

**Stop vs Stop-all.** Parent `session-e8cd4d2a…`:
`turn/end {kind:"aborted",reason:{kind:"user",intent:"stop-all"}}` (Esc with
queued input → interrupt) and `turn/end {kind:"aborted",reason:{kind:"user",
intent:"detach"}}` (Esc with no queue → Stop). Child `2e8a517f…`:
`turn/end {kind:"aborted",reason:{kind:"parent"}}` — the cascade stopped the
sub-agent. The TUI showed the live sub-agent row (`Fixer: lane-b stop fixture ·
running`) from `session/digest`.

Evidence files: `lane-b/evidence/` (`host-*.log`, `*-journal.zst`,
`*-screen.txt`, `tui*.raw`).

## Build / gates

- `tsc -p tsconfig.typecheck.json` → 0 errors.
- `npm run compile:src` → 0.
- `npm run verify:boundary` → OK (the backend imports only its own dir,
  `src/agent/` and `src/backends/shared/`; it uses node builtins + `ws`).
- No writes to `integrated-src`; no live `~/.dsh`; no external network.

## Gaps

See `HOST-API-GAPS.md` (tool-group mutation, pre-attach approvals, cost,
workspace ids, richer council output).

## Cleanup

All Lane B Hosts, mock providers and tmux servers were stopped; every
`lane-b` Host port is closed and no `lane-b` process remains. Runtime state is
confined to `lane-b/runtime` (0700) and `lane-b/evidence`.
