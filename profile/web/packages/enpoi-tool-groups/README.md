# dsh-enpoi-tool-groups

Base tool surface + attachable on-demand families (design: `~/dsh-migration/80-tool-groups-design.md`).

The plugin owns **presentation only**. The tool registry stays host-plane; each session's catalog
is shaped by one `tools.restrict({ deny })` installed through a plugin-owned scope tagged with
that agent, so the filter covers one session. The base surface keeps every static family; the
on-demand families (`peer` — including the `peer_sessions` discovery listing, `debug`, `creator`) are listed in the prompt as a menu (id + purpose +
attach state) and attach through the `tool_groups` meta-tool. The `recall` family
(`session_event_search`, `session_event_read`, `session_search`) is static and enabled for every
seat, so exact earlier messages stay reachable after compaction without an attach step. The
`creator` group belongs to the creator seat alone and pre-attaches to that seat: a creator
session starts with its three harness-authoring tools, while orchestrator and sysadmin never see
the group at all (their menu names the family in a one-line seat-only notice with no attach
affordance; policy.ts keeps `SHIPPED_SEAT_TOOL_DENY` as the pre-execute backstop). `peer` and
`debug` stay detached; only an operator `seats.<seat>.preAttach` override starts another seat
attached.

- **Model effect**: the on-demand schemas leave the tool block until attached; the menu adds one
  line per on-demand group. Attach/detach is durable (`tool-groups/change`) and applied at the
  next turn boundary, so a request's tool block never changes mid-flight.
- **Token effect**: the base block drops every on-demand family schema (peer split, debug, creator, connections split, fleet, goals, tuning, council-admin, deliberation, ralph, deliverables, research, automation-write, mcp-browser); the menu names each family.
- **KV-cache effect**: attach/detach costs exactly one prefix rebuild at the next turn; nothing
  else in the prefix changes. The creator seat presents the creator trio and its menu shows that
  family's attach state; other seats show the seat-only notice, so a creator↔main-agent switch
  rebuilds the prefix once. Turns within one seat stay cached.

Operator document: `enpoi-orchestration.toolGroups`.

Shipped group labels and purposes render in the locale the durable `locale.preference` setting
selects, falling back to the launch environment (`DSH_LOCALE`, then the POSIX tags); the zh/en
dictionaries live in `src/locales.ts`. Operator-defined groups keep their authored copy verbatim,
and every other string in the menu and meta-tool output stays English.

- `groups.<id>.enabled` (boolean) — `false` hides the group and denies its members everywhere.
- `groups.<id>.members` (string[]) — **replaces** the group's membership wholesale. Omitted
  shipped members become ungrouped and are therefore never denied (fail open); an empty list
  clears membership. Operator-provided names are validated against the live tool registry
  roster (global plus preset-scope registrations): a name the roster does not know is dropped
  with an `enpoi-tool-groups:` warning and never becomes a deny. Shipped default membership is
  never validated, so an early resolve cannot shrink it. A malformed override value (a wrong
  type for `members`, `mode`, `seats`, or `enabled`) is ignored with a warning, leaving the
  shipped value in force.
- `groups.<id>.mode` (`static` | `on-demand`) — overrides the shipped mode.
- `groups.<id>.seats` (string[]) — overrides the seat restriction; an empty list clears it so
  the group becomes shared.
- `groups.<id>` with an id outside the shipped set defines an operator-defined custom group:
  `members` is required (a non-empty string list), `label` defaults to the id, `purpose` to
  `operator-defined group`, `mode` to `on-demand`, `enabled` to `true`, and it never
  pre-attaches.
- `seats.<seat>.preAttach` (string[]) — replaces the group-level pre-attach union, as before.
- `seats.<seat>.unlisted` (`deny` | `keep`, default `keep`) — how a seat treats tools that belong to no group it may use. `deny` is the shipped Jarvis seat policy: every roster tool outside the seat's allowed static/attached groups is removed from the presented catalog (the `tool_groups` meta-tool stays visible). Operator seats keep `keep` (fail open).
- `seats.<seat>.groups` (`Record<groupId, boolean>`) — per-seat group on/off toggles, merged over the shipped seat defaults. The Jarvis seat ships `core`, `agents`, `memory`, `mcp`, `mcp-browser`, `jarvis`, `jarvis-admin`, `peer`, `peer-host`, `peer-admin` (peer and mcp-browser are on-demand/attachable, detached by default); the Settings → Jarvis tab edits these toggles in `enpoi-orchestration.toolGroups.seats.jarvis.groups`.
- `autoDetachTurns` (non-negative integer, default `20`, `0` = never) — an attached on-demand group that has no member call for this many consecutive `turn/end` boundaries is detached automatically with a durable `tool-groups/change` event. Seat-declared pre-attach groups (the creator's authoring trio) are exempt. A member call in a turn resets the group's counter.

Static groups with pattern members resolve against the live registry roster: `mcp` (`mcp__*`: hub/Jarvis-owned MCP tools; browser MCP moved to on-demand `mcp-browser`), and `jarvis` (`jarvis_memory_*`, `jarvis_user_*` plus explicit `jarvis_skill_write` and `coding_memory_search`). The `compressor` static group owns `compressor_retrieve`, so the tool is presented only where `dsh-compressor` registered it and the seat allows the group (the Jarvis seat does not).

Effective (post-override) membership is visible two ways: `tool_groups` action `list` shows
every enabled on-demand family with its member names, and the boot witness logs one
`effective membership` line naming every group's members (disabled groups marked).

Missing or malformed document, missing projection registry, or a restriction that cannot install
all fail **open**: nothing is hidden.

## Known Limitations and Deferred Work

- Operator member validation sees the live registry view of the global and preset scopes; a tool
  registered only in an agent-key scope cannot be enumerated and would be dropped from an
  operator override (with the usual warning).
- Membership is deny-driven: a custom on-demand group that names a tool a static group also owns
  hides that tool while detached. Keep custom groups to tools no shipped group owns. Legacy group ids from pre-2.59 documents and session logs (`whiteboard`, `context`, `reporting`, `peer`, `connections`) are migrated/aliased to the current ids; new `tool-groups/change` events carry `v: 2` so a current id is never re-expanded.
- On-demand families are the doc 117 regrouped set; every rare family (goals, ralph, fleet, tuning, council-admin, deliberation, deliverables, research, peer split, debug, mcp-browser, connections split, automation-write) ships on-demand.
- Seat `groups` toggles are stored in the orchestration document; a group restricted by its own `seats` list (for
  example `automation` to `creator`) is still unavailable to the Jarvis seat even if its toggle is turned on.
- The menu section uses a literal order (`2950`); a named `SECTION_ORDERS` entry in
  `dsh-system-prompt` is the follow-up.
- Subagent children start on the base surface; group inheritance from a parent session is not
  implemented (their own `toolFilter` still intersects on top).

## Remote surface

`toolGroups/list` and `toolGroups/set` expose the same catalogue, durable
`toolGroups` projection, and per-seat control handler to owner Remote clients
(the TUI, a worker): `list({ sessionId })` returns the seat-visible enabled
on-demand groups plus the attached set, and `set({ sessionId, attach?, detach? })`
appends the same durable `tool-groups/change` event the model-facing
`tool_groups` tool writes. The namespace is mounted once on the Host root; the
first preset mount with a Typert binding registers it.
