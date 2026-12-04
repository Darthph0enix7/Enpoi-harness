---
description: "Connections Host plugin: the remote switch, default-route LAN listener discovery, and the connections Remote namespace."
kind: "host-plugin"
---

# @deepseek-ai/dsh-host-connections

## Summary

Reads the persisted `connections.remote.enabled` setting at boot, exposes the
concrete LAN listener list the Web server binds, adds those authorities to the
Host trust fence, and publishes `connections/status` /
`connections/setRemote` over Typert Remote with a 30-second Tailscale probe.

## Use this package

The shipped Web bundle mounts the row as `connections`; the settings namespace
is `connections.remote.enabled` (default off).

## Known Limitations

The listener cannot rebind live: `setRemote` persists the setting and asks the
managed service to restart. An unmanaged checkout reports `restartRequired`.
