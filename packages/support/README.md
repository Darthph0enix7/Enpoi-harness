---
description: "Package map for test-support fixtures: synthetic provider endpoints used by keypool and model-routing suites."
kind: "package-group"
---

# support/ — test fixtures

## Summary

The support group holds test-only fixtures that speak an external protocol
without a real service. They exist so provider, routing, and keypool suites can
exercise production adapters deterministically.

## Packages

| Package | Role | ctx key |
|---|---|---|
| [`fake-openai/`](fake-openai/README.md) | Synthetic OpenAI-compatible proxy with scripted quota, failure, and SSE behavior for keypool matrix tests | — |

## Related documentation

- [LLM streaming](../../docs/subsystems/llm-streaming.md) — the provider protocol these fixtures emulate.
