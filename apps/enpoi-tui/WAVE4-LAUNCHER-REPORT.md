# WAVE 4 — launcher, build stamp and Web-over-Tailscale hotfix

Branch `enpoi/wave4` · worktree `wt-w4`.

## Root cause
Adam ran the stable root `try-it/real-up.sh`, which still launched `wt-4s`.
The root scripts are now thin `exec` wrappers into `wt-w4/try-it/*` (Adam's
originals saved as `*.bak-wt4s`). The exact root command was re-run in tmux
120×40 and the footer shows `enpoi/wave4 dd4506c5`.

## Changes
- **Build stamp / stale guard.** Launchers compute branch+commit from the
  worktree, print `TUI build: … (path)`, and export
  `DSH_TUI_BUILD_{BRANCH,COMMIT,PATH}`. The TUI shows the stamp in the footer
  corner and Launchpad, and `/version` prints version + build + path.
  Any `src/` file newer than `lib/types/index.js` refuses to launch with the
  exact `npm run compile:src` command.
- **Web over Tailscale.** Real uses fixed port **3190**, mock **3191**
  (checked free with `ss`). Host launchers pass
  `--trusted-host 100.122.163.25:<port> --trusted-host serverlocal:<port>` and
  start `socat TCP-LISTEN:<port>,bind=100.122.163.25,fork,reuseaddr
  TCP:127.0.0.1:<port>` in their own process group. Cleanup kills Host, mock
  and socat.
- **Persistent Web banner.** Launchers write Tailscale + MagicDNS + loopback
  URLs with the token to `WEB-URL.txt` (0600), print them before the TUI, and
  expose `/web` inside the alt screen. `/web-url.sh [real|mock]` (root wrapper
  included) reprints the token URL for a running Host.
- **Side panel key.** `Ctrl+B` opens/focuses the panel **from chat** (`/panel`
  also works); the start banner and `/help` name it. `←/→`/`[`/`]` switch
  panels, Esc returns, `z` zooms.

## Verification
- Exact root `bash /data/enpoi-merge-20261127/work/tui-fork-spike/try-it/real-up.sh`
  in tmux 120×40: new build footer; no thumbs; resize 30×10 → 120×40 keeps the
  same session; Ctrl+B opens the panel in chat; Esc×5 leaves a usable
  composer; `/` opens commands; `/version` and `/web` work.
- Banner raw PTY capture contains build, Tailscale/MagicDNS URLs and the side
  panel hint; `WEB-URL.txt` has all three URLs; ports 3190/3191 are bound on
  `100.122.163.25` and `127.0.0.1`.
- `curl` against `http://100.122.163.25:3190/?token=…` returns 303 → 200 with
  a cookie and `<title>Enpoi Harness`; a second tokenized request mints again
  (token is **not** single-use); `http://serverlocal:3190/` returns 200.
- Mock root launcher (temp HOME) writes 3191 URLs and socat listens.
- Stale guard tested by touching a newer file under `src/`: launcher exits 1
  with the rebuild instruction.
- `wt-4s` side panel: `Ctrl+B` also opens it **after entering chat**; it was
  not broken there. The failure Adam saw was the stale root launcher/build
  (and Ctrl+B has no effect on the launchpad surface, which is why the key is
  now named in the banner and help).

Gates: typecheck, compile, i18n, agent-capabilities, theme-contrast,
model-picker groups, save-location, help-scroll green. `verify-command-hold`
fails on the same `kernel` assertion in wt-4r/wt-4s (baseline, not this
change). All test hosts/TUIs/socat and the loopback discovery server were
stopped; ports 3190/3191 are free.
