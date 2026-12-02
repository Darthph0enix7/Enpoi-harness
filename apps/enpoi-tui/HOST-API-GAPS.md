# HOST-API-GAPS — Enpoi attach adapter (Lane B)

Date: 2026-11-30 · Branch: `enpoi/adapter` · Worktree: `tui-fork-spike/wt-adapter`

Capabilities that the terminal adapter could not wire through a **public Remote
API** exposed by the running Enpoi Host. Each entry names what the Web/Peer path
uses instead, so nothing here is a guess. The adapter deliberately does not
hack around them.

## 1. Per-session tool-group attach / detach (`enpoi-tool-groups`)

**What works.** The adapter consumes the `toolGroups` session projection (the
durable attached-set) and keeps it current on the live projection stream. It is
readable state only.

**What is missing.** There is no Remote method that mutates one *existing*
session's attached set. The only mutation paths are:

- the model-facing `tool_groups` meta-tool (`profile/web/packages/enpoi-tool-groups`),
  which appends `tool-groups/change` from inside a turn; and
- the Peer API's session-create `toolGroups: { attach, detach }` control seam
  (`packages/api/peer/src/host.ts`), which is scoped to peer-created sessions,
  not to an ordinary session this TUI opened.

A UI that wants a per-session attach/detach picker needs a first-class Remote
endpoint (e.g. `session/setToolGroups`) or a forwarded command. The adapter
does not send a synthetic prompt to invoke `tool_groups`, because that would
change the conversation and the model's context.

**Suggested Host addition.** `session/setToolGroups { sessionId, attach[],
detach[] }` returning the applied set, reusing the peer control handler.

## 2. Pending approvals/questions before attach — **resolved in the merge**

The Host gateway replays `pendingRemoteEvents` to a newly connecting owner
client, so a parked approval/question is delivered on the TUI's `$events`
stream and answered through `$events/result` (plus `userQuestions/answer` for
timed questions). Verified with a headless prompt that never opened `$events`,
then attaching the TUI: the approval card and the 3-question card both appeared
and were answered. This is no longer a gap; the old entry is kept only as a
pointer for readers of the Lane B report.

## 3. Per-session cost

No Remote value exposes a session cost. `assistant/message` carries token
usage, and `request/context` carries the context window, so the adapter reports
context occupancy and per-message usage; it reports no currency cost. The Web
computes cost client-side from usage + model pricing (`packages/llm/token-meter`),
which the TUI could mirror only by importing Host pricing tables it does not
have.

**Suggested Host addition.** A `session/digest` or `session/state` cost field
(amount + currency + source), or a token-meter Remote projection.

## 4. Workspace identity on `session/list`

`session/list` rows carry `cwd` but no workspace id. The adapter synthesizes
browser workspace rows from distinct `cwd` values (the spike's recommended
fix), which groups correctly but cannot show a user-named workspace or its
ledger order. This is a presentation gap, not a blocker.

**Suggested Host addition.** Optional `workspaceId`/`workspaceTitle` on the
list row.

## 5. Richer council output

`council/started` / `council/round` / `council/finished` are ignorable plugin
events. The adapter renders the council/roundtable calls and their text results
as ordinary tool cards, which is readable but not a dedicated council view. A
session projection would be needed for a first-class council panel.

## Notes that are *not* Host gaps

- **Model chains.** `session/selectModel` accepts `chain`; the adapter maps a
  synthetic `chain:<groupId>` provider (from the `modelChains.resolved`
  settings artifact) onto the group's first/selected link and sends `chain`.
  No Host change is needed.
- **Agent presets.** `agentPresets/list` + `agentPresets/select` (agent-addressed
  by `sessionId`) work mid-session on a blank session; the Host locks a started
  session, and the adapter reports that refusal.
- **Rename / fork / delete.** `session/rename`, `session/fork`, `session/delete`
  are all wired.
