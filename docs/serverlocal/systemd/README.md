# systemd units

`dsh-worker@.service` is a separate opt-in worker template. See the [Jarvis worker profile](../../creator/16-jarvis-worker-profile.md#confinement-and-evidence) for isolation, required drop-ins, and verification. The installer never starts it.

The other units are the **serverlocal operator's hand-written dev units**. They
are quarantined here, outside the shipped `profile/web` tree, because they
hardcode serverlocal paths, node, IP, and hostnames (`/home/adam`,
`100.122.163.25`, `serverlocal.pike-acrux.ts.net`). The installer's profile copy
and `ds sync` ignore `docs/serverlocal/`, so these files cannot be installed on
another machine by accident. They are **not** generic installer input and must
not be installed as-is.

- `dsh-web.service` — source-checkout web service on `127.0.0.1:3080` with the
  serverlocal trusted-host list, the lockfile `ExecStartPre`, and the skin-guard
  `ExecStartPre`.
- `dsh-tailnet.service` — `socat` forwarder binding the serverlocal Tailscale IP;
  its `ExecStartPost` also claims the tailnet HTTPS port (`tailscale serve
  --https=8443 off` then `--bg`), the same shape the installer generates with
  the configured port.
- `dsh-skin-guard.path` / `dsh-skin-guard.service` — watches
  `~/.dsh/skin-center-active.json` and restores the summer-liquid-glass skin
  (the script is `scripts/dsh-skin-guard.mjs`; the serverlocal unit expects it at
  `~/.local/bin/dsh-skin-guard.mjs`). The cross-platform guard is the in-process
  `dsh-enpoi-skin-guard` profile plugin; these units stay serverlocal-only
  belt-and-braces.

## Fresh installs

The canonical installer (`scripts/install.sh`) does not copy these units into the
profile (the old `profile/web/systemd/` path is ignored as well). Generate a
per-machine unit with:

```sh
dsh service install
```

which writes a unit generated for the local user (`dsh` refuses non-loopback
binds by design). When the Tailscale CLI is present and logged in,
`dsh service install` also writes the
`--trusted-host <device>.<tailnet>.ts.net:<port>` entry (port from
`DSH_TAILNET_PORT`, default 8443) and claims that HTTPS port with
`tailscale serve --bg`. On Linux the canonical installer additionally installs
its own generated `dsh-tailnet.service`, whose `ExecStartPost` re-claims the
port after the forwarder starts, so the claim is re-taken on boot and on
`systemctl --user restart dsh-tailnet`.

The generated unit never pins a Node version: it prefers the installer's
version-independent link `<prefix>/runtime/node/current/bin/node` when that
exists and otherwise uses the Node path the installer recorded in
`install-state.json`, so a Node bump rides the `current` re-link instead of
orphaning the service. These serverlocal copies still hardcode the machine's
nvm Node (`~/.local/share/nvm/v22.22.2/bin/node`) — part of why they are
operator-copy by design, not shipped input.

The serverlocal web unit also carries
`--trusted-host serverlocal.pike-acrux.ts.net:8443`; that port must match the
`DSH_TAILNET_PORT` used by `ds serve` (default 8443), or the Host/Origin fence
answers 403 for the served HTTPS origin. The harness owns that port: another
service claiming it is a misconfiguration. Recover with
`systemctl --user restart dsh-tailnet` (the generated unit re-takes the port),
`dsh service restart`, or `ds serve`; do not add a firewall rule, because
`tailscale serve` is tailnet-only by design.

## Sync guard

`ds pull` skips any repo unit whose text references a `/home/<user>/` path that
is not the current user's home, so another operator's unit cannot be installed
by accident. If you intentionally maintain cross-machine units, use `%h` for
the home directory (as `dsh-web.service` does for `HOME`/`DSH_HOME`) and keep
absolute paths out of `ExecStart`.
