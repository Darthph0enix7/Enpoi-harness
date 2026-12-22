---
description: "Ephemeral feedback triage: one isolated, disposed Kilo session classifies a payload into strict JSON; for users and maintainers of the feedback pipeline."
kind: "package-reference"
---

# @deepseek-ai/dsh-feedback-triage

English | [中文](README.zh.md)

## Summary

Ephemeral feedback triage: one isolated session on the shipped `free` model group classifies a payload into strict JSON, then is disposed with its durable log deleted, so the session rail never lists it. The group decides which member serves the call; `provider`, `model`, and `chain` stay configurable, and the frozen keyless fallback is used only when no group service or member is available. It is one stage of the feedback pipeline: the `sessionFeedback.record` Remote orchestrates collect → triage → submit, and each stage is fail-soft so the local record always succeeds.

## Table of Contents

- [Use this package](#use-this-package)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

<a id="use-this-package"></a>
## Use this package

Mount the plugin with the base composition; it registers `ctx.feedbackCollect` (feedback-collect), `ctx.feedbackSubmit` (feedback-submit, config: `enabled` default true, `endpoint` default `https://enpoi-feedback.kalinsaz123321.workers.dev/feedback`, `timeoutMs` 15000, `retryDelayMs` 500), or `ctx.feedbackTriage` (feedback-triage). Without the plugin the record path still records locally and returns null results.

<a id="known-limitations-and-deferred-work"></a>
## Model Experience

### Ephemeral triage session

#### What the model sees

One isolated triage session runs under the `system-analysis` permission preset and opens with a single user message: the recorded remark plus the shared payload sections as JSON, followed by the strict answer contract (`category`, `severity`, `summary`, optional `details`) and its rules. The reply is parsed as one JSON object; anything else is rejected, the session is disposed without archiving, and its durable artifacts are deleted.

#### Token effect

One request per recorded remark, bounded by the fixed prompt plus the payload; the answer is one JSON object, and any failure returns null without retrying on the record path.

#### KV Cache effect

The prompt is rebuilt per remark with a different payload, so no prefix is reused; the isolated session is disposed after each run.

## Known Limitations and Deferred Work

- The collector reads the live session's event snapshot; cross-session context is out of scope.
- The redactor is focused (secret-looking tokens, emails, home paths); the telemetry waterfall remains export-scoped.
- Triage defaults to the shipped `free` model group (configurable provider/model/chain); an unreachable route degrades to a null analysis.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
