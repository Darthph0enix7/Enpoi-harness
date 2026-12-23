---
description: "Seed the keyless Kilo Gateway route on a fresh install, and run the opt-in read-only sysadmin investigation that feeds the system profile."
kind: "package-reference"
---

# @deepseek-ai/dsh-host-first-run

English | [中文](README.zh.md)

## Summary

Two first-run facts of a new harness home. The seed writes the keyless Kilo Gateway route so the shipped `free` model group has members, and stores the default model, keeper, and compaction seats as group-only (`provider: ''`, `model: ''`, `chain: free`) on a fresh settings document; the route lives in the user layer, so the Models page can remove it and a marker stops re-seeding. Existing seed-owned rows are migrated to group-only while operator choices are left untouched. The system analysis is explicit opt-in from the setup wizard or the frame-wide chip: one bounded, read-only sysadmin session investigates this machine over six checklist stages and publishes a structured `system-profile.json` plus a generalized `system-profile.md`. Nothing schedules a run.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

Mount the seed row where a fresh install should talk to a model with no key. The seeded route names the public gateway endpoint `https://api.kilo.ai/api/gateway` and never a machine-local server.

```yaml
- name: '@deepseek-ai/dsh-host-first-run'
  config:
    enabled: true
    provider: kilo
    model: baidu/ernie-5.5-flash-preview:free
    chain: free
```

Mount the analysis routes where browsers can reach them, and the context row inside the sysadmin agent preset.

```yaml
- name: '@deepseek-ai/dsh-host-first-run/analysis'
  config:
    provider: ''
    model: ''
    chain: free
    preset: sysadmin
    permissionPreset: system-analysis
    timeoutMinutes: 15

- name: '@deepseek-ai/dsh-host-first-run/context'
```

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Run the seed when no marker is stored |
| `provider`, `model`, `chain` | `kilo`, `baidu/ernie-5.5-flash-preview:free`, `free` | Seed route id and free catalogue model used to give the group members; the analysis row defaults to blank provider/model plus `chain: free` (group-only) and stays configurable |
| `displayName` | `Kilo Gateway` | Display name written into the route profile |
| `api` | `openai-completions` | llm-pi-ai wire protocol the route declares |
| `baseURL` | `https://api.kilo.ai/api/gateway` | Gateway endpoint the route names |
| `apiKeyEnv` | `KILO_API_KEY` | Credential reference the route names |
| `keyless` | `true` | Whether the route accepts keyless requests |
| `seedVersion` | empty | Marker; any stored value means the seed already decided |
| `routes` | `true` | Register `/system-analysis/start`, `/status`, `/context`, `/accept`, `/reject`, and `/seen` |
| `preset` | `sysadmin` | Agent preset that investigates; it is mounted for that one session |
| `permissionPreset` | `system-analysis` | Permission preset enforced on the investigation session; it confines writes to the run's own scratch workspace without approval prompts, since no operator watches the run |
| `timeoutMinutes` | `15` | Hard bound on one investigation |

The run is a singleton and only ever starts on an explicit client action. `start` answers the current view while a run is live or settled, `status` never changes it, `context` returns the stored document or null, `accept`/`reject` record the operator's decision, and `seen` records the one-time marker that retires a displayed-but-undecided review without touching the files; it is a no-op without a stored profile or once a decision exists. The investigating agent keeps a todo list whose items are the checklist sections, and the host maps that list onto the chip's stage rail; the agent writes `profile.json` and `system-profile.md` into the run's scratch workspace with the ordinary `write` tool, and the host copies both to the harness home. A missing agent runtime, unknown preset, or expired bound fails the run with its reason in the job view and leaves the harness untouched.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The seed waits for the Loader to settle (`ctx.root.loader.await()`) so the `llm-pi-ai`, `agent-default-model`, `enpoi-orchestration`, and `first-run` entries are active, then writes the provider route, the group-only default seat and keeper/compaction personas (blank provider/model plus `chain: free`), and the marker. A one-time migration on the next boot rewrites seed-owned rows that still name the seeded keyless provider, a free model, and the `free` group to group-only, and also rewrites a chainless free kilo default seat (the row older builds' `implicitFree` treated as the Free group) to group-only while keeping its `reasoningEffort`; it then records the new `seedVersion` so a later owner pick stays a single model. A chainless free persona row is left alone and reported. The shipped free model's route entry carries `cost: { input: 0, output: 0 }`, because the shipped `free` group selects zero-priced models and must contain the default before the first discovery pass (an operator's paid model override keeps no price claim). Each piece is checked independently: a boot that crashed after the route write still writes the missing seat and personas, an existing route key or operator persona assignment is never overwritten, and the marker lands last so a failed write is retried. The personas name the route just seeded; a profile without the fleet namespace skips that one write instead of failing the seed. A failure logs one warning and leaves the marker unset. A settings document that already carries other provider routes and not the seeded one is a configured install: the seed writes only the marker, so operator routing and persona edits survive every later boot.

One investigation is one root agent session on the configured preset: the runner resolves the preset, pins its revision (`acquireScope`), clears its scratch workspace under the harness home, creates the session with `cwd` there, sets the configured permission preset, titles it, and sends the checklist prompt as the opening user message. The prompt binds the agent to a read-only investigation of the host, requires the exact todo items that drive the stage rail, names the six checklist stages (machine, usage, hosting, networking, tooling, write profile), and carries the generalization rules: no exact version numbers, folder/repo/project names, domains, IP addresses, or hostnames, no inventories, hardware only in classes, and every claim grounded in what was actually observed without citing the probes. It asks for `profile.json` plus `system-profile.md` (around 60 to 120 lines, opened by the `## At a glance` summary) in the workspace. The runner follows the session's `todo_write` events for stages, waits for the turn to close, validates the two files, allows two bounded corrective turns, then writes `system-profile.json` and `system-profile.md` atomically, archives the investigation session — the transcript leaves the session list but stays restorable through Unarchive — and removes the run's scratch workspace. A published document that still carries exact machine facts (an IPv4 address, a dotted version number, or a domain-like string) is stored anyway and logged with the matched facts, so the run never fails on style alone. The stored document header adds only the investigation's provenance; it carries no timestamp, so the document stays stable between runs. The whole run is cancelled by the configured time bound and by the plugin lifetime.

The context provider reads the document per assembly and falls back to `DEFAULT_SYSTEM_CONTEXT`; when the JSON is present it prepends one bounded essentials line read from it.

[`src/index.ts`](src/index.ts) owns the seed, [`src/analysis.ts`](src/analysis.ts) the runner and routes, [`src/investigation.ts`](src/investigation.ts) the session, prompt, stage mapping, and workspace, and [`src/context.ts`](src/context.ts) the preset-scoped contribution. No runtime invariant companion is published: the stored document is the only durable fact and it is read back in tests.

</details>

-----

<a id="model-experience"></a>
## Model Experience

### Request context and condition

#### What the model sees

A sysadmin session receives one dynamic context entry, `system-analysis`. Before any investigation ran — or after the operator rejected the document — its text is this verbatim default; once a profile is stored, the entry is one essentials line read from `system-profile.json` (host kind, CPU, memory, GPU, disk; absent fields are omitted) followed by a reference to the full document.

##### Default (nothing stored)

```markdown
System profile: no analysis is stored for this machine yet.
Hardware, operating system, service and hosting facts are unknown here.
Confirm them with read-only commands before acting, or run the system analysis.
```

##### Stored profile essentials

```markdown
System profile essentials: server; CPU server-class x86-64, 28 threads; memory 64 GiB class; GPU discrete accelerator, 24 GB class; disk SSD storage, moderate headroom.
Read $DSH_HOME/system-profile.md for this machine.
It is the living, full record of this host; the structured profile sits beside it as system-profile.json.
Confirm anything the document does not state with read-only commands.
```

#### Token effect

One context block per assembly, bounded by the essentials line plus three reference lines; the full document is never inlined. The analysis row itself adds no prompt sections and no tools.

#### KV Cache effect

The context text is stable between investigations, so the sysadmin prefix caches normally; a completed investigation replaces the text once, and later turns stay stable. The investigation session's own prompt is written once per run.

## Known Limitations and Deferred Work

- The sysadmin preset must mount `@deepseek-ai/dsh-host-first-run/context`; the fork profile owns that row. The harness repository ships the export only.
- The analysis starts only on an explicit action (the agents step or the chip); once a profile is accepted, rejected, or marked seen, nothing re-offers a run. An ignored profile keeps its files and records `seen`.
- The investigation session runs the shipped `system-analysis` preset (workspace-write sandbox, approval `never`) scoped to its own scratch workspace so the agent can drop the two artifacts; the host outside that directory stays read-only to it, and the prompt forbids every other mutation.
- Enforcement depends on the deployment naming its permission presets; an unavailable `permissionPreset` logs a warning and continues with the prompt's read-only rule alone.
- The investigation session is not attached to a Workspace, so it appears in history but not in a workspace's session list.

### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
