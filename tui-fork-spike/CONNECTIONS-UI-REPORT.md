# Connections UI — compact single-control redesign

Branch: `enpoi/connections-ui` (new branch from `enpoi/release-2.4` = `1a01e6e049`)
Worktree: `/data/enpoi-merge-20261127/work/release/wt-connui`
Toolchain: Node `v24.22.3`, pnpm `11.28.5`, frozen offline install (root + the
nested `apps/enpoi-tui` project). No Oracle.

All proof work was scratch-only. A scratch `systemctl` wrapper refused
`dsh-web.service` / `enpoi-worker.service` for the whole run; every Host used a
scratch `DSH_HOME`, scratch units/state, and scratch ports. Live `~/.dsh`,
`~/.dsh-worker`, the live units, `tailscale serve`, and `~/Jarvis_V2` were never
touched. Nothing was pushed to `stable` or `beta`.

## What changed

### Web — one compact device card, one QR surface

The old page stacked a 240 px QR for every advertised address. The new page is

- **This device** in one card:
  - reachability chip derived from what is actually bound (`Local only` /
    `LAN` / `Tailscale`), the Remote switch with an **inline restart confirm**,
    and a refresh icon;
  - the best-ranked reachable address as the primary row (copy + reveal for a
    token-bearing URL + `Show QR`);
  - every other address in a compact row (`label · URL · copy · small QR`);
  - one subtle Tailscale line only when the Host is actually exposed without
    `serve`; a download link when Tailscale is missing; **nothing** when served.
- **One QR sheet** (`Scan to connect`) opened on demand:
  - one `SegmentedControl` between the reachable addresses, defaulting to the
    best-ranked address;
  - exactly one QR visible at a time; selecting another address changes the
    code, never stacks a second one;
  - the upstream phone/browser login is folded into the same sheet
    (`Sign in a phone/browser`, one-time code, countdown, regenerate/cancel);
  - token-bearing links are masked with a reveal toggle and copied in full;
  - owner approval for browser sign-ins (`PairingRequests`) appears inside the
    sheet only when a request or a read failure exists.
- **Paired devices** is a compact list, not a card wall:
  - status dot, name, short fingerprint, last seen, and a `⋯` menu
    (rename / re-key / remove);
  - `Pair a device` opens one sheet with `Show code` (QR + one-line code +
    10-minute countdown + copy) and `Enter code` tabs;
  - pending joins are an inline amber banner at the top of the page **and** a
    global toast with Accept/Deny. The toast is suppressed while the page (and
    its banner) is visible so the two never overlap; it is the global
    affordance when Settings is closed.
- **Sync seat**: `settings.connections.sync` is declared and rendered after the
  paired-device seat. This lane implements no sync; the parallel
  `enpoi/connections-p3` lane can register there without touching this page.

All 8 shipped locales (`en`, `zh`, `ja`, `es`, `fr`, `de`, `ru`, `pt`) were
updated for every new or changed string. The page uses only `--dsw-*` tokens
and existing primitives (`Tag`, `Switch`, `Sheet`, `SegmentedControl`, `Menu`,
`Toast`, `StateDot`, `Button`, `Input`). It was verified at 1440 and 390 in
light and dark.

### TUI — same compaction, QR on demand

The Host Settings → Connections page now renders one status line, the switch,
the primary URL, a compact other-address list, a pending banner, and compact
paired rows. `q` opens an on-demand QR overlay for the primary login URL (no QR
sits in the list). The terminal QR encoder is a small byte-mode/ECC-L encoder
(versions 1–10, mask 0) and was checked cell-for-cell against the `qrcode`
package for five payloads (0 differing modules). A payload too long for version
10 is shown as its URL instead of throwing. `e` renames a selected pair, `x`
re-keys, `d` denies a pending request, Enter accepts it. TUI `typecheck` passes.

### Host — one owner per Remote namespace

The 2.4 candidate had two services on `connections`:
`dsh-host-connections` (P1: `status`/`setRemote`) and the peer service (P2:
`pairs.*`). P2 now binds **`connections.pairs`**:

- `packages/api/peer/src/connections/service.ts` binds namespace
  `connections.pairs` and exports `list`, `pending`, `invite`, `join`,
  `joinPoll`, `accept`, `deny`, `remove`, `rename`, `rekey`, `advertise`,
  `watch`;
- the Web pairs controller and the TUI adapter call
  `connections.pairs/<method>`;
- the contract comments state the split; `ConnectionsRemoteNamespace` remains
  the P1 shape.

New guard: `packages/api/remotes/tests/connections-namespace.host.spec.ts`
instantiates both real Host services and asserts the namespace map is exactly
`{ connections: [connections], connections.pairs: [connectionsService] }` and
that every namespace has exactly one provider.

Two related fixes found while proving the switch:

- `ConnectionsService.Config` marks `remote.enabled` **volatile** so
  `setRemote` can write it through the settings service;
- the web-app bundle seeds `connections.remote.enabled: false` so a fresh
  profile has a writable settings document.

### `profile/web/build-plugins.sh`

`NODE_BIN` may now be a Node **installation directory**: the script resolves
`$NODE_BIN/bin/node` or `$NODE_BIN/node`, rejects a directory with no binary,
and requires a real executable file. `scripts/profile-build-freshness.spec.ts`
adds a regression case that passes `dirname(process.execPath)` as `NODE_BIN`.

## Gates

| Gate | Result |
|---|---|
| `pnpm run typecheck` (5 gates) | **5/5 PASS** |
| `pnpm run build:official` (10 gates) | **10/10 PASS** |
| `gen-cli-help --check` | PASS |
| `gen-config-catalog --check` | PASS |
| `gen-client-catalog --check` | PASS |
| `gen-cordis-catalog --check` | PASS |
| `gen-tool-catalog --check` | PASS |
| TUI `typecheck` (`tsconfig.typecheck.json`) | PASS |
| Client + guard + build-script tests | **395/395 PASS** |
| TUI QR encoder vs `qrcode` (byte mode, mask 0, 5 payloads) | 0 differing modules |

Test files added: `connections-pairs.client.spec.tsx` (list, menu, both pair
tabs) and `connections-namespace.host.spec.ts` (single-provider guard). The
existing device/apply specs were updated to the one-QR sheet.

## Two scratch Hosts and the pair

- A: `127.0.0.1:3199` (LAN proof: `192.168.188.139:3199`), scratch
  `DSH_HOME`, `DSH_CONNECTIONS_ENDPOINTS=http://127.0.0.1:3199`.
- B: `127.0.0.2:3200`, scratch `DSH_HOME`,
  `DSH_CONNECTIONS_ENDPOINTS=http://127.0.0.2:3200`.
- A invite → B join → A pending showed `serverlocal fp=72f3-71cd-819d-f257` →
  A accept. Both stores list each other:
  - A: `21dcca99… serverlocal http://127.0.0.2:3200`
  - B: `157c0b0d… serverlocal http://127.0.0.1:3199`
- `connections.pairs/list` and `connections.pairs/pending` answered over the
  authenticated Web gateway on both hosts.
- The CLI join poll hit the 10-requests/minute anonymous limiter before the
  accept in one run; `connections.pairs/joinPoll` completed the pairing after
  the window reset (see OBSERVATIONS).

## Screenshots

Folder: `tui-fork-spike/CONNECTIONS-UI-EVIDENCE/`

| State | 1440 dark | 1440 light | 390 dark | 390 light |
|---|---|---|---|---|
| off (`Local only`) | `off-1440-dark.png` | `off-1440-light.png` | `off-390-dark.png` | `off-390-light.png` |
| on-LAN | `lan-1440-dark.png` | `lan-1440-light.png` | `lan-390-dark.png` | `lan-390-light.png` |
| tailnet served | `tailnet-1440-dark.png` | `tailnet-1440-light.png` | `tailnet-390-dark.png` | `tailnet-390-light.png` |

Additional states:

- QR sheet: `qr-1440-dark.png`, `qr-1440-light.png`, `qr-390-dark.png`,
  and the tailnet selector `qr-tailnet-1440-dark.png`,
  `qr-tailnet-390-dark.png`.
- Pair sheet: `pair-show-1440-dark.png`, `pair-show-1440-light.png`,
  `pair-show-390-dark.png`, `pair-enter-1440-dark.png`,
  `pair-enter-390-dark.png`.
- Paired list with the `⋯` menu open: `paired-menu-1440-dark.png`.
- Pending banner: `pending-1440-dark.png`, `pending-1440-light.png`,
  `pending-390-dark.png`, `pending-390-light.png`; global toast:
  `pending-toast-1440-dark.png`, `pending-toast-390-dark.png`.

The tailnet states use a fake `tailscale` on `DSH_TAILSCALE_BIN` that reports
`BackendState=Running` and a serve mapping, as the candidate report did.

## Method / staging note

The screenshots were rendered by the 2.4 candidate harness
(`dsh-harness-0.2.3-enpoi.2.4-linux-x64.tar.gz`) with the rebuilt artifacts from
this worktree copied over it: `apps/web/dist`, the remote-connection client
plugin, the P1 `host/connections` lib, and the P2 `api/peer` lib. The candidate
harness is the same base commit; every Connections byte in the screenshots is
from this branch. The source-built Web client booted to `Loading plugins…` in
this offline source profile (see OBSERVATIONS #2), so the installed profile was
the only stable browser harness available offline. The two-host pair itself was
established on the source-built Hosts first and then carried into the scratch
installed homes; the P2 namespace and pair endpoints were exercised on the
source-built Hosts.

## OBSERVATIONS & BUGS

1. **`setRemote` needed two fixes to be writable, and still did not reflect on
   a manually restarted Host.** The settings service rejects a config field
   that is not marked `.volatile()` (`Plugin entry "connections" has no volatile
   fields`). Marking `remote.enabled` volatile and seeding the bundle config
   fixes the write. On a manually started process (no service unit), the
   persisted setting is written to the profile patch but the running service
   still reported `remote.enabled:false` after a manual kill/start; the managed
   service restart path is the intended route. The LAN proof therefore bound
   the LAN interface directly (`--host 192.168.188.139`) and the chip derives
   from the bound listener, so it is a real LAN state. A service-managed 3199
   restart should be re-proven before release.
2. **Source-profile Web boot hangs at `Loading plugins…`.** With the default
   `base + web-app` profile (and with the full enpoi profile), the source-built
   Host in this offline environment never leaves the plugin boot page, although
   the installed 2.4 profile boots. This is independent of the Connections
   change (it reproduces before the new page is opened) and is why the browser
   evidence uses the installed harness with this branch's built libs. The TUI
   and Headless surfaces are unaffected.
3. **The fake Tailscale serve origin makes the MagicDNS URL the loopback
   origin.** The real `serve` origin is the tailnet DNS URL; the fake reports
   `http://127.0.0.1:3199`, so the tailnet screenshots show the loopback URL as
   the primary and the two tailnet IPs beneath it. The Tailscale chip, the
   no-hint state, and the address selector are the real UI paths.
4. **The anonymous pairing limiter (10/min) is easy to hit with the CLI join
   poll.** `dsh connections join` polls every second; if the owner does not
   accept within ~10 s the joining side gets `too many pairing requests`.
   `connections.pairs/joinPoll` resumed the persisted join after the window
   reset. Lowering the poll cadence or excluding the owner's own accepted
   request from the limiter would make the two-terminal flow less fragile.
5. **The TUI QR is capped at version 10 (about 230 payload bytes).** Longer
   login URLs fall back to the URL text in the `q` overlay. The Web sheet has no
   such cap (qrcode.react).
6. **Pending join expiry is 10 minutes.** The inline banner and toast poll
   separately (15 s and 30 s); a request can expire between screenshots. The
   toast is intentionally hidden while the page and its banner are visible to
   avoid the overlap seen in the first pass.
7. **The screenshot harness is the installed 2.4 profile, not a fresh source
   install** (see Method). This is a staging choice forced by #2, not a UI
   workaround; the shipped UI is the branch's built client.
