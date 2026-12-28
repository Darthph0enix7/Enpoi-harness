---
description: "Shared models between a verified owner device and a USB stick: the owner broker, the stick provider, and the model stream protocol."
kind: "package-reference"
---

# @deepseek-ai/dsh-llm-shared

English | [中文](README.zh.md)

## Summary

Share named models from a verified owner device with a USB stick over the encrypted relay link. The owner broker stores permissions bound to a stick and machine id, lists permitted models, and streams one request through the owner's own LLM service. The stick registers one provider named after the owner device and removes it when access ends. Provider keys and addresses never reach the stick.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount the owner broker on the owner device and the stick provider on the stick.

### When to choose it

Choose this package when a USB stick should use a model through a verified owner device without receiving the provider key or address. It requires the stick access approval from `@deepseek-ai/dsh-api-stick-access`.

### Minimal configuration

```yaml
- id: llm-shared
  name: "@deepseek-ai/dsh-llm-shared"
  config:
    storePath: ~/.dsh/stick-access/model-permissions.json
- id: llm-shared-stick
  name: "@deepseek-ai/dsh-llm-shared/stick"
```

| Field | Default | Meaning |
|---|---|---|
| `storePath` | `$DSH_HOME/stick-access/model-permissions.json` | Owner permission file. |

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`protocol.ts` owns the `model` stream header, newline-delimited wire messages, strict request validation, bounded line reading, and text cleaning. `permissions.ts` owns the atomic 0600 permission store and fails closed on a damaged file. `owner.ts` is the `llmShared` Host service: it serves the `model` stream kind through `serveApproved`, checks permissions per request, enforces the optional daily token limit, and streams through the owner's LLM service. `remote-service.ts` exposes the owner-only `llmShared` Remote namespace: it checks the stored grant and offerable models, validates the daily limit, and refuses to leave a usable permission when the grant disappears while saving. `remote-types.ts` holds the client-safe views and the forwarded `llm-shared/changed` event. `stick.ts` watches the stick access client, registers one provider named `via <device name>`, and forwards requests over `openApproved`.

| File | Responsibility |
|---|---|
| `src/protocol.ts` | Wire messages, limits, validation, and text cleaning. |
| `src/permissions.ts` | Atomic permission store with fail-closed loading. |
| `src/owner.ts` | Owner broker service and `model` stream handler. |
| `src/remote-service.ts` | Owner-only Remote namespace for model permissions. |
| `src/remote-types.ts` | Client-safe views and forwarded event types. |
| `src/stick.ts` | Stick provider adapter and lifecycle plugin. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Stick access package](../../api/stick-access/README.md) — approval, grants, and the `serveApproved`/`openApproved` stream seam.
- [Relay package](../../api/relay/README.md) — encrypted link, streams, and back-pressure.
- [LLM package](../llm/README.md) — provider registration, chunks, and failure codes.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the owner device's own model adapters, which own all model-visible rendering.

#### KV Cache effect

No direct invalidation; the owner device's adapters own any request-prefix changes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Daily usage is counted from what the provider reports.** A request that starts below the limit may finish above it.
- **Images are accepted only from the same link.** The stick uploads the bytes first; the owner device refuses references it did not receive over that link.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Tests use a scripted LLM adapter, a real local `RelayServer`, and the real owner and stick access classes. They cover streaming, large messages, cancellation, link loss, permissions, daily limits, damaged files, and a search of everything the stick received for the provider key and address.

</details>
