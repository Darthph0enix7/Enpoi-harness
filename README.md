# Enpoi Harness

English | [中文](README.zh.md)

The Enpoi Harness is **upstream [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) plus our operator profile**: a curated bundle of providers, orchestration, diagnostics, UI surfaces, and a frozen default skin that turns the all-plugin `dsh` runtime into a working multi-model fleet.

DeepSeek Harness is built on an **everything-is-a-plugin** architecture and powered by [Cordis](https://github.com/cordiverse/cordis); the Enpoi Harness keeps that runtime and composes its profile on top of it.

- Runtime and packages up to `packages/` are upstream, with a small set of fork patches (`patches/`).
- Everything in `$DSH_HOME/profiles/<name>` (default profile: `web`) is ours: the `dsh-enpoi-*` bundle packages, the default skin, the fleet presets, the gates, and the Creator docs.
- Documentation for operating the harness: **[docs/creator/](docs/creator/00-index.md)** — start at the index (map + operating rules), then read the one file for the task.

<a id="run"></a>

## Install (Linux + macOS, no sudo)

```sh
curl -fsSL https://raw.githubusercontent.com/Darthph0enix7/enpoi-harness/stable/scripts/install.sh | bash
```

The installer detects OS/arch, uses a supported Node (^24.22.3 || >=26.13.1) from `PATH` (or downloads one into the prefix), enables pnpm through corepack, installs the newest published prebuilt harness release (checksum-verified; no build toolchain), seeds `$DSH_HOME` (settings, presets, skills), and installs the `dsh` shim into `~/.local/bin`. It never uses sudo, never overwrites seeded settings, and is idempotent.

<a id="run-from-source"></a>

From a checkout (also how the tests install):

```sh
bash scripts/install.sh --source . --channel stable
```

`pnpm run build` prepares the repository artifacts, and `pnpm dsh web` uses those built artifacts without rebuilding when you run the monorepo directly instead of the installer.

## Channels

| Channel | Meaning |
|---|---|
| `stable` (default) | Released, verified builds. Used when `--channel` is omitted. |
| `beta` | Same commit stream and prebuilt releases as `stable`, for pre-release validation. |

```sh
dsh update                    # update on the current channel
dsh update --channel beta     # switch to beta (then back with --channel stable)
dsh update --dry-run          # show the plan without touching anything
```

`dsh update` downloads the newest published platform release tarball with a parallel chunk engine (progress bar, checksum announce, ticked unpack), installs it with the standard mechanics, proves health, and rolls back to the previous versioned directory on failure; a published release is always the update artifact (a branch head ahead of it is informational), and source builds run only when the operator passes `--source` explicitly; `$DSH_HOME` is only ever seeded, never overwritten. The older delta/preservation updater is archived (git branch/tag `archive/delta-updater-v2`, tip `6d7c3d5bed`) and runs only with `DSH_DELTA=1`; new releases publish just the three platform tarballs, their `.sha256` sidecars, and `SHA256SUMS`. A restart is scheduled safely with `dsh restart --after-turn` — never restart the service from inside an agent turn.

## What is ours vs upstream

| Ours (`dsh-enpoi-*` packages + profile) | Upstream (`deepseek-harness`) |
|---|---|
| Provider sync, heavy-provider installs, key pools, catalog rules, model chains | Core runtime, session log, client framework, plugin loader, tools, compaction |
| Orchestration: roles/seats, councils, Oracle, keeper, living brief, whiteboard, memory | Web UI shell, conversation, settings framework and most built-in pages |
| Diagnostics ledger, verification gates, Creator docs | Desktop/headless bundles, SDKs, benchmarks |

When working on upstream code, follow upstream `AGENTS.md`, `docs/`, and the contributing guide. When working on the harness the operator actually runs, start from `docs/creator/` and keep it in sync with every change.

## Development

Start with the [development guide](docs/development.md) and [architecture documentation](docs/architecture.md).

`pnpm run dev:web` builds, serves, and rebuilds client bundles on source edits in one terminal, and `make help` lists the matching Make targets for Web and Desktop; the guide's application commands section owns the full table.

For agents, follow [AGENTS.md](AGENTS.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Citation

```bibtex
@misc{deepseek-harness2026,
  title={DeepSeek Harness: Everything is a Plugin},
  author={DeepSeek-AI},
  year={2026},
  publisher={GitHub},
  howpublished={\url{https://github.com/deepseek-ai/deepseek-harness}},
}
```

## Safety and license

Read [SAFETY.md](SAFETY.md) before running an agent with shell access — a `creator`/`sysadmin` session is shell access to the machine. Upstream is MIT-licensed; our packages live in this repository and the companion profile. Third-party dependencies are disclosed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
