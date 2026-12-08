# Headless worker mode (W1)

`dsh --profile worker` boots the operator's Web composition with no browser UI
or operator HTTP surface and serves only the authenticated peer API on
loopback. It is the first W1 slice of
`Jarvis_V2/docs/ENPOI_FULL_HARNESS_WORKER.md`; W2–W13 are not claimed here.

## Composition

A worker profile is a byte-copied snapshot of an operator profile plus one
trailing overlay bundle:

- `@deepseek-ai/dsh-base` and `@deepseek-ai/dsh-web-app` provide the same host
  services, provider/catalog/chain plugins and agent presets as the Web
  profile.
- `dsh-enpoi-worker-app` disables the Web UI, browser roster, Web listener,
  operator/config RPC entries and other UI-only rows by id. It does not
  re-compose or hand-copy the Web patch, so capability rows and presets stay
  identical.
- `dsh-enpoi-peer-carrier` is the standalone loopback carrier extracted from
  `enpoi-jarvis-worker`. It serves only `peer.*` unary methods and
  `peer/follow`, requires the bearer on every request, and registers no
  `peerRouting` override or `llm/stream` veto.
- `dsh-enpoi-peer-identity` provides the read-only `peerProfileIdentity`
  readiness seam from the effective session preset and real tool schemas. It
  installs no enforcement hooks; `enpoi-job-guard` remains unchanged for the
  restricted worker.

The connection service stays mounted because the Session Controller needs its
file-upload seam, but its Web startup injection and trust list are removed.

## Caller parity (`peer_ask` / `peer_dispatch`)

The bridge accepts the same per-job create fields a headless worker job takes
and maps them onto the `peer.create` path above, so an agent driving a pair
uses one vocabulary regardless of whether the target is a worker:

| Worker field | Peer create field | Validation |
|---|---|---|
| `preset` | `agentPreset` | pairing `create.allowAgentPresets` still applies |
| `provider` / `model` / `chain` | routing fields | pairing `routing` policy remains authoritative |
| `reasoningEffort` | routing field | routed together with a route or chain |
| `cwd` | `cwd` | pairing create limit |
| `limits.maxTotalTokens` | `maxTotalTokens` | positive integer, host `token-ceiling` capability required |
| `limits.maxSteps` / `maxToolCalls` / `maxWallMs` | — | worker job only; an ordinary host refuses them explicitly |

See [peer-engagement.md](peer-engagement.md) for engagement windows, failure
settlements, and policy-gated settings control.

## State and configuration

- The worker runs with a distinct `DSH_HOME`. Sessions, peer receipts, job
  bindings, asks, exports, storage, attachments, memory and logs resolve there.
- `DSH_WORKER_HOME`, when set, must equal the active `DSH_HOME`;
  `DSH_WORKER_SOURCE_HOME`, when set, must differ.
- The source profile is read-only input. `seed-worker-profile.mjs` copies an
  allow-listed snapshot (no auth files, no runtime state, no `node_modules`)
  into a sibling staging directory and swaps it in atomically, keeping the
  previous generation only until the new profile is in place. Source and home
  are canonicalized; overlap, symlink aliases, and stale `.previous-*` /
  `.staging-*` generations are refused before any write.
- `node_modules` is a read-only link farm: copied profile packages resolve to
  `../packages/*`, and every external dependency resolves to the release
  profile or the release installation. The operator's dependency tree is never
  copied or linked.
- `profile/web/pnpm-lock.yaml` carries the three new workspace importers; the
  lockfile diff is limited to those entries.
- Provider keys are referenced with `apiKeyEnv` credential refs. The W1
  fixture uses a dummy ref; sharing a live credential store by reference and
  OAuth refresh writes remain the D4 follow-up.

## Seed and launch

```sh
# The worker bundle packages must have built lib/index.js (seed refuses a stale copy).
bash profile/web/build-plugins.sh ~/.dsh/profiles/web
node profile/web/scripts/seed-worker-profile.mjs --home ~/.dsh-worker --source ~/.dsh/profiles/web
DSH_HOME=~/.dsh-worker DSH_WORKER_HOME=~/.dsh-worker dsh --profile worker --peer-port 3091
```

## W2 per-session options

`peer.create` accepts additive, validated fields that are applied through the
native core services, never through a second settings store:

- `cwd`, `provider`/`model`/`chain`, `reasoningEffort` — existing Session
  Controller selection; a pairing `routing` policy remains authoritative and
  the resolved selection is per-session (`persistDefault: false`).
- `toolGroups: { attach?, detach? }` — the first-turn apply goes through the
  `enpoi-tool-groups` owner (`toolGroupControl`), which prevalidates the whole
  selection, probes the exact filter, appends only the session's
  `tool-groups/change` event, and verifies the applied set before the first
  turn. A probe/install failure reverts the event and fails the create; a new
  session is disposed, so no partial create is adopted. It can only narrow the
  seat's visible groups.
- `systemAppend` and `persona` — trusted hub text applied as scoped system
  prompt sections by the agent-plane preset mount (`peerSessionContext`),
  recorded as an ignorable `peer/session-context` event and re-applied on
  agent creation after a restart. Persona resolution and section registration
  complete before the durable event; a failure disposes the new sections and
  fails the create. `persona` resolves a native role id; an unknown role
  refuses the create.
- Both services are typed async and awaited by the host. A rejected promise is
  caught and the create fails; a freshly created session is disposed and its
  prepared receipt aborted, so a retry with the same deterministic id is
  refused rather than adopted.
- `requestId` receipts hash the new fields, so a changed context under the same
  id conflicts (`request-id-reuse`); alias ownership and `session-adoption`
  checks are unchanged.

The worker bundle mounts the matching host-level services. The plain web
profile does not, so these fields fail closed there rather than silently
ignoring a caller's request.

## W3a/W3c root human interactions

The worker mounts the same `approval` and `user-questions` services, adds no
browser answerer, and parks the local chain. The peer ask registry (the only
answerer) mints a durable ask; the host operator's normal permission policy is
untouched and the approval service's 15-minute local bound is disabled so the
peer ask's park timeout is the only expiry. `askParkTimeoutMs` must be a
positive bounded value (default four hours, fixture 1.5 s); zero is rejected,
not treated as an unbounded mode. A V4 `allowed-always-broad` outcome is
refused; only `allowed-once`, `allowed-always-job`, and `rejected` are accepted.
`allowed-always-job` is offered only for a live worker job binding; unbound or
non-worker flows offer `allowed-once`/`rejected` only.

Pending approval asks carry the trusted `tool/call` arguments summary (never
model prose), the call id, available `choices`, and the live `jobId`/`fence`.
Missing or mismatched call correlation yields no summary. Question asks keep
native multi-question, multi-select, free-text, and plan-review intent
semantics. A pending card is bound to the exact `jobId`/`fence` that minted it. Immediately
before the answer receipt is written, the host re-reads the live binding; a
fence bump, revoke, missing binding, or elapsed job retires the card as
`generation-ended` and releases the waiting tool fail closed. A late answer is
refused and cannot execute or create a grant. A new fence asks again. Historical
answered receipts remain replayable only with the same `requestId` and payload;
a new requestId on a settled ask conflicts. A pending ask is expired
(`host-restarted`) when the journal reopens.

Known W3a gap: entering plan mode is a client command (`/plan on`) and the
headless worker has no browser/command channel, so a process-level plan-review
card is not yet demonstrated. The plan tool uses the same `userQuestions`
park/answer path as the tested question flow.

## W3b local child/subagent asks and headless plan entry

The worker keeps the peer registry as the ONLY ask registry. It adds the
smallest forwarding seams around the existing native pipelines:

- **Child approvals** already flow through `ChildApprovalForwarder`. The
  forwarder now carries `origin` (child session, subagent label, depth) and
  `originCallId` on the root `approval/request`. The peer registry mints the
  root ask with the live ROOT `jobId`/`fence`, a bounded summary read from the
  CHILD's `tool/call` for that call id, and an ask `origin` of
  `{kind:'child', sessionId, callId?, label?, depth?}`. One card still fans out
  to the batched child callers (old cardinality). A fence bump/revoke while the
  nested card is pending retires it as `generation-ended`, releases the child
  tool fail closed, and a late answer is refused; the new fence asks again.
- **Child questions** are denied by the core service unless a
  `userQuestionForwarder` is mounted. The worker mounts one: it finds the
  nearest live root agent and re-asks through the same native
  `ctx.userQuestions` service with `origin` and `sourceCallId`. The peer ask
  carries the child origin/label/depth/call id. The plain Web profile mounts no
  forwarder, so normal child-question denial is unchanged.
- **Plan review** has a typed worker-contract entry: `peer.create.planMode:
  true` (worker pairings only) selects the native plan mode through the
  registered `planMode` controller. The existing `exit_plan_mode` tool then
  asks the normal plan-review question; the peer ask carries
  `origin:{kind:'plan', sessionId, callId}`. No slash-command/operator RPC is
  exposed.
- **Worker-root binding:** before minting any ask for a worker pairing, the
  registry resolves the live ROOT binding and refuses to mint without it, even
  when the asking descendant has no binding of its own. The same binding is
  rechecked at settlement. Unbound/non-worker flows never offer
  `allowed-always-job`.
- **Authority:** child approvals keep the forwarder's rails, the root's normal
  permission policy, and the child's own tool surface. Child questions require
  an explicit operator opt-in to expose `ask_user_question` to the child role;
  the fixture uses `extendBuiltins.roles.fixer.add` plus
  `sharedDeny.remove`. No generic child tool/authority expansion is added.

New peer wire surface (optional fields; no new methods):

- `peer.create.planMode?: boolean`
- pending ask `origin?: { kind: 'child' | 'plan', sessionId, callId?, label?, depth? }`

Internal (not peer wire): `ApprovalRequestEvent.origin/originCallId`,
`AskUserQuestionRequestEvent.origin/sourceCallId`, the worker
`userQuestionForwarder` service, and the plan-mode host controller proxy.

Remote-device session forwarding, workflow/council-specific fixtures, and
resuming an interrupted session to re-ask after restart are not implemented in
this slice. W7 result rendering remains out of scope.

## W5 steering, interrupt and cancel

- `peer.prompt` accepts `mode: 'queue' | 'steer'`; absent defaults to legacy
  queue. The payload hash treats absent and explicit `queue` identically (legacy
  receipts still replay) and only `steer` adds a distinct mode marker. The
  receipt persists the mode, so same-requestId replay is once-only and a changed
  mode is a payload conflict.
- `steer` is accepted only while that session has an active step. It uses the
  native Session Controller `agent.steer` path (not a second queue). The host
  captures the intended `lastTurn` before any receipt/attachment awaits and
  passes it as `expectedTurn`; the controller revalidates the open turn at the
  synchronous enqueue boundary, immediately before `agent.steer`. If the turn
  changed or closed, it refuses `session/agent-busy`/`STEER_TURN_CHANGED`
  without enqueueing into the next turn. A committed `user/message` lands
  inside the current turn; idle steer is refused with `peer/conflict`
  `steer-requires-active` instead of being parked invisibly.
- A worker prompt captures the accepted job tuple before awaits. The host
  attaches a process-local admission callback to the request object (a symbol,
  never a request type or wire field); `commands.prompt` invokes it after every
  idempotency/model/attachment await and after `createUserMessage`, immediately
  before `followup`/`steer`. A newer fence, revocation, expiry, or different job
  id refuses `peer/conflict` `stale-generation` before any message or inbox
  receipt commits. An already admitted request still replays after a fence
  change because replay returns before the callback.
- `peer.interrupt` stops current work through the native Session Controller
  cancel path without dropping queued input, changing the job binding, or
  revoking the job. It is distinct from `peer.cancel` (which may drop queued
  peer prompts) and from job revoke/Stop-all. It reports `stopIntent` with
  `quiescence:'unknown'`; it does not claim physical process termination or
  invent pause/resume. The durable session remains available for a follow-up
  prompt.
- No pause/resume semantics and no physical-stop certificate are implemented.
  A cancel/interrupt receipt is not a termination certificate.

## W6 bounded progress projection

`peer.progress` returns a bounded snapshot from committed Session events plus
the owning `todos` projection:

- recent committed `tool/call` + `tool/result` rows with tool name, a safe
  allowlisted label (the same sanitizer used for approval summaries), state
  (`running|ok|error`), start/finish times and elapsed ms;
- bounded committed assistant interim text previews (whitespace-collapsed and
  `truncated` flagged);
- latest todo items from the owning projection (or explicit unobserved);
- `fromSeq`/`toSeq`/`truncated` and alias/session fencing.

It opens no additional long-lived stream. Gap repair, reconnect and terminal
observation continue through the existing `peer.follow` snapshot/ack/page
semantics; progress never treats uncommitted assistant attempt chunks as
durable replay and never returns raw tool arguments or secrets. A run-side
`report_progress` MCP tool is **deferred to W8** because the hub MCP endpoint
does not yet carry it.

Follow disconnect does not revoke accepted work. The existing orphan watchdog
is unchanged: it may stop a turn only after its configured timeout when no
follower is attached, and it is not a process-stop certificate or a job
revocation. Ordinary background jobs remain owned by the session.

New peer wire methods/fields:

- `peer.prompt.mode?: 'queue' | 'steer'`; `PeerPromptValue.mode`
- `peer.interrupt { target, participant }` → accepted/cancelled/stopIntent
- `peer.progress { alias, sessionId?, maxTools?, maxTexts?, maxChars? }`
- capabilities `prompt-steer`, `interrupt`, `progress-projection`

Clauses not yet met: no pause/resume; no physical process-stop proof; no
`report_progress` hub tool (W8); progress is a pull snapshot, not a push
projection. Existing `peer.cancel` queued-vs-claimed source tests remain the
cancel coverage rather than a new duplicate queue.

## W8 per-job hub worker tools

The worker mounts a **second** lazy MCP client beside the operator's ordinary
MCP servers. It does not replace or reconfigure them.

- **Roster:** `profile/web/packages/enpoi-worker-app/hub-tools.json` is
  release-owned and versioned (`version`, `rosterVersion`); the fixture reads
  the seeded worker copy, not the source tree. Only
  `knowledge_search`, `knowledge_facts`, `calendar_agenda`, and
  `report_progress` are registered; `allowedTools` repeats that allowlist.
  `remember` is deliberately absent: the hub contract for it is not present, so
  there is no auth/durable-memory path to invent.
- **No startup discovery:** `lazyConnect: true` with `staticTools` publishes the
  schemas without any network request. The first model call opens the loopback
  connection with per-session headers; the test hub log has no MCP method before
  that call.
- **Scoped credentials:** `dsh-enpoi-worker-credentials` reads a worker-owned
  `$DSH_HOME/worker-secrets/<ref>` file (0700 dir, 0600 regular file, owner and
  no-symlink checks) and returns `Authorization`, `X-Jarvis-Job-ID`, and
  `X-Jarvis-Job-Fence` only while the owning job/fence is live. A known
  descendant resolves to its owning root and rechecks the root binding after
  the disk read; unknown lineage is refused. No credential is cached or copied
  into the profile, schema, result, logs, or manifest.
- **Destination/redirect policy:** the existing `dsh-mcp-client` transport uses
  `redirect: 'error'` and refuses a request whose URL differs from the
  configured endpoint. Lazy connections require dynamic headers; missing,
  expired, revoked, wrong-endpoint, or wrong-scope credentials fail the tool
  closed. `toolCallTimeoutMs`/`startupTimeoutMs` bound the adapter.
- **`report_progress`:** bounded by schema (message ≤512, phase ≤32, percent
  0..100) and revalidated by the hub fixture against the job/fence headers.
  The fixture proves the model call and the hub log; no additional persistent
  progress stream is created. A run-side progress tool remains W6/W8 UI work,
  not a second stream.
- **Capability:** the worker-owned `settings.yaml` allows only the
  `jarvis-mcp` suite (`capabilities.mcp.jarvis-mcp: true`); the static roster
  and `allowedTools` still bound the actual names. Operator managed MCP suites
  keep their existing capability state.

Not done: real Jarvis hub/API, real credentials, remote devices, W9
telemetry/concurrency, and a hub-side `remember` contract. The mock hub is a
loopback JSON-RPC fixture; slow-adapter behavior is the configured mcp-client
timeout rather than a new adapter. Per-job `allowedToolNames` is not used to
dynamically prune the static roster; authorization is the versioned static
allowlist plus the hub's job/fence verification.

## W9 reachability (bounded)

Two private loopback worker processes with distinct homes, synthetic identities,
and dummy bearers exercise the reachability slice:

- **Browser MCP image:** the operator-configured `mcp-manager` mounts a local
  stdio `browser` fixture. The worker model calls
  `mcp__browser__screenshot`; the tool result carries an image attachment. The
  test reads the attachment CAS object, compares every byte to the fixture PNG,
  and re-checks its SHA-256. This proves byte-exact image transport, not a text
  echo. The route is a local fixture, not a real browser/device or the server's
  own Brave.
- **Peer-delegated task/result:** the worker mounts `enpoi-peer-bridge`; the
  `peer` tool group is opt-in (`toolGroups.attach:['peer']`). Pairings are
  worker-owned files created explicitly for the fixture; the seed allow-list
  does not copy operator pairings or outbound credentials. Worker A's only
  caller-role alias is `fixtureB` with a dummy `outboundToken`; peer B has the
  matching inbound alias/token in its own home. `peer_ask` creates a session on
  B, sends the synthetic task, follows it, and returns B's result. An attempt to
  call inbound-only `hub` is refused with an actionable
  `available: fixtureB → fixture-peer` diagnostic. Device/alias separation is
  preserved.
- **Cross-peer approvals: fail-closed in worker mode.** The bridge
  `peer_ask` create path (`createOrReplay`) sends no job/fence, the remote
  fixture peer is a plain (non-worker) pairing, and the bridge does not read the
  caller's `peerJobBindings` or subscribe to `jobUpdate`/revoke. A late answer
  after worker revoke/expiry cannot be proven not to reach the fixture peer.
  The worker bridge therefore sets `remoteApprovals: false`: it creates no
  local approval/question card, records only a durable notice, and `peer_answer`
  refuses with `peer/forbidden` before any remote answer. `peer_ask` still
  reports `waiting_approval` as observation. Ordinary Web defaults to
  `remoteApprovals: true`. The secure design and the operator/Jarvis decision
  points are in `docs/w9-cross-peer-ask-brief.md`; no peer wire/API was
  expanded.
- Role opt-in: the bridge registers tools, but the `peer` family stays detached
  until a hub/operator attaches it; the test uses the explicit create option.
- Seeding keeps names/config scoping: worker pairings are not in the seed
  allow-list; the W9 fixture writes them explicitly with dummy tokens. The bad
  alias diagnostic names only the configured caller alias.

Not done: real browser/device, third-party MCP endpoint, real peer config,
outbound credentials, cross-peer approval binding/cancel, W10-W13.

## W10 readiness diagnostics

`peer.ready` (authenticated, worker pairing) and an accepted worker
`peer.create` expose bounded `diagnostics` from the W10 producer's
`peerProfileIdentity` detail seam:

- composition id/release/bundles (bounded names, truncation flags);
- legacy hash, preset, config digest, effective-surface digest;
- bounded tool names and observed/configured MCP server names with coarse
  state/usable flags, never raw schemas, settings values, canaries, or
  endpoints;
- settings revision/source/namespace counters/scope, marked process-scoped and
  reset-on-restart; unavailable is explicit.

Before create, a worker ready read returns `status:'composition-only'` (no
session/tool/settings claim). After create it is `verified`. The create receipt
stores the same bounded snapshot as a companion; replay returns the stored
snapshot and still uses only the legacy hash/preset for identity comparison, so
a settings-only revision change does not break an old accepted idempotent
create. Old receipts without the companion replay unchanged. The producer's
legacy-hash invariance under live settings is covered by its own tests; the peer
host unit also mutates a fake detail revision across replay and asserts the old
snapshot is returned while ready reports the new revision.

No active probes are launched: ready reads local identity/settings/MCP-manager
state only.

## W11 headless goals (bounded)

The native goal tool and `goal-round-driver` are already composed in the worker;
no parallel scheduler was added.

- **Unattended rounds:** the fixture model calls `create_goal` from the actual
  worker prompt; the native driver then queues automatic `<goal_round>` turns
  with no client or test injection after admission. The test observes at least
  two completed rounds.
- **Progress:** `peer.progress` adds `goal` (native phase, activation,
  roundsStarted, maxGoalRounds, blockedReason, `restarted`) and `goalRounds`.
  Each goal item is derived from a committed `user/message` whose source is
  `goal` plus the matching `turn/end`; it carries round/goal/revision/status and
  is never inferred from assistant prose. The list is capped at the latest 20
  with `goalRoundsTruncated`.
- **Restart:** a deliberately stopped goal is cold-restarted. The durable goal
  projection remains readable; activation is process-local and disarmed. On the
  actual worker pairing, the persisted job binding supplies the previous host
  instance, so progress reports `phase='active'`, `activation='disarmed'`,
  `restartObserved:true`, `restarted:true`, and `previousHostInstance`, with no
  new round admitted during the observation window. A completed prompt turn is
  not reported as a completed goal while the goal remains active. If binding
  evidence is absent or the goal was created/mutated in this host, progress
  conservatively omits `restarted`.
- **Limits:** rounds are governed by `maxGoalRounds`; the test uses 10 and
  stops after at least two. No hours soak is claimed. There is no push goal
  stream; `peer.progress`/follow/page are the observation path.

**Worker-pairing cold read:** worker `freshOnly` restricts create/adoption only.
`peer.progress` resolves the persisted alias/session binding after cold restart,
so the actual worker-pairing test reads the old session with the same bearer
without `peer.create`. `restartObserved:true` is emitted only when the persisted
binding owner is a previous host instance **and** the goal's `updatedAt`
predates this host's boot; a goal created or mutated in the current host stays
non-restarted even with an old binding owner. The test also refuses a wrong
alias and wrong session id, and asserts no new model call. No admission/adoption
change was made.

Not done: multi-hour soak; no push goal stream; goal rounds are bounded by the
native cap and progress list cap.

## W13 worker active-root capacity

- Operator-configured `peer-api.workerCapacity` (default **3**) bounds
  simultaneously active worker roots, not aliases, followers, or live-agent
  count alone.
- Create reserves atomically after replay/prepared reconciliation and before
  any session side effect. The reservation set is in memory; persisted
  live/revoked/expired job bindings supply the durable count after restart, so
  no duplicate capacity ledger or scheduler is added.
- Same-receipt replay returns before reservation and still replays at capacity.
  A failed create releases its slot in `finally`; a successful create is
  represented by its persisted binding. A live lease always occupies a slot.
  A revoked/expired lease releases only after authoritative quiescence: host
  latch idle with an exact descendant count, no running/stopping background job,
  no queued inbox item, and no running agent. Unknown evidence, or a closed
  lease with running work, stays occupied past revoke/expiry. Interrupt
  acknowledgement, follower disconnect, prompt completion, goal-round
  completion, and transport reconnect never free it.
- Refusal: `peer/unavailable`, details
  `{reason:'worker-capacity', retryable:true, cap, active}` for live
  occupancy, or `{reason:'worker-capacity-awaiting-reconciliation',
  retryable:false, cap, active}` when a closed lease still has unproven
  quiescence. The Hub must verify old provider/tool/child/background effects
  stopped and reconcile before retrying; the host does not assume external
  effects stopped. Store unavailability refuses with
  `worker-capacity-unavailable` rather than hiding roots. Denied creates leave
  no session/binding.
- Hub allocation: vended aliases bind one current session, so a Hub must
  allocate one explicit worker-slot alias per concurrent root (for example
  `worker-1`/`worker-2`); the test uses `cap1..cap7`. There is no implicit
  rewiring or rebinding of a prior job.
- Native rate-limit cooldown remains independent and unchanged; this slice does
  not claim fair queue ordering. No new scheduler was added.

Proof: four concurrent creates yield exactly three successes and one structured
capacity refusal without a fourth binding; replay with capacity full succeeds;
follower detach and interrupt do not free; cold restart reconstructs three from
persisted bindings; confirmed revoke frees one; an expired short lease frees
only after expiry. W1-W12 regressions remain green.

## W12 usage and bounded health

- `peer.result.turnUsage` uses the existing `deriveTurnTokenUsage` over the
  correlated turn's event slice. It is exact only when the turn/end and every
  billed attempt provide complete evidence; otherwise it is
  `unavailable` with `no-correlated-turn` or `incomplete-usage-evidence`.
  The existing `usage` field remains a separately labelled `scope:'session'`
  aggregate and is never presented as job usage. New W7 snapshots add
  `turnUsage`; older immutable snapshots replay unchanged.
- `peer.health` is an authenticated, read-only aggregate: route-health entry/
  cooling/class counts and MCP configured/usable/state counts. It exposes no
  provider/model names, raw errors, URLs, auth, settings, discovery output, or
  endpoints, and runs no probes. `observed:false` is explicit when a seam is
  absent.
- Unit coverage: two turns with complete usage then incomplete usage; one
  available and one unavailable. Process coverage: health read leaves the
  model-call count unchanged and contains no provider path or URL.

## W7 result manifest and fetch

`peer.result` reads one **immutable per-result bundle** derived from the
accepted prompt receipt. The bundle id is a hash of alias, session, request id,
and receipt payload hash; it is never a caller path. Bundles live at
`<exportRoot>/<sessionId>/result/<resultId>/`.

- **Correlation:** the receipt is mapped to its claimed turn and that turn's
  `turn/end`. The newest assistant line is never used; later prompts,
  queued/steered turns and child settlement records do not displace it.
- **Publication:** a terminal result is built in a staging directory, its
  manifest is written last, and the directory is published with one
  same-filesystem rename. A concurrent winner or any failed write leaves the
  prior bundle untouched. An unchanged receipt returns the existing snapshot;
  changing the source present file afterwards does not silently resample it.
  Policy limits (`resultMaxBundles`, `resultMaxBundleBytes`) fail closed rather
  than evicting historical results.
- **Final response:** full structured assistant content is UTF-8 JSON chunks
  `final/part-NNNN.json`; the manifest lists each part path/bytes/SHA-256 plus
  the concatenated hash/bytes. No clipping is represented as complete. An
  empty text preview still preserves the structured content.
- **Summary:** separately labelled, code-point-bounded, with
  `summaryTruncated`; derived from the final text only as a preview.
- **Status:** `completed | blocked | failed | cancelled`, plus `running` for the
  non-terminal read; blocked reason/evidence, failure, or cancel reason. A
  restarted/expired/revoked job reports blocked rather than a fabricated final.
- **Job provenance:** `job` is the tuple observed when the prompt was accepted;
  `jobObserved` is explicit when none was observed. A later fence bump is never
  retrofitted as the original issuance. Execution still requires a live job;
  result reads only require the owning alias and accepted receipt, so a
  historical result remains readable after revocation/expiry/restart.
- **Artifacts:** committed `deliverables/presented` files for the correlated
  turn are copied into the bundle with actual-byte SHA-256/bytes. Only files
  under the session's canonical working directory are accepted; relative
  paths, `..` escapes, every symlink component (including parent aliases),
  non-regular files, oversize reads and read-time changes become non-secret
  artifact errors. No operator path outside the workspace is copied; a result
  with no adequate workspace is `workspace-unavailable` rather than widened.
- **Open questions / jobs / usage:** pending root asks, jobs actually
  running/stopping, and token usage with `scope:'session'` (or an explicit
  `unavailable`) are included. Routes and `hopCount` are labelled as observed
  turn-attempt failures; unobserved values are not presented as measured.
- **Fetch fencing:** `peer.resultFetch` requires the same alias + accepted
  `requestId`, reads the bundle's `manifest.json`, permits only that bundle's
  final-part/artifact paths, and compares the actual bytes/length/SHA-256 to
  the manifest. A mismatch fails closed with `result-integrity`; the hub still
  independently verifies returned bytes.

New peer wire methods (no other new methods):

- `peer.result { alias, requestId, sessionId? }`
- `peer.resultFetch { alias, requestId, path, maxBytes? }`
- capability `job-result`

Not done in this slice: W5/6/8/9/10/11/12/13, remote devices, a live hub
manifest/verifier, and a real provider key. Artifacts are collected from the
correlated terminal turn only; earlier-turn presents in a multi-prompt job are
not merged. A file larger than the single-fetch cap is marked
`fetchable:false`, not clipped.

## W4 approval summary and job-scoped standing grants

`allowed-always-job` is recorded as an in-memory grant keyed by session, job
id, fence, and tool name. Every later approval re-reads the live job binding;
a revoked/expired/missing binding, or a different fence, denies and drops the
grant. The grant never applies to another job or session and is lost on a host
restart. The registry provides `peerJobGrants` for the worker approval listener,
which runs before the ask registry and returns `allowed-once` only while the
grant is live.

Approval asks expose short `choices` and a bounded, per-tool allowlisted
`summary` derived from the session's own `tool/call` event for the request's
`callId`. Bash renders only its first verb, never the freeform command or the
model-controlled description; web URLs drop userinfo, query, and fragment; MCP
renders only the tool name; unknown tools/fields yield no summary. Credential
patterns are redacted inside any rendered scalar and the result is length
bounded. The model's `reason`/prose is never used as an arguments summary.

## W1 fixture evidence

`profile/web/tests/w1-worker.spec.ts` boots the real profile keyless with a
mock OpenAI-compatible provider, a fixture stdio MCP server and a fixture
skill. It proves:

- authenticated peer lifecycle, absence of `/` and operator routes, and
  missing/wrong bearer refusal on both unary HTTP and the `peer/follow`
  WebSocket upgrade;
- exactly one carrier in the effective composition, no restricted
  `worker-runtime`, and `peer.ready`/`peer.models` from the native catalogue;
- the native dynamic `free` group, paid/unknown-price refusal, and profile
  identity on a job-bound create;
- real executions of `bash` (including a workspace write), `skill`, a named
  `fixer` child and a configured MCP tool, with the fixture MCP server's
  `tools/list` used as the bounded mount-ready probe;
- all provider requests used the dummy `apiKeyEnv` reference and the value
  never appeared in worker output;
- a runtime chain run that exhausts the free endpoints while paid and
  unknown-price candidates are admitted by policy but never called (fixture
  counters stay zero), then succeeds on the free chain once the endpoint
  recovers;
- a real HTTP `enpoi-provider-sync` pass that adds and removes a free member
  from the native group across a restart, writing only the worker profile
  copy while the source patch hash stays unchanged;
- W2 route fallback (`free-a` failing, `free-b` running), effort recorded in
  `model/selection`, tool-group attach visible to the first turn, cwd,
  system-append/persona present in the model request, payload-bound requestId
  replay/conflict, and a paid switch refusal;
- W3/W4 approval, multi-question/free-text answer, exact-once receipts,
  summary/choices/job+fence, one-hub-answerer parking, park-timeout expiry,
  host-restart expiry, a second job not inheriting a grant, and a fence change
  or revocation ending the standing grant.

`profile/web/tests/worker-seed.spec.ts` covers the seed safety properties:
small link-farm size, no copied secrets, atomic refresh, overlap/symlink
refusal, leftover-generation refusal, and release-owned dependency links when
the source is a different operator profile.

Known bounds: no live provider account, no real OAuth rotation (D4 remains
open), no W3b nested-subagent asks or W7 result rendering, no process-level
plan-mode entry, and no real remote-device MCP/browser test. The worker
inherits the operator's non-secret `enpoi-orchestration.permissions` subtree
from the source home settings; other settings sections stay out of the
snapshot.
