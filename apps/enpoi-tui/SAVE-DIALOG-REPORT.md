# SAVE DIALOG — every client-side write asks where

Branch `enpoi/wave3` · worktree `wt-w3`. One reusable dialog now fronts every
artifact the TUI writes to the client device. No silent default path remains.

## Writer audit

`rg` over `src/` for `writeFile*`, `createWriteStream`, `mkdirSync`,
`copyFile` separates three groups:

| Group | Examples | Treatment |
|---|---|---|
| User artifacts | `/export` (both channel report paths), session-list `Ctrl+E`, `/init` (AGENTS.md), Files `d`, debug panel `s` | **all go through `requestSave` / `SaveLocationDialog`** |
| TUI preferences/cache | `~/.dsh-tui/*.json`, session snapshots, tokens, history | unchanged (app state, not user output) |
| Self-update / temp render | updater binary swap, image terminal temp files | unchanged (program maintenance, not a user artifact) |

Archives are not written by the TUI (the Web zip route is not used here); the
debug panel previously only copied its report — it now has an explicit save.
The two channel report implementations no longer call `writeFileSync` for
`/export`/`/init`: they return `{ name, content }` and the caller asks where.

## The dialog

`src/saveLocation.ts` (pure helpers + request store + durable memory) and
`src/components/SaveLocationDialog.tsx` (the UI).

- **Opens on every save**, mounted once in Chat and once in the full-screen
  session manager (so `/export`, Files, Debug and session-list export share it).
- **Pre-fill**: last confirmed path. Same save kind reuses the exact path; a
  different kind reuses that folder with the new artifact's name.
- **Persistence**: `~/.dsh-tui/save-location.json` (`lastPath`, `lastKind`,
  up to 8 deduped `recentDirs`), mode 0600, atomic rename.
- **Suggestions**: last used folder, recent folders, current session workspace
  only when the Host attach is loopback on this machine, Downloads
  (`XDG_DOWNLOAD_DIR` from `user-dirs.dirs` on Linux, `~/Downloads` on macOS,
  `%USERPROFILE%\\Downloads` on Windows), Desktop, Documents, home — deduped,
  case-insensitive on Windows.
- **Path entry**: `~`, `~/`, `~\`, `$VAR`, `${VAR}`, `%VAR%`; relative paths
  resolve against HOME (not cwd); Windows drive letters, UNC and both
  separators; live directory autocomplete with `Tab` completion and `↑/↓`
  selection.
- **Safety**: full target preview (tail-trimmed so the filename stays visible);
  editable filename; folder must exist/be writable; missing folder asks
  “create?”; existing file asks “overwrite?”; Esc closes with no write.
- **40×12**: compact layout drops the suggestion list until the Folder field is
  focused and keeps Folder/File/Target/hint on screen.

Writers wired:
- Chat `/export` (Enpoi Host snapshot and the DSH/legacy channel projection),
  session-list `Ctrl+E`, and `/init` AGENTS.md.
- Files side panel `d` (temp `~/Downloads` default removed).
- Debug side panel `s` (new; `g` remains copy).

## Tests

`verify-usage-event` now asserts the `/export` payload text instead of a file.

Unit (`scripts/verify-save-location.ts`): POSIX/macOS/Windows expansion,
`%VAR%`/drive/UNC, user-dirs Downloads/Desktop/Documents, suggestion
order/dedupe/workspace gating, filename validation, row flags, MRU persistence
and cross-kind initial path, directory autocomplete.

PTY (`captures/save-dialog/`, tmux, mock Host):
- 120×40 export first run (no history) → suggestions; second run pre-filled;
  overwrite confirm; cancel writes nothing.
- Files download first run with history cleared; second run pre-filled; 80×24
  and 40×12 prefilled captures; cancel left the file timestamp/size unchanged.
- 80×24 typed `~/cust` → `Matches ~/custom`, Tab complete; missing
  `~/missingdir` → create-folder confirm → folder and file created.
- 40×12 export pre-filled + target tail visible; Esc left the file count
  unchanged.
- Session-list `Ctrl+E` and Debug `s` both open the same dialog.
- Real free launcher not re-run for this change; the dialog is Host-independent
  and the mock run exercise is complete.

## Gates

Green: typecheck, emitted build, `verify-save-location`, adapter-boundary,
adapter-ports, channel-ui, adapter-effect-class, i18n (2293 keys), patch-surface,
terminal-size-source, rewind-edit, wave3a, wave3c-panels, enpoi-fleet,
enpoi-t2.

`verify:composer-draft-screen-switch` fails at `edit-state` (composer never
mounts); reproduced on the pre-save commit `fd0e7526`, so it is a merge-baseline
failure, not this change. The known `run-verify-build` 13 failures and
`permission-modes` 22 are unchanged.

## Boundaries

No live/system state, no `integrated-src`, no Host source change. Test Host/TUI
and tmux sessions were stopped.

## Observations

- The old Files `d` defaulted to `~/Downloads`; that helper is gone.
- The dialog’s “last path” memory is intentional: same-kind saves reproduce the
  exact previous path, so the second Enter can legitimately ask to overwrite.
- `originalImage.ts` still writes a mode-0600 temp frame for terminal image
  preview; it is deleted on exit and is not a user artifact.
- `update.ts` continues to write the self-update binary without a dialog; it is
  application maintenance, not a client output. If a future feature exports an
  archive/zip, it must call `requestSave` like the paths above.
