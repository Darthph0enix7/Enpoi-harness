# Release-2 candidate — raw proof evidence (2026-12-03)

All commands are read-only against live data except the private scratch prefix/home
under `/tmp/opencode/r2`. No live `~/.dsh`, `~/.local/bin`, `dsh-web`, `~/Jarvis_V2`,
`~/assistant_v2` was written. The live Web service (127.0.0.1:3080) was queried with
its own token only to compare the session count.

## Access checks (proof D)

Host: candidate `0.2.3-enpoi.2.1`, `--host 127.0.0.1 --port 34139`, scratch home.

| Check | Result |
|---|---|
| `GET http://127.0.0.1:34139/?token=…` | `303` + `dsh-auth-*` cookie |
| `GET /` with cookie, 127.0.0.1 | `200`, `<title>Enpoi Harness</title>` |
| `GET http://localhost:34139/?token=…` | `303` + cookie; `GET /` `200` |
| WS `ws://127.0.0.1:34139/api/remote.mux` no cookie | HTTP `401` |
| WS with cookie | `101 OPEN` |
| WS with cookie + `Origin: https://evil.example` | HTTP `403` |
| WS with cookie + same origin | `101 OPEN` |
| `https://serverlocal.pike-acrux.ts.net:8447/` (private `tailscale serve`) | `200` |
| tailnet IP path (`--resolve serverlocal…:8447:100.122.163.25`) | `200` |
| MagicDNS HTTPS token→cookie→`/` | `303` → `200` |
| `tailscale serve --https=8447 off` | route removed |

## Proof A — live Linux data (2.134 → candidate)

- Scratch home: `rsync ~/.dsh` excluding `harness/`, `.pnpm-store/`, `logs/`; logs copied
  with `--max-size=50m` (`740` top-level session dirs).
- Installed published `v0.1.7-enpoi.2.134` from GitHub into the scratch prefix
  (`A-install-2.134.log`), then `install.sh --update` to the local feed tag
  `v0.2.3-enpoi.2.1` (`A-update.log`). Update exit 0.
- Health: `identity PASS … marker=0.2.3-enpoi.2.1 … cli=0.2.3-enpoi.2.1 (stable, commit
  487ec73)`, `profile PASS`, `shim PASS`, `health PASS`; `service skipped` because the
  private install is `--no-service` (no unit). The manual Host was then booted on
  `127.0.0.1:34139` and probed over HTTP (see D).
- Merge parse: `yaml.parseDocument(..., {schema:'core', customTags:[JsExpr]})` on the
  upgraded `profiles/web/cordis.patch.yml` → **0 errors + 0 warnings**, 1,127,076 bytes.
- Session count: **740** top-level session dirs before and after the update; the Host API
  `session/list` total **1998** matched the live Host at `127.0.0.1:3080` (also **1998**).
- Jarvis `session-4c2ec141-…`: state cursor `76560`, events page `1139` records; prompt
  `READ-ONLY CHECK: Reply with exactly the single word PONG` returned `PONG` at seq
  `76573`, `turn 574 completed` on `cliproxyapi/claude-sonnet-5-5` (`A-jarvis-pong.log`).
- Retired-model rescue: the real Mac backup session `session-d87c7b11…`
  (`kilo/inclusionai/ling-3.2-flash:free`, absent from the catalog) was placed in the
  scratch home and prompted. `model/selection` seq 39 healed to
  `kilo/particle-ai/particle-1:free` (`chain: free`); `request/header` seq 45 used the
  live link; the turn executed; the session was then cancelled and the scratch host
  file it wrote was removed (`A-rescue-d87.log`).
- Effort pill input: `session/modelCatalog` reports `kilo/particle-ai/particle-1:free`
  with 6 reasoning efforts (`minimal low medium high xhigh max`) and
  `opencode-go/deepseek-v4.1-flash` with 3 (`low high max`) (`modelcatalog-trim.json`).
- Preview notice: the upgraded home carries `welcomeNoticeVersion: 2026-08-13.1`
  (stale) and no `welcomeNoticeEnabled`; the compiled gate is
  `welcomeNoticeEnabled===true`, so the upstream notice stays hidden. Shipped
  `fresh-settings.yaml` writes `welcomeNoticeEnabled: false`.
- `/plugin` + `/automation`: present in the vendored TUI command registry
  (`apps/enpoi-tui/src/commands.ts` lines 128–129, 219); the Host command list (6
  commands) is separate.
- Goal scenario (`opencode-go/deepseek-v4.1-flash`):
  - ordinary request + 2 background jobs → **0 `goal/change`**, tools
    `bash,bash,job_output,job_output`, final answer has `ALPHA-DONE` + `BETA-DONE`
    (`A-goal-normal.log`).
  - explicit goal → `create active` seq 20, `complete` seq 70, `roundsStarted: 2`, no
    idle rounds; `numbers.txt` = `1\n2\n3` (`A-goal-explicit.log`).

## Proof B — real Mac pre-update fixture on Linux

- Fresh 2.134 scratch install; live overlay replaced with
  `scripts/fixtures/profile-merge/mac-1.137-pre-update.yml`; the installed 2.134 tree's
  shipped overlay replaced with `mac-1.137-previous-shipped.yml`; `install.sh --update`
  to the candidate (`B-update.log`, exit 0, health PASS).
- Merged overlay parses with **0 errors + 0 warnings** (479,071 bytes).
- `tool-subagent-control/config` identical to `mac-1.137-expected.yml` for
  orchestrator/sysadmin/creator; the added second `customSkillDirs` expression and the
  creator `tool-schedule` unit + `role: creator` match.
- The first `customSkillDirs` item remains the fixture's own `!!js "[object Object]"`
  (present in both the pre-update and previous-shipped fixtures); the direct merge spec
  (`install-profile-merge`, 83 tests) produces the expected semantics when it supplies
  the same base explicitly. See the report's open issues.

## Proof E — update from CLI with the Web surface attached

- Fresh scratch home with `home/harness → prefix/harness` so the update-check plugin
  resolves the real prefix (in the shipped layout `DSH_HOME` is the prefix).
- Candidate Host on `127.0.0.1:34140`; `dsh update` run from the CLI to local tag
  `v0.2.3-enpoi.2.3` (`E-update.log`).
- Web `updateCheck/run` observed **one** run id `1796336458-2744586`: phase `preparing`
  step 2→6→7, target `0.2.3-enpoi.2.3`, then `applying` step 8 (switch) → 9; progress
  text and log tail updated each poll (`E-poll.log`). The record carries the
  service-restart line; the UI restarting notice is driven by the `applying` phase.
- Reconnect: old Host stopped, new `current` (2.3) booted; `GET /` `200`,
  `session/list` OK, `updateCheck/status.current.version = 0.2.3-enpoi.2.3`.
- TUI attach was not exercised (no safe scratch attach path in this environment); the
  Web surface was attached for the run. The installer's service health/restart path was
  skipped because the private install has no unit (`--no-service`).

## Proof C — Mac

`macbook` was offline (tailscale “offline, last seen …”, SSH `Connection timed out`)
both at start and at the end. No Mac file/service was touched; the antigravity
`NO_ADAPTER` UX verification remains pending (procedure in `HOTFIX-POLISH-REPORT.md`).
