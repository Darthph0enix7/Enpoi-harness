# Automation tasks and Remote connection

## Scheduled tasks

The Host `@deepseek-ai/dsh-schedule` service owns durable, Host-wide tasks; `@deepseek-ai/dsh-tool-schedule` exposes them to a model. A task is a name + prompt + schedule + delivery target. It is not a cron shell job and not a subagent.

- Tools: `schedule_create` (`title`, `prompt`, `rrule`, `target`), `schedule_list`, `schedule_view`, `schedule_edit` (`update` or `delete`).
- `target`: `this_session`, `new_once`, or `new`. A new Session inherits the creating Session's `cwd` and preset.
- `rrule`: `DTSTART` (future, UTC `Z` or `TZID=IANA`) + newline + `RRULE`; one-shot is `FREQ=DAILY;COUNT=1`.
- "agent" on a task means the **target Session's preset** (captured in `target.create.agentPreset`); "provider/model" means that Session's model route. There is no separate task-level provider field.
- A delivery is a normal user-role message. The target turn obeys its own permission policy; an `ask` row (commonly `bash`) blocks an unattended run until the operator grants it.
- Where runs land: the target Session transcript (`this_session`/`new_once`) or a fresh Session per occurrence (`new`).

The Web page is mounted by the `web-app` bundle (`ui-schedule`); the tools are mounted by whichever preset declares `@deepseek-ai/dsh-tool-schedule`. In the Enpoi profile that is the `creator` preset only (the `automation` tool group). Recommendation tiles and "create in a session" open a creator Session, so the tool is present; an Upstream roster without a creator seat falls back to its default.

## Remote connection

`client-remote-connection` is browser sign-in for one Host: QR invitation, private token login link, and owner-approved pairing. It is separate from the tailnet tokenless admission and from peer/worker tokens. A loopback-only Host says "cannot sign in from another device" until started with a reachable `--public-url`. QR/pairing need a browser; the TUI shows read-only status.
