---
description: "Shared Tailscale CLI probe: installed, running, logged in, node identity, serve mapping, and reachability."
kind: "package-library"
---

# @deepseek-ai/dsh-tailscale-probe

## Summary

One projection of `tailscale status --json`, `tailscale serve status`, and a
bounded HEAD probe. The CLI, the Host `connections` plugin, and installer
summaries read the same record so they cannot disagree.

## Use this package

```ts
import { probeTailscale } from '@deepseek-ai/dsh-tailscale-probe'

const record = await probeTailscale({ webPort: 3080 })
```

Every side effect (binary lookup, capture, reachability) is injectable for
tests.

## Known Limitations

Reachability is a single bounded HEAD/GET; a served URL that requires an
interactive login can read as unreachable.
