# 19 — Automation tasks and Remote connection

Two Web-only operator surfaces that the Creator is expected to explain and operate: Host-wide **automation tasks** (scheduled prompts) and the browser **Remote connection** (QR / private-link sign-in). The TUI has a read-only Remote page (17) and no task manager; both are deliberate Web surfaces, not broken mounts.

## 1. Automation tasks in plain words

A task is a **durable Host-wide alarm with a prompt**. It is not a shell cron job and it is not a subagent:

- **name** (`title`) — the operator-facing label.
- **prompt** — the instruction delivered when the task fires.
- **schedule** — one occurrence (`at`/`after`), a fixed interval (`everySeconds`), a daily/weekly local time, or an RFC 5545 `rrule`.
- **target** — where the prompt is delivered:
  - `this_session` — the Session that created the task (reminders, follow-ups);
  - `new_once` — one new Session, opened at the first delivery and reused;
  - `new` — a fresh Session for every occurrence (recurring reports).
  A new Session inherits the creating Session's working directory and preset. `new` is rate-limited by the Host's `newSessionIntervalSeconds` (default one minute).

There is no separate "agent" or "provider/model" field on a task. The **agent is the preset of the target Session**, captured from the creating Session and stored in `target.create.agentPreset`; the **provider/model is the target Session's model route** (its seat/persona chain or the deployment default). To run a task on a different seat or model, create it from a Session already on that preset/route, or switch the reused target Session.

A delivery is an ordinary user-role message from the schedule service. The target Session then runs a normal turn under its own permission policy. That is why an unattended run can still stop on an `ask` row (bash is the common one): there is no human to approve it. Set the target seat's permissions for unattended work deliberately (or grant the specific commands); do not assume the creating turn's Full-access choice carries over.

Where runs land: in the target Session's transcript (same Session for `this_session`/`new_once`, a new Session for `new`). The Automation page lists every task; the Session header clock lists the tasks that target the open Session; the task detail shows delivery history. Deleting a task does not retract a message already queued.

## 2. The tool and its schema

`@deepseek-ai/dsh-tool-schedule` registers four tools over the Host `ctx.schedule` service:

| Tool | Args | Notes |
|---|---|---|
| `schedule_create` | `title`, `prompt`, `rrule`, `target` | `target` is `this_session` \| `new_once` \| `new`; returns the task including `id`, next `scheduledAt` (UTC) and `scheduledAtLocal` |
| `schedule_list` | optional `active`, `limit`, `offset` | Host-wide, not session-scoped; active first by next occurrence |
| `schedule_view` | `id` | one task |
| `schedule_edit` | `id`, `action: update\|delete`, optional `title`/`prompt`/`rrule`/`target`/`active`, `expectedUpdatedAt` | `delete` returns `{deleted:true}`; a stale `expectedUpdatedAt` is `schedule_conflict` |

`rrule` is a DTSTART line plus an RRULE line. A one-shot is `DTSTART:<UTC>Z\nRRULE:FREQ=DAILY;COUNT=1`. DTSTART must be in the future. The Host `schedule` service and the Web page are mounted by the `web-app` bundle; the tools are mounted only by `preset-creator` (the `automation` tool group, doc 05). `schedule_create`/`schedule_edit` are `allow` in the shipped permission defaults because the management guidance authorizes a change only at the operator's explicit request; an operator can raise any of the four to `ask` in the Permissions UI.

## 3. How the Web examples work (and the trap fixed in this release)

The Automation page's "New"/"create in a session" entry and the eight recommendation tiles (Daily brief, Weekly review, …) used to open a **default** Session with the request in the composer. On this profile that is the orchestrator seat, which does not mount the scheduler, so the model could only reply with prose and "nothing happened".

Every starter now goes **through the slash command** so the composer and the agent share one path. The page opens (or reuses a blank) Session on the **creator** preset, which owns the `schedule_*` tools, and prefills its composer with `/automation <request>`: the generic New entry leaves `/automation ` for the operator to complete, and each tile inserts its own `recommend.*.prompt`. Sending runs the registered `/automation` command exactly as if typed; it hands the trailing request to the Creator, which creates the task with `schedule_create`. The plugin starters work the same way: the "Create your own plugin" row and the sidebar/conversation/rightbar creation entries prefill `/plugin `, and sending expands it to the Creator opening before the agent receives the request. An Upstream roster without a creator seat falls back to the default. An "automation" intent typed into an orchestrator/sysadmin Session is a hand-off: those seats do not advertise the tools.

Starter drafts are replaced, never appended: a blank Creator Session that already holds one of these `/automation` or `/plugin` drafts is reused, while a genuine unsent draft is left untouched and the starter lands in another blank or a new Session.

The manual "Create" flow (the pencil entry) writes the task directly through the Host Remote API without a model turn; it is the deterministic path when the operator already knows the schedule.

## 4. Operating and testing tasks

- Web page: sidebar → Automation tasks. `New` opens a creator draft; the pencil opens the manual editor; rows show next run, status, delete.
- Verify the scheduler end-to-end without waiting for a model: create a one-minute `every` task targeting a scratch Session with a harmless prompt, wait for the delivery, then delete it. On a scratch Host, use the Host Remote API directly (`schedule/create` → `schedule/catalog` → `schedule/edit delete`) or the Web page.
- A task that does not fire: check Host time zone vs the rule's TZID, the task `status` (paused/ended), and the Host log for `dsh-schedule`; a task whose next occurrence is in the past after downtime delivers only the latest missed occurrence.
- A task that fires but the run stops: the target Session hit an approval ask. Inspect its transcript; grant the needed permission or lower the risk of the prompt.

## 5. Remote connection

`client-remote-connection` is **browser sign-in for a Host**, not the tailnet/peer data plane:

- The Remote connection settings page shows the Host's advertised URL, whether browser sign-in is available, token-login state, and the QR/pairing invitation state.
- **QR invitation** — a phone/tablet scans a short-lived QR to pair as a browser; the owner approves the pairing.
- **Private token login link** — a link carrying a browser credential; possession is the credential, so treat it like a password.
- **Owner-approved pairing** — the Host owner approves a browser; pairing can be revoked from the same page.
- It is orthogonal to the Enpoi tailnet tokenless admission (D23/D46) and to peer/worker tokens. A loopback-only Host correctly reports "cannot sign in from another device": start the Host with `--public-url https://<fqdn>:<port>/` when it is reachable through a proxy, or use the tailnet address.
- The TUI Remote page (17) is a read-only status view; QR scanning and pairing need a browser/camera, so they stay in Web.

## 6. Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Clicking a recommendation opens a chat that only replies | Session ran a seat without `schedule_*` | open it on the creator preset (the page does this); check `tool_groups`/preset rows |
| `schedule_create` says "not future" | DTSTART in the past or a clock/TZ mismatch | compute a future instant in the rule's zone |
| Task exists but never runs | paused/ended, past rule, or scheduler disabled | `schedule_view`, check status and Host log |
| Delivery runs but stalls | target Session asks for approval | grant the row or run the task on a seat configured for unattended work |
| Remote page says "cannot sign in from another device" | Host bound to loopback and no `--public-url` | start with the reachable URL; local loopback still needs the token link |
| Token link rejected | expired/rotated credential or wrong authority | re-open the current launch URL; re-pair the browser |
