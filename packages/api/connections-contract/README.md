---
description: "Dependency-free Connections wire contract shared by the Host, Web UI, TUI, CLI, and the Phase 2 pairing lane."
kind: "package-library"
---

# @deepseek-ai/dsh-connections-contract

## Summary

`ConnectionsStatus`, listener/address/Tailscale records, the `connections`
Remote namespace shape (`status`, `setRemote`), and the Phase 2 `pairs.*`
extension point. The package has no runtime dependencies so every surface can
import the same types.

## Use this package

```ts
import type { ConnectionsStatus } from '@deepseek-ai/dsh-connections-contract/types'
import { CONNECTIONS_NAMESPACE, CONNECTIONS_STATUS_CHANGED } from '@deepseek-ai/dsh-connections-contract'
```

## Known Limitations

Phase 3 is the current surface: the contract describes the live status/switch
namespace and the selective-sync types both front doors use. The Phase 2
pairing shapes were superseded by the concrete `connections.pairs` namespace
in `@deepseek-ai/dsh-api-remotes`.

## Table of Contents

- [Summary](#summary)
- [Use this package](#use-this-package)
- [Known Limitations](#known-limitations)
- [Dev Note](#dev-note)

## Dev Note

The package is deliberately dependency-free and exports only types plus two wire
constants, so the Host, Web UI, TUI, CLI, and pairing lanes can share one
`ConnectionsStatus` shape without pulling a runtime. Keep new members type-only;
runtime behavior belongs in `@deepseek-ai/dsh-api-remotes`.
