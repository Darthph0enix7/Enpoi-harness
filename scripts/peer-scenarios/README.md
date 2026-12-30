# Real-process peer connection scenarios

`run.sh` enters an unprivileged user+network namespace (`unshare -rn`) and runs
`run.mjs` there. The driver builds a small lab and boots real `dsh web`
processes, one per device, with their own `HOME`, `DSH_HOME`, and network
namespace:

- two bridges: `10.50.0.0/24` (LAN) and `100.64.0.0/24` (simulated second
  address range, classified as tailnet by the address rules);
- one veth pair per device per bridge, so each device has its own addresses;
- a dummy `systemctl` and `tailscale` first in `PATH` (they log and exit 1);
- a local scripted model plugin (`scripted-model.mjs`) — no network model calls;
- the frozen `profile/web` copied into each device's private `DSH_HOME`, with
  the remote switch seeded in the profile's own `cordis.patch.yml` so
  `connections/setRemote` can mutate it.

Nothing outside the namespace is touched: no live service, port 3080, `~/.dsh`,
Tailscale settings, or other worktree.

## Run

```sh
bash scripts/peer-scenarios/run.sh
```

Environment:

- `DSH_SCENARIO_TMP` — scratch root (default
  `/data/enpoi-merge-20261127/work/w156-conn-tmp/scenarios`).
- `DSH_SOAK_MS` — enable scenario 10 for this many milliseconds (e.g.
  `1800000` for 30 minutes).
- `DSH_SOAK_ONLY=1` — boot one pair and run only the soak.
- `DSH_MIXED=1 DSH_OLD_REPO=/path/to/old-worktree` — run the mixed-version
  checks against a second checkout (the old worktree must be built and its
  `profile/web` installed).

## What this does not prove

- Real Tailscale: the second range is a plain veth bridge with `100.64.0.0/10`
  addresses. MagicDNS, `tailscale serve`, ACLs, and WireGuard are not exercised.
- Real systemd or a real host reboot: restarts are process restarts in the same
  network namespace.
- Real packet loss: link loss is a bridge port down/up, not a lossy link.
- The requested tag `v0.2.3-enpoi.2.80` does not exist in this repository; the
  mixed-version run uses `v0.2.3-enpoi.2.79` (the newest 0.2.3 tag before the
  range-negotiation commits).
