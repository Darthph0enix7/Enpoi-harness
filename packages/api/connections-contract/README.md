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

Phase 1 ships the status/switch contract; `ConnectionsPairsContract` is a
placeholder Phase 2 fills.
