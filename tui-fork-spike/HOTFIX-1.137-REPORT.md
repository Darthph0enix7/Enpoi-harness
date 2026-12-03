# Hotfix 1.137 — profile merge, macOS service reload, health, update UI

- **Base:** `590087d900` (`v0.2.3-enpoi.1.137`, published)
- **Branch:** `enpoi/hotfix-1.137` (worktree `/data/enpoi-merge-20261127/work/release/hotfix-wt`)
- **Scope:** `scripts/install.sh`, `packages/client/ui-update`, tests/fixtures. No live `~/.dsh`, `~/.local/bin`, `dsh-web`, `~/Jarvis_V2`, `~/assistant_*` was touched. Only the hotfix branch is pushed; stable/beta untouched.

## Root causes

### Bug 1 — shipped-default insertion corrupted the overlay (all OSes)

`upgrade_profile_shipped_defaults()` (the D49 / review-2 per-field merge) inserted a
new nested unit by copying the shipped child bytes verbatim:

```js
if (out.length > 0 && !trivia(out[out.length - 1])) out.push('')
out.push(...child.lines)
```

`child.lines` are indented for the **shipped document's absolute depth**. When the live
operator document carries the same unit at a different depth, every inserted line is
off by the depth delta. On Adam's MacBook this was +4: the live file has preset rows as
top-level entries while the shipped template nests them inside `- insert:` blocks, so
`config:` under `tool-subagent-control` landed at column 17, `- id: tool-schedule` and
`role: creator` two levels too deep, and the second `customSkillDirs` `!!js` scalar at
column 17. The Host refused the overlay with
`All mapping items must start at the same column` and crash-looped. The unconditional
blank line before each insertion was cosmetic noise on top of the depth bug.

The same raw-bytes assumption also affected the “untouched node adopts the new shipped
default” early return (`if (oursHash === baseHash) return theirsLines`), which re-inserted
shipped bytes at shipped indentation.

Reproduction with the real Mac evidence (clean pre-update overlay, shipped 1.137
profile, 1.134-era baseline): the **old** merge emits 9 nested insertions and the result
has **9 YAML parse errors** (`All sequence items must start at the same column` at line
14062). The **fixed** merge parses cleanly and matches `cur.fixed.yml` semantics.

Separately, the additive section copier used an exclusive scan bound
(`while (j < s_orch_end)`), so a section that is last in the `enpoi-orchestration` row
lost its final line (the fixture dropped `name:` from `customTools[id:research-verify]`).
That pre-existing off-by-one is fixed as part of the same merge hardening.

**Fix**
- `mergeNode` records each side's container child indent (`indentOf(header) + 2`) and
  re-indents every inserted child by the delta. Every return path is normalised to the
  live node's indentation (including adopted untouched defaults).
- Uniform re-indent preserves comments, block scalars, multi-line `!!js` folded scalars,
  flow/block sequences, and blank lines; blank lines are no longer injected.
- The additive section scan is now inclusive at the row boundary.
- **Safety net:** `validate_profile_patch` parses the exact merged bytes with the Host's
  YAML dialect — the same `yaml` package + `yaml.org,2002:js` custom tag used by
  `parseEntryYaml` (resolved from the installed tree; `js-yaml` structural fallback).
  It also normalises the document by `id:` and verifies that every path the merge
  *inserted* (present after, absent before) is semantically identical to the shipped
  source. `merge_profile_patch` snapshots the true pre-merge overlay (plus
  `.shipped-defaults.json`) before the upgrade pass; on a parse error or semantic drift
  it restores those bytes, warns, and continues (the update never installs an overlay it
  could not parse). If the pre-merge file was already unparsable, the merged bytes are
  accepted only when they parse.

**Tests** (`scripts/install-profile-merge.spec.ts`, +4 tests, 83 total)
- Synthetic: live top-level preset vs shipped `- insert:` preset with a new child key,
  new sequence row, new scalar list item, multi-line `!!js`, comments — asserts parse and
  byte-level indentation.
- Synthetic: unedited nested field adopted from a deeper shipped tree is re-indented.
- Synthetic: an intentionally unparsable insertion restores the pre-merge file byte-for-byte.
- Real fixture: `scripts/fixtures/profile-merge/mac-1.137-pre-update.yml` (Mac config,
  cleaned only of the four units this merge adds), `mac-1.137-previous-shipped.yml`, and
  `mac-1.137-expected.yml` (`cur.fixed.yml`); asserts the merged three presets’
  `delegation/tool-subagent-control/config`, `skill-filesystem/customSkillDirs`,
  creator `role`, and `tool-schedule` are identical to `cur.fixed.yml`. No keys/tokens
  are present in the fixture (checked; only `apiKeyEnv` names, no secret values).

> Note: the supplied `cordis.patch.yml.backup-20261203-194721` is **post-upgrade,
> pre-additive**: it already contains the malformed 1.137 insertions (the old code took
> its backup after running the upgrade pass). The fixture therefore derives the true
> pre-update overlay from the real Mac `cur.fixed.yml` by removing exactly the four
> units this merge adds.

### Bug 2 — macOS kept the old launchd program (crash loop, runs = 95)

`refresh_service_runtime` rewrote the plist to the managed Node 24, but
`restart_service` took a kickstart fast path whenever the job was loaded. macOS keeps the
old job definition across a kickstart, so the job kept `/opt/homebrew/bin/node` (Node 25,
below the Node 24 floor) and crash-looped.

**Fix** (`scripts/install.sh`)
- `refresh_service_runtime` checksums the unit before/after the rewrite and sets
  `SERVICE_UNIT_CHANGED=1`.
- A changed plist (or a kickstart failure, or a live program/plist mismatch) goes through
  `launchctl bootout` → `bootstrap` → `kickstart`; an unchanged plist keeps the fast
  kickstart path.
- `launchagent_verify` compares the plist’s `ProgramArguments[0]`/`Program` with
  `launchctl print`’s `program =` and reloads once more on mismatch, then warns with the
  manual remediation.
- Linux runs `systemctl --user daemon-reload` before restart (also after the runtime
  rewrite) and `systemd_verify_execstart` compares the unit file’s `ExecStart` with
  `systemctl --user show -p ExecStart`.
- Rollback now backs up and restores the installed unit file too (forced restore like the
  profile files), and re-verifies the reloaded program/ExecStart.

**Tests** (`scripts/install-service-restart.spec.ts`, +5 tests, 16 total)
- Changed plist forces bootout/bootstrap; unchanged plist keeps kickstart (existing).
- Program/plist mismatch is reported.
- systemd ExecStart mismatch is reported.
- The existing full-reload/failure/fallback matrix still passes.

### Bug 3 — “service PASS” while the Host crash-looped

`health_proof` only checked that the unit was loaded/active.

**Fix** (`scripts/install.sh`)
- After confirming the unit is loaded, `web_health_probe` waits (bounded,
  `DSH_HEALTH_TIMEOUT`, default 90 s) for an HTTP answer on the loopback Web port
  (explicit env, else the installed unit’s `--port`, else 3080). `2xx/3xx/401/403` count
  as alive. It derives the port from the systemd unit/launchd plist so it probes the real
  port.
- It samples `service_generation` while waiting and fails early when the activation
  changes three times (a restart loop), rather than waiting out the timeout.
- On failure the last 20 lines of `$DSH_HOME/logs/web.log` are printed and the check
  fails. The existing call sites already run the automatic rollback (previous tree +
  pre-migration/pre-switch user-file snapshot + now the previous unit); the “already up
  to date” path reports the service-only failure with `dsh doctor` / log guidance.
- Library/test harnesses (`DSH_INSTALL_LIB_ONLY=1`) and CI can set
  `DSH_HEALTH_SKIP_HTTP=1` to keep the old loaded-only signal; production never skips.

### Bug 4 — Web update stuck on “Step 8/9 switch …”

The controller only re-read state through `connection/reset`; when the Host died during
the switch, run reads failed silently and the last record stayed frozen on the switch
step.

**Fix** (`packages/client/ui-update`)
- `UpdateController` tracks the switch window
  (`SWITCH_TIMEOUT_MS = 90_000`). Entering the switch step publishes
  `notice: 'restarting'` immediately; the run poll keeps evaluating the deadline even
  while reads fail, and flips to `notice: 'lost'` after the timeout.
- A reconnect (`onConnectionReset`), a terminal run, or a completed reload clears the
  notice.
- The dialog renders “Restarting the harness…” instead of a frozen step and, after the
  timeout, “The harness did not come back — run `dsh service status` or check the log.”
  (zh + en dictionaries updated).
- **Tests** (`controller.client.spec.ts`, +2): restarting appears at the switch step and
  becomes lost after the bounded wait while reads fail; a reconnect with a successful run
  clears it. All 119 ui-update tests pass.

## Verification

Commands run with Node `v24.22.3` from the provided toolchain, in the hotfix worktree.

| Suite | Result |
|---|---|
| `scripts/install-profile-merge.spec.ts` | 83 passed |
| `scripts/install-service-restart.spec.ts` | 16 passed |
| `scripts/install-self-restart.spec.ts` | 20 passed |
| `packages/client/ui-update` (7 files) | 119 passed |
| `scripts/install-two-phase.spec.ts` (with `--testTimeout=60000`) | 50 passed |

`install-two-phase.spec.ts` needs a longer per-test timeout in this checkout: its tests
already take ~5.6 s each on this host on the unmodified base (verified on the base
checkout), above Vitest’s 5 s default. No assertion changed.

## Live-profile dry run (Adam’s server)

Live file read only; all merges ran on scratch copies under `/tmp/opencode`.

- Live `~/.dsh/profiles/web/cordis.patch.yml` (1,128,431 bytes) keeps its three presets
  inside `- insert:` blocks and has **no conflicting top-level preset duplicates**. The
  shipped 1.137 template nests them at the same depth, so the +4 depth bug does not
  trigger on this file.
- Running the **current 1.137** merge on a copy: 9 nested insertions, result parses with
  **0 errors / 0 warnings**.
- Running the **fixed** merge on a copy: 9 nested insertions, result parses with
  **0 errors / 0 warnings**, and is semantically identical to the 1.137 result for all
  three presets’ `tool-subagent-control/config`, `skill-filesystem/customSkillDirs`,
  creator `role`, and `tool-schedule` (the fix only removes the stray blank lines here).
- Conclusion: the server’s current profile would **not** be corrupted by 1.137, and the
  fixed merge produces the same correct semantics. The fix is still required for profiles
  shaped like the MacBook’s (preset rows at top level while shipped rows are nested), and
  the new validator makes any future shape safe.
- PC-style fresh install (no merge): the shipped
  `profile/web/cordis.patch.yml` parses cleanly and no live overlay is rewritten; the
  upgrade path is not involved, so fresh installs are unaffected.
