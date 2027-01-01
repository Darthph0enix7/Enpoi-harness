#!/usr/bin/env bash
# =============================================================================
# dsh — one-line installer and mechanical updater (Linux + macOS, no sudo)
#
#   curl -fsSL <raw-url>/scripts/install.sh | bash
#   ./scripts/install.sh [--source PATH|URL] [--prefix DIR] [--channel stable|beta]
#   dsh update [--dry-run] [--channel stable|beta] [--json]
#   dsh repair [--check] [--json]
#   dsh uninstall [--purge|--keep-data] [--dry-run] [--json]
#   dsh doctor [--json]                  host diagnostics (scripts/doctor.mjs)
#
# What it does (install):
#   1. detects OS/arch; uses an existing supported node (^24.22.3 || >=26.13.1)
#      from PATH, otherwise downloads the pinned official Node tarball into
#      <prefix>/runtime/node/<ver>, verifying it against the published
#      SHASUMS256.txt and an embedded per-platform checksum;
#   2. enables pnpm through corepack (ships with Node) — no system packages,
#      no sudo, ever;
#   3. fetches the channel build — ALWAYS the newest published GitHub Release
#      tarball for this platform when one exists. A published release is the
#      channel's artifact even when the channel head has moved ahead of it; the
#      head moving is informational, never a reason to build. Source archives
#      (a local path, tarball, URL, or the channel ref) are used only when the
#      operator explicitly asks with --source or --no-prebuilt — there is no
#      automatic source build, and no release means a clear error;
#   4. a prebuilt tree lands fully built (no dependency install, no compile);
#      only an explicit source request runs pnpm install + pnpm run build, then
#      the profile's own plugin build when the profile ships one;
#   5. when --profile-source / DSH_PROFILE_SOURCE names the companion profile
#      (default: the Enpoi web profile repo for --profile web), fetches it at
#      the selected channel's ref into $DSH_HOME/profiles/<name> before the
#      template seed, seeds the shared settings/presets, and installs the
#      profile's dependencies; an explicit --profile-ref wins;
#   6. seeds $DSH_HOME from the shipped templates (initProfile path), installs
#      the `dsh` shim into ~/.local/bin, and prints the PATH line (only writes
#      the shell rc when --write-rc is given);
#   7. never configures tailnet exposure on its own. `dsh tailscale serve` is
#      the explicit opt-in that claims DSH_TAILNET_PORT, adds the trusted hosts
#      to the service unit, reloads it, and verifies the tailnet URL. An
#      existing serve mapping or trusted-host set is left untouched by install
#      and update.
#
# Update is the same engine via `--update` (delegated by `dsh update`):
#   fetch -> install (prebuilt; an explicit --source/--no-prebuilt request
#   builds) -> migrations -> switch `current` -> service
#   restart (only when a unit for this install exists) -> projection backfill
#   (when present) -> self-check -> roll back to the previous versioned dir and
#   restore backups on failure. Idempotent, re-runnable. When the update runs
#   inside the managed unit (a session shell or a model tool call), every
#   durable step completes first and the restart is delegated — the after-turn
#   marker when a turn is in flight, a detached restart plus a detached
#   verifier otherwise — so it never kills its own host.
#
# Build identity: every published release gets its own version — the tree's
# package version plus the workflow run number (`0.1.7-enpoi.2.42`, tagged
# `v0.1.7-enpoi.2.42`) — and a prebuilt install lands in a directory named
# after it, so `current` can roll back per build. The update check compares the
# installed version against that newest PUBLISHED release (never the channel
# head), so a branch that moved past the release cannot offer the same release
# twice. Only an explicit source request builds the tree's own base version,
# and the target ref's commit SHA decides whether a moved rolling branch
# rebuilds into `<version>+g<short-sha>`.
#
# Invariants: the repo tree is pull-only and disposable; $DSH_HOME is only ever
# seeded (never overwritten); versioned dirs make rollback a symlink move.
# =============================================================================
set -u
set -o pipefail
umask 022

SCRIPT_NAME="dsh-install"
SCRIPT_REVISION="4"

# This script's own path: the detached service verifier runs a copy, so the copy
# must not depend on the fetched remote installer surviving in $TMPDIR. Empty
# when the script came from stdin (`curl | bash`).
SELF="${BASH_SOURCE[0]:-}"
case "$SELF" in
  */*) SELF="$(cd "$(dirname "$SELF")" 2>/dev/null && pwd -P)/$(basename "$SELF")";;
esac
[ -f "$SELF" ] || SELF=""

# No git or ssh invocation may block on an interactive prompt. `dsh update`
# runs detached from launchd/systemd where no terminal exists, and a fetch that
# needs credentials must fail with an error instead of waiting forever for an
# answer that can never arrive. Private profile sources authenticate through
# PROFILE_TOKEN / http.extraheader, never interactively.
export GIT_TERMINAL_PROMPT=0
export GIT_ASKPASS=/bin/true
export GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh -oBatchMode=yes}"

# ── Distribution parameters (the public repo fills these) ───────────────────
DSH_GITHUB_REPO="${DSH_GITHUB_REPO:-Darthph0enix7/enpoi-harness}"
DSH_GITHUB_URL="${DSH_GITHUB_URL:-https://github.com/${DSH_GITHUB_REPO}}"
DSH_NODE_VERSION="${DSH_NODE_VERSION:-24.22.3}"
DSH_MIN_NODE_MAJOR=24
DSH_MIN_NODE_MINOR=22
DSH_MIN_NODE_PATCH=3
DSH_MIN_NODE_VERSION="${DSH_MIN_NODE_MAJOR}.${DSH_MIN_NODE_MINOR}.${DSH_MIN_NODE_PATCH}"
INSTALL_TIMEOUT="${DSH_INSTALL_TIMEOUT:-1800}"
BUILD_TIMEOUT="${DSH_BUILD_TIMEOUT:-3600}"
PROFILE_BUILD_TIMEOUT="${DSH_PROFILE_BUILD_TIMEOUT:-180}"
PROFILE_INSTALL_TIMEOUT="${DSH_PROFILE_INSTALL_TIMEOUT:-900}"

# ── Defaults (empty means "fill from state / default" below) ────────────────
PREFIX="${PREFIX:-}"
CHANNEL=""
SOURCE="${SOURCE:-}"
RECORDED_SOURCE_IGNORED=""
SOURCE_URL=""
REF=""
PROFILE=""
PROFILE_SOURCE="${DSH_PROFILE_SOURCE:-}"
PROFILE_REF="${DSH_PROFILE_REF:-}"
PROFILE_TOKEN="${DSH_PROFILE_TOKEN:-${GH_TOKEN:-${GITHUB_TOKEN:-}}}"
PROFILE_SOURCE_REQUIRED=0
PROFILE_STAGE=""
DEFAULT_PROFILE_SOURCE="${DSH_DEFAULT_PROFILE_SOURCE:-https://github.com/Darthph0enix7/dsh-enpoi-web-profile.git}"
BIN_DIR="${DSH_BIN_DIR:-}"
BIN_DIR_EXPLICIT=0
[ -n "$BIN_DIR" ] && BIN_DIR_EXPLICIT=1
SERVICE_UNIT=""
SERVICE_INSTALL=1
SERVICE_INSTALL_EXPLICIT=0
# Update sequencing: one stop -> profile/tree swap -> one start. `..._STOPPED`
# makes the EXIT trap restart the unit when a failure lands between those two
# points; `..._STARTED` disarms it once the single start succeeded.
SERVICE_STOPPED_FOR_UPDATE=0
SERVICE_STARTED_AFTER_UPDATE=0
INSTALLER_HOLD_FILE=""
# Set when the installed unit file is rewritten during this run: a changed
# plist/systemd unit needs a full reload (bootout/bootstrap, daemon-reload),
# not a kickstart/restart of the OLD loaded definition.
SERVICE_UNIT_CHANGED=0
NO_TAILNET="${DSH_NO_TAILNET:-0}"
NO_PREBUILT=0
PREBUILT=0
MERGE_BASELINE=""
NO_PROFILE_MERGE="${DSH_NO_PROFILE_MERGE:-0}"
WRITE_RC=0
DRY_RUN=0
FORCE=0
FORCE_DOWNGRADE=0
JSON_OUT=0
UPDATE_MODE=0
UPDATE_PREPARE=0
UPDATE_APPLY=0
UPDATE_CANCEL=0
REPAIR_MODE=0
UNINSTALL_MODE=0
PURGE=0
CONFIRM_PURGE=0
CHECK_ONLY=0
QUIET=0
NO_OPEN=0
STEP_NO=0
STEP_TOTAL=0

OS=""
ARCH=""
NODE=""
NODE_ORIGIN=""
PNPM=""
VERSION=""
STAGED=""
HARNESS=""
PROFILE_DIR=""
DSH_HOME="${DSH_HOME:-}"
# Resolved context-embeddings tier recorded in install-state.json (never a download).
CONTEXT_EMBEDDINGS_JSON=""
AUDIT_RESULT="skipped"
BACKFILL="skipped"
BUILD_COMMIT=""
BUILD_DIRTY=""
TARGET_COMMIT=""
RELEASE_COMMIT=""
PREBUILT_TAG=""
INSTALLED_COMMIT=""
TREE_DIR_NAME=""
REUSED_TREE_DIR=""
PRE_SWITCH_RESTORE=""
# Root of the last profile-stray quarantine; restored only if the update fails
# before the switch (a successful update leaves the strays quarantined).
PROFILE_STRAYS_BACKUP=""
UPDATE_LOCK_DIR=""
UPDATE_LOCK_FILE=""
UPDATE_LOCK_OWNED=0
# A fresh install serializes against updates on the same prefix (set in do_install).
INSTALL_LOCK=0
FORGET_PATHS=""
ACCEPT_SHIPPED_PATHS=""
SWITCH_DONE=0
INSTALLED_LINK_DIR=""
INSTALLED_VERSION=""
INSTALLED_MISMATCH=""
INSTALLED_HEALED=0
PNPM_STORE_DIR=""
PNPM_PIN=""
COREPACK_BIN=""
FORGOT_RESULTS=""
ACCEPTED_RESULTS=""
UPDATE_ACTIONS_JSON=""
PROFILE_REF_EXPLICIT=0
PROFILE_REF_DERIVED=0
PROFILE_SHIPPED_DIR=""
MIGRATION_FAILURES=""
PREV_VERSION=""
CHECK_VERSION=0
CHECK_HELP=0
CHECK_SMOKE=0
CHECK_AUDIT="skipped"
ROLLED_BACK=0
VERBOSE="${DSH_VERBOSE:-0}"
LOG_FILE=""
DISTRO_NAME=""
CLEAN_MODE=0
GUARD_MODE=0
GUARD_BASELINE=""
GUARD_TIMEOUT=""
GUARD_EXPECT_RESTART=0
GUARD_BACKFILL_TREE=""
GUARD_HOME=""
# The launchd label that submitted this one-shot verifier (macOS only; empty
# for the systemd/setsid path). The verifier removes its own job at exit so a
# submitted job's KeepAlive can never relaunch it in a loop.
GUARD_LAUNCHD_LABEL=""

# Terminal styling (disabled when piped, non-TTY, dumb terminal, or NO_COLOR set)
if [ -t 1 ] && [ -t 2 ] && [ "${TERM:-dumb}" != "dumb" ] && [ "${NO_COLOR:-0}" = "0" ]; then
  C_BOLD=$(printf '\033[1m')
  C_DIM=$(printf '\033[2m')
  C_RESET=$(printf '\033[0m')
  C_CYAN=$(printf '\033[36m')
  C_GREEN=$(printf '\033[32m')
  C_YELLOW=$(printf '\033[33m')
  C_RED=$(printf '\033[31m')
  C_BLUE=$(printf '\033[34m')
else
  C_BOLD=""
  C_DIM=""
  C_RESET=""
  C_CYAN=""
  C_GREEN=""
  C_YELLOW=""
  C_RED=""
  C_BLUE=""
fi

# Bound the install log: a file past the cap moves to install.log.1 (exactly
# one predecessor) BEFORE a session appends its header, so a session's own
# step output is never split mid-step and the pair stays within ~2x the cap.
# The fresh install.log keeps its mtime moving; the run marker and the
# plugin's staleness reads (marker_progress_age_seconds) only ever see a
# writable log either way.
rotate_install_log() { # file
  local file="$1" max="${DSH_INSTALL_LOG_MAX_BYTES:-20971520}" size=""
  case "$max" in ''|*[!0-9]*) max=20971520;; esac
  [ "$max" -gt 0 ] 2>/dev/null || return 0
  [ -f "$file" ] || return 0
  size="$(file_size "$file" 2>/dev/null || true)"
  case "$size" in ''|*[!0-9]*) return 0;; esac
  [ "$size" -gt "$max" ] 2>/dev/null || return 0
  mv -f "$file" "$file.1" 2>/dev/null || return 0
  return 0
}

init_log_file() {
  local log_dir="$PREFIX/logs"
  mkdir -p "$log_dir" 2>/dev/null || log_dir="${TMPDIR:-/tmp}"
  LOG_FILE="$log_dir/install.log"
  rotate_install_log "$LOG_FILE"
  [ -n "${OS:-}" ] || detect_os_arch
  {
    printf '=================================================================\n'
    printf 'dsh-install session: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf 'channel: %s, os/arch: %s/%s (%s)\n' "${CHANNEL:-stable}" "${OS:-unknown}" "${ARCH:-unknown}" "${DISTRO_NAME:-unknown}"
    printf '=================================================================\n'
  } >> "$LOG_FILE" 2>/dev/null || LOG_FILE="/dev/null"
}

log() {
  [ -n "${LOG_FILE:-}" ] && printf '%s: %s\n' "$SCRIPT_NAME" "$*" >> "$LOG_FILE" 2>/dev/null || true
  if [ "$VERBOSE" = 1 ]; then
    printf "${C_DIM}%s:${C_RESET} %s\n" "$SCRIPT_NAME" "$*" >&2
  fi
}

warn() {
  [ -n "${LOG_FILE:-}" ] && printf '%s: WARNING: %s\n' "$SCRIPT_NAME" "$*" >> "$LOG_FILE" 2>/dev/null || true
  progress_clear
  printf "${C_YELLOW}${C_BOLD}! WARNING:${C_RESET} %s\n" "$*" >&2
}

die() {
  [ -n "${LOG_FILE:-}" ] && printf '%s: ERROR: %s\n' "$SCRIPT_NAME" "$*" >> "$LOG_FILE" 2>/dev/null || true
  progress_clear
  printf "\n${C_RED}${C_BOLD}✗ ERROR:${C_RESET} %s\n" "$*" >&2
  if [ -n "${LOG_FILE:-}" ] && [ -f "$LOG_FILE" ] && [ "$LOG_FILE" != "/dev/null" ]; then
    printf "${C_DIM}Full installation log available at: %s${C_RESET}\n\n" "$LOG_FILE" >&2
  fi
  exit 1
}

say() {
  if [ "$JSON_OUT" = 1 ]; then printf '%s\n' "$*" >&2; else printf '%s\n' "$*"; fi
}

step() { # label
  STEP_NO=$((STEP_NO + 1))
  # The engine run marker (attach/cancel contract) advances with every numbered
  # step; QUIET must not hide progress that a detached watcher reads.
  if [ "${RUN_MARKER_ACTIVE:-0}" = 1 ]; then run_marker_write "${RUN_MARKER_PHASE:-running}"; fi
  [ "$QUIET" = 1 ] && return 0
  progress_clear
  if [ "$STEP_TOTAL" -gt 0 ]; then
    printf "\n${C_BOLD}${C_CYAN}[%d/%d]${C_RESET} ${C_BOLD}%s${C_RESET}\n" "$STEP_NO" "$STEP_TOTAL" "$*" >&2
  else
    printf "\n${C_BOLD}${C_CYAN}▸${C_RESET} ${C_BOLD}%s${C_RESET}\n" "$*" >&2
  fi
}

# An un-numbered phase header inside a numbered step (fallbacks and sub-phases
# must not perturb the 1..N step count).
banner() { # label
  [ "$QUIET" = 1 ] && return 0
  progress_clear
  printf "\n  ${C_BOLD}${C_CYAN}▸${C_RESET} ${C_BOLD}%s${C_RESET}\n" "$*" >&2
}

substep_ok() {
  [ "$QUIET" = 1 ] && return 0
  progress_clear
  printf "  ${C_GREEN}✓${C_RESET} %s\n" "$*" >&2
}

substep_info() {
  [ "$QUIET" = 1 ] && return 0
  progress_clear
  printf "  ${C_CYAN}ℹ${C_RESET} %s\n" "$*" >&2
}

# ── Live progress for long operations ───────────────────────────────────────
# Progress output is human-facing and stderr-only: it is suppressed entirely
# under --quiet and --json, a terminal gets one rewritten line, and anything
# else (a CI log, a piped capture) gets at most one line per
# DSH_PROGRESS_INTERVAL seconds (default 30) so a slow step stays visible
# without spamming. A running update must never look dead.
LAST_PROGRESS_PLAIN_AT=0

progress_enabled() { [ "${QUIET:-0}" != 1 ] && [ "${JSON_OUT:-0}" != 1 ]; }

# Erase the rewritten TTY progress line before normal output lands on it.
progress_clear() {
  if [ -t 2 ]; then printf '\r\033[K' >&2; fi
  return 0
}

progress_note() { # text
  progress_enabled || return 0
  local now plain_interval
  now="$(date +%s)"
  if [ -t 2 ]; then
    printf "\r\033[K  ${C_CYAN}%s${C_RESET}" "$1" >&2
  else
    plain_interval="${DSH_PROGRESS_INTERVAL:-30}"
    case "$plain_interval" in ''|*[!0-9]*) plain_interval=30;; esac
    [ $((now - LAST_PROGRESS_PLAIN_AT)) -ge "$plain_interval" ] || return 0
    printf "  %s\n" "$1" >&2
  fi
  LAST_PROGRESS_PLAIN_AT="$now"
  return 0
}

# Portable file size in bytes, empty + non-zero on an unreadable path. GNU
# stat first (`stat -c%s`), then BSD/macOS (`stat -f%z`), then wc.
file_size() { # path -> bytes
  local f="$1" s=""
  [ -f "$f" ] || return 1
  s="$(stat -c%s "$f" 2>/dev/null || true)"
  [ -n "$s" ] || s="$(stat -f%z "$f" 2>/dev/null || true)"
  case "$s" in ''|*[!0-9]*) s="$(wc -c < "$f" 2>/dev/null | tr -d '[:space:]')";; esac
  case "$s" in ''|*[!0-9]*) return 1;; esac
  printf '%s' "$s"
  return 0
}

# Validated heartbeat cadence for run_logged and the copy loop.
heartbeat_interval() { # -> seconds
  local v="${DSH_HEARTBEAT_INTERVAL:-15}"
  case "$v" in ''|*[!0-9]*) v=15;; esac
  printf '%s' "$v"
}

# ── Terminal-width-safe progress frames ─────────────────────────────────────
# A frame wider than the terminal wraps; \r + \033[K then repaint only the last
# row, so every tick leaves an orphaned row behind and the terminal bloats
# without bound. Frames are therefore clamped to the terminal width minus one
# column and can never wrap. Width: the `stty size` column of stderr's terminal
# while it is a TTY (the authoritative ioctl — tput is blind when stdout is
# redirected, and a COLUMNS computed by a shell at startup goes stale after a
# later `stty cols` resize), then `tput cols`, then $COLUMNS, then 80; clamped
# to 20..500.
# Character counting: ${#s} and ${s:i:n} count characters only under a UTF-8
# locale; under C they count bytes, so fit_text maps non-ASCII bytes away
# before cutting and a byte cut can never emit half a multi-byte glyph.

locale_is_utf8() {
  local loc="${LC_ALL:-${LC_CTYPE:-${LANG:-}}}"
  case "$loc" in
    *[Uu][Tt][Ff]-*8*|*[Uu][Tt][Ff]8*) return 0;;
    *) return 1;;
  esac
}

fit_text() { # text max -> text shortened to <= max visible characters
  local text="$1" max="$2" n ascii
  case "$max" in ''|*[!0-9]*) max=1;; esac
  [ "$max" -ge 1 ] 2>/dev/null || max=1
  if locale_is_utf8; then
    n="${#text}"
    if [ "$n" -le "$max" ]; then printf '%s' "$text"; return 0; fi
    if [ "$max" -le 1 ]; then printf '…'; return 0; fi
    printf '%s…' "${text:0:$((max - 1))}"
    return 0
  fi
  # C locale: count and slice bytes, but only after mapping every non-printable
  # byte (UTF-8 continuation bytes included) to '?', so the result is ASCII.
  ascii="$(printf '%s' "$text" | LC_ALL=C tr -c '[:print:]' '?')"
  n="${#ascii}"
  if [ "$n" -le "$max" ]; then printf '%s' "$ascii"; return 0; fi
  if [ "$max" -le 1 ]; then printf '…'; return 0; fi
  printf '%s…' "${ascii:0:$((max - 1))}"
}

terminal_cols() { # -> usable terminal width, clamped to 20..500
  local cols=""
  if [ -t 2 ] && command -v stty >/dev/null 2>&1; then
    cols="$(stty size <&2 2>/dev/null | awk 'NR==1 {print $2}' || true)"
    case "$cols" in ''|*[!0-9]*|0) cols="";; esac
  fi
  if [ -z "$cols" ] && command -v tput >/dev/null 2>&1; then
    cols="$(tput cols 2>/dev/null || true)"
    case "$cols" in ''|*[!0-9]*|0) cols="";; esac
  fi
  if [ -z "$cols" ]; then cols="${COLUMNS:-}"; fi
  case "$cols" in ''|*[!0-9]*) cols=80;; esac
  [ "$cols" -ge 20 ] 2>/dev/null || cols=20
  [ "$cols" -le 500 ] 2>/dev/null || cols=500
  printf '%s' "$cols"
}

text_limit() { # -> columns a frame may occupy (width - 1)
  printf '%s' "$(( $(terminal_cols) - 1 ))"
}

# Best fitting progress segment within max visible characters. The engine's
# `.progress` content degrades first: full, then without the [bar], then
# without the speed field, then percentage only, then the caller's own byte
# form, then an ellipsis-truncated compact form. Empty when nothing useful
# fits (< 3 columns). The multibyte `·` separator is normalized, so every
# construct that may be sliced is ASCII.
pick_prog() { # prog alt max
  local prog="$1" alt="$2" max="$3" s n
  case "$max" in ''|*[!0-9]*) max=0;; esac
  if [ -n "$prog" ]; then
    n="${#prog}"
    if [ "$n" -le "$max" ]; then printf '%s' "$prog"; return 0; fi
    s="$(printf '%s' "$prog" | sed -e 's/^\[[^]]*\] *//' -e 's/ · / - /g')"
    n="${#s}"
    if [ "$n" -le "$max" ]; then printf '%s' "$s"; return 0; fi
    s="$(printf '%s' "$s" | sed -e 's/ - [0-9.]* MB\/s$//')"
    n="${#s}"
    if [ "$n" -le "$max" ]; then printf '%s' "$s"; return 0; fi
    s="$(printf '%s' "$prog" | sed -n 's/.*[^0-9]\([0-9][0-9]*\)%.*/\1%/p')"
    if [ -n "$s" ]; then
      n="${#s}"
      if [ "$n" -le "$max" ]; then printf '%s' "$s"; return 0; fi
    fi
    if [ -n "$alt" ]; then
      n="${#alt}"
      if [ "$n" -le "$max" ]; then printf '%s' "$alt"; return 0; fi
    fi
    [ -n "$s" ] || s="$(printf '%s' "$prog" | sed -e 's/^\[[^]]*\] *//' -e 's/ · / - /g')"
    [ "$max" -ge 3 ] && { fit_text "$s" "$max"; return 0; }
    return 0
  fi
  if [ -n "$alt" ]; then
    n="${#alt}"
    if [ "$n" -le "$max" ]; then printf '%s' "$alt"; return 0; fi
    [ "$max" -ge 3 ] && { fit_text "$alt" "$max"; return 0; }
  fi
  return 0
}

# One rewritten TTY progress frame: spinner + desc + (progress) + elapsed,
# clamped so it can never wrap. The progress segment yields first (compacted,
# replaced by the byte form, or truncated); desc is truncated only after that.
tty_frame() { # spin desc prog alt elapsed
  local spin="$1" desc="$2" prog="$3" alt="$4" elapsed="$5"
  local limit room suffix desc_fit prog_fit body
  limit="$(text_limit)"
  [ "$limit" -ge 12 ] 2>/dev/null || limit=12
  suffix=" (${elapsed}s)"
  room=$((limit - 4 - ${#suffix}))
  [ "$room" -ge 1 ] 2>/dev/null || room=1
  desc_fit="$desc"
  prog_fit=""
  if [ "${#desc}" -le "$room" ]; then
    if [ "${#desc}" -lt "$room" ]; then
      prog_fit="$(pick_prog "$prog" "$alt" $((room - ${#desc} - 1)))"
    fi
  else
    desc_fit="$(fit_text "$desc" "$room")"
  fi
  body="$desc_fit"
  [ -n "$prog_fit" ] && body="$body $prog_fit"
  body="$body$suffix"
  printf "\r\033[K  ${C_CYAN}%s${C_RESET} %s" "$spin" "$body" >&2
}

# ── Completed-output rescue (run_logged --completed-regex RE) ───────────────
# A step whose own final output line proves completion must not be failed
# because its process lingered (live case: pnpm printed `Done in 5.3s using
# pnpm v11.7.0` after its 5.3s of work, then the process stayed alive ~895s
# until the 900s budget SIGTERM/KILLed it, failing the whole prepare). The
# opt-in is a leading argument, so every existing call site is untouched and
# no VAR=...-before-a-function portability trap is involved.

# Grace between the completion line first appearing and terminating the
# lingered process; DSH_RUN_LOG_COMPLETED_GRACE overrides the 30s default.
run_logged_completed_grace() {
  local grace="${DSH_RUN_LOG_COMPLETED_GRACE:-30}"
  case "$grace" in ''|*[!0-9]*) grace=30;; esac
  [ "$grace" -ge 1 ] 2>/dev/null || grace=1
  printf '%s' "$grace"
}

# Size of the install log in bytes, 0 when unavailable.
run_logged_log_size() {
  local size=""
  if [ -n "${LOG_FILE:-}" ] && [ -f "$LOG_FILE" ]; then
    size="$(file_size "$LOG_FILE" 2>/dev/null || true)"
  fi
  case "$size" in ''|*[!0-9]*) size=0;; esac
  printf '%s' "$size"
}

# True when a downloader side channel belongs to the current run_logged step.
# A `.progress` from a previous asset or run must never drive (and freeze) the
# display: its mtime must fall at or after the step start (one second of slack
# absorbs the whole-second boundary between the writer's first write and the
# step's start reading), and when a watched destination is known its path must
# be that watch's own side channel — `<watch>.progress` /
# `<watch>.chunks/.progress` — with the `.download` suffix tolerated on the
# watch (the parallel engine writes beside the final name, the curl fallback
# watches the `.download` file).
run_logged_progress_current() { # candidate watch_file step_started
  local pf="$1" watch="$2" step_started="$3" mtime stripped
  [ -n "$step_started" ] || return 1
  mtime="$(stat -c %Y "$pf" 2>/dev/null || stat -f %m "$pf" 2>/dev/null || true)"
  case "$mtime" in ''|*[!0-9]*) return 1;; esac
  [ $((step_started - mtime)) -le 1 ] 2>/dev/null || return 1
  [ -n "$watch" ] || return 0
  case "$pf" in
    "$watch.progress"|"$watch.chunks/.progress") return 0;;
  esac
  stripped="${watch%.download}"
  if [ "$stripped" != "$watch" ]; then
    case "$pf" in
      "$stripped.progress"|"$stripped.chunks/.progress") return 0;;
    esac
  fi
  return 1
}

# The last non-empty line the current step wrote, read from the byte offset
# captured before the step started (the step's output begins there; the step's
# own --- START/END --- markers are skipped). Empty when nothing was written.
run_logged_step_tail() { # start_offset
  local start="$1" size=""
  [ -n "${LOG_FILE:-}" ] && [ -f "$LOG_FILE" ] || return 0
  size="$(file_size "$LOG_FILE" 2>/dev/null || true)"
  case "$size" in ''|*[!0-9]*) return 0;; esac
  [ "$size" -gt "$start" ] || return 0
  tail -c "+$((start + 1))" "$LOG_FILE" 2>/dev/null \
    | tr -d '\r' \
    | grep -v '^--- \(START\|END\): ' \
    | grep -v '^[[:space:]]*$' \
    | tail -n 1
}

# The warning both rescue paths print: warn writes it to the install log and
# to stderr, so the operator sees it and the post-mortem keeps it.
run_logged_completed_warning() { # desc line grace
  warn "⚠ $1: the command printed its completion line (\"$2\") but did not exit within the $3s grace; terminated it and continued (work is complete)."
}

# The step's success line (shared by the normal and the rescued success).
run_logged_success_line() { # desc elapsed
  local done_desc="$1"
  if [ -t 2 ]; then printf "\r\033[K" >&2; done_desc="$(fit_text "$1" "$(( $(text_limit) - 14 ))")"; fi
  printf "  ${C_GREEN}✓${C_RESET} %s ${C_DIM}(%ds)${C_RESET}\n" "$done_desc" "$2" >&2
}

# Terminate a lingered step's tree: the command (a direct child of the timeout
# wrapper) first, then the wrapper itself. Best effort: a missing pkill or an
# already-dead pid is not an error.
run_logged_terminate_tree() { # pid signal
  command -v pkill >/dev/null 2>&1 && pkill -"$2" -P "$1" 2>/dev/null || true
  kill -"$2" "$1" 2>/dev/null || true
  return 0
}

# Post-hoc completion rescue: a step that ended on its timeout budget (rc 124)
# and left a completion-matching last line is success. Never fires for any
# other exit code, and never on an error tail (the last line must match).
run_logged_completed_rescue() { # rc regex desc start_t step_start
  local rc="$1" regex="$2" desc="$3" start_t="$4" step_start="$5" line elapsed grace
  [ "$rc" = 124 ] || return 1
  [ -n "$regex" ] || return 1
  line="$(run_logged_step_tail "$step_start")"
  [ -n "$line" ] || return 1
  printf '%s\n' "$line" | grep -Eq "$regex" || return 1
  grace="$(run_logged_completed_grace)"
  elapsed=$(( $(date +%s) - start_t ))
  [ "$elapsed" -ge 0 ] || elapsed=0
  run_logged_completed_warning "$desc" "$line" "$grace"
  run_logged_success_line "$desc" "$elapsed"
  return 0
}

run_logged() { # [--completed-regex RE] desc timeout workdir cmd...; DSH_RUN_LOG_PROGRESS_FILE / _TOTAL add byte progress
  local completed_regex=""
  if [ "${1:-}" = "--completed-regex" ]; then
    completed_regex="${2:-}"
    shift 2
  fi
  local desc="$1" timeout="$2" workdir="$3"
  shift 3
  local start_t rc=0
  start_t="$(date +%s)"
  local step_start
  step_start="$(run_logged_log_size)"
  local watch_file="${DSH_RUN_LOG_PROGRESS_FILE:-}" watch_total="${DSH_RUN_LOG_PROGRESS_TOTAL:-}"
  case "$watch_total" in ''|*[!0-9]*) watch_total="";; esac
  # A download's first progress line is worth a non-TTY line even when the
  # previous step printed recently: the throttle restarts per watched download.
  if [ -n "$watch_file" ]; then LAST_PROGRESS_PLAIN_AT=0; fi

  if [ "$VERBOSE" = 1 ]; then
    printf "  ${C_CYAN}▸${C_RESET} %s...\n" "$desc" >&2
    ( cd "$workdir" && run_limited "$timeout" "$@" ) 2>&1 | tee -a "$LOG_FILE" >&2
    rc="${PIPESTATUS[0]}"
    # No heartbeat loop here: the post-hoc rescue still recognizes a
    # completed-output step that ended on its timeout budget.
    run_logged_completed_rescue "$rc" "$completed_regex" "$desc" "$start_t" "$step_start" && return 0
    return "$rc"
  fi

  if [ "$QUIET" = 1 ]; then
    ( cd "$workdir" && run_limited "$timeout" "$@" ) >> "${LOG_FILE:-/dev/null}" 2>&1
    rc=$?
    run_logged_completed_rescue "$rc" "$completed_regex" "$desc" "$start_t" "$step_start" && return 0
    return "$rc"
  fi

  local init_desc="$desc"
  if [ -t 2 ]; then init_desc="$(fit_text "$desc" "$(( $(text_limit) - 8 ))")"; fi
  printf "  ${C_CYAN}⏳${C_RESET} %s..." "$init_desc" >&2
  printf '\n--- START: %s (dir: %s) ---\n' "$desc" "$workdir" >> "${LOG_FILE:-/dev/null}" 2>/dev/null || true

  ( exec 9>&-; cd "$workdir" && run_limited "$timeout" "$@" ) >> "${LOG_FILE:-/dev/null}" 2>&1 &
  local pid=$!
  CURRENT_RUN_LOGGED_PID="$pid"

  local spin='-\|/' i=0 hb_interval
  local completed_grace matched_at="" matched_line="" live_rescued=0 kill_deadline=0
  completed_grace="$(run_logged_completed_grace)"
  hb_interval="$(heartbeat_interval)"
  while kill -0 "$pid" 2>/dev/null; do
    local elapsed_cur=$(( $(date +%s) - start_t ))
    [ "$elapsed_cur" -ge 0 ] || elapsed_cur=0
    local prog="" alt="" pf="" bytes=""
    for pf in "$PREFIX/harness/.cache/"*.chunks/.progress "$PREFIX/harness/.cache/"*.progress "$workdir/"*.chunks/.progress "$workdir/"*.progress; do
      [ -f "$pf" ] || continue
      run_logged_progress_current "$pf" "$watch_file" "$start_t" || continue
      prog="$(cat "$pf" 2>/dev/null || true)"
      [ -n "$prog" ] && break
    done
    # The watched destination file (the download being written) is the live
    # truth and is rendered as the owned byte form; a *.progress side channel
    # above drives the display only while it belongs to THIS step's download
    # (fresh mtime plus the watched name), never a previous run's residue.
    if [ -n "${DSH_RUN_LOG_TICK_DIR:-}" ]; then
      local tick_count
      tick_count="$(find "$DSH_RUN_LOG_TICK_DIR" -type f 2>/dev/null | wc -l | tr -d ' ')"
      if [ -n "$tick_count" ] && [ "$tick_count" -gt 0 ]; then
        alt="${tick_count} file(s) extracted${alt:+ — $alt}"
      fi
    fi
    if [ -n "$watch_file" ]; then
      bytes="$(file_size "$watch_file" 2>/dev/null || true)"
      if [ -n "$bytes" ] && [ "$bytes" -gt 0 ]; then
        if [ -n "$watch_total" ] && [ "$watch_total" -gt 0 ]; then
          local pct=$((bytes * 100 / watch_total))
          [ "$pct" -le 100 ] || pct=100
          alt="$((bytes / 1048576)) MB of $((watch_total / 1048576)) MB (${pct}%)"
        else
          alt="$((bytes / 1048576)) MB"
        fi
      fi
    fi
    if [ -t 2 ]; then
      # A TTY gets one rewritten frame, width-clamped so it can never wrap.
      if progress_enabled; then
        i=$(( (i + 1) % 4 ))
        tty_frame "${spin:$i:1}" "$desc" "$prog" "$alt" "$elapsed_cur"
      fi
    else
      local note_prog="$prog"
      [ -n "$note_prog" ] || note_prog="$alt"
      if [ -n "$note_prog" ]; then
        progress_note "⏳ $desc: $note_prog (${elapsed_cur}s)"
      elif [ "$elapsed_cur" -ge "$hb_interval" ]; then
        # Non-TTY heartbeat: a long silent step must still say it is alive; the
        # non-TTY throttle in progress_note caps the log at one line per 30s.
        progress_note "… still working: $desc (${elapsed_cur}s)"
      fi
    fi
    # Completed-output rescue: once the step's own last line matches, start
    # the grace clock. The match must still hold on a later poll (a tail that
    # moved on, e.g. to an error line, cancels the rescue); a process still
    # alive after the grace is terminated and the step reported as success.
    if [ -n "$completed_regex" ] && [ "$live_rescued" = 0 ]; then
      local tail_line=""
      tail_line="$(run_logged_step_tail "$step_start")"
      if [ -n "$tail_line" ] && printf '%s\n' "$tail_line" | grep -Eq "$completed_regex"; then
        [ -n "$matched_at" ] || matched_at="$(date +%s)"
        matched_line="$tail_line"
      else
        matched_at=""
        matched_line=""
      fi
      if [ -n "$matched_at" ] && [ $(( $(date +%s) - matched_at )) -ge "$completed_grace" ]; then
        live_rescued=1
        run_logged_completed_warning "$desc" "$matched_line" "$completed_grace"
        run_logged_terminate_tree "$pid" TERM
        kill_deadline=$(( $(date +%s) + 5 ))
      fi
    elif [ "$live_rescued" = 1 ]; then
      # TERM first, KILL after ~5s: a TERM-ignoring child can never stall the
      # step past its kill window.
      if [ "$(date +%s)" -ge "$kill_deadline" ]; then
        run_logged_terminate_tree "$pid" KILL
        kill_deadline=$(( $(date +%s) + 86400 ))
      fi
    fi
    sleep 0.2
  done

  CURRENT_RUN_LOGGED_PID=""
  wait "$pid" 2>/dev/null || rc=$?
  printf '\n--- END: %s (exit: %d) ---\n' "$desc" "$rc" >> "${LOG_FILE:-/dev/null}" 2>/dev/null || true

  local elapsed=$(( $(date +%s) - start_t ))
  [ "$elapsed" -ge 0 ] || elapsed=0

  # The live rescue already printed its warning and terminated the lingered
  # process; the step is complete, so it reports success with the elapsed time.
  if [ "$live_rescued" = 1 ]; then
    run_logged_success_line "$desc" "$elapsed"
    return 0
  fi
  # A step killed by its timeout budget with the completion line as its own
  # last output is rescued post-hoc (the verbose/quiet paths and any race the
  # live loop did not observe).
  if run_logged_completed_rescue "$rc" "$completed_regex" "$desc" "$start_t" "$step_start"; then
    return 0
  fi

  if [ "$rc" = 0 ]; then
    run_logged_success_line "$desc" "$elapsed"
    return 0
  else
    if [ -t 2 ]; then printf "\r\033[K" >&2; fi
    local fail_desc="$desc"
    if [ -t 2 ]; then fail_desc="$(fit_text "$desc" "$(( $(text_limit) - 44 ))")"; fi
    printf "  ${C_RED}✗${C_RESET} ${C_BOLD}%s${C_RESET} ${C_RED}failed${C_RESET} ${C_DIM}(exit code %d, %ds)${C_RESET}\n" "$fail_desc" "$rc" "$elapsed" >&2
    if [ -f "$LOG_FILE" ] && [ "$LOG_FILE" != "/dev/null" ] && [ "${DSH_RUN_LOG_NO_FAILURE_TAIL:-0}" != 1 ]; then
      printf "\n${C_RED}Last 15 lines of log (${LOG_FILE}):${C_RESET}\n" >&2
      printf "${C_DIM}─────────────────────────────────────────────────────────────────${C_RESET}\n" >&2
      tail -n 15 "$LOG_FILE" >&2
      printf "${C_DIM}─────────────────────────────────────────────────────────────────${C_RESET}\n\n" >&2
    fi
    return "$rc"
  fi
}

usage() {
  cat <<'USAGE'
dsh installer — installs or updates a dsh build without sudo.

Usage:
  install.sh [options]                 install (or refresh) the channel build
  install.sh --update [options]        mechanical update of an existing install
  install.sh --repair [--check]        verify the install and fix the safe breaks
  install.sh --clean                   clean failed builds, staging, and temp files
  install.sh --uninstall [--purge]     remove the install (default: keep data)

Options:
  --clean             remove failed builds, incomplete trees, and temporary
                      staging files (keeps complete builds and all user data)
  --prefix DIR        install root (default: $HOME/.dsh)
  --bin-dir DIR       where the `dsh` shim goes (default: $HOME/.local/bin;
                      env DSH_BIN_DIR; use an isolated dir for tests)
  --channel NAME      stable | beta (default: stable)
  --source SRC        explicit source build: local directory, local tarball,
                      or tarball/archive URL. Without it (and without
                      --no-prebuilt) the newest published release is installed
                      and no source build ever runs
  --ref REF           override the git ref fetched from GitHub (default: channel)
  --profile NAME      profile to seed (default: web)
  --profile-source SRC  companion profile: local dir, local tarball, tarball
                      URL, or git URL (default for --profile web: the Enpoi
                      profile repo; empty disables the profile fetch)
  --profile-ref REF   git ref fetched from a git profile source (default: the
                      selected channel for the canonical Enpoi profile repo,
                      HEAD otherwise)
  --service-unit U    systemd user unit / launchd label to restart on update
                      (default: auto-detected only when it references --prefix)
  --no-service        do not install or start a background service unit
                      (updates still restart a unit already referencing --prefix)
  --no-tailnet        accepted for compatibility; install and update never
                      configure tailnet exposure (run `dsh tailscale serve` to
                      opt in; also DSH_NO_TAILNET=1)
  --no-prebuilt       explicit source build: skip the verified prebuilt
                      download from the newest published release and build the
                      channel archive (also DSH_NO_PREBUILT=1)
  --dsh-home DIR      harness home override (default: $DSH_HOME or $HOME/.dsh);
                      update fails loudly when it disagrees with install-state.json
  --merge-baseline F  run the profile's three-way merge engine against F
                      (timestamped backups; never fail closed)
  --no-profile-merge  skip the additive shipped-profile patch merge (new shipped
                      rows/sections are not added; the live patch stays untouched)
  --forget PATH       with --update: record PATH in $DSH_HOME/update/tombstones.txt
                      so updates keep it deleted (repeatable; relative paths only).
                      CLI parity for the tombstone file — the file stays canonical
  --accept-shipped PATH
                      with --update: remove PATH's pin from $DSH_HOME/update/pins.yaml
                      and take the shipped file now when the installed version's
                      pristine archive has it; otherwise the next update takes it
                      (repeatable; relative paths only)
  --update            mechanical update: install, migrate, switch, self-check,
                      roll back to the previous versioned dir on failure
  --prepare           with --update: run the full flow through profile,
                      dependencies, and migrations, then record the staged
                      tree in $PREFIX/harness/.staged-apply.json and exit 0
                      WITHOUT switching current or restarting anything
                      (idempotent for the version already staged; a newer
                      target replaces the record)
  --apply             with --update: switch to the tree recorded by
                      $PREFIX/harness/.staged-apply.json, restart the service,
                      backfill when the new Web runtime answers, self-check,
                      health-check, prune, and consume the applied record.
                      Refuses when nothing is staged or the target is already
                      current; after a rollback, prepare again before applying
  --cancel            with --update: stop a live update run — SIGTERM the
                      runner pid from $PREFIX/harness/.update-run.json, wait
                      (DSH_CANCEL_TIMEOUT, default 10s), escalate to SIGKILL —
                      sweep its partial artifacts, and mark the run cancelled.
                      Refused while the run is past the switch (phase
                      switching/applying). A plain `dsh update` that meets a
                      live run attaches and follows it instead of failing.
  --repair            verify the install's invariants (version dirs, current,
                      shim, profile tree, services, settings, ports) and fix the
                      safe ones; report the rest with the exact remedy command
  --check             with --repair: report only; non-zero exit on findings
  --uninstall         remove the install; the default keeps $DSH_HOME
  --keep-data         with --uninstall: keep $DSH_HOME so a re-install resumes
                      (this is the default)
  --purge             with --uninstall: remove everything including caches,
                      state and logs; requires typing "purge"; --dry-run lists
                      exactly what would be removed
  --confirm-purge     with --uninstall --purge: skip typing "purge" (scripts)
  --dry-run           print the plan and exit; writes nothing. With --update
                      this also inspects the newest release read-only: the
                      ladder rung, expected download size, changed files,
                      deletions, and the local tree against the installed
                      version's release manifest (see scripts/update-inspect.mjs)
  --force             rebuild/reinstall even when the version is already present
  --force-downgrade   allow a downgrade to an older version
  --write-rc          add the bin dir to the detected shell's startup files
                      (bash ~/.bash_profile|.bash_login|.profile + ~/.bashrc,
                      zsh ~/.zshrc / ~/.zprofile, fish config.fish)
  --verbose, -v       print full command and build output (do not redirect to log)
  --quiet, -q         suppress progress/detail lines (warnings, errors, and the
                      final summary still print)
  --no-open           do not try to open the Web UI URL after install
  --seed-worker HOME  seed a private attempt home from this local release only
  --json              print a single JSON status object on stdout
  -h, --help          this help

Environment:
  DSH_GITHUB_REPO / DSH_GITHUB_URL   repository slug / base URL parameter
  DSH_NODE_VERSION                   Node version fetched when PATH has none
  DSH_INSTALL_TIMEOUT/BUILD_TIMEOUT  command budgets in seconds
  DSH_HOME                           harness home (default: $HOME/.dsh)
  DSH_PROFILE_SOURCE / DSH_PROFILE_REF   profile source and git ref
  DSH_PROFILE_TOKEN                  bearer token for a private profile source
                                     (falls back to GH_TOKEN / GITHUB_TOKEN / gh)
  DSH_DEFAULT_PROFILE_SOURCE         built-in default profile source
  DSH_PROFILE_INSTALL_TIMEOUT        profile `pnpm install` budget in seconds
  DSH_INSTALL_LOG_MAX_BYTES          install.log cap in bytes (default 20971520);
                                     a larger file rotates to install.log.1
                                     before the next session appends
  DSH_WEB_HOST / DSH_WEB_PORT        Web UI URL printed (and opened when a
                                     display exists); default 127.0.0.1:3080
  DSH_NO_OPEN                        same as --no-open
  DSH_NO_SERVICE                     same as --no-service
  DSH_NO_TAILNET                     accepted for compatibility (tailnet
                                     exposure is opt-in via `dsh tailscale serve`)
  DSH_TAILNET_PORT                   tailnet HTTPS port `dsh tailscale serve`
                                     claims (default 8443)
  DSH_NO_PREBUILT                    same as --no-prebuilt
  SOURCE                             same as --source (explicit source build;
                                     default is the newest published release)
  DSH_NO_PROFILE_MERGE               same as --no-profile-merge
  DSH_CANCEL_TIMEOUT                 seconds to wait after SIGTERM before
                                     SIGKILLing a run cancelled by
                                     `dsh update --cancel` (default 10)
  DSH_ATTACH_INTERVAL                seconds between polls when `dsh update`
                                     attaches to a live run (default 2)
  DSH_UPDATE_MODE                    labels a no-flag run in the engine run
                                     marker: plain (default) or one-shot

Exit codes: 0 success, 1 failure (update rolls back first), 42 sudo trap fired.
USAGE
}

# One EXIT trap owns all cleanup: staging dirs, a pre-switch user-file restore
# that an early die did not reach explicitly, the portable mkdir lock
# directory, and the launcher's launchd job (detached, darwin only). A single
# chained trap keeps the existing cleanup from being clobbered by a later trap
# registration. The first statement finalizes the engine run marker
# (attach/cancel contract) from the exit status; it and the launchd release
# are definition-guarded because the trap is registered before the functions
# and must never break a library-only source.
trap 'exit_rc=$?; if command -v recover_stopped_service_on_exit >/dev/null 2>&1; then recover_stopped_service_on_exit; fi; if [ "${RUN_MARKER_ACTIVE:-0}" = 1 ] && command -v run_marker_exit_hook >/dev/null 2>&1; then run_marker_exit_hook "$exit_rc"; fi; if [ -n "${STAGED:-}" ]; then rm -rf "$STAGED"; fi; if [ -n "${PROFILE_STAGE:-}" ]; then rm -rf "$PROFILE_STAGE"; fi; if [ -n "${PRE_SWITCH_RESTORE:-}" ]; then restore_pre_switch "$PRE_SWITCH_RESTORE" "the update"; fi; if [ -n "${INSTALLER_HOLD_FILE:-}" ]; then rm -f "$INSTALLER_HOLD_FILE" 2>/dev/null || true; fi; if [ -n "${UPDATE_LOCK_DIR:-}" ]; then rm -rf "$UPDATE_LOCK_DIR" 2>/dev/null; fi; if [ -n "${UPDATE_LOCK_FILE:-}" ]; then exec 9>&- 2>/dev/null || true; fi; if [ -n "${CURRENT_RUN_LOGGED_PID:-}" ]; then kill -TERM "$CURRENT_RUN_LOGGED_PID" 2>/dev/null || true; fi; if command -v release_update_job_at_exit >/dev/null 2>&1; then release_update_job_at_exit; fi' EXIT

# ── Argument parsing ────────────────────────────────────────────────────────
need_value() { [ "$#" -ge 2 ] || die "option $1 needs a value"; }
while [ "$#" -gt 0 ]; do
  arg="$1"
  case "$arg" in
    --seed-worker)
      [ "$#" -eq 2 ] || die "usage: bash RELEASE/scripts/install.sh --seed-worker ABSOLUTE_ATTEMPT_HOME"
      [ -n "$SELF" ] && [ -f "$(dirname "$SELF")/worker-profile.mjs" ] || die "--seed-worker requires a local release script"
      command -v node >/dev/null 2>&1 || die "--seed-worker requires the release-compatible Node on PATH"
      exec node "$(dirname "$SELF")/worker-profile.mjs" "$2"
      ;;
    --prefix) need_value "$@"; PREFIX="$2"; shift 2;;
    --prefix=*) PREFIX="${arg#*=}"; shift;;
    --bin-dir) need_value "$@"; BIN_DIR="$2"; BIN_DIR_EXPLICIT=1; shift 2;;
    --bin-dir=*) BIN_DIR="${arg#*=}"; BIN_DIR_EXPLICIT=1; shift;;
    --channel) need_value "$@"; CHANNEL="$2"; shift 2;;
    --channel=*) CHANNEL="${arg#*=}"; shift;;
    --source) need_value "$@"; SOURCE="$2"; shift 2;;
    --source=*) SOURCE="${arg#*=}"; shift;;
    --ref) need_value "$@"; REF="$2"; shift 2;;
    --ref=*) REF="${arg#*=}"; shift;;
    --profile) need_value "$@"; PROFILE="$2"; shift 2;;
    --profile=*) PROFILE="${arg#*=}"; shift;;
    --profile-source) need_value "$@"; PROFILE_SOURCE="$2"; shift 2;;
    --profile-source=*) PROFILE_SOURCE="${arg#*=}"; shift;;
    --profile-ref) need_value "$@"; PROFILE_REF="$2"; PROFILE_REF_EXPLICIT=1; shift 2;;
    --profile-ref=*) PROFILE_REF="${arg#*=}"; PROFILE_REF_EXPLICIT=1; shift;;
    --service-unit) need_value "$@"; SERVICE_UNIT="$2"; shift 2;;
    --service-unit=*) SERVICE_UNIT="${arg#*=}"; shift;;
    --no-service) SERVICE_INSTALL=0; SERVICE_INSTALL_EXPLICIT=1; shift;;
    --no-tailnet) NO_TAILNET=1; shift;;
    --no-prebuilt) NO_PREBUILT=1; shift;;
    --dsh-home) need_value "$@"; DSH_HOME="$2"; shift 2;;
    --dsh-home=*) DSH_HOME="${arg#*=}"; shift;;
    --merge-baseline) need_value "$@"; MERGE_BASELINE="$2"; shift 2;;
    --merge-baseline=*) MERGE_BASELINE="${arg#*=}"; shift;;
    --no-profile-merge) NO_PROFILE_MERGE=1; shift;;
    --forget) need_value "$@"; FORGET_PATHS="${FORGET_PATHS:+$FORGET_PATHS
}$2"; shift 2;;
    --forget=*) FORGET_PATHS="${FORGET_PATHS:+$FORGET_PATHS
}${arg#*=}"; shift;;
    --accept-shipped) need_value "$@"; ACCEPT_SHIPPED_PATHS="${ACCEPT_SHIPPED_PATHS:+$ACCEPT_SHIPPED_PATHS
}$2"; shift 2;;
    --accept-shipped=*) ACCEPT_SHIPPED_PATHS="${ACCEPT_SHIPPED_PATHS:+$ACCEPT_SHIPPED_PATHS
}${arg#*=}"; shift;;
    --update) UPDATE_MODE=1; shift;;
    --prepare) UPDATE_PREPARE=1; shift;;
    --apply) UPDATE_APPLY=1; shift;;
    --cancel) UPDATE_CANCEL=1; shift;;
    --repair) REPAIR_MODE=1; shift;;
    --clean) CLEAN_MODE=1; shift;;
    --uninstall) UNINSTALL_MODE=1; shift;;
    --keep-data) PURGE=0; shift;;
    --purge) PURGE=1; shift;;
    --confirm-purge) CONFIRM_PURGE=1; shift;;
    --check) CHECK_ONLY=1; shift;;
    --dry-run) DRY_RUN=1; shift;;
    --delta) DSH_DELTA=1; shift;;
    --force) FORCE=1; shift;;
    --force-downgrade) FORCE_DOWNGRADE=1; shift;;
    --write-rc) WRITE_RC=1; shift;;
    --verbose|-v) VERBOSE=1; shift;;
    --quiet|-q) QUIET=1; shift;;
    --no-open) NO_OPEN=1; shift;;
    --json) JSON_OUT=1; shift;;
    --service-guard) GUARD_MODE=1; shift;;
    --guard-baseline) need_value "$@"; GUARD_BASELINE="$2"; shift 2;;
    --guard-baseline=*) GUARD_BASELINE="${arg#*=}"; shift;;
    --guard-timeout) need_value "$@"; GUARD_TIMEOUT="$2"; shift 2;;
    --guard-timeout=*) GUARD_TIMEOUT="${arg#*=}"; shift;;
    --guard-expect-restart) GUARD_EXPECT_RESTART=1; shift;;
    --guard-backfill-tree) need_value "$@"; GUARD_BACKFILL_TREE="$2"; shift 2;;
    --guard-web-port) need_value "$@"; export DSH_WEB_PORT="$2"; shift 2;;
    --guard-home) need_value "$@"; GUARD_HOME="$2"; shift 2;;
    --guard-home=*) GUARD_HOME="${arg#*=}"; shift;;
    --guard-label) need_value "$@"; GUARD_LAUNCHD_LABEL="$2"; shift 2;;
    --guard-label=*) GUARD_LAUNCHD_LABEL="${arg#*=}"; shift;;
    -h|--help) usage; exit 0;;
    --) shift; break;;
    *) die "unknown option: $arg (see --help)";;
  esac
done

# ── Portable helpers ────────────────────────────────────────────────────────
# DSH_PROFILE_REF names an explicit ref exactly like --profile-ref does.
[ -n "$PROFILE_REF" ] && PROFILE_REF_EXPLICIT=1

# Timeout wrapper for run_logged's background subshell. This function exec()s
# (replacing its own process and closing the inherited lock FD), so every caller
# must invoke it in a subshell — `( run_limited ... )` — never directly in the
# installer's shell, or the update ends when the wrapped command does.
run_limited() {
  local seconds="$1"; shift
  exec 9>&- 2>/dev/null || true
  # --kill-after: a TERM-ignoring child can never stall a step past the kill
  # window; the limit being genuinely hit still yields 124.
  if command -v timeout >/dev/null 2>&1; then exec timeout --kill-after=15 "$seconds" "$@"
  elif command -v gtimeout >/dev/null 2>&1; then exec gtimeout --kill-after=15 "$seconds" "$@"
  else exec "$@"; fi
}

host_short_name() {
  # One resolution chain shared with the fish profile (profile/web/fish/ds.fish):
  # `hostname -s`, then `hostname`, then `uname -n`, then a literal. A
  # fully-qualified name is trimmed to its first label so an FQDN host still
  # matches its `<short>.yaml` device patch. A successful-but-empty hostname
  # must not win over the fallbacks.
  local h
  h="$(hostname -s 2>/dev/null || true)"
  [ -n "$h" ] || h="$(hostname 2>/dev/null || true)"
  [ -n "$h" ] || h="$(uname -n 2>/dev/null || true)"
  case "$h" in *.*) h="${h%%.*}";; esac
  [ -n "$h" ] || h="this-host"
  printf '%s' "$h"
}

# Atomically repoint harness/current: build the new symlink beside the old one,
# then rename it over. mv -T is GNU-only; mv -h is the BSD/macOS spelling (plain
# mv would follow a directory symlink and move the temporary link inside the old
# tree), and Node's rename(2) is the atomic fallback. The link is never removed
# before the move: that would open a window where harness/current does not exist.
switch_current() { # target -> 0
  local target="$1" link="$PREFIX/harness/current" tmp="$PREFIX/harness/.current.tmp.$$"
  rm -f "$tmp" 2>/dev/null || true
  ln -sfn "$target" "$tmp" || return 1
  if mv -Tf "$tmp" "$link" 2>/dev/null; then SWITCH_DONE=1; return 0; fi
  if mv -hf "$tmp" "$link" 2>/dev/null; then SWITCH_DONE=1; return 0; fi
  if [ -n "${NODE:-}" ] && [ -x "$NODE" ]; then
    "$NODE" -e 'require("fs").renameSync(process.argv[1], process.argv[2])' "$tmp" "$link" 2>/dev/null && { SWITCH_DONE=1; return 0; }
  fi
  warn "could not atomically replace $link"
  return 1
}

json_escape() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }

json_lines() { # stdin lines -> ["a", "b"]
  local first=1 line
  printf '['
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    [ "$first" = 1 ] || printf ', '
    first=0
    printf '"%s"' "$(json_escape "$line")"
  done
  printf ']'
}

json_field() { # file key
  local file="$1" key="$2"
  if [ -n "${NODE:-}" ] && [ -x "$NODE" ]; then
    "$NODE" -e 'const fs=require("fs");try{const o=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(String(o[process.argv[2]]??""))}catch{process.exit(1)}' "$file" "$key" 2>/dev/null
  else
    sed -n "s/.*\"$key\": \"\([^\"]*\)\".*/\1/p" "$file" 2>/dev/null | head -n 1
  fi
}

node_at_least() { # bin major minor
  local bin="$1" major="$2" minor="$3" v ma mi
  v="$("$bin" --version 2>/dev/null)" || return 1
  v="${v#v}"
  ma="${v%%.*}"
  v="${v#*.}"
  mi="${v%%.*}"
  case "$ma" in ''|*[!0-9]*) return 1;; esac
  case "$mi" in ''|*[!0-9]*) return 1;; esac
  if [ "$ma" -gt "$major" ]; then return 0; fi
  if [ "$ma" -eq "$major" ] && [ "$mi" -ge "$minor" ]; then return 0; fi
  return 1
}

# Whether a Node binary satisfies the workspace engine floor
# `^24.22.3 || >=26.13.1`. This is stricter than node_at_least: Node 25 is not
# in the supported range, and 24.22.0/1/2 are rejected.
node_supported() { # bin
  local bin="$1" v ma mi pa rest
  v="$("$bin" --version 2>/dev/null)" || return 1
  v="${v#v}"
  ma="${v%%.*}"; rest="${v#*.}"; mi="${rest%%.*}"; rest="${rest#*.}"; pa="${rest%%.*}"
  case "$ma" in ''|*[!0-9]*) return 1;; esac
  case "$mi" in ''|*[!0-9]*) return 1;; esac
  case "$pa" in ''|*[!0-9]*) return 1;; esac
  if [ "$ma" -eq 24 ]; then
    [ "$mi" -gt 22 ] || { [ "$mi" -eq 22 ] && [ "$pa" -ge 3 ]; }
    return $?
  fi
  if [ "$ma" -eq 26 ]; then
    [ "$mi" -gt 13 ] || { [ "$mi" -eq 13 ] && [ "$pa" -ge 1 ]; }
    return $?
  fi
  [ "$ma" -gt 26 ]
}

ver_lt() { # true when version $1 < $2 (semver order, prerelease identifiers included)
  local a="$1" b="$2" abase apre bbase bpre ai bi an bn i max
  abase="${a%%-*}"; apre=""; [ "$a" = "$abase" ] || apre="${a#*-}"
  bbase="${b%%-*}"; bpre=""; [ "$b" = "$bbase" ] || bpre="${b#*-}"
  # Positional numeric-segment comparison for any segment count (3-part,
  # 4-part run-suffixed, …); a missing segment counts as 0.
  local -a as=() bs=()
  IFS=. read -r -a as <<EOF
$abase
EOF
  IFS=. read -r -a bs <<EOF
$bbase
EOF
  max="${#as[@]}"
  [ "${#bs[@]}" -gt "$max" ] && max="${#bs[@]}"
  i=0
  while [ "$i" -lt "$max" ]; do
    ai="${as[i]:-0}"; bi="${bs[i]:-0}"
    case "$ai$bi" in *[!0-9]*) return 1;; esac
    if [ "$ai" -ne "$bi" ]; then [ "$ai" -lt "$bi" ]; return; fi
    i=$((i + 1))
  done
  [ -z "$apre" ] && [ -z "$bpre" ] && return 1   # identical releases
  [ -z "$apre" ] && return 1                     # release outranks prerelease
  [ -z "$bpre" ] && return 0                     # prerelease sorts below release
  while [ -n "$apre" ] || [ -n "$bpre" ]; do
    ai="${apre%%.*}"; [ "$ai" = "$apre" ] && apre="" || apre="${apre#*.}"
    bi="${bpre%%.*}"; [ "$bi" = "$bpre" ] && bpre="" || bpre="${bpre#*.}"
    [ -z "$ai" ] && { [ -n "$bi" ] && return 0 || return 1; }
    [ -z "$bi" ] && return 1
    case "$ai" in *[!0-9]*) an=0;; *) an=1;; esac
    case "$bi" in *[!0-9]*) bn=0;; *) bn=1;; esac
    if [ "$an" -ne "$bn" ]; then [ "$an" -lt "$bn" ]; return; fi
    if [ "$an" = 1 ]; then
      [ "$ai" -ne "$bi" ] && { [ "$ai" -lt "$bi" ]; return; }
    else
      [ "$ai" != "$bi" ] && { [ "$ai" \< "$bi" ] && return 0; return 1; }
    fi
  done
  return 1
}

# Evaluate one Homebrew `shellenv` export under POSIX rules. The user's login
# shell decides `brew shellenv`'s syntax; forcing SHELL=/bin/sh asks for POSIX
# output, and the guard refuses fish/csh forms outright so no foreign syntax is
# ever eval'd by this sh (observed otherwise as `set: --: invalid option` /
# `fish_add_path: command not found` on macOS fish users).
load_brew_env() { # brew-binary -> 0
  local brew_bin="$1" env_out
  env_out="$(SHELL=/bin/sh HOMEBREW_NO_AUTO_UPDATE=1 "$brew_bin" shellenv 2>/dev/null || true)"
  case "$env_out" in
    *'set --global'*|*'set -gx'*|*'fish_add_path'*|*'setenv '*|*'endif'*) env_out="" ;;
  esac
  [ -n "$env_out" ] && eval "$env_out"
  return 0
}

# Move the installer off a cwd that no longer exists (or that lives inside the
# prefix the run is about to replace) before any child process inherits it.
# `curl … | bash` started from inside ~/.dsh is the observed case: the prefix is
# wiped, and every later `cd`/`getcwd` in the shell and its children prints
# "shell-init/chdir: error retrieving current directory". `$HOME` (or `/`) is
# guaranteed to exist.
ensure_safe_cwd() {
  local cwd="" home="${HOME:-/}"
  if ! cwd="$(pwd -P 2>/dev/null)"; then
    cd "$home" 2>/dev/null || cd / 2>/dev/null || true
    return 0
  fi
  case "$cwd" in
    "$PREFIX"|"$PREFIX"/*|"$DSH_HOME"|"$DSH_HOME"/*)
      cd "$home" 2>/dev/null || cd / 2>/dev/null || true
      ;;
  esac
  return 0
}

detect_os_arch() {
  local uname_s
  uname_s="$(uname -s)"
  case "$uname_s" in
    Linux) OS=linux;;
    Darwin) OS=darwin;;
    # Git Bash/MSYS2/Cygwin report a Windows kernel here. Stop before any
    # staging: the harness ships Linux/macOS binaries and cannot run natively.
    MINGW*|MSYS*|CYGWIN*|Windows_NT|UWIN*)
      die "unsupported OS: $uname_s — this is a Windows shell (Git Bash/MSYS2/Cygwin); the harness runs on Linux and macOS only. Use WSL 2 instead: run 'wsl --install' in PowerShell, then run this installer inside the WSL Linux shell.";;
    *) die "unsupported OS: $uname_s — Linux and macOS only";;
  esac
  case "$(uname -m)" in
    x86_64|amd64) ARCH=x64;;
    aarch64|arm64) ARCH=arm64;;
    *) die "unsupported architecture: $(uname -m)";;
  esac

  DISTRO_NAME=""
  if [ "$OS" = "darwin" ]; then
    DISTRO_NAME="macOS $(sw_vers -productVersion 2>/dev/null || uname -r)"
    # Homebrew environment detection: Apple Silicon (/opt/homebrew) or Intel (/usr/local).
    if [ -x "/opt/homebrew/bin/brew" ]; then
      load_brew_env "/opt/homebrew/bin/brew"
      export PATH="/opt/homebrew/bin:/opt/homebrew/sbin:$PATH"
      DISTRO_NAME="$DISTRO_NAME (Homebrew)"
    elif [ -x "/usr/local/bin/brew" ]; then
      load_brew_env "/usr/local/bin/brew"
      export PATH="/usr/local/bin:/usr/local/sbin:$PATH"
      DISTRO_NAME="$DISTRO_NAME (Homebrew)"
    elif command -v brew >/dev/null 2>&1; then
      load_brew_env "$(command -v brew)"
      DISTRO_NAME="$DISTRO_NAME (Homebrew)"
    fi
  elif [ "$OS" = "linux" ]; then
    if [ -f "/etc/os-release" ]; then
      DISTRO_NAME="$(sed -n 's/^PRETTY_NAME="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' /etc/os-release 2>/dev/null | head -n 1)"
      [ -n "$DISTRO_NAME" ] || DISTRO_NAME="$(sed -n 's/^NAME="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' /etc/os-release 2>/dev/null | head -n 1)"
    fi
    [ -n "$DISTRO_NAME" ] || DISTRO_NAME="Linux"
  fi
}

sudo_trap() { # prepend a failing `sudo` stub; every invocation is recorded
  mkdir -p "$PREFIX/bin" || return 0
  cat > "$PREFIX/bin/sudo" <<EOF
#!/bin/sh
echo "dsh-install: sudo is never used by this installer" >&2
date -u +%Y-%m-%dT%H:%M:%SZ >> "$PREFIX/.sudo-calls" 2>/dev/null || true
exit 42
EOF
  chmod +x "$PREFIX/bin/sudo"
  export PATH="$PREFIX/bin:$PATH"
}

# ── Node ────────────────────────────────────────────────────────────────────
# Pinned SHA-256 for the official Node.js 24.22.3 archives, from
# https://nodejs.org/dist/v24.22.3/SHASUMS256.txt; the download path also checks
# the fetched SHASUMS256.txt against these values. Unix tarballs are fetched by
# fetch_node; the Windows zip pins are consumed by scripts/install.ps1.
node_sha256_for() { # plat arch
  case "${1}-${2}" in
    linux-x64) printf '%s' '061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2';;
    linux-arm64) printf '%s' '261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8';;
    darwin-x64) printf '%s' '977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7';;
    darwin-arm64) printf '%s' 'ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd';;
    win-x64) printf '%s' 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f';;
    win-arm64) printf '%s' 'b3cc74a295b39d4f273271e96f58c06dd2b35757ca12abec64c7d0598b434f14';;
    *) return 1;;
  esac
}

fetch_node() {
  local plat arch tarball url tmp sums sums_url pinned expected actual
  case "$OS" in linux) plat=linux;; darwin) plat=darwin;; *) return 1;; esac
  arch="$ARCH"
  tarball="node-v${DSH_NODE_VERSION}-${plat}-${arch}.tar.gz"
  url="${DSH_NODE_MIRROR:-https://nodejs.org/dist}/v${DSH_NODE_VERSION}/${tarball}"
  tmp="$PREFIX/runtime/.node-tmp-$$"
  mkdir -p "$tmp" "$PREFIX/runtime/node" || return 1
  log "downloading Node.js v${DSH_NODE_VERSION} (${plat}-${arch})"
  DSH_RUN_LOG_PROGRESS_FILE="$tmp/$tarball" run_logged "Downloading Node.js v${DSH_NODE_VERSION} (${plat}-${arch})" 120 "$tmp" curl -fsSL --retry 2 --connect-timeout 20 "$url" -o "$tmp/$tarball" || { warn "Node download failed: $url"; rm -rf "$tmp"; return 1; }
  # Verify against the official SHASUMS256.txt. The embedded checksum for the
  # pinned version is the offline cross-check; when an operator overrides
  # DSH_NODE_VERSION only the published sums apply.
  pinned="$(node_sha256_for "$plat" "$arch" 2>/dev/null || true)"
  sums_url="${DSH_NODE_MIRROR:-https://nodejs.org/dist}/v${DSH_NODE_VERSION}/SHASUMS256.txt"
  sums="$tmp/SHASUMS256.txt"
  if curl -fsSL --retry 2 --connect-timeout 20 "$sums_url" -o "$sums" 2>/dev/null; then
    expected="$(awk -v f="$tarball" '$2 == f {print $1; exit}' "$sums")"
    if [ -z "$expected" ]; then
      warn "Node SHASUMS256.txt has no entry for $tarball"; rm -rf "$tmp"; return 1
    fi
    if [ -n "$pinned" ] && [ "$expected" != "$pinned" ]; then
      warn "Node SHASUMS256.txt disagrees with the pinned checksum for $tarball"; rm -rf "$tmp"; return 1
    fi
  elif [ -n "$pinned" ]; then
    warn "Node SHASUMS256.txt unavailable; verifying against the pinned checksum"
    expected="$pinned"
  else
    warn "Node SHASUMS256.txt unavailable and no pinned checksum for ${plat}-${arch}"; rm -rf "$tmp"; return 1
  fi
  if command -v sha256sum >/dev/null 2>&1; then actual="$(sha256sum "$tmp/$tarball" | awk '{print $1}')"
  elif command -v shasum >/dev/null 2>&1; then actual="$(shasum -a 256 "$tmp/$tarball" | awk '{print $1}')"
  else actual=""; fi
  if [ -z "$actual" ]; then
    warn "no SHA-256 tool (sha256sum or shasum); refusing the unverified Node tarball"; rm -rf "$tmp"; return 1
  fi
  if [ "$actual" != "$expected" ]; then
    warn "Node tarball checksum mismatch"; rm -rf "$tmp"; return 1
  fi
  run_logged "Extracting Node.js" 60 "$tmp" tar -xzf "$tmp/$tarball" -C "$tmp" || { rm -rf "$tmp"; return 1; }
  rm -rf "$PREFIX/runtime/node/$DSH_NODE_VERSION"
  mv "$tmp/node-v${DSH_NODE_VERSION}-${plat}-${arch}" "$PREFIX/runtime/node/$DSH_NODE_VERSION" || { rm -rf "$tmp"; return 1; }
  ln -sfn "$DSH_NODE_VERSION" "$PREFIX/runtime/node/current"
  rm -rf "$tmp"
  return 0
}

resolve_node() { # $1=1 allow fetch
  local allow_fetch="${1:-1}" cand
  NODE=""; NODE_ORIGIN=""
  cand="$(command -v node 2>/dev/null || true)"
  if [ -n "$cand" ] && node_supported "$cand"; then
    NODE="$cand"; NODE_ORIGIN="PATH"
  elif cand="$PREFIX/runtime/node/current/bin/node"; [ -x "$cand" ] && node_supported "$cand"; then
    NODE="$cand"; NODE_ORIGIN="prefix runtime"
  elif cand="$PREFIX/runtime/node/$DSH_NODE_VERSION/bin/node"; [ -x "$cand" ] && node_supported "$cand"; then
    NODE="$cand"; NODE_ORIGIN="prefix runtime"
  elif [ "$allow_fetch" = 1 ] && fetch_node; then
    NODE="$PREFIX/runtime/node/$DSH_NODE_VERSION/bin/node"; NODE_ORIGIN="downloaded"
  else
    return 1
  fi
  if [ -n "$NODE" ] && [ -x "$NODE" ]; then
    export PATH="$(dirname "$NODE"):$PREFIX/bin:$PATH"
  fi
  return 0
}

# An update must not start a supported harness on an unsupported runtime. When
# the install prefix has no supported managed runtime, fetch the pinned one
# first (this is the Node-22 -> Node-24 migration). A fetch failure is
# recoverable: the caller falls back to resolve_node (PATH/recorded).
ensure_managed_runtime() {
  local managed="$PREFIX/runtime/node/current/bin/node" recorded
  if [ -x "$managed" ] && node_supported "$managed"; then
    NODE="$managed"; NODE_ORIGIN="prefix runtime"
    export PATH="$(dirname "$NODE"):$PREFIX/bin:$PATH"
    log "runtime: managed Node.js $("$NODE" --version 2>/dev/null || printf '?') already installed"
    return 0
  fi
  # An install that already records a supported runtime needs no second copy:
  # the update and its service unit can keep using it, exactly as a fresh
  # install reuses a supported host Node instead of fetching one. A host still
  # on Node 22 records an unsupported path and migrates below.
  recorded="$(json_field "$PREFIX/harness/install-state.json" node 2>/dev/null || true)"
  if [ -n "$recorded" ] && [ -x "$recorded" ] && node_supported "$recorded"; then
    NODE="$recorded"; NODE_ORIGIN="recorded"
    export PATH="$(dirname "$NODE"):$PREFIX/bin:$PATH"
    log "runtime: reusing supported recorded Node.js $("$NODE" --version 2>/dev/null || printf '?')"
    return 0
  fi
  log "runtime: managed Node.js missing or below $DSH_MIN_NODE_VERSION; fetching Node v$DSH_NODE_VERSION"
  if fetch_node; then
    NODE="$PREFIX/runtime/node/$DSH_NODE_VERSION/bin/node"; NODE_ORIGIN="downloaded"
    export PATH="$(dirname "$NODE"):$PREFIX/bin:$PATH"
    return 0
  fi
  warn "runtime: could not fetch Node v$DSH_NODE_VERSION"
  return 1
}

# Print a pnpm binary's version (bare x.y.z), or nothing when it cannot report
# one. Runs with an explicit existing cwd: a shim invoked from a deleted cwd
# (the curl|bash-from-inside-the-prefix case) fails getcwd and used to print a
# bare "?". The pin is a usable fallback for the display line.
pnpm_version() { # bin
  local bin="$1" out=""
  [ -n "$bin" ] && [ -x "$bin" ] || return 1
  out="$( ( cd "${PREFIX:-/}" 2>/dev/null || cd /; "$bin" --version 2>/dev/null ) )" || true
  out="${out%%$'\n'*}"
  case "$out" in
    ''|*[!0-9.]*) return 1;;
  esac
  case "$out" in
    *.*.*) printf '%s' "$out"; return 0;;
  esac
  return 1
}

# The version the install summary prints. A version probe that fails (a shim
# from a deleted cwd, a broken corepack activation) must never render "?":
# report the resolved pin, or a plain explanation.
_pnpm_display_version() {
  local v=""
  v="$(pnpm_version "$PNPM" 2>/dev/null || true)"
  [ -n "$v" ] || v="${PNPM_PIN:-}"
  [ -n "$v" ] || v="unknown (pnpm did not report a version; see the install log)"
  printf '%s' "$v"
}

# The pnpm version this install must use: the profile's packageManager when it
# declares one, then the active/staged harness pin (the release pins the pnpm
# its engine is built with). Empty when nothing declares one.
resolve_pnpm_pin() {
  local file pm
  local profile_dir="${PROFILE_DIR:-${DSH_HOME:-}/profiles/${PROFILE:-web}}"
  # shellcheck disable=SC2086  # the prefixes are intentionally literal
  for file in "$profile_dir/package.json" "${HARNESS:-}/package.json" "$PREFIX/harness/${current:-}/package.json"; do
    [ -n "$file" ] && [ "$file" != "/package.json" ] || continue
    [ -f "$file" ] || continue
    pm="$(json_field "$file" packageManager 2>/dev/null || true)"
    case "$pm" in
      pnpm@*) printf '%s' "${pm#pnpm@}"; return 0;;
    esac
  done
  return 1
}

# Corepack's shim resolves its version from the nearest packageManager field.
# A profile without one (the PC's web profile, whose pin lives only on the
# harness) fell through to corepack's default-to-latest and drifted pnpm
# 11 -> 12 across majors. `prepare --activate` makes the pinned version the
# shim default even for a project without its own pin. Best-effort but loud: a
# failed activation warns instead of failing the update, and the pin never
# drifts silently across majors during a run.
activate_pnpm_pin() {
  local pin="" nbin=""
  [ "${DSH_PNPM_PIN:-1}" = 1 ] || return 0
  pin="$(resolve_pnpm_pin 2>/dev/null || true)"
  [ -n "$pin" ] || return 0
  PNPM_PIN="$pin"
  if [ -z "$COREPACK_BIN" ] || [ ! -x "$COREPACK_BIN" ]; then
    nbin="$(dirname "$NODE")"
    [ -x "$nbin/corepack" ] && COREPACK_BIN="$nbin/corepack"
  fi
  if [ -z "$COREPACK_BIN" ] || [ ! -x "$COREPACK_BIN" ]; then
    # No corepack on this machine (common on Macs with a system Node): the
    # ambient pnpm keeps working, so this is information, not a warning. Only
    # an absent/unusable ambient pnpm is worth a warning.
    if [ -n "${PNPM:-}" ] && [ -x "$PNPM" ]; then
      log "pnpm pin: $pin is declared but no corepack binary was found; using the ambient pnpm at $PNPM"
    else
      warn "pnpm pin $pin is declared but neither corepack nor a usable ambient pnpm was found"
    fi
    return 1
  fi
  if run_logged "Pinning pnpm $pin (corepack)" 300 "$PREFIX" "$COREPACK_BIN" prepare "pnpm@$pin" --activate; then
    substep_ok "pnpm pinned to $pin"
    log "pnpm pin: activated $pin through corepack (profile/harness packageManager)"
    return 0
  fi
  warn "could not activate the pnpm pin $pin; the next pnpm run may use a different major"
  return 1
}

setup_pnpm() {
  local nbin cc_dir
  nbin="$(dirname "$NODE")"
  COREPACK_HOME="$PREFIX/runtime/corepack"
  COREPACK_ENABLE_DOWNLOAD_PROMPT=0
  # Every installer-driven pnpm run keeps its content-addressable store inside
  # the prefix: agent sandboxes allow $PREFIX but deny the default store under
  # ~/.local/share (EROFS on the store operation lock), and the store lives
  # beside the harness trees, so it survives version switches. Exported as
  # npm_config_store_dir so nested profile scripts inherit it too.
  PNPM_STORE_DIR="$PREFIX/.pnpm-store"
  # Keep pnpm's metadata cache inside the prefix too: a purge then removes it
  # with the prefix instead of leaving ~/.cache/pnpm behind in the user's HOME.
  PNPM_CACHE_DIR="$PREFIX/.pnpm-cache"
  npm_config_store_dir="$PNPM_STORE_DIR"
  npm_config_cache_dir="$PNPM_CACHE_DIR"
  # pnpm 11 reads pnpm_config_* (not npm_config_*); set both spellings.
  pnpm_config_store_dir="$PNPM_STORE_DIR"
  pnpm_config_cache_dir="$PNPM_CACHE_DIR"
  export COREPACK_HOME COREPACK_ENABLE_DOWNLOAD_PROMPT npm_config_store_dir npm_config_cache_dir pnpm_config_store_dir pnpm_config_cache_dir
  # Reuse a compatible ambient pnpm instead of materializing a second copy.
  # "Compatible" means the version equals the declared pin; before the release
  # tree is staged there is no pin, so an unknown ambient pnpm is not reused.
  # A pinned-differently ambient pnpm falls through to corepack, which activates
  # the pin; that prefix copy then wins on later runs.
  local ambient="" ambient_version="" pin=""
  if [ "${DSH_PNPM_REUSE:-1}" = 1 ]; then
    ambient="$(command -v pnpm 2>/dev/null || true)"
    if [ -n "$ambient" ] && [ "$ambient" != "$PREFIX/bin/pnpm" ]; then
      pin="$(resolve_pnpm_pin 2>/dev/null || true)"
      ambient_version="$(pnpm_version "$ambient" 2>/dev/null || true)"
      # Only reuse when a declared pin exists and matches: before the release
      # tree is staged there is no pin, and accepting any ambient pnpm would
      # reintroduce the cross-major drift this installer pins away.
      if [ -n "$pin" ] && [ -n "$ambient_version" ] && [ "$ambient_version" = "$pin" ]; then
        PNPM="$ambient"
        PNPM_PIN="$pin"
        log "pnpm: reusing compatible system pnpm $ambient_version at $ambient (no second copy)"
        return 0
      fi
    fi
  fi
  if [ -x "$PREFIX/bin/pnpm" ]; then
    PNPM="$PREFIX/bin/pnpm"
    activate_pnpm_pin || true
    return 0
  fi
  mkdir -p "$PREFIX/bin" || return 1
  COREPACK_BIN="$nbin/corepack"
  if [ ! -x "$COREPACK_BIN" ] && [ -x "$nbin/npm" ]; then
    log "corepack not bundled with this Node; installing it with npm (user prefix)"
    cc_dir="$PREFIX/runtime/corepack-cli"
    run_logged "Installing corepack CLI" 300 "$PREFIX" "$nbin/npm" install --global --prefix "$cc_dir" corepack@latest || return 1
    COREPACK_BIN="$cc_dir/bin/corepack"
  fi
  [ -x "$COREPACK_BIN" ] || { warn "no corepack available next to $NODE"; return 1; }
  run_logged "Enabling pnpm via corepack" 120 "$PREFIX" "$COREPACK_BIN" enable --install-directory "$PREFIX/bin" pnpm || return 1
  [ -x "$PREFIX/bin/pnpm" ] || { warn "corepack did not produce $PREFIX/bin/pnpm"; return 1; }
  PNPM="$PREFIX/bin/pnpm"
  activate_pnpm_pin || true
  return 0
}

# ── Source acquisition ──────────────────────────────────────────────────────
read_version() { # manifest
  local manifest="$1"
  [ -f "$manifest" ] || return 1
  "$NODE" -e 'const fs=require("fs");const p=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));if(!p.version)process.exit(1);process.stdout.write(String(p.version))' "$manifest" 2>/dev/null
}

digest_hex() { # stable 40-hex digest for builds without git metadata
  if command -v sha1sum >/dev/null 2>&1; then printf '%s' "$1" | sha1sum | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then printf '%s' "$1" | shasum -a 1 | awk '{print $1}'
  else printf '%040d' 0
  fi
}

# ── Rolling-channel commit identity ─────────────────────────────────────────
# A channel branch can advance without a version bump. The target ref's commit
# SHA and the SHA recorded by the installed tree decide whether an update is a
# no-op; version comparison alone would skip a moved rolling branch forever.

commit_same() { # a b -> 0 when one SHA is a prefix of the other (short vs full)
  local a="$1" b="$2"
  [ -n "$a" ] && [ -n "$b" ] || return 1
  [ "${a#"$b"}" != "$a" ] && return 0
  [ "${b#"$a"}" != "$b" ] && return 0
  return 1
}

installed_tree_commit() { # tree -> the build commit the tree recorded, empty when unknown
  local tree="$1" commit=""
  if [ -f "$tree/.dsh-install-complete" ]; then
    commit="$(json_field "$tree/.dsh-install-complete" commit)"
  fi
  if [ -z "$commit" ] && [ -f "$tree/.dsh-build/client-build-environment.json" ]; then
    commit="$("$NODE" -e 'const fs=require("fs");try{const o=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(String(o.environment?.DSH_CLIENT_COMMIT_HASH??""))}catch{process.exit(1)}' "$tree/.dsh-build/client-build-environment.json" 2>/dev/null || true)"
  fi
  case "$commit" in *[!0-9a-fA-F]*|'') commit="";; esac
  printf '%s' "$commit"
}

tree_env_commit() { # tree -> the commit in the tree's own build environment, empty when unknown
  local tree="$1" commit=""
  if [ -f "$tree/.dsh-build/client-build-environment.json" ]; then
    commit="$("$NODE" -e 'const fs=require("fs");try{const o=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(String(o.environment?.DSH_CLIENT_COMMIT_HASH??""))}catch{process.exit(1)}' "$tree/.dsh-build/client-build-environment.json" 2>/dev/null || true)"
  fi
  case "$commit" in *[!0-9a-fA-F]*|'') commit="";; esac
  printf '%s' "$commit"
}

# ── Installed identity (symlink = truth) ────────────────────────────────────
# Identity is split across three sources: the `current` symlink's directory
# name, the tree's .dsh-install-complete marker, and install-state.json. The
# symlink decides WHICH tree is active; the other sources are cross-checked
# against it and (on heal) rewritten to it, so a stale marker — e.g. a 2.60
# marker left inside the active 2.59 tree by an aborted apply — can never make
# the updater believe a different version is installed. Resolution is
# read-only; healing is a separate explicit step so `--dry-run` and
# `repair --check` write nothing.
installed_identity_resolve() { # no args; sets INSTALLED_LINK_DIR/VERSION/COMMIT/MISMATCH
  local link_target tree marker_version package_version state_version state_dir state_commit env_commit
  local mismatches=""
  INSTALLED_LINK_DIR=""
  INSTALLED_VERSION=""
  INSTALLED_COMMIT=""
  INSTALLED_MISMATCH=""
  link_target="$(readlink "$PREFIX/harness/current" 2>/dev/null || true)"
  if [ -n "$link_target" ]; then
    INSTALLED_LINK_DIR="$(basename "$link_target")"
  else
    # No symlink: the recorded state names the tree (a repair recreates the
    # link); never invent an identity beyond what state records.
    INSTALLED_LINK_DIR="$(json_field "$PREFIX/harness/install-state.json" harnessDir 2>/dev/null || true)"
    [ -n "$INSTALLED_LINK_DIR" ] || INSTALLED_LINK_DIR="$(json_field "$PREFIX/harness/install-state.json" version 2>/dev/null || true)"
  fi
  [ -n "$INSTALLED_LINK_DIR" ] || return 1
  tree="$PREFIX/harness/$INSTALLED_LINK_DIR"
  state_version="$(json_field "$PREFIX/harness/install-state.json" version 2>/dev/null || true)"
  state_dir="$(json_field "$PREFIX/harness/install-state.json" harnessDir 2>/dev/null || true)"
  state_commit="$(json_field "$PREFIX/harness/install-state.json" commit 2>/dev/null || true)"
  marker_version=""
  if [ -f "$tree/.dsh-install-complete" ]; then
    marker_version="$(json_field "$tree/.dsh-install-complete" version 2>/dev/null || true)"
  fi
  package_version=""
  if [ -n "$NODE" ] && [ -x "$NODE" ]; then
    package_version="$(read_version "$tree/package.json" 2>/dev/null || true)"
  fi
  # A source rebuild appends -<short-sha> to the directory while its marker
  # records the base version; that one shape is consistent, not a conflict.
  if [ -n "$marker_version" ] && [ "$marker_version" != "$INSTALLED_LINK_DIR" ]; then
    case "$INSTALLED_LINK_DIR" in
      "$marker_version"-*) : ;;
      *) mismatches="${mismatches}current -> $INSTALLED_LINK_DIR but its .dsh-install-complete says '$marker_version'; " ;;
    esac
  fi
  if [ -n "$state_dir" ] && [ "$state_dir" != "$INSTALLED_LINK_DIR" ]; then
    mismatches="${mismatches}install-state.json harnessDir '$state_dir' != current -> $INSTALLED_LINK_DIR; "
  fi
  if [ -n "$state_version" ] && [ "$state_version" != "$INSTALLED_LINK_DIR" ] && [ "$state_version" != "$marker_version" ]; then
    case "$INSTALLED_LINK_DIR" in
      "$state_version"-*) : ;;
      *) mismatches="${mismatches}install-state.json version '$state_version' != current -> $INSTALLED_LINK_DIR; " ;;
    esac
  fi
  # The tree's package.json keeps the BASE version by design (a prebuilt
  # release layers the run number on top: package 0.1.7-enpoi.2, marker
  # 0.1.7-enpoi.2.59; a source build layers `+g<short commit>` on top: package
  # 0.1.7-enpoi.2, marker 0.1.7-enpoi.2+gbb12abc). It is a conflict only when
  # the marker claims a release that does not descend from that base.
  if [ -n "$package_version" ] && [ -n "$marker_version" ]; then
    case "$marker_version" in
      "$package_version"|"$package_version".*|"$package_version"-*|"$package_version"+*) : ;;
      *) mismatches="${mismatches}$INSTALLED_LINK_DIR/package.json base '$package_version' does not prefix its marker '$marker_version'; " ;;
    esac
  fi
  INSTALLED_MISMATCH="$mismatches"
  # Version used for comparisons: the symlink directory, in base form when the
  # directory carries a source-build suffix.
  INSTALLED_VERSION="$INSTALLED_LINK_DIR"
  if [ -n "$marker_version" ]; then
    case "$INSTALLED_LINK_DIR" in
      "$marker_version"-*) INSTALLED_VERSION="$marker_version" ;;
    esac
  elif [ -n "$package_version" ]; then
    case "$INSTALLED_LINK_DIR" in
      "$package_version"-*) INSTALLED_VERSION="$package_version" ;;
    esac
  fi
  # Commit: the tree's own records; when the marker is inconsistent, the
  # poisoned commit is ignored in favour of the tree's build environment, then
  # the state (which still names the symlink's identity).
  env_commit="$(tree_env_commit "$tree")"
  if [ -z "$mismatches" ]; then
    INSTALLED_COMMIT="$(installed_tree_commit "$tree")"
  else
    INSTALLED_COMMIT="$env_commit"
    [ -n "$INSTALLED_COMMIT" ] || { [ "$state_dir" = "$INSTALLED_LINK_DIR" ] && INSTALLED_COMMIT="$state_commit"; }
  fi
  return 0
}

# Rewrite the marker and install-state.json to the symlink truth. Called only
# by writers (update/repair self-heal), never by --dry-run/--check paths.
installed_identity_heal() {
  [ -n "$INSTALLED_MISMATCH" ] || return 0
  local tree="$PREFIX/harness/$INSTALLED_LINK_DIR" old_version=""
  local marker="$tree/.dsh-install-complete"
  local state="$PREFIX/harness/install-state.json" tmp marker_tmp now
  now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  warn "identity mismatch: ${INSTALLED_MISMATCH%; }"
  warn "self-healing from the current symlink (the truth): $INSTALLED_LINK_DIR"
  [ -f "$marker" ] && old_version="$(json_field "$marker" version 2>/dev/null || true)"
  marker_tmp="$marker.tmp.$$"
  if printf '{"version": "%s", "commit": "%s", "installedAt": "%s", "healedFrom": "%s"}\n' \
    "$INSTALLED_VERSION" "$INSTALLED_COMMIT" "$now" "$old_version" > "$marker_tmp" && mv "$marker_tmp" "$marker"; then
    log "identity healed: re-stamped $marker (version=$INSTALLED_VERSION commit=${INSTALLED_COMMIT:-unknown} was='${old_version:-none}')"
  else
    rm -f "$marker_tmp"
    warn "could not re-stamp $marker; the update continues from the symlink truth ($INSTALLED_LINK_DIR)"
  fi
  if [ -f "$state" ]; then
    tmp="$state.tmp.$$"
    if sed -e "s|\"version\": \".*\"|\"version\": \"$INSTALLED_VERSION\"|" \
        -e "s|\"harnessDir\": \".*\"|\"harnessDir\": \"$INSTALLED_LINK_DIR\"|" \
        -e "s|\"commit\": \".*\"|\"commit\": \"$INSTALLED_COMMIT\"|" \
        -e "s|\"updatedAt\": \".*\"|\"updatedAt\": \"$now\"|" \
        "$state" > "$tmp" && mv "$tmp" "$state"; then
      log "identity healed: reconciled $state (version=$INSTALLED_VERSION harnessDir=$INSTALLED_LINK_DIR)"
    else
      rm -f "$tmp"
      warn "could not reconcile $state; the update continues from the symlink truth"
    fi
  fi
  INSTALLED_MISMATCH=""
  INSTALLED_HEALED=1
  return 0
}

# Stamp a tree's install marker. A pre-switch stamp must never write a
# different identity onto the ACTIVE tree (the 2.59/2.60 split: a live tree's
# marker rewritten by an aborted apply made every later run believe a newer
# version was installed): only the active identity itself (or its
# base-<short> source-rebuild form) may be stamped onto it before the switch.
stamp_install_complete() { # tree version commit -> 0 stamped, 1 refused/write failed
  local tree="$1" version="$2" commit="$3" active="" tmp
  active="$(readlink "$PREFIX/harness/current" 2>/dev/null || true)"
  active="$(basename "$active")"
  if [ "$SWITCH_DONE" != 1 ] && [ -n "$active" ] && [ "$(basename "$tree")" = "$active" ] && [ "$version" != "$active" ]; then
    case "$active" in
      "$version"-*) : ;;
      *)
        warn "refusing to stamp the active tree $tree with version '$version' (active identity is '$active'); nothing was written"
        return 1
        ;;
    esac
  fi
  # Temp + rename, never `>`: the engine seeds the staging tree by hardlinking
  # the live tree's installer state, so an in-place truncate would rewrite the
  # ACTIVE tree's marker through the shared inode (the PC's 2.60-in-2.59 split).
  # Renaming installs a fresh inode in this tree and leaves the live one alone.
  tmp="$tree/.dsh-install-complete.tmp.$$"
  printf '{"version": "%s", "commit": "%s", "installedAt": "%s"}\n' "$version" "$commit" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$tmp" || { rm -f "$tmp"; return 1; }
  mv -f "$tmp" "$tree/.dsh-install-complete" || { rm -f "$tmp"; return 1; }
  return 0
}

resolve_target_commit() { # ref url -> target commit SHA, empty when unresolvable
  local ref="$1" url="$2" sha="" raw=""
  if [ -n "$ref" ] && [ -n "$url" ] && command -v git >/dev/null 2>&1; then
    sha="$(GIT_TERMINAL_PROMPT=0 run_limited 30 git ls-remote "$url" "refs/heads/$ref" 2>/dev/null | awk 'NR==1 {print $1}')"
    if [ -z "$sha" ]; then
      # The peeled form resolves an annotated tag to its commit; a lightweight
      # tag (what release creation makes) answers from the plain ref.
      sha="$(GIT_TERMINAL_PROMPT=0 run_limited 30 git ls-remote "$url" "refs/tags/$ref^{}" 2>/dev/null | awk 'NR==1 {print $1}')"
    fi
    if [ -z "$sha" ]; then
      sha="$(GIT_TERMINAL_PROMPT=0 run_limited 30 git ls-remote "$url" "refs/tags/$ref" 2>/dev/null | awk 'NR==1 {print $1}')"
    fi
  fi
  case "$sha" in *[!0-9a-fA-F]*|'') sha="";; esac
  if [ -z "$sha" ] && [ -n "$ref" ] && [ -n "$url" ]; then
    case "$url" in
      https://github.com/*)
        raw="$(curl -fsSL --connect-timeout 10 --max-time 20 "https://api.github.com/repos/$DSH_GITHUB_REPO/commits/$ref" 2>/dev/null || true)"
        # Here-string, not a pipe: the API JSON is one very long line, and an
        # early-exiting consumer would close the pipe mid-write and make the
        # printf builtin report EPIPE ("write error: Broken pipe").
        sha="$(awk -F'"' '/"sha":/ {print $4; exit}' <<<"$raw")"
        ;;
    esac
  fi
  case "$sha" in *[!0-9a-fA-F]*|'') sha="";; esac
  printf '%s' "$sha"
}

# Resolve the target SHA for the source selected by prepare_source: a local git
# checkout answers from its own HEAD; the channel archive answers from the ref.
resolve_target_for_source() {
  TARGET_COMMIT=""
  if [ -n "$SOURCE" ] && [ -d "$SOURCE/.git" ]; then
    TARGET_COMMIT="$(git -C "$SOURCE" rev-parse HEAD 2>/dev/null || true)"
  elif [ -n "$SOURCE_URL" ]; then
    TARGET_COMMIT="$(resolve_target_commit "${REF:-$CHANNEL}" "$DSH_GITHUB_URL")"
  fi
  case "$TARGET_COMMIT" in *[!0-9a-fA-F]*|'') TARGET_COMMIT="";; esac
  return 0
}

resolve_build_commit() {
  # The client build embeds a commit hash; tarball installs carry no .git, so
  # the engine accepts DSH_CLIENT_COMMIT_HASH (scripts/client-build-environment.ts).
  # Prefer real metadata (in-tree .git, the --source clone, GitHub API), then a
  # version digest so the build never fails on missing git.
  BUILD_COMMIT=""; BUILD_DIRTY=""
  if [ -d "$HARNESS/.git" ]; then return 0; fi
  if [ -n "${DSH_CLIENT_COMMIT_HASH:-}" ]; then BUILD_COMMIT="$DSH_CLIENT_COMMIT_HASH"; return 0; fi
  if command -v git >/dev/null 2>&1 && [ -n "$SOURCE" ] && [ -d "$SOURCE/.git" ]; then
    BUILD_COMMIT="$(git -C "$SOURCE" rev-parse HEAD 2>/dev/null || true)"
    if [ -n "$BUILD_COMMIT" ] && [ -n "$(git -C "$SOURCE" status --porcelain=v1 2>/dev/null)" ]; then BUILD_DIRTY=true; fi
  fi
  case "$BUILD_COMMIT" in *[!0-9a-fA-F]*|'') BUILD_COMMIT="";; esac
  if [ -z "$BUILD_COMMIT" ] && [ -n "${SOURCE_URL:-}" ]; then
    local raw=""
    case "$DSH_GITHUB_URL" in
      https://github.com/*)
        raw="$(curl -fsSL --connect-timeout 10 --max-time 20 "https://api.github.com/repos/$DSH_GITHUB_REPO/commits/${REF:-$CHANNEL}" 2>/dev/null || true)"
        BUILD_COMMIT="$(awk -F'"' '/"sha":/ {print $4; exit}' <<<"$raw")"
        ;;
    esac
    case "$BUILD_COMMIT" in *[!0-9a-fA-F]*|'') BUILD_COMMIT="";; esac
  fi
  if [ -z "$BUILD_COMMIT" ]; then
    BUILD_COMMIT="$(digest_hex "$VERSION")"
    warn "no git metadata available; recording DSH_CLIENT_COMMIT_HASH=$BUILD_COMMIT (digest of $VERSION)"
  fi
  return 0
}

# The identity stamped on a source-built tree: `<version>+g<short commit>`
# (git-describe style, e.g. 0.1.7-enpoi.2+gbb12abc). A bare base cannot
# distinguish a rolling channel build from its release — the update check then
# offers the same release forever and the client shows the wrong version — so
# the tree directory, the install marker, install-state, `dsh --version`, the
# health proof, and the client build environment all carry this one string.
# Resolves the build commit first (with HARNESS unset so it inspects the
# SOURCE, not an existing tree) and leaves BUILD_COMMIT/BUILD_DIRTY set for
# every later consumer. A prebuilt target keeps its release version.
source_identity_tree_name() { # version -> `<version>+g<short commit>`
  local saved_harness="${HARNESS:-}"
  if [ -z "${BUILD_COMMIT:-}" ]; then
    HARNESS=""
    resolve_build_commit
    HARNESS="$saved_harness"
  fi
  printf '%s+g%s' "$1" "$(printf '%s' "${BUILD_COMMIT:-}" | cut -c1-7)"
}

flatten_stage() { # move a single top-level directory's contents up
  local stage="$1" entries count
  count=0
  for entries in "$stage"/* "$stage"/.[!.]*; do
    [ -e "$entries" ] || continue
    count=$((count + 1))
  done
  if [ "$count" = 1 ] && [ ! -f "$stage/package.json" ]; then
    for entries in "$stage"/* "$stage"/.[!.]*; do
      [ -d "$entries" ] || continue
      if [ ! -f "$entries/package.json" ]; then continue; fi
      # Fast path: hoist the single top-level directory's contents with
      # same-directory renames — instant even for 100K-file trees (the tar
      # pipe below rewrote the whole tree: the Mac's silent post-unpack gap).
      if ( cd "$entries" && shopt -s dotglob nullglob && mv -- * "$stage"/ ) 2>/dev/null; then
        rmdir "$entries" 2>/dev/null || rm -rf "$entries"
        return 0
      fi
      local started
      started="$(date +%s)"
      substep_info "flattening the staged tree (fallback copy)…"
      ( cd "$entries" && tar -cf - . ) | tar -C "$stage" -xf -
      local top="$entries"
      if [ "$top" != "$stage" ]; then rm -rf "$top"; fi
      substep_ok "staged tree flattened ($(( $(date +%s) - started ))s)"
      return 0
    done
  fi
  return 0
}

stage_tarball() { # local tarball
  STAGED="$PREFIX/harness/.staging-$$"
  mkdir -p "$STAGED" || return 1
  log "staging source tarball $SOURCE"
  tar -xzf "$SOURCE" -C "$STAGED" --strip-components=1 2>/dev/null \
    || tar -xf "$SOURCE" -C "$STAGED" --strip-components=1 2>/dev/null \
    || tar -xzf "$SOURCE" -C "$STAGED" 2>/dev/null \
    || tar -xf "$SOURCE" -C "$STAGED" \
    || { warn "could not extract $SOURCE"; return 1; }
  flatten_stage "$STAGED"
  return 0
}

clone_repo_at_ref() { # ref git_url dest -> 0 when dest holds a checkout of ref
  local r="$1" u="$2" d="$3"
  rm -rf "$d"
  if run_logged "Cloning release repository ($r)" 300 "$PREFIX" git clone --depth 1 --branch "$r" "$u" "$d"; then
    return 0
  fi
  # --branch accepts only a branch or tag name; a pinned commit SHA (or a
  # branch the depth-1 clone did not fetch) needs a shallow fetch plus detach.
  rm -rf "$d"
  run_logged "Cloning release repository" 300 "$PREFIX" git clone --depth 1 "$u" "$d" || return 1
  if ( cd "$d" && run_limited 120 git fetch --depth 1 origin "$r" >/dev/null 2>&1 ); then
    ( cd "$d" && run_limited 60 git checkout --detach FETCH_HEAD >/dev/null 2>&1 ) || return 1
  else
    ( cd "$d" && run_limited 60 git checkout --detach "$r" >/dev/null 2>&1 ) || return 1
  fi
  return 0
}

stage_remote() { # url
  local url="$1" archive cache_dir cache_file ref_slug
  cache_dir="$PREFIX/harness/.cache"
  mkdir -p "$cache_dir" || return 1
  local ref="${REF:-$CHANNEL}"
  # A ref may contain `/` (feature branches); the cache file name must not
  # grow a directory component.
  ref_slug="$(printf '%s' "$ref" | tr '/ ' '__')"
  # Key the cache by the resolved commit: a channel that moved must never reuse
  # the previous commit's archive (a stale cache once staged the old version
  # under the new commit's name). Without a resolved commit the ref key keeps
  # the offline path working.
  if [ -n "${TARGET_COMMIT:-}" ]; then
    cache_file="$cache_dir/archive-${ref_slug}-${TARGET_COMMIT}.tar.gz"
    local stale
    for stale in "$cache_dir"/archive-"${ref_slug}"*.tar.gz; do
      [ -e "$stale" ] || continue
      [ "$stale" = "$cache_file" ] && continue
      rm -f "$stale"
    done
  else
    cache_file="$cache_dir/archive-${ref_slug}.tar.gz"
  fi
  STAGED="$PREFIX/harness/.staging-$$"
  mkdir -p "$STAGED" || return 1

  local use_cache=0
  if [ "${FORCE:-0}" != 1 ] && [ -s "$cache_file" ]; then
    if tar -tzf "$cache_file" >/dev/null 2>&1; then
      use_cache=1
      log "using cached release archive: $cache_file"
      substep_ok "Using cached release archive (${ref})"
    else
      rm -f "$cache_file"
    fi
  fi

  if [ "$use_cache" = 0 ]; then
    archive="$PREFIX/harness/.download-$$.tar.gz"
    log "fetching $url"
    local dl_timeout="${DSH_DOWNLOAD_TIMEOUT:-600}"
    if ! DSH_RUN_LOG_PROGRESS_FILE="$archive" run_logged "Downloading release archive" "$dl_timeout" "$PREFIX" curl -fsSL --retry 5 --retry-delay 2 --retry-all-errors --connect-timeout 30 --speed-limit 10240 --speed-time 60 "$url" -o "$archive"; then
      rm -f "$archive"
      # Fallback to git clone if curl download fails or times out
      if command -v git >/dev/null 2>&1; then
        log "direct archive download failed; falling back to shallow git clone ($ref)"
        substep_ok "Direct download timed out; falling back to git clone (${ref})"
        local git_url="${DSH_GITHUB_URL:-https://github.com/Darthph0enix7/enpoi-harness}"
        case "$git_url" in *.git) :;; *) git_url="$git_url.git";; esac
        if clone_repo_at_ref "$ref" "$git_url" "$STAGED"; then
          rm -rf "$STAGED/.git"
          flatten_stage "$STAGED"
          return 0
        fi
      fi
      warn "download failed: $url"
      return 1
    fi
    cp "$archive" "$cache_file" 2>/dev/null || true
  else
    archive="$cache_file"
  fi

  DSH_RUN_LOG_TICK_DIR="$STAGED" DSH_HEARTBEAT_INTERVAL=5 \
    run_logged "Extracting release archive ($(human_bytes "$(file_size "$archive" 2>/dev/null || printf 0)"))" 600 "$PREFIX" tar -xzf "$archive" -C "$STAGED" --strip-components=1 || { warn "could not extract release archive"; [ "$archive" != "$cache_file" ] && rm -f "$archive"; return 1; }
  [ "$archive" != "$cache_file" ] && rm -f "$archive"
  flatten_stage "$STAGED"
  return 0
}

# ── Prebuilt release fast path ──────────────────────────────────────────────
# The release workflow publishes one GitHub Release per build, tagged
# `v<tree version>.<run number>` (e.g. `v0.1.7-enpoi.2.42`), holding exactly
# the per-platform, fully built harness tarballs and their SHA-256 sidecars:
#   dsh-harness-<release version>-<os>-<arch>.tar.gz (+ .sha256)
# The release tag names the build — no commit SHA appears anywhere in the asset
# name — and installing it removes the pnpm install + full build (~5 minutes)
# and needs no build toolchain. The checksum is mandatory; a failed download,
# checksum, extraction, or payload check never installs unverified bytes and
# never triggers an automatic source build — the run stops with an error (or
# takes the operator's explicit --source/--no-prebuilt path).
sha256_of() { # file
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}'
  elif [ -n "${NODE:-}" ] && [ -x "$NODE" ]; then "$NODE" -e 'const c=require("node:crypto"),f=require("node:fs");process.stdout.write(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex"))' "$1" 2>/dev/null || printf ''
  else printf ''; fi
}

# Verify a large artifact's checksum with a start line and a timed completion:
# hashing 300 MB is seconds of silence the operator should not have to guess at.
verify_checksum_ticked() { # file label
  local file="$1" label="$2" started actual
  started="$(date +%s)"
  substep_info "$label: verifying checksum ($(human_bytes "$(file_size "$file" 2>/dev/null || printf 0)"))…"
  actual="$(sha256_of "$file" 2>/dev/null || true)"
  log "$label: checksum computed in $(( $(date +%s) - started ))s"
  [ -n "$actual" ] && substep_ok "$label: checksum verified ($(( $(date +%s) - started ))s)"
  printf '%s' "$actual"
}

# Newest published release tag, from the `/releases/latest` redirect: anonymous,
# outside the API rate limit, and GitHub excludes draft releases (a build still
# in progress) and prereleases. Both channels resolve this same stream because
# the two channel branches are pushed with the same commit. This is the only
# automatic update target; the channel ref is used solely by an explicit
# --source/--no-prebuilt build. Empty when no release exists yet.
latest_release_tag() { # -> `v<version>` or empty
  local target=""
  # Explicit pin (fixtures, bisecting): the updater targets exactly this tag.
  if [ -n "${DSH_RELEASE_TAG:-}" ]; then printf '%s' "$DSH_RELEASE_TAG"; return 0; fi
  target="$(run_limited 30 curl -fsS -o /dev/null -w '%{redirect_url}' --connect-timeout 10 "$DSH_GITHUB_URL/releases/latest" 2>/dev/null || true)"
  case "$target" in
    */releases/tag/*) printf '%s' "${target##*/}";;
    *) printf '';;
  esac
}

# The newest PUBLISHED release tag when it is exactly the installed version.
# This is the update no-op comparison: the channel head is deliberately not
# consulted, so a release that was newer than the installed tree yesterday and
# whose branch has since moved still reads as "up to date" today.
latest_release_is_installed() { # installed_version -> `v<version>` or empty
  local tag=""
  tag="$(latest_release_tag 2>/dev/null || true)"
  [ -n "$tag" ] || return 0
  [ "${tag#v}" = "$1" ] && printf '%s' "$tag"
  return 0
}

# How far the channel head is ahead of a release's tag commit, for the one
# informational line an update prints. Best-effort: an unavailable answer is
# an empty string and the caller omits the count; it never changes the plan.
channel_head_ahead_count() { # release_commit head_commit -> count or empty
  local release="$1" head="$2" raw="" count=""
  [ -n "$release" ] && [ -n "$head" ] || { printf ''; return 0; }
  case "$DSH_GITHUB_URL" in
    https://github.com/*)
      raw="$(run_limited 20 curl -fsSL --connect-timeout 10 --max-time 20 \
        "https://api.github.com/repos/$DSH_GITHUB_REPO/compare/$release...$head" 2>/dev/null || true)"
      count="$(awk -F'[:,]' '/"ahead_by"/ { gsub(/[^0-9]/, "", $2); print $2; exit }' <<<"$raw")"
      ;;
  esac
  case "$count" in ''|*[!0-9]*) count="";; esac
  printf '%s' "$count"
}

# A release tag appends one numeric build suffix to the tree's own version:
# 0.1.7-enpoi.2 -> 0.1.7-enpoi.2.42. The packaged tree keeps the base version,
# so the staged-version check accepts it; a version without a prerelease marker
# or with a non-numeric tail is its own base.
release_base_version() { # release-version -> tree base version
  # The release version is the tree's package version plus the workflow run
  # number (`<base>.<run>`). The run number is the trailing numeric segment
  # whenever it exists — no hyphen (prerelease) requirement: a plain versioning
  # scheme like `0.2.0.42` must strip to `0.2.0` too. A version whose last
  # segment is not numeric, or that has no dot at all, is returned as-is.
  local v="$1" tail
  case "$v" in *.*) : ;; *) printf '%s' "$v"; return 0;; esac
  tail="${v##*.}"
  case "$tail" in ''|*[!0-9]*) printf '%s' "$v"; return 0;; esac
  printf '%s' "${v%.*}"
}

write_fast_downloader() { # target_path
  local target="$1" tmp
  mkdir -p "$(dirname "$target")" || return 1
  tmp="$target.tmp.$$"
  cat <<'FAST_DL_EOF' > "$tmp" || return 1
#!/usr/bin/env node
/**
 * High-performance, resumable, parallel chunk downloader for DSH releases.
 * Zero external dependencies — runs on Node.js >= 22 built-ins.
 *
 * Exit codes:
 *   0: success (downloaded and verified)
 *   1: general failure (network errors after retries)
 *   2: server does not support byte ranges (signal to fall back to single-stream curl)
 *   3: checksum verification mismatch
 * 130: interrupted (SIGINT/SIGTERM, partial chunks preserved for resume)
 */

import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'

// Windows: replacing an existing destination while another process briefly
// holds it can throw EPERM/EACCES/EBUSY. Retry briefly instead of failing the
// verified download (atomic rename semantics are unchanged on POSIX).
function renameReplaceSync(from, to, attempts = 6) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      renameSync(from, to)
      return
    } catch (error) {
      const code = error && error.code
      if (attempt >= attempts || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error
      try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * attempt)
      } catch {}
    }
  }
}

const url = process.argv[2]
const outputFile = process.argv[3]
const rawConcurrency = process.argv[4] ? parseInt(process.argv[4], 10) : parseInt(process.env.DSH_DOWNLOAD_CONCURRENCY || '6', 10)
const expectedSha256 = (process.argv[5] || process.env.DSH_DOWNLOAD_EXPECTED_SHA256 || '').trim()

if (!url || !outputFile) {
  console.error('usage: download-fast.mjs <url> <output-file> [concurrency] [expected-sha256]')
  process.exit(1)
}

const concurrency = Math.max(1, Math.min(16, isNaN(rawConcurrency) ? 6 : rawConcurrency))
const stallTimeoutMs = parseInt(process.env.DSH_DOWNLOAD_STALL_MS || '30000', 10)
const maxRetries = 5

let isAborting = false
const activeControllers = new Set()

function handleAbort(sig) {
  if (isAborting) return
  isAborting = true
  process.stderr.write(`\n[download] ${sig} received; pausing transfer and preserving completed chunks...\n`)
  for (const ac of activeControllers) {
    try { ac.abort() } catch {}
  }
  setTimeout(() => process.exit(130), 100).unref()
}

process.on('SIGINT', () => handleAbort('SIGINT'))
process.on('SIGTERM', () => handleAbort('SIGTERM'))

async function fetchHead(targetUrl) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 20000)
  try {
    const resp = await fetch(targetUrl, {
      method: 'HEAD',
      redirect: 'follow',
      signal: ac.signal,
    })
    clearTimeout(timer)
    if (!resp.ok && resp.status !== 206) return null
    const lenHeader = resp.headers.get('content-length')
    const rangeHeader = resp.headers.get('accept-ranges')
    const totalBytes = lenHeader ? parseInt(lenHeader, 10) : NaN
    const finalUrl = resp.url || targetUrl
    return {
      status: resp.status,
      totalBytes: isNaN(totalBytes) || totalBytes <= 0 ? null : totalBytes,
      supportsRanges: rangeHeader === 'bytes' || Boolean(resp.headers.get('content-range')),
      finalUrl,
    }
  } catch {
    clearTimeout(timer)
    return null
  }
}

async function verifyExistingTarget(targetPath, expectedHash) {
  if (!existsSync(targetPath)) return false
  if (!expectedHash) return statSync(targetPath).size > 0
  try {
    const hash = createHash('sha256')
    const stream = createReadStream(targetPath)
    await pipeline(stream, hash)
    return hash.digest('hex').toLowerCase() === expectedHash.toLowerCase()
  } catch {
    return false
  }
}

async function main() {
  if (expectedSha256 && await verifyExistingTarget(outputFile, expectedSha256)) {
    console.log(`[download] cached file verified matching sha256: ${outputFile}`)
    process.exit(0)
  }

  const head = await fetchHead(url)
  if (!head || !head.totalBytes) {
    console.warn('[download] server did not return content length; falling back to single-stream')
    process.exit(2)
  }

  if (!head.supportsRanges && concurrency > 1) {
    console.warn('[download] server does not advertise accept-ranges: bytes; falling back to single-stream')
    process.exit(2)
  }

  const totalBytes = head.totalBytes
  const totalMB = (totalBytes / (1024 * 1024)).toFixed(1)
  const chunkDir = `${outputFile}.chunks`
  const manifestPath = `${chunkDir}/manifest.json`

  mkdirSync(chunkDir, { recursive: true })

  let validManifest = false
  if (existsSync(manifestPath)) {
    try {
      const saved = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (saved.url === url && saved.totalBytes === totalBytes && saved.concurrency === concurrency) {
        validManifest = true
      }
    } catch {}
  }

  if (!validManifest) {
    rmSync(chunkDir, { recursive: true, force: true })
    mkdirSync(chunkDir, { recursive: true })
    const manifestData = { url, totalBytes, concurrency, createdAt: Date.now() }
    writeFileSync(manifestPath, JSON.stringify(manifestData, null, 2))
  }

  const chunkSize = Math.ceil(totalBytes / concurrency)
  const chunks = []
  for (let i = 0; i < concurrency; i++) {
    const start = i * chunkSize
    const end = (i === concurrency - 1) ? (totalBytes - 1) : Math.min(start + chunkSize - 1, totalBytes - 1)
    chunks.push({
      index: i,
      start,
      end,
      expectedSize: (end - start + 1),
      partPath: `${chunkDir}/part-${i}`,
    })
  }

  let totalDownloadedBytes = 0
  for (const c of chunks) {
    if (existsSync(c.partPath)) {
      const sz = statSync(c.partPath).size
      if (sz === c.expectedSize) {
        totalDownloadedBytes += sz
      } else if (sz < c.expectedSize) {
        totalDownloadedBytes += sz
      } else {
        rmSync(c.partPath, { force: true })
      }
    }
  }

  const startTime = Date.now()
  let lastLogTime = 0
  let lastProgressWriteTime = 0
  const isTTY = Boolean(process.stdout.isTTY)

  const progressFile = `${chunkDir}/.progress`
  const topProgressFile = `${outputFile}.progress`

  // A terminal exit owns the engine's scratch state: the parts dir (its
  // .progress, manifest.json, part-*) and the top-level .progress. The two
  // exits that resume instead of finishing — an interrupt (exit 130) and a
  // retryable network failure (exit 1) — keep theirs deliberately, and the
  // caller removes an assembled `.download` with its own semantics.
  function cleanupChunkState() {
    try { rmSync(chunkDir, { recursive: true, force: true }) } catch {}
    try { rmSync(topProgressFile, { force: true }) } catch {}
  }

  function formatProgressBar(pct, currentMB, totalMB, speedMBs) {
    const width = 12
    const filled = Math.min(width, Math.max(0, Math.round((pct / 100) * width)))
    const empty = width - filled
    const bar = '█'.repeat(filled) + '░'.repeat(empty)
    return `[${bar}] ${pct}% · ${currentMB}/${totalMB} MB · ${speedMBs.toFixed(1)} MB/s`
  }

  // \r + \x1b[K repaints a frame only while it fits the terminal: a wrapped
  // frame leaves the rows above it behind, so every frame is clamped to the
  // current width minus one column. Array.from counts code points, so a
  // multi-byte glyph is never cut in half.
  function terminalLimit() {
    const cols = typeof process.stdout.columns === 'number' && process.stdout.columns > 0 ? process.stdout.columns : 80
    return Math.max(20, Math.min(500, cols)) - 1
  }

  function clampLine(text, max) {
    const chars = Array.from(text)
    if (chars.length <= max) return text
    if (max <= 1) return '…'
    return `${chars.slice(0, max - 1).join('')}…`
  }

  function writeProgress(text) {
    try {
      const pTmp = `${progressFile}.tmp.${process.pid}`
      writeFileSync(pTmp, text)
      renameReplaceSync(pTmp, progressFile)
      const topTmp = `${topProgressFile}.tmp.${process.pid}`
      writeFileSync(topTmp, text)
      renameReplaceSync(topTmp, topProgressFile)
    } catch {}
  }

  function reportProgress(force = false) {
    const now = Date.now()
    if (force || now - lastProgressWriteTime >= 200) {
      lastProgressWriteTime = now
      const elapsedSec = Math.max(0.1, (now - startTime) / 1000)
      const currentMB = (totalDownloadedBytes / (1024 * 1024)).toFixed(1)
      const pct = Math.min(100, Math.floor((totalDownloadedBytes / totalBytes) * 100))
      const speedMBs = (totalDownloadedBytes / (1024 * 1024)) / elapsedSec
      writeProgress(formatProgressBar(pct, currentMB, totalMB, speedMBs))
    }

    if (!force && now - lastLogTime < (isTTY ? 200 : 4000)) return
    lastLogTime = now
    const elapsedSec = Math.max(0.1, (now - startTime) / 1000)
    const currentMB = (totalDownloadedBytes / (1024 * 1024)).toFixed(1)
    const pct = Math.min(100, Math.floor((totalDownloadedBytes / totalBytes) * 100))
    const speedMBs = (totalDownloadedBytes / (1024 * 1024)) / elapsedSec
    const remainingBytes = Math.max(0, totalBytes - totalDownloadedBytes)
    const remainingSec = speedMBs > 0 ? Math.ceil((remainingBytes / (1024 * 1024)) / speedMBs) : 0

    const msg = `[download] ${pct}% (${currentMB}/${totalMB} MB, ${speedMBs.toFixed(1)} MB/s, ~${remainingSec}s remaining)`
    if (isTTY) {
      process.stdout.write(`\r\x1b[K${clampLine(msg, terminalLimit())}`)
    } else {
      console.log(msg)
    }
  }

  reportProgress(true)

  async function downloadChunk(chunk) {
    let partSize = existsSync(chunk.partPath) ? statSync(chunk.partPath).size : 0
    if (partSize >= chunk.expectedSize) {
      return
    }

    let attempt = 0
    while (attempt < maxRetries && !isAborting) {
      attempt++
      partSize = existsSync(chunk.partPath) ? statSync(chunk.partPath).size : 0
      if (partSize >= chunk.expectedSize) return

      const rangeStart = chunk.start + partSize
      const rangeEnd = chunk.end

      const controller = new AbortController()
      activeControllers.add(controller)

      let stallTimer = null
      const resetStallTimer = () => {
        if (stallTimer) clearTimeout(stallTimer)
        stallTimer = setTimeout(() => {
          controller.abort(new Error('chunk transfer stalled'))
        }, stallTimeoutMs)
      }

      try {
        resetStallTimer()
        const resp = await fetch(url, {
          headers: { Range: `bytes=${rangeStart}-${rangeEnd}` },
          redirect: 'follow',
          signal: controller.signal,
        })

        if (resp.status !== 206 && !(concurrency === 1 && resp.status === 200 && rangeStart === 0)) {
          throw new Error(`server returned HTTP ${resp.status} instead of HTTP 206 Partial Content for chunk ${chunk.index}`)
        }

        const outStream = createWriteStream(chunk.partPath, { flags: 'a' })
        const nodeStream = Readable.fromWeb(resp.body)

        nodeStream.on('data', (buf) => {
          resetStallTimer()
          totalDownloadedBytes += buf.length
          reportProgress()
        })

        await pipeline(nodeStream, outStream)
        clearTimeout(stallTimer)
        activeControllers.delete(controller)
        return
      } catch (err) {
        clearTimeout(stallTimer)
        activeControllers.delete(controller)
        if (isAborting) return

        if (attempt >= maxRetries) {
          throw new Error(`chunk ${chunk.index} failed after ${maxRetries} attempts: ${err.message}`)
        }
        await new Promise(r => setTimeout(r, Math.min(1000 * Math.pow(2, attempt - 1), 10000)))
      }
    }
  }

  const queue = [...chunks]
  const workers = Array.from({ length: concurrency }, async () => {
    while (queue.length > 0 && !isAborting) {
      const c = queue.shift()
      if (c) await downloadChunk(c)
    }
  })

  await Promise.all(workers)

  if (isAborting) {
    process.exit(130)
  }

  reportProgress(true)
  if (isTTY) process.stdout.write('\n')

  try {
    for (const c of chunks) {
      if (!existsSync(c.partPath)) throw new Error(`missing chunk ${c.index}`)
      const sz = statSync(c.partPath).size
      if (sz !== c.expectedSize) throw new Error(`incomplete chunk ${c.index} (got ${sz}, expected ${c.expectedSize})`)
    }
  } catch (err) {
    // A part set that fails its own size check cannot be resumed: drop it so
    // the next attempt starts clean instead of trusting a poisoned manifest.
    cleanupChunkState()
    throw err
  }

  console.log(`[download] assembling ${concurrency} parts into ${outputFile}...`)
  writeProgress('[assembling] verifying SHA-256...')
  const downloadFile = `${outputFile}.download`
  const outStream = createWriteStream(downloadFile)
  const hash = createHash('sha256')

  for (const c of chunks) {
    const partStream = createReadStream(c.partPath)
    await pipeline(
      partStream,
      async function* (source) {
        for await (const buf of source) {
          hash.update(buf)
          yield buf
        }
      },
      outStream,
      { end: false }
    )
  }

  await new Promise((resolve, reject) => {
    outStream.end(() => resolve())
    outStream.on('error', reject)
  })

  const actualSha256 = hash.digest('hex').toLowerCase()
  if (expectedSha256) {
    if (actualSha256 !== expectedSha256.toLowerCase()) {
      rmSync(downloadFile, { force: true })
      cleanupChunkState()
      console.error(`[download] SHA-256 verification failed! Expected: ${expectedSha256}, actual: ${actualSha256}`)
      process.exit(3)
    }
    console.log(`[download] SHA-256 verified (${actualSha256.slice(0, 16)}...)`)
  }

  renameReplaceSync(downloadFile, outputFile)
  cleanupChunkState()
  console.log(`[download] successfully finished: ${outputFile} (${totalMB} MB)`)
  process.exit(0)
}

main().catch((err) => {
  if (!isAborting) {
    console.error(`[download] error: ${err.message}`)
    process.exit(1)
  }
})
FAST_DL_EOF
  chmod 755 "$tmp" 2>/dev/null || true
  mv -f "$tmp" "$target" || return 1
}

resolve_fast_downloader() { # cache_dir -> prints ABSOLUTE path to the downloader
  # Every candidate is absolutized: run_logged cd's into the workdir before
  # exec, so a relative script path (the drill's silent exit-1: `bash
  # scripts/install.sh` made script_dir='scripts') can never resolve there.
  local cdir="$1" script_dir=""
  script_dir="$(cd "$(dirname "$0")" 2>/dev/null && pwd -P)" || script_dir=""
  if [ -n "${REPO_ROOT:-}" ] && [ -f "$REPO_ROOT/scripts/download-fast.mjs" ]; then
    printf '%s\n' "$(cd "$REPO_ROOT/scripts" && pwd -P)/download-fast.mjs"
    return 0
  fi
  if [ -n "$script_dir" ] && [ -f "$script_dir/download-fast.mjs" ]; then
    printf '%s\n' "$script_dir/download-fast.mjs"
    return 0
  fi
  if [ -n "$script_dir" ] && [ -f "$script_dir/scripts/download-fast.mjs" ]; then
    printf '%s\n' "$script_dir/scripts/download-fast.mjs"
    return 0
  fi
  local target="$cdir/.download-fast.mjs"
  if [ ! -s "$target" ]; then
    write_fast_downloader "$target" || return 1
  fi
  printf '%s\n' "$target"
}

# A killed run leaves its unpacked tree (about 1.5 GB) in `.staging-<pid>`. Only
# plain pid names whose owner is gone are removed: `.staging-<version>` belongs
# to a resumable update.
sweep_dead_pid_staging() {
  local p suffix pids try
  for p in "$PREFIX/harness"/.staging-*; do
    [ -d "$p" ] || continue
    suffix="${p##*/.staging-}"
    case "$suffix" in ''|*[!0-9]*) continue;; esac
    [ "$p" = "${STAGED:-}" ] && continue
    kill -0 "$suffix" 2>/dev/null && continue
    # `timeout` gives tar its own process group, so tar can outlive a killed
    # installer and refill the folder during removal. Stop exactly that tar.
    pids="$(ps -axww -o pid= -o args= 2>/dev/null | DSH_SWEEP_DIR="$p" awk 'index($0, "tar -C " ENVIRON["DSH_SWEEP_DIR"] " ") {print $1}')"
    # shellcheck disable=SC2086 # a list of numeric pids
    [ -z "$pids" ] || kill -KILL $pids 2>/dev/null || true
    for try in 1 2 3 4 5; do
      rm -rf -- "$p" 2>/dev/null && break
      sleep 0.5
    done
    if [ -e "$p" ]; then warn "could not remove the unfinished unpack $p"
    else log "removed the unfinished unpack of an interrupted run ($(basename "$p"))"; fi
  done
  return 0
}

# Stop with a clear message when the install disk cannot hold the release.
# Unknown sizes never block: a df that answers nothing usable is ignored.
require_free_space() { # bytes-needed
  local need="$1" free_kb
  free_kb="$(df -Pk "$PREFIX" 2>/dev/null | awk 'NR==2 {print $4}')"
  case "$free_kb" in ''|*[!0-9]*) return 0;; esac
  if [ "$free_kb" -lt "$((need / 1024))" ]; then
    die "not enough disk space at $PREFIX: about $((need / 1048576)) MB is needed, $((free_kb / 1024)) MB is free. Nothing was changed; free some space and run this again."
  fi
}

stage_prebuilt() { # stages the verified prebuilt tree into $STAGED; 1 = no usable prebuilt
  [ "${NO_PREBUILT:-0}" = 1 ] && return 1
  [ "${DSH_NO_PREBUILT:-0}" = 1 ] && return 1
  [ -n "$SOURCE" ] && return 1
  local tag version base asset url sha_url cache_dir asset_file expected actual staged_version probe_headers asset_bytes
  tag="$(latest_release_tag)"
  if [ -z "$tag" ]; then
    log "prebuilt: no published release is available yet (release CI may still be building it)"
    return 1
  fi
  case "$tag" in v?*) : ;; *) return 1;; esac
  PREBUILT_TAG="$tag"
  version="${tag#v}"
  base="$(release_base_version "$version")"
  asset="dsh-harness-$version-$OS-$ARCH.tar.gz"
  url="$DSH_GITHUB_URL/releases/download/$tag/$asset"
  sha_url="$url.sha256"
  cache_dir="$PREFIX/harness/.cache"
  asset_file="$cache_dir/$asset"
  # The release's build commit is resolved BEFORE any bytes are fetched. It is
  # recorded as the staged tree's identity and printed once when the channel
  # head has moved past the release: that is informational only. A published
  # release IS the channel's artifact; a moved head never causes a source build.
  substep_info "resolving the release commit…"
  local commit_started
  commit_started="$(date +%s)"
  RELEASE_COMMIT="$(resolve_target_commit "$tag" "$DSH_GITHUB_URL")"
  substep_ok "release commit resolved ($(( $(date +%s) - commit_started ))s)"
  if [ -n "${RELEASE_COMMIT:-}" ] && [ -n "${TARGET_COMMIT:-}" ] && ! commit_same "$TARGET_COMMIT" "$RELEASE_COMMIT"; then
    local ahead
    ahead="$(channel_head_ahead_count "$RELEASE_COMMIT" "$TARGET_COMMIT")"
    log "$CHANNEL head is ahead of $tag${ahead:+ by $ahead commits}; installing the newest published release $tag"
  fi
  mkdir -p "$cache_dir" || return 1
  sweep_dead_pid_staging

  # Fetch checksum first so download verification can validate hash streamingly on assembly
  if [ ! -s "$asset_file.sha256" ]; then
    curl -fsSL --retry 2 --connect-timeout 20 "$sha_url" -o "$asset_file.sha256" 2>/dev/null || true
  fi
  expected="$(awk 'NR==1 {print $1}' "$asset_file.sha256" 2>/dev/null || true)"

  # Verify existing cached archive if present
  if [ -s "$asset_file" ] && [ -n "$expected" ]; then
    actual="$(verify_checksum_ticked "$asset_file" "prebuilt")"
    if [ "$actual" = "$expected" ]; then
      log "prebuilt: reusing verified cached archive ($asset)"
    else
      log "prebuilt: cached archive corrupt or mismatched; re-fetching"
      rm -f "$asset_file"
    fi
  fi

  if [ ! -s "$asset_file" ]; then
    # Probe before the logged download: a release whose build is still running
    # publishes no asset yet, and that must read as a normal fallback, not as a
    # failed download. `--range 0-0` keeps the probe tiny; the trailing status
    # code (`-w`) is the last line because the header block ends with a
    # newline, and a non-2xx answer is the absence signal — GitHub still writes
    # 404 headers, so header presence alone would misread as an asset.
    probe_headers="$(curl -sSL --range 0-0 --connect-timeout 15 --max-time 30 -D - -o /dev/null -w '%{http_code}' "$url" 2>/dev/null || true)"
    probe_status="$(printf '%s\n' "$probe_headers" | tail -n 1 | tr -d '\r')"
    case "$probe_status" in
      200|206) : ;;
      *)
        log "prebuilt: release $tag carries no ${OS}-${ARCH} asset yet (release CI may still be building it)"
        return 1;;
    esac
    asset_bytes="$(printf '%s\n' "$probe_headers" | tr -d '\r' | sed -n 's/^content-range: *bytes [0-9]*-[0-9]*\/\([0-9]*\).*/\1/ip' | head -n 1)"
    # The archive plus its unpacked tree, which is just under four times larger.
    if [ -n "$asset_bytes" ]; then require_free_space "$((asset_bytes * 5))"; fi
    log "prebuilt: fetching $asset${asset_bytes:+ ($((asset_bytes / 1048576)) MB)}"

    local dl_ok=0
    # Fast parallel chunk engine if Node.js is available
    if [ -n "$NODE" ] && [ -x "$NODE" ]; then
      local fast_dl dl_rc=0
      fast_dl="$(resolve_fast_downloader "$cache_dir")"
      case "$fast_dl" in
        /*) : ;;
        ?*) fast_dl="$(cd "$(dirname "$fast_dl")" 2>/dev/null && pwd -P)/$(basename "$fast_dl")" ;;
      esac
      if [ -n "$fast_dl" ] && [ -f "$fast_dl" ]; then
        log "prebuilt: downloading with parallel chunk engine (Node.js)"
        local dl_log_start=""
        [ -f "$LOG_FILE" ] && dl_log_start="$(wc -l < "$LOG_FILE" 2>/dev/null | tr -d '[:space:]')"
        if run_logged "Fetching prebuilt release ($OS-$ARCH, parallel)" "${DSH_PREBUILT_TIMEOUT:-1800}" "$PREFIX" "$NODE" "$fast_dl" "$url" "$asset_file" "${DSH_DOWNLOAD_CONCURRENCY:-6}" "$expected"; then
          dl_ok=1
        else
          dl_rc=$?
          # Surface the engine's own last lines: a silent exit-1 (e.g. node
          # failing before its first output) must not look like a mystery.
          local dl_tail=""
          if [ -n "$dl_log_start" ] && [ -f "$LOG_FILE" ]; then
            dl_tail="$(tail -n +"$((dl_log_start + 1))" "$LOG_FILE" 2>/dev/null | grep -v '^[[:space:]]*$' | grep -v '^---' | tail -n 2 | tr '\n' '; ')"
          fi
          if [ "$dl_rc" -eq 130 ]; then
            warn "prebuilt: download interrupted by user; completed chunks preserved for resume"
            exit 130
          elif [ "$dl_rc" -eq 2 ]; then
            log "prebuilt: server does not support parallel range chunks; falling back to single-stream curl"
          elif [ "$dl_rc" -eq 3 ]; then
            warn "prebuilt: checksum verification failed; falling back to single-stream curl"
            rm -f "$asset_file" "$asset_file.download"
          else
            log "prebuilt: parallel chunk download failed (exit $dl_rc)${dl_tail:+: $dl_tail}; falling back to single-stream curl"
          fi
        fi
      fi
    fi

    # Fallback: single-stream curl if fast downloader was skipped or fell back
    if [ "$dl_ok" = 0 ]; then
      # Drop the failed parallel attempt's side channels — both the top
      # .progress and the .chunks/ dir (its .progress, manifest.json, part-*)
      # that nothing else sweeps; the size of the .download file below is the
      # live progress source.
      rm -f "$asset_file.progress"
      rm -rf "$asset_file.chunks"
      if ! DSH_RUN_LOG_PROGRESS_FILE="$asset_file.download" DSH_RUN_LOG_PROGRESS_TOTAL="$asset_bytes" \
        run_logged "Downloading prebuilt harness ($OS-$ARCH)" "${DSH_PREBUILT_TIMEOUT:-1800}" "$PREFIX" curl -fsSL --retry 5 --retry-delay 2 --retry-all-errors --connect-timeout 30 --speed-limit 10240 --speed-time 60 -C - "$url" -o "$asset_file.download"; then
        log "prebuilt: download failed; keeping the partial for a resumable retry ($asset_file.download)"
        return 1
      fi
      mv "$asset_file.download" "$asset_file" || return 1
    fi

    if [ ! -s "$asset_file.sha256" ]; then
      if ! curl -fsSL --retry 1 --connect-timeout 20 "$sha_url" -o "$asset_file.sha256" 2>/dev/null; then
        rm -f "$asset_file" "$asset_file.sha256"
        warn "prebuilt: checksum file unavailable; this release cannot be installed"
        return 1
      fi
      expected="$(awk 'NR==1 {print $1}' "$asset_file.sha256" 2>/dev/null || true)"
    fi
  fi
  expected="$(awk 'NR==1 {print $1}' "$asset_file.sha256")"
  actual="$(verify_checksum_ticked "$asset_file" "prebuilt")"
  if [ -z "$actual" ] || [ "$actual" != "$expected" ]; then
    warn "prebuilt: checksum mismatch; this release cannot be installed"
    rm -f "$asset_file" "$asset_file.sha256"
    return 1
  fi
  require_free_space "$(( $(file_size "$asset_file" 2>/dev/null || printf 0) * 4 ))"
  STAGED="$PREFIX/harness/.staging-$$"
  mkdir -p "$STAGED" || return 1
  # Unpacking 100K+ files is a multi-second span: announce it and tick the
  # file count while tar runs (the [2/9] -> [5/9] silent gap in the drill).
  if ! DSH_RUN_LOG_TICK_DIR="$STAGED" DSH_HEARTBEAT_INTERVAL=3 \
    run_logged "Unpacking prebuilt release ($(human_bytes "$(file_size "$asset_file" 2>/dev/null || printf 0)"))" 600 "$PREFIX" tar -C "$STAGED" -xzf "$asset_file"; then
    warn "prebuilt: extraction failed; this release cannot be installed"
    rm -rf "$STAGED"; STAGED=""
    return 1
  fi
  flatten_stage "$STAGED"
  staged_version="$(read_version "$STAGED/package.json" 2>/dev/null || true)"
  # The release version is the tree's base version plus the workflow run
  # number; the tree's package.json keeps the base. Accept either so a
  # manually tagged release at the exact tree version also validates.
  if [ "$staged_version" != "$version" ] && [ "$staged_version" != "$base" ]; then
    warn "prebuilt: payload version '$staged_version' is neither the release version '$version' nor its base '$base'; this release cannot be installed"
    rm -rf "$STAGED"; STAGED=""
    return 1
  fi
  # The tag's own commit is the recorded build identity; it was resolved (and
  # compared with the channel head only to print one informational line) before
  # any download, above.
  # Only a release that survives every check is the prebuilt target: any
  # failure leaves PREBUILT unset, and prepare_source then errors (or takes the
  # operator's explicit --source/--no-prebuilt path) instead of staging an
  # unbuilt source tree. A source tree switched in unbuilt would fail --version
  # and roll the update back.
  VERSION="$version"
  PREBUILT=1
  return 0
}

prepare_source() {
  if [ -z "$SOURCE" ]; then
    local ref="${REF:-$CHANNEL}"
    # The channel ref names the tree; resolve its commit before choosing the
    # archive URL (used only by an explicit source build) and before the
    # prebuilt path prints its one head-ahead line. Fetching by the resolved
    # commit closes the window where a branch advances between resolution and
    # download: the staged tree is then exactly the commit the cache key, the
    # prebuilt asset, and the recorded build identity name.
    # `/archive/<ref>.tar.gz` resolves branches, tags, and commit SHAs alike;
    # the `refs/heads/` form 404s for a tag or pinned commit.
    SOURCE_URL="$DSH_GITHUB_URL/archive/$ref.tar.gz"
    resolve_target_for_source
    if [ -n "$TARGET_COMMIT" ]; then
      SOURCE_URL="$DSH_GITHUB_URL/archive/$TARGET_COMMIT.tar.gz"
    fi
    # Prebuilt-first policy: a published release is the channel's artifact even
    # when the head has moved past it. A complete source tree at the head and
    # the channel archive are reachable only through an explicit
    # --no-prebuilt/--source request, never as an automatic fallback.
    if [ "$NO_PREBUILT" != 1 ] && [ "${DSH_NO_PREBUILT:-0}" != 1 ]; then
      PREBUILT_TAG=""
      if stage_prebuilt; then
        substep_ok "Prebuilt release v$VERSION installed ($OS-$ARCH)"
        return 0
      fi
      if [ -z "${PREBUILT_TAG:-}" ]; then
        die "no published release on the $CHANNEL channel: this installer installs prebuilt release assets only. Publish a release on $CHANNEL (or let the release workflow finish), or pass --source <dir|tarball|url> to build from source explicitly."
      fi
      die "the newest published release $PREBUILT_TAG on the $CHANNEL channel could not be installed for $OS-$ARCH; source builds are disabled. Fix the release asset or the network and retry, or pass --source <dir|tarball|url> to build from source explicitly."
    fi
    log "prebuilt: disabled by the operator (--no-prebuilt); building from source"
    # If the target commit is known and already built and complete, reuse it directly
    if [ "${FORCE:-0}" != 1 ] && [ -n "$TARGET_COMMIT" ]; then
      local d name c
      for d in "$PREFIX/harness"/*; do
        [ -d "$d" ] || continue
        name="$(basename "$d")"
        case "$name" in .*|current|*.failed-*) continue;; esac
        if [ -f "$d/.dsh-install-complete" ]; then
          c="$(installed_tree_commit "$d")"
          if [ -n "$c" ] && commit_same "$TARGET_COMMIT" "$c"; then
            # The marker records the built identity: a release version for a
            # prebuilt tree, the base version for a source build. The tree's
            # package.json keeps the base version, so the marker wins.
            VERSION="$(json_field "$d/.dsh-install-complete" version 2>/dev/null || true)"
            [ -n "$VERSION" ] || VERSION="$(read_version "$d/package.json" 2>/dev/null || true)"
            if [ -n "$VERSION" ]; then
              # The marker must belong to the directory it sits in (dir name =
              # release version, base-<short> for a legacy rolling source
              # build, or base+g<short> for the current source identity).
              case "$name" in
                "$VERSION"|"$VERSION"-*|"$VERSION"+*) : ;;
                *)
                  warn "ignoring complete tree $d: its marker claims '$VERSION' but the directory is '$name' (identity split)"
                  continue
                  ;;
              esac
              TREE_DIR_NAME="$name"
              REUSED_TREE_DIR="$name"
              HARNESS="$d"
              substep_ok "Target build already complete: $TREE_DIR_NAME (reusing)"
              return 0
            fi
          fi
        fi
      done
    fi
    stage_remote "$SOURCE_URL" || die "could not fetch the $CHANNEL channel build from $SOURCE_URL"
  elif [ -d "$SOURCE" ]; then
    VERSION="$(read_version "$SOURCE/package.json")" || die "could not read version from $SOURCE/package.json"
  elif [ -f "$SOURCE" ]; then
    stage_tarball "$SOURCE" || die "could not stage $SOURCE"
  else
    case "$SOURCE" in
      http://*|https://*) stage_remote "$SOURCE" || die "could not fetch $SOURCE";;
      *) die "source not found: $SOURCE";;
    esac
  fi
  if [ -z "$VERSION" ] && [ -n "$STAGED" ]; then
    VERSION="$(read_version "$STAGED/package.json")" || die "could not read version from the fetched source"
  fi
  [ -n "$VERSION" ] || die "could not determine the build version"
}

# ── Install / build ─────────────────────────────────────────────────────────
install_tree() { # installs $VERSION into $PREFIX/harness/${TREE_DIR_NAME:-$VERSION}; returns nonzero on failure
  local displaced=""
  # Source builds stamp the full identity — `<version>+g<short commit>` — in the
  # tree directory itself, so every consumer that derives identity from the
  # directory (marker, install-state, `dsh --version`, health proof) sees one
  # string. A prebuilt target keeps its release version (base + run number) and
  # a reused tree keeps the caller's directory.
  if [ "${PREBUILT:-0}" != 1 ] && [ -z "${REUSED_TREE_DIR:-}" ] \
    && [ ! -f "$PREFIX/harness/${TREE_DIR_NAME:-$VERSION}/.dsh-install-complete" ]; then
    case "${TREE_DIR_NAME:-}" in
      "$VERSION"+*) : ;;
      *) TREE_DIR_NAME="$(source_identity_tree_name "$VERSION")" ;;
    esac
  fi
  HARNESS="$PREFIX/harness/${TREE_DIR_NAME:-$VERSION}"
  mkdir -p "$PREFIX/harness" || return 1
  if [ -e "$HARNESS" ]; then
    local existing_marker=""
    if [ -f "$HARNESS/.dsh-install-complete" ]; then
      existing_marker="$(json_field "$HARNESS/.dsh-install-complete" version 2>/dev/null || true)"
    fi
    if [ -n "$existing_marker" ] && [ "$existing_marker" != "$VERSION" ]; then
      # A marker whose version disagrees with the tree it sits in is a stale
      # identity (the 2.59/2.60 split): never reuse it as this version.
      case "$(basename "$HARNESS")" in
        "$existing_marker"|"$existing_marker"-*) : ;;
        *)
          warn "tree $HARNESS carries a foreign identity ('$existing_marker' != '$VERSION'); pruning the stale tree"
          existing_marker=""
          ;;
      esac
    fi
    if [ -n "$existing_marker" ]; then
      if [ "$FORCE" = 1 ]; then
        log "force reinstall: replacing $HARNESS"
        displaced="$HARNESS.replaced-$$"
        rm -rf "$displaced"
        mv "$HARNESS" "$displaced" || { warn "could not move the existing tree aside"; return 1; }
      else
        log "version $VERSION is already installed at $HARNESS (reusing)"
        if [ -n "$STAGED" ]; then rm -rf "$STAGED"; STAGED=""; fi
        return 0
      fi
    else
      log "removing incomplete or stale install at $HARNESS"
      rm -rf "$HARNESS" || return 1
    fi
  fi
  if [ -z "$STAGED" ]; then
    STAGED="$PREFIX/harness/.staging-$$"
    mkdir -p "$STAGED" || return 1
    log "staging source from $SOURCE"
    tar -C "$SOURCE" -cf - \
      --exclude='./.git' --exclude='.git' \
      --exclude='./node_modules' --exclude='node_modules' --exclude='*/node_modules' \
      --exclude='./dist' --exclude='./coverage' \
      --exclude='*.tsbuildinfo' . | tar -C "$STAGED" -xf - || { warn "staging failed"; return 1; }
  fi
  if ! mv "$STAGED" "$HARNESS"; then
    warn "could not move staged tree into $HARNESS"
    if [ -n "$displaced" ]; then mv "$displaced" "$HARNESS" 2>/dev/null || true; fi
    return 1
  fi
  STAGED=""
  if [ "$PREBUILT" = 1 ]; then
    # The tree arrived fully built and checksum-verified from the release
    # workflow: no dependency install, no compilation, no toolchain required.
    # The artifact's embedded build commit is the truth. The tag can be
    # synthetic/unpublished (its commit then resolves to nothing), and the
    # channel head is a different commit entirely; recording either would lie
    # about which source produced these bytes.
    BUILD_COMMIT="$(tree_env_commit "$HARNESS")"
    [ -n "$BUILD_COMMIT" ] || BUILD_COMMIT="${RELEASE_COMMIT:-${TARGET_COMMIT:-}}"
    [ -n "$BUILD_COMMIT" ] || resolve_build_commit
    stamp_install_complete "$HARNESS" "$VERSION" "$BUILD_COMMIT" || return 1
    if [ -n "$displaced" ]; then rm -rf "$displaced" || true; fi
    substep_ok "Prebuilt tree installed (no build required)"
    return 0
  fi
  # pnpm aborts a real install when it decides the modules directory must be
  # purged (the live failure: a node_modules recorded by a different pnpm kept
  # its own storeDir, so the pinned pnpm wanted to recreate it) and there is no
  # TTY to answer the confirmation — ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY.
  # `--config.confirmModulesPurge=false` is the pnpm 11.x answer (verified
  # against 11.7.0: the env forms npm_config_confirm_modules_purge /
  # npm_config_confirmModulesPurge / pnpm_config_* do NOT work, `CI=true` and
  # `--yes` do but change other defaults). Every installer-driven `pnpm
  # install` carries it so a detached update can never die on that prompt.
  if ! run_logged "Installing workspace dependencies" "$INSTALL_TIMEOUT" "$HARNESS" "$PNPM" install --frozen-lockfile --config.confirmModulesPurge=false --store-dir "${PNPM_STORE_DIR:-$PREFIX/.pnpm-store}"; then
    warn "pnpm install failed"
    if [ -n "$displaced" ]; then rm -rf "$HARNESS"; mv "$displaced" "$HARNESS" 2>/dev/null || true; fi
    return 1
  fi
  [ -n "${BUILD_COMMIT:-}" ] || resolve_build_commit
  # The client artifacts carry the same identity as the tree. The default
  # `pnpm run build` pins a complete build's client version to the repository
  # base, so the source transport builds the official client profile with the
  # explicit values — the same mechanism the release workflow uses to feed the
  # full release version. Without it the Web UI would show the bare base.
  if [ -n "$BUILD_COMMIT" ]; then export DSH_CLIENT_COMMIT_HASH="$BUILD_COMMIT"; fi
  export DSH_CLIENT_VERSION="$TREE_DIR_NAME"
  export DSH_BUILD_CLIENT_PROFILE=official
  if [ "$BUILD_DIRTY" = true ]; then export DSH_CLIENT_GIT_DIRTY=true; fi
  if ! run_logged "Building core harness & web client" "$BUILD_TIMEOUT" "$HARNESS" "$PNPM" run build; then
    warn "build failed"
    if [ -n "$displaced" ]; then rm -rf "$HARNESS"; mv "$displaced" "$HARNESS" 2>/dev/null || true; fi
    return 1
  fi
  # Branding is a build step now (the profile no longer patches the tree from a
  # postinstall). A prebuilt release carries the already-branded bytes; only an
  # explicit source build has to apply it here.
  apply_build_rebrand "$HARNESS"
  stamp_install_complete "$HARNESS" "$TREE_DIR_NAME" "$BUILD_COMMIT" || return 1
  # Build-only values must not leak into the migrations/selfcheck children.
  unset DSH_CLIENT_VERSION DSH_BUILD_CLIENT_PROFILE
  # Every later consumer (install-state, `dsh --version`, health proof,
  # diagnostics) reads VERSION as the installed identity.
  VERSION="$TREE_DIR_NAME"
  if [ -n "$displaced" ]; then rm -rf "$displaced" || true; fi
  return 0
}

# Record the installer's prefix store in the profile's workspace file, preserving
# every other line. pnpm reads `storeDir` from the nearest workspace file, so a
# manual `pnpm` in the profile uses the same store the installer did and never
# refuses the installed tree with ERR_PNPM_UNEXPECTED_STORE.
record_profile_workspace_store_dir() { # live
  local live="${1:-}" store tmp out rc
  [ -n "$live" ] && [ -f "$live" ] || return 0
  store="${PNPM_STORE_DIR:-${PREFIX:-}/.pnpm-store}"
  [ -n "$store" ] || return 0
  tmp="$live.store-dir.$$"
  out="$("$NODE" -e '
const fs = require("fs")
const [livePath, store, outPath] = process.argv.slice(1)
const text = fs.readFileSync(livePath, "utf8")
const quoted = JSON.stringify(store)
const lines = text.split("\n")
let replaced = false
const next = lines.map((line) => {
  if (/^storeDir\s*:/.test(line)) { replaced = true; return `storeDir: ${quoted}` }
  return line
})
if (!replaced) {
  if (next.length > 0 && next[next.length - 1] === "") next.splice(next.length - 1, 0, `storeDir: ${quoted}`)
  else next.push(`storeDir: ${quoted}`)
}
fs.writeFileSync(outPath, next.join("\n"))
' "$live" "$store" "$tmp" 2>&1)"; rc=$?
  if [ "$rc" != 0 ]; then
    rm -f "$tmp"
    warn "profile workspace storeDir: could not prepare $live: $out"
    return 0
  fi
  if mv "$tmp" "$live" 2>/dev/null; then
    log "profile workspace storeDir: $store"
  else
    rm -f "$tmp"
    warn "profile workspace storeDir: could not write $live"
  fi
  return 0
}

# ── $DSH_HOME seeding and profile plugin build ──────────────────────────────
resolve_home() {
  if [ -z "$DSH_HOME" ]; then DSH_HOME="$HOME/.dsh"; fi
  export DSH_HOME
  PROFILE_DIR="$DSH_HOME/profiles/$PROFILE"
}

seed_home() {
  resolve_home
  mkdir -p "$DSH_HOME" || return 1
  run_logged "Seeding default configuration ($PROFILE)" 300 "$DSH_HOME" "$NODE" "$HARNESS/apps/cli/lib/bin.js" --profile "$PROFILE" --dump-default-config >/dev/null 2>&1 \
    || warn "profile seed for '$PROFILE' did not complete (continuing; existing files are never touched)"
  return 0
}

# Re-apply the fork identity to a freshly built (source) harness tree. A
# prebuilt release already carries these bytes; the install-time postinstall was
# removed, so an explicit source build applies the same transform at build time.
apply_build_rebrand() { # tree
  local tree="$1" script="$1/profile/${PROFILE:-web}/scripts/dsh-rebrand.mjs"
  [ -f "$script" ] || return 0
  HARNESS_ROOT="$tree" run_logged "Applying Enpoi branding to the built Web client" 120 "$tree" "$NODE" "$script" \
    || warn "branding re-apply failed; the client build may show upstream titles"
  return 0
}

run_profile_plugin_build() {
  local script="$PROFILE_DIR/build-plugins.sh"
  if [ -f "$script" ]; then
    # The build may rewrite any plugin bundle, including ones the release does
    # not ship: save them all so a failed update can put them back.
    local bundle
    for bundle in "$PROFILE_DIR"/packages/*/lib/index.js; do
      [ -f "$bundle" ] || continue
      profile_tree_note "${bundle#"$PROFILE_DIR"/}" || { warn "could not back up $bundle before the plugin build"; return 1; }
    done
    # The shipped profile tree of the tree being installed is the release's
    # source-of-truth for a package's shipped inputs. The verifier uses it to
    # restore a user-edited shipped file (keeping the edit as a `.user-<ts>`
    # backup) instead of aborting when no esbuild exists.
    local shipped_profile="${HARNESS:-}/profile/$PROFILE"
    [ -d "$shipped_profile" ] || shipped_profile=""
    if [ -n "$shipped_profile" ]; then
      run_logged "Verifying Enpoi profile plugins" "$PROFILE_BUILD_TIMEOUT" "$PROFILE_DIR" \
        env "DSH_SHIPPED_PROFILE=$shipped_profile" bash "$script" "$PROFILE_DIR" \
        || { warn "profile plugin build failed"; return 1; }
    else
      run_logged "Verifying Enpoi profile plugins" "$PROFILE_BUILD_TIMEOUT" "$PROFILE_DIR" \
        bash "$script" "$PROFILE_DIR" \
        || { warn "profile plugin build failed"; return 1; }
    fi
  else
    log "profile plugin build: no build-plugins.sh in $PROFILE_DIR (nothing to build)"
  fi
  return 0
}

# ── Companion profile source (distribution) ─────────────────────────────────
# The profile is a separate versioned repo: plugin sources, patches, presets,
# skills, and build scripts. The installer fetches it into $DSH_HOME/profiles/
# <name> before the template seed, never overwrites user state (`settings.yaml`,
# `cordis.patch.yml`, `device-patches/`), and installs its dependencies.
profile_source_kind() { # src -> dir|tarball|git|unknown
  local src="$1"
  if [ -d "$src" ]; then printf 'dir'; return 0; fi
  if [ -f "$src" ]; then printf 'tarball'; return 0; fi
  case "$src" in
    *.tar.gz|*.tgz|*.tar|*.zip) printf 'tarball';;
    *.git) printf 'git';;
    http://*|https://*) printf 'git';;
    git://*|ssh://*|git@*) printf 'git';;
    *) printf 'unknown';;
  esac
}

resolve_profile_token() {
  if [ -z "$PROFILE_TOKEN" ] && command -v gh >/dev/null 2>&1; then
    # Bounded and non-interactive: a missing or expired gh session yields an
    # empty token (public sources) instead of a prompt on a detached update.
    PROFILE_TOKEN="$(GH_PROMPT_DISABLED=1 run_limited 10 gh auth token 2>/dev/null || true)"
  fi
  return 0
}

profile_auth_header() { # HTTP Basic with x-access-token, for private GitHub sources
  [ -n "$PROFILE_TOKEN" ] || return 0
  local b64
  b64="$(printf 'x-access-token:%s' "$PROFILE_TOKEN" | base64 2>/dev/null | tr -d '\n')"
  [ -n "$b64" ] || return 0
  printf 'Authorization: Basic %s' "$b64"
}

stage_profile_source() { # src kind stage
  local src="$1" kind="$2" stage="$3" tarball args fetch_timeout
  fetch_timeout="${DSH_PROFILE_FETCH_TIMEOUT:-600}"
  case "$kind" in
    dir)
      ( cd "$src" && tar -cf - --exclude='./.git' --exclude='.git' \
          --exclude='./node_modules' --exclude='node_modules' --exclude='*/node_modules' . ) \
        | tar -C "$stage" -xf - || return 1
      ;;
    tarball)
      tarball="$src"
      if [ ! -f "$tarball" ]; then
        tarball="$stage/.profile-download"
        # The timeout and the stall detector are what make this fetch bounded:
        # a dead connection fails (with run_logged naming the step) instead of
        # hanging the whole update.
        if [ -n "$PROFILE_TOKEN" ]; then
          DSH_RUN_LOG_PROGRESS_FILE="$tarball" run_logged "Downloading profile source" "$fetch_timeout" "$stage" \
            curl -fsSL --retry 2 --connect-timeout 20 --speed-limit 10240 --speed-time 60 -H "$(profile_auth_header)" "$src" -o "$tarball" || return 1
        else
          DSH_RUN_LOG_PROGRESS_FILE="$tarball" run_logged "Downloading profile source" "$fetch_timeout" "$stage" \
            curl -fsSL --retry 2 --connect-timeout 20 --speed-limit 10240 --speed-time 60 "$src" -o "$tarball" || return 1
        fi
      fi
      tar -xzf "$tarball" -C "$stage" --strip-components=1 2>/dev/null \
        || tar -xf "$tarball" -C "$stage" || return 1
      [ "$tarball" = "$src" ] || rm -f "$tarball"
      ;;
    git)
      args=(-c advice.detachedHead=false)
      [ -n "$PROFILE_TOKEN" ] && args+=(-c "http.extraheader=$(profile_auth_header)")
      args+=(clone --depth 1)
      [ -n "$PROFILE_REF" ] && args+=(--branch "$PROFILE_REF")
      # The git-wide non-interactive exports above cover prompts; the timeout
      # bounds a stalled connection. run_logged keeps the clone visible as a
      # heartbeat instead of a silent wait.
      run_logged "Cloning profile source" "$fetch_timeout" "$stage" git "${args[@]}" "$src" "$stage" || return 1
      ;;
    *)
      warn "unsupported profile source: $src"; return 1;;
  esac
  return 0
}

# The three strippers below remove configured-machine state from a freshly
# copied profile patch in place. They exist as a second line of defence behind
# the sanitized repo template: a source tree that is itself a live profile (a
# local profile dir, a stale clone) must still install a fresh home. Editing
# the text line-by-line keeps the large YAML document's formatting, multi-line
# strings, and `!!js` tags intact.

# Drop the `onboardingCompleted` marker: a fresh home must boot into the
# first-run wizard, while the live profile keeps its marker (that setup is
# complete).
strip_onboarding_completed() { # patch-file
  local file="$1" tmp="$1.strip-$$"
  [ -f "$file" ] || return 0
  cp -p "$file" "$tmp"
  grep -v -E '^[[:space:]]*onboardingCompleted:' "$file" > "$tmp" || true
  if [ -s "$tmp" ]; then mv "$tmp" "$file"; else rm -f "$tmp"; fi
  return 0
}

# Drop whole top-level `- id: <id>` rows (and their blocks): the settings rows
# a configured machine accumulates — its provider routes, its default-model
# seat, its UI settings.
strip_patch_rows() { # patch-file id...
  local file="$1" tmp="$1.rows-$$"
  shift
  [ -f "$file" ] || return 0
  awk -v ids="$*" '
    BEGIN { n = split(ids, a, " "); for (i = 1; i <= n; i++) if (a[i] != "") drop[a[i]] = 1 }
    /^- / { id = $0; sub(/^- id:[[:space:]]*/, "", id); sub(/[[:space:]]+$/, "", id); skip = (id in drop) }
    !skip { print }
  ' "$file" > "$tmp"
  if [ -s "$tmp" ]; then mv "$tmp" "$file"; else rm -f "$tmp"; fi
  return 0
}

# Drop operator-owned sections (4-space keys such as `    permissions:`) from
# the `enpoi-orchestration` row: seats, grants, MCP catalog/status, chains,
# favorites, whiteboard, tool-group overrides. Only that row is touched.
strip_patch_sections() { # patch-file key...
  local file="$1" tmp="$1.sect-$$"
  shift
  [ -f "$file" ] || return 0
  awk -v keys="$*" '
    BEGIN { n = split(keys, a, " "); for (i = 1; i <= n; i++) if (a[i] != "") drop[a[i]] = 1 }
    /^- / { inorch = ($0 == "- id: enpoi-orchestration") }
    inorch && /^    [A-Za-z0-9_@.\/-]+:/ { key = $0; sub(/^    /, "", key); sub(/:.*/, "", key); skip = (key in drop) }
    !skip { print }
  ' "$file" > "$tmp"
  if [ -s "$tmp" ]; then mv "$tmp" "$file"; else rm -f "$tmp"; fi
  return 0
}

# Drop every `roles` entry that is not a template exception. The tracked
# template carries only designer/oracle (keys label/group/seat); operator
# roles, routes, and extra keys are removed entry-by-entry, so a live-sourced
# tree can never seed them through the operator-owned `roles` section name.
# Personas are not a template exception at all: they are route state the
# first-run seed writes (packages/host/first-run), so the whole `personas`
# section is stripped like every other operator-owned section. Allowlists mirror
# scripts/verify-profile-template.mjs and
# packages/enpoi-capabilities/tests/profile-patch.spec.ts; pinned in lockstep
# by scripts/install-profile-merge.spec.ts.
PROFILE_PATCH_TEMPLATE_ROLE_IDS="designer oracle"
PROFILE_PATCH_TEMPLATE_ROLE_KEYS="label group seat"

strip_template_entry_sections() { # patch-file
  local file="$1" tmp
  tmp="$(mktemp)" || return 0
  awk -v r_ids="$PROFILE_PATCH_TEMPLATE_ROLE_IDS" \
      -v r_keys="$PROFILE_PATCH_TEMPLATE_ROLE_KEYS" '
    BEGIN {
      n = split(r_ids, a, " "); for (i = 1; i <= n; i++) role_id[a[i]] = 1
      n = split(r_keys, a, " "); for (i = 1; i <= n; i++) role_key[a[i]] = 1
    }
    /^- / { inorch = 0; section = "" }
    /^[^[:space:]]/ { section = "" }
    /^- id: enpoi-orchestration$/ { inorch = 1; print; next }
    inorch && /^    [A-Za-z0-9_@.\/-]+:/ {
      key = $0; sub(/^    /, "", key); sub(/:.*/, "", key)
      if (key == "roles") { section = "roles"; print; next }
      section = ""; print; next
    }
    section == "roles" {
      if ($0 ~ /^      [A-Za-z0-9_-]+:[[:space:]]*$/) {
        id = $0; sub(/^[[:space:]]+/, "", id); sub(/:.*/, "", id)
        if (id in role_id) { print; current = id } else { current = "" }
        next
      }
      if ($0 ~ /^        [A-Za-z0-9_-]+:/) {
        k = $0; sub(/^[[:space:]]+/, "", k); sub(/:.*/, "", k)
        if (current != "" && k in role_key) print
        next
      }
      if ($0 ~ /^[[:space:]]*$/) { print; next }
      next
    }
    { print }
  ' "$file" > "$tmp"
  if [ -s "$tmp" ]; then mv "$tmp" "$file"; else rm -f "$tmp"; fi
  return 0
}

# Whether a document's `roles` section carries only the template exceptions. A
# disallowed entry id or an extra key fails the check; the section name itself
# stays operator-owned. `personas` is operator state end to end and is checked
# by the generic operator-section loop in assert_fresh_patch.
assert_template_entry_sections() { # patch-file -> 0 when only template entries are present
  local file="$1"
  awk -v r_ids="$PROFILE_PATCH_TEMPLATE_ROLE_IDS" \
      -v r_keys="$PROFILE_PATCH_TEMPLATE_ROLE_KEYS" '
    BEGIN {
      n = split(r_ids, a, " "); for (i = 1; i <= n; i++) role_id[a[i]] = 1
      n = split(r_keys, a, " "); for (i = 1; i <= n; i++) role_key[a[i]] = 1
    }
    /^- / { inorch = 0; section = "" }
    /^[^[:space:]]/ { section = "" }
    /^- id: enpoi-orchestration$/ { inorch = 1; next }
    inorch && /^    [A-Za-z0-9_@.\/-]+:/ {
      key = $0; sub(/^    /, "", key); sub(/:.*/, "", key)
      if (key == "roles") section = "roles"
      else section = ""
      next
    }
    section == "roles" {
      if ($0 ~ /^[[:space:]]*$/) next
      if ($0 ~ /^      [A-Za-z0-9_-]+:[[:space:]]*$/) {
        id = $0; sub(/^[[:space:]]+/, "", id); sub(/:.*/, "", id)
        if (!(id in role_id)) bad = 1
        current = id
        next
      }
      if ($0 ~ /^        [A-Za-z0-9_-]+:/) {
        k = $0; sub(/^[[:space:]]+/, "", k); sub(/:.*/, "", k)
        if (!(current in role_id) || !(k in role_key)) bad = 1
        next
      }
      bad = 1; next
    }
    { next }
    END { exit bad ? 1 : 0 }
  ' "$file"
}

# Fresh-home patch: strip everything that belongs to the configured machine.
strip_fresh_patch() { # patch-file
  local file="$1"
  strip_patch_rows "$file" agent-default-model ui-settings-general ui-settings-models ui-theme llm-pi-ai
  strip_patch_sections "$file" capabilities mcpServers mcpStatus personas councils chains \
    catalogRules uiPreferences permissions whiteboard toolGroups
  strip_template_entry_sections "$file"
  strip_onboarding_completed "$file"
  return 0
}

# Refuse to seed operator state. This is the same split the profile repo pins
# in packages/enpoi-capabilities/tests/profile-patch.spec.ts: a source tree
# that still carries the configured machine's rows after stripping is a
# packaging bug, and end-user installs must never inherit the operator's
# providers, default model, UI settings, seats, personas, grants, or MCP
# catalog. `roles` stays an operator-owned name with the template exceptions
# checked by assert_template_entry_sections; `personas` is operator state with
# no template exception.
assert_fresh_patch() { # patch-file -> 0 when the document carries no operator state
  local file="$1" id section
  [ -f "$file" ] || return 0
  for id in agent-default-model llm-pi-ai ui-settings-general ui-settings-models ui-theme; do
    if grep -qE "^[[:space:]]*- id:[[:space:]]*$id[[:space:]]*$" "$file"; then
      warn "profile patch carries operator state row '$id'"
      return 1
    fi
  done
  if grep -qE '^[[:space:]]*onboardingCompleted:' "$file"; then
    warn "profile patch carries the onboardingCompleted marker"
    return 1
  fi
  if grep -qE '^[[:space:]]*providers:' "$file"; then
    warn "profile patch carries a providers block"
    return 1
  fi
  for section in $PROFILE_PATCH_OPERATOR_SECTIONS; do
    case "$section" in roles) continue;; esac
    if awk -v key="$section" '
      /^- / { inorch = ($0 == "- id: enpoi-orchestration") }
      inorch && /^    [A-Za-z0-9_@.\/-]+:/ { k = $0; sub(/^    /, "", k); sub(/:.*/, "", k); if (k == key) found = 1 }
      END { exit found ? 0 : 1 }
    ' "$file"; then
      warn "profile patch carries operator-owned section '$section'"
      return 1
    fi
  done
  if ! assert_template_entry_sections "$file"; then
    warn "profile patch carries operator state inside the template roles entries"
    return 1
  fi
  return 0
}

# Release-owned profile files are saved before an update replaces them, so a
# failed update never leaves new plugins beside the old harness. Layout under
# the update's backup dir: profile-tree/journal (one profile-relative path per
# line), profile-tree/files/<rel> (the previous bytes; missing = was absent) and
# profile-tree/after.tsv (hashes once the update finished writing).
PROFILE_TREE_DIR=""
profile_tree_begin() { # backup_dir
  local rel
  PROFILE_TREE_DIR=""
  [ -n "${1:-}" ] && [ -f "$PROFILE_DIR/package.json" ] || return 0
  if ! mkdir -p "$1/profile-tree/files" || ! : > "$1/profile-tree/journal"; then
    warn "could not prepare the profile plugin backup in $1; a failed update cannot put plugins back"
    return 0
  fi
  PROFILE_TREE_DIR="$1/profile-tree"
  for rel in .shipped-files.tsv .shipped-defaults.json .bundle-fingerprints.json .pnpm-deps.hash; do
    profile_tree_note "$rel" || return 0
  done
  return 0
}

profile_tree_note() { # profile-relative path about to be written
  [ -n "${PROFILE_TREE_DIR:-}" ] || return 0
  if [ -f "$PROFILE_DIR/$1" ] && [ ! -e "$PROFILE_TREE_DIR/files/$1" ]; then
    mkdir -p "$(dirname "$PROFILE_TREE_DIR/files/$1")" && cp -p "$PROFILE_DIR/$1" "$PROFILE_TREE_DIR/files/$1" || return 1
  fi
  printf '%s\n' "$1" >> "$PROFILE_TREE_DIR/journal"
}

# Record what the finished update wrote: a later rollback restores only files
# that still hold these bytes, never an edit made afterwards.
profile_tree_seal() {
  local rel
  [ -n "${PROFILE_TREE_DIR:-}" ] || return 0
  sort -u "$PROFILE_TREE_DIR/journal" | while IFS= read -r rel; do
    [ -f "$PROFILE_DIR/$rel" ] || continue
    printf '%s\t%s\n' "$(sha256_of "$PROFILE_DIR/$rel")" "$rel"
  done > "$PROFILE_TREE_DIR/after.tsv.tmp" && mv "$PROFILE_TREE_DIR/after.tsv.tmp" "$PROFILE_TREE_DIR/after.tsv" \
    || warn "could not record the updated plugin files; a rollback restores them without checking for later edits"
  return 0
}

restore_profile_tree() { # profile-tree dir
  local dir="${1:-}" rel live saved after failed=0 restored=0
  [ -n "$dir" ] && [ -f "$dir/journal" ] || return 0
  while IFS= read -r rel; do
    case "$rel" in ''|/*|..|../*|*/..|*/../*) continue;; esac
    live="$PROFILE_DIR/$rel"
    saved="$dir/files/$rel"
    if [ -f "$saved" ]; then
      cmp -s "$saved" "$live" && continue
    else
      [ -e "$live" ] || continue
    fi
    if [ -f "$dir/after.tsv" ] && [ -f "$live" ]; then
      after="$(awk -F '\t' -v rel="$rel" '$2 == rel { print $1; exit }' "$dir/after.tsv")"
      if [ "$after" != "$(sha256_of "$live")" ]; then
        warn "rollback: keeping $live (changed after the update wrote it)"
        continue
      fi
    fi
    if [ -f "$saved" ]; then
      mkdir -p "$(dirname "$live")" && cp -p "$saved" "$live.restore.$$" && mv -f "$live.restore.$$" "$live"
    else
      rm -f "$live"
    fi && restored=$((restored + 1)) || { rm -f "$live.restore.$$"; warn "rollback: could not restore $live from $saved"; failed=1; }
  done < <(sort -u "$dir/journal")
  [ "$restored" -eq 0 ] || log "restored $restored profile plugin file(s) from $dir"
  return "$failed"
}

copy_profile_tree() { # src dst mode(seed|refresh)
  # seed: first install, all shipped files land (the dir is fresh).
  # refresh: user state survives — settings.yaml, cordis.patch.yml (the
  # config-editor document), device-patches/, node_modules/, backups.
  # Profile-shipped fish/ and systemd/ files are re-seeded when their content
  # changed: a stale function or unit must not survive an update silently.
  #
  # Every other shipped file follows the same user-edit rule as the patch rows:
  # `.shipped-files.tsv` records the shipped hash of each file handled here. On
  # refresh a file whose live bytes still match that recorded default (or, on an
  # install predating the record, match the version being replaced) is replaced
  # with the new shipped copy; a file the operator edited is kept and the new
  # shipped copy is parked beside it with one warning. Without a verifiable
  # baseline the live file is kept, never clobbered.
  local src="$1" dst="$2" mode="${3:-seed}" rel d copied=0 last_note hb_interval
  local manifest="$dst/.shipped-files.tsv" want have base ts backup always_copy next_manifest
  local file_hash generated_patterns rel_pattern
  # Seed mode starts with no destination directory; create it before opening the
  # temp manifest, or the redirect fails and every shipped-file hash is lost.
  mkdir -p "$dst" 2>/dev/null || true
  next_manifest="$manifest.tmp.$$"
  : > "$next_manifest" 2>/dev/null || next_manifest=""
  hb_interval="$(heartbeat_interval)"
  last_note="$SECONDS"
  # Generated build outputs are declared in one shipped manifest, so a new
  # generated path cannot silently be mistaken for operator content. An old
  # tree without the manifest keeps the historical defaults.
  generated_patterns=""
  if [ -f "$src/generated-paths.txt" ]; then
    while IFS= read -r rel || [ -n "$rel" ]; do
      rel="${rel%%#*}"
      rel="$(printf '%s' "$rel" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
      [ -n "$rel" ] && generated_patterns="$generated_patterns $rel"
    done < "$src/generated-paths.txt"
  fi
  [ -n "$generated_patterns" ] \
    || generated_patterns="lib lib/* */lib */lib/* *.tsbuildinfo .bundle-fingerprints.json .pnpm-deps.hash .dsh-foreign-links"
  while IFS= read -r -d '' rel; do
    rel="${rel#./}"
    copied=$((copied + 1))
    # A large tree copy can run for minutes; SECONDS keeps the check cheap and
    # the heartbeat line tells the operator the update is not stuck.
    if [ $((SECONDS - last_note)) -ge "$hb_interval" ]; then
      progress_note "… still copying profile tree ($copied entries)"
      last_note="$SECONDS"
    fi
    case "$rel" in
      .git|.git/*|node_modules|node_modules/*|*/node_modules|*/node_modules/*) continue;;
      # The release owns the worker bundle and its local dependencies. They
      # must not enter the human profile's separate pnpm workspace.
      packages/enpoi-jarvis-worker|packages/enpoi-jarvis-worker/*|packages/enpoi-job-guard|packages/enpoi-job-guard/*|packages/enpoi-worker-credentials|packages/enpoi-worker-credentials/*) continue;;
      .backup-*|.backup-*/*) continue;;
      settings.yaml|device-patches|device-patches/*) continue;;
      fresh-settings.yaml|presets|presets/*) continue;;
      .shipped-files.tsv|.shipped-defaults.json) continue;;
      # Serverlocal operator units and docs are quarantined out of the shipped
      # profile under docs/serverlocal/; a stale copy in an old tree is ignored.
      systemd|systemd/*|docs/serverlocal|docs/serverlocal/*) continue;;
    esac
    if [ "$mode" = refresh ]; then
      case "$rel" in
        cordis.patch.yml) continue;;
        # Operator-owned manifests: the dependency union in refresh_profile_merges
        # merges the shipped dependency keys into the live file, so a shipped
        # copy must never clobber user-added dependencies. The lock and
        # workspace files are operator-resolved state; seed them only when the
        # live profile has none.
        package.json) continue;;
        pnpm-lock.yaml|pnpm-workspace.yaml)
          [ -f "$dst/$rel" ] && continue
          ;;
      esac
      case "$rel" in
        fish|fish/*)
          d="$dst/$rel"
          [ -d "$src/$rel" ] || profile_tree_note "$rel" || return 1
          if [ -d "$src/$rel" ]; then
            mkdir -p "$d" || return 1
          elif [ ! -f "$d" ]; then
            mkdir -p "$(dirname "$d")" || return 1
            cp -p "$src/$rel" "$d" || return 1
            log "profile refresh: seeded $rel"
          elif ! cmp -s "$src/$rel" "$d"; then
            mkdir -p "$(dirname "$d")" || return 1
            cp -p "$src/$rel" "$d" || return 1
            log "profile refresh: re-seeded $rel (shipped content changed)"
          fi
          continue
          ;;
      esac
    fi
    d="$dst/$rel"
    if [ -d "$src/$rel" ]; then
      mkdir -p "$d" || return 1
    else
      mkdir -p "$(dirname "$d")" || return 1
      if [ "$mode" = refresh ]; then profile_tree_note "$rel" || return 1; fi
      # Build outputs and bookkeeping describe this installation, not operator
      # content: they always follow the shipped copy. The glob list comes from
      # the shipped generated-paths.txt manifest.
      always_copy=0
      for rel_pattern in $generated_patterns; do
        case "$rel" in
          $rel_pattern) always_copy=1; break;;
        esac
      done
      unset rel_pattern
      want="$(sha256_of "$src/$rel" 2>/dev/null || true)"
      if [ "$mode" = refresh ] && [ "$always_copy" = 0 ] && [ -f "$d" ] && ! cmp -s "$src/$rel" "$d"; then
        have="$(sha256_of "$d" 2>/dev/null || true)"
        base=""
        if [ -f "$manifest" ]; then
          base="$(awk -F '\t' -v rel="$rel" '$2 == rel { print $1; exit }' "$manifest" 2>/dev/null || true)"
        fi
        if [ -z "$base" ] && [ -n "${PREVIOUS_SHIPPED_PROFILE:-}" ] && [ -f "$PREVIOUS_SHIPPED_PROFILE/$rel" ]; then
          base="$(sha256_of "$PREVIOUS_SHIPPED_PROFILE/$rel" 2>/dev/null || true)"
        fi
        if [ -n "$have" ] && [ -n "$base" ] && [ "$have" = "$base" ]; then
          cp -p "$src/$rel" "$d" || return 1
          log "profile refresh: upgraded $rel (shipped default changed)"
        else
          ts="$(date +%Y%m%d-%H%M%S)"
          backup="$d.dsh-shipped-$ts"
          [ -e "$backup" ] && backup="$backup-$$"
          profile_tree_note "${backup#"$dst"/}" || return 1
          if cp -p "$src/$rel" "$backup" 2>/dev/null; then
            warn "$d has local edits and was kept; the updated $rel is at $backup and lives in the profile tree at $src"
          else
            warn "$d has local edits and was kept; the updated $rel lives in the profile tree at $src"
          fi
        fi
      else
        cp -p "$src/$rel" "$d" || return 1
      fi
      [ -n "$want" ] && [ -n "$next_manifest" ] && printf '%s\t%s\n' "$want" "$rel" >> "$next_manifest"
      # Seed mode only (refresh keeps the live patch above): a fresh home must
      # not inherit the live device's wizard marker, settings rows, or
      # orchestration state.
      case "$rel" in
        cordis.patch.yml)
          strip_fresh_patch "$d"
          if ! assert_fresh_patch "$d"; then
            # Never seed operator state: drop the offending document so the
            # shipped upstream template seeds instead.
            rm -f "$d"
            warn "refused to seed operator state from $rel; the shipped template will seed instead"
            return 1
          fi
          ;;
      esac
    fi
  done < <( cd "$src" && find . -mindepth 1 -print0 )
  if [ -n "$next_manifest" ] && [ -s "$next_manifest" ]; then
    if sort -k2 "$next_manifest" > "$manifest.new.$$" 2>/dev/null; then
      mv "$manifest.new.$$" "$manifest" 2>/dev/null || rm -f "$manifest.new.$$"
    fi
    rm -f "$next_manifest"
  elif [ -n "$next_manifest" ]; then
    rm -f "$next_manifest"
  fi
  return 0
}

# ── Release-owned profile package directories ───────────────────────────────
# The shipped `packages/<name>` trees are release-owned: operator state lives in
# settings/cordis/presets, never beside a plugin's sources. An untracked file
# left in a package (an old manual edit, a pre-manifest release, an editor
# backup) changes the bundle fingerprint, and a prebuilt release without build
# tools would then abort the whole update at verification. On refresh, move
# every file the release does not ship to
# `$DSH_HOME/backups/profile-strays-<ts>/<path>` before verification, so the
# fingerprint only ever describes shipped inputs. Installer sidecars
# (`*.dsh-shipped-*`, `*.user-*`) are already-preserved user copies and stay.
# Keep the newest few profile-strays-* quarantine backups under $DSH_HOME/backups.
prune_profile_strays() {
  local keep_n=5 i=0 d
  [ -d "$DSH_HOME/backups" ] || return 0
  while IFS= read -r d; do
    [ -e "$d" ] || continue
    i=$((i + 1))
    [ "$i" -le "$keep_n" ] && continue
    rm -rf -- "$d" 2>/dev/null || warn "could not prune profile-strays backup $d"
  done < <(ls -1dt "$DSH_HOME/backups"/profile-strays-* 2>/dev/null)
  return 0
}

quarantine_profile_package_strays() { # shipped-profile live-profile
  local shipped="$1" live="$2" pkg rel dest backup_root ts
  [ -d "$shipped/packages" ] && [ -d "$live/packages" ] || return 0
  ts="$(date +%Y%m%d-%H%M%S)"
  backup_root="$DSH_HOME/backups/profile-strays-$ts"
  local restore_manifest="$backup_root/restore.tsv" moved=0
  for pkg in "$shipped/packages"/*/; do
    [ -d "$pkg" ] || continue
    pkg="${pkg%/}"; pkg="${pkg##*/}"
    [ -d "$live/packages/$pkg" ] || continue
    while IFS= read -r -d '' rel; do
      rel="${rel#./}"
      case "$rel" in
        node_modules|node_modules/*|*/node_modules|*/node_modules/*) continue;;
        .git|.git/*) continue;;
      esac
      case "$(basename "$rel")" in
        *.dsh-shipped-*|*.user-*) continue;;
      esac
      if [ -e "$shipped/packages/$pkg/$rel" ] || [ -L "$shipped/packages/$pkg/$rel" ]; then
        continue
      fi
      dest="$backup_root/packages/$pkg/$rel"
      mkdir -p "$(dirname "$dest")" 2>/dev/null || continue
      if mv "$live/packages/$pkg/$rel" "$dest" 2>/dev/null; then
        printf '%s\t%s\n' "$live/packages/$pkg/$rel" "$dest" >> "$restore_manifest" 2>/dev/null || true
        moved=$((moved + 1))
        warn "profile refresh: quarantined stray file packages/$pkg/$rel (not shipped by this release) -> $dest"
      else
        warn "profile refresh: could not quarantine stray file packages/$pkg/$rel; verification may still see it"
      fi
    done < <( cd "$live/packages/$pkg" 2>/dev/null && find . -mindepth 1 \( -type f -o -type l \) -print0 )
  done
  if [ "$moved" -gt 0 ]; then
    # Only a pre-switch failure must undo this; a successful update keeps the
    # strays in backups. restore_pre_switch consumes this on failure.
    PROFILE_STRAYS_BACKUP="$backup_root"
  fi
  prune_profile_strays
  return 0
}

seed_file_once() { # src dst
  local src="$1" dst="$2"
  [ -f "$src" ] || return 0
  [ -f "$dst" ] && return 0
  mkdir -p "$(dirname "$dst")" 2>/dev/null || return 0
  if cp -p "$src" "$dst" 2>/dev/null; then log "seeded $dst"; fi
  return 0
}

seed_dir_once() { # src-dir dst-dir
  local src="$1" dst="$2" rel
  [ -d "$src" ] || return 0
  while IFS= read -r -d '' rel; do
    rel="${rel#./}"
    seed_file_once "$src/$rel" "$dst/$rel"
  done < <( cd "$src" && find . -type f -print0 )
  return 0
}

# Record for one seeded file: the shipped copy this record refers to and the
# live file's content when the installer last handled it.
write_seed_record() { # stamp shipped-hash live-hash
  printf '%s\n%s\n' "$2" "$3" > "$1" 2>/dev/null || true
  return 0
}

# The profile's fish function and completions are seeded into the user's fish
# config on first install and refreshed on every later install/update when the
# shipped content changed. The `.dsh-seeded` sidecar records the shipped hash
# and the live hash from the last handling: a live copy byte-identical to the
# recorded shipped copy is replaced; a copy with no record (a pre-refresh
# install) or a locally edited copy is kept byte-identical, with the updated
# shipped copy parked beside it and one warning naming both locations. Never
# fails the caller.
refresh_seeded_fish() { # src dst rel(relative to the profile root)
  local src="$1" dst="$2" rel="$3"
  [ -f "$src" ] || return 0
  local stamp="$dst.dsh-seeded" want have last_shipped="" last_live="" backup ts profile_copy
  want="$(sha256_of "$src" 2>/dev/null || true)"
  if [ -z "$want" ]; then
    # No digest tool on this host: fall back to the old seed-only behavior.
    seed_file_once "$src" "$dst"
    return 0
  fi
  if [ -f "$stamp" ]; then
    last_shipped="$(sed -n '1p' "$stamp" 2>/dev/null || true)"
    last_live="$(sed -n '2p' "$stamp" 2>/dev/null || true)"
  fi
  if [ ! -f "$dst" ]; then
    mkdir -p "$(dirname "$dst")" 2>/dev/null || return 0
    cp -p "$src" "$dst" 2>/dev/null || return 0
    write_seed_record "$stamp" "$want" "$want"
    log "seeded $dst"
    return 0
  fi
  have="$(sha256_of "$dst" 2>/dev/null || true)"
  if [ "$have" = "$want" ]; then
    # Already current; keep the record pointing at the shipped copy.
    write_seed_record "$stamp" "$want" "$have"
    return 0
  fi
  if [ -n "$have" ] && [ "$have" = "$last_shipped" ]; then
    if cp -p "$src" "$dst" 2>/dev/null; then
      write_seed_record "$stamp" "$want" "$want"
      log "refreshed $dst ($rel changed)"
    fi
    return 0
  fi
  if [ "$have" = "$last_live" ] && [ "$want" = "$last_shipped" ]; then
    # The same local edit was kept against the same shipped copy; the notice
    # already fired for it.
    return 0
  fi
  # Operator drift: keep the live file, park the updated shipped copy beside
  # it, and tell the operator where both copies are.
  ts="$(date +%Y%m%d-%H%M%S)"
  backup="$dst.dsh-shipped-$ts"
  [ -e "$backup" ] && backup="$backup-$$"
  if [ -n "${PROFILE_DIR:-}" ]; then profile_copy="$PROFILE_DIR/$rel"; else profile_copy="$src"; fi
  if cp -p "$src" "$backup" 2>/dev/null; then
    warn "$dst has local edits and was kept; the updated $rel is at $backup and lives in the profile tree at $profile_copy — merge it or remove $dst to re-seed"
  else
    warn "$dst has local edits and was kept; the updated $rel lives in the profile tree at $profile_copy — merge it or remove $dst to re-seed"
  fi
  write_seed_record "$stamp" "$want" "$have"
  return 0
}

seed_profile_home() { # stage [mode]
  local stage="$1" mode="${2:-seed}" fish_dir="${XDG_CONFIG_HOME:-$HOME/.config}/fish"
  # Shipped fresh settings are imported once per home (the Host renames
  # settings.yaml to settings.yaml.imported), so never seed them on update or
  # over a home whose settings were already imported.
  if [ "$mode" != refresh ] && [ ! -f "$DSH_HOME/settings.yaml" ] && [ ! -f "$DSH_HOME/settings.yaml.imported" ]; then
    seed_file_once "$stage/fresh-settings.yaml" "$DSH_HOME/settings.yaml"
  fi
  # The legacy directory presets ($DSH_HOME/.agent-presets) are retired: agent
  # presets are declarative bundles now and the shipped profile's presets/ tree
  # is not read at runtime, so nothing is seeded there.
  # Shipped skills stay in the profile skills/ dir, which every preset mounts;
  # $DSH_HOME/skills holds only operator-created skills.
  seed_dir_once "$stage/skins" "$DSH_HOME/skins"
  seed_file_once "$stage/skin-center-active.json" "$DSH_HOME/skin-center-active.json"
  if [ -d "$fish_dir" ]; then
    refresh_seeded_fish "$stage/fish/ds.fish" "$fish_dir/functions/ds.fish" "fish/ds.fish"
    refresh_seeded_fish "$stage/fish/completions/ds.fish" "$fish_dir/completions/ds.fish" "fish/completions/ds.fish"
  fi
  return 0
}

# ── Additive profile refresh (update) ───────────────────────────────────────
# Operator-state rows/sections pinned by profile/web/scripts/verify-profile-template.mjs
# and profile/web/packages/enpoi-capabilities/tests/profile-patch.spec.ts. The
# merge below never introduces them into a live document, even when a
# compromised shipped template carries them.
PROFILE_PATCH_OPERATOR_ROWS="agent-default-model llm-pi-ai ui-settings-general ui-settings-models ui-theme"
# Shipped row ids removed from the fork; the additive merge and shipped-default
# upgrade must never resurrect them even if an upstream template reintroduces
# the row. Keep in sync with fork-removals.json.
PROFILE_PATCH_REMOVED_ROWS="tool-workflow"
PROFILE_PATCH_OPERATOR_SECTIONS="capabilities mcpServers mcpStatus personas roles councils chains catalogRules uiPreferences permissions whiteboard board toolGroups"

# Upgrade shipped defaults that the operator never edited, before the additive
# merge runs. A row/section counts as untouched only when its current bytes
# match the shipped default this installer recorded on the previous run
# (`.shipped-defaults.json`) or, for an install that predates that record, the
# shipped profile of the version being replaced. Those rows take the new
# shipped bytes; an edited row keeps the operator's bytes and its new shipped
# default is only recorded as the next baseline. Operator-state rows/sections
# are never considered. Without a baseline the live document is left untouched,
# which preserves the old behaviour for an unverifiable file. Never fails the
# update.
upgrade_profile_shipped_defaults() { # shipped live baseline [previous-shipped]
  local shipped="$1" live="$2" baseline="$3" previous="${4:-}"
  local node_bin="${NODE:-}"
  [ -n "$node_bin" ] || node_bin="$(command -v node 2>/dev/null || true)"
  [ -n "$node_bin" ] || { log "shipped defaults: no Node.js; live rows left untouched"; return 0; }
  [ -s "$shipped" ] && [ -s "$live" ] || return 0
  local program out rc
  program="$(mktemp)" || return 0
  cat > "$program" <<'NODE_DEFAULTS'
const fs = require('fs')
const crypto = require('crypto')
const [shippedPath, livePath, baselinePath, previousPath] = process.argv.slice(2)
const OPERATOR_ROWS = new Set('agent-default-model llm-pi-ai ui-settings-general ui-settings-models ui-theme'.split(' '))
const OPERATOR_SECTIONS = new Set(
  'capabilities mcpServers mcpStatus personas roles councils chains catalogRules uiPreferences permissions whiteboard toolGroups'.split(' '),
)
// Shipped rows removed from the fork must never be resurrected by a merge.
const REMOVED_ROWS = new Set('tool-workflow'.split(' '))
const removedRow = (lines) => {
  const first = lines[0] ?? ''
  const id = /^-\s+id:\s*(\S+)/.exec(first.trimStart())
  if (id !== null && REMOVED_ROWS.has(id[1])) return true
  return lines.some(line => /^\s*name:\s*['"]?@deepseek-ai\/dsh-tool-workflow['"]?\s*$/.test(line))
}
const read = (path) => {
  if (!path) return null
  try { return fs.readFileSync(path, 'utf8') } catch { return null }
}
const trivia = (line) => /^\s*$/.test(line) || /^\s*#/.test(line)
const contentLength = (lines) => {
  let end = lines.length
  while (end > 0 && trivia(lines[end - 1])) end -= 1
  return end
}
const digest = (lines) => crypto.createHash('sha256')
  .update(lines.slice(0, contentLength(lines)).join('\n')).digest('hex')
const indentOf = (line) => /^[ ]*/.exec(line)[0].length
// A block scalar (`prefix: |-`, `suffix: >-`) is one leaf value: its body must
// never be parsed as child fields, even when prompt text lines up with an
// indentation that would otherwise look structural.
const blockScalar = (line) => /:\s*[|>][+-]?\s*$/.test(line)
const entryStart = (line) => {
  const text = line.trimStart()
  return /^-(?:\s|$)/.test(text) || /^[A-Za-z0-9_@./-]+:/.test(text)
}

function entryKey(lines, index) {
  const first = lines[0] ?? ''
  const text = first.trimStart()
  const id = /^-\s+id:\s*(\S+)/.exec(text)
  if (id !== null) return `id:${id[1]}`
  if (/^-\s+insert:/.test(text)) {
    const childIndent = indentOf(first) + 2
    for (let i = 1; i < lines.length; i += 1) {
      if (indentOf(lines[i]) !== childIndent) continue
      const nested = /^-\s+id:\s*(\S+)/.exec(lines[i].trimStart())
      if (nested !== null) return `insert:${nested[1]}`
    }
    return `insert:#${index}`
  }
  const key = /^([A-Za-z0-9_@./-]+):/.exec(text)
  if (key !== null) return `key:${key[1]}`
  return `scalar:#${index}`
}

/**
 * Split one block (header line plus body) into its direct children at the next
 * indentation level. Entry lines keep their exact bytes; trailing trivia of the
 * last entry moves to `tail` so a newly shipped child can be inserted before it.
 */
function splitChildren(lines) {
  const header = lines[0] ?? ''
  const childIndent = indentOf(header) + 2
  const prefix = []
  const entries = []
  let current = null
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (trivia(line)) {
      if (current === null) prefix.push(line)
      else current.lines.push(line)
      continue
    }
    if (indentOf(line) === childIndent && entryStart(line)) {
      if (current !== null) entries.push(current)
      current = { key: '', lines: [line] }
    } else if (current !== null) current.lines.push(line)
    else prefix.push(line)
  }
  if (current !== null) entries.push(current)
  entries.forEach((entry, index) => { entry.key = entryKey(entry.lines, index) })
  let tail = []
  if (entries.length > 0) {
    const last = entries[entries.length - 1]
    let keep = last.lines.length
    while (keep > 1 && trivia(last.lines[keep - 1])) keep -= 1
    if (keep < last.lines.length) {
      tail = last.lines.slice(keep)
      last.lines = last.lines.slice(0, keep)
    }
  }
  return { header, prefix, entries, tail }
}

function childInfo(lines) {
  if (blockScalar(lines[0] ?? '')) return { structural: false, split: null }
  const split = splitChildren(lines)
  return { structural: split.entries.length > 0, split }
}

/** Remove fork-removed shipped rows anywhere in a shipped node tree. */
function stripRemoved(lines) {
  const info = childInfo(lines)
  if (!info.structural) return { lines, changed: false }
  let changed = false
  const kept = []
  for (const child of info.split.entries) {
    if (removedRow(child.lines)) {
      console.log(`skipped removed row ${child.key}`)
      changed = true
      continue
    }
    const cleaned = stripRemoved(child.lines)
    if (cleaned.changed) changed = true
    kept.push(...cleaned.lines)
  }
  if (!changed) return { lines, changed: false }
  return { lines: [info.split.header, ...info.split.prefix, ...kept, ...info.split.tail], changed: true }
}

/** Record a fingerprint for every node and nested field of one shipped unit. */
function collectHashes(key, lines, out) {
  out[key] = digest(lines)
  const info = childInfo(lines)
  if (!info.structural) return
  for (const child of info.split.entries) collectHashes(`${key}>${child.key}`, child.lines, out)
}

/**
 * Shift one shipped child block so it lands at the target container's child
 * indentation. A shipped default can live at a different absolute depth than
 * its live counterpart (a preset shipped inside `- insert:` is four columns
 * deeper than the same preset as a top-level live row), so raw child bytes
 * cannot be inserted as-is: doing that produced the 1.137 overlay crash
 * ("All mapping items must start at the same column"). Every non-blank line
 * moves by the same column delta, which keeps comments, block scalars, `!!js`
 * folded scalars, and nested sequence items internally consistent. `delta`
 * can be negative (the live container is shallower than the shipped one).
 */
function reindentChild(lines, delta) {
  if (delta === 0) return lines
  return lines.map((line) => {
    if (/^\s*$/.test(line)) return line
    if (delta > 0) return `${' '.repeat(delta)}${line}`
    const strip = Math.min(-delta, indentOf(line))
    return line.slice(strip)
  })
}

/**
 * Three-way merge of one hierarchical node. The baseline is a fingerprint map
 * (`baseHashes`), so an edited field can keep its bytes while untouched sibling
 * fields and newly shipped nested rows still arrive. Where both sides changed a
 * leaf, the operator's bytes win and the conflict is logged.
 */
function mergeNode(oursLines, rawTheirsLines, key, baseHashes, hasBaseline) {
  const theirsLines = stripRemoved(rawTheirsLines).lines
  const oursHash = digest(oursLines)
  const theirsHash = digest(theirsLines)
  const baseHash = baseHashes[key]
  // Every return value must be at *our* node's absolute indentation, because it
  // is spliced into the live document. A shipped node can sit at a different
  // depth (a preset shipped inside `- insert:` is four columns deeper than the
  // same preset as a top-level live row), so adopting shipped bytes verbatim
  // would corrupt the overlay exactly like the insert path did.
  const nodeShift = indentOf(oursLines[0] ?? '') - indentOf(theirsLines[0] ?? '')
  if (baseHash !== undefined) {
    if (oursHash === baseHash) return reindentChild(theirsLines, nodeShift)
    if (theirsHash === baseHash) return oursLines
  } else if (!hasBaseline) {
    // No recorded/previous shipped tree: keep every differing byte, the
    // pre-existing behaviour for an unverifiable document.
    return oursLines
  }
  const ourInfo = childInfo(oursLines)
  const theirInfo = childInfo(theirsLines)
  if (!ourInfo.structural || !theirInfo.structural) {
    if (theirsHash !== oursHash && (baseHash === undefined || theirsHash !== baseHash)) {
      console.log(`conflict ${key}: kept operator bytes`)
    }
    return oursLines
  }
  const our = ourInfo.split
  const their = theirInfo.split
  const theirByKey = new Map(their.entries.map(entry => [entry.key, entry]))
  const ourKeys = new Set(our.entries.map(entry => entry.key))
  // Child indentation of each side's container. A sequence item header
  // (`- id: x`) and a mapping key header (`config:`) both put their children
  // two columns deeper, so this one rule covers rows, keys, and scalars.
  const ourChildIndent = indentOf(our.header) + 2
  const theirChildIndent = indentOf(their.header) + 2
  const shift = ourChildIndent - theirChildIndent
  const out = [our.header, ...our.prefix]
  for (const child of our.entries) {
    const peer = theirByKey.get(child.key)
    if (peer === undefined) {
      out.push(...child.lines)
      continue
    }
    out.push(...mergeNode(child.lines, peer.lines, `${key}>${child.key}`, baseHashes, hasBaseline))
  }
  for (const child of their.entries) {
    if (ourKeys.has(child.key)) continue
    if (removedRow(child.lines)) {
      console.log(`skipped removed row ${key}>${child.key}`)
      continue
    }
    const childKey = `${key}>${child.key}`
    if (baseHashes[childKey] !== undefined) {
      // The operator removed this shipped node; never resurrect it.
      console.log(`kept operator removal ${childKey}`)
      continue
    }
    if (!hasBaseline) continue
    // No leading blank line (the old behaviour injected one before every
    // insertion) and no raw bytes: re-indent to the live container.
    out.push(...reindentChild(child.lines, shift))
    console.log(`added ${childKey}`)
  }
  out.push(...our.tail)
  return out
}

function writeAtomic(path, text) {
  const tmp = `${path}.tmp.${process.pid}.${Date.now()}`
  try {
    fs.writeFileSync(tmp, text)
    fs.renameSync(tmp, path)
  } finally {
    try { fs.unlinkSync(tmp) } catch { /* already renamed */ }
  }
}

function parseUnits(text) {
  const lines = text.split('\n')
  const units = []
  let i = 0
  while (i < lines.length) {
    if (!/^- /.test(lines[i])) { i += 1; continue }
    let end = i + 1
    while (end < lines.length && !/^- /.test(lines[end])) end += 1
    const id = /^- id:\s*(\S+)/.exec(lines[i])
    if (id !== null) {
      units.push({ key: `row:${id[1]}`, start: i, lines: lines.slice(i, end) })
    } else if (/^- insert:\s*$/.test(lines[i])) {
      let j = i + 1
      while (j < end) {
        const nested = /^    - id:\s*(\S+)/.exec(lines[j])
        if (nested === null) { j += 1; continue }
        let nestedEnd = j + 1
        while (nestedEnd < end && !/^    - id:/.test(lines[nestedEnd])) nestedEnd += 1
        units.push({ key: `row:${nested[1]}`, start: j, lines: lines.slice(j, nestedEnd) })
        j = nestedEnd
      }
    }
    i = end
  }
  const orchestration = lines.findIndex(line => /^- id:\s*enpoi-orchestration\s*$/.test(line))
  if (orchestration >= 0) {
    let orchestrationEnd = orchestration + 1
    while (orchestrationEnd < lines.length && !/^- /.test(lines[orchestrationEnd])) orchestrationEnd += 1
    let j = orchestration + 1
    while (j < orchestrationEnd) {
      const key = /^    ([A-Za-z0-9_@./-]+):/.exec(lines[j])
      if (key === null) { j += 1; continue }
      let sectionEnd = j + 1
      while (sectionEnd < orchestrationEnd
        && !/^    [A-Za-z0-9_@./-]+:/.test(lines[sectionEnd])
        && !/^  [A-Za-z0-9_@./-]+:/.test(lines[sectionEnd])) sectionEnd += 1
      units.push({ key: `section:${key[1]}`, start: j, lines: lines.slice(j, sectionEnd) })
      j = sectionEnd
    }
  }
  return { lines, units }
}

const shippedText = read(shippedPath)
const liveText = read(livePath)
if (shippedText === null || liveText === null) process.exit(0)
const shipped = parseUnits(shippedText)
// An empty or structurally unusable shipped document must never replace the
// recorded baseline with an empty map: the next update would lose the ability
// to tell an operator edit from a shipped default.
if (shipped.units.length === 0) {
  console.error('shipped template parsed to no entries; baseline and live rows left untouched')
  process.exit(3)
}
const live = parseUnits(liveText)
const previousText = read(previousPath)
const previous = previousText === null ? null : parseUnits(previousText)
const liveByKey = new Map(live.units.map(unit => [unit.key, unit]))
const previousByKey = new Map((previous === null ? [] : previous.units).map(unit => [unit.key, unit]))
let recorded = {}
try {
  const parsed = JSON.parse(read(baselinePath) ?? '{}')
  if (parsed !== null && typeof parsed === 'object' && parsed.entries !== null
    && typeof parsed.entries === 'object') recorded = parsed.entries
} catch { recorded = {} }
const next = {}
const replacements = []
for (const unit of shipped.units) {
  if (unit.key === 'row:enpoi-orchestration') continue
  const separator = unit.key.indexOf(':')
  const kind = unit.key.slice(0, separator)
  const name = unit.key.slice(separator + 1)
  if (kind === 'row' && OPERATOR_ROWS.has(name)) continue
  if (kind === 'section' && OPERATOR_SECTIONS.has(name)) continue
  // The baseline is the shipped default the operator last saw: the previous
  // installed version tree when present (first update after this rule), else
  // the fingerprints recorded on the last successful run.
  const baseHashes = {}
  if (previousByKey.has(unit.key)) collectHashes(unit.key, previousByKey.get(unit.key).lines, baseHashes)
  for (const [recordedKey, hash] of Object.entries(recorded)) {
    if (recordedKey === unit.key || recordedKey.startsWith(`${unit.key}>`)) baseHashes[recordedKey] = hash
  }
  const hasBaseline = Object.keys(baseHashes).length > 0
  const unitLines = stripRemoved(unit.lines).lines
  collectHashes(unit.key, unitLines, next)
  if (!liveByKey.has(unit.key)) continue
  const liveUnit = liveByKey.get(unit.key)
  const merged = mergeNode(liveUnit.lines, unitLines, unit.key, baseHashes, hasBaseline)
  const mergedLines = merged.slice(0, contentLength(merged))
  const liveLines = liveUnit.lines.slice(0, contentLength(liveUnit.lines))
  if (mergedLines.join('\n') !== liveLines.join('\n')) {
    replacements.push({ unit: liveUnit, length: contentLength(liveUnit.lines), lines: mergedLines })
  }
}
if (replacements.length > 0) {
  const lines = [...live.lines]
  for (const replacement of replacements.sort((left, right) => right.unit.start - left.unit.start)) {
    lines.splice(replacement.unit.start, replacement.length, ...replacement.lines)
  }
  writeAtomic(livePath, lines.join('\n'))
}
writeAtomic(baselinePath, `${JSON.stringify({ version: 1, entries: next }, null, 2)}\n`)
for (const replacement of replacements) console.log(`upgraded ${replacement.unit.key}`)
NODE_DEFAULTS
  out="$("$node_bin" "$program" "$shipped" "$live" "$baseline" "$previous" 2>&1)"; rc=$?
  rm -f "$program"
  if [ "$rc" != 0 ]; then
    warn "shipped defaults: upgrade pre-pass failed (exit $rc); live rows left untouched${out:+: $out}"
    return 0
  fi
  if [ -n "$out" ]; then
    while IFS= read -r line; do log "shipped defaults: $line"; done <<< "$out"
  fi
  return 0
}

# Parse a merged profile overlay with the Host's YAML dialect and verify that
# every unit this merge inserted is semantically identical to its shipped
# source. The 1.137 regression shipped a merge that produced an unparsable
# overlay (wrong insertion indentation), so this runs before the merged file is
# accepted: on a parse error or drift the caller restores the pre-merge bytes
# and the update continues. Returns 0 verified, 1 unsafe, 2 no parser available
# (skip, never guess). The parser is the same `yaml` package and `!!js` custom
# tag the Host uses (`parseEntryYaml`), resolved from the installed tree; a
# pure-`js-yaml` fallback keeps the structural check when the vendored copy is
# absent.
validate_profile_patch() { # merged pre shipped
  local merged="$1" pre="$2" shipped="$3"
  local node_bin="${NODE:-}" harness="${HARNESS:-${PREFIX:-}}" program out rc
  [ -n "$node_bin" ] || node_bin="$(command -v node 2>/dev/null || true)"
  [ -n "$node_bin" ] || return 2
  [ -s "$merged" ] && [ -s "$shipped" ] || return 2
  program="$(mktemp)" || return 2
  cat > "$program" <<'NODE_VALIDATE'
const fs = require('fs')
const path = require('path')

function loadYaml(hint) {
  const roots = [process.env.DSH_VALIDATE_ROOT, hint, process.cwd()].filter(Boolean)
  const candidates = []
  for (const root of roots) {
    candidates.push(path.join(root, 'vendor', 'include', 'node_modules', 'yaml'))
    candidates.push(path.join(root, 'node_modules', 'yaml'))
    try {
      for (const name of fs.readdirSync(path.join(root, 'node_modules', '.pnpm'))) {
        if (/^yaml@/.test(name)) candidates.push(path.join(root, 'node_modules', '.pnpm', name, 'node_modules', 'yaml'))
      }
    } catch { /* no pnpm store under this root */ }
  }
  if (process.env.DSH_YAML_MODULE) candidates.push(process.env.DSH_YAML_MODULE)
  for (const candidate of candidates) {
    try { return require(candidate) } catch { /* try the next candidate */ }
  }
  return null
}

function loadJsYaml(hint) {
  const roots = [process.env.DSH_VALIDATE_ROOT, hint, process.cwd()].filter(Boolean)
  for (const root of roots) {
    try { return require(path.join(root, 'node_modules', 'js-yaml')) } catch { /* try the next root */ }
  }
  try { return require('js-yaml') } catch { return null }
}

// Same custom tag as vendor/include (parseEntryYaml): `!!js` stays data.
const JsExpr = {
  tag: 'tag:yaml.org,2002:js',
  identify: (value) => value !== null && typeof value === 'object' && typeof value.__jsExpr === 'string',
  resolve: (source) => ({ __jsExpr: source }),
}

function makeParser(hint) {
  const yaml = loadYaml(hint)
  if (yaml !== null) {
    return (text, name) => {
      const doc = yaml.parseDocument(text, { schema: 'core', customTags: [JsExpr] })
      const errors = [...doc.errors, ...doc.warnings]
      if (errors.length > 0) throw errors[0]
      return doc.contents === null ? undefined : doc.toJS()
    }
  }
  const jsyaml = loadJsYaml(hint)
  if (jsyaml === null) return null
  const jsType = new jsyaml.Type('tag:yaml.org,2002:js', { kind: 'scalar', resolve: () => true })
  const schema = jsyaml.CORE_SCHEMA.extend([jsType])
  return (text, name) => jsyaml.load(text, { schema, filename: name })
}

function collect(node, at, map) {
  if (Array.isArray(node)) {
    for (let index = 0; index < node.length; index += 1) {
      const item = node[index]
      // An `- insert:` wrapper is structural: skip its key so a preset shipped
      // inside an insert block and the same preset as a top-level live row
      // share one normalized path.
      if (item !== null && typeof item === 'object' && typeof item.id !== 'string'
        && Object.keys(item).length === 1 && 'insert' in item) {
        collect(item, at, map)
        continue
      }
      const id = item !== null && typeof item === 'object' && typeof item.id === 'string' ? item.id : null
      collect(item, `${at}[${id === null ? String(index) : `id:${id}`}]`, map)
    }
    return
  }
  if (node !== null && typeof node === 'object') {
    map.set(at, node)
    for (const key of Object.keys(node)) {
      if (key === 'insert') { collect(node[key], at, map); continue }
      collect(node[key], `${at}/${key}`, map)
    }
    return
  }
  map.set(at, node)
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = stable(value[key])
    return out
  }
  return value
}

const [mergedPath, prePath, shippedPath, hint] = process.argv.slice(2)
const parse = makeParser(hint)
if (parse === null) process.exit(2)
const read = (file) => fs.readFileSync(file, 'utf8')

let merged
try {
  merged = parse(read(mergedPath), mergedPath)
} catch (error) {
  console.error(`merged overlay does not parse: ${error && error.message ? error.message : String(error)}`)
  process.exit(1)
}

let shipped
try {
  shipped = parse(read(shippedPath), shippedPath)
} catch {
  // The shipped template itself failed to parse; the merged document did
  // parse, so accept it rather than reverting to an older file.
  process.exit(0)
}

let pre
try {
  pre = parse(read(prePath), prePath)
} catch {
  // The pre-merge file was already unparsable: the merge cannot make it worse,
  // and the merged parse above is the only meaningful gate.
  process.exit(0)
}

const postMap = new Map()
const preMap = new Map()
const shippedMap = new Map()
collect(merged, '', postMap)
collect(pre, '', preMap)
collect(shipped, '', shippedMap)
for (const [at, node] of postMap) {
  if (preMap.has(at)) continue
  const source = shippedMap.get(at)
  if (source === undefined) {
    console.error(`merged overlay inserted ${at || '<root>'}, which the shipped template does not carry`)
    process.exit(1)
  }
  if (JSON.stringify(stable(node)) !== JSON.stringify(stable(source))) {
    console.error(`merged overlay changed the inserted unit ${at}`)
    process.exit(1)
  }
}
process.exit(0)
NODE_VALIDATE
  out="$("$node_bin" "$program" "$merged" "$pre" "$shipped" "$harness" 2>&1)"; rc=$?
  rm -f "$program"
  if [ "$rc" = 0 ]; then return 0; fi
  if [ "$rc" = 2 ]; then
    warn "profile patch merge: no Host YAML parser found; parse verification skipped"
    return 0
  fi
  warn "profile patch merge: unsafe merge rejected — ${out:-the merged overlay failed verification}"
  return 1
}

# Force a shipped "retired capabilities" list to remain off in the live profile
# overlay on every update. The additive patch merge never modifies an existing
# live row, so an operator who updates from a release that still composed Office
# would otherwise keep the old enabled `skill-office`/`office-kit` rows. This
# pass is data-driven: `retired-capabilities.txt` next to the shipped patch is a
# plain id list (comments allowed). For each matching TOP-LEVEL row it replaces
# any existing `disabled:` with `disabled: true`; a row that is absent needs no
# change (the shipped template appends it disabled). Parse doubt leaves the
# live file untouched.
retire_profile_patch_rows() { # shipped_dir live
  local shipped_dir="$1" live="$2" list="$1/retired-capabilities.txt" tmp
  [ -s "$live" ] || return 0
  [ -s "$list" ] || { log "profile retirement: no retired-capabilities.txt; skipping"; return 0; }
  tmp="$live.retire-$$"
  awk -v list="$list" '
    BEGIN {
      while ((getline raw < list) > 0) {
        sub(/#.*/, "", raw)
        gsub(/^[ \t]+|[ \t]+$/, "", raw)
        if (raw != "") retired[raw] = 1
      }
    }
    {
      if ($0 ~ /^- id:[ \t]*[^ \t]/) {
        id = $0
        sub(/^- id:[ \t]*/, "", id)
        sub(/[ \t].*$/, "", id)
        retiring = (id in retired)
        if (retiring) { changed[id] = 1; print "- id: " id; print "  disabled: true"; next }
        print
        next
      }
      if ($0 ~ /^- /) { retiring = 0; print; next }
      if (retiring && $0 ~ /^  disabled:/) next
      print
    }
    END { for (id in changed) print id > "/dev/stderr" }
  ' "$live" > "$tmp" 2> "$tmp.ids"
  local rc=$?
  if [ "$rc" != 0 ] || [ ! -s "$tmp" ]; then
    rm -f "$tmp" "$tmp.ids"
    warn "profile retirement: could not rewrite $live; left untouched"
    return 0
  fi
  if cmp -s "$live" "$tmp"; then
    rm -f "$tmp" "$tmp.ids"
    return 0
  fi
  local backup="$live.backup-retire-$(date +%Y%m%d-%H%M%S)"
  if ! cp -p "$live" "$backup" 2>/dev/null; then
    rm -f "$tmp" "$tmp.ids"
    warn "profile retirement: could not back up $live; left untouched"
    return 0
  fi
  if ! mv "$tmp" "$live" 2>/dev/null; then
    rm -f "$tmp" "$tmp.ids"
    warn "profile retirement: could not write $live (backup: $backup)"
    return 0
  fi
  local ids
  ids="$(tr '\n' ' ' < "$tmp.ids")"
  rm -f "$tmp.ids"
  log "profile retirement: disabled ${ids:-retired capability rows} in $(basename "$live") (backup: $backup)"
  return 0
}

# Additive-only merge of the shipped profile patch into the live document.
# Shipped top-level rows and shipped sections of the orchestration row that the
# live file lacks are appended. A shipped default that was upgraded by
# `upgrade_profile_shipped_defaults` is already live; every other existing live
# row is never modified or removed here. A top-of-file `# dsh-ignore: id1, id2`
# comment opts those shipped ids out, like a live `disabled: true` row. Any
# parse doubt leaves the live file byte-identical and warns. The function
# returns 0 in every outcome — a failed merge never fails an update — and a
# successful merge keeps a timestamped backup next to the live file.
merge_profile_patch() { # shipped live
  local shipped="$1" live="$2" tmp="$2.merge-$$" summary="$2.merge-$$.summary" rc added_n=0 backup ts
  local pre="$2.merge-pre-$$" baseline_pre="$2.merge-baseline-$$" verify
  if [ ! -s "$shipped" ]; then
    warn "profile patch merge: shipped template is missing ($shipped); live patch left untouched"
    return 0
  fi
  if [ ! -s "$live" ]; then
    warn "profile patch merge: live patch is missing ($live); left untouched"
    return 0
  fi
  local defaults_record="${SHIPPED_DEFAULTS_FILE:-$(dirname "$live")/.shipped-defaults.json}"
  local previous_shipped="${PREVIOUS_SHIPPED_PATCH:-}"
  # Snapshot the true pre-merge bytes (the upgrade pass below writes in place)
  # so the safety net can always restore a parsable overlay.
  cp -p "$live" "$pre" 2>/dev/null || pre=""
  [ -n "$pre" ] && [ -f "$defaults_record" ] && cp -p "$defaults_record" "$baseline_pre" 2>/dev/null || true
  upgrade_profile_shipped_defaults "$shipped" "$live" "$defaults_record" "$previous_shipped"
  restore_failed_merge() { # verify-rc
    if [ -n "$pre" ] && [ -f "$pre" ]; then cp -p "$pre" "$live" 2>/dev/null || true; fi
    if [ -f "$baseline_pre" ]; then cp -p "$baseline_pre" "$defaults_record" 2>/dev/null || true; fi
    rm -f "$tmp" "$summary" "$pre" "$baseline_pre"
    warn "profile patch merge: restored the pre-merge overlay $live (the merge output failed validation)"
    return 0
  }
  awk -v o_rows="$PROFILE_PATCH_OPERATOR_ROWS" -v o_sections="$PROFILE_PATCH_OPERATOR_SECTIONS" -v removed_rows="$PROFILE_PATCH_REMOVED_ROWS" '
function trimid(s) { sub(/^[[:space:]]*- id:[[:space:]]*/, "", s); sub(/[[:space:]]+$/, "", s); return s }
function blockend(from, to,   e) {
  # Trailing blank lines and comments belong to the next entry preamble; keep
  # them out of an appended copy.
  e = to
  while (e > from && (s[e] ~ /^[[:space:]]*$/ || s[e] ~ /^[[:space:]]*#/)) e--
  return e
}
NR == FNR {
  sn++; s[sn] = $0
  if ($0 ~ /^- /) { snb++; sb[snb] = sn }
  next
}
{ ln++; l[ln] = $0 }
END {
  if (snb == 0) { print "shipped template carries no top-level entries" > "/dev/stderr"; exit 1 }
  n = split(o_rows, a, " "); for (i = 1; i <= n; i++) if (a[i] != "") operator_row[a[i]] = 1
  n = split(o_sections, a, " "); for (i = 1; i <= n; i++) if (a[i] != "") operator_section[a[i]] = 1
  n = split(removed_rows, a, " "); for (i = 1; i <= n; i++) if (a[i] != "") removed_row[a[i]] = 1
  sb[snb + 1] = sn + 1
  lnb = 0
  for (i = 1; i <= ln; i++) if (l[i] ~ /^- /) { lnb++; lb[lnb] = i }
  lb[lnb + 1] = ln + 1
  firstblock = (lnb > 0) ? lb[1] : ln + 1
  for (i = 1; i < firstblock; i++) {
    if (l[i] !~ /^[[:space:]]*$/ && l[i] !~ /^[[:space:]]*#/) { print "live patch has unrecognized content before the first entry" > "/dev/stderr"; exit 1 }
  }
  if (lnb == 0) {
    content = 0
    for (i = 1; i <= ln; i++) if (l[i] !~ /^[[:space:]]*$/ && l[i] !~ /^[[:space:]]*#/) content = 1
    if (content) { print "live patch is not a top-level array of entries" > "/dev/stderr"; exit 1 }
  }
  for (i = 1; i <= ln; i++) {
    # Only root-level rows and direct children of a top-level insert count as
    # live ids: an id nested deep in a row config (customTools and friends)
    # must not mask a shipped top-level row with the same id.
    if (l[i] ~ /^- id:[[:space:]]*[^[:space:]]+/ || l[i] ~ /^    - id:[[:space:]]*[^[:space:]]+/) live_id[trimid(l[i])] = 1
    if (l[i] ~ /^    [A-Za-z0-9_@.\/-]+:/) { k = l[i]; sub(/^[[:space:]]+/, "", k); sub(/:.*/, "", k); live_section[k] = 1 }
  }
  # Operator opt-out: a top-of-file `# dsh-ignore: id1, id2` comment pins those
  # shipped row ids out of the merge, like a live `disabled: true` row.
  for (i = 1; i <= ln; i++) {
    if (l[i] ~ /^[[:space:]]*$/) continue
    if (l[i] !~ /^[[:space:]]*#/) break
    if (l[i] ~ /^[[:space:]]*#[[:space:]]*dsh-ignore:/) {
      ig = l[i]
      sub(/^[[:space:]]*#[[:space:]]*dsh-ignore:[[:space:]]*/, "", ig)
      n = split(ig, igv, ",")
      for (j = 1; j <= n; j++) { gsub(/^[[:space:]]+|[[:space:]]+$/, "", igv[j]); if (igv[j] != "") ignore[igv[j]] = 1 }
    }
  }
  orch_start = 0; orch_end = 0
  for (b = 1; b <= lnb; b++) if (l[lb[b]] ~ /^- id:[[:space:]]*enpoi-orchestration[[:space:]]*$/) { orch_start = lb[b]; orch_end = lb[b + 1] - 1 }
  for (b = 1; b <= snb; b++) {
    first = s[sb[b]]
    if (first ~ /^- id:[[:space:]]*[^[:space:]]+/) {
      id = trimid(first)
      if (id in removed_row) { print "skipped removed row: " id > "/dev/stderr"; continue }
      if (id in operator_row) { print "skipped operator-state row: " id > "/dev/stderr"; continue }
      if (id in ignore) { print "skipped operator opt-out row: " id > "/dev/stderr"; continue }
      if (id in live_id) continue
      if (id in shipped_seen) { print "duplicate shipped row id: " id > "/dev/stderr"; exit 1 }
      shipped_seen[id] = 1
      top_n++; top[++top_c] = ""
      e = blockend(sb[b], sb[b + 1] - 1)
      for (i = sb[b]; i <= e; i++) top[++top_c] = s[i]
      print "added row: " id > "/dev/stderr"
    } else if (first ~ /^- insert:[[:space:]]*$/) {
      nested_n = 0; any_present = 0; missing = 0; skip_block = 0
      delete nested
      for (i = sb[b] + 1; i < sb[b + 1]; i++) {
        if (s[i] ~ /^    - id:[[:space:]]*[^[:space:]]+/) {
          y = trimid(s[i]); nested_n++
          if (y in removed_row) { skip_block = 1; continue }
          if (y in ignore) any_present = 1
          else if (y in live_id) any_present = 1
          else { missing = 1; nested[y] = 1 }
        }
      }
      if (nested_n == 0) { print "unrecognized shipped insert block (no nested row ids)" > "/dev/stderr"; exit 1 }
      if (skip_block) { print "skipped removed insert row in shipped block" > "/dev/stderr"; continue }
      for (y in nested) if (y in operator_row) { print "shipped insert carries operator-state row: " y > "/dev/stderr"; exit 1 }
      if (any_present && missing) { print "shipped insert block is only partially present in the live patch" > "/dev/stderr"; exit 1 }
      if (any_present) continue
      top_n++; top[++top_c] = ""
      e = blockend(sb[b], sb[b + 1] - 1)
      for (i = sb[b]; i <= e; i++) top[++top_c] = s[i]
      for (y in nested) print "added row: " y > "/dev/stderr"
    } else {
      print "unrecognized shipped top-level entry" > "/dev/stderr"; exit 1
    }
  }
  if (orch_start > 0 && ("enpoi-orchestration" in live_id)) {
    s_orch_start = 0; s_orch_end = 0
    for (b = 1; b <= snb; b++) if (s[sb[b]] ~ /^- id:[[:space:]]*enpoi-orchestration[[:space:]]*$/) { s_orch_start = sb[b]; s_orch_end = sb[b + 1] - 1 }
    if (s_orch_start > 0) {
      for (i = s_orch_start + 1; i < s_orch_end; i++) {
        if (s[i] ~ /^    [A-Za-z0-9_@.\/-]+:/) {
          k = s[i]; sub(/^[[:space:]]+/, "", k); sub(/:.*/, "", k)
          if (k in operator_section) continue
          if (k in live_section) continue
          if (k in section_seen) continue
          section_seen[k] = 1
          j = i + 1
          # Include the last line of the row: the scan bound is inclusive, or a
          # section that is last in the row loses its final field (the real
          # 1.137 fixture dropped `name:` from the customTools entry).
          while (j <= s_orch_end && s[j] !~ /^    [A-Za-z0-9_@.\/-]+:/ && s[j] !~ /^  [A-Za-z0-9_@.\/-]+:/) j++
          while (j > i + 1 && (s[j - 1] ~ /^[[:space:]]*$/ || s[j - 1] ~ /^[[:space:]]*#/)) j--
          sec_n++; sec[++sec_c] = ""
          for (m = i; m < j; m++) sec[++sec_c] = s[m]
          print "added section: " k > "/dev/stderr"
          i = j - 1
        }
      }
    }
  }
  if (top_n == 0 && sec_n == 0) exit 2
  for (i = 1; i <= ln; i++) {
    print l[i]
    if (orch_start > 0 && i == orch_end) for (m = 1; m <= sec_c; m++) print sec[m]
  }
  for (m = 1; m <= top_c; m++) print top[m]
  exit 0
}
' "$shipped" "$live" > "$tmp" 2> "$summary"
  rc=$?
  case "$rc" in
    0) :;;
    2)
      rm -f "$tmp"
      while IFS= read -r line; do log "profile patch merge: $line"; done < "$summary"
      rm -f "$summary"
      # The upgrade pass already rewrote the live file in place; prove it still
      # parses before declaring the merge a no-op.
      if [ -n "$pre" ] && [ -f "$pre" ]; then
        validate_profile_patch "$live" "$pre" "$shipped"; verify=$?
        [ "$verify" = 0 ] || restore_failed_merge "$verify"
      fi
      rm -f "$pre" "$baseline_pre"
      log "profile patch merge: live patch already carries every shipped row/section"
      return 0
      ;;
    *)
      rm -f "$tmp"
      warn "profile patch merge: $(head -n 1 "$summary" 2>/dev/null || printf 'cannot parse the documents'); live patch left untouched"
      rm -f "$summary"
      # The upgrade pass may already have written the live file; keep it only
      # when it parses and its insertions match the shipped units.
      if [ -n "$pre" ] && [ -f "$pre" ]; then
        validate_profile_patch "$live" "$pre" "$shipped"; verify=$?
        [ "$verify" = 0 ] || restore_failed_merge "$verify"
      fi
      rm -f "$pre" "$baseline_pre"
      return 0
      ;;
  esac
  added_n="$(grep -c '^added ' "$summary" 2>/dev/null || true)"
  case "$added_n" in ''|*[!0-9]*) added_n=0;; esac
  ts="$(date +%Y%m%d-%H%M%S)"
  backup="$live.backup-$ts"
  [ -e "$backup" ] && backup="$backup-$$"
  # Parse + semantic check the exact bytes we are about to install. A failed
  # check leaves the pre-merge overlay in place (never an unparsable file).
  if [ -n "$pre" ] && [ -f "$pre" ]; then
    validate_profile_patch "$tmp" "$pre" "$shipped"; verify=$?
    if [ "$verify" != 0 ]; then
      restore_failed_merge "$verify"
      return 0
    fi
  fi
  if ! cp -p "$live" "$backup" 2>/dev/null; then
    rm -f "$tmp" "$summary" "$pre" "$baseline_pre"
    warn "profile patch merge: could not back up $live; live patch left untouched"
    return 0
  fi
  if ! mv "$tmp" "$live" 2>/dev/null; then
    rm -f "$tmp" "$summary" "$pre" "$baseline_pre"
    warn "profile patch merge: could not write $live; live patch left untouched (backup: $backup)"
    return 0
  fi
  rm -f "$pre" "$baseline_pre"
  while IFS= read -r line; do log "profile patch merge: $line"; done < "$summary"
  rm -f "$summary"
  substep_ok "Profile patch merge: $added_n shipped entr(y/ies) added to $(basename "$live") (backup: $backup)"
  return 0
}

# Union the shipped dependency keys into the live profile package.json.
# Shipped wins on a version conflict; user-only dependencies are kept; every
# other field of the live manifest is preserved. The shipped template's
# `dsh.profile.bundles` mount list is unioned the same way (missing shipped
# entries appended, live order and custom entries untouched, an absent live
# list adopting the shipped one), so a template bundle added by a later release
# actually mounts on an updated install. An unparseable live manifest aborts
# the update with the shipped keys listed instead of clobbering it.
merge_profile_package_json() { # shipped live
  local shipped="$1" live="$2" tmp="$2.merge-$$" out rc
  [ -f "$shipped" ] || { log "profile package.json merge: no shipped manifest at $shipped; skipping"; return 0; }
  [ -f "$live" ] || { log "profile package.json merge: no live manifest at $live; skipping"; return 0; }
  out="$("$NODE" -e '
const fs = require("fs")
const [shippedPath, livePath, outPath] = process.argv.slice(1)
const maps = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]
let shipped
try { shipped = JSON.parse(fs.readFileSync(shippedPath, "utf8")) } catch (error) {
  console.error(`cannot parse shipped manifest ${shippedPath}: ${error.message}`)
  process.exit(3)
}
let live
try { live = JSON.parse(fs.readFileSync(livePath, "utf8")) } catch (error) {
  const keys = []
  for (const map of maps) for (const key of Object.keys(shipped[map] ?? {})) keys.push(`${map}:${key}`)
  console.error(`cannot parse live manifest ${livePath}: ${error.message}; shipped dependency keys that would apply: ${keys.sort().join(" ") || "none"}`)
  process.exit(4)
}
const merged = { ...live }
const added = [], updated = [], kept = []
for (const map of maps) {
  const shippedMap = shipped[map] ?? {}
  const liveMap = live[map] ?? {}
  const mergedMap = { ...liveMap }
  for (const [key, value] of Object.entries(shippedMap)) {
    if (!(key in liveMap)) added.push(`${map}:${key}`)
    else if (liveMap[key] !== value) updated.push(`${map}:${key}`)
    mergedMap[key] = value
  }
  for (const key of Object.keys(liveMap)) if (!(key in shippedMap)) kept.push(`${map}:${key}`)
  merged[map] = mergedMap
}
// `dsh.profile.bundles` is the mount list for the profile plugin bundles. A
// shipped template that adds a bundle (e.g. dsh-enpoi-update-check) must reach
// an existing install: append shipped entries the live list is missing, never
// remove and never reorder, and keep live-only/custom entries exactly where
// they are. An absent live list adopts the shipped one; a live value that is
// not an array (or dsh/dsh.profile that is not an object) is left untouched
// and reported, never clobbered.
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
const bundleList = (doc) => {
  const list = doc?.dsh?.profile?.bundles
  return Array.isArray(list) ? list : null
}
const shippedBundles = bundleList(shipped) ?? []
const liveBundles = bundleList(live)
const bundlesAdded = []
let bundlesAdopt = false
let bundlesNote = ""
if (shippedBundles.length > 0) {
  const liveDshRaw = live?.dsh
  const liveProfileRaw = isPlainObject(liveDshRaw) ? liveDshRaw.profile : undefined
  if (liveBundles !== null) {
    const seen = new Set(liveBundles)
    for (const name of shippedBundles) {
      if (typeof name !== "string" || seen.has(name)) continue
      seen.add(name)
      bundlesAdded.push(name)
    }
    if (bundlesAdded.length > 0) {
      merged.dsh = { ...liveDshRaw, profile: { ...liveProfileRaw, bundles: [...liveBundles, ...bundlesAdded] } }
    }
  } else if (liveDshRaw !== undefined && !isPlainObject(liveDshRaw)) {
    bundlesNote = "bundles:kept (live dsh is not an object)"
  } else if (liveProfileRaw !== undefined && !isPlainObject(liveProfileRaw)) {
    bundlesNote = "bundles:kept (live dsh.profile is not an object)"
  } else if (liveProfileRaw?.bundles !== undefined) {
    bundlesNote = "bundles:kept (live dsh.profile.bundles is not an array)"
  } else {
    merged.dsh = { ...(isPlainObject(liveDshRaw) ? liveDshRaw : {}), profile: { ...(isPlainObject(liveProfileRaw) ? liveProfileRaw : {}), bundles: [...shippedBundles] } }
    bundlesAdopt = true
  }
}
const text = `${JSON.stringify(merged, null, 2)}\n`
const liveText = fs.readFileSync(livePath, "utf8")
// Writing identical bytes is harmless, but a kept-bundles note must still be
// reported: only the truly-unchanged case short-circuits here.
if (text === liveText && bundlesNote === "") process.exit(2)
fs.writeFileSync(outPath, text)
const detail = [
  added.length > 0 ? `added ${added.join(", ")}` : "",
  updated.length > 0 ? `updated ${updated.join(", ")}` : "",
  kept.length > 0 ? `kept user-only ${kept.join(", ")}` : "",
  bundlesAdded.length > 0 ? `bundles:${bundlesAdded.join(",")}` : "",
  bundlesAdopt ? `bundles:adopted(${shippedBundles.length})` : "",
  bundlesNote,
].filter(Boolean).join("; ")
const counts = [
  `${added.length} added`,
  `${updated.length} updated`,
  `${kept.length} user-only kept`,
]
if (bundlesAdded.length > 0) counts.push(`${bundlesAdded.length} bundle(s) added`)
if (bundlesAdopt) counts.push(`${shippedBundles.length} bundle(s) adopted`)
console.log(`${counts.join(", ")}${detail ? ` (${detail})` : ""}`)
' "$shipped" "$live" "$tmp" 2>&1)"
  rc=$?
  case "$rc" in
    0)
      if mv "$tmp" "$live" 2>/dev/null; then
        log "profile package.json merge: $out"
      else
        rm -f "$tmp"
        warn "profile package.json merge: could not write $live; manifest left untouched"
      fi
      ;;
    2)
      rm -f "$tmp"
      log "profile package.json merge: live manifest already carries every shipped dependency and bundle"
      ;;
    3)
      rm -f "$tmp"
      die "profile package.json merge: $out"
      ;;
    4)
      rm -f "$tmp"
      die "profile package.json merge: refusing to overwrite $live — $out. Fix the JSON (or move the file aside) and re-run the update."
      ;;
    *)
      rm -f "$tmp"
      warn "profile package.json merge skipped (exit $rc): $out"
      ;;
  esac
  return 0
}

# Union the shipped `patchedDependencies:` entries into the live workspace
# file. `pnpm-workspace.yaml` is operator state on refresh (copy_profile_tree
# seeds it only when absent, mirroring pnpm-lock.yaml), so a patch declaration
# shipped in a newer template would never reach an existing device and its
# dependency would install UNPATCHED. The merge is additive and shipped-wins,
# exactly like merge_profile_package_json: live-only entries are kept, shipped
# values replace conflicting live values, and everything outside the
# patchedDependencies block stays byte-identical. The patch file itself is
# copied by the refresh tree copy; the following profile `pnpm install`
# reconciles pnpm-lock.yaml (patch_hash included).
# Ensure the live profile workspace lists every `packages:` glob the shipped
# workspace declares. `pnpm-workspace.yaml` is operator state on refresh (the
# shipped copy is only seeded when the live one is absent), and the
# patchedDependencies merge never touched the `packages:` list. A live workspace
# seeded from an older template (or by the CLI default-config seed) can lack
# `- packages/*`, so `profile/packages/enpoi-*` are not members and pnpm aborts
# the profile install with ERR_PNPM_WORKSPACE_PKG_NOT_FOUND. This union is
# additive: shipped globs are added, user-only globs are kept, and the rest of
# the file is byte-identical.
ensure_profile_workspace_packages() { # shipped live
  local shipped="$1" live="$2" tmp="$2.merge-pkgs-$$" out rc
  if [ ! -s "$shipped" ] || [ ! -s "$live" ]; then
    return 0
  fi
  if ! grep -q '^packages:' "$shipped"; then
    return 0
  fi
  out="$("$NODE" -e '
const fs = require("fs")
const [shippedPath, livePath, outPath] = process.argv.slice(1)
function packagesBlock(text) {
  const lines = text.split("\n")
  let start = -1
  for (let i = 0; i < lines.length; i += 1) {
    if (/^packages:\s*(?:#.*)?$/.test(lines[i])) { start = i; break }
  }
  if (start === -1) return { lines, start: -1, entries: [] }
  let end = start + 1
  const entries = []
  while (end < lines.length) {
    const line = lines[end]
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) { end += 1; continue }
    if (!/^\s/.test(line)) break
    const m = /^\s*-\s*(.+?)\s*$/.exec(line)
    if (m !== null) entries.push({ value: m[1], line: end })
    end += 1
  }
  return { lines, start, entries, end }
}
const shipped = packagesBlock(fs.readFileSync(shippedPath, "utf8"))
const shippedValues = shipped.entries.map((entry) => entry.value)
if (shippedValues.length === 0) { process.exit(2) }
const liveText = fs.readFileSync(livePath, "utf8")
const live = packagesBlock(liveText)
if (live.start === -1) {
  let text = liveText
  if (!text.endsWith("\n")) text += "\n"
  text += "\npackages:\n" + shippedValues.map((value) => `  - ${value}`).join("\n") + "\n"
  fs.writeFileSync(outPath, text)
  console.log(`added packages: ${shippedValues.join(", ")}`)
  process.exit(0)
}
const liveValues = new Set(live.entries.map((entry) => entry.value))
const missing = shippedValues.filter((value) => !liveValues.has(value))
if (missing.length === 0) { process.exit(2) }
const lines = [...live.lines]
const at = live.entries.length > 0 ? live.entries[live.entries.length - 1].line + 1 : live.start + 1
lines.splice(at, 0, ...missing.map((value) => `  - ${value}`))
fs.writeFileSync(outPath, lines.join("\n"))
console.log(`added packages glob${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}`)
' "$shipped" "$live" "$tmp" 2>&1)"
  rc=$?
  case "$rc" in
    0)
      if mv "$tmp" "$live" 2>/dev/null; then
        log "profile workspace packages: $out"
      else
        rm -f "$tmp"
        warn "profile workspace packages: could not write $live"
      fi
      ;;
    2)
      rm -f "$tmp"
      ;;
    *)
      rm -f "$tmp"
      warn "profile workspace packages skipped (exit $rc): $out"
      ;;
  esac
  return 0
}

merge_profile_workspace_patched_dependencies() { # shipped live
  local shipped="$1" live="$2" tmp="$2.merge-patch-$$" out rc
  if [ ! -s "$shipped" ]; then
    log "profile workspace merge: no shipped workspace at $shipped; skipping"
    return 0
  fi
  if [ ! -s "$live" ]; then
    log "profile workspace merge: no live workspace at $live; skipping"
    return 0
  fi
  if ! grep -q '^patchedDependencies:' "$shipped"; then
    log "profile workspace merge: shipped workspace declares no patchedDependencies; nothing to merge"
    return 0
  fi
  out="$("$NODE" -e '
const fs = require("fs")
const [shippedPath, livePath, outPath] = process.argv.slice(1)
function patchedBlock(text, label) {
  const lines = text.split("\n")
  let start = -1
  for (let i = 0; i < lines.length; i += 1) {
    if (/^patchedDependencies:\s*(?:#.*)?$/.test(lines[i])) { start = i; break }
  }
  if (start === -1) return { lines, start: -1, end: -1, entries: [] }
  let end = start + 1
  while (end < lines.length) {
    const line = lines[end]
    if (/^\s*$/.test(line) || /^\s*#/.test(line) || /^\s/.test(line)) { end += 1; continue }
    break
  }
  const entries = []
  for (let i = start + 1; i < end; i += 1) {
    const line = lines[i]
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue
    const m = /^  ([^#\s][^:]*?):[ ](.+?)\s*$/.exec(line)
    if (m === null) {
      console.error(`${label}: unrecognized line inside patchedDependencies: ${JSON.stringify(line)}`)
      process.exit(3)
    }
    entries.push({ key: m[1], value: m[2], line: i })
  }
  return { lines, start, end, entries }
}
const shipped = patchedBlock(fs.readFileSync(shippedPath, "utf8"), "shipped workspace")
if (shipped.entries.length === 0) {
  console.error("shipped workspace patchedDependencies block carries no entries")
  process.exit(3)
}
const seen = new Set()
for (const entry of shipped.entries) {
  if (seen.has(entry.key)) {
    console.error(`shipped workspace repeats patchedDependencies key ${entry.key}`)
    process.exit(3)
  }
  seen.add(entry.key)
}
const liveText = fs.readFileSync(livePath, "utf8")
const live = patchedBlock(liveText, "live workspace")
const liveKeys = new Set()
for (const entry of live.entries) {
  if (liveKeys.has(entry.key)) {
    console.error(`live workspace repeats patchedDependencies key ${entry.key}; refusing to rewrite a malformed block`)
    process.exit(3)
  }
  liveKeys.add(entry.key)
}
if (live.start === -1) {
  let text = liveText
  if (!text.endsWith("\n")) text += "\n"
  const block = ["", "patchedDependencies:", ...shipped.entries.map((entry) => `  ${entry.key}: ${entry.value}`), ""].join("\n")
  fs.writeFileSync(outPath, text + block)
  console.log(`added ${shipped.entries.length} patchedDependencies entr${shipped.entries.length === 1 ? "y" : "ies"} (new block): ${shipped.entries.map((entry) => entry.key).join(", ")}`)
  process.exit(0)
}
const liveByKey = new Map(live.entries.map((entry) => [entry.key, entry]))
const lines = [...live.lines]
const insertions = []
const added = []
const updated = []
const kept = live.entries.filter((entry) => !seen.has(entry.key)).map((entry) => entry.key)
for (const entry of shipped.entries) {
  const existing = liveByKey.get(entry.key)
  if (existing === undefined) { insertions.push(entry); added.push(entry.key); continue }
  if (existing.value !== entry.value) { lines[existing.line] = `  ${entry.key}: ${entry.value}`; updated.push(entry.key) }
}
if (added.length === 0 && updated.length === 0) {
  console.log("live workspace already carries every shipped patchedDependencies entry")
  process.exit(2)
}
if (insertions.length > 0) {
  let at = live.start + 1
  for (const entry of live.entries) at = Math.max(at, entry.line + 1)
  lines.splice(at, 0, ...insertions.map((entry) => `  ${entry.key}: ${entry.value}`))
}
fs.writeFileSync(outPath, lines.join("\n"))
const detail = [
  added.length > 0 ? `added ${added.join(", ")}` : "",
  updated.length > 0 ? `updated ${updated.join(", ")}` : "",
  kept.length > 0 ? `kept user-only ${kept.join(", ")}` : "",
].filter(Boolean).join("; ")
console.log(`${added.length} added, ${updated.length} updated, ${kept.length} user-only kept${detail ? ` (${detail})` : ""}`)
' "$shipped" "$live" "$tmp" 2>&1)"
  rc=$?
  case "$rc" in
    0)
      if mv "$tmp" "$live" 2>/dev/null; then
        log "profile workspace merge: $out"
      else
        rm -f "$tmp"
        warn "profile workspace merge: could not write $live; workspace left untouched"
      fi
      ;;
    2)
      rm -f "$tmp"
      log "profile workspace merge: live workspace already carries every shipped patchedDependencies entry"
      ;;
    3)
      rm -f "$tmp"
      die "profile workspace merge: $out"
      ;;
    *)
      rm -f "$tmp"
      warn "profile workspace merge skipped (exit $rc): $out"
      ;;
  esac
  return 0
}

# Profile refresh merges: additive patch rows + dependency union. The staged
# shipped tree is the source when present (set by prepare_profile), otherwise
# the bundled profile of the tree being installed. Never runs on a fresh seed.
refresh_profile_merges() {
  [ -n "${PROFILE_DIR:-}" ] && [ -d "$PROFILE_DIR" ] || return 0
  local shipped="${PROFILE_SHIPPED_DIR:-}"
  if [ -z "$shipped" ] || [ ! -d "$shipped" ]; then shipped="${HARNESS:-}/profile/$PROFILE"; fi
  if [ -z "$shipped" ] || [ ! -d "$shipped" ]; then
    log "profile merge: no shipped profile tree resolved; nothing to merge"
    return 0
  fi
  if [ "$NO_PROFILE_MERGE" = 1 ]; then
    log "profile merge: skipped (--no-profile-merge)"
  else
    # The version being replaced still holds the shipped profile it installed.
    # It is the true "previous shipped default" for an install that predates
    # `.shipped-defaults.json`, so an untouched shipped row can upgrade on the
    # first update that carries this rule.
    local previous_shipped="$PREFIX/harness/current/profile/$PROFILE/cordis.patch.yml"
    [ -f "$previous_shipped" ] && [ ! "$previous_shipped" -ef "$shipped/cordis.patch.yml" ] || previous_shipped=""
    PREVIOUS_SHIPPED_PATCH="$previous_shipped" \
      merge_profile_patch "$shipped/cordis.patch.yml" "$PROFILE_DIR/cordis.patch.yml"
    # Retire capabilities data-driven (D41 Office and any future entry): the
    # additive merge never edits an existing live row, so an update must force
    # the ids in retired-capabilities.txt back to disabled.
    retire_profile_patch_rows "$shipped" "$PROFILE_DIR/cordis.patch.yml"
  fi
  merge_profile_package_json "$shipped/package.json" "$PROFILE_DIR/package.json"
  ensure_profile_workspace_packages "$shipped/pnpm-workspace.yaml" "$PROFILE_DIR/pnpm-workspace.yaml"
  merge_profile_workspace_patched_dependencies "$shipped/pnpm-workspace.yaml" "$PROFILE_DIR/pnpm-workspace.yaml"
  return 0
}

# The canonical companion profile repo is branch-per-channel like the harness:
# a channel install must clone the profile's channel branch, not the repo's
# default HEAD (which tracks the newest template). An explicit --profile-ref /
# DSH_PROFILE_REF always wins; a ref this script derived is re-derived when the
# channel changes, and a state file without the derived flag keeps a recorded
# non-empty ref as an operator pin.
apply_profile_ref_default() { # from_state(0|1) -> sets PROFILE_REF from $CHANNEL
  local from_state="${1:-0}"
  [ "$PROFILE_REF_EXPLICIT" = 1 ] && return 0
  [ "$PROFILE_SOURCE" = "$DEFAULT_PROFILE_SOURCE" ] || return 0
  [ -n "$CHANNEL" ] || return 0
  if [ "$from_state" = 1 ]; then
    [ -z "$PROFILE_REF" ] || [ "$PROFILE_REF_DERIVED" = 1 ] || return 0
  fi
  PROFILE_REF="$CHANNEL"
  PROFILE_REF_DERIVED=1
  return 0
}

# ── Managed pairings migration ──────────────────────────────────────────────
# The built-in fleet list is gone: an update never creates or restores
# $DSH_HOME/pairings.yaml. A file this installer generated (first line
# `# dsh-managed: true`) is moved to $DSH_HOME/connections/pairs-backup/ so the
# user keeps a copy; a file the operator owns (no marker or
# `# dsh-managed: false`) stays exactly where it is. Fail-soft: any error
# leaves the file untouched and never fails install/update.
migrate_managed_pairings() {
  resolve_home
  local file="$DSH_HOME/pairings.yaml"
  [ -f "$file" ] || return 0
  local first=""
  IFS= read -r first < "$file" || true
  first="${first#$'\xef\xbb\xbf'}"
  first="${first%$'\r'}"
  first="$(printf '%s' "$first" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  if [ "$first" != "# dsh-managed: true" ]; then
    log "pairings: $file is operator-owned; left untouched"
    return 0
  fi
  local dir="$DSH_HOME/connections/pairs-backup"
  local dest="$dir/pairings.yaml"
  if [ -e "$dest" ]; then
    dest="$dir/pairings-$(date -u +%Y%m%d-%H%M%S).yaml"
  fi
  mkdir -p "$dir" 2>/dev/null && chmod 700 "$dir" 2>/dev/null || true
  if mv "$file" "$dest" 2>/dev/null; then
    chmod 600 "$dest" 2>/dev/null || true
    log "pairings: moved managed $file to $dest"
  else
    warn "pairings: could not move managed $file to $dest; left untouched"
  fi
  return 0
}

prepare_profile() {
  # An installer-recorded bundled source names the previous versioned tree.
  # The tree actually being installed/seeded ($HARNESS) carries the current
  # bundle, and the old tree is pruned after the next update, so rebase only
  # paths under $PREFIX/harness; a local or external source still wins.
  if [ -n "$PROFILE_SOURCE" ] && [ -n "${HARNESS:-}" ] && [ -d "$HARNESS/profile/$PROFILE" ]; then
    case "$PROFILE_SOURCE" in
      "$PREFIX"/harness/*) PROFILE_SOURCE="$HARNESS/profile/$PROFILE";;
    esac
  fi
  if [ -z "$PROFILE_SOURCE" ] || [ "$PROFILE_SOURCE" = "$DEFAULT_PROFILE_SOURCE" ]; then
    if [ -n "${HARNESS:-}" ] && [ -d "$HARNESS/profile/$PROFILE" ]; then
      PROFILE_SOURCE="$HARNESS/profile/$PROFILE"
    fi
  fi
  [ -n "$PROFILE_SOURCE" ] || { log "profile source: none; shipped template only"; migrate_managed_pairings; return 0; }
  local kind rc=0 mode=seed fresh=0
  kind="$(profile_source_kind "$PROFILE_SOURCE")"
  log "profile source: $PROFILE_SOURCE ($kind${PROFILE_REF:+ ref $PROFILE_REF})"
  # A home without this profile's manifest would otherwise be seeded from the
  # shipped upstream template by initProfile; that is a silent behavior change,
  # so a failed fetch is fatal until the profile exists once.
  if [ ! -f "$DSH_HOME/profiles/$PROFILE/package.json" ]; then fresh=1; fi
  PROFILE_STAGE="$PREFIX/harness/.profile-staging-$$"
  rm -rf "$PROFILE_STAGE"
  mkdir -p "$PROFILE_STAGE" || return 1
  resolve_profile_token
  stage_profile_source "$PROFILE_SOURCE" "$kind" "$PROFILE_STAGE" || rc=1
  if [ "$rc" = 0 ] && [ ! -f "$PROFILE_STAGE/package.json" ]; then
    flatten_stage "$PROFILE_STAGE"
    [ -f "$PROFILE_STAGE/package.json" ] || rc=1
  fi
  if [ "$rc" != 0 ]; then
    rm -rf "$PROFILE_STAGE"; PROFILE_STAGE=""
    if [ "$PROFILE_SOURCE_REQUIRED" = 1 ]; then die "profile fetch failed: $PROFILE_SOURCE"; fi
    if [ "$fresh" = 1 ]; then
      die "profile fetch failed: $PROFILE_SOURCE and $DSH_HOME/profiles/$PROFILE does not exist yet; refusing to fall back to the shipped upstream template. Fix the source, or pass --profile-source '' to seed it deliberately."
    fi
    warn "profile fetch failed: $PROFILE_SOURCE (continuing with the shipped template)"
    migrate_managed_pairings
    return 0
  fi
  resolve_home
  [ -f "$PROFILE_DIR/package.json" ] && mode=refresh
  # The shipped profile of the version being replaced is the baseline an
  # install that predates `.shipped-files.tsv` can still verify against.
  PREVIOUS_SHIPPED_PROFILE=""
  if [ -n "${PREFIX:-}" ] && [ -d "$PREFIX/harness/current/profile/$PROFILE" ]; then
    PREVIOUS_SHIPPED_PROFILE="$PREFIX/harness/current/profile/$PROFILE"
  fi
  log "profile seed: $PROFILE_DIR ($mode)"
  if ! copy_profile_tree "$PROFILE_STAGE" "$PROFILE_DIR" "$mode"; then
    warn "profile seed did not complete for $PROFILE_DIR"
  fi
  # A seeded workspace must still list every shipped packages glob, or the
  # profile install cannot resolve its `workspace:*` dependencies.
  ensure_profile_workspace_packages "$PROFILE_STAGE/pnpm-workspace.yaml" "$PROFILE_DIR/pnpm-workspace.yaml"
  # Release-owned package trees: quarantine strays before any verification so a
  # leftover source file cannot invalidate the shipped prebuilt fingerprint.
  if [ "$mode" = refresh ]; then
    quarantine_profile_package_strays "$PROFILE_STAGE" "$PROFILE_DIR"
  fi
  seed_profile_home "$PROFILE_STAGE" "$mode"
  if [ "$mode" = refresh ]; then
    # The just-staged shipped tree is the merge source: additive patch rows and
    # the dependency union run before profile deps install and plugin build.
    PROFILE_SHIPPED_DIR="$PROFILE_STAGE"
    refresh_profile_merges
    PROFILE_SHIPPED_DIR=""
  fi
  rm -rf "$PROFILE_STAGE"; PROFILE_STAGE=""
  migrate_managed_pairings
  return 0
}

# ── Foreign node_modules links (profile dependency installs) ────────────────
# pnpm packages a node_modules tree from the lockfile alone; a link it did not
# create — a dev box's manual workspace link, exact case observed live: the
# profile resolved ~328 packages through symlinks pointing outside the profile
# — is pruned silently. The running harness only notices at the next profile
# reload, where every row then fails admission. The installer snapshots those
# links before the install and re-creates every snapshot entry that went
# missing, on success and on failure alike. A durable copy also lands in
# $PROFILE_DIR/.dsh-foreign-links (repair reports entries missing from it).

# Resolve one symlink to an absolute target, without relying on `readlink -f`.
# @param link - the symlink path.
# @returns the absolute target, or empty when the link cannot be read.
profile_link_target() {
  local link="$1" target=""
  target="$(readlink "$link" 2>/dev/null || true)"
  [ -n "$target" ] || return 0
  case "$target" in
    /*) printf '%s' "$target";;
    *) ( cd "$(dirname "$link")" 2>/dev/null && cd "$(dirname "$target")" 2>/dev/null \
         && printf '%s/%s' "$(pwd -P)" "$(basename "$target")" ) ;;
  esac
}

# List foreign dependency links as name and raw target.
profile_foreign_links_list() {
  local link name target resolved real
  [ -d "$PROFILE_DIR/node_modules" ] || return 0
  real="$(cd "$PROFILE_DIR" 2>/dev/null && pwd -P)" || real="$PROFILE_DIR"
  for link in "$PROFILE_DIR/node_modules"/* "$PROFILE_DIR/node_modules"/@*/*; do
    [ -L "$link" ] || continue
    name="${link#"$PROFILE_DIR/node_modules"/}"
    target="$(readlink "$link" 2>/dev/null || true)"
    [ -n "$target" ] || continue
    resolved="$(profile_link_target "$link")" || resolved=""
    # Keep relative managed targets even when their old tree was pruned.
    case "$name" in @deepseek-ai/*) [ -n "$resolved" ] || resolved="$target";; esac
    [ -n "$resolved" ] || continue
    case "$resolved" in
      "$real"|"$real"/*)
        case "$name" in
          @deepseek-ai/*) resolved="$(cd "$link" 2>/dev/null && pwd -P)" || continue;;
          *) continue;;
        esac
        case "$resolved" in "$real"|"$real"/*) continue;; esac
        ;;
    esac
    printf '%s\t%s\n' "$name" "$target"
  done
  return 0
}

# Classify only names declared by the current tree's workspace manifests.
# Rows carry the raw target, status, and candidate.
profile_managed_link_targets() {
  if [ ! -x "${NODE:-}" ]; then cat; return; fi
  "$NODE" -e '
const fs = require("node:fs");
const path = require("node:path");
const [current, modules] = process.argv.slice(1);
function manifest(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}
function real(file) {
  try { return fs.realpathSync(file); } catch {
    const parent = path.dirname(file);
    return parent === file ? file : path.join(real(parent), path.basename(file));
  }
}
function below(root, file) {
  const rel = path.relative(root, file);
  return rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) ? rel : "";
}
const rows = fs.readFileSync(0, "utf8").split("\n").filter(Boolean);
if (!rows.some((row) => row.startsWith("@deepseek-ai/"))) {
  if (rows.length) console.log(rows.join("\n"));
  process.exit(0);
}
const root = manifest(path.join(current, "package.json"));
const managed = new Map();
for (const pattern of Array.isArray(root?.workspaces) ? root.workspaces : []) {
  if (typeof pattern !== "string" || pattern.startsWith("!")) continue;
  for (const file of fs.globSync(`${pattern}/package.json`, { cwd: current })) {
    const name = manifest(path.join(current, file))?.name;
    if (typeof name !== "string" || !name.startsWith("@deepseek-ai/")) continue;
    if (!managed.has(name)) managed.set(name, []);
    managed.get(name).push(path.dirname(file));
  }
}
const harness = real(path.dirname(current));
const active = real(current);
const sourceRoots = new Map();
function fromSource(file) {
  for (let parent = path.dirname(file); parent !== path.dirname(parent); parent = path.dirname(parent)) {
    if (!sourceRoots.has(parent)) {
      const pkg = manifest(path.join(parent, "package.json"));
      sourceRoots.set(parent, pkg?.name === root.name && Array.isArray(pkg?.workspaces));
    }
    if (sourceRoots.get(parent)) return below(parent, file);
  }
  return "";
}
for (const row of rows) {
  const [name, target] = row.split("\t");
  if (!managed.has(name) || !target) { console.log(row); continue; }
  const absolute = path.resolve(real(path.dirname(path.join(modules, name))), target);
  const resolved = real(absolute);
  const throughCurrent = (below(current, absolute) || below(path.join(harness, "current"), absolute))
    && below(active, resolved);
  const inHarness = below(harness, resolved);
  const firstSegment = inHarness.split(path.sep, 1)[0];
  const tree = path.join(harness, firstSegment);
  const versionTree = firstSegment && !firstSegment.startsWith(".")
    && (tree === active || fs.existsSync(path.join(tree, ".dsh-install-complete"))
      || /^[0-9]+(?:\.[0-9]+)*(?:[-+][0-9A-Za-z.-]+)?$/.test(firstSegment));
  const relative = inHarness ? (versionTree ? below(tree, resolved) : "") : fromSource(resolved);
  const suffix = throughCurrent || relative;
  if (!suffix) { console.log(row); continue; }
  const candidate = path.join(current, suffix);
  const available = fs.existsSync(candidate) && Boolean(below(active, real(candidate)))
    && managed.get(name).some((dir) => suffix === dir || suffix.startsWith(`${dir}${path.sep}`));
  const kind = !available ? "absent" : throughCurrent ? "current" : "wrong-root";
  console.log(`${row}\t${kind}\t${candidate}`);
}
' "$PREFIX/harness/current" "$PROFILE_DIR/node_modules"
}

profile_foreign_links_snapshot() { # out_file -> name<TAB>target
  local name target kind candidate
  while IFS=$'\t' read -r name target kind candidate; do
    if [ "$kind" = wrong-root ]; then target="$candidate"; fi
    printf '%s\t%s\n' "$name" "$target"
  done < <(profile_foreign_links_list | profile_managed_link_targets) > "$1"
}

# Use the live symlink in preference to an older snapshot entry.
profile_foreign_links_recorded() { # snapshot [missing-only]
  local name target link
  [ -s "$1" ] || return 0
  while IFS=$'\t' read -r name target; do
    case "$name" in ''|.|..|*..*|/*|*' '*|*/*/*|*/) continue;; esac
    link="$PROFILE_DIR/node_modules/$name"
    if [ -L "$link" ]; then
      [ "${2:-}" != missing-only ] || continue
      target="$(readlink "$link" 2>/dev/null || true)"
    elif [ -e "$link" ]; then
      continue
    fi
    [ -n "$target" ] && printf '%s\t%s\n' "$name" "$target"
  done < "$1"
  return 0
}

# Re-create missing snapshot entries and re-anchor stale managed symlinks.
profile_foreign_links_restore() {
  local snapshot="$1" name target kind candidate link restored=0
  while IFS=$'\t' read -r name target kind candidate; do
    link="$PROFILE_DIR/node_modules/$name"
    if [ -L "$link" ] && [ "$kind" = wrong-root ]; then
      if [ -e "$candidate" ] && [ "$(readlink "$link" 2>/dev/null)" = "$target" ]; then
        ln -sfn "$candidate" "$link" || warn "could not re-anchor managed dependency link $name"
      fi
    elif [ ! -e "$link" ] && [ ! -L "$link" ]; then
      if [ "$kind" = absent ] && [ "$target" = "$candidate" ]; then
        warn "managed dependency link $name not restored; its target is absent: $candidate"
        continue
      fi
      if [ "$kind" = wrong-root ] && [ -e "$candidate" ]; then target="$candidate"; fi
      mkdir -p "$(dirname "$link")" 2>/dev/null || true
      if ln -sn "$target" "$link" 2>/dev/null; then
        restored=$((restored + 1))
      fi
    fi
  done < <(profile_foreign_links_recorded "$snapshot" | profile_managed_link_targets)
  if [ "$restored" -gt 0 ]; then
    log "profile deps: restored $restored foreign symlink(s) pruned by install"
  fi
  return 0
}

profile_repair_foreign_links() {
  local name target kind candidate link detail action
  while IFS=$'\t' read -r name target kind candidate; do
    link="$PROFILE_DIR/node_modules/$name"
    if [ "$kind" = absent ]; then
      repair_fail "managed dependency link $name: current target is absent: $candidate (recorded target: $target)" \
        "restore the shipped target or correct the link after inspecting $link"
    elif [ "$kind" = wrong-root ] || { [ "$kind" = current ] && [ ! -L "$link" ]; }; then
      if [ -L "$link" ]; then
        detail="points outside $PREFIX/harness/current (target: $target)"
        action=-sfn
      else
        detail="is missing from $PROFILE_DIR/node_modules"
        action=-sn
      fi
      if repair_fixable "managed dependency link $name $detail"; then
        if [ -e "$candidate" ] && mkdir -p "$(dirname "$link")" \
          && { [ "$action" = -sn ] || [ "$(readlink "$link" 2>/dev/null)" = "$target" ]; } \
          && ln "$action" "$candidate" "$link"; then
          repair_fixed "relinked $name to $candidate"
        else
          repair_fail "could not relink $name to $candidate" "inspect $link and $candidate, then re-run dsh repair"
        fi
      fi
    elif [ ! -e "$link" ] && [ ! -L "$link" ]; then
      repair_fail "foreign dependency link $name is missing from $PROFILE_DIR/node_modules (it pointed at $target)" \
        "ln -sfn '$target' '$link'  # or: re-run dsh update (it restores recorded foreign links)"
    fi
  done < <({ profile_foreign_links_list; profile_foreign_links_recorded "$PROFILE_DIR/.dsh-foreign-links" missing-only; } | profile_managed_link_targets)
  return 0
}

# The shipped web profile used to rebrand the harness at install time through a
# `postinstall` script. That forced the installer to run an interactive build
# tool on the device and patch a tree that may be shared by every profile. The
# rebrand is now a build/release step; this strips the legacy hook from an
# upgraded live profile so `pnpm install` never re-runs it. Only the known
# `dsh-rebrand.mjs` hook is removed: an operator's own postinstall is kept.
strip_profile_postinstall() { # profile_dir
  local dir="$1" file="$1/package.json" tmp out rc
  [ -f "$file" ] || return 0
  tmp="$file.install-tmp.$$"
  out="$("$NODE" -e '
const fs = require("fs")
const [file, out] = process.argv.slice(1)
const pkg = JSON.parse(fs.readFileSync(file, "utf8"))
const scripts = pkg.scripts
if (!scripts || typeof scripts !== "object" || typeof scripts.postinstall !== "string") process.exit(3)
if (!/dsh-rebrand\.mjs/u.test(scripts.postinstall)) process.exit(3)
delete scripts.postinstall
if (Object.keys(scripts).length === 0) delete pkg.scripts
fs.writeFileSync(out, JSON.stringify(pkg, null, 2) + "\n")
' "$file" "$tmp" 2>/dev/null)"; rc=$?
  if [ "$rc" = 0 ] && [ -f "$tmp" ]; then
    if mv "$tmp" "$file" 2>/dev/null; then
      log "profile deps: removed the legacy install-time rebrand hook (branding is a build step)"
    else
      rm -f "$tmp"
    fi
  else
    rm -f "$tmp"
  fi
  return 0
}

# Project the harness `@deepseek-ai/*` packages a profile plugin imports into
# the profile's node_modules. `pnpm install --prod` prunes links it did not
# create; a fresh install has no foreign-link snapshot to restore, so without
# this the shipped connections/whiteboard plugins cannot resolve the harness
# packages they externalize at build time (they fail to load and their Settings
# sections never register). Relative links keep the version tree relocatable.
link_profile_harness_packages() {
  local harness="${HARNESS:-$PREFIX/harness/current}"
  local helper="$harness/scripts/profile-release-links.mjs"
  [ -f "$helper" ] || return 0
  [ -n "${NODE:-}" ] || return 0
  "$NODE" "$helper" "$PROFILE_DIR" "$harness" || warn "profile links: could not project harness packages into $PROFILE_DIR/node_modules"
  return 0
}

profile_install() {
  resolve_home
  [ -n "$PROFILE_SOURCE" ] || return 0
  [ -f "$PROFILE_DIR/package.json" ] || { log "profile deps: no package.json at $PROFILE_DIR; skipping"; return 0; }
  if [ -z "$PNPM" ] && [ -x "$PREFIX/bin/pnpm" ]; then PNPM="$PREFIX/bin/pnpm"; fi
  [ -n "$PNPM" ] || { warn "profile deps: no pnpm available"; return 1; }
  # A fresh install enables pnpm before the release tree (and its declared pin)
  # exists, so the shim can default to the newest pnpm. Now that HARNESS is
  # known, activate the pin the release declares before touching the lockfile.
  activate_pnpm_pin || true
  export HARNESS_ROOT="${HARNESS:-$PREFIX/harness/current}"

  # Record this install's store in the profile workspace before the dependency
  # hash is taken (the workspace file is an install input). A manual `pnpm` run
  # in the profile then uses the same store, and the Host's plugin manager reads
  # the same value from the installed tree.
  record_profile_workspace_store_dir "$PROFILE_DIR/pnpm-workspace.yaml"

  # Strip the legacy rebrand hook before the dependency hash is taken: an
  # upgraded profile must not run a build tool through pnpm's postinstall.
  strip_profile_postinstall "$PROFILE_DIR"

  local deps_hash="" hash_file="$PROFILE_DIR/.pnpm-deps.hash"
  # The workspace file is an install input: the refresh merges shipped
  # `patchedDependencies` entries into it, and a patch declaration that changes
  # without a package/lock change must still force the install that applies it
  # (otherwise a shipped patch never reaches the live node_modules).
  if command -v sha256sum >/dev/null 2>&1; then
    deps_hash="$(cat "$PROFILE_DIR/package.json" "$PROFILE_DIR/pnpm-lock.yaml" "$PROFILE_DIR/pnpm-workspace.yaml" 2>/dev/null | sha256sum | cut -d' ' -f1)"
  elif command -v shasum >/dev/null 2>&1; then
    deps_hash="$(cat "$PROFILE_DIR/package.json" "$PROFILE_DIR/pnpm-lock.yaml" "$PROFILE_DIR/pnpm-workspace.yaml" 2>/dev/null | shasum -a 256 | cut -d' ' -f1)"
  fi

  if [ -n "$deps_hash" ] && [ -d "$PROFILE_DIR/node_modules" ] && [ -f "$hash_file" ]; then
    if [ "$deps_hash" = "$(cat "$hash_file" 2>/dev/null || true)" ]; then
      log "profile deps: dependencies already up to date (hash match); skipping pnpm install"
      link_profile_harness_packages
      substep_ok "Profile dependencies up to date (cached)"
      return 0
    fi
  fi

  # Non-interactive purge confirmation (same reason as the workspace install:
  # a profile node_modules recorded by another pnpm must never abort a detached
  # update with ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY).
  # Snapshot the foreign links before pnpm can prune them; the restore below
  # runs on success AND failure (pnpm may prune and still exit 0, or prune and
  # fail). The durable copy feeds `dsh repair`'s profile-integrity hint.
  local foreign_links="$PROFILE_DIR/.pnpm-foreign-links.$$" install_rc=0
  profile_foreign_links_snapshot "$foreign_links"
  if [ -s "$foreign_links" ]; then
    cp -p "$foreign_links" "$PROFILE_DIR/.dsh-foreign-links" 2>/dev/null || true
  else
    rm -f "$PROFILE_DIR/.dsh-foreign-links" 2>/dev/null || true
  fi
  # The completion-line rescue covers the observed pnpm linger: pnpm prints its
  # `Done in … using pnpm` summary when the work finished, then the process can
  # stay alive past the budget (a TERM-ignoring environmental transient). With
  # that line as the step's own last output, the step is complete.
  DSH_PROGRESS_INTERVAL="${DSH_PROFILE_PROGRESS_INTERVAL:-15}" \
    run_logged --completed-regex '^Done in .+ using pnpm' "Installing Enpoi profile dependencies (pnpm install)" "$PROFILE_INSTALL_TIMEOUT" "$PROFILE_DIR" "$PNPM" install --prod --reporter=append-only --prefer-offline --config.confirmModulesPurge=false --store-dir "${PNPM_STORE_DIR:-$PREFIX/.pnpm-store}" \
    || install_rc=$?
  profile_foreign_links_restore "$foreign_links"
  link_profile_harness_packages
  rm -f "$foreign_links" 2>/dev/null || true
  if [ "$install_rc" != 0 ]; then
    warn "profile pnpm install failed"
    return 1
  fi
  [ -n "$deps_hash" ] && printf '%s\n' "$deps_hash" > "$hash_file" 2>/dev/null || true
  return 0
}

# The already-up-to-date path's profile phase. A failed dependency install or
# plugin verification must fail the phase: reporting "already up to date" on
# top of a broken profile is exactly the shape whose next reload disabled
# every plugin row (and the web server with them). The failure wording comes
# from the step itself ("profile pnpm install failed" / "profile plugin build
# failed"); the caller names the phase outcome.
profile_refresh() {
  profile_install || return 1
  run_profile_plugin_build || return 1
  return 0
}

# ── Shim, state, rc ─────────────────────────────────────────────────────────
write_shim() {
  local tmp
  mkdir -p "$BIN_DIR" || return 1
  tmp="$BIN_DIR/.dsh.tmp.$$"
  sed -e "s|__PREFIX__|$PREFIX|g" -e "s|__NODE__|$NODE|g" <<'SHIM' > "$tmp" || return 1
#!/usr/bin/env bash
# dsh — launcher shim generated by the dsh installer. Re-run the installer to
# regenerate. `dsh update`, `dsh repair`, `dsh uninstall` and `dsh doctor`
# delegate to the delegated engine (single implementation): the updater for the
# first three, the doctor diagnostics for the last.
set -euo pipefail
PREFIX="__PREFIX__"
CURRENT="$PREFIX/harness/current"
if [ ! -d "$CURRENT" ]; then
  echo "dsh: no installed harness under $PREFIX/harness; re-run the installer" >&2
  exit 1
fi
case "${1:-}" in
  update|repair|uninstall|doctor|clean)
    sub="$1"; shift
    exec "$CURRENT/scripts/update.sh" "$sub" --prefix "$PREFIX" "$@"
    ;;
esac
NODE=""
if [ -x "$PREFIX/runtime/node/current/bin/node" ]; then
  NODE="$PREFIX/runtime/node/current/bin/node"
elif [ -x "__NODE__" ]; then
  NODE="__NODE__"
else
  NODE="$(command -v node || true)"
fi
if [ -z "$NODE" ]; then
  echo "dsh: no usable Node.js found; re-run the installer" >&2
  exit 1
fi
exec "$NODE" "$CURRENT/apps/cli/lib/bin.js" "$@"
SHIM
  chmod +x "$tmp" || return 1
  mv "$tmp" "$BIN_DIR/dsh" || return 1
  ln -sfn dsh "$BIN_DIR/ds" 2>/dev/null || true
  # `enpoi` opens the vendored ENPOI Harness TUI (same as `dsh tui`); the
  # attach-only profile client stays reachable as `dsh --profile tui`.
  tmp="$BIN_DIR/.enpoi.tmp.$$"
  cat > "$tmp" <<'ENPOI'
#!/usr/bin/env bash
# enpoi — opens the ENPOI Harness TUI (same as `dsh tui`).
exec "$(cd "$(dirname "$0")" && pwd)/dsh" tui "$@"
ENPOI
  chmod +x "$tmp" || return 1
  mv "$tmp" "$BIN_DIR/enpoi" || return 1
  return 0
}

# Seed the caller-side peer CLI (`ds peer`) beside the shim. The script ships
# inside the harness tree (scripts/dsh-peer.mjs); re-seeding it on every install
# and update lets CLI fixes reach an existing install through `dsh update`.
# Fail-soft: a missing source or a write error warns at the call site and never
# aborts the install/update.
write_peer_cli() {
  local src="${HARNESS:-$PREFIX/harness/current}/scripts/dsh-peer.mjs" tmp
  [ -f "$src" ] || { log "peer CLI: no script at $src"; return 1; }
  mkdir -p "$BIN_DIR" || return 1
  tmp="$BIN_DIR/.dsh-peer.tmp.$$"
  cp "$src" "$tmp" 2>/dev/null || { rm -f "$tmp"; return 1; }
  chmod 755 "$tmp" 2>/dev/null || { rm -f "$tmp"; return 1; }
  mv "$tmp" "$BIN_DIR/dsh-peer" 2>/dev/null || { rm -f "$tmp"; return 1; }
  return 0
}

# Resolve the context-embeddings tier for install-state.json. Install/update
# only RECORD the choice; the model download is deferred to the host so an
# offline install still succeeds. The probe imports the built embedder package
# from the target tree and is bounded by run_limited.
resolve_context_embeddings() {
  local tree script out
  tree="${HARNESS:-$PREFIX/harness/current}"
  script="$tree/scripts/context-embeddings-probe.mjs"
  out=""
  [ -f "$script" ] || return 0
  [ -n "${NODE:-}" ] && [ -x "$NODE" ] || return 0
  out="$(DSH_HOME="$DSH_HOME" run_limited 20 "$NODE" "$script" 2>/dev/null || true)"
  case "$out" in
    '{'*'}') CONTEXT_EMBEDDINGS_JSON="$out" ;;
  esac
  return 0
}

write_state() {
  local file="$PREFIX/harness/install-state.json" tmp now prior_tailnet="" prior_workers=""
  now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  [ -n "$CONTEXT_EMBEDDINGS_JSON" ] || resolve_context_embeddings
  tmp="$file.tmp.$$"
  # An install/update must not erase the tailnet exposure `dsh tailscale
  # serve` recorded: the field is owned by the CLI, not the installer, and
  # losing it would make `dsh tailscale stop`/`uninstall` leave a live serve
  # mapping behind. Carry it verbatim from the previous state.
  #
  # `workers[]` is owned by `dsh worker` (the CLI records each adopted worker
  # home/unit there). Rebuilding this file without it silently unrecorded every
  # worker on the 2.6→2.7 update, so the next update could not reseed them.
  # Carry the array verbatim, exactly like `tailnet`.
  if [ -f "$file" ] && [ -n "${NODE:-}" ] && [ -x "$NODE" ]; then
    prior_tailnet="$("$NODE" -e 'const fs=require("fs");try{const o=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));if(o&&o.tailnet)process.stdout.write(JSON.stringify(o.tailnet))}catch{}' "$file" 2>/dev/null || true)"
    prior_workers="$("$NODE" -e 'const fs=require("fs");try{const o=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));if(o&&Array.isArray(o.workers)&&o.workers.length)process.stdout.write(JSON.stringify(o.workers))}catch{}' "$file" 2>/dev/null || true)"
  fi
  # Persist an explicit --no-tailnet / DSH_NO_TAILNET opt-out so the running
  # harness does not claim Tailscale by itself later. A later `dsh tailscale
  # serve` sets auto back to true.
  if tailnet_opt_out; then
    if [ -n "$prior_tailnet" ] && [ -n "${NODE:-}" ] && [ -x "$NODE" ]; then
      prior_tailnet="$("$NODE" -e 'const o=JSON.parse(process.argv[1]);o.auto=false;process.stdout.write(JSON.stringify(o))' "$prior_tailnet" 2>/dev/null || printf '%s' "$prior_tailnet")"
    elif [ -z "$prior_tailnet" ]; then
      prior_tailnet='{"enabled":false,"auto":false}'
    fi
  fi
  {
    printf '{\n'
    printf '  "prefix": "%s",\n' "$(json_escape "$PREFIX")"
    printf '  "version": "%s",\n' "$(json_escape "$VERSION")"
    printf '  "harnessDir": "%s",\n' "$(json_escape "${TREE_DIR_NAME:-$VERSION}")"
    printf '  "commit": "%s",\n' "$(json_escape "$BUILD_COMMIT")"
    printf '  "channel": "%s",\n' "$(json_escape "$CHANNEL")"
    printf '  "ref": "%s",\n' "$(json_escape "${REF:-$CHANNEL}")"
    printf '  "source": "%s",\n' "$(json_escape "$SOURCE")"
    printf '  "sourceUrl": "%s",\n' "$(json_escape "$SOURCE_URL")"
    printf '  "profile": "%s",\n' "$(json_escape "$PROFILE")"
    printf '  "profileSource": "%s",\n' "$(json_escape "$PROFILE_SOURCE")"
    printf '  "profileRef": "%s",\n' "$(json_escape "$PROFILE_REF")"
    printf '  "profileRefDerived": %s,\n' "$([ "$PROFILE_REF_DERIVED" = 1 ] && printf 'true' || printf 'false')"
    printf '  "binDir": "%s",\n' "$(json_escape "$BIN_DIR")"
    printf '  "dshHome": "%s",\n' "$(json_escape "$DSH_HOME")"
    printf '  "node": "%s",\n' "$(json_escape "$NODE")"
    printf '  "nodeOrigin": "%s",\n' "$(json_escape "$NODE_ORIGIN")"
    printf '  "pnpm": "%s",\n' "$(json_escape "$PNPM")"
    # null, never "": a blank string is not a unit name, and consumers that
    # fall back with ?? must see "absent".
    if [ -n "$SERVICE_UNIT" ]; then
      printf '  "serviceUnit": "%s",\n' "$(json_escape "$SERVICE_UNIT")"
    else
      printf '  "serviceUnit": null,\n'
    fi
    # Sticky --no-service: a later update must not install a background unit
    # the operator declined at install time.
    printf '  "serviceInstall": %s,\n' "$([ "$SERVICE_INSTALL" = 1 ] && printf 'true' || printf 'false')"
    # Loopback port the managed unit serves on. Consumers (`dsh web`,
    # `dsh tailscale`, unit rewrites) read it instead of assuming 3080, so a
    # deliberately non-default install stays attachable and exposeable.
    local web_port="${DSH_WEB_PORT:-3080}"
    case "$web_port" in ''|*[!0-9]*) web_port=3080;; esac
    if [ "$web_port" -lt 1 ] || [ "$web_port" -gt 65535 ]; then web_port=3080; fi
    printf '  "webPort": %s,\n' "$web_port"
    if [ -n "$prior_tailnet" ]; then
      printf '  "tailnet": %s,\n' "$prior_tailnet"
    fi
    if [ -n "$prior_workers" ]; then
      printf '  "workers": %s,\n' "$prior_workers"
    fi
    if [ -n "$CONTEXT_EMBEDDINGS_JSON" ]; then
      printf '  "contextEmbeddings": %s,\n' "$CONTEXT_EMBEDDINGS_JSON"
    fi
    printf '  "updatedAt": "%s"\n' "$now"
    printf '}\n'
  } > "$tmp" || return 1
  mv "$tmp" "$file" || return 1
  return 0
}

write_rc() {
  local marker="# dsh installer" path_line="export PATH=\"$BIN_DIR:\$PATH\""
  local login_shell bash_login zsh_dir fish_dir fish_line f

  # The login shell decides which startup file the shell actually reads.
  # $SHELL comes from the account database and may be a full path; a case
  # pattern (not a literal comparison) maps it to a bare name. When it is unset
  # only the POSIX login profile can be targeted.
  case "${SHELL:-}" in
    */bash|bash) login_shell=bash;;
    */zsh|zsh) login_shell=zsh;;
    */fish|fish) login_shell=fish;;
    *) login_shell="${SHELL:-}"; login_shell="${login_shell##*/}";;
  esac

  # Append the marker block once per file. Creates a file (and its directory)
  # the shell reads but that does not exist yet; never rewrites content.
  #
  # The marker check and append are not atomic: two installers running against
  # one HOME can both miss the marker and append the block twice. The duplicate
  # is benign (the PATH line is idempotent and the marker stops every later
  # run), and a lock file would risk a stale lock the installer never clears,
  # so single-operator concurrent runs are accepted rather than serialized.
  append_block() { # file line
    local file="$1" line="$2"
    if [ -f "$file" ] && grep -qF "$marker" "$file"; then return 0; fi
    mkdir -p "$(dirname "$file")" 2>/dev/null || { warn "could not create $(dirname "$file")"; return 0; }
    printf '\n%s\n%s\n' "$marker" "$line" >> "$file" || { warn "could not update $file"; return 0; }
    log "added $BIN_DIR to $file"
  }
  append_block_if_present() { # file line
    [ -f "$1" ] || return 0
    append_block "$1" "$2"
  }

  # bash login order: ~/.bash_profile, ~/.bash_login, ~/.profile. With no
  # bash-specific file, ~/.profile also serves sh/dash/ksh logins.
  bash_login=""
  for f in "$HOME/.bash_profile" "$HOME/.bash_login"; do
    if [ -f "$f" ]; then bash_login="$f"; break; fi
  done
  if [ -n "$bash_login" ] && [ "$login_shell" = bash ]; then
    append_block "$bash_login" "$path_line"
  else
    append_block "$HOME/.profile" "$path_line"
  fi

  # bash interactive non-login reads ~/.bashrc; create it only for a bash
  # login shell so other shells do not grow an rc they never read.
  if [ -f "$HOME/.bashrc" ] || [ "$login_shell" = bash ]; then
    append_block "$HOME/.bashrc" "$path_line"
  fi

  # zsh interactive reads ~/.zshrc, login reads ~/.zprofile. macOS defaults to
  # zsh since Catalina; an existing rc means the user runs zsh even when the
  # login shell is something else. ZDOTDIR overrides the rc directory.
  zsh_dir="${ZDOTDIR:-$HOME}"
  if [ "$OS" = darwin ] || [ "$login_shell" = zsh ] || [ -f "$zsh_dir/.zshrc" ] || [ -f "$zsh_dir/.zprofile" ]; then
    append_block "$zsh_dir/.zshrc" "$path_line"
  fi
  append_block_if_present "$zsh_dir/.zprofile" "$path_line"

  # fish reads $XDG_CONFIG_HOME/fish/config.fish (default ~/.config/fish).
  # Write it when fish is the login shell, or when fish is installed and a
  # config directory exists; an installed-but-unused fish grows no rc.
  fish_dir="${XDG_CONFIG_HOME:-$HOME/.config}/fish"
  fish_line="fish_add_path \"$BIN_DIR\""
  if [ "$login_shell" = fish ] || { command -v fish >/dev/null 2>&1 && [ -d "$fish_dir" ]; }; then
    append_block "$fish_dir/config.fish" "$fish_line"
  fi
}

# ── Service, backfill, migrations ───────────────────────────────────────────
# Read a unit file or plist on stdin: 0 when a command line in it runs this
# install. Only command lines count, and only on a path boundary, so /x/dsh
# never claims a unit of /x/dsh-other or one that merely mentions our data.
unit_text_belongs() {
  DSH_MATCH_PREFIX="$PREFIX" DSH_MATCH_SHIM="${BIN_DIR:+$BIN_DIR/dsh}" awk '
    function hit(line, needle, whole,   at, before, after, rest, base) {
      if (needle == "") return 0
      rest = line; base = 0
      while ((at = index(rest, needle)) > 0) {
        before = (base + at == 1) ? "" : substr(line, base + at - 1, 1)
        after = substr(line, base + at + length(needle), 1)
        if ((before == "" || index("= \t\"\047>:", before) > 0) && (!whole || after == "" || index(" \t\"\047<", after) > 0)) return 1
        base += at; rest = substr(line, base + 1)
      }
      return 0
    }
    /^[ \t]*ExecStart[ \t]*=/ || /<string>/ {
      p = ENVIRON["DSH_MATCH_PREFIX"]
      if (hit($0, p "/harness/", 0) || hit($0, p "/runtime/", 0) || hit($0, p "/bin/", 0) || hit($0, ENVIRON["DSH_MATCH_SHIM"], 1)) found = 1
    }
    END { exit found ? 0 : 1 }
  '
}

detect_service_unit() {
  local u line
  if command -v systemctl >/dev/null 2>&1 && systemctl --user list-units >/dev/null 2>&1; then
    for u in $(systemctl --user list-unit-files --type=service --no-legend 2>/dev/null | awk '{print $1}'); do
      if systemctl --user cat "$u" 2>/dev/null | unit_text_belongs; then printf '%s' "$u"; return 0; fi
    done
  fi
  if [ "$OS" = darwin ]; then
    for line in "$HOME/Library/LaunchAgents"/*.plist; do
      [ -f "$line" ] || continue
      if unit_text_belongs < "$line"; then basename "$line" .plist; return 0; fi
    done
  fi
  return 0
}

# launchd keeps a per-user "disabled" mark for a label even after its plist is
# gone, and refuses every bootstrap while it is set. Uninstallers up to 2.83 set
# that mark, so a later install could never start its service.
launchagent_enable() { # label
  launchctl enable "gui/$(id -u)/$1" >/dev/null 2>&1 || true
}

# Reload a LaunchAgent after its plist changed (or to (re)load it at all).
# kickstart alone keeps the OLD job definition when the file was rewritten —
# the real-device incident where a tailnet trusted-hosts write made every
# subsequent restart fail until the job was fully reloaded. bootout of a job
# that is not loaded is not an error, so the sequence is idempotent.
# Returns 0 loaded+kicked, 1 bootstrap failed with a GUI domain present,
# 2 no GUI login session (headless/SSH-only Mac; the job loads at next login).
launchagent_reload() { # label plist
  local label="$1" plist="$2" uid attempt waited
  uid="$(id -u)"
  launchctl bootout "gui/$uid/$label" >/dev/null 2>&1 || true
  # launchd tears the old job down asynchronously: a bootstrap that lands
  # while the job is still unloading fails (the real-device log showed the
  # restart failing and the health retry succeeding seconds later). Wait
  # bounded for the job to disappear, then retry bootstrap a few times.
  waited=0
  while [ "$waited" -lt 50 ] && launchctl print "gui/$uid/$label" >/dev/null 2>&1; do
    sleep 0.1
    waited=$((waited + 1))
  done
  launchagent_enable "$label"
  attempt=1
  while [ "$attempt" -le 3 ]; do
    if launchctl bootstrap "gui/$uid" "$plist" >/dev/null 2>&1; then
      launchctl kickstart -k "gui/$uid/$label" >/dev/null 2>&1 || true
      return 0
    fi
    attempt=$((attempt + 1))
    [ "$attempt" -le 3 ] && sleep 0.7
  done
  launchctl print "gui/$uid" >/dev/null 2>&1 || return 2
  return 1
}

# The loopback port the Web UI listens on: an explicit env override, else the
# `--port` baked into the installed unit, else the managed default. The 1.137
# macOS crash loop was a loaded job still running the OLD Homebrew Node while
# the plist named the managed runtime; the checks below compare the live job
# with the file instead of trusting "loaded".
web_listen_port() {
  local port="${DSH_WEB_PORT:-}" unit_file=""
  case "$port" in ''|*[!0-9]*) port="";; esac
  if [ -z "$port" ] && [ -n "${SERVICE_UNIT:-}" ]; then
    case "$OS" in
      linux) unit_file="$HOME/.config/systemd/user/$SERVICE_UNIT";;
      darwin) unit_file="$HOME/Library/LaunchAgents/$SERVICE_UNIT.plist";;
    esac
    if [ -f "$unit_file" ]; then
      case "$OS" in
        linux)
          port="$(sed -n 's/.*--port[ =]*\([0-9][0-9]*\).*/\1/p' "$unit_file" | head -n 1)"
          ;;
        darwin)
          port="$(awk '/<string>--port<\/string>/{getline; gsub(/[^0-9]/, ""); print; exit}' "$unit_file")"
          ;;
      esac
    fi
  fi
  case "$port" in ''|*[!0-9]*) port=3080;; esac
  printf '%s' "$port"
}

# First token of the program a launchd plist starts (ProgramArguments[0] or
# Program).
launchagent_plist_program() { # plist
  awk '
    /<key>ProgramArguments<\/key>/ { inargs = 1; inprog = 0 }
    /<key>Program<\/key>/ { inprog = 1; inargs = 0 }
    (inargs || inprog) {
      if (match($0, /<string>[^<]*<\/string>/)) {
        s = substr($0, RSTART + 8, RLENGTH - 17)
        print s
        exit
      }
    }
  ' "$1" 2>/dev/null
}

# The program launchd reports for the loaded job.
launchagent_running_program() { # label
  launchctl print "gui/$(id -u)/$1" 2>/dev/null \
    | sed -n 's/^[[:space:]]*program = //p' | head -n 1
}

# Verify the loaded launchd job actually runs the program its plist names. A
# kickstart after a plist rewrite keeps the OLD definition on macOS, so the
# file can name the managed Node while the job still runs Homebrew Node.
launchagent_verify() { # label plist -> 0 match/unknown, 1 mismatch
  local label="$1" plist="$2" want running
  [ -f "$plist" ] || return 0
  want="$(launchagent_plist_program "$plist")"
  running="$(launchagent_running_program "$label")"
  [ -n "$want" ] && [ -n "$running" ] || return 0
  if [ "$want" != "$running" ]; then
    warn "service: loaded $label runs '$running' but the plist names '$want'"
    return 1
  fi
  return 0
}

# Verify systemd loaded the ExecStart the unit file declares (daemon-reload).
systemd_verify_execstart() { # unit -> 0 match/unknown, 1 mismatch
  local unit="$1" want running want_path
  command -v systemctl >/dev/null 2>&1 || return 0
  want="$(systemctl --user cat "$unit" 2>/dev/null | sed -n 's/^ExecStart=//p' | head -n 1)"
  running="$(systemctl --user show -p ExecStart --value "$unit" 2>/dev/null || true)"
  [ -n "$want" ] && [ -n "$running" ] || return 0
  want_path="${want%% *}"
  case "$running" in
    *"$want"*|*"$want_path"*) return 0;;
  esac
  warn "service: loaded $unit ExecStart does not match the unit file"
  warn "service:   unit:    $want"
  warn "service:   running: $(printf '%s' "$running" | cut -c1-240)"
  return 1
}

# Print the tail of the Web log (the Host's stdout/stderr target) so a failed
# health check names the actual crash instead of a bare "service FAIL".
#
# A systemd user unit has no StandardOutput= target (only launchd pins one), so
# a Linux service that dies before writing $DSH_HOME/logs/web.log leaves the
# file absent: the 1.137 crash loop would then report "service FAIL" with no
# cause. Fall back to the unit's journal so both platforms name the crash.
web_log_tail() { # [lines]
  local n="${1:-20}" logf="${DSH_HOME:-$HOME/.dsh}/logs/web.log" journal=""
  if [ -s "$logf" ]; then
    say "  health: last $n line(s) of $logf:"
    tail -n "$n" "$logf" 2>/dev/null | sed 's/^/    /'
    return 0
  fi
  if [ "${OS:-}" = linux ] && [ -n "${SERVICE_UNIT:-}" ] && command -v journalctl >/dev/null 2>&1; then
    journal="$(journalctl --user -u "$SERVICE_UNIT" -n "$n" --no-pager 2>/dev/null || true)"
    if [ -n "$journal" ]; then
      say "  health: last $n line(s) of journalctl --user -u $SERVICE_UNIT:"
      printf '%s\n' "$journal" | sed 's/^/    /'
      return 0
    fi
  fi
  log "health: no web log at $logf"
}

# Bounded HTTP liveness probe on loopback. 2xx/3xx and 401/403 (auth expected)
# mean the Host answered; anything else keeps retrying until the deadline. A
# service generation that keeps changing is a crash loop, failed early.
WEB_HEALTH_PORT=""
WEB_HEALTH_CODE=""
web_health_probe() { # [timeout-seconds] -> 0 alive, 2 no curl, 1 dead
  local timeout="${1:-${DSH_HEALTH_TIMEOUT:-90}}" port code gen last_gen changes=0 deadline
  command -v curl >/dev/null 2>&1 || return 2
  port="$(web_listen_port)"
  WEB_HEALTH_PORT="$port"
  deadline=$((SECONDS + timeout))
  last_gen="$(service_generation "${SERVICE_UNIT:-}")"
  while [ "$SECONDS" -lt "$deadline" ]; do
    code="$(curl -s -o /dev/null -w '%{http_code}' --connect-timeout 2 --max-time 3 "http://127.0.0.1:$port/" 2>/dev/null || true)"
    case "$code" in
      2*|3*|401|403)
        WEB_HEALTH_CODE="$code"
        return 0
        ;;
    esac
    gen="$(service_generation "${SERVICE_UNIT:-}")"
    if [ -n "$gen" ] && [ "$gen" != "$last_gen" ]; then
      changes=$((changes + 1))
      last_gen="$gen"
      if [ "$changes" -ge 3 ]; then
        WEB_HEALTH_CODE="${code:-none}"
        log "health: $SERVICE_UNIT is restart-looping (activation changed $changes times while probing port $port)"
        return 1
      fi
    fi
    sleep 2
  done
  WEB_HEALTH_CODE="${code:-none}"
  return 1
}

restart_service() {
  if [ -z "$SERVICE_UNIT" ]; then
    log "service: no unit recorded for this install; not restarting anything"
    return 0
  fi
  log "service: restarting $SERVICE_UNIT"
  # A direct restart stops the unit's whole process tree. When the update runs
  # outside a turn (a plain terminal, the detached UI apply) this is the only
  # restart we can do, but an in-flight agent turn in that service would be
  # aborted — say so instead of killing it silently. The in-service path
  # delegates through the after-turn marker and never reaches here mid-turn.
  if unit_is_active "$SERVICE_UNIT"; then
    warn "service: restarting $SERVICE_UNIT now interrupts any agent turn still running in it; run 'dsh restart --after-turn' if a turn must finish first"
  fi
  case "$OS" in
    linux)
      # Rewrite-aware: daemon-reload before restart so the new unit file (the
      # managed-Node ExecStart written by refresh_service_runtime) is the one
      # systemd starts, then verify the loaded ExecStart matches the file.
      systemctl --user daemon-reload >/dev/null 2>&1 \
        || warn "service: systemctl --user daemon-reload failed"
      systemctl --user restart "$SERVICE_UNIT" || warn "service restart failed"
      systemd_verify_execstart "$SERVICE_UNIT" \
        || warn "service: restart it manually after 'systemctl --user daemon-reload': $SERVICE_UNIT"
      ;;
    darwin)
      # A plist rewrite (tailnet trusted hosts, profile refresh, a new tree's
      # paths, the managed-Node runtime) is invisible to kickstart alone: macOS
      # keeps the OLD job definition until the job is fully reloaded. The 1.137
      # incident was exactly this — the plist named the managed Node 24 while
      # the loaded job kept running Homebrew Node 25 (runs = 95). Always go
      # through bootout -> bootstrap -> kickstart, then verify the live job's
      # program is the one the plist names, and reload once more if it is not.
      # A headless/SSH-only Mac has no GUI domain, so the unit simply loads at
      # the next desktop login and the update is not a failure.
      local uid plist rc
      uid="$(id -u)"
      plist="$HOME/Library/LaunchAgents/$SERVICE_UNIT.plist"
      launchagent_enable "$SERVICE_UNIT"
      if [ ! -f "$plist" ]; then
        if launchctl print "gui/$uid/$SERVICE_UNIT" >/dev/null 2>&1; then
          launchctl kickstart -k "gui/$uid/$SERVICE_UNIT" >/dev/null 2>&1 \
            && log "service: restarted $SERVICE_UNIT (job loaded; no plist on disk)" \
            || warn "service restart failed"
        else
          warn "service restart failed: launchd unit $SERVICE_UNIT is not loaded and $plist does not exist; run 'dsh service install'"
        fi
      else
        local kicked=0
        if [ "${SERVICE_UNIT_CHANGED:-0}" != 1 ] \
          && launchctl print "gui/$uid/$SERVICE_UNIT" >/dev/null 2>&1; then
          if launchctl kickstart -k "gui/$uid/$SERVICE_UNIT" >/dev/null 2>&1 \
            && launchagent_verify "$SERVICE_UNIT" "$plist"; then
            kicked=1
            log "service: restarted $SERVICE_UNIT (kickstart)"
          else
            # Kickstart failed or the loaded definition does not match the
            # plist: the full reload below is the remedy.
            SERVICE_UNIT_CHANGED=1
          fi
        fi
        if [ "$kicked" != 1 ]; then
          launchagent_reload "$SERVICE_UNIT" "$plist"
          rc=$?
          case "$rc" in
            0)
              log "service: reloaded $SERVICE_UNIT (bootout/bootstrap/kickstart)"
              if ! launchagent_verify "$SERVICE_UNIT" "$plist"; then
                warn "service: live job still differs from the plist; reloading once more"
                launchagent_reload "$SERVICE_UNIT" "$plist" >/dev/null 2>&1 || true
                launchagent_verify "$SERVICE_UNIT" "$plist" \
                  || warn "service: reloading the job did not pick up $plist; run 'dsh service install --force' and re-check 'launchctl print gui/$uid/$SERVICE_UNIT'"
              fi
              ;;
            2) log "service: no GUI login session for gui/$uid (headless or SSH-only Mac); $SERVICE_UNIT starts at the next desktop login";;
            *) warn "service restart failed: launchctl bootstrap gui/$uid '$plist'";;
          esac
        fi
      fi
      ;;
  esac
  return 0
}

# ── One-stop update sequencing ─────────────────────────────────────────────
# The old behavior switched `current` and rewrote the profile while the old
# Host was still watching it, so HMR raced the installer's writes (nested
# transactions, a lock held through shutdown, duplicate restarts). The update
# now stops the unit, rewrites, switches, starts once, waits for health, and
# runs the backfill against that one runtime.

# Create the marker HMR consults before running any reload. The old Host keeps
# serving but ignores file events while the installer owns the profile tree.
installer_hold_begin() {
  [ -n "${INSTALLER_HOLD_FILE:-}" ] && return 0
  INSTALLER_HOLD_FILE="${DSH_HOME:-$HOME/.dsh}/.dsh-installer-writes"
  mkdir -p "$(dirname "$INSTALLER_HOLD_FILE")" 2>/dev/null || { INSTALLER_HOLD_FILE=""; return 0; }
  printf '%s\n' "$$" > "$INSTALLER_HOLD_FILE" 2>/dev/null || INSTALLER_HOLD_FILE=""
  return 0
}

installer_hold_end() {
  [ -n "${INSTALLER_HOLD_FILE:-}" ] && rm -f "$INSTALLER_HOLD_FILE" 2>/dev/null
  INSTALLER_HOLD_FILE=""
  return 0
}

# Stop the installed unit before the profile/tree swap. Only a running unit is
# relevant; a missing or inactive one leaves the update's existing behavior.
stop_service_for_update() {
  [ -n "$SERVICE_UNIT" ] || return 0
  unit_is_active "$SERVICE_UNIT" || return 0
  case "$OS" in
    linux) command -v systemctl >/dev/null 2>&1 || return 0;;
    darwin) command -v launchctl >/dev/null 2>&1 || return 0;;
    *) return 0;;
  esac
  substep_info "service: stopping $SERVICE_UNIT before replacing the profile"
  case "$OS" in
    linux)
      systemctl --user stop "$SERVICE_UNIT" >/dev/null 2>&1 || true
      ;;
    darwin)
      launchctl bootout "gui/$(id -u)/$SERVICE_UNIT" >/dev/null 2>&1 || true
      ;;
  esac
  local waited=0
  while [ "$waited" -lt 150 ] && unit_is_active "$SERVICE_UNIT"; do
    sleep 0.2
    waited=$((waited + 1))
  done
  if unit_is_active "$SERVICE_UNIT"; then
    warn "service: $SERVICE_UNIT did not stop; refusing to rewrite its profile under a running Host"
    return 1
  fi
  SERVICE_STOPPED_FOR_UPDATE=1
  return 0
}

# After a rollback still cannot start the previous release, the blocker is
# outside the harness tree: usually an operator drop-in whose ExecStartPre
# exits non-zero. Point at it precisely instead of leaving the box dark.
rollback_unit_dropin_hint() { # unit
  local dir="$HOME/.config/systemd/user/$1.d" f
  [ -d "$dir" ] || return 0
  for f in "$dir"/*.conf; do
    [ -f "$f" ] || continue
    if grep -Eq '^ExecStartPre=[^-]' "$f" 2>/dev/null; then
      warn "  $f has a blocking ExecStartPre (no '-' prefix): any non-zero exit stops the Web from starting"
    fi
  done
}

# Start the unit exactly once after the swap; the caller proves health next.
start_service_after_update() {
  [ -n "$SERVICE_UNIT" ] || return 0
  case "$OS" in
    linux)
      systemctl --user daemon-reload >/dev/null 2>&1 || warn "service: systemctl --user daemon-reload failed"
      systemctl --user reset-failed "$SERVICE_UNIT" >/dev/null 2>&1 || true
      if ! systemctl --user start "$SERVICE_UNIT"; then
        warn "service: could not start $SERVICE_UNIT after the switch"
        # Name the cause: a failing ExecStartPre (operator drop-in) or a boot
        # crash is otherwise invisible behind a bare "could not start".
        web_log_tail 15
        return 1
      fi
      systemd_verify_execstart "$SERVICE_UNIT" \
        || warn "service: restart it manually after 'systemctl --user daemon-reload': $SERVICE_UNIT"
      ;;
    darwin)
      local plist="$HOME/Library/LaunchAgents/$SERVICE_UNIT.plist" rc
      if [ -f "$plist" ]; then
        launchagent_reload "$SERVICE_UNIT" "$plist"
        rc=$?
        [ "$rc" = 2 ] && return 0
        [ "$rc" = 0 ] || { warn "service: could not start $SERVICE_UNIT after the switch"; return 1; }
      fi
      ;;
  esac
  SERVICE_STARTED_AFTER_UPDATE=1
  return 0
}

# EXIT-trap safety net: a failure after the stop but before the single start
# leaves the unit down; bring the previous tree back up.
recover_stopped_service_on_exit() {
  [ "${SERVICE_STOPPED_FOR_UPDATE:-0}" = 1 ] || return 0
  [ "${SERVICE_STARTED_AFTER_UPDATE:-0}" = 1 ] && return 0
  [ -n "${SERVICE_UNIT:-}" ] || return 0
  case "${OS:-}" in
    linux)
      command -v systemctl >/dev/null 2>&1 && systemctl --user start "$SERVICE_UNIT" >/dev/null 2>&1 || true
      ;;
    darwin)
      local plist="$HOME/Library/LaunchAgents/$SERVICE_UNIT.plist"
      command -v launchctl >/dev/null 2>&1 && [ -f "$plist" ] && launchctl bootstrap "gui/$(id -u)" "$plist" >/dev/null 2>&1 || true
      ;;
  esac
  return 0
}

service_unit_present() { # unit -> 0 when the service manager knows the unit
  local u="$1"
  [ -n "$u" ] || return 1
  case "$OS" in
    linux)
      command -v systemctl >/dev/null 2>&1 && systemctl --user cat "$u" >/dev/null 2>&1
      ;;
    darwin)
      [ -f "$HOME/Library/LaunchAgents/$u.plist" ]
      ;;
    *) return 1;;
  esac
}

# Node-runtime migration: an existing generated unit may still ExecStart a
# pre-Node-24 path (an nvm or distro binary). Once a managed runtime exists,
# rewrite the unit so it rides <prefix>/runtime/node/current. Foreign units
# (no generated marker) are never touched. Safe to call from both the plain
# update path and the two-phase apply path, and it never starts the unit
# (--no-start); the caller's restart owns that.
refresh_service_runtime() {
  local cli="$HARNESS/apps/cli/lib/bin.js" out managed unit_file marker before_hash after_hash
  [ "${SERVICE_INSTALL:-1}" = 1 ] && [ "${DSH_NO_SERVICE:-0}" != 1 ] || return 0
  [ -n "$SERVICE_UNIT" ] || return 0
  service_unit_present "$SERVICE_UNIT" || return 0
  managed="$PREFIX/runtime/node/current/bin/node"
  case "$OS" in
    linux) unit_file="$HOME/.config/systemd/user/$SERVICE_UNIT"; marker='# Generated by dsh service install';;
    darwin) unit_file="$HOME/Library/LaunchAgents/$SERVICE_UNIT.plist"; marker='<!-- Generated by dsh service install -->';;
    *) unit_file=""; marker="";;
  esac
  [ -f "$cli" ] && [ -x "$managed" ] && [ -n "$unit_file" ] && [ -f "$unit_file" ] || return 0
  grep -Fq "$marker" "$unit_file" || return 0
  # A unit already on the managed runtime still needs the session-environment
  # repair (PATH + DSH_BIN) that lets `dsh` be reachable from inside a turn.
  if grep -Fq "$managed" "$unit_file" \
    && grep -Fq "DSH_BIN=" "$unit_file" \
    && grep -Fq "PATH=" "$unit_file"; then
    return 0
  fi
  before_hash="$(cksum < "$unit_file" 2>/dev/null || true)"
  log "service: rewriting $SERVICE_UNIT to the managed Node runtime $managed"
  if out="$("$NODE" "$cli" service install --force --no-start 2>&1)"; then
    after_hash="$(cksum < "$unit_file" 2>/dev/null || true)"
    [ "$before_hash" != "$after_hash" ] && SERVICE_UNIT_CHANGED=1
    substep_ok "Background service runtime updated to $managed ($SERVICE_UNIT)"
    if [ "$OS" = linux ]; then
      systemctl --user daemon-reload >/dev/null 2>&1 \
        || warn "service: systemctl --user daemon-reload failed after rewriting $SERVICE_UNIT"
    fi
  else
    warn "service: runtime rewrite failed ($(printf '%s' "$out" | tail -n 1)); run 'dsh service install --force' manually"
  fi
  return 0
}

# Bring an existing unit in line with the plist/unit file on disk, start it,
# and require a real HTTP answer. A unit that is merely "installed" is not
# health: the macOS incident left a stale com.enpoi.dsh-web loaded while the
# fresh plist was ignored, and the installer still printed success.
#
# Returns 0 serving, 2 written-but-not-startable because there is no GUI login
# session (headless/SSH-only Mac; it starts at the next login), 1 failed.
ensure_service_loaded() { # [health-timeout]
  local unit="${SERVICE_UNIT:-}" timeout="${1:-${DSH_HEALTH_TIMEOUT:-60}}" rc plist
  [ -n "$unit" ] || return 0
  case "$OS" in
    linux)
      systemctl --user daemon-reload >/dev/null 2>&1 \
        || warn "service: systemctl --user daemon-reload failed"
      systemctl --user enable "$unit" >/dev/null 2>&1 || true
      if ! unit_is_active "$unit" || ! systemd_verify_execstart "$unit"; then
        substep_info "service: reloading $unit (inactive or stale definition)"
        systemctl --user reset-failed "$unit" >/dev/null 2>&1 || true
        systemctl --user restart "$unit" >/dev/null 2>&1 \
          || warn "service: systemctl --user restart $unit failed"
      fi
      ;;
    darwin)
      plist="$HOME/Library/LaunchAgents/$unit.plist"
      launchagent_enable "$unit"
      if [ ! -f "$plist" ]; then
        if launchctl print "gui/$(id -u)/$unit" >/dev/null 2>&1; then
          launchctl kickstart -k "gui/$(id -u)/$unit" >/dev/null 2>&1 || true
        else
          warn "service: $unit is not loaded and $plist does not exist; run 'dsh service install'"
          return 1
        fi
      elif ! launchagent_verify "$unit" "$plist"; then
        substep_info "service: reloading $unit (loaded job differs from the plist)"
        launchagent_reload "$unit" "$plist"
        rc=$?
        case "$rc" in
          0) launchagent_verify "$unit" "$plist" || launchagent_reload "$unit" "$plist" >/dev/null 2>&1 || true;;
          2) return 2;;
          *) warn "service: launchctl bootstrap gui/$(id -u) '$plist' failed"; return 1;;
        esac
      elif ! launchctl print "gui/$(id -u)/$unit" >/dev/null 2>&1; then
        launchagent_reload "$unit" "$plist"
        rc=$?
        [ "$rc" = 2 ] && return 2
        [ "$rc" = 0 ] || { warn "service: could not load $unit"; return 1; }
      else
        launchctl kickstart -k "gui/$(id -u)/$unit" >/dev/null 2>&1 || true
      fi
      ;;
    *) return 1;;
  esac
  if [ "${DSH_HEALTH_SKIP_HTTP:-0}" = 1 ]; then return 0; fi
  web_health_probe "$timeout"
  rc=$?
  case "$rc" in
    0) return 0;;
    2) substep_info "service: curl is unavailable; liveness could not be probed"; return 0;;
  esac
  warn "service: $unit is loaded but the Web UI did not answer; retrying once"
  case "$OS" in
    linux)
      systemctl --user daemon-reload >/dev/null 2>&1 || true
      systemctl --user restart "$unit" >/dev/null 2>&1 || true
      ;;
    darwin)
      plist="$HOME/Library/LaunchAgents/$unit.plist"
      [ -f "$plist" ] && launchagent_reload "$unit" "$plist" >/dev/null 2>&1 || true
      ;;
  esac
  web_health_probe "$timeout"
  rc=$?
  if [ "$rc" = 0 ] || [ "$rc" = 2 ]; then return 0; fi
  warn "service: FAIL — $unit did not serve the Web UI on 127.0.0.1:$(web_listen_port) after a reload"
  web_log_tail 30
  return 1
}

ensure_service() {
  if [ "${SERVICE_INSTALL:-1}" != 1 ] || [ "${DSH_NO_SERVICE:-0}" = 1 ]; then
    log "service: install disabled; leaving any existing unit untouched"
    return 0
  fi
  local cli="$HARNESS/apps/cli/lib/bin.js" out rc
  if [ -n "$SERVICE_UNIT" ] && service_unit_present "$SERVICE_UNIT"; then
    refresh_service_runtime
    log "service: unit $SERVICE_UNIT already installed; ensuring it is loaded with the current definition"
    ensure_service_loaded
    rc=$?
    case "$rc" in
      0) substep_ok "Background service verified serving${SERVICE_UNIT:+ ($SERVICE_UNIT)}"; return 0;;
      2) substep_info "Background service written${SERVICE_UNIT:+ ($SERVICE_UNIT)}; it starts at the next desktop login (no GUI session)"; return 0;;
      *) return 1;;
    esac
  fi
  [ -f "$cli" ] || { warn "service: no CLI at $cli; skipping service install"; return 0; }
  log "service: installing the background web service (login persistence)"
  if out="$("$NODE" "$cli" service install 2>&1)"; then
    SERVICE_UNIT="$(json_field "$PREFIX/harness/install-state.json" serviceUnit)"
    case "$out" in
      *"installed and started"*) substep_ok "Background service installed and started${SERVICE_UNIT:+ ($SERVICE_UNIT)}";;
      *) substep_ok "Background service installed${SERVICE_UNIT:+ ($SERVICE_UNIT)} (not started; run 'dsh service start')";;
    esac
    # Even a just-installed unit must prove it serves: a stale loaded job on
    # macOS made `service install` exit 0 while the Web was down.
    ensure_service_loaded
    rc=$?
    case "$rc" in
      0) return 0;;
      2) substep_info "Background service written; it starts at the next desktop login (no GUI session)"; return 0;;
      *) return 1;;
    esac
  else
    warn "service: install failed ($(printf '%s' "$out" | tail -n 1)); run 'dsh service install' manually"
    return 1
  fi
  return 0
}

# ── Update self-restart safety ──────────────────────────────────────────────
# A `dsh update` started from inside the managed unit (a session shell or a
# model tool call) is a child of the unit's main process. Restarting the unit
# directly stops that whole process tree: the update dies mid-flight and the
# service stays down. The helpers below detect that position from observable
# process state and delegate the restart instead:
#   - a turn is in flight (a model shell call carries DSH_SESSION_ID but not
#     DSH_PTY_SESSION_ID): write the after-turn marker consumed by the web
#     watcher (apps/cli/src/restart-after-turn.ts), which restarts between
#     turns and never inside one;
#   - otherwise: restart from a detached process outside the unit's tree;
# and either way a detached verifier confirms the unit comes back, starting or
# bootstrapping it when it does not, and records the outcome in the install log.

darwin_service_pid() { # unit -> live pid, empty when loaded-but-idle or unknown
  command -v launchctl >/dev/null 2>&1 || return 0
  launchctl print "gui/$(id -u)/$1" 2>/dev/null \
    | sed -n 's/^[[:space:]]*pid = \([0-9][0-9]*\).*$/\1/p' | head -n 1
}

service_main_pid() { # unit -> main process, empty when the unit is down/unknown
  local pid
  case "$OS" in
    linux)
      command -v systemctl >/dev/null 2>&1 || return 0
      pid="$(systemctl --user show -p MainPID --value "$1" 2>/dev/null || true)"
      case "$pid" in ''|0|*[!0-9]*) return 0;; esac
      # PID 1 is init, never a user unit's main process; refusing it also keeps
      # a bogus answer from matching every ancestor chain.
      [ "$pid" -gt 1 ] || return 0
      printf '%s' "$pid"
      ;;
    darwin)
      darwin_service_pid "$1"
      ;;
  esac
}

pid_is_ancestor() { # ancestor descendant -> 0 when ancestor is on the parent chain
  local want="$1" cur="$2" parent hops=0
  [ -n "$want" ] && [ -n "$cur" ] || return 1
  while [ "$hops" -lt 256 ]; do
    [ "$cur" = "$want" ] && return 0
    case "$cur" in ''|*[!0-9]*) return 1;; esac
    [ "$cur" -gt 1 ] || return 1
    parent="$(ps -o ppid= -p "$cur" 2>/dev/null | tr -d ' ')"
    case "$parent" in ''|*[!0-9]*) return 1;; esac
    [ "$parent" = "$cur" ] && return 1
    cur="$parent"
    hops=$((hops + 1))
  done
  return 1
}

running_under_service() { # 0 when this process tree is inside the managed unit
  [ -n "${SERVICE_UNIT:-}" ] || return 1
  local pid
  pid="$(service_main_pid "$SERVICE_UNIT")"
  [ -n "$pid" ] || return 1
  pid_is_ancestor "$pid" "$$"
}

unit_is_active() { # unit -> 0 when the service manager reports it running
  case "$OS" in
    linux)
      command -v systemctl >/dev/null 2>&1 || return 1
      systemctl --user is-active --quiet "$1" 2>/dev/null
      ;;
    darwin)
      [ -n "$(darwin_service_pid "$1")" ]
      ;;
    *) return 1;;
  esac
}

service_generation() { # unit -> token that changes on each activation
  case "$OS" in
    linux)
      command -v systemctl >/dev/null 2>&1 || return 0
      systemctl --user show -p ActiveEnterTimestampMonotonic --value "$1" 2>/dev/null | tr -d ' \n'
      ;;
    darwin)
      darwin_service_pid "$1"
      ;;
  esac
}

guard_kick_service() { # unit -> 0 when the restart request was issued
  case "$OS" in
    linux)
      systemctl --user restart "$1" >/dev/null 2>&1
      ;;
    darwin)
      local uid plist
      uid="$(id -u)"
      plist="$HOME/Library/LaunchAgents/$1.plist"
      if launchctl print "gui/$uid/$1" >/dev/null 2>&1; then
        launchctl kickstart -k "gui/$uid/$1" >/dev/null 2>&1
      elif [ -f "$plist" ]; then
        launchagent_enable "$1"
        launchctl bootstrap "gui/$uid" "$plist" >/dev/null 2>&1
      else
        return 1
      fi
      ;;
    *) return 1;;
  esac
}

start_or_bootstrap_service() { # 0 when the unit was started or loaded
  case "$OS" in
    linux)
      systemctl --user reset-failed "$SERVICE_UNIT" >/dev/null 2>&1 || true
      systemctl --user start "$SERVICE_UNIT" >/dev/null 2>&1
      ;;
    darwin)
      local uid plist
      uid="$(id -u)"
      plist="$HOME/Library/LaunchAgents/$SERVICE_UNIT.plist"
      if launchctl print "gui/$uid/$SERVICE_UNIT" >/dev/null 2>&1; then
        launchctl kickstart "gui/$uid/$SERVICE_UNIT" >/dev/null 2>&1
      elif [ -f "$plist" ]; then
        launchagent_enable "$SERVICE_UNIT"
        launchctl bootstrap "gui/$uid" "$plist" >/dev/null 2>&1
      else
        return 1
      fi
      ;;
    *) return 1;;
  esac
}

# Write the after-turn marker consumed by the web watcher. The JSON matches
# `RestartMarker` (apps/cli/src/restart-after-turn.ts); the scripts spec parses
# this file with the module's own `parseRestartMarker`, so schema drift fails a
# test. Atomic temp+rename, so a re-run overwrites instead of duplicating.
write_restart_marker() { # session
  local session="$1" dir="$DSH_HOME/state" path="$DSH_HOME/state/restart-after-turn.json" tmp
  local now_ms max_wait deadline_ms marker_profile
  # The watcher belongs to the profile the unit booted; a tool call carries
  # that profile in DSH_PROFILE (packages/shell/shell-env), which outranks the
  # recorded install profile when they differ.
  marker_profile="${DSH_PROFILE:-$PROFILE}"
  now_ms="$(( $(date +%s) * 1000 ))"
  max_wait="${DSH_RESTART_MAX_WAIT:-600}"
  case "$max_wait" in ''|*[!0-9]*) max_wait=600;; esac
  max_wait="$((max_wait * 1000))"
  deadline_ms="$(( now_ms + max_wait ))"
  mkdir -p "$dir" 2>/dev/null || { warn "service: could not create $dir for the restart marker"; return 1; }
  tmp="$path.$$.tmp"
  if ! cat > "$tmp" <<EOF
{
  "version": 1,
  "sessionId": "$(json_escape "$session")",
  "unit": "$(json_escape "$SERVICE_UNIT")",
  "profile": "$(json_escape "$marker_profile")",
  "requestedAt": $now_ms,
  "deadline": $deadline_ms,
  "requestedBy": "pid $$ (dsh update)",
  "waitAll": true
}
EOF
  then
    rm -f "$tmp" 2>/dev/null
    warn "service: could not write the restart marker $path"
    return 1
  fi
  if mv -f "$tmp" "$path" 2>/dev/null; then
    log "service: after-turn restart of $SERVICE_UNIT scheduled for session $session ($path)"
    return 0
  fi
  rm -f "$tmp" 2>/dev/null
  warn "service: could not write the restart marker $path"
  return 1
}

# The detached restart plan `fireDetachedRestart` uses
# (apps/cli/src/restart-after-turn.ts): Linux prefers a transient user unit, so
# the restart outlives this process's cgroup; macOS kickstarts the label.
fire_detached_restart() { # unit
  case "$OS" in
    linux)
      if command -v systemd-run >/dev/null 2>&1; then
        systemd-run --user --collect --quiet -- systemctl --user restart "$1" >/dev/null 2>&1 && return 0
      fi
      if command -v setsid >/dev/null 2>&1; then
        setsid systemctl --user restart "$1" >/dev/null 2>&1 < /dev/null 9>&- &
      else
        systemctl --user restart "$1" >/dev/null 2>&1 < /dev/null 9>&- &
      fi
      return 0
      ;;
    darwin)
      command -v launchctl >/dev/null 2>&1 || return 1
      launchctl kickstart -k "gui/$(id -u)/$1" >/dev/null 2>&1
      ;;
    *) return 1;;
  esac
}

# Stage and start the detached verifier: a copy of this script running the
# internal --service-guard mode outside the target unit's process tree. Linux
# uses a transient user unit; macOS a transient submitted job; plain
# setsid/nohup is the best-effort fallback when neither is available.
spawn_service_guard() { # baseline expect_restart timeout [backfill_tree]
  local baseline="$1" expect="$2" timeout="$3" script token label guard_log guard_src guard_tmp
  local guard_args
  script="$PREFIX/logs/dsh-service-guard.sh"
  mkdir -p "$PREFIX/logs" 2>/dev/null || script=""
  guard_src=""
  if [ -n "$script" ]; then
    if [ -f "$SELF" ]; then
      guard_src="$SELF"
    elif [ -f "$HARNESS/scripts/install.sh" ]; then
      guard_src="$HARNESS/scripts/install.sh"
    fi
  fi
  if [ -n "$guard_src" ]; then
    # Stage beside the target and rename over it: a verifier from an earlier
    # update may still be reading the old file, and cp truncation in place
    # would corrupt its running script.
    guard_tmp="$script.$$.tmp"
    if cp "$guard_src" "$guard_tmp" 2>/dev/null && mv -f "$guard_tmp" "$script" 2>/dev/null; then
      chmod +x "$script" 2>/dev/null || true
    else
      rm -f "$guard_tmp" 2>/dev/null
      script=""
    fi
  else
    script=""
  fi
  if [ -z "$script" ]; then
    log "service-guard: could not stage a verifier under $PREFIX/logs; skipping post-restart verification"
    return 0
  fi
  guard_log="$PREFIX/logs/service-guard.log"
  guard_args=(--service-guard --service-unit "$SERVICE_UNIT" --prefix "$PREFIX" --dsh-home "$DSH_HOME" --guard-timeout "$timeout" --guard-home "${HOME:-}")
  [ -n "$baseline" ] && guard_args+=(--guard-baseline "$baseline")
  [ "$expect" = 1 ] && guard_args+=(--guard-expect-restart)
  if [ -n "${4:-}" ]; then
    guard_args+=(--guard-backfill-tree "$4" --guard-web-port "${DSH_WEB_PORT:-3080}")
  fi
  token="$(digest_hex "$PREFIX" | cut -c1-12)"
  # An existing restart-only verifier cannot run a staged apply's backfill.
  if [ -n "${4:-}" ]; then token="$token-$$"; fi
  case "$OS" in
    linux)
      if command -v systemd-run >/dev/null 2>&1; then
        if systemctl --user is-active --quiet "dsh-update-guard-$token" 2>/dev/null; then
          log "service-guard: verifier dsh-update-guard-$token is already running; reusing it"
          return 0
        fi
        if systemd-run --user --collect --quiet --unit "dsh-update-guard-$token" \
          --setenv=XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" \
          -- env -u DSH_INSTALL_LIB_ONLY bash "$script" "${guard_args[@]}" >>"$guard_log" 2>&1; then
          log "service-guard: detached verifier scheduled (dsh-update-guard-$token)"
          return 0
        fi
        log "service-guard: systemd-run could not schedule the verifier; falling back to a plain detached process"
      fi
      if command -v setsid >/dev/null 2>&1; then
        setsid nohup env -u DSH_INSTALL_LIB_ONLY bash "$script" "${guard_args[@]}" >>"$guard_log" 2>&1 < /dev/null 9>&- &
      else
        nohup env -u DSH_INSTALL_LIB_ONLY bash "$script" "${guard_args[@]}" >>"$guard_log" 2>&1 < /dev/null 9>&- &
      fi
      log "service-guard: detached verifier started without systemd-run (best effort)"
      ;;
    darwin)
      label="com.dsh.update-guard.$token.$$"
      if command -v launchctl >/dev/null 2>&1; then
        # A submitted job carries KeepAlive, so a same-label leftover (or a
        # verifier that already exited) would be relaunched forever. Remove
        # any same-label job first, and hand the label to the verifier so it
        # removes its own job on every exit path.
        launchctl remove "$label" >/dev/null 2>&1 || true
        guard_args+=(--guard-label "$label")
        if launchctl submit -l "$label" -o "$guard_log" -e "$guard_log" -- /usr/bin/env -u DSH_INSTALL_LIB_ONLY /bin/bash "$script" "${guard_args[@]}" >/dev/null 2>&1; then
          log "service-guard: detached verifier submitted ($label)"
          return 0
        fi
        log "service-guard: launchctl submit could not schedule the verifier; falling back to a plain detached process"
      fi
      nohup env -u DSH_INSTALL_LIB_ONLY bash "$script" "${guard_args[@]}" >>"$guard_log" 2>&1 < /dev/null 9>&- &
      log "service-guard: detached verifier started without launchd (best effort)"
      ;;
  esac
  return 0
}

# The delegated restart. Called only when this process is inside the managed
# unit, after every durable update step has completed and the result has been
# reported: the caller may be killed by the restart, so nothing may follow that
# the update still needs. Idempotent per call: the marker write is an atomic
# overwrite, and a verifier already running for this delegation is reused
# (Linux keys it to the prefix, macOS to the update process).
delegate_service_restart() { # [backfill_tree]
  local baseline session backfill_tree="${1:-}"
  if [ -z "$SERVICE_UNIT" ]; then
    log "service: no unit recorded for this install; nothing to delegate"
    return 0
  fi
  baseline="$(service_generation "$SERVICE_UNIT")"
  # A model shell call runs with a scrubbed environment that carries
  # DSH_SESSION_ID but never DSH_PTY_SESSION_ID, which only a persistent
  # terminal gets (packages/terminal/terminal-bash/src/index.ts); such a call
  # is inside a turn by definition, so only the after-turn marker is safe.
  session="${DSH_SESSION_ID:-}"
  if [ -n "$session" ] && [ -z "${DSH_PTY_SESSION_ID:-}" ]; then
    spawn_service_guard "$baseline" 0 900 "$backfill_tree"
    if write_restart_marker "$session"; then
      say "  ${C_CYAN}ℹ${C_RESET} Service restart scheduled for between turns (session ${session}): $SERVICE_UNIT"
    else
      warn "service: restart was NOT scheduled; run 'dsh restart --after-turn --session ${session}' after this turn"
    fi
    return 0
  fi
  spawn_service_guard "$baseline" 1 180 "$backfill_tree"
  if fire_detached_restart "$SERVICE_UNIT"; then
    say "  ${C_CYAN}ℹ${C_RESET} Service restart delegated to a detached process: $SERVICE_UNIT"
  else
    warn "service: no detached restart mechanism on this platform; run 'dsh service restart' after this command"
  fi
  return 0
}

# Remove the launchd job that ran this one-shot verifier (macOS). A submitted
# job carries KeepAlive, so without this it would be relaunched every few
# seconds after the verifier exits. A no-op on the systemd/setsid path (the
# label is empty) and when launchctl is unavailable; never fails the caller.
guard_remove_launchd_job() {
  [ -n "${GUARD_LAUNCHD_LABEL:-}" ] || return 0
  [ "${OS:-}" = darwin ] || return 0
  command -v launchctl >/dev/null 2>&1 || return 0
  launchctl remove "$GUARD_LAUNCHD_LABEL" >/dev/null 2>&1 || true
  log "service-guard: removed launchd job $GUARD_LAUNCHD_LABEL (one-shot verifier finished)"
  # Consume the label: the EXIT/INT/TERM trap may run again after the explicit
  # call, and a second removal (and log line) must be a no-op.
  GUARD_LAUNCHD_LABEL=""
  return 0
}

# The detached verifier (internal --service-guard mode): wait for the delegated
# restart to activate the unit, then confirm the unit is up; when it is down,
# start or bootstrap it and record the outcome in the install log. Every exit
# path — success and failure — removes this one-shot verifier's launchd job.
do_service_guard() {
  local guard_rc=0
  # Every exit path removes this one-shot verifier's launchd job: the explicit
  # call below for the normal returns, the EXIT trap for a `die` or any other
  # shell exit, and the signal traps (which keep the signal's exit semantics
  # before exiting). The removal consumes the label, so later invocations are
  # no-ops.
  trap guard_remove_launchd_job EXIT
  trap 'guard_remove_launchd_job; exit 130' INT
  trap 'guard_remove_launchd_job; exit 143' TERM
  do_service_guard_run || guard_rc=$?
  guard_remove_launchd_job
  return "$guard_rc"
}

guard_backfill() {
  [ -n "$GUARD_BACKFILL_TREE" ] || return 0
  local current saved_node state="$PREFIX/harness/install-state.json"
  current="$(readlink "$PREFIX/harness/current" 2>/dev/null || true)"
  if [ "${current##*/}" != "$GUARD_BACKFILL_TREE" ]; then
    log "service-guard: skipping backfill; $GUARD_BACKFILL_TREE is no longer current"
    return 0
  fi
  saved_node="$(json_field "$state" node 2>/dev/null || true)"
  if [ -x "$saved_node" ] && node_supported "$saved_node"; then
    NODE="$saved_node"
  elif ! resolve_node 0; then
    warn "service-guard: skipping backfill; no usable Node.js found"
    return 0
  fi
  PROFILE="$(json_field "$state" profile 2>/dev/null || true)"
  PROFILE="${PROFILE:-web}"
  resolve_home
  HARNESS="$PREFIX/harness/$GUARD_BACKFILL_TREE"
  if [ -n "$GUARD_BASELINE" ]; then
    run_backfill require-web "$GUARD_BASELINE"
  else
    run_backfill require-web
  fi
}

# The verifier body behind do_service_guard.
do_service_guard_run() {
  local unit="$SERVICE_UNIT" timeout interval recover kick baseline generation
  local start now saw_outage=0
  timeout="${GUARD_TIMEOUT:-${DSH_SERVICE_GUARD_TIMEOUT:-180}}"
  case "$timeout" in ''|*[!0-9]*) timeout=180;; esac
  [ "$timeout" -ge 1 ] || timeout=1
  interval="${DSH_SERVICE_GUARD_INTERVAL:-2}"
  case "$interval" in ''|*[!0-9]*) interval=2;; esac
  [ "$interval" -ge 1 ] || interval=1
  recover="${DSH_SERVICE_GUARD_RECOVER:-60}"
  case "$recover" in ''|*[!0-9]*) recover=60;; esac
  kick="${DSH_SERVICE_GUARD_KICK:-20}"
  case "$kick" in ''|*[!0-9]*) kick=20;; esac
  baseline="${GUARD_BASELINE:-}"
  log "service-guard: watching $unit for up to ${timeout}s (baseline ${baseline:-unknown}, expect-restart $GUARD_EXPECT_RESTART)"
  start="$(date +%s)"
  while :; do
    if unit_is_active "$unit"; then
      generation="$(service_generation "$unit")"
      if { [ -z "$baseline" ] && [ -z "$GUARD_BACKFILL_TREE" ]; } || [ "$saw_outage" = 1 ] \
        || { [ -n "$baseline" ] && [ -n "$generation" ] && [ "$generation" != "$baseline" ]; }; then
        log "service-guard: $unit verified active after the delegated restart"
        guard_backfill
        return 0
      fi
      if [ "$GUARD_EXPECT_RESTART" = 1 ]; then
        now="$(date +%s)"
        if [ $((now - start)) -ge "$kick" ]; then
          log "service-guard: no restart observed within ${kick}s; restarting $unit from the detached verifier"
          if guard_kick_service "$unit"; then
            baseline=""
            saw_outage=1
            start="$(date +%s)"
            continue
          fi
          log "service-guard: restart from the detached verifier failed; still watching $unit"
        fi
      fi
    else
      saw_outage=1
    fi
    now="$(date +%s)"
    [ $((now - start)) -ge "$timeout" ] && break
    sleep "$interval"
  done
  if unit_is_active "$unit"; then
    log "service-guard: $unit is active but no delegated restart was observed within ${timeout}s; nothing to recover (a scheduled after-turn restart may still be pending)"
    return 0
  fi
  log "service-guard: $unit is not active after ${timeout}s; starting it from the detached verifier"
  if start_or_bootstrap_service; then
    local recover_start recover_now
    recover_start="$(date +%s)"
    while :; do
      if unit_is_active "$unit"; then
        log "service-guard: recovered $unit after the failed restart"
        guard_backfill
        return 0
      fi
      recover_now="$(date +%s)"
      [ $((recover_now - recover_start)) -ge "$recover" ] && break
      sleep "$interval"
    done
    log "service-guard: ERROR: $unit did not become active after the start/bootstrap attempt; run 'dsh doctor' for diagnostics"
    return 1
  fi
  log "service-guard: ERROR: could not start or bootstrap $unit; run 'dsh service install'"
  return 1
}

# ── Tailnet peer exposure ───────────────────────────────────────────────────
# Reaching the loopback web service from another tailnet machine needs three
# pieces, all wired here when the host has a Tailscale IPv4:
#   1. the web service must trust the tailnet authorities (`--trusted-host`), or
#      the Host/Origin fence answers 403 — the tailnet IP and hostname for the
#      plain `:3080` endpoint, and the MagicDNS FQDN for the HTTPS endpoint;
#   2. a forwarder must carry <tailnet-ip>:3080 to 127.0.0.1:3080 — a systemd
#      user unit around socat on Linux, `tailscale serve --bg --tcp=3080` on
#      macOS where socat is not assumed;
#   3. the harness must OWN its tailnet HTTPS port (`tailscale serve --https`);
#      the installer claims it in `dsh-tailnet.service` ExecStartPost so every
#      boot and every restart of that unit re-takes the port from any other
#      service that grabbed it. The claim is fail-soft: `-` on the post-start
#      commands keeps a missing or logged-out tailscale from failing the unit.
# The steps are idempotent and fail-soft: a unit file not generated by this
# installer (or by `dsh service install`) is never rewritten, only reported
# with the exact line to add. DSH_NO_TAILNET=1 / --no-tailnet opts out.
TAILNET_UNIT="dsh-tailnet.service"
TAILNET_UNIT_MARKER="# Generated by dsh installer (tailnet peer exposure); re-run install/update to refresh."
SYSTEMD_GENERATED_MARKER="# Generated by dsh service install"
PLIST_GENERATED_MARKER="<!-- Generated by dsh service install -->"
TAILNET_TRUST_STATUS=""
TAILNET_FORWARD_STATUS=""
TAILNET_SERVE_STATUS=""

tailnet_opt_out() {
  [ "${NO_TAILNET:-0}" = 1 ] || [ "${DSH_NO_TAILNET:-0}" = 1 ]
}

tailnet_ipv4_from_lines() { # candidate addresses on stdin -> first 100.64.0.0/10
  sed -e 's/[[:space:]].*//' -e 's#/.*##' | grep -E '^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.' | head -n 1
}

tailnet_ipv4() { # -> the host's first tailnet IPv4, empty when none
  local ip=""
  if [ -n "${DSH_TAILNET_IP:-}" ]; then
    ip="$(printf '%s\n' "${DSH_TAILNET_IP}" | tailnet_ipv4_from_lines)"
    if [ -n "$ip" ]; then printf '%s' "$ip"; return 0; fi
  fi
  if command -v tailscale >/dev/null 2>&1; then
    ip="$(tailscale ip -4 2>/dev/null | tailnet_ipv4_from_lines)"
  fi
  if [ -z "$ip" ]; then
    case "$OS" in
      linux)
        if command -v ip >/dev/null 2>&1; then
          ip="$(ip -4 -o addr show 2>/dev/null | awk '{print $4}' | tailnet_ipv4_from_lines)"
        fi
        if [ -z "$ip" ] && command -v ifconfig >/dev/null 2>&1; then
          ip="$(ifconfig 2>/dev/null | awk '/inet /{print $2}' | tailnet_ipv4_from_lines)"
        fi
        ;;
      darwin)
        if command -v ifconfig >/dev/null 2>&1; then
          ip="$(ifconfig 2>/dev/null | awk '/inet /{print $2}' | tailnet_ipv4_from_lines)"
        fi
        ;;
    esac
  fi
  printf '%s' "$ip"
}

tailnet_https_port() { # -> DSH_TAILNET_PORT when it is a usable TCP port, else 8443
  local port="${DSH_TAILNET_PORT:-8443}"
  case "$port" in
    ''|*[!0-9]*) port=8443;;
  esac
  if [ "${#port}" -gt 5 ] || [ "$port" -lt 1 ] 2>/dev/null || [ "$port" -gt 65535 ] 2>/dev/null; then
    port=8443
  fi
  printf '%s' "$port"
}

tailnet_dns_name() { # -> this node's MagicDNS FQDN without the trailing dot, empty when unavailable
  local name="" status_json=""
  if command -v tailscale >/dev/null 2>&1; then
    status_json="$(tailscale status --json 2>/dev/null)" || status_json=""
    # Parse, never grep: `status --json` uses a `Self` object for this node, so
    # reading it directly is exact even when the compact JSON puts every peer
    # on one line. The grep branch is only the no-Node fallback.
    if [ -n "${NODE:-}" ] && [ -x "$NODE" ] && [ -n "$status_json" ]; then
      name="$(printf '%s' "$status_json" | "$NODE" -e '
        let s = ""
        process.stdin.on("data", (d) => { s += d }).on("end", () => {
          try { process.stdout.write(String(JSON.parse(s)?.Self?.DNSName ?? "")) } catch {}
        })
      ' 2>/dev/null)"
    elif [ -n "$status_json" ]; then
      name="$(printf '%s' "$status_json" | grep -o '"DNSName"[[:space:]]*:[[:space:]]*"[^"]*"' | head -n 1 | sed 's/.*"\([^"]*\)"$/\1/')"
    fi
    name="${name%.}"
    case "$name" in
      -|local|localhost) name="";;
    esac
  fi
  printf '%s' "$name"
}

trusted_host_present() { # path authority -> 0 when a --trusted-host argument names exactly it
  local path="$1" authority="$2" escaped
  escaped="$(printf '%s' "$authority" | sed 's/[][\\.^$*+?(){}|]/\\&/g')"
  grep -qF -- "--trusted-host $authority " "$path" 2>/dev/null \
    || grep -qE -- "--trusted-host[[:space:]]+$escaped\$" "$path" 2>/dev/null \
    || grep -qF -- "<string>$authority</string>" "$path" 2>/dev/null
}

patch_systemd_trusted_hosts() { # path ip host [extra-authority] -> 0 changed, 2 already, 1 no usable ExecStart
  local path="$1" ip="$2" host="$3" extra="${4:-}" tmp
  tmp="${path}.dsh-tailnet.$$"
  if ! awk -v ip="$ip" -v host="$host" -v extra="$extra" '
      BEGIN {
        # Emit both the exact `host:port` authority and its port-less form: a
        # tailscale serve can preserve the public port in Host or strip it (the
        # default 443 case), and a port-less entry admits either.
        ipflag = ip ":3080"; hostflag = host ":3080"
        extrabase = extra
        sub(/:[0-9]+$/, "", extrabase)
        done = 0
      }
      /^ExecStart=/ && done == 0 {
        if ($0 ~ /\\[ \t]*$/) exit 1
        line = $0
        padded = " " line " "
        if (index(padded, " " ipflag " ") == 0) line = line " --trusted-host " ipflag
        if (index(padded, " " ip " ") == 0) line = line " --trusted-host " ip
        if (index(padded, " " hostflag " ") == 0) line = line " --trusted-host " hostflag
        if (index(padded, " " host " ") == 0) line = line " --trusted-host " host
        if (extra != "" && index(padded, " " extra " ") == 0) line = line " --trusted-host " extra
        if (extrabase != "" && index(padded, " " extrabase " ") == 0) line = line " --trusted-host " extrabase
        print line
        done = 1
        next
      }
      { print }
      END { if (done == 0) exit 1 }
    ' "$path" > "$tmp"; then
    rm -f "$tmp" 2>/dev/null
    return 1
  fi
  if cmp -s "$tmp" "$path"; then
    rm -f "$tmp" 2>/dev/null
    return 2
  fi
  if mv "$tmp" "$path"; then return 0; fi
  rm -f "$tmp" 2>/dev/null
  return 1
}

patch_plist_trusted_hosts() { # path ip host [extra-authority] -> 0 changed, 2 already, 1 no ProgramArguments
  local path="$1" ip="$2" host="$3" extra="${4:-}" tmp
  tmp="${path}.dsh-tailnet.$$"
  if ! awk -v ip="$ip" -v host="$host" -v extra="$extra" '
      BEGIN {
        # Emit both the exact and port-less forms, like the systemd patch.
        ipv = ip ":3080"; hostv = host ":3080"
        extrabase = extra
        sub(/:[0-9]+$/, "", extrabase)
        seenextra = extra == "" ? 1 : 0
        seenextrabase = extrabase == "" ? 1 : 0
        seenip = 0; seenhost = 0; seenipbare = 0; seenhostbare = 0; done = 0
      }
      {
        if (index($0, "<string>" ipv "</string>") > 0) seenip = 1
        if (index($0, "<string>" ip "</string>") > 0) seenipbare = 1
        if (index($0, "<string>" hostv "</string>") > 0) seenhost = 1
        if (index($0, "<string>" host "</string>") > 0) seenhostbare = 1
        if (seenextra == 0 && index($0, "<string>" extra "</string>") > 0) seenextra = 1
        if (seenextrabase == 0 && index($0, "<string>" extrabase "</string>") > 0) seenextrabase = 1
        if (done == 0 && index($0, "</array>") > 0) {
          if (seenip == 0) { print "    <string>--trusted-host</string>"; print "    <string>" ipv "</string>" }
          if (seenipbare == 0) { print "    <string>--trusted-host</string>"; print "    <string>" ip "</string>" }
          if (seenhost == 0) { print "    <string>--trusted-host</string>"; print "    <string>" hostv "</string>" }
          if (seenhostbare == 0) { print "    <string>--trusted-host</string>"; print "    <string>" host "</string>" }
          if (seenextra == 0) { print "    <string>--trusted-host</string>"; print "    <string>" extra "</string>" }
          if (seenextrabase == 0) { print "    <string>--trusted-host</string>"; print "    <string>" extrabase "</string>" }
          done = 1
        }
        print
      }
      END { if (done == 0) exit 1 }
    ' "$path" > "$tmp"; then
    rm -f "$tmp" 2>/dev/null
    return 1
  fi
  if cmp -s "$tmp" "$path"; then
    rm -f "$tmp" 2>/dev/null
    return 2
  fi
  if mv "$tmp" "$path"; then return 0; fi
  rm -f "$tmp" 2>/dev/null
  return 1
}

systemd_quote_arg() { # quote one ExecStart argument for systemd (%, $, \ and ")
  local value="$1"
  value="${value//\\/\\\\}"
  value="${value//%/%%}"
  value="${value//\$/\$\$}"
  value="${value//\"/\\\"}"
  printf '"%s"' "$value"
}

render_tailnet_unit() { # ip socat-bin web-unit https-port [tailscale-bin] [node-bin] [lifecycle-cli]
  local ip="$1" socat_bin="$2" web_unit="$3" https_port="$4" tailscale_bin="${5:-}" node_bin="${6:-}" lifecycle_cli="${7:-}"
  cat <<EOF
$TAILNET_UNIT_MARKER
[Unit]
Description=Enpoi Harness tailnet forwarder ($ip:3080 -> 127.0.0.1:3080; HTTPS :$https_port)
After=$web_unit network-online.target tailscaled.service
Requires=$web_unit

[Service]
Type=simple
ExecStart=$socat_bin TCP-LISTEN:3080,bind=$ip,fork,reuseaddr TCP:127.0.0.1:3080
EOF
  if [ -n "$tailscale_bin" ]; then
    if [ -n "$node_bin" ] && [ -f "$lifecycle_cli" ]; then
      local node_arg cli_arg ts_arg
      node_arg="$(systemd_quote_arg "$node_bin")"
      cli_arg="$(systemd_quote_arg "$lifecycle_cli")"
      ts_arg="$(systemd_quote_arg "$tailscale_bin")"
      cat <<EOF
# Claim the tailnet HTTPS port through the shared lifecycle code. An unreadable
# status or a mapping owned by another service is left untouched.
ExecStartPost=-$node_arg $cli_arg tailscale claim --port $https_port --web-port 3080 --binary $ts_arg
EOF
    else
      cat <<EOF
# Claim the tailnet HTTPS port for this web service. A mapping owned by another
# service is left untouched; only our own or an unmapped port is released and
# re-taken. \`--bg\` keeps the mapping after the command exits. The \`-\` prefix
# tolerates a missing, stopped, or logged-out tailscale without failing the
# forwarder.
ExecStartPost=-/bin/sh -c 's=\$("$tailscale_bin" serve status 2>/dev/null) || exit 0; case "\$s" in "{"*) exit 0;; esac; if [ -n "\$s" ] && ! echo "\$s" | grep -qE "https?://"; then exit 0; fi; b=\$(echo "\$s" | grep -A1 -E "https?://[^ ]*:$https_port([^0-9]|\$)" || true); if [ -n "\$b" ] && ! echo "\$b" | grep -qE "127\.0\.0\.1:3080|localhost:3080"; then exit 0; fi; "$tailscale_bin" serve --https=$https_port off; "$tailscale_bin" serve --bg --https=$https_port http://127.0.0.1:3080'
EOF
    fi
  else
    cat <<EOF
# tailscale CLI not found at install time, so no HTTPS claim is emitted.
# Install Tailscale, run 'tailscale up', then re-run the installer (or run:
# tailscale serve --https=$https_port off; tailscale serve --bg --https=$https_port http://127.0.0.1:3080).
EOF
  fi
  cat <<EOF
Restart=on-failure
RestartSec=3s
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
EOF
}

tailnet_lifecycle_cli() {
  local c
  for c in "${HARNESS:-}/scripts/lifecycle/cli.mjs" "${PREFIX:-}/harness/current/scripts/lifecycle/cli.mjs"; do
    if [ -n "$c" ] && [ -f "$c" ]; then printf '%s' "$c"; return 0; fi
  done
  return 0
}

claim_tailnet_https() { # port [tailscale-bin]
  local port="$1" tailscale_bin="${2:-}"
  if [ -z "$tailscale_bin" ] && command -v tailscale >/dev/null 2>&1; then
    tailscale_bin="$(command -v tailscale)"
  fi
  if [ -z "$tailscale_bin" ]; then
    TAILNET_SERVE_STATUS="skipped (tailscale CLI not installed)"
    warn "tailnet: the tailscale CLI is not installed; the harness cannot claim HTTPS :$port. Install Tailscale, run 'tailscale up', then re-run the installer (manual: tailscale serve --https=$port off; tailscale serve --bg --https=$port http://127.0.0.1:3080)"
    return 0
  fi
  # Prefer the shared lifecycle code over a second shell parser.
  local lifecycle_cli out rc
  lifecycle_cli="$(tailnet_lifecycle_cli)"
  if [ -n "${NODE:-}" ] && [ -x "$NODE" ] && [ -n "$lifecycle_cli" ]; then
    out="$("$NODE" "$lifecycle_cli" tailscale claim --port "$port" --web-port 3080 --binary "$tailscale_bin" 2>&1)"; rc=$?
    if [ "$rc" -eq 0 ]; then
      TAILNET_SERVE_STATUS="$out"
      substep_ok "tailnet: $out"
    else
      TAILNET_SERVE_STATUS="$out"
      warn "tailnet: $out"
    fi
    return 0
  fi
  # Never remove a mapping that belongs to another service. Only our own or an
  # unmapped port is released and re-taken. An unreadable status changes nothing.
  local serve_status block
  if ! serve_status="$("$tailscale_bin" serve status 2>/dev/null)"; then
    TAILNET_SERVE_STATUS="unknown (could not read serve status)"
    warn "tailnet: could not read tailscale serve status; not changing HTTPS :$port"
    return 0
  fi
  if [ -n "$serve_status" ] && { printf '%s' "$serve_status" | grep -q '^{'; }; then
    TAILNET_SERVE_STATUS="unknown (JSON serve status)"
    warn "tailnet: could not parse JSON tailscale serve status here; not changing HTTPS :$port"
    return 0
  fi
  if [ -n "$serve_status" ] && ! printf '%s\n' "$serve_status" | grep -qE 'https?://'; then
    TAILNET_SERVE_STATUS="unknown (unrecognized serve status)"
    warn "tailnet: could not understand tailscale serve status; not changing HTTPS :$port"
    return 0
  fi
  block="$(printf '%s\n' "$serve_status" | grep -A1 -E "https?://[^ ]*:$port([^0-9]|$)" || true)"
  if [ -n "$block" ] && ! printf '%s\n' "$block" | grep -qE "127\.0\.0\.1:3080|localhost:3080"; then
    TAILNET_SERVE_STATUS="conflict (HTTPS :$port belongs to another service)"
    warn "tailnet: HTTPS :$port is already served to another service; not changing it. Pick another port with DSH_TAILNET_PORT and re-run."
    return 0
  fi
  # Release our own stale claim first: without `off`, a port we already mapped
  # makes `--bg` fail instead of re-taking it. Ignored on purpose — `off`
  # reports an error when nothing is mapped.
  "$tailscale_bin" serve --https="$port" off >/dev/null 2>&1 || true
  if "$tailscale_bin" serve --bg --https="$port" http://127.0.0.1:3080 >/dev/null 2>&1; then
    TAILNET_SERVE_STATUS="claimed HTTPS :$port"
    substep_ok "tailnet: claimed HTTPS :$port for http://127.0.0.1:3080"
  else
    TAILNET_SERVE_STATUS="manual run needed"
    warn "tailnet: could not claim HTTPS :$port (is HTTPS enabled for this tailnet?); run: tailscale serve --https=$port off; tailscale serve --bg --https=$port http://127.0.0.1:3080"
  fi
  return 0
}

# The pre-marker forwarder unit (installs before 2.84) has no marker line. It
# is ours only when every identifying line matches the exact shape the old
# installer wrote; anything else is operator-managed and must be kept.
tailnet_unit_is_legacy_ours() { # path -> 0 when the file is the old generated unit
  local f="$1" extra
  [ -f "$f" ] || return 1
  grep -qF -- "$TAILNET_UNIT_MARKER" "$f" 2>/dev/null && return 1
  grep -qE '^Description=DSH tailnet forwarder \(Tailscale IP :3080 -> 127\.0\.0\.1:3080\)$' "$f" 2>/dev/null || return 1
  grep -qE '^ExecStart=.*socat.*TCP-LISTEN:3080.*TCP:127\.0\.0\.1:3080' "$f" 2>/dev/null || return 1
  grep -qE '^(After|PartOf|Wants)=.*dsh-web\.service' "$f" 2>/dev/null || return 1
  extra="$(grep -E '^Exec(Start|StartPre|StartPost)=' "$f" 2>/dev/null | grep -vE '^ExecStart=.*socat.*TCP-LISTEN:3080.*TCP:127\.0\.0\.1:3080' || true)"
  [ -z "$extra" ] || return 1
  return 0
}

uninstall_tailnet_forwarder() { # remove only the installer-generated forwarder
  local tfile="$HOME/.config/systemd/user/$TAILNET_UNIT" w
  [ "$OS" = linux ] || return 0
  [ -f "$tfile" ] || return 0
  if ! grep -qF -- "$TAILNET_UNIT_MARKER" "$tfile" 2>/dev/null && ! tailnet_unit_is_legacy_ours "$tfile"; then
    say "  kept operator-managed tailnet forwarder: $tfile"
    uninstall_keep "$tfile (operator-managed; kept)"
    return 0
  fi
  if [ "$DRY_RUN" = 1 ]; then
    say "  would stop and remove tailnet forwarder: $TAILNET_UNIT"
    return 0
  fi
  systemctl --user stop "$TAILNET_UNIT" >/dev/null 2>&1 || true
  systemctl --user disable "$TAILNET_UNIT" >/dev/null 2>&1 || true
  systemctl --user reset-failed "$TAILNET_UNIT" >/dev/null 2>&1 || true
  rm -f -- "$tfile" && log "removed tailnet forwarder $tfile"
  for w in "$HOME/.config/systemd/user"/*.wants/"$TAILNET_UNIT"; do
    [ -L "$w" ] || continue
    rm -f -- "$w" && log "removed enabled symlink $w"
  done
  systemctl --user daemon-reload >/dev/null 2>&1 || true
  return 0
}

ensure_tailnet_forwarder_systemd() { # ip web-unit https-port [tailscale-bin]
  local ip="$1" web_unit="$2" https_port="$3" tailscale_bin="${4:-}" path="$HOME/.config/systemd/user/$TAILNET_UNIT" socat_bin content changed=0
  if ! command -v socat >/dev/null 2>&1; then
    TAILNET_FORWARD_STATUS="skipped (socat not installed)"
    warn "tailnet: socat is not installed; skipping the $TAILNET_UNIT forwarder. Install it (Debian/Ubuntu: sudo apt install socat; Fedora: sudo dnf install socat; Arch: sudo pacman -S socat) and re-run. Manual: socat TCP-LISTEN:3080,bind=$ip,fork,reuseaddr TCP:127.0.0.1:3080"
    return 0
  fi
  socat_bin="$(command -v socat)"
  local lifecycle_cli
  lifecycle_cli="$(tailnet_lifecycle_cli)"
  content="$(render_tailnet_unit "$ip" "$socat_bin" "$web_unit" "$https_port" "$tailscale_bin" "${NODE:-}" "$lifecycle_cli")"
  if [ -f "$path" ]; then
    if ! grep -qF -- "$TAILNET_UNIT_MARKER" "$path" 2>/dev/null; then
      if grep -qF -- "bind=$ip" "$path" 2>/dev/null && grep -qF -- "TCP-LISTEN:3080" "$path" 2>/dev/null; then
        TAILNET_FORWARD_STATUS="operator-managed, already forwards $ip:3080"
        substep_info "tailnet: operator-managed $path already forwards $ip:3080; leaving it untouched"
      else
        TAILNET_FORWARD_STATUS="operator-managed, manual forwarder needed"
        warn "tailnet: $path exists but was not generated by the installer; leaving it untouched. Manual: socat TCP-LISTEN:3080,bind=$ip,fork,reuseaddr TCP:127.0.0.1:3080"
      fi
      return 0
    fi
    if [ "$(cat "$path")" = "$content" ]; then
      TAILNET_FORWARD_STATUS="already current ($TAILNET_UNIT)"
      log "tailnet: $TAILNET_UNIT already current"
    else
      printf '%s\n' "$content" > "$path" || { TAILNET_FORWARD_STATUS="write failed"; warn "tailnet: could not write $path; the forwarder was not updated"; return 0; }
      changed=1
      TAILNET_FORWARD_STATUS="updated ($TAILNET_UNIT)"
    fi
  else
    mkdir -p "$(dirname "$path")" 2>/dev/null || true
    printf '%s\n' "$content" > "$path" || { TAILNET_FORWARD_STATUS="write failed"; warn "tailnet: could not write $path; the forwarder was not installed"; return 0; }
    changed=1
    TAILNET_FORWARD_STATUS="installed ($TAILNET_UNIT)"
  fi
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --user daemon-reload >/dev/null 2>&1 || true
    systemctl --user enable "$TAILNET_UNIT" >/dev/null 2>&1 || warn "tailnet: could not enable $TAILNET_UNIT; it will not start at login"
    if [ "$changed" = 1 ]; then
      systemctl --user restart "$TAILNET_UNIT" >/dev/null 2>&1 || warn "tailnet: could not start $TAILNET_UNIT; check: systemctl --user status $TAILNET_UNIT"
    elif ! systemctl --user is-active --quiet "$TAILNET_UNIT" 2>/dev/null; then
      systemctl --user start "$TAILNET_UNIT" >/dev/null 2>&1 || warn "tailnet: could not start $TAILNET_UNIT; check: systemctl --user status $TAILNET_UNIT"
    fi
  fi
  return 0
}

ensure_tailnet_linux() { # ip host
  local ip="$1" host="$2" unit="${SERVICE_UNIT:-}" path rc flags port fqdn extra tailscale_bin
  port="$(tailnet_https_port)"
  fqdn="$(tailnet_dns_name)"
  extra=""
  [ -n "$fqdn" ] && extra="$fqdn:$port"
  flags="--trusted-host $ip:3080 --trusted-host $host:3080${extra:+ --trusted-host $extra} --trusted-host $ip --trusted-host $host${extra:+ --trusted-host ${extra%%:*}}"
  tailscale_bin="$(command -v tailscale 2>/dev/null || true)"
  if [ -z "$unit" ] || ! service_unit_present "$unit"; then
    TAILNET_TRUST_STATUS="no managed web unit (add $flags manually)"
    TAILNET_FORWARD_STATUS="skipped (no web unit to forward to)"
    substep_info "tailnet: no installed web unit to expose; skipping the forwarder"
    return 0
  fi
  path="$HOME/.config/systemd/user/$unit"
  if [ ! -f "$path" ]; then
    TAILNET_TRUST_STATUS="no $unit file (add $flags manually)"
    warn "tailnet: $path not found; add to the web command: $flags"
  elif grep -qF -- "$SYSTEMD_GENERATED_MARKER" "$path" 2>/dev/null; then
    patch_systemd_trusted_hosts "$path" "$ip" "$host" "$extra"
    rc=$?
    case "$rc" in
      0)
        TAILNET_TRUST_STATUS="added to $unit"
        substep_ok "tailnet: added trusted hosts to $unit"
        if command -v systemctl >/dev/null 2>&1; then
          systemctl --user daemon-reload >/dev/null 2>&1 || true
          systemctl --user restart "$unit" >/dev/null 2>&1 || warn "tailnet: could not restart $unit; it picks the trusted hosts up on the next restart"
        fi
        ;;
      2)
        TAILNET_TRUST_STATUS="already present in $unit"
        substep_info "tailnet: $unit already trusts $ip and $host${extra:+ and $extra}"
        ;;
      *)
        TAILNET_TRUST_STATUS="manual flags needed in $unit"
        warn "tailnet: no single-line ExecStart in $path; add manually: $flags"
        ;;
    esac
  else
    if trusted_host_present "$path" "$ip:3080" \
      && trusted_host_present "$path" "$ip" \
      && trusted_host_present "$path" "$host:3080" \
      && trusted_host_present "$path" "$host" \
      && { [ -z "$extra" ] || { trusted_host_present "$path" "$extra" && trusted_host_present "$path" "${extra%%:*}"; }; }; then
      TAILNET_TRUST_STATUS="operator-managed $unit, already configured"
      substep_info "tailnet: operator-managed $unit already trusts $ip and $host${extra:+ and $extra}"
    else
      TAILNET_TRUST_STATUS="operator-managed $unit, manual flags needed"
      warn "tailnet: $path is operator-managed; not rewriting it. Add to its web command: $flags"
    fi
  fi
  ensure_tailnet_forwarder_systemd "$ip" "$unit" "$port" "$tailscale_bin"
  claim_tailnet_https "$port" "$tailscale_bin"
  return 0
}

ensure_tailnet_darwin() { # ip host
  local ip="$1" host="$2" unit="${SERVICE_UNIT:-}" plist rc flags port fqdn extra
  port="$(tailnet_https_port)"
  fqdn="$(tailnet_dns_name)"
  extra=""
  [ -n "$fqdn" ] && extra="$fqdn:$port"
  flags="--trusted-host $ip:3080 --trusted-host $host:3080${extra:+ --trusted-host $extra} --trusted-host $ip --trusted-host $host${extra:+ --trusted-host ${extra%%:*}}"
  if command -v tailscale >/dev/null 2>&1; then
    local tcp_status tcp_block lifecycle_cli tcp_check tcp_rc
    lifecycle_cli="$(tailnet_lifecycle_cli)"
    if [ -n "${NODE:-}" ] && [ -x "$NODE" ] && [ -n "$lifecycle_cli" ]; then
      tcp_check="$("$NODE" "$lifecycle_cli" tailscale check-port --port 3080 --web-port 3080 --binary "$(command -v tailscale)" 2>&1)"; tcp_rc=$?
      if [ "$tcp_rc" -ne 0 ]; then
        TAILNET_SERVE_STATUS="$tcp_check"
        warn "tailnet: $tcp_check"
      elif tailscale serve --bg --tcp=3080 tcp://127.0.0.1:3080 >/dev/null 2>&1; then
        TAILNET_SERVE_STATUS="configured"
        substep_ok "tailnet: tailscale serve --bg --tcp=3080 tcp://127.0.0.1:3080"
      else
        TAILNET_SERVE_STATUS="manual run needed"
        warn "tailnet: could not configure the TCP forwarder; run: tailscale serve --bg --tcp=3080 tcp://127.0.0.1:3080"
      fi
    elif ! tcp_status="$(tailscale serve status 2>/dev/null)"; then
      TAILNET_SERVE_STATUS="unknown (could not read serve status)"
      warn "tailnet: could not read tailscale serve status; not changing the TCP forwarder"
    elif [ -n "$tcp_status" ] && { printf '%s' "$tcp_status" | grep -q '^{'; }; then
      TAILNET_SERVE_STATUS="unknown (JSON serve status)"
      warn "tailnet: could not parse JSON tailscale serve status here; not changing the TCP forwarder"
    elif [ -n "$tcp_status" ] && ! printf '%s\n' "$tcp_status" | grep -qE 'https?://|tcp://'; then
      TAILNET_SERVE_STATUS="unknown (unrecognized serve status)"
      warn "tailnet: could not understand tailscale serve status; not changing the TCP forwarder"
    else
      tcp_block="$(printf '%s\n' "$tcp_status" | grep -A1 -E '(^|[^0-9])3080([^0-9]|$)' || true)"
      if [ -n "$tcp_block" ] && ! printf '%s\n' "$tcp_block" | grep -qE '127\.0\.0\.1:3080|localhost:3080'; then
        TAILNET_SERVE_STATUS="conflict (TCP :3080 belongs to another service)"
        warn "tailnet: TCP :3080 is already served to another service; not changing it"
      elif tailscale serve --bg --tcp=3080 tcp://127.0.0.1:3080 >/dev/null 2>&1; then
        TAILNET_SERVE_STATUS="configured"
        substep_ok "tailnet: tailscale serve --bg --tcp=3080 tcp://127.0.0.1:3080"
      else
        TAILNET_SERVE_STATUS="manual run needed"
        warn "tailnet: could not configure the TCP forwarder; run: tailscale serve --bg --tcp=3080 tcp://127.0.0.1:3080"
      fi
    fi
  else
    TAILNET_SERVE_STATUS="skipped (tailscale CLI not installed)"
    warn "tailnet: the tailscale CLI is not installed; no forwarder for $ip:3080. Install Tailscale, run 'tailscale up', then: tailscale serve --bg --tcp=3080 tcp://127.0.0.1:3080"
  fi
  if [ -z "$unit" ] || ! service_unit_present "$unit"; then
    TAILNET_TRUST_STATUS="no launchd agent (add $flags manually)"
    warn "tailnet: no launchd agent to patch; start dsh web with: $flags"
    claim_tailnet_https "$port"
    return 0
  fi
  plist="$HOME/Library/LaunchAgents/$unit.plist"
  if [ ! -f "$plist" ]; then
    TAILNET_TRUST_STATUS="no $unit plist (add $flags manually)"
    warn "tailnet: $plist not found; add to the web command: $flags"
  elif grep -qF -- "$PLIST_GENERATED_MARKER" "$plist" 2>/dev/null; then
    patch_plist_trusted_hosts "$plist" "$ip" "$host" "$extra"
    rc=$?
    case "$rc" in
      0)
        TAILNET_TRUST_STATUS="added to $unit"
        substep_ok "tailnet: added trusted hosts to $unit"
        if command -v launchctl >/dev/null 2>&1; then
          # The rewrite changed the job definition: reload it now instead of
          # printing an instruction the operator must run by hand.
          launchagent_reload "$unit" "$plist"
          rc=$?
          case "$rc" in
            0) substep_ok "tailnet: reloaded $unit with the trusted hosts";;
            2) log "tailnet: no GUI login session for gui/$(id -u); $unit loads with the new trusted hosts at the next desktop login";;
            *) warn "tailnet: wrote the trusted hosts into $plist but could not reload it; load it with: launchctl bootstrap gui/$(id -u) $plist";;
          esac
        fi
        ;;
      2)
        TAILNET_TRUST_STATUS="already present in $unit"
        substep_info "tailnet: $unit already trusts $ip and $host${extra:+ and $extra}"
        ;;
      *)
        TAILNET_TRUST_STATUS="manual flags needed in $unit"
        warn "tailnet: no ProgramArguments array in $plist; add manually: $flags"
        ;;
    esac
  else
    if trusted_host_present "$plist" "$ip:3080" \
      && trusted_host_present "$plist" "$ip" \
      && trusted_host_present "$plist" "$host:3080" \
      && trusted_host_present "$plist" "$host" \
      && { [ -z "$extra" ] || { trusted_host_present "$plist" "$extra" && trusted_host_present "$plist" "${extra%%:*}"; }; }; then
      TAILNET_TRUST_STATUS="operator-managed $unit, already configured"
      substep_info "tailnet: operator-managed $unit already trusts $ip and $host${extra:+ and $extra}"
    else
      TAILNET_TRUST_STATUS="operator-managed $unit, manual flags needed"
      warn "tailnet: $plist is operator-managed; not rewriting it. Add to its web arguments: $flags"
    fi
  fi
  claim_tailnet_https "$port"
  return 0
}

ensure_tailnet_exposure() {
  TAILNET_TRUST_STATUS=""
  TAILNET_FORWARD_STATUS=""
  TAILNET_SERVE_STATUS=""
  if tailnet_opt_out; then
    substep_info "tailnet: peer exposure skipped (DSH_NO_TAILNET=1 or --no-tailnet)"
    return 0
  fi
  if [ "${SERVICE_INSTALL:-1}" != 1 ] || [ "${DSH_NO_SERVICE:-0}" = 1 ]; then
    substep_info "tailnet: peer exposure skipped (service install disabled)"
    return 0
  fi
  local ip host port
  ip="$(tailnet_ipv4)"
  if [ -z "$ip" ]; then
    substep_info "tailnet: no 100.64.0.0/10 interface; peer exposure not configured"
    return 0
  fi
  host="$(host_short_name)"
  port="$(tailnet_https_port)"
  case "$OS" in
    linux)
      ensure_tailnet_linux "$ip" "$host"
      say "  tailnet: $ip:3080 -> 127.0.0.1:3080 [trusted hosts: $TAILNET_TRUST_STATUS; forwarder: $TAILNET_FORWARD_STATUS; HTTPS :$port: $TAILNET_SERVE_STATUS]"
      ;;
    darwin)
      ensure_tailnet_darwin "$ip" "$host"
      say "  tailnet: $ip:3080 -> 127.0.0.1:3080 [trusted hosts: $TAILNET_TRUST_STATUS; tailscale serve: $TAILNET_SERVE_STATUS]"
      ;;
    *) :;;
  esac
  return 0
}

find_backfill() {
  local c
  for c in "$HARNESS/scripts/dsh-projections-backfill.mjs" "$PROFILE_DIR/scripts/dsh-projections-backfill.mjs" "$HOME/.local/bin/dsh-projections-backfill.mjs"; do
    if [ -f "$c" ]; then printf '%s' "$c"; return 0; fi
  done
  return 0
}

wait_for_web() { # [previous_generation] -> 0 when the expected Web instance answers
  local i generation
  for i in 1 2 3 4 5 6 7 8 9 10; do
    if [ "$#" -gt 0 ]; then
      generation="$(service_generation "$SERVICE_UNIT")"
      if [ -z "$generation" ] || [ "$generation" = "$1" ] || ! unit_is_active "$SERVICE_UNIT"; then sleep 2; continue; fi
    fi
    if curl -fsS -o /dev/null --connect-timeout 2 --max-time 3 "http://127.0.0.1:${DSH_WEB_PORT:-3080}/" 2>/dev/null; then
      return 0
    fi
    sleep 2
  done
  return 1
}

run_backfill() { # [require-web [previous_generation]]
  local b
  b="$(find_backfill)"
  if [ -z "$b" ]; then
    BACKFILL="skipped (not present)"
    substep_info "projection backfill: no script present; skipping"
    log "projection backfill: not present; skipping"
    return 0
  fi
  substep_info "projection backfill: $(basename "$b")"
  # The backfill reads through the web API. The service was just (re)started,
  # so give it a bounded moment before reading; an immediate read reports a
  # failure that is only startup latency.
  if [ "${1:-}" = require-web ]; then
    shift
    if [ -z "$SERVICE_UNIT" ] || ! wait_for_web "$@"; then
      BACKFILL="skipped (new runtime unavailable)"
      log "projection backfill: skipped; no restarted web runtime answered"
      return 0
    fi
  elif [ -n "$SERVICE_UNIT" ]; then
    wait_for_web || log "projection backfill: web did not answer within 20s; trying anyway"
  fi
  BACKFILL="ran status"
  log "projection backfill: $b status"
  ( run_limited 300 "$NODE" "$b" status >/dev/null 2>&1 ) || warn "projection backfill status failed (continuing)"
  if [ -n "$SERVICE_UNIT" ]; then
    BACKFILL="ran status+run"
    ( run_limited 1800 "$NODE" "$b" run >/dev/null 2>&1 ) || warn "projection backfill run failed (continuing)"
  fi
  return 0
}

backup_user_files() { # dir
  local b="$1" f rel d
  for f in "$DSH_HOME/settings.yaml" "$DSH_HOME/cordis.patch.yml" "$DSH_HOME/sync-local.yaml" \
           "$DSH_HOME/heavy-server-overlay.json" \
           "$PROFILE_DIR/settings.yaml" "$PROFILE_DIR/cordis.patch.yml" "$PROFILE_DIR/package.json" \
           "$PROFILE_DIR/pnpm-lock.yaml" "$PROFILE_DIR/pnpm-workspace.yaml"; do
    [ -f "$f" ] || continue
    rel="${f#/}"
    mkdir -p "$b/root/$(dirname "$rel")" 2>/dev/null || continue
    cp -p "$f" "$b/root/$rel" 2>/dev/null || true
  done
  # The installed service unit is part of the pre-update state: a rollback must
  # restore the previous unit too (the 1.137 macOS crash loop was a rewritten
  # plist whose loaded job kept the old Node), not just the tree and profile.
  if [ -n "${SERVICE_UNIT:-}" ]; then
    case "$OS" in
      linux) f="$HOME/.config/systemd/user/$SERVICE_UNIT";;
      darwin) f="$HOME/Library/LaunchAgents/$SERVICE_UNIT.plist";;
      *) f="";;
    esac
    if [ -n "$f" ] && [ -f "$f" ]; then
      rel="${f#/}"
      mkdir -p "$b/root/$(dirname "$rel")" 2>/dev/null
      cp -p "$f" "$b/root/$rel" 2>/dev/null || true
    fi
  fi
  # Whole directories of operator state: per-device patch files and the
  # harness-owned key-pool state written under $DSH_HOME/pools.
  for d in "$PROFILE_DIR/device-patches" "$DSH_HOME/pools"; do
    [ -d "$d" ] || continue
    while IFS= read -r f; do
      [ -f "$f" ] || continue
      rel="${f#/}"
      mkdir -p "$b/root/$(dirname "$rel")" 2>/dev/null || continue
      cp -p "$f" "$b/root/$rel" 2>/dev/null || true
    done < <(find "$d" -type f 2>/dev/null)
  done
  return 0
}

# Restore from the pristine pre-update snapshot taken before any profile merge
# or migration ran. Files the update pipeline rewrites (the patch merge, the
# dependency union, pnpm's lock, migrations) have mtimes newer than the snapshot
# and would trip an mtime guard, so they are always restored; for every other
# file a live copy whose content differs from the snapshot is an operator edit
# made during the update and is kept. A missing or byte-identical copy is
# restored (recreated) from the snapshot.
restore_user_files() { # dir
  local b="$1" f rel live failed=0 total=0 skipped=0
  [ -d "$b/root" ] || return 0
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    total=$((total + 1))
    rel="${f#"$b"/root/}"
    live="/$rel"
    case "$live" in
      "${DSH_HOME:-}/settings.yaml"|"${PROFILE_DIR:-}/settings.yaml"|"${PROFILE_DIR:-}/cordis.patch.yml"|"${PROFILE_DIR:-}/package.json"|"${PROFILE_DIR:-}/pnpm-lock.yaml"|"${PROFILE_DIR:-}/pnpm-workspace.yaml") : ;;
      "$HOME/.config/systemd/user/"*|"$HOME/Library/LaunchAgents/"*) : ;;
      *)
        if [ -f "$live" ]; then
          if cmp -s "$f" "$live"; then continue; fi
          log "rollback: keeping $live (content differs from the backup; treating it as an operator edit)"
          skipped=$((skipped + 1))
          continue
        fi
        ;;
    esac
    if ! mkdir -p "$(dirname "$live")"; then
      printf '%s: ERROR: cannot create %s while restoring %s\n' "$SCRIPT_NAME" "$(dirname "$live")" "$live" >&2
      failed=$((failed + 1))
      continue
    fi
    if cp -p "$f" "$live"; then
      log "restored $live"
    else
      printf '%s: ERROR: could not restore %s from %s\n' "$SCRIPT_NAME" "$live" "$f" >&2
      failed=$((failed + 1))
    fi
  done <<EOF
$(find "$b/root" -type f 2>/dev/null)
EOF
  if [ "$skipped" -gt 0 ]; then
    warn "rollback: kept $skipped file(s) whose content differs from the backup (see the log for paths)"
  fi
  if [ "$failed" -gt 0 ]; then
    printf '%s: ERROR: rollback restore is INCOMPLETE: %s of %s backed-up file(s) were not restored; the active config may mix old and new files. Restore them manually from %s/root/ (paths there mirror /).\n' \
      "$SCRIPT_NAME" "$failed" "$total" "$b" >&2
    return 1
  fi
  return 0
}

# A failure before the `current` switch must not leave the live profile mutated
# by the profile merge, the dependency union, pnpm, or migrations: restore the
# pristine early backup before exiting. Clearing the marker disarms the EXIT
# trap's catch-all so a die() path restores exactly once.
# Move quarantined profile strays back to their original paths. Used only when
# the update fails before the switch: the operator's files must be exactly where
# they were, not stranded in a backups directory that only a successful update
# is meant to produce.
restore_profile_strays() {
  local root="${PROFILE_STRAYS_BACKUP:-}" orig dest
  if [ -z "$root" ] || [ ! -f "$root/restore.tsv" ]; then
    PROFILE_STRAYS_BACKUP=""
    return 0
  fi
  while IFS="$(printf '\t')" read -r orig dest; do
    [ -n "$orig" ] && [ -n "$dest" ] || continue
    [ -e "$dest" ] || continue
    [ -e "$orig" ] && continue
    if mkdir -p "$(dirname "$orig")" && mv "$dest" "$orig" 2>/dev/null; then
      log "restored quarantined stray $orig"
    else
      warn "could not restore quarantined stray $orig (kept at $dest)"
    fi
  done < "$root/restore.tsv"
  PROFILE_STRAYS_BACKUP=""
  return 0
}

restore_pre_switch() { # backup [label]
  local b="$1" label="${2:-the update}"
  restore_profile_tree "${PROFILE_TREE_DIR:-}" || warn "pre-switch restore of the profile plugins did not complete; do not restart before running the update again"
  PROFILE_TREE_DIR=""
  restore_profile_strays
  [ -n "$b" ] && [ -d "$b/root" ] || return 0
  log "$label failed before the switch; restoring user files from $b"
  restore_user_files "$b" || warn "pre-switch restore from $b did not complete; restore the remaining files from $b/root/ manually"
  PRE_SWITCH_RESTORE=""
  return 0
}

write_diagnostics() { # status [detail]
  local dir="$DSH_HOME/diagnostics" status="$1" detail="${2:-}"
  mkdir -p "$dir" 2>/dev/null || return 0
  if [ -n "$detail" ]; then
    printf '{"ts":"%s","action":"update","from":"%s","to":"%s","status":"%s","detail":"%s"}\n' \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(json_escape "$PREV_VERSION")" "$(json_escape "$VERSION")" "$(json_escape "$status")" "$(json_escape "$detail")" \
      >> "$dir/update.jsonl" 2>/dev/null || true
  else
    printf '{"ts":"%s","action":"update","from":"%s","to":"%s","status":"%s"}\n' \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(json_escape "$PREV_VERSION")" "$(json_escape "$VERSION")" "$(json_escape "$status")" \
      >> "$dir/update.jsonl" 2>/dev/null || true
  fi
  return 0
}

run_migrations() {
  seed_home || return 1
  profile_install || return 1
  run_profile_plugin_build || return 1
  local engine="$PROFILE_DIR/scripts/dsh-sync-merge.mjs" m rc
  if [ -n "$MERGE_BASELINE" ] && [ -f "$engine" ]; then
    log "config merge: three-way merge against $MERGE_BASELINE (backups under $PROFILE_DIR/.backup-*)"
    local ts backup_dir patch out tmp
    ts="$(date +%Y%m%d-%H%M%S)"
    backup_dir="$PROFILE_DIR/.backup-$ts"
    mkdir -p "$backup_dir" 2>/dev/null || true
    patch="$PROFILE_DIR/device-patches/$(host_short_name).yaml"
    # No device patch: merge with empty input rather than re-feeding
    # sync-local.yaml as a third layer (idempotent but misleading).
    [ -f "$patch" ] || patch="/dev/null"
    out="$PROFILE_DIR/settings.yaml"
    if [ -f "$out" ]; then cp -p "$out" "$backup_dir/settings.yaml" 2>/dev/null || true; fi
    tmp="$out.merge-$$.tmp"
    ( run_limited 300 "$NODE" "$engine" merge "$MERGE_BASELINE" "$patch" "$DSH_HOME/sync-local.yaml" "$tmp" >&2 )
    rc=$?
    if [ "$rc" -ne 0 ] || [ ! -f "$tmp" ]; then
      rm -f "$tmp"
      warn "config merge exited $rc; keeping the user's files (never fail closed)"
    else
      # Dry-run diff before the write: show what the merge would change, then
      # apply it. The engine keeps user-touched values per its own three-way rules.
      if [ -f "$out" ]; then
        if diff -u "$out" "$tmp" > "$backup_dir/merge.diff" 2>/dev/null; then
          log "config merge: dry-run diff is empty; nothing to apply"
        else
          log "config merge: dry-run diff written to $backup_dir/merge.diff; applying"
        fi
      fi
      mv "$tmp" "$out" || warn "config merge: could not replace $out"
    fi
  else
    log "config merge: layered defaults seeded from shipped templates; no --merge-baseline given (user files untouched)"
  fi
  for m in "$HARNESS"/scripts/migrations/*.mjs; do
    [ -f "$m" ] || continue
    log "migration: $m"
    if ! ( DSH_HOME="$DSH_HOME" run_limited 300 "$NODE" "$m" >&2 ); then
      warn "migration $m failed (never fail closed; continuing)"
      MIGRATION_FAILURES="${MIGRATION_FAILURES:+$MIGRATION_FAILURES, }$(basename "$m")"
    fi
  done
  if [ -n "$MIGRATION_FAILURES" ]; then
    warn "migrations completed with failure(s): $MIGRATION_FAILURES (fail-open; the update continues)"
    write_diagnostics migrated-partial "$MIGRATION_FAILURES"
  else
    write_diagnostics migrated
  fi
  return 0
}

# ── Self-check ──────────────────────────────────────────────────────────────
selfcheck() {
  local ok=0 v rc
  CHECK_VERSION=0; CHECK_HELP=0; CHECK_SMOKE=0; CHECK_AUDIT="skipped"
  v="$(run_limited 60 "$NODE" "$HARNESS/apps/cli/lib/bin.js" --version 2>/dev/null)" || { warn "self-check: --version failed"; ok=1; }
  if [ -n "$v" ]; then CHECK_VERSION=1; else warn "self-check: empty version"; ok=1; fi
  if ( run_limited 60 "$NODE" "$HARNESS/apps/cli/lib/bin.js" --help >/dev/null 2>&1 ); then CHECK_HELP=1; else warn "self-check: --help failed"; ok=1; fi
  if ( run_limited 300 "$NODE" "$HARNESS/apps/cli/lib/bin.js" --profile "$PROFILE" --dump-default-config >/dev/null 2>&1 ); then
    CHECK_SMOKE=1
  else
    warn "self-check: smoke (--dump-default-config) failed"; ok=1
  fi
  local audit="$HARNESS/scripts/error-audit.mjs"
  if [ -f "$audit" ] && [ -d "$DSH_HOME/sessions" ] && [ -n "$(ls -A "$DSH_HOME/sessions" 2>/dev/null)" ]; then
    ( run_limited 300 "$NODE" "$audit" --json-only > "$PREFIX/harness/.last-audit.json" 2>/dev/null )
    rc=$?
    case "$rc" in
      0) CHECK_AUDIT="pass";;
      2) CHECK_AUDIT="skip (no input)";;
      *) CHECK_AUDIT="warn (exit $rc)";;
    esac
  else
    CHECK_AUDIT="skipped (no corpus)"
  fi
  AUDIT_RESULT="$CHECK_AUDIT"
  if [ "${DSH_UPDATE_SELFTEST_FAIL:-0}" = 1 ]; then
    warn "self-check: DSH_UPDATE_SELFTEST_FAIL is set; forcing failure (test hook)"
    ok=1
  fi
  [ "$ok" = 0 ]
}

# ── JSON / summary output ───────────────────────────────────────────────────
emit_json() { # action ok
  [ "$JSON_OUT" = 1 ] || return 0
  # The inspection object is appended only when a dry-run update produced one,
  # so every other invocation's JSON output stays byte-identical.
  local extra=""
  [ -n "${DRY_INSPECTION_JSON:-}" ] && extra="$extra, \"inspection\": $DRY_INSPECTION_JSON"
  [ -n "${UPDATE_DETAIL_JSON:-}" ] && extra="$extra, \"update\": $UPDATE_DETAIL_JSON"
  [ -n "${UPDATE_ACTIONS_JSON:-}" ] && extra="$extra, \"updateActions\": $UPDATE_ACTIONS_JSON"
  [ -n "${RESIDUE_JSON:-}" ] && extra="$extra, \"residueCleanup\": $RESIDUE_JSON"
  [ -n "${HEALTH_JSON:-}" ] && extra="$extra, \"health\": $HEALTH_JSON"
  printf '{"ok": %s, "action": "%s", "dryRun": %s, "prefix": "%s", "version": "%s", "previousVersion": "%s", "channel": "%s", "source": "%s", "sourceUrl": "%s", "harnessDir": "%s", "currentLink": "%s", "node": "%s", "nodeOrigin": "%s", "pnpm": "%s", "dshHome": "%s", "profile": "%s", "profileSource": "%s", "profileRef": "%s", "serviceUnit": "%s", "backfill": "%s", "rolledBack": %s, "checks": {"version": %s, "help": %s, "smoke": %s, "audit": "%s"}%s}\n' \
    "$2" "$1" "$DRY_RUN" "$(json_escape "$PREFIX")" "$(json_escape "$VERSION")" "$(json_escape "${PREV_VERSION:-}")" \
    "$(json_escape "$CHANNEL")" "$(json_escape "$SOURCE")" "$(json_escape "$SOURCE_URL")" "$(json_escape "$HARNESS")" \
    "$(json_escape "$PREFIX/harness/current")" "$(json_escape "$NODE")" "$(json_escape "$NODE_ORIGIN")" "$(json_escape "$PNPM")" \
    "$(json_escape "$DSH_HOME")" "$(json_escape "$PROFILE")" "$(json_escape "$PROFILE_SOURCE")" "$(json_escape "$PROFILE_REF")" \
    "$(json_escape "$SERVICE_UNIT")" "$(json_escape "$BACKFILL")" \
    "$ROLLED_BACK" "$CHECK_VERSION" "$CHECK_HELP" "$CHECK_SMOKE" "$(json_escape "$CHECK_AUDIT")" "$extra"
  return 0
}

web_url() { # the URL the web surface serves after `dsh web` starts
  local port="${DSH_WEB_PORT:-3080}"
  case "$port" in ''|*[!0-9]*) port=3080;; esac
  # Port 0 asks the OS for a free port, so the bound URL is unknowable here.
  if [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then port=3080; fi
  printf 'http://%s:%s' "${DSH_WEB_HOST:-127.0.0.1}" "$port"
}

maybe_open_browser() { # url — best-effort handoff; detached and never fatal
  local url="$1" opener=""
  if [ "$NO_OPEN" = 1 ] || [ "${DSH_NO_OPEN:-0}" = 1 ]; then
    log "browser: not opening the URL (--no-open)"
    return 0
  fi
  if [ -n "${CI:-}" ] || [ -n "${GITHUB_ACTIONS:-}" ] || [ "$JSON_OUT" = 1 ]; then
    log "browser: not opening the URL (non-interactive session)"
    return 0
  fi
  # An SSH session has no local display even when X11 forwarding sets DISPLAY;
  # opening remotely either fails or hangs, so never try.
  if [ -n "${SSH_CONNECTION:-}" ] || [ -n "${SSH_CLIENT:-}" ] || [ -n "${SSH_TTY:-}" ]; then
    log "browser: SSH session; open $url yourself"
    return 0
  fi
  case "$OS" in
    linux)
      if [ -z "${DISPLAY:-}" ] && [ -z "${WAYLAND_DISPLAY:-}" ]; then
        log "browser: no display session; open $url yourself"
        return 0
      fi
      opener="$(command -v xdg-open 2>/dev/null || true)"
      ;;
    darwin)
      opener="$(command -v open 2>/dev/null || true)"
      ;;
    *) return 0;;
  esac
  if [ -z "$opener" ]; then
    say "  open:     no browser opener found; open ${url} yourself"
    return 0
  fi
  # Detached so a slow/hung opener can never block the installer; failure is
  # not fatal — the URL was already printed above.
  ( "$opener" "$url" >/dev/null 2>&1 & ) || true
  log "browser: asked $opener to open $url"
  return 0
}

web_ready() { # url -> 0 when the HTTP surface answers
  local code
  command -v curl >/dev/null 2>&1 || return 1
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "$1" 2>/dev/null || true)"
  case "$code" in 2*|3*|401|403) return 0;; *) return 1;; esac
}

# The authenticated URL the running Web instance recorded under
# $DSH_HOME/state/web-url.json — exactly what `dsh web` reads and opens. Opens
# nothing when the record is absent, stale (pid gone), or not answering; a bare
# `web_url()` would land on the untokenized loopback page and show the remote
# connection gate instead of the app.
web_state_open_url() {
  local state="$DSH_HOME/state/web-url.json" parsed url pid
  [ -f "$state" ] || return 1
  parsed="$("$NODE" -e '
const fs = require("fs")
try {
  const s = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
  if (typeof s.url !== "string" || typeof s.pid !== "number" || typeof s.port !== "number" || typeof s.host !== "string") process.exit(1)
  process.stdout.write([s.url, s.host, String(s.port), String(s.pid)].join("\t"))
} catch { process.exit(1) }
' "$state" 2>/dev/null)" || return 1
  url="${parsed%%$'\t'*}"
  parsed="${parsed#*$'\t'}"
  parsed="${parsed#*$'\t'}"
  parsed="${parsed#*$'\t'}"
  pid="$parsed"
  [ -n "$url" ] || return 1
  case "$pid" in ''|*[!0-9]*) return 1;; esac
  kill -0 "$pid" 2>/dev/null || return 1
  web_ready "$url" || return 1
  printf '%s' "$url"
}

maybe_open_browser_when_up() {
  # A just-finished install may have no server bound yet. Open only the
  # tokenized URL the serving instance recorded (the same one `dsh web` opens);
  # otherwise hand off to `dsh web`, which opens the browser once it is up.
  local url=""
  url="$(web_state_open_url 2>/dev/null || true)"
  if [ -n "$url" ]; then
    maybe_open_browser "$url"
    return 0
  fi
  log "browser: no live tokenized Web URL recorded; run 'dsh web' (it opens the browser once the service is up)"
  return 0
}

# One consistent box width for the banner and the end summary. Box rows are
# built from visible length, so colour never shifts the right border.
BOX_WIDTH=76

box_rule_chars() { # -> BOX_WIDTH copies of the light horizontal rule
  local i=0 line=""
  while [ "$i" -lt "$BOX_WIDTH" ]; do
    line="${line}─"
    i=$((i + 1))
  done
  printf '%s' "$line"
}

box_rule() { # top|bottom
  local line
  line="$(box_rule_chars)"
  if [ "$1" = top ]; then
    say "  ${C_BOLD}╭${line}╮${C_RESET}"
  else
    say "  ${C_BOLD}╰${line}╯${C_RESET}"
  fi
}

box_row() { # content [colour]
  local content="$1" color="${2:-}" stripped pad spaces
  stripped="$(printf '%s' "$content" | sed -E 's/\x1b\[[0-9;]*[a-zA-Z]//g')"
  pad=$(( BOX_WIDTH - 2 - ${#stripped} ))
  [ "$pad" -ge 0 ] || pad=0
  spaces="$(printf '%*s' "$pad" '')"
  say "  ${color}${C_BOLD}│${C_RESET} ${content}${spaces} ${color}${C_BOLD}│${C_RESET}"
}

print_banner() {
  [ "$QUIET" = 1 ] && return 0
  [ "$JSON_OUT" = 1 ] && return 0
  box_rule top
  box_row "  ${C_CYAN}${C_BOLD}Enpoi Harness${C_RESET} ${C_DIM}—${C_RESET} ${C_BOLD}$1${C_RESET}" "${C_BOLD}"
  box_row "  ${C_DIM}Channel: ${CHANNEL:-stable}${C_RESET}" "${C_BOLD}"
  box_rule bottom
}

# The tailnet URL recorded by `dsh tailscale serve`, empty when not enabled.
tailnet_url_from_state() {
  local state="$PREFIX/harness/install-state.json" url
  [ -f "$state" ] || return 0
  # Parse, never grep: the state writer emits `tailnet` as compact JSON
  # (`"enabled":true`), which a spaced grep missed — every summary then said
  # "not enabled" on a served tailnet.
  if [ -n "${NODE:-}" ] && [ -x "$NODE" ]; then
    "$NODE" -e '
      try {
        const t = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).tailnet
        if (t && t.enabled === true && typeof t.url === "string") process.stdout.write(t.url)
      } catch {}
    ' "$state" 2>/dev/null
    return 0
  fi
  grep -Eq '"tailnet": *\{[^}]*"enabled": *true' "$state" 2>/dev/null || return 0
  url="$(grep -Eo '"tailnet": *\{[^}]*"url": *"[^"]*"' "$state" | sed -E 's/.*"url": *"([^"]*)"/\1/' | head -n 1)"
  printf '%s' "$url"
}

# The tailnet URL really served for the web port. Exposure set up by hand or by
# an older release is not in install-state.json but works all the same.
tailnet_url_from_serve() {
  [ -n "${NODE:-}" ] && [ -x "$NODE" ] && command -v tailscale >/dev/null 2>&1 || return 0
  tailscale serve status --json 2>/dev/null | "$NODE" -e '
    let s = ""
    process.stdin.on("data", (d) => { s += d }).on("end", () => {
      try {
        const ours = new RegExp("^http://(127\\.0\\.0\\.1|localhost):" + process.argv[1] + "/?$")
        for (const [host, site] of Object.entries(JSON.parse(s).Web || {})) {
          const root = site && site.Handlers && site.Handlers["/"]
          if (root && ours.test(root.Proxy || "")) { process.stdout.write("https://" + host.replace(/:443$/, "")); return }
        }
      } catch {}
    })
  ' "${DSH_WEB_PORT:-3080}" 2>/dev/null || true
}

# Whether the profile document turns the Connections remote switch on. The
# switch lives in the profile patch as `connections.remote.enabled`; a tolerant
# read avoids requiring a YAML parser in the installer.
remote_switch_enabled() {
  local doc="$PROFILE_DIR/cordis.patch.yml"
  [ -f "$doc" ] || return 1
  "$NODE" -e '
    const fs = require("fs")
    const text = fs.readFileSync(process.argv[1], "utf8")
    const at = text.indexOf("id: connections")
    if (at < 0) process.exit(1)
    process.exit(/enabled:\s*true/.test(text.slice(at, at + 400)) ? 0 : 1)
  ' "$doc" 2>/dev/null
}

# The default-route LAN IPv4, empty when none is found. Linux and macOS agree
# on `ip route`-style output only via the platform tools below.
default_lan_ipv4() {
  if [ "$OS" = darwin ]; then
    ifconfig 2>/dev/null | awk '/inet /{print $2}' | grep -v '^127\.' | head -n 1
  else
    ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}'
  fi
}

print_summary() { # action
  local action="$1" url tailnet_url overlay action_past lan_ip
  url="$(web_url)"
  tailnet_url="$(tailnet_url_from_state)"
  [ -n "$tailnet_url" ] || tailnet_url="$(tailnet_url_from_serve)"
  overlay="$PROFILE_DIR/device-patches/$(host_short_name)"
  case "$action" in
    update) action_past="updated" ;;
    *) action_past="${action}ed" ;;
  esac
  [ "$JSON_OUT" = 1 ] && return 0
  say ""
  say "  ${C_GREEN}${C_BOLD}╭$(box_rule_chars)╮${C_RESET}"
  box_row "  ${C_BOLD}Enpoi Harness successfully ${action_past}!${C_RESET}" "${C_GREEN}"
  box_row "" "${C_GREEN}"
  box_row "  ${C_BOLD}Version:${C_RESET}   ${VERSION} (${CHANNEL:-stable})" "${C_GREEN}"
  box_row "  ${C_BOLD}Location:${C_RESET}  ${PREFIX}" "${C_GREEN}"
  box_row "" "${C_GREEN}"
  box_row "  ${C_BOLD}Web:${C_RESET}       ${C_CYAN}${url}${C_RESET}" "${C_GREEN}"
  if [ -n "$tailnet_url" ]; then
    box_row "  ${C_BOLD}Tailnet:${C_RESET}   ${C_CYAN}${tailnet_url}${C_RESET}" "${C_GREEN}"
  else
    box_row "  ${C_BOLD}Tailnet:${C_RESET}   ${C_DIM}not enabled — run ${C_RESET}dsh tailscale serve" "${C_GREEN}"
  fi
  if remote_switch_enabled; then
    lan_ip="$(default_lan_ipv4)"
    if [ -n "$lan_ip" ]; then
      box_row "  ${C_BOLD}LAN:${C_RESET}       ${C_CYAN}http://${lan_ip}:${DSH_WEB_PORT:-3080}${C_RESET} ${C_DIM}(plain HTTP — Tailscale recommended)${C_RESET}" "${C_GREEN}"
    fi
  fi
  box_row "  ${C_BOLD}Terminal:${C_RESET}  dsh (or dsh tui) opens the terminal UI" "${C_GREEN}"
  box_row "" "${C_GREEN}"
  box_row "  ${C_BOLD}Commands:${C_RESET}" "${C_GREEN}"
  box_row "    ${C_CYAN}dsh${C_RESET}                    terminal UI" "${C_GREEN}"
  box_row "    ${C_CYAN}dsh web${C_RESET}                open or attach to the Web UI" "${C_GREEN}"
  box_row "    ${C_CYAN}dsh update${C_RESET}             update to the newest release" "${C_GREEN}"
  box_row "    ${C_CYAN}dsh doctor${C_RESET}             system diagnostics" "${C_GREEN}"
  box_row "    ${C_CYAN}dsh tailscale serve${C_RESET}    expose the Web UI on this tailnet" "${C_GREEN}"
  box_row "    ${C_CYAN}dsh -h${C_RESET}                 all commands and options" "${C_GREEN}"
  if [ -n "$MIGRATION_FAILURES" ]; then
    box_row "" "${C_YELLOW}"
    box_row "  ${C_YELLOW}Migrations:${C_RESET} $MIGRATION_FAILURES (failed-open; see log)" "${C_YELLOW}"
  fi
  if [ -n "$LOG_FILE" ] && [ -f "$LOG_FILE" ] && [ "$LOG_FILE" != "/dev/null" ]; then
    box_row "" "${C_GREEN}"
    box_row "  ${C_BOLD}Log:${C_RESET}       ${LOG_FILE}" "${C_GREEN}"
  fi
  say "  ${C_GREEN}${C_BOLD}╰$(box_rule_chars)╯${C_RESET}"
  say ""
  case ":$PATH:" in
    *":${BIN_DIR}:"*) :;;
    *) say "  ${C_YELLOW}!${C_RESET} ${C_BOLD}Note:${C_RESET} Add ${BIN_DIR} to your PATH (restart your shell, or source its startup file: ~/.profile, ~/.bashrc, ~/.zshrc, or fish config)";;
  esac
  say ""
}

# ── Dry-run plans ───────────────────────────────────────────────────────────
dry_run_plan() {
  local ref="${REF:-$CHANNEL}"
  say "dsh installer dry run (no writes)"
  say "  os/arch:   $OS/$ARCH"
  say "  prefix:    $PREFIX"
  say "  bin dir:   $BIN_DIR"
  say "  channel:   $CHANNEL (ref: $ref)"
  if [ -n "$SOURCE" ]; then say "  source:    $SOURCE"; else say "  source:    $DSH_GITHUB_URL/archive/$ref.tar.gz"; fi
  local p_source="$PROFILE_SOURCE"
  if [ -z "$p_source" ] || [ "$p_source" = "$DEFAULT_PROFILE_SOURCE" ]; then
    if [ -n "$SOURCE" ] && [ -d "$SOURCE/profile/$PROFILE" ]; then
      p_source="$SOURCE/profile/$PROFILE (bundled with harness)"
    elif [ -d "$PREFIX/harness/current/profile/$PROFILE" ]; then
      p_source="$PREFIX/harness/current/profile/$PROFILE (bundled with harness)"
    fi
  fi
  if [ -n "$p_source" ]; then say "  profile:   $PROFILE (source: $p_source${PROFILE_REF:+, ref: $PROFILE_REF})"; else say "  profile:   $PROFILE (shipped template)"; fi
  if detect_os_arch >/dev/null 2>&1; then :; fi
  if resolve_node 0 >/dev/null 2>&1; then
    say "  node:      $NODE ($NODE_ORIGIN)"
  else
    say "  node:      none matching ${DSH_MIN_NODE_VERSION} (^24.22.3 || >=26.13.1) found; would fetch Node v${DSH_NODE_VERSION} into $PREFIX/runtime/node/$DSH_NODE_VERSION"
  fi
  if [ -d "$SOURCE" ]; then
    local v
    v="$("$NODE" -e 'process.stdout.write(String(require(process.argv[1]+"/package.json").version))' "$SOURCE" 2>/dev/null || true)"
    [ -n "$v" ] && say "  version:   $v"
  fi
  say "  steps:     verified prebuilt release (when one is published) or fetch"
  say "             -> pnpm install --frozen-lockfile -> pnpm run build"
  say "             -> fetch+seed profile (if a source is set) -> seed \$DSH_HOME (initProfile)"
  say "             -> profile deps (pnpm install) -> profile plugin build (if present)"
  say "             -> shim $BIN_DIR/dsh -> install-state.json"
  [ "$WRITE_RC" = 1 ] && say "  rc:        would add the PATH line to the detected shell's startup files (bash/zsh/fish)"
  [ "$UPDATE_MODE" = 1 ] && say "  update:    migrations -> switch current -> service (if unit) -> backfill (if present) -> self-check -> rollback on failure"
  say "  tailnet:   not configured by install/update (explicit opt-in: dsh tailscale serve)"
}

# ── Update inspection (read-only, `--update --dry-run` only) ────────────────
# `ds update --dry-run` adds a manifest-based inspection of the newest release:
# the ladder rung an apply would choose, the expected download bytes (diff
# chain vs full tarball), changed files, the deletions an apply would make,
# and the installed tree classified against the installed version's baseline
# release manifest. It is entirely read-only: manifests are decompressed in
# memory, sizes are probed with HEAD requests, and nothing is written to disk.
# The logic lives in scripts/update-inspect.mjs — the local copy when this
# script runs from a checkout (or from a tree that ships it), otherwise the
# channel copy streamed from raw.githubusercontent.com into node's stdin (no
# temporary file). Every step degrades to an honest note (no reachable release,
# no target manifest, no baseline) instead of guessing.
update_inspect_module() { # -> path of a local module when one exists
  local script_dir=""
  script_dir="$(cd "$(dirname "$0")" 2>/dev/null && pwd -P)" || script_dir=""
  if [ -n "$script_dir" ] && [ -f "$script_dir/update-inspect.mjs" ]; then
    printf '%s\n' "$script_dir/update-inspect.mjs"
    return 0
  fi
  if [ -n "${REPO_ROOT:-}" ] && [ -f "$REPO_ROOT/scripts/update-inspect.mjs" ]; then
    printf '%s\n' "$REPO_ROOT/scripts/update-inspect.mjs"
    return 0
  fi
  return 1
}

update_inspect_raw_url() { # ref -> raw module URL on the selected channel
  local ref="$1"
  case "$DSH_GITHUB_URL" in
    https://github.com/*) printf 'https://raw.githubusercontent.com/%s/%s/scripts/update-inspect.mjs\n' "$DSH_GITHUB_REPO" "$ref";;
    *) printf '%s/raw/%s/scripts/update-inspect.mjs\n' "$DSH_GITHUB_URL" "$ref";;
  esac
}

update_inspect_run() { # args... -> module stdout; nonzero when the module is unavailable
  local module="" url=""
  module="$(update_inspect_module 2>/dev/null || true)"
  if [ -n "$module" ]; then
    # run_limited exec()s, so it must run in a subshell (see its own contract).
    ( run_limited 180 "$NODE" "$module" "$@" )
    return $?
  fi
  url="$(update_inspect_raw_url "${REF:-$CHANNEL}")"
  # Verify the module exists before streaming it, so a 404 is never executed
  # as an empty program; the stream keeps the dry run from writing any file.
  # The module runs main() when DSH_UPDATE_INSPECT_MAIN=1 because a stdin
  # module's import.meta.url never matches argv[1]. Both pipeline elements run
  # in subshells, so the exec inside run_limited stays contained.
  ( run_limited 30 curl -fsSL --connect-timeout 10 --max-time 30 -o /dev/null "$url" 2>/dev/null ) || return 1
  run_limited 120 curl -fsSL --connect-timeout 10 --max-time 60 "$url" 2>/dev/null \
    | DSH_UPDATE_INSPECT_MAIN=1 "$NODE" --input-type=module - "$@"
}

# ── Update request flags (`--forget`, `--accept-shipped`) ───────────────────
# Design §3.5 CLI parity for the preservation controls: the files stay canonical
# and hand-editable, and these flags record the same entries, report every
# action, and never fail an update (an unsafe path is refused loudly).

update_path_unsafe() { # path -> 0 when unsafe (mirrors the engine's rel-path rules)
  case "$1" in
    ''|/*|*\\*|./*|*/./*|*/../*|../*|*/..|*//*|*/) return 0;;
    *[[:cntrl:]]*) return 0;;
  esac
  return 1
}

update_forget_path() { # relpath -> 0 handled, 1 refused; sets FORGET_OUTCOME
  local rel="$1" file="$DSH_HOME/update/tombstones.txt"
  FORGET_OUTCOME=""
  if update_path_unsafe "$rel"; then
    warn "--forget: refusing unsafe path '$rel' (relative paths only, no '..' or control characters)"
    FORGET_OUTCOME="refused: unsafe path"
    return 1
  fi
  mkdir -p "$DSH_HOME/update" 2>/dev/null || true
  if [ -f "$file" ] && { grep -qxF -- "$rel" "$file" 2>/dev/null || grep -qxF -- "'$rel'" "$file" 2>/dev/null || grep -qxF -- "\"$rel\"" "$file" 2>/dev/null; }; then
    say "  forget:   $rel is already tombstoned (no change)"
    FORGET_OUTCOME="already"
    return 0
  fi
  if printf '%s\n' "$rel" >> "$file" 2>/dev/null; then
    say "  forget:   recorded $rel in $file"
    log "--forget: appended $rel to $file"
    FORGET_OUTCOME="recorded"
    return 0
  fi
  warn "--forget: could not write $file"
  FORGET_OUTCOME="could not write tombstones.txt"
  return 1
}

update_base_member() { # archive relpath -> member name; empty when absent
  local archive="$1" rel="$2"
  case "$archive" in
    *.gz) tar -tzf "$archive" 2>/dev/null | update_member_awk "$rel";;
    *) tar -tf "$archive" 2>/dev/null | update_member_awk "$rel";;
  esac
}

update_member_awk() { # relpath; reads members on stdin, prints the match
  awk -v p="$1" '
    { s = $0
      s2 = s
      if (substr(s2, length(s2), 1) == "/") s2 = substr(s2, 1, length(s2) - 1)
      n = length(p)
      if (s2 == p || s2 == "./" p) { print s; exit }
      if (length(s2) > n && substr(s2, length(s2) - n + 1) == p && substr(s2, length(s2) - n, 1) == "/") { print s; exit }
    }'
}

# Remove the pin for one path and, when the installed version's pristine base
# archive is available and checksum-verified, restore that path's shipped bytes
# now. The archive is the release tree by construction, so a member extracted
# from it carries the file at its manifest hash. Without a base the file is left
# alone and the next update takes the shipped version (the pin is gone either
# way). Sets ACCEPT_RESULT_RESTORED/ACCEPT_RESULT_NOTE.
update_accept_shipped_path() { # relpath -> 0 handled (see result globals), 1 refused
  local rel="$1" pins="$DSH_HOME/update/pins.yaml" rc=0
  ACCEPT_RESULT_RESTORED=0
  ACCEPT_RESULT_NOTE=""
  if update_path_unsafe "$rel"; then
    warn "--accept-shipped: refusing unsafe path '$rel' (relative paths only, no '..' or control characters)"
    ACCEPT_RESULT_NOTE="refused: unsafe path"
    return 1
  fi
  if [ -f "$pins" ]; then
    local tmp="$pins.tmp.$$"
    awk -v p="$rel" '
      function norm(s, sq, dq, c) {
        sub(/^[[:space:]]+/, "", s); sub(/[[:space:]]+$/, "", s)
        if (s ~ /^-[[:space:]]+/) sub(/^-[[:space:]]+/, "", s)
        sq = sprintf("%c", 39); dq = sprintf("%c", 34)
        c = substr(s, 1, 1); if (c == sq || c == dq) s = substr(s, 2)
        c = substr(s, length(s), 1); if (c == sq || c == dq) s = substr(s, 1, length(s) - 1)
        return s
      }
      { if (norm($0) == p) { found = 1; next } print }
      END { if (!found) exit 3 }
    ' "$pins" > "$tmp"
    rc=$?
    case "$rc" in
      0)
        if mv "$tmp" "$pins" 2>/dev/null; then
          say "  accept:   pin removed for $rel ($pins)"
          log "--accept-shipped: removed the pin for $rel from $pins"
        else
          rm -f "$tmp"
          warn "--accept-shipped: could not rewrite $pins; the pin is unchanged"
          ACCEPT_RESULT_NOTE="could not rewrite pins.yaml; the pin is unchanged"
          return 0
        fi
        ;;
      3)
        rm -f "$tmp"
        say "  accept:   no pin for $rel in $pins (nothing to remove)"
        ;;
      *)
        rm -f "$tmp"
        warn "--accept-shipped: could not parse $pins (awk exit $rc); the pin is untouched"
        ACCEPT_RESULT_NOTE="pins.yaml unreadable; the pin is untouched"
        return 0
        ;;
    esac
  else
    say "  accept:   no pin file at $pins (nothing to remove)"
  fi

  local base=""
  local slot_gz="$PREFIX/harness/.bases/$installed_version.tar.gz" slot_tar="$PREFIX/harness/.bases/$installed_version.tar"
  local cache_archive="$PREFIX/harness/.cache/dsh-harness-$installed_version-$OS-$ARCH.tar.gz"
  if [ -s "$slot_gz" ] && [ -s "$slot_gz.sha256" ]; then base="$slot_gz"
  elif [ -s "$slot_tar" ] && [ -s "$slot_tar.sha256" ]; then base="$slot_tar"
  elif [ -s "$cache_archive" ] && [ -s "$cache_archive.sha256" ]; then base="$cache_archive"
  fi
  if [ -z "$base" ]; then
    say "  accept:   no pristine archive for $installed_version; the next update will take the shipped $rel"
    ACCEPT_RESULT_NOTE="no pristine archive for $installed_version; the next update will take the shipped file"
    return 0
  fi
  local expected actual
  expected="$(awk 'NR==1 {print $1}' "$base.sha256" 2>/dev/null || true)"
  actual="$(sha256_of "$base" 2>/dev/null || true)"
  if [ -z "$actual" ] || [ "$actual" != "$expected" ]; then
    say "  accept:   the pristine archive for $installed_version failed its checksum; the next update will take the shipped $rel"
    ACCEPT_RESULT_NOTE="pristine archive failed its checksum; the next update will take the shipped file"
    return 0
  fi
  local member=""
  member="$(update_base_member "$base" "$rel")"
  if [ -z "$member" ]; then
    say "  accept:   the pristine archive carries no $rel; the next update will take the shipped file"
    ACCEPT_RESULT_NOTE="pristine archive carries no such file; the next update will take the shipped file"
    return 0
  fi
  local tmpdir="$PREFIX/harness/.accept-shipped-$$" target version_tree
  rm -rf "$tmpdir"
  mkdir -p "$tmpdir" || { warn "--accept-shipped: could not create a temp dir"; ACCEPT_RESULT_NOTE="could not create a temp dir"; return 0; }
  case "$base" in
    *.gz) tar -xzf "$base" -C "$tmpdir" "$member" 2>/dev/null || true;;
    *) tar -xf "$base" -C "$tmpdir" "$member" 2>/dev/null || true;;
  esac
  target="$tmpdir/$member"
  version_tree="$PREFIX/harness/$current"
  if [ ! -f "$target" ]; then
    rm -rf "$tmpdir"
    say "  accept:   $rel is not a regular file in the pristine archive; nothing restored"
    ACCEPT_RESULT_NOTE="not a regular file in the pristine archive; the next update will take the shipped file"
    return 0
  fi
  if [ -f "$version_tree/$rel" ] && cmp -s "$target" "$version_tree/$rel"; then
    rm -rf "$tmpdir"
    say "  accept:   $rel already matches the shipped file (nothing to restore)"
    ACCEPT_RESULT_NOTE="already the shipped file"
    return 0
  fi
  if mkdir -p "$(dirname "$version_tree/$rel")" 2>/dev/null && mv -f "$target" "$version_tree/$rel"; then
    ACCEPT_RESULT_RESTORED=1
    say "  accept:   restored the shipped $rel from the pristine $installed_version archive"
    log "--accept-shipped: restored $version_tree/$rel from $base"
  else
    warn "--accept-shipped: could not write $version_tree/$rel"
    ACCEPT_RESULT_NOTE="could not write the installed tree"
  fi
  rm -rf "$tmpdir"
  return 0
}

update_actions_json() { # build UPDATE_ACTIONS_JSON from the result globals
  if [ -z "$FORGOT_RESULTS" ] && [ -z "$ACCEPTED_RESULTS" ]; then
    UPDATE_ACTIONS_JSON=""
    return 0
  fi
  if [ -z "$NODE" ] || [ ! -x "$NODE" ]; then
    UPDATE_ACTIONS_JSON=""
    return 0
  fi
  UPDATE_ACTIONS_JSON="$(FORGOT="$FORGOT_RESULTS" ACCEPTED="$ACCEPTED_RESULTS" "$NODE" -e '
const forgotten = []
for (const line of (process.env.FORGOT ?? "").split("\n")) {
  if (line === "") continue
  const [path, outcome] = line.split("|")
  forgotten.push({ path, outcome })
}
const acceptedShipped = []
for (const line of (process.env.ACCEPTED ?? "").split("\n")) {
  if (line === "") continue
  const [path, restored, ...noteParts] = line.split("|")
  acceptedShipped.push({ path, restored: restored === "1", note: noteParts.join("|") || null })
}
process.stdout.write(JSON.stringify({ forgotten, acceptedShipped }))
' 2>/dev/null || true)"
  [ -n "$UPDATE_ACTIONS_JSON" ] || UPDATE_ACTIONS_JSON=""
  return 0
}

update_request_flags_apply() { # applies --forget/--accept-shipped; never fails the update
  if [ -z "$FORGET_PATHS" ] && [ -z "$ACCEPT_SHIPPED_PATHS" ]; then return 0; fi
  FORGOT_RESULTS=""
  ACCEPTED_RESULTS=""
  local rel
  if [ -n "$FORGET_PATHS" ]; then
    while IFS= read -r rel; do
      [ -n "$rel" ] || continue
      if [ "$DRY_RUN" = 1 ]; then
        if update_path_unsafe "$rel"; then
          warn "--forget: refusing unsafe path '$rel'"
        else
          say "  forget:   would record $rel in $DSH_HOME/update/tombstones.txt"
          FORGOT_RESULTS="${FORGOT_RESULTS:+$FORGOT_RESULTS
}$rel|would-record"
        fi
        continue
      fi
      if update_forget_path "$rel"; then
        FORGOT_RESULTS="${FORGOT_RESULTS:+$FORGOT_RESULTS
}$rel|${FORGET_OUTCOME:-recorded}"
      else
        FORGOT_RESULTS="${FORGOT_RESULTS:+$FORGOT_RESULTS
}$rel|${FORGET_OUTCOME:-refused}"
      fi
    done <<EOF
$FORGET_PATHS
EOF
  fi
  if [ -n "$ACCEPT_SHIPPED_PATHS" ]; then
    while IFS= read -r rel; do
      [ -n "$rel" ] || continue
      if [ "$DRY_RUN" = 1 ]; then
        if update_path_unsafe "$rel"; then
          warn "--accept-shipped: refusing unsafe path '$rel'"
        else
          say "  accept:   would remove the pin for $rel and take the shipped file"
          ACCEPTED_RESULTS="${ACCEPTED_RESULTS:+$ACCEPTED_RESULTS
}$rel|0|would-accept"
        fi
        continue
      fi
      update_accept_shipped_path "$rel" || true
      ACCEPTED_RESULTS="${ACCEPTED_RESULTS:+$ACCEPTED_RESULTS
}$rel|$ACCEPT_RESULT_RESTORED|$ACCEPT_RESULT_NOTE"
    done <<EOF
$ACCEPT_SHIPPED_PATHS
EOF
  fi
  update_actions_json
  return 0
}

# pnpm is required only when a profile dependency install can run.
# profile_install returns before touching pnpm when no profile source is
# recorded, and no other update step invokes it (migrations and the config
# merge are Node scripts), so a source-less update proceeds on a device without
# pnpm. A recorded profile source can introduce a package.json mid-update, so
# it keeps the hard requirement.
ensure_update_pnpm() {
  if setup_pnpm; then return 0; fi
  if [ -z "$PROFILE_SOURCE" ]; then
    warn "pnpm unavailable; this update has no profile dependency step (no profile source recorded); continuing"
    return 0
  fi
  die "could not enable pnpm through corepack"
}

# ── Delta update apply (P3) ─────────────────────────────────────────────────
# `ds update` picks the ladder rung with the same read-only planner the dry run
# uses (scripts/update-inspect.mjs): rung 1/2 apply a consecutive diff chain,
# rung 3 downloads the full tarball. Both rungs then run the preservation
# engine (packages/host/update-engine) over a staging directory seeded from the
# active tree, so user modifications — including core-harness edits — survive
# the update. scripts/update-delta.mjs owns manifest validation, diff
# extraction (with member-name path safety), plan construction, and staged
# apply; this script owns transport, the atomic switch, and rollback.
#
# DSH_RELEASE_TAG pins the release an update targets (fixtures, bisecting);
# DSH_UPDATE_STOP_AFTER_ACTIONS is the engine's deterministic interruption
# point used by the crash-recovery drills.

# A live owner pid recorded beside a scratch path protects it from concurrent
# cleanup while the process that created it still runs.
scratch_owner_alive() { # path -> 0 when a live owner exists
  local path="$1" pid owner
  # The recorded owner file wins: a `.staging-<version>` name can end in a
  # numeric version segment that collides with a live pid.
  owner="$path.owner"
  [ -f "$owner" ] || owner="$path/.dsh-owner"
  if [ -f "$owner" ]; then
    pid="$(cat "$owner" 2>/dev/null || true)"
    case "$pid" in ''|*[!0-9]*) return 1;; esac
    kill -0 "$pid" 2>/dev/null && return 0
    return 1
  fi
  pid="${path##*-}"
  case "$pid" in
    ''|*[!0-9]*) return 1;;
    *) kill -0 "$pid" 2>/dev/null && return 0; return 1;;
  esac
}

update_delta_module() { # -> path of a local apply module when one exists
  local script_dir=""
  script_dir="$(cd "$(dirname "$0")" 2>/dev/null && pwd -P)" || script_dir=""
  if [ -n "$script_dir" ] && [ -f "$script_dir/update-delta.mjs" ]; then
    printf '%s\n' "$script_dir/update-delta.mjs"
    return 0
  fi
  if [ -n "${REPO_ROOT:-}" ] && [ -f "$REPO_ROOT/scripts/update-delta.mjs" ]; then
    printf '%s\n' "$REPO_ROOT/scripts/update-delta.mjs"
    return 0
  fi
  return 1
}

update_delta_raw_url() { # ref -> raw module URL on the selected channel
  local ref="$1"
  case "$DSH_GITHUB_URL" in
    https://github.com/*) printf 'https://raw.githubusercontent.com/%s/%s/scripts/update-delta.mjs\n' "$DSH_GITHUB_REPO" "$ref";;
    *) printf '%s/raw/%s/scripts/update-delta.mjs\n' "$DSH_GITHUB_URL" "$ref";;
  esac
}

# Run the apply module; its stdout is the engine's human report. The exit code
# is the module's (0 applied/noop/interrupted, 1 failed, 2 input rejected,
# 3 aborted, 4 foreign journal) or 2 when the module itself is unavailable.
update_delta_run() { # args...
  local module="" url=""
  module="$(update_delta_module 2>/dev/null || true)"
  [ "${DSH_KEEP_SCRATCH:-0}" = 1 ] && log "debug: update_delta_run module='${module:-<none>}' node='${NODE:-<none>}' args=$*"
  if [ -n "$module" ]; then
    # run_limited exec()s, so it must run in a subshell (see its own contract).
    ( run_limited "${DSH_DELTA_TIMEOUT:-1800}" "$NODE" "$module" "$@" )
    local rc=$?
    [ "${DSH_KEEP_SCRATCH:-0}" = 1 ] && log "debug: update_delta_run rc=$rc"
    return $rc
  fi
  url="$(update_delta_raw_url "${REF:-$CHANNEL}")"
  ( run_limited 30 curl -fsSL --connect-timeout 10 --max-time 30 -o /dev/null "$url" 2>/dev/null ) || return 2
  run_limited "${DSH_DELTA_TIMEOUT:-1800}" curl -fsSL --connect-timeout 10 --max-time 120 "$url" 2>/dev/null \
    | DSH_UPDATE_DELTA_MAIN=1 "$NODE" --input-type=module - "$@"
}

update_engine_bundle() { # tree... -> engine bundle path
  local tree candidate
  for tree in "$@"; do
    [ -n "$tree" ] || continue
    for candidate in "$tree/packages/host/update-engine/lib/index.js" "$tree/packages/host/update-engine/lib/types/index.js"; do
      if [ -f "$candidate" ]; then printf '%s\n' "$candidate"; return 0; fi
    done
  done
  return 1
}

json_pick() { # file key... -> value (objects JSON-encoded); 1 when absent
  [ -f "$1" ] || return 1
  "$NODE" -e 'const fs=require("fs");let v=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));for(const k of process.argv.slice(2)){if(v===null||v===undefined)process.exit(1);v=v[k]}if(v===undefined)process.exit(1);process.stdout.write(typeof v==="object"?JSON.stringify(v):String(v))' "$@" 2>/dev/null
}

human_bytes() { # bytes -> "1.5 MiB"
  awk -v b="${1:-}" 'BEGIN{ if(b==""||b+0<0){printf "unknown";exit} v=b+0; split("KiB MiB GiB TiB",u," "); i=0; while(v>=1024&&i<4){v/=1024;i++} if(i==0)printf "%d B",v; else if(v>=100)printf "%d %s",v,u[i]; else printf "%.1f %s",v,u[i] }'
}

# Read-only ladder evaluation: run the dry-run planner in JSON mode against the
# configured release and extract the rung, chain (oldest hop first, with each
# asset's own release tag), target version, and full-tarball size.
delta_evaluate_plan() { # tag from -> 0 when a plan was produced
  local tag="$1" from="$2" inspect_api=""
  case "$DSH_GITHUB_URL" in
    https://github.com/*) inspect_api="https://api.github.com";;
    *) inspect_api="$DSH_GITHUB_URL/api/v3";;
  esac
  local -a args=(
    --platform "$OS-$ARCH"
    --repo "$DSH_GITHUB_REPO"
    --base-url "$DSH_GITHUB_URL"
    --api-url "$inspect_api"
    --tag "$tag"
    --channel "$CHANNEL"
    --tree "$PREFIX/harness/$current"
    --pins "$DSH_HOME/update/pins.yaml"
    --tombstones "$DSH_HOME/update/tombstones.txt"
    --tombstones "$DSH_HOME/update/tombstones.yaml"
    --limit 40
    --cache-dir "$PREFIX/harness/.cache"
    --json
  )
  [ -n "$from" ] && args+=(--from "$from")
  update_inspect_run "${args[@]}" > "$DELTA_PLAN_FILE" 2>/dev/null || return 1
  [ -s "$DELTA_PLAN_FILE" ] || return 1
  "$NODE" -e '
const fs = require("fs")
const plan = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
const ladder = plan.ladder || {}
const chain = Array.isArray(ladder.chain) ? ladder.chain : []
const tags = Array.isArray(ladder.chainTags) ? ladder.chainTags : []
const lines = []
for (let i = chain.length - 1; i >= 0; i -= 1) lines.push(`${chain[i]}\t${tags[i] ?? plan.target?.version ?? ""}`)
fs.writeFileSync(process.argv[2], lines.length > 0 ? `${lines.join("\n")}\n` : "")
' "$DELTA_PLAN_FILE" "$DELTA_CHAIN_FILE" 2>/dev/null || return 1
  return 0
}

delta_plan_init() { # installed_version -> populates DELTA_* / UPDATE_TAG; never fails
  local from="$1"
  DELTA_MODE=""; DELTA_RUNG=""; DELTA_KIND=""; DELTA_UP_TO_DATE=0
  DELTA_TARGET_VERSION=""; DELTA_FULL_NAME=""; DELTA_FULL_BYTES=""; DELTA_CHAIN_COUNT=0
  UPDATE_TAG=""
  if [ "${DSH_DELTA:-0}" != 1 ]; then
    # Default: the simple full-prebuilt flow. The delta ladder, scan index,
    # preservation engine, and diff chains stay in-tree but dormant.
    log "update strategy: full prebuilt release (delta strategy disabled; set DSH_DELTA=1 or pass --delta to enable the archived delta path)"
    return 0
  fi
  log "update strategy: delta ladder + preservation engine (DSH_DELTA=1)"
  [ -z "$SOURCE" ] || return 0
  [ "${NO_PREBUILT:-0}" != 1 ] || return 0
  [ "${DSH_NO_PREBUILT:-0}" != 1 ] || return 0
  [ "${FORCE:-0}" != 1 ] || return 0
  [ -n "$NODE" ] && [ -x "$NODE" ] || return 0
  UPDATE_TAG="$(latest_release_tag 2>/dev/null || true)"
  case "$UPDATE_TAG" in
    v?*) :;;
    *) log "delta: no published release is reachable; using the full path"; UPDATE_TAG=""; return 0;;
  esac
  DELTA_PLAN_FILE="$PREFIX/harness/.update-plan-$$.json"
  DELTA_CHAIN_FILE="$PREFIX/harness/.update-chain-$$.txt"
  progress_note "delta: inspecting the release ladder (read-only)…"
  local plan_started_at
  plan_started_at="$(date +%s)"
  if ! delta_evaluate_plan "$UPDATE_TAG" "$from"; then
    log "delta: release inspection unavailable; using the full path"
    rm -f "$DELTA_PLAN_FILE" "$DELTA_CHAIN_FILE"
    DELTA_PLAN_FILE=""
    return 0
  fi
  log "delta: planner finished in $(( $(date +%s) - plan_started_at ))s"
  DELTA_RUNG="$(json_pick "$DELTA_PLAN_FILE" ladder rung 2>/dev/null || true)"
  DELTA_KIND="$(json_pick "$DELTA_PLAN_FILE" ladder kind 2>/dev/null || true)"
  DELTA_TARGET_VERSION="$(json_pick "$DELTA_PLAN_FILE" target version 2>/dev/null || true)"
  DELTA_FULL_NAME="$(json_pick "$DELTA_PLAN_FILE" ladder fullTarball name 2>/dev/null || true)"
  DELTA_FULL_BYTES="$(json_pick "$DELTA_PLAN_FILE" ladder fullTarball bytes 2>/dev/null || true)"
  [ "$DELTA_FULL_BYTES" = "null" ] && DELTA_FULL_BYTES=""
  [ -n "$DELTA_TARGET_VERSION" ] || DELTA_TARGET_VERSION="${UPDATE_TAG#v}"
  case "$DELTA_RUNG" in
    0) DELTA_UP_TO_DATE=1; DELTA_MODE="up-to-date";;
    1|2) DELTA_MODE="delta";;
    3) DELTA_MODE="full";;
    *) log "delta: planner returned no rung; using the full path"; DELTA_MODE="";;
  esac
  if [ "$DELTA_MODE" = "delta" ] && [ ! -s "$DELTA_CHAIN_FILE" ]; then
    log "delta: planner returned no diff chain; using the full path"
    DELTA_MODE=""
  fi
  case "$DELTA_MODE" in
    delta|full) RELEASE_COMMIT="$(resolve_target_commit "$UPDATE_TAG" "$DSH_GITHUB_URL" 2>/dev/null || true)";;
  esac
  log "delta: target $UPDATE_TAG rung ${DELTA_RUNG:-?} (${DELTA_MODE:-none}); full tarball ${DELTA_FULL_BYTES:-unknown} bytes"
  return 0
}

# Fetch one release asset into a directory, verified against its sha256sum
# sidecar when one is published. required=1 refuses an unverifiable artifact
# (diff archives); required=0 logs and continues (manifests, older releases).
delta_fetch_asset() { # name url dir required [label] -> 0 ok
  local name="$1" url="$2" dir="$3" required="${4:-0}" label="${5:-Fetching $1}" dest expected actual tmp
  dest="$dir/$name"
  if [ ! -s "$dest" ]; then
    tmp="$dest.download-$$"
    rm -f "$tmp"
    # run_logged renders the fetch (TTY frame; non-TTY heartbeat) from the
    # growing .download file; a failed attempt is a normal fallback trigger,
    # so the failure log tail is suppressed.
    if ! DSH_RUN_LOG_PROGRESS_FILE="$tmp" DSH_RUN_LOG_NO_FAILURE_TAIL=1 \
      run_logged "$label" "${DSH_DELTA_FETCH_TIMEOUT:-600}" "$dir" \
      curl -fsSL --retry 3 --retry-delay 1 --retry-all-errors --connect-timeout 20 --max-time "${DSH_DELTA_FETCH_TIMEOUT:-600}" "$url" -o "$tmp"; then
      rm -f "$tmp"
      return 1
    fi
    mv "$tmp" "$dest" || { rm -f "$tmp"; return 1; }
  fi
  if [ ! -s "$dest.sha256" ]; then
    tmp="$dest.sha256.tmp.$$"
    if curl -fsSL --retry 1 --connect-timeout 20 --max-time 60 "$url.sha256" -o "$tmp" 2>/dev/null; then
      mv "$tmp" "$dest.sha256"
    else
      rm -f "$tmp"
      if [ "$required" = 1 ]; then
        warn "delta: no checksum sidecar for $name; refusing the unverified artifact"
        rm -f "$dest"
        return 1
      fi
      warn "delta: no checksum sidecar for $name; continuing without archive verification (structurally validated before use)"
      return 0
    fi
  fi
  expected="$(awk 'NR==1 {print $1}' "$dest.sha256" 2>/dev/null || true)"
  actual="$(sha256_of "$dest" 2>/dev/null || true)"
  if [ -z "$actual" ] || [ -z "$expected" ] || [ "$actual" != "$expected" ]; then
    warn "delta: checksum mismatch for $name (expected ${expected:-unavailable}, got ${actual:-unavailable}); discarding the download"
    rm -f "$dest"
    return 1
  fi
  return 0
}

# Extract the pristine merge base for the installed version. A version
# directory cannot serve as the base: it holds the user's modifications, and
# merging against modified bytes would silently drop them. Sources, in order:
#   1. the per-version retained archive (harness/.bases/<version>.tar[.gz]),
#      written by every manifest-era update (a downloaded full release copied
#      verbatim, or a synthesized pristine archive);
#   2. the legacy full-release cache entry (pre-retention installs).
# Every candidate is checksum-verified; when none verifies the base stays
# empty and the engine keeps both-changed files locally with a shipped sidecar
# (reported). Sets DELTA_BASE_MODE to retained|cache|empty.
delta_prepare_base() { # from -> 0 candidate archive found, 1 empty fallback
  # Selection and checksum verification only: the archive stays untouched here.
  # Materialization happens in the apply module (scripts/update-delta.mjs),
  # which extracts just the members the plan can read — a full release archive
  # is 100K+ files and minutes of I/O the merge almost never needs.
  local from="$1" candidate="" expected actual
  local slot_gz="$PREFIX/harness/.bases/$from.tar.gz" slot_tar="$PREFIX/harness/.bases/$from.tar"
  local cache_archive="$PREFIX/harness/.cache/dsh-harness-$from-$OS-$ARCH.tar.gz"
  DELTA_BASE_MODE="empty"
  DELTA_BASE_ARCHIVE=""
  DELTA_BASE_ARCHIVE_SHA=""
  if [ -s "$slot_gz" ] && [ -s "$slot_gz.sha256" ]; then candidate="$slot_gz"
  elif [ -s "$slot_tar" ] && [ -s "$slot_tar.sha256" ]; then candidate="$slot_tar"
  elif [ -s "$cache_archive" ] && [ -s "$cache_archive.sha256" ]; then candidate="$cache_archive"
  fi
  if [ -n "$candidate" ]; then
    expected="$(awk 'NR==1 {print $1}' "$candidate.sha256" 2>/dev/null || true)"
    actual="$(sha256_of "$candidate" 2>/dev/null || true)"
    if [ -n "$actual" ] && [ "$actual" = "$expected" ]; then
      DELTA_BASE_ARCHIVE="$candidate"
      DELTA_BASE_ARCHIVE_SHA="$actual"
      case "$candidate" in
        "$PREFIX/harness/.bases/"*) DELTA_BASE_MODE="retained"; log "delta: pristine merge base archive: $candidate";;
        *) DELTA_BASE_MODE="cache"; log "delta: pristine merge base from the legacy cached release archive ($from)";;
      esac
      return 0
    fi
    warn "delta: merge base archive $candidate failed its checksum; merge base unavailable"
  fi
  log "delta: no pristine merge base for $from; both-changed files will keep local bytes with shipped sidecars"
  return 1
}

# Retain the downloaded (or cached) full release archive as the merge base for
# a version — zero extra network and no synthesis. Never fatal.
delta_retain_full_base() { # version platform
  # One assignment per statement: a single `local a="$1" b="$a/..."` line does
  # not see a/b yet (bash evaluates the RHS list in the outer scope).
  local to="$1" plat="$2"
  local src="$PREFIX/harness/.cache/dsh-harness-$to-$plat.tar.gz"
  local dest="$PREFIX/harness/.bases/$to.tar.gz"
  [ -s "$src" ] && [ -s "$src.sha256" ] || { log "merge base: no cached full archive for $to; nothing retained"; return 0; }
  [ -e "$dest" ] && return 0
  mkdir -p "$PREFIX/harness/.bases" || return 0
  substep_info "merge base: retaining the release archive for $to ($(human_bytes "$(file_size "$src")"))…"
  if cp -f "$src" "$dest.tmp-$$" 2>/dev/null && cp -f "$src.sha256" "$dest.sha256.tmp-$$" 2>/dev/null \
    && mv -f "$dest.tmp-$$" "$dest" 2>/dev/null && mv -f "$dest.sha256.tmp-$$" "$dest.sha256" 2>/dev/null; then
    substep_ok "merge base retained: $dest ($(human_bytes "$(file_size "$dest")"))"
    log "merge base retained for $to: $dest ($(human_bytes "$(file_size "$dest")"))"
  else
    rm -f "$dest.tmp-$$" "$dest.sha256.tmp-$$"
    warn "merge base: could not retain the full archive for $to"
  fi
  return 0
}

# Warn (never fail) when an update left the newly installed version without a
# retained base: the next update degrades to keep-local + sidecar for
# both-changed files.
delta_base_retained_check() { # version
  local to="$1"
  if [ -s "$PREFIX/harness/.bases/$to.tar" ] || [ -s "$PREFIX/harness/.bases/$to.tar.gz" ]; then return 0; fi
  warn "merge base: no pristine archive retained for $to; a future update will keep both-changed files local until a full update refreshes the base"
  return 1
}

delta_discard_staging() {
  # The v2 journal is split (head + plan + progress), so the glob covers all
  # three documents alongside the staging directory and its owner marker.
  rm -rf "$DELTA_STAGING_DIR" "$DELTA_STAGING_DIR".journal.json* "$DELTA_STAGING_DIR.owner"
}

delta_cleanup_scratch() {
  local path=""
  # DSH_KEEP_SCRATCH=1 preserves the run directory for post-mortems.
  [ "${DSH_KEEP_SCRATCH:-0}" = 1 ] && return 0
  for path in "$DELTA_RUN_DIR" "$DELTA_RELEASE_DIR"; do
    [ -n "$path" ] && rm -rf "$path"
  done
  # The keyed work directory is reused across runs; its lifecycle is version
  # retention (prune_version_bases). Only a transient empty-base scratch dir
  # is removed here.
  case "$DELTA_BASE_DIR" in
    "$PREFIX/harness/.bases/work/"*) : ;;
    *) [ -n "$DELTA_BASE_DIR" ] && rm -rf "$DELTA_BASE_DIR";;
  esac
  DELTA_RUN_DIR=""; DELTA_RELEASE_DIR=""; DELTA_BASE_DIR=""
}

# Move a verified staging directory into place and write its build marker.
delta_finalize_tree() { # staging to
  local staging="$1" to="$2" displaced=""
  local target="$PREFIX/harness/$to"
  if [ -e "$target" ]; then
    local target_identity=""
    if [ -f "$target/.dsh-install-complete" ]; then
      target_identity="$(json_field "$target/.dsh-install-complete" version 2>/dev/null || true)"
    fi
    if [ -n "$target_identity" ] && [ "${FORCE:-0}" != 1 ]; then
      if [ "$target_identity" = "$to" ]; then
        # A complete tree whose identity is exactly this version is a leftover
        # from an aborted (never-switched) run or an earlier finalize; reusing
        # it is coherent and keeps the verified staging result.
        log "delta: version $to is already installed at $target (reusing)"
        rm -rf "$staging" "$staging".journal.json* "$staging.owner"
        TREE_DIR_NAME="$to"
        HARNESS="$target"
        return 0
      fi
      warn "delta: pruning stale unswitched tree $target (identity '${target_identity:-none}' != '$to')"
      displaced="$target.stale-$$"
    else
      displaced="$target.replaced-$$"
    fi
    rm -rf "$displaced"
    if ! mv "$target" "$displaced" 2>/dev/null; then
      warn "delta: could not move the existing $target aside"
      return 1
    fi
  fi
  if ! mv "$staging" "$target"; then
    [ -n "$displaced" ] && mv "$displaced" "$target" 2>/dev/null
    return 1
  fi
  [ -n "$displaced" ] && rm -rf "$displaced"
  rm -f "$staging.journal.json" "$staging.owner"
  TREE_DIR_NAME="$to"
  HARNESS="$target"
  # A delta/applied tree also carries its own client build environment; prefer
  # it over the tag/channel-head fallback for the same reason as stage_prebuilt.
  BUILD_COMMIT="$(tree_env_commit "$HARNESS")"
  [ -n "$BUILD_COMMIT" ] || BUILD_COMMIT="${RELEASE_COMMIT:-${TARGET_COMMIT:-}}"
  [ -n "$BUILD_COMMIT" ] || resolve_build_commit
  stamp_install_complete "$HARNESS" "$to" "$BUILD_COMMIT" || return 1
  return 0
}

# Compact transport/preservation summary for the update UX and --json output.
delta_report() { # result_json to from base_mode
  local result="$1" to="$2" from="$3" base_mode="$4"
  local replaced added merged keptlocal untracked pinned deleted restored conflicts preserved bytes full transport_mode report_json report_txt
  replaced="$(json_pick "$result" plan counts replace 2>/dev/null || printf '0')"
  added="$(json_pick "$result" plan counts add 2>/dev/null || printf '0')"
  merged="$(json_pick "$result" plan counts merge 2>/dev/null || printf '0')"
  keptlocal="$(json_pick "$result" plan counts keep-local 2>/dev/null || printf '0')"
  untracked="$(json_pick "$result" plan counts keep-untracked 2>/dev/null || printf '0')"
  pinned="$(json_pick "$result" plan counts pin-skip 2>/dev/null || printf '0')"
  deleted="$(json_pick "$result" plan counts delete 2>/dev/null || printf '0')"
  restored="$(json_pick "$result" plan counts restore 2>/dev/null || printf '0')"
  conflicts="$(json_pick "$result" plan conflicts 2>/dev/null || printf '0')"
  preserved="$(json_pick "$result" report preserved 2>/dev/null | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).length)}catch{console.log(0)}})' 2>/dev/null || printf '0')"
  local retained_base="" retained_bytes=""
  if [ -s "$PREFIX/harness/.bases/$to.tar" ]; then retained_base="$PREFIX/harness/.bases/$to.tar"
  elif [ -s "$PREFIX/harness/.bases/$to.tar.gz" ]; then retained_base="$PREFIX/harness/.bases/$to.tar.gz"; fi
  [ -n "$retained_base" ] && retained_bytes="$(file_size "$retained_base")"
  bytes="${DELTA_DOWNLOAD_BYTES:-0}"
  full="${DELTA_FULL_BYTES:-}"
  [ -n "$full" ] || full="$(json_pick "$result" report bytes replaced 2>/dev/null || true)"
  transport_mode="$(json_pick "$result" transport mode 2>/dev/null || printf 'delta')"
  # Preserve the report beyond the scratch cleanup: one JSON + one human file
  # per installed version under $PREFIX/harness (newest 3 kept).
  report_json="$PREFIX/harness/.last-update-$to.json"
  report_txt="$PREFIX/harness/.last-update-$to.txt"
  [ -f "$result" ] && cp -f "$result" "$report_json" 2>/dev/null || true
  [ -f "$DELTA_RUN_DIR/human.txt" ] && cp -f "$DELTA_RUN_DIR/human.txt" "$report_txt" 2>/dev/null || true
  say ""
  if [ "$transport_mode" = "full" ]; then
    say "  transport:  full tarball${DELTA_FULL_NAME:+ $DELTA_FULL_NAME} ($(human_bytes "$full")) applied through the preservation engine"
  else
    say "  transport:  rung $DELTA_RUNG${DELTA_KIND:+ $DELTA_KIND} — $(human_bytes "$bytes") downloaded vs $(human_bytes "$full") full tarball"
  fi
  say "  update:     $from -> $to; $replaced replaced, $added added, $restored restored, $merged merged, $keptlocal kept local, $untracked untracked kept, $pinned pinned, $deleted deleted, $conflicts conflict(s)"
  if [ "$base_mode" = "empty" ]; then
    say "  merge base: unavailable for $from; both-changed files were kept local with sidecars"
  fi
  if [ -n "$retained_base" ]; then
    say "  merge base: retained for $to — $(human_bytes "$retained_bytes") ($retained_base)"
  fi
  say "  report:     $report_json"
  if [ -n "${LOG_FILE:-}" ] && [ "$LOG_FILE" != "/dev/null" ]; then
    {
      printf 'dsh-install: delta apply report (%s -> %s):\n' "$from" "$to"
      [ -f "$report_txt" ] && cat "$report_txt" 2>/dev/null || true
    } >> "$LOG_FILE" 2>/dev/null || true
  fi
  if [ -n "$NODE" ] && [ -x "$NODE" ]; then
    UPDATE_DETAIL_JSON="$("$NODE" -e '
const fs = require("fs")
const result = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
const counts = result.plan?.counts ?? {}
process.stdout.write(JSON.stringify({
  rung: Number(process.argv[2]),
  kind: process.argv[3] || result.transport?.mode || null,
  status: result.status,
  mode: result.transport?.mode ?? "full",
  downloadedBytes: Number(process.argv[4] || 0),
  fullTarballBytes: process.argv[5] === "" ? null : Number(process.argv[5]),
  base: result.transport?.base ?? null,
  scanHashed: result.stats?.localScan?.hashed ?? null,
  scanTrusted: result.stats?.localScan?.trusted ?? null,
  scanIndex: result.stats?.localScan?.index ?? null,
  phases: result.stats?.phases ?? null,
  baseCandidates: result.stats?.base?.candidates ?? null,
  baseExtracted: result.stats?.base?.extracted ?? null,
  baseReused: result.stats?.base?.reused ?? null,
  baseMissing: Array.isArray(result.stats?.base?.missing) ? result.stats.base.missing.length : null,
  baseArchive: process.argv[6] === "" ? null : { path: process.argv[6], bytes: Number(process.argv[7] || 0) },
  counts: { replaced: counts.replace ?? 0, added: counts.add ?? 0, merged: counts.merge ?? 0, keptLocal: counts["keep-local"] ?? 0, untracked: counts["keep-untracked"] ?? 0, pinned: counts["pin-skip"] ?? 0, deleted: counts.delete ?? 0, restored: counts.restore ?? 0, conflicts: result.plan?.conflicts ?? 0 },
  preserved: Array.isArray(result.report?.preserved) ? result.report.preserved.length : 0,
  verificationOk: result.verification?.ok ?? null,
}))' "$result" "${DELTA_RUNG:-0}" "$DELTA_KIND" "${bytes:-0}" "${full:-}" "${retained_base:-}" "${retained_bytes:-0}" 2>/dev/null || true)"
  fi
  return 0
}

# Delta apply (rungs 1-2). Returns 0 applied, 2 fallback prepared, 3 aborted,
# 1 failure; the caller turns 1/2 into the full-tarball path.
delta_apply_delta() { # backup_dir [retry]
  local backup="$1" retry="${2:-0}"
  local to="$DELTA_TARGET_VERSION" from="$installed_version" platform="$OS-$ARCH"
  local cache="$PREFIX/harness/.cache" engine rc status prev_asset next_asset name tag base_mode="" chain_count=0 chain_total=0 persist_base=""
  local -a apply_args=()
  DELTA_DOWNLOAD_BYTES=0
  DELTA_STAGING_DIR="$PREFIX/harness/.staging-$to"
  DELTA_RUN_DIR="$PREFIX/harness/.update-$to-$$"
  DELTA_RELEASE_DIR="$PREFIX/harness/.release-$to-$$"
  engine="$(update_engine_bundle "$PREFIX/harness/$current" 2>/dev/null || true)"
  if [ -z "$engine" ]; then
    warn "delta: the active tree carries no update engine; using the full path"
    return 2
  fi
  mkdir -p "$cache" "$DELTA_RUN_DIR" "$DELTA_RELEASE_DIR" || { warn "delta: could not create scratch directories"; return 1; }
  # The pristine base is materialized selectively from the verified archive
  # into a per-version work directory (reused across runs); without an archive
  # the engine runs with an empty base and degrades per path.
  if delta_prepare_base "$from"; then
    base_mode="$DELTA_BASE_MODE"
    DELTA_BASE_DIR="$PREFIX/harness/.bases/work/$from"
    mkdir -p "$DELTA_BASE_DIR" || { warn "delta: could not create the merge base work directory"; return 1; }
  else
    base_mode="empty"
    DELTA_BASE_DIR="$PREFIX/harness/.base-$from-$$"
    mkdir -p "$DELTA_BASE_DIR" || { warn "delta: could not create scratch directories"; return 1; }
  fi
  printf '%s' "$$" > "$DELTA_STAGING_DIR.owner" 2>/dev/null || true
  chain_total="$(grep -c . "$DELTA_CHAIN_FILE" 2>/dev/null || printf '0')"
  prev_asset="manifest-$platform-$from.json.gz"
  next_asset="manifest-$platform-$to.json.gz"
  # Manifests are cached across runs (the FROM manifest recurs on every
  # update); only an actual download counts against the transport bytes.
  local manifest_before=0
  manifest_before="$(file_size "$cache/$prev_asset" 2>/dev/null || printf 0)"
  if ! delta_fetch_asset "$prev_asset" "$DSH_GITHUB_URL/releases/download/v$from/$prev_asset" "$cache" 0 "Fetching release manifest for $from"; then
    warn "delta: the installed version's release manifest is unavailable ($prev_asset); using the full path"
    delta_cleanup_scratch; return 2
  fi
  [ "$manifest_before" = 0 ] && DELTA_DOWNLOAD_BYTES=$((DELTA_DOWNLOAD_BYTES + $(file_size "$cache/$prev_asset")))
  manifest_before="$(file_size "$cache/$next_asset" 2>/dev/null || printf 0)"
  if ! delta_fetch_asset "$next_asset" "$DSH_GITHUB_URL/releases/download/v$to/$next_asset" "$cache" 0 "Fetching release manifest for $to"; then
    warn "delta: the target release manifest is unavailable ($next_asset); using the full path"
    delta_cleanup_scratch; return 2
  fi
  [ "$manifest_before" = 0 ] && DELTA_DOWNLOAD_BYTES=$((DELTA_DOWNLOAD_BYTES + $(file_size "$cache/$next_asset")))
  while IFS=$'\t' read -r name tag; do
    [ -n "$name" ] || continue
    chain_count=$((chain_count + 1))
    if ! delta_fetch_asset "$name" "$DSH_GITHUB_URL/releases/download/v$tag/$name" "$cache" 1 "Fetching diff $chain_count/$chain_total ($name)"; then
      warn "delta: could not fetch a verified $name from release v$tag; using the full path"
      delta_cleanup_scratch; return 2
    fi
    DELTA_DOWNLOAD_BYTES=$((DELTA_DOWNLOAD_BYTES + $(file_size "$cache/$name")))
    apply_args+=(--diff "$cache/$name")
  done < "$DELTA_CHAIN_FILE"
  if [ "$chain_count" = 0 ]; then
    warn "delta: the planner returned no diff chain; using the full path"
    delta_cleanup_scratch; return 2
  fi
  apply_args=(
    apply
    --engine "$engine"
    --local "$PREFIX/harness/$current"
    --base "$DELTA_BASE_DIR"
    --release "$DELTA_RELEASE_DIR"
    --previous "$cache/$prev_asset"
    --next "$cache/$next_asset"
    --staging "$DELTA_STAGING_DIR"
    --journal "$DELTA_STAGING_DIR.journal.json"
    --to-version "$to"
    --from-version "$from"
    --platform "$platform"
    --base-mode "$base_mode"
    --out "$DELTA_RUN_DIR/result.json"
    "${apply_args[@]}"
  )
  if [ -n "$DELTA_BASE_ARCHIVE" ]; then
    apply_args+=(--base-archive "$DELTA_BASE_ARCHIVE" --base-archive-sha "$DELTA_BASE_ARCHIVE_SHA")
    [ -n "${DSH_BASE_CANDIDATE_CAP:-}" ] && apply_args+=(--base-candidate-cap "$DSH_BASE_CANDIDATE_CAP")
    [ -n "${DSH_BASE_TICK_MS:-}" ] && apply_args+=(--base-tick-ms "$DSH_BASE_TICK_MS")
  fi
  if [ -f "$DSH_HOME/update/pins.yaml" ]; then apply_args+=(--pins "$DSH_HOME/update/pins.yaml"); fi
  local tombstone_file=""
  for tombstone_file in "$DSH_HOME/update/tombstones.txt" "$DSH_HOME/update/tombstones.yaml"; do
    if [ -f "$tombstone_file" ]; then apply_args+=(--tombstones "$tombstone_file"); break; fi
  done
  if [ -n "${DSH_UPDATE_STOP_AFTER_ACTIONS:-}" ]; then apply_args+=(--stop-after-actions "$DSH_UPDATE_STOP_AFTER_ACTIONS"); fi
  if [ -n "${backup:-}" ] && [ -d "$backup" ]; then apply_args+=(--backup "$PREFIX/harness/.backup-$(date +%Y%m%d-%H%M%S)-tree"); fi
  if [ "$QUIET" != 1 ] && [ "$JSON_OUT" != 1 ]; then
    apply_args+=(--progress-fd 3)
    [ -t 2 ] && apply_args+=(--progress-tty 1)
    if [ -n "${DSH_UPDATE_PROGRESS_EVERY_ACTIONS:-}" ]; then apply_args+=(--progress-every-actions "$DSH_UPDATE_PROGRESS_EVERY_ACTIONS"); fi
  fi
  # Retain this version's pristine merge base for the next update. A cached
  # full release is copied afterwards; otherwise the module synthesizes one
  # from the verified staging tree as an uncompressed tar (no compression cost).
  if [ ! -e "$PREFIX/harness/.bases/$to.tar" ] && [ ! -e "$PREFIX/harness/.bases/$to.tar.gz" ] \
    && [ ! -s "$PREFIX/harness/.cache/dsh-harness-$to-$platform.tar.gz" ]; then
    persist_base="$PREFIX/harness/.bases/$to.tar"
  fi
  if [ -n "$persist_base" ]; then apply_args+=(--persist-base "$persist_base"); fi
  # fd 3 carries live progress straight to the terminal/caller while stdout and
  # stderr stay reserved for the report and captured diagnostics.
  update_delta_run "${apply_args[@]}" 3>&2 > "$DELTA_RUN_DIR/human.txt" 2> "$DELTA_RUN_DIR/stderr.txt"
  rc=$?
  status="$(json_pick "$DELTA_RUN_DIR/result.json" status 2>/dev/null || true)"
  case "$rc" in
    0)
      if [ "$status" = "interrupted" ]; then
        say ""
        say "dsh update: apply interrupted; the staged tree and its journal were kept."
        say "  resume:  re-run 'dsh update' to continue from the journal"
        write_diagnostics delta-interrupted
        emit_json update 0
        exit 1
      fi
      if ! delta_finalize_tree "$DELTA_STAGING_DIR" "$to"; then
        warn "delta: could not move the verified tree into place"
        delta_discard_staging
        delta_cleanup_scratch
        return 1
      fi
      if [ ! -e "$PREFIX/harness/.bases/$to.tar" ] && [ ! -e "$PREFIX/harness/.bases/$to.tar.gz" ]; then
        delta_retain_full_base "$to" "$platform"
      fi
      delta_base_retained_check "$to" || true
      delta_report "$DELTA_RUN_DIR/result.json" "$to" "$from" "$base_mode"
      delta_cleanup_scratch
      return 0
      ;;
    3)
      say ""
      say "dsh update ABORTED: the plan carries runtime-code merge conflicts; $current stays active."
      sed -n '1,60p' "$DELTA_RUN_DIR/human.txt" 2>/dev/null >&2 || true
      say "  sidecars: shipped bytes for every conflicted path sit next to the live file (suffix .new-$to)"
      [ -f "$DELTA_RUN_DIR/result.json" ] && cp -f "$DELTA_RUN_DIR/result.json" "$PREFIX/harness/.last-update-$to.json" 2>/dev/null || true
      [ -f "$DELTA_RUN_DIR/human.txt" ] && cp -f "$DELTA_RUN_DIR/human.txt" "$PREFIX/harness/.last-update-$to.txt" 2>/dev/null || true
      say "  report:   $PREFIX/harness/.last-update-$to.json"
      delta_discard_staging
      delta_cleanup_scratch
      write_diagnostics delta-aborted
      emit_json update 0
      return 3
      ;;
    4)
      if [ "$retry" = 1 ]; then
        warn "delta: the staging journal still belongs to a different plan; using the full path"
        delta_discard_staging
        delta_cleanup_scratch
        return 1
      fi
      warn "delta: staging belongs to a different plan; discarding it and retrying once"
      delta_discard_staging
      rm -rf "$DELTA_RELEASE_DIR"
      delta_apply_delta "$backup" 1
      return $?
      ;;
    2)
      warn "delta: input rejected during extraction or validation; using the full path"
      delta_cleanup_scratch
      return 2
      ;;
    *)
      local delta_err=""
      if [ -s "$DELTA_RUN_DIR/stderr.txt" ]; then
        delta_err="$(grep -v '^[[:space:]]*$' "$DELTA_RUN_DIR/stderr.txt" 2>/dev/null | tail -n 2 | tr '\n' '; ')"
      fi
      if [ -z "$delta_err" ] && [ "$rc" = 124 ]; then
        delta_err="killed by the ${DSH_DELTA_TIMEOUT:-1800}s delta timeout"
      fi
      warn "delta apply failed (exit $rc)${delta_err:+: $delta_err}"
      [ -s "$DELTA_RUN_DIR/stderr.txt" ] && cp -f "$DELTA_RUN_DIR/stderr.txt" "$PREFIX/harness/.last-apply-error.txt" 2>/dev/null || true
      delta_discard_staging
      delta_cleanup_scratch
      return 1
      ;;
  esac
}

# Stage the full release for a fallback (pinned to the planned tag), keeping
# VERSION/TREE_DIR_NAME/HARNESS aligned with the delta plan.
delta_prepare_full_fallback() {
  export DSH_RELEASE_TAG="$UPDATE_TAG"
  prepare_source || return 1
  resolve_target_for_source
  if [ "$VERSION" != "$DELTA_TARGET_VERSION" ]; then
    warn "delta: the full fallback resolved $VERSION instead of the planned $DELTA_TARGET_VERSION"
    return 1
  fi
  if [ -n "${REUSED_TREE_DIR:-}" ]; then TREE_DIR_NAME="$REUSED_TREE_DIR"; else TREE_DIR_NAME="$VERSION"; fi
  HARNESS="$PREFIX/harness/$TREE_DIR_NAME"
  log "delta fallback: full release $VERSION staged (${STAGED:-reused tree})"
  return 0
}

# Full-tarball apply through the preservation engine (rung 3 and delta
# fallback). Returns 0 applied, 3 aborted, 1 failure (the caller then uses the
# legacy install path).
delta_apply_full() { # release_tree [retry]
  local release="$1" retry="${2:-0}"
  local to="$VERSION" from="$installed_version" platform="$OS-$ARCH" engine rc status prev_asset next_asset base_mode=""
  local cache="$PREFIX/harness/.cache"
  local -a apply_args=()
  DELTA_DOWNLOAD_BYTES="${DELTA_DOWNLOAD_BYTES:-0}"
  [ -n "$DELTA_RUNG" ] || DELTA_RUNG=3
  DELTA_STAGING_DIR="$PREFIX/harness/.staging-$to"
  DELTA_RUN_DIR="$PREFIX/harness/.update-$to-$$"
  DELTA_RELEASE_DIR=""
  engine="$(update_engine_bundle "$PREFIX/harness/$current" "$release" 2>/dev/null || true)"
  if [ -z "$engine" ]; then
    log "full update: no preservation engine available in either tree; using the legacy install path"
    return 1
  fi
  if delta_prepare_base "$from"; then
    base_mode="$DELTA_BASE_MODE"
    DELTA_BASE_DIR="$PREFIX/harness/.bases/work/$from"
    mkdir -p "$DELTA_BASE_DIR" || return 1
  else
    base_mode="empty"
    DELTA_BASE_DIR="$PREFIX/harness/.base-$from-$$"
    mkdir -p "$DELTA_BASE_DIR" || return 1
  fi
  mkdir -p "$DELTA_RUN_DIR" || return 1
  printf '%s' "$$" > "$DELTA_STAGING_DIR.owner" 2>/dev/null || true
  # The numbered transport step was printed once by the caller; a delta
  # fallback adds an un-numbered banner so the count stays 1..N.
  if [ "$DELTA_MODE" = "delta" ]; then
    banner "delta fallback: applying the full release (preservation engine)"
  fi
  prev_asset="manifest-$platform-$from.json.gz"
  next_asset="manifest-$platform-$to.json.gz"
  if ! delta_fetch_asset "$prev_asset" "$DSH_GITHUB_URL/releases/download/v$from/$prev_asset" "$cache" 0 "Fetching release manifest for $from" \
    || ! delta_fetch_asset "$next_asset" "$DSH_GITHUB_URL/releases/download/v$to/$next_asset" "$cache" 0 "Fetching release manifest for $to"; then
    warn "full update: release manifests unavailable; using the legacy install path"
    delta_cleanup_scratch
    return 1
  fi
  apply_args=(
    apply
    --engine "$engine"
    --local "$PREFIX/harness/$current"
    --base "$DELTA_BASE_DIR"
    --release "$release"
    --previous "$cache/$prev_asset"
    --next "$cache/$next_asset"
    --staging "$DELTA_STAGING_DIR"
    --journal "$DELTA_STAGING_DIR.journal.json"
    --to-version "$to"
    --from-version "$from"
    --platform "$platform"
    --base-mode "$base_mode"
    --out "$DELTA_RUN_DIR/result.json"
  )
  if [ -f "$DSH_HOME/update/pins.yaml" ]; then apply_args+=(--pins "$DSH_HOME/update/pins.yaml"); fi
  local tombstone_file=""
  for tombstone_file in "$DSH_HOME/update/tombstones.txt" "$DSH_HOME/update/tombstones.yaml"; do
    if [ -f "$tombstone_file" ]; then apply_args+=(--tombstones "$tombstone_file"); break; fi
  done
  if [ -n "${DSH_UPDATE_STOP_AFTER_ACTIONS:-}" ]; then apply_args+=(--stop-after-actions "$DSH_UPDATE_STOP_AFTER_ACTIONS"); fi
  if [ -n "$backup" ] && [ -d "$backup" ]; then apply_args+=(--backup "$PREFIX/harness/.backup-$(date +%Y%m%d-%H%M%S)-tree"); fi
  if [ -n "$DELTA_BASE_ARCHIVE" ]; then
    apply_args+=(--base-archive "$DELTA_BASE_ARCHIVE" --base-archive-sha "$DELTA_BASE_ARCHIVE_SHA")
    [ -n "${DSH_BASE_CANDIDATE_CAP:-}" ] && apply_args+=(--base-candidate-cap "$DSH_BASE_CANDIDATE_CAP")
    [ -n "${DSH_BASE_TICK_MS:-}" ] && apply_args+=(--base-tick-ms "$DSH_BASE_TICK_MS")
  fi
  if [ "$QUIET" != 1 ] && [ "$JSON_OUT" != 1 ]; then
    apply_args+=(--progress-fd 3)
    [ -t 2 ] && apply_args+=(--progress-tty 1)
    if [ -n "${DSH_UPDATE_PROGRESS_EVERY_ACTIONS:-}" ]; then apply_args+=(--progress-every-actions "$DSH_UPDATE_PROGRESS_EVERY_ACTIONS"); fi
  fi
  update_delta_run "${apply_args[@]}" 3>&2 > "$DELTA_RUN_DIR/human.txt" 2> "$DELTA_RUN_DIR/stderr.txt"
  rc=$?
  status="$(json_pick "$DELTA_RUN_DIR/result.json" status 2>/dev/null || true)"
  case "$rc" in
    0)
      if [ "$status" = "interrupted" ]; then
        warn "full update interrupted mid-apply; staging discarded — re-run 'dsh update'"
        delta_discard_staging
        delta_cleanup_scratch
        return 1
      fi
      if ! delta_finalize_tree "$DELTA_STAGING_DIR" "$to"; then
        delta_discard_staging
        delta_cleanup_scratch
        return 1
      fi
      # A full release was downloaded (or reused from the cache): retain it
      # verbatim as the pristine base for the next update at zero extra cost.
      delta_retain_full_base "$to" "$platform"
      delta_base_retained_check "$to" || true
      if [ "$release" = "${STAGED:-}" ]; then rm -rf "$STAGED"; STAGED=""; fi
      delta_report "$DELTA_RUN_DIR/result.json" "$to" "$from" "$base_mode"
      delta_cleanup_scratch
      return 0
      ;;
    3)
      say ""
      say "dsh update ABORTED: the plan carries runtime-code merge conflicts; $current stays active."
      sed -n '1,60p' "$DELTA_RUN_DIR/human.txt" 2>/dev/null >&2 || true
      say "  sidecars: shipped bytes for every conflicted path sit next to the live file (suffix .new-$to)"
      [ -f "$DELTA_RUN_DIR/result.json" ] && cp -f "$DELTA_RUN_DIR/result.json" "$PREFIX/harness/.last-update-$to.json" 2>/dev/null || true
      [ -f "$DELTA_RUN_DIR/human.txt" ] && cp -f "$DELTA_RUN_DIR/human.txt" "$PREFIX/harness/.last-update-$to.txt" 2>/dev/null || true
      say "  report:   $PREFIX/harness/.last-update-$to.json"
      delta_discard_staging
      delta_cleanup_scratch
      write_diagnostics delta-aborted
      emit_json update 0
      return 3
      ;;
    4)
      if [ "$retry" = 0 ]; then
        warn "full update: staging belongs to a different plan; discarding it and retrying once"
        delta_discard_staging
        delta_apply_full "$release" 1
        return $?
      fi
      delta_discard_staging
      delta_cleanup_scratch
      return 1
      ;;
    *)
      local full_err=""
      if [ -s "$DELTA_RUN_DIR/stderr.txt" ]; then
        full_err="$(grep -v '^[[:space:]]*$' "$DELTA_RUN_DIR/stderr.txt" 2>/dev/null | tail -n 2 | tr '\n' '; ')"
      fi
      warn "full update apply failed (exit $rc)${full_err:+: $full_err}"
      # Keep the engine's own error output for diagnosis (scratch is cleaned).
      [ -s "$DELTA_RUN_DIR/stderr.txt" ] && cp -f "$DELTA_RUN_DIR/stderr.txt" "$PREFIX/harness/.last-apply-error.txt" 2>/dev/null || true
      delta_discard_staging
      delta_cleanup_scratch
      return 1
      ;;
  esac
}

# Refresh a tree's scan index after the update's hardlink churn (staging
# discard, prune) so the tree that will be scanned next stays stat-bound.
# Best-effort: an absent engine/index is a no-op, never an update failure.
update_delta_refresh_index() { # tree engine label
  local tree="$1" engine="$2" label="$3" out=""
  [ -d "$tree" ] || return 0
  [ -n "$engine" ] && [ -f "$engine" ] || return 0
  out="$(update_delta_run refresh-index --engine "$engine" --tree "$tree" 2>/dev/null || true)"
  case "$out" in
    *refreshed*) log "scan index: $label — $out";;
  esac
  return 0
}

# ── Experimental-updater residue sweep (one-time, idempotent) ──────────────
# The delta/preservation updater is retired as the default. Its on-disk
# residue is dead weight on every device that ever ran it: retained merge
# bases, scan indexes, orphaned staging/journal scratch, cached manifests and
# diff archives. The update lock is held here, so no live consumer exists; the
# incoming staging ($STAGED) is never touched. DSH_DELTA=1 keeps the features
# live and skips the sweep entirely.
RESIDUE_BYTES=0
RESIDUE_ITEMS=0
RESIDUE_JSON=""

residue_bytes_of() { # path -> bytes (du -sk is the portable form)
  du -sk "$1" 2>/dev/null | awk 'NR==1 {printf "%d", $1 * 1024}' || printf 0
}

residue_remove() { # path label
  local path="$1" label="$2" bytes
  [ -e "$path" ] || return 0
  bytes="$(residue_bytes_of "$path")"
  case "$bytes" in ''|*[!0-9]*) bytes=0;; esac
  if rm -rf -- "$path" 2>/dev/null; then
    RESIDUE_BYTES=$((RESIDUE_BYTES + bytes))
    RESIDUE_ITEMS=$((RESIDUE_ITEMS + 1))
    log "cleanup: removed $label (${bytes} B)"
  else
    warn "cleanup: could not remove $label"
  fi
}

sweep_old_tree_backups() { # keep the newest two .backup-* generations
  local h="$PREFIX/harness" b idx=0
  local -a backups=()
  while IFS= read -r b; do
    [ -n "$b" ] && backups+=("$b")
  done <<EOF
$(ls -1dt "$h"/.backup-* 2>/dev/null)
EOF
  for b in ${backups[@]+"${backups[@]}"}; do
    idx=$((idx + 1))
    [ "$idx" -le 2 ] && continue
    case "$(basename "$b")" in
      .backup-*-tree) residue_remove "$b" "$(basename "$b") (delta-era tree backup)";;
    esac
  done
  return 0
}

sweep_experimental_residue() {
  if [ "${DSH_DELTA:-0}" = 1 ]; then
    log "cleanup: residue sweep skipped (DSH_DELTA=1; delta features stay live)"
    return 0
  fi
  RESIDUE_BYTES=0
  RESIDUE_ITEMS=0
  local h="$PREFIX/harness" d name p f b sweep_started sweep_seconds
  sweep_started="$(date +%s)"
  substep_info "cleanup: sweeping experimental updater residue…"
  # 1. Retained merge bases (tar/tar.gz/sha sidecars and work dirs).
  residue_remove "$h/.bases" ".bases (retained merge bases + work dirs)"
  # 2. Scan indexes inside every retained version tree.
  for d in "$h"/*/; do
    [ -d "$d" ] || continue
    name="$(basename "$d")"
    case "$name" in .*|current) continue;; esac
    [ -e "$d/.dsh-scan-index" ] && residue_remove "$d/.dsh-scan-index" "$name/.dsh-scan-index"
    for f in "$d"/.dsh-scan-index.tmp-*; do
      [ -e "$f" ] && residue_remove "$f" "$name/$(basename "$f")"
    done
  done
  # 3. Orphaned delta scratch: staging (dead owner), journals, update/base
  #    scratch, planner files. Live owners and the incoming staging are kept.
  for p in "$h"/.staging-* "$h"/.update-* "$h"/.base-*; do
    [ -e "$p" ] || continue
    is_run_marker_path "$p" && continue
    case "${STAGED:-}" in "$p") continue;; esac
    scratch_owner_alive "$p" && continue
    residue_remove "$p" "$(basename "$p")"
  done
  residue_remove "$h/.last-apply-error.txt" ".last-apply-error.txt"
  # 4. Delta-era cached metadata (release manifests and diff archives).
  for f in "$h/.cache"/manifest-*.json.gz "$h/.cache"/manifest-*.json.gz.sha256 \
    "$h/.cache"/diff-*.tar.gz "$h/.cache"/diff-*.tar.gz.sha256; do
    [ -e "$f" ] || continue
    residue_remove "$f" ".cache/$(basename "$f")"
  done
  # 5. Backups: keep the newest two generations (forensic, tiny). Beyond that
  #    only the delta-era engine tree-backup latch (*.backup-*-tree) is
  #    unambiguously experimental and swept; everything else is kept. Run once
  #    here and once at the end of the update (the run's own backups only
  #    exist then, which is what makes an old tree-backup unambiguously old).
  sweep_old_tree_backups
  sweep_seconds=$(( $(date +%s) - sweep_started ))
  if [ "$RESIDUE_ITEMS" -gt 0 ]; then
    say "  cleanup: removed experimental updater residue — $(human_bytes "$RESIDUE_BYTES") ($RESIDUE_ITEMS item(s): merge bases, scan indexes, scratch) (${sweep_seconds}s)"
    log "cleanup: residue sweep freed $RESIDUE_BYTES bytes across $RESIDUE_ITEMS item(s)"
  else
    say "  cleanup: no experimental updater residue (${sweep_seconds}s)"
    log "cleanup: no experimental updater residue found"
  fi
  RESIDUE_JSON="{\"bytes\": $RESIDUE_BYTES, \"items\": $RESIDUE_ITEMS}"
  return 0
}

# ── Post-update health proof (default path) ─────────────────────────────────
# Explicit final block: identity trio + CLI, service, profile, shim. FAIL
# keeps the existing post-switch semantics (rollback + restore). The test hook
# DSH_HEALTH_FORCE_FAIL=1 injects a failing check.
HEALTH_JSON=""

health_proof() { # [defer_service] -> 0 pass, 1 fail (sets HEALTH_JSON)
  local failures="" identity=PASS service_state="skipped" service_ok=1 profile_state="skipped" profile_ok=1 shim_ok=1
  local marker_version="" state_version="" state_dir="" cli_version="" cli_version_raw="" cli_rc=1 link_dir=""
  installed_identity_resolve || true
  link_dir="$INSTALLED_LINK_DIR"
  [ -n "$link_dir" ] && [ -f "$PREFIX/harness/$link_dir/.dsh-install-complete" ] \
    && marker_version="$(json_field "$PREFIX/harness/$link_dir/.dsh-install-complete" version 2>/dev/null || true)"
  state_version="$(json_field "$PREFIX/harness/install-state.json" version 2>/dev/null || true)"
  state_dir="$(json_field "$PREFIX/harness/install-state.json" harnessDir 2>/dev/null || true)"
  if [ -x "$BIN_DIR/dsh" ]; then
    # The CLI resolves its identity from $DSH_HOME (install-state.json), so the
    # check must pass the install's home explicitly; the printed line may carry
    # an origin/qualifier suffix ("(installed)", "(source checkout)").
    cli_version_raw="$(DSH_HOME="$DSH_HOME" "$BIN_DIR/dsh" --version 2>/dev/null)"
    cli_rc=$?
    cli_version="${cli_version_raw%% (*}"
    cli_version="${cli_version#dsh }"
  fi
  [ "$cli_rc" = 0 ] && [ -n "$cli_version" ] || shim_ok=0
  # Strict comparison: a CLI built with managed-layout detection resolves its
  # identity from the installer's record and must name the active tree
  # exactly. A tree whose CLI predates that fix (releases before it shipped)
  # still self-reports "source checkout" with its base version; that legacy
  # shape is tolerated with a note until the tree carrying the fix lands.
  local base_version="" cli_identity_ok=0 cli_supports_managed=0
  [ -n "$link_dir" ] && base_version="$(read_version "$PREFIX/harness/$link_dir/package.json" 2>/dev/null || true)"
  if [ -n "$link_dir" ] && [ -f "$PREFIX/harness/$link_dir/apps/cli/lib/bin.js" ] \
    && grep -q "resolveManagedInstall" "$PREFIX/harness/$link_dir/apps/cli/lib/bin.js" 2>/dev/null; then
    cli_supports_managed=1
  fi
  if [ "$cli_rc" = 0 ] && [ -n "$cli_version" ]; then
    if [ "$cli_version" = "$link_dir" ]; then
      cli_identity_ok=1
    elif [ "$cli_supports_managed" != 1 ] && [ "$cli_version" = "$base_version" ]; then
      case "$cli_version_raw" in
        *"(source checkout"*) cli_identity_ok=1; say "  health: identity note — the installed CLI predates managed-layout detection; base version accepted";;
      esac
    fi
  fi
  if [ -z "$link_dir" ] || [ "$marker_version" != "$link_dir" ] || [ "$state_version" != "$link_dir" ] \
    || [ "$state_dir" != "$link_dir" ] || [ "$cli_identity_ok" != 1 ]; then
    identity=FAIL
    failures="$failures identity(current='$link_dir' marker='$marker_version' state='$state_version' stateDir='$state_dir' cli='$cli_version_raw')"
  fi
  say "  health: identity $identity — current=$link_dir marker=$marker_version state=$state_version cli=$cli_version_raw"
  # Service: only when this install records one. "Loaded"/"active" is not
  # health: 1.137 reported `service PASS` while the Host crash-looped and never
  # answered. Confirm the unit is known AND that the Host answers HTTP on
  # loopback (401 allowed) within a bounded wait, and fail early on a restart
  # loop. On failure print the Web log tail so the crash is named.
  if [ "${1:-0}" != 1 ] && [ "${SERVICE_INSTALL:-0}" = 1 ] && [ -n "$SERVICE_UNIT" ]; then
    local service_loaded=0
    if command -v systemctl >/dev/null 2>&1; then
      if systemctl is-active --quiet "$SERVICE_UNIT" 2>/dev/null \
        || systemctl --user is-active --quiet "$SERVICE_UNIT" 2>/dev/null; then
        service_loaded=1
      fi
    elif command -v launchctl >/dev/null 2>&1; then
      # launchd is context-sensitive: `launchctl list <label>` fails from
      # service-spawned sessions even while the agent runs (observed on the
      # operator's Mac). The GUI-domain print works in both contexts.
      if launchctl print "gui/$(id -u)/$SERVICE_UNIT" >/dev/null 2>&1 \
        || launchctl list "$SERVICE_UNIT" >/dev/null 2>&1; then
        service_loaded=1
      fi
    fi
    if [ "$service_loaded" != 1 ]; then
      service_state=FAIL; service_ok=0
    elif [ "${DSH_HEALTH_SKIP_HTTP:-0}" = 1 ] || [ "${DSH_INSTALL_LIB_ONLY:-0}" = 1 ]; then
      # Library/test harnesses source this file without a real Host; keep the
      # historical loaded-only signal there (never on a real install).
      service_state=PASS
    else
      web_health_probe
      case $? in
        0)
          service_state=PASS
          say "  health: web      PASS (HTTP ${WEB_HEALTH_CODE:-?} on 127.0.0.1:${WEB_HEALTH_PORT:-?})"
          ;;
        2)
          # No curl: we cannot prove liveness, so do not claim PASS on a
          # loaded-only signal. Keep the old loaded check but say so.
          service_state="PASS (unverified: no curl)"
          log "health: curl is unavailable; service liveness could not be probed"
          ;;
        *)
          service_state=FAIL; service_ok=0
          say "  health: web      FAIL (no HTTP answer on 127.0.0.1:${WEB_HEALTH_PORT:-?} after ${DSH_HEALTH_TIMEOUT:-90}s)"
          web_log_tail 20
          ;;
      esac
    fi
    [ "$service_ok" = 1 ] || failures="$failures service('$SERVICE_UNIT' HTTP ${WEB_HEALTH_CODE:-none} on port ${WEB_HEALTH_PORT:-?})"
  fi
  say "  health: service  $service_state${SERVICE_UNIT:+ ($SERVICE_UNIT)}"
  # Profile: present with installed dependencies (the plugin smoke ran in the self-check).
  if [ -n "$PROFILE_DIR" ] && [ -d "$PROFILE_DIR" ]; then
    if [ -d "$PROFILE_DIR/node_modules" ]; then profile_state=PASS; else profile_state=FAIL; profile_ok=0; fi
    [ "$profile_ok" = 1 ] || failures="$failures profile('$PROFILE_DIR')"
  fi
  say "  health: profile  $profile_state${PROFILE_DIR:+ ($PROFILE_DIR)}"
  say "  health: shim     $( [ "$shim_ok" = 1 ] && printf 'PASS' || printf 'FAIL' ) ($BIN_DIR/dsh --version)"
  [ "$shim_ok" = 1 ] || failures="$failures shim('$BIN_DIR/dsh')"
  if [ "${DSH_HEALTH_FORCE_FAIL:-0}" = 1 ]; then
    failures="$failures forced(test hook)"
  fi
  if [ -n "$failures" ]; then
    say "  health: FAIL —$failures"
    log "health: FAIL —$failures"
    HEALTH_JSON="{\"status\": \"FAIL\", \"identity\": \"$identity\", \"service\": \"$service_state\", \"profile\": \"$profile_state\", \"shim\": $( [ "$shim_ok" = 1 ] && printf 'true' || printf 'false' )}"
    return 1
  fi
  say "  health: PASS"
  log "health: PASS (identity=$link_dir service=$service_state profile=$profile_state)"
  HEALTH_JSON="{\"status\": \"PASS\", \"identity\": \"PASS\", \"service\": \"$service_state\", \"profile\": \"$profile_state\", \"shim\": true}"
  return 0
}

# Run the health proof; when ONLY the service fails, try once to bring it up
# (kickstart/restart) and re-probe. Sets HEALTH_SERVICE_ONLY=1 when the final
# failure is service-only, so call sites can skip destructive restores that
# cannot fix a service.
HEALTH_SERVICE_ONLY=0
health_proof_robust() { # [defer_service] -> 0 pass, 1 fail
  HEALTH_SERVICE_ONLY=0
  health_proof "$@" && return 0
  [ "${1:-0}" != 1 ] || return 1
  case "$HEALTH_JSON" in
    *'"identity": "FAIL"'*|*'"profile": "FAIL"'*|*'"shim": false'*) return 1;;
  esac
  if [ -n "$SERVICE_UNIT" ]; then
    # One recovery attempt through the same rewrite-aware restart path used by
    # the update (darwin bootout/bootstrap/verify, linux daemon-reload/verify),
    # then re-run the full proof including the bounded HTTP liveness probe.
    restart_service >/dev/null 2>&1 || true
    sleep 2
    health_proof && { say "  health: service recovered (reload)"; return 0; }
  fi
  HEALTH_SERVICE_ONLY=1
  return 1
}

# After a successful switch, reseed every worker recorded in install-state.json
# and restart it only when idle. A worker with an active job is deferred with a
# message (its binding store is evidence, not a reason to kill a job).
reconcile_worker_homes() {
  local state="$PREFIX/harness/install-state.json" node_bin cli
  [ -f "$state" ] || return 0
  node_bin="$(json_field "$state" node 2>/dev/null || true)"
  if [ -z "$node_bin" ] || [ ! -x "$node_bin" ]; then
    node_bin="$(command -v node 2>/dev/null || true)"
  fi
  [ -n "$node_bin" ] || { warn "worker reconcile: no Node.js binary; skipped"; return 0; }
  if ! "$node_bin" -e 'const fs=require("fs");const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.exit(Array.isArray(s.workers)&&s.workers.length?0:1)' "$state" 2>/dev/null; then
    return 0
  fi
  cli="$PREFIX/harness/$TREE_DIR_NAME/apps/cli/lib/bin.js"
  [ -f "$cli" ] || cli="$PREFIX/harness/current/apps/cli/lib/bin.js"
  [ -f "$cli" ] || { warn "worker reconcile: built CLI not found; skipped"; return 0; }
  substep_info "worker: reseeding recorded worker homes (idle-only restart)"
  DSH_INSTALL_STATE="$state" "$node_bin" "$cli" worker reconcile --all \
    || warn "worker reconcile: one or more workers were deferred or failed; inspect with 'dsh worker status --home <home>'"
}

# An `enpoi-worker*.service` unit that install-state.json does not record is
# invisible to `dsh update`'s reconcile step: it never gets reseeded. Point the
# operator at `dsh worker adopt` instead of silently leaving it stale.
hint_unrecorded_workers() {
  command -v systemctl >/dev/null 2>&1 || return 0
  local state="$PREFIX/harness/install-state.json" node_bin units unit recorded
  [ -f "$state" ] || return 0
  node_bin="$(json_field "$state" node 2>/dev/null || true)"
  [ -n "$node_bin" ] && [ -x "$node_bin" ] || node_bin="$(command -v node 2>/dev/null || true)"
  [ -n "$node_bin" ] || return 0
  units="$(systemctl --user list-unit-files --type=service --no-legend 2>/dev/null | awk '{print $1}' | grep -E '^enpoi-worker[^.]*\.service$' || true)"
  [ -n "$units" ] || return 0
  recorded="$("$node_bin" -e 'const fs=require("fs");const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));for(const w of s.workers||[]) if(typeof w.unit==="string") console.log(w.unit)' "$state" 2>/dev/null || true)"
  for unit in $units; do
    printf '%s\n' "$recorded" | grep -qxF "$unit" && continue
    warn "worker: $unit is installed but not recorded in install-state.json; its profile will not be reseeded by updates"
    warn "worker: record it without touching it: dsh worker adopt --unit $unit --home <worker-home>"
  done
  return 0
}

# Apply the user's declared pnpm patches to the freshly installed tree. The
# declaration source is the tree's own pnpm-workspace.yaml (the engine keeps the
# user's merged copy through a delta update); the previous tree's copy is the
# fallback for the legacy full path, where the new tree is pristine. Each
# `patchedDependencies` entry names a patch file relative to the tree, applied
# with the standard `patch` utility at the package root. A patch that refuses
# (already applied, context drift) keeps the shipped files and is reported;
# this step never fails the update.
apply_user_patches() { # tree [previous_tree]
  local tree="$1" previous="${2:-}" key file dir f list_file applied=0 kept=0 missing=0
  command -v patch >/dev/null 2>&1 || return 0
  [ -n "$NODE" ] && [ -x "$NODE" ] || return 0
  [ -f "$tree/pnpm-workspace.yaml" ] || return 0
  list_file="$PREFIX/harness/.update-patches-$$.txt"
  "$NODE" -e '
const fs = require("fs")
const seen = new Set()
const out = []
for (const file of process.argv.slice(1)) {
  if (!file || !fs.existsSync(file)) continue
  const lines = fs.readFileSync(file, "utf8").split("\n")
  let start = -1
  for (let i = 0; i < lines.length; i += 1) {
    if (/^patchedDependencies:\s*(?:#.*)?$/.test(lines[i])) { start = i; break }
  }
  if (start === -1) continue
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue
    if (!/^\s/.test(line)) break
    const m = /^\s+([^#\s][^:]*?):\s+(.+?)\s*$/.exec(line)
    if (m === null) continue
    // YAML keys may be quoted (`'@scope/pkg@1.2.3'`); the quotes are not part
    // of the package name used to resolve node_modules/<pkg>.
    const key = m[1].replace(/^["'"'"']|["'"'"']$/g, "")
    let value = m[2].replace(/^["'"'"']|["'"'"']$/g, "")
    if (seen.has(key)) continue
    seen.add(key)
    out.push(`${key}\t${value}`)
  }
}
process.stdout.write(out.length > 0 ? `${out.join("\n")}\n` : "")
' "$tree/pnpm-workspace.yaml" "$previous/pnpm-workspace.yaml" > "$list_file" 2>/dev/null || { rm -f "$list_file"; return 0; }
  while IFS=$'\t' read -r key file; do
    [ -n "$key" ] && [ -n "$file" ] || continue
    case "$file" in
      /*|*..*) warn "user patch $key: refusing unsafe patch path '$file'"; kept=$((kept + 1)); continue;;
    esac
    f="$tree/$file"
    if [ ! -f "$f" ]; then missing=$((missing + 1)); continue; fi
    dir="$tree/node_modules/$(printf '%s' "$key" | sed -E 's/@[^@/]+$//')"
    if [ ! -d "$dir" ]; then
      missing=$((missing + 1))
      log "user patch $key: no node_modules directory under $tree; declaration kept"
      continue
    fi
    if ( cd "$dir" && patch -p1 -R --batch --forward --silent --dry-run < "$f" ) >/dev/null 2>&1; then
      log "user patch $key: already applied (shipped or a previous run)"
    elif ( cd "$dir" && patch -p1 --batch --forward --silent --dry-run < "$f" ) >/dev/null 2>&1 \
      && ( cd "$dir" && patch -p1 --batch --forward --silent < "$f" ) >/dev/null 2>&1; then
      applied=$((applied + 1))
      log "user patch $key applied to $dir"
    else
      kept=$((kept + 1))
      warn "user patch $key did not apply cleanly; the shipped files were kept (patch: $file)"
    fi
  done < "$list_file"
  rm -f "$list_file"
  if [ "$applied" -gt 0 ] || [ "$kept" -gt 0 ]; then
    substep_ok "User patches: $applied applied, $kept kept${missing:+; $missing declared without a local target}"
  fi
  return 0
}

# ── Install ─────────────────────────────────────────────────────────────────
do_install() {
  STEP_TOTAL=6
  detect_os_arch
  init_log_file
  # Serialize a fresh install against another install/update on this prefix:
  # they write the same version tree, current symlink and profile. A held lock
  # refuses with a clear message instead of racing.
  INSTALL_LOCK=1
  acquire_update_lock
  print_banner "System Installer"

  step "Detecting platform & environment"
  sudo_trap
  substep_ok "Platform: $OS/$ARCH ($DISTRO_NAME)"
  substep_ok "Prefix: $PREFIX (zero sudo)"

  step "Preparing Node.js runtime & Corepack"
  resolve_node 1 || die "no usable Node.js matching ${DSH_MIN_NODE_VERSION} (^24.22.3 || >=26.13.1) and the download failed"
  substep_ok "Node.js: $NODE ($NODE_ORIGIN)"
  setup_pnpm || die "could not enable pnpm through corepack"
  # Do not print a version here: the release tree (and the pnpm pin it
  # declares) is not fetched yet, so the shim would report corepack's default
  # major and mislead. The pinned version is reported once the tree exists
  # ("pnpm pinned to <pin>") during profile install.
  substep_ok "Corepack pnpm: enabled"

  cleanup_stale_artifacts

  step "Fetching release archive (${CHANNEL:-stable})"
  prepare_source
  resolve_target_for_source
  if [ "${PREBUILT:-0}" = 1 ]; then
    substep_ok "Target version: $VERSION (prebuilt release)"
  else
    substep_ok "Target version: $VERSION${TARGET_COMMIT:+ (commit ${TARGET_COMMIT:0:7})}"
  fi

  # A complete tree found by prepare_source is already the target build; keep
  # its directory name instead of re-deriving one that may not exist.
  if [ -n "${REUSED_TREE_DIR:-}" ]; then
    TREE_DIR_NAME="$REUSED_TREE_DIR"
  else
    TREE_DIR_NAME="$VERSION"
  fi
  # A source build of the base version must not land on an existing directory
  # that holds a different build of the same base (the pre-release tree, or an
  # earlier rolling build): the fresh tree gets the identity name
  # `<version>+g<short commit>`. The existing tree's own recorded commit
  # decides, not the active release. A legacy `-short` tree with the matching
  # commit is still reused in place.
  if [ -z "${REUSED_TREE_DIR:-}" ] && [ "${PREBUILT:-0}" != 1 ] && [ -n "$TARGET_COMMIT" ]; then
    local short
    short="$(printf '%s' "$TARGET_COMMIT" | cut -c1-7)"
    if [ -f "$PREFIX/harness/$VERSION/.dsh-install-complete" ] \
      && ! commit_same "$TARGET_COMMIT" "$(installed_tree_commit "$PREFIX/harness/$VERSION")"; then
      TREE_DIR_NAME="$(source_identity_tree_name "$VERSION")"
      log "rolling channel advanced: recorded $(installed_tree_commit "$PREFIX/harness/$VERSION") -> target $short; building into $TREE_DIR_NAME"
    elif [ ! -f "$PREFIX/harness/$VERSION/.dsh-install-complete" ] \
      && [ -f "$PREFIX/harness/$VERSION-$short/.dsh-install-complete" ] \
      && commit_same "$TARGET_COMMIT" "$(installed_tree_commit "$PREFIX/harness/$VERSION-$short")"; then
      TREE_DIR_NAME="$VERSION-$short"
    fi
  fi
  HARNESS="$PREFIX/harness/$TREE_DIR_NAME"

  step "Building core harness & dependencies"
  if [ -f "$HARNESS/.dsh-install-complete" ] && [ "$FORCE" != 1 ]; then
    substep_ok "Reusing existing build ($TREE_DIR_NAME)"
    # Keep the recorded build commit: a reused tree records no new one, and a
    # blank commit in install-state.json would lose the rolling no-op identity.
    BUILD_COMMIT="$(installed_tree_commit "$HARNESS")"
    [ -n "$BUILD_COMMIT" ] || resolve_build_commit
    if [ -n "$STAGED" ]; then rm -rf "$STAGED"; STAGED=""; fi
  else
    install_tree || die "install/build failed; no changes were made to \$DSH_HOME (tree: $HARNESS)"
  fi
  switch_current "$TREE_DIR_NAME" || die "could not point $PREFIX/harness/current at $TREE_DIR_NAME"

  step "Configuring Enpoi profile & plugins"
  prepare_profile
  seed_home
  profile_install || die "profile dependency install failed"
  run_profile_plugin_build || die "profile plugin build failed"

  step "Configuring CLI shims & shell environment"
  write_shim || die "could not write the dsh shim into $BIN_DIR"
  substep_ok "Installed launcher: $BIN_DIR/dsh, $BIN_DIR/ds"
  write_peer_cli || warn "could not seed the peer CLI into $BIN_DIR ('ds peer' unavailable until the next successful install/update)"
  if [ "$WRITE_RC" = 1 ]; then
    write_rc
  fi
  if [ -z "$SERVICE_UNIT" ]; then SERVICE_UNIT="$(detect_service_unit)"; fi
  write_state || warn "could not write $PREFIX/harness/install-state.json"

  if ! selfcheck; then
    warn "self-check failed for the freshly installed tree"
    emit_json install 0
    exit 1
  fi
  substep_ok "System self-check passed"

  if ! ensure_service; then
    emit_json install 0
    die "the background Web service is not serving; see the log above and run 'dsh service status' (Linux: systemctl --user status; macOS: launchctl print)"
  fi
  write_state || warn "could not record the service unit in install-state.json"
  reconcile_worker_homes
  print_summary install
  maybe_open_browser_when_up
  emit_json install 1
  return 0
}

# ── Update ──────────────────────────────────────────────────────────────────
# Restore from the pristine pre-update backup (the early snapshot taken before
# the profile merge and migrations ran); the late pre-switch backup is never
# passed here. Called only after the switch.
# Rewrite install-state.json for one version tree (rollback and any other
# post-switch restore). Mirrors write_state's shape by overriding the identity
# globals it reads; version is the tree's marker (base form for source
# rebuilds), commit is the tree's recorded build commit.
restore_state_for_tree() { # tree_dir_name
  local dir="$1" tree="$PREFIX/harness/$1" version commit rc=0
  [ -d "$tree" ] || return 1
  version="$(json_field "$tree/.dsh-install-complete" version 2>/dev/null || true)"
  [ -n "$version" ] || version="$(release_base_version "$dir")"
  commit="$(installed_tree_commit "$tree")"
  local saved_version="$VERSION" saved_dir="${TREE_DIR_NAME:-}" saved_commit="$BUILD_COMMIT"
  VERSION="$version"
  TREE_DIR_NAME="$dir"
  BUILD_COMMIT="$commit"
  if write_state; then
    log "install-state.json rewritten for $version ($dir)"
  else
    warn "could not rewrite $PREFIX/harness/install-state.json for $dir"
    rc=1
  fi
  VERSION="$saved_version"
  TREE_DIR_NAME="$saved_dir"
  BUILD_COMMIT="$saved_commit"
  return "$rc"
}

rollback() { # prev backup failed_version
  local prev="$1" backup="$2" failed="$3" restore_rc=0 in_session=0
  warn "rolling back to $prev"
  switch_current "$prev" || warn "could not repoint $PREFIX/harness/current"
  # The failed run wrote install-state.json for the tree it switched to; left
  # alone, the next update resolves a version that is not the active symlink
  # (the real-device `identity mismatch` + self-heal). Rewrite it for the
  # RESTORED tree now.
  restore_state_for_tree "$prev"
  # Before any restart: the old tree must come up with its own plugins.
  restore_profile_tree "${PROFILE_TREE_DIR:-}" || restore_rc=1
  # The direct path restarted the unit onto the failed tree before the
  # self-check; restart it back so the live service runs the restored tree too.
  # A rollback running inside the managed unit must not restart it here: the
  # delegated restart at the end runs after the user-file restore and the
  # report, so the rollback can never be killed mid-flight.
  if running_under_service; then
    in_session=1
  else
    restart_service
  fi
  if [ -n "$backup" ]; then
    restore_user_files "$backup" || restore_rc=1
  fi
  # One more reload after the user-file restore (warn-only): the job may still
  # carry the failed tree's paths or a rewritten plist, and the service must be
  # left running the restored tree. The in-session path defers to the
  # after-turn restart instead.
  if [ "$in_session" != 1 ] && [ -n "$SERVICE_UNIT" ]; then
    case "$OS" in
      darwin)
        local rb_plist="$HOME/Library/LaunchAgents/$SERVICE_UNIT.plist"
        if [ -f "$rb_plist" ]; then
          launchagent_reload "$SERVICE_UNIT" "$rb_plist" >/dev/null 2>&1 \
            && log "rollback: service reloaded onto $prev" \
            || warn "rollback: could not reload $SERVICE_UNIT; the service may still run the failed tree"
          launchagent_verify "$SERVICE_UNIT" "$rb_plist" \
            || warn "rollback: loaded $SERVICE_UNIT still does not match $rb_plist; run 'dsh service install --force'"
        fi
        ;;
      linux)
        systemctl --user daemon-reload >/dev/null 2>&1 || true
        systemctl --user reset-failed "$SERVICE_UNIT" >/dev/null 2>&1 || true
        if ! systemctl --user restart "$SERVICE_UNIT" >/dev/null 2>&1; then
          warn "rollback: could not restart $SERVICE_UNIT — the cause is NOT the new release (the previous one fails too):"
          web_log_tail 15
          rollback_unit_dropin_hint "$SERVICE_UNIT"
        fi
        systemd_verify_execstart "$SERVICE_UNIT" >/dev/null 2>&1 \
          || warn "rollback: loaded $SERVICE_UNIT ExecStart still differs from the restored unit (daemon-reload / dsh service install --force)"
        ;;
    esac
  fi
  # Never archive the tree being restored, and never rename a pre-existing
  # reused tree away: a failed pin-back to a known-good build must leave it
  # reusable.
  if [ -n "$failed" ] && [ "$failed" != "$prev" ] && [ -z "${REUSED_TREE_DIR:-}" ] && [ -d "$PREFIX/harness/$failed" ]; then
    mv "$PREFIX/harness/$failed" "$PREFIX/harness/$failed.failed-$(date +%Y%m%d-%H%M%S)" 2>/dev/null \
      || warn "could not archive the failed tree $PREFIX/harness/$failed"
  elif [ -n "${REUSED_TREE_DIR:-}" ] && [ "$failed" = "$REUSED_TREE_DIR" ]; then
    log "rollback: keeping $failed (pre-existing reused tree)"
  fi
  HARNESS="$PREFIX/harness/$prev"
  local prev_ok=1
  unset DSH_UPDATE_SELFTEST_FAIL
  if selfcheck >/dev/null 2>&1; then prev_ok=0; else warn "the previous tree also fails self-check; inspect $HARNESS"; fi
  ROLLED_BACK=1
  # Terminal marker for the attach contract: a rolled-back run reports as
  # rolledback (with the reason available in the log), never as a plain fail.
  run_marker_phase rolledback
  local backup_note="$backup"
  if [ "$restore_rc" != 0 ]; then
    write_diagnostics rolled-back-partial
    emit_json update 0
    say ""
    say "dsh update FAILED; rolled back to ${prev} (previous tree self-check: $([ "$prev_ok" = 0 ] && printf 'ok' || printf 'failed')), but the user-file restore did NOT complete."
    say "  active:  $PREFIX/harness/current -> $(readlink "$PREFIX/harness/current" 2>/dev/null || printf '?')"
    say "  failed:  $PREFIX/harness/$failed.failed-*"
    say "  backups: $backup_note — restore the remaining files manually from ${backup_note}/root/ (paths there mirror /)"
    if [ "$in_session" = 1 ]; then delegate_service_restart; fi
    return 1
  fi
  write_diagnostics rolled-back
  emit_json update 0
  say ""
  say "dsh update FAILED; rolled back to ${prev} (previous tree self-check: $([ "$prev_ok" = 0 ] && printf 'ok' || printf 'failed'))"
  say "  active:  $PREFIX/harness/current -> $(readlink "$PREFIX/harness/current" 2>/dev/null || printf '?')"
  say "  failed:  $PREFIX/harness/$failed.failed-*"
  say "  backups: $backup_note"
  if [ "$in_session" = 1 ]; then delegate_service_restart; fi
  return 0
}

# Remove the retained merge-base slot files for one version (no-op when none).
prune_version_bases() { # version
  local name="$1" bases="$PREFIX/harness/.bases" f sz freed=""
  [ -d "$bases" ] || return 0
  for f in "$bases/$name.tar" "$bases/$name.tar.sha256" "$bases/$name.tar.gz" "$bases/$name.tar.gz.sha256"; do
    [ -e "$f" ] || continue
    sz="$(du -sh "$f" 2>/dev/null | awk '{print $1}')"
    [ -n "$sz" ] && freed="${freed}${freed:+, }$sz"
    rm -f "$f"
  done
  # The selectively materialized base follows its version too (it is useless
  # once the tree leaves retention).
  if [ -d "$bases/work/$name" ]; then
    sz="$(du -sh "$bases/work/$name" 2>/dev/null | awk '{print $1}')"
    [ -n "$sz" ] && freed="${freed}${freed:+, }$sz"
    rm -rf "$bases/work/$name"
  fi
  [ -n "$freed" ] && log "pruned merge base for $name (freed $freed)"
  return 0
}

# Version retention (design §2.3): keep the last K version directories
# (DSH_KEEP_VERSIONS, default 1 — the freshly active tree only after its health
# proof). Never prune the active current target; every removal and the kept set
# are reported. Each version's retained pristine merge base follows its version
# directory, and orphaned slots (a crash between archive write and version
# install) are reaped here too.
prune_versions() { # keep1 keep2
  local keep1="$1" keep2="${2:-}" keep_k="${DSH_KEEP_VERSIONS:-1}" removed=0 kept_n=0 d name size
  case "$keep_k" in ''|*[!0-9]*) keep_k=1;; esac
  [ "$keep_k" -ge 1 ] || keep_k=1
  local active_target=""
  active_target="$(basename "$(readlink "$PREFIX/harness/current" 2>/dev/null || true)")"
  case "$active_target" in ''|.|..|*/*) active_target="";; esac
  local -a order=() keep_set=()
  while IFS= read -r d; do
    [ -n "$d" ] || continue
    d="${d%/}"
    name="$(basename "$d")"
    case "$name" in .*|current|*.failed-*) continue;; esac
    [ -f "$d/.dsh-install-complete" ] || continue
    order+=("$name")
  done <<EOF
$(ls -1dt "$PREFIX/harness"/*/ 2>/dev/null)
EOF
  # The freshly installed tree and the active current target are always
  # pinned; the previous active tree only joins when the retention budget is
  # at least 2. Remaining slots fill newest-first by directory mtime.
  [ -n "$keep1" ] && keep_set+=("$keep1")
  [ -n "$active_target" ] && [ "$active_target" != "$keep1" ] && keep_set+=("$active_target")
  if [ "$keep_k" -ge 2 ] && [ -n "$keep2" ] && [ "$keep2" != "$keep1" ] && [ "$keep2" != "$active_target" ]; then
    keep_set+=("$keep2")
  fi
  for name in ${order[@]+"${order[@]}"}; do
    [ "${#keep_set[@]}" -ge "$keep_k" ] && break
    local seen_keep=0 k
    for k in ${keep_set[@]+"${keep_set[@]}"}; do [ "$k" = "$name" ] && seen_keep=1; done
    [ "$seen_keep" = 1 ] && continue
    keep_set+=("$name")
  done
  for name in ${order[@]+"${order[@]}"}; do
    local pinned=0 k
    for k in ${keep_set[@]+"${keep_set[@]}"}; do [ "$k" = "$name" ] && pinned=1; done
    if [ "$pinned" = 1 ]; then kept_n=$((kept_n + 1)); continue; fi
    if [ -d "$PREFIX/harness/$name" ]; then
      local prune_started
      substep_info "retention: pruning old version $name (K=$keep_k)…"
      prune_started="$(date +%s)"
      size="$(du -sh "$PREFIX/harness/$name" 2>/dev/null | awk '{print $1}')"
      log "pruning old version $name (retention K=$keep_k${size:+; tree freed $size})"
      prune_version_bases "$name"
      if rm -rf "$PREFIX/harness/$name"; then
        removed=$((removed + 1))
        substep_ok "retention: pruned $name${size:+ (freed $size)} ($(( $(date +%s) - prune_started ))s)"
      else
        warn "could not prune $name"
      fi
    fi
  done
  prune_orphaned_bases
  prune_failed_versions
  log "retention: kept $kept_n version tree(s) (K=$keep_k); pruned $removed"
  return 0
}

# Bases are keyed by version directory: a slot whose version directory no
# longer exists (or never completed) is orphaned and removed, with the disk it
# held reported. Stale synthesis scratch (pid-suffixed) is reaped as well.
prune_orphaned_bases() {
  local bases="$PREFIX/harness/.bases" b bname name pid sz removed=0
  [ -d "$bases" ] || return 0
  for b in "$bases"/*; do
    [ -e "$b" ] || continue
    bname="$(basename "$b")"
    case "$bname" in
      *.tmp-*|*.tree-*)
        pid="${bname##*-}"
        case "$pid" in ''|*[!0-9]*) :;; *) kill -0 "$pid" 2>/dev/null && continue;; esac
        rm -rf -- "$b" 2>/dev/null && removed=$((removed + 1))
        continue
        ;;
      *.tar) name="${bname%.tar}";;
      *.tar.sha256) name="${bname%.tar.sha256}";;
      *.tar.gz) name="${bname%.tar.gz}";;
      *.tar.gz.sha256) name="${bname%.tar.gz.sha256}";;
      *) continue;;
    esac
    case "$name" in ''|*/*|.*) continue;; esac
    if [ ! -d "$PREFIX/harness/$name" ] || [ ! -f "$PREFIX/harness/$name/.dsh-install-complete" ]; then
      sz="$(du -sh "$b" 2>/dev/null | awk '{print $1}')"
      log "pruning orphaned merge base $bname${sz:+ (freed $sz)}"
      if rm -rf -- "$b"; then removed=$((removed + 1)); else warn "could not prune merge base $bname"; fi
    fi
  done
  # Materialized work dirs follow their version tree; transient full/tmp
  # extraction dirs are pid-suffixed and reaped once their owner is gone.
  local work_root="$PREFIX/harness/.bases/work" w wname wpid
  if [ -d "$work_root" ]; then
    for w in "$work_root"/*; do
      [ -e "$w" ] || continue
      wname="$(basename "$w")"
      case "$wname" in
        *.full-*|*.tmp-*)
          wpid="${wname##*-}"
          case "$wpid" in ''|*[!0-9]*) : ;; *) kill -0 "$wpid" 2>/dev/null && continue;; esac
          rm -rf -- "$w" 2>/dev/null && removed=$((removed + 1))
          continue
          ;;
      esac
      if [ ! -d "$PREFIX/harness/$wname" ] || [ ! -f "$PREFIX/harness/$wname/.dsh-install-complete" ]; then
        sz="$(du -sh "$w" 2>/dev/null | awk '{print $1}')"
        log "pruning orphaned materialized merge base $wname${sz:+ (freed $sz)}"
        if rm -rf -- "$w"; then removed=$((removed + 1)); else warn "could not prune materialized base $wname"; fi
      fi
    done
  fi
  [ "$removed" -gt 0 ] && log "pruned $removed orphaned merge-base/stale-synthesis artifact(s)"
  return 0
}

# Failed update trees (<version>.failed-<ts>) are skipped by the retention rule
# and would grow without bound. Keep the newest DSH_KEEP_FAILED (default 0:
# failures are logged and the broken tree is not hoarded), remove the rest
# newest-first, and report the disk space reclaimed. Safe to run before a
# fetch: it never touches a keep-eligible or incomplete tree.
prune_failed_versions() {
  local keep="${DSH_KEEP_FAILED:-0}" i=0 f name size removed=0
  case "$keep" in ''|*[!0-9]*) keep=0;; esac
  while IFS= read -r f; do
    [ -d "$f" ] || continue
    i=$((i + 1))
    [ "$i" -le "$keep" ] && continue
    name="$(basename "$f")"
    local fail_started
    substep_info "retention: pruning failed tree $name…"
    fail_started="$(date +%s)"
    size="$(du -sh "$f" 2>/dev/null | awk '{print $1}')"
    log "pruning failed tree $name${size:+ (freed $size)}"
    if rm -rf "$f"; then
      removed=$((removed + 1))
      substep_ok "retention: pruned failed tree $name${size:+ (freed $size)} ($(( $(date +%s) - fail_started ))s)"
    else
      warn "could not prune failed tree $name"
    fi
  done < <(ls -1dt "$PREFIX/harness"/*.failed-* 2>/dev/null)
  if [ "$removed" -gt 0 ]; then
    if [ "$keep" -gt 0 ]; then
      log "pruned $removed failed tree(s); kept the newest $keep for diagnosis"
    else
      log "pruned $removed failed tree(s); kept none (DSH_KEEP_FAILED=$keep)"
    fi
  fi
  return 0
}

# Update reports are retained by RUN: one update's JSON and human report count
# as a single unit, and the newest 3 runs survive. Ordering by mtime keeps the
# newest run first regardless of which of its two files was written last.
prune_update_reports() {
  local dir="$PREFIX/harness" f base key kept="" n=0 removed=0
  [ -d "$dir" ] || return 0
  while IFS= read -r f; do
    [ -e "$f" ] || continue
    base="$(basename "$f")"
    key="${base#.last-update-}"; key="${key%.json}"; key="${key%.txt}"
    case "$kept" in
      *"|$key|"*) continue;;
    esac
    if [ "$n" -lt 3 ]; then
      kept="$kept|$key|"
      n=$((n + 1))
    else
      if rm -f "$f" 2>/dev/null; then removed=$((removed + 1)); else warn "could not prune update report $f"; fi
    fi
  done <<EOF
$(ls -1t "$dir"/.last-update-* 2>/dev/null)
EOF
  [ "$removed" -gt 0 ] && log "pruned $removed stale update-report file(s) (newest 3 runs kept)"
  return 0
}

# The pid embedded in a scratch artifact's own name (.download-<pid>.tar.gz,
# .release-<x>-<pid>, .update-<x>-<pid>), with the archive suffixes stripped
# first; empty when the name carries no usable token.
artifact_owner_pid() { # path -> pid or empty
  local name pid
  name="$(basename "$1")"
  case "$name" in *.sha256) name="${name%.sha256}";; esac
  case "$name" in *.tar.gz) name="${name%.tar.gz}";; *.tar) name="${name%.tar}";; esac
  case "$name" in *-*) : ;; *) printf ''; return 0;; esac
  pid="${name##*-}"
  case "$pid" in ''|*[!0-9]*) printf '';; *) printf '%s' "$pid";; esac
}

# A scratch artifact is live when its .owner record names a live pid, or its
# own name carries a live pid; an artifact with no pid token at all is stale by
# construction. (scratch_owner_alive stays the stricter path for staging
# directories, whose names must never be parsed for pids; these flat files
# always embed theirs.)
artifact_owner_alive() { # path -> 0 when a live owner exists
  local path="$1" pid owner
  owner="$path.owner"
  if [ -f "$owner" ]; then
    pid="$(cat "$owner" 2>/dev/null || true)"
    case "$pid" in ''|*[!0-9]*) return 1;; esac
    kill -0 "$pid" 2>/dev/null && return 0
    return 1
  fi
  pid="$(artifact_owner_pid "$path")"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null
}

# Stale harness-root update artifacts from crashed runs: partial downloads
# (.download-<pid>.tar.gz [+ .sha256]), delta scratch (.release-*, .update-*)
# whose owner is gone, and the chunk engine's progress side channels under
# .cache/ (<asset>.progress, <asset>.chunks/). The keep set here is NONE by
# design — the intentional bounded keeps live elsewhere: release archives
# under .cache/ (newest 2, pruned just above) and .last-update-* run reports
# (newest 3 runs, prune_update_reports). Never touched: current, the live
# version tree, .staged-apply.json (the two-phase record), and .backup-* (its
# own newest-5 policy). Byte savings are reported, not just the count.
prune_orphaned_update_artifacts() {
  local h="$PREFIX/harness" p base freed_kb=0 removed=0 sz marker mpid now mtime
  [ -d "$h" ] || return 0
  for p in "$h"/.download-* "$h"/.release-* "$h"/.update-*; do
    [ -e "$p" ] || continue
    base="$(basename "$p")"
    # The update lock and the run marker are live state, not scratch: the sweep
    # runs while holding the lock / after writing the marker, and unlinking
    # either would break concurrency or the attach/cancel contract.
    case "$base" in .download-cache*|.update.lock|.update.lock.d|.update-run.json) continue;; esac
    # A run-marker temp (`run_marker_write` writes .update-run.json.tmp.<pid>)
    # outlives a SIGKILL between its create and rename. Keep only the temp of a
    # LIVE writer; a dead writer's temp is ordinary scratch and is reaped.
    case "$base" in
      .update-run.json.tmp.*)
        mpid="${base##*.tmp.}"
        case "$mpid" in ''|*[!0-9]*) continue;; esac
        pid_live "$mpid" && continue
        ;;
    esac
    artifact_owner_alive "$p" && continue
    sz="$(du -sk "$p" 2>/dev/null | awk '{print $1}')"
    sz="${sz:-0}"
    if rm -rf -- "$p" "$p.owner" 2>/dev/null; then
      removed=$((removed + 1))
      freed_kb=$((freed_kb + sz))
      log "pruned stale update artifact $base (freed ${sz}KB)"
    else
      warn "could not prune stale update artifact $base"
    fi
  done
  # The chunk engine's side channels carry no owner pid, so liveness is the
  # run marker plus the stall window: nothing is touched while a live marker
  # exists (this sweep runs inside a run), and a path touched inside the
  # stall window is kept even when the marker is gone — its runner may have
  # just been replaced. Older residue is reaped like the rest.
  marker="$(run_marker_path)"
  mpid=""
  if [ -f "$marker" ]; then
    mpid="$(marker_field "$marker" pid)"
    case "$mpid" in ''|*[!0-9]*) mpid="";; esac
  fi
  if [ -z "$mpid" ] || ! pid_live "$mpid"; then
    now="$(date +%s)"
    for p in "$h/.cache"/*.progress "$h/.cache"/*.chunks \
      "$h/.cache"/dsh-harness-*.tar.gz* "$h/.cache"/archive-*.tar.gz*; do
      [ -e "$p" ] || continue
      case "$(basename "$p")" in .download-fast.mjs) continue;; esac
      base="$(basename "$p")"
      mtime="$(stat -c %Y "$p" 2>/dev/null || stat -f %m "$p" 2>/dev/null || true)"
      case "$mtime" in
        ''|*[!0-9]*) ;;
        *) [ $((now - mtime)) -lt "$RUN_STALE_WINDOW_SECONDS" ] && continue;;
      esac
      sz="$(du -sk "$p" 2>/dev/null | awk '{print $1}')"
      sz="${sz:-0}"
      if rm -rf -- "$p" 2>/dev/null; then
        removed=$((removed + 1))
        freed_kb=$((freed_kb + sz))
        log "pruned stale update artifact $base (freed ${sz}KB)"
      else
        warn "could not prune stale update artifact $base"
      fi
    done
  fi
  [ "$removed" -gt 0 ] && log "pruned $removed stale update artifact(s) (freed $(human_bytes $((freed_kb * 1024))))"
  return 0
}

# Consumed release downloads under harness/.cache: once an update/install has
# finished, the installed tree and its retained pristine base hold the bytes,
# so the cached tarballs, sidecars and downloader side channels are dead
# weight. The parallel engine script (.download-fast.mjs) stays. Runs while
# the update lock is held and only after the tree is committed, never while a
# fresh download is still in flight.
prune_consumed_downloads() {
  local cache="$PREFIX/harness/.cache" f base sz removed=0 freed_kb=0
  [ -d "$cache" ] || return 0
  for f in "$cache"/dsh-harness-*.tar.gz* "$cache"/archive-*.tar.gz*; do
    [ -e "$f" ] || continue
    base="$(basename "$f")"
    sz="$(du -sk "$f" 2>/dev/null | awk '{print $1}')"
    sz="${sz:-0}"
    if rm -rf -- "$f" 2>/dev/null; then
      removed=$((removed + 1))
      freed_kb=$((freed_kb + sz))
      log "pruned consumed download $base (freed ${sz}KB)"
    else
      warn "could not prune consumed download $base"
    fi
  done
  [ "$removed" -gt 0 ] && log "pruned $removed consumed download artifact(s) (freed $(human_bytes $((freed_kb * 1024))))"
  return 0
}

# Successful-update disk hygiene: no consumed release downloads remain under
# .cache, release metadata/diff archives stay bounded (newest 4), harness
# backups keep only the newest completed snapshot (the staged-apply rollback
# backup is pinned while a prepare/apply is pending), and the live profile
# keeps its newest 5 patch/doc backups.
# Remove corepack pnpm versions other than the active one. The active version
# is the declared packageManager pin, falling back to corepack's
# lastKnownGood.json; when neither is known, nothing is removed.
prune_corepack_versions() {
  local root="$PREFIX/runtime/corepack/v1/pnpm" active="" d
  [ -d "$root" ] || return 0
  active="$(resolve_pnpm_pin 2>/dev/null || true)"
  if [ -z "$active" ] && [ -f "$PREFIX/runtime/corepack/lastKnownGood.json" ]; then
    active="$(json_field "$PREFIX/runtime/corepack/lastKnownGood.json" pnpm 2>/dev/null || true)"
  fi
  [ -n "$active" ] || return 0
  for d in "$root"/*; do
    [ -d "$d" ] || continue
    [ "$(basename "$d")" = "$active" ] && continue
    rm -rf -- "$d" 2>/dev/null || warn "could not prune corepack pnpm version $(basename "$d")"
  done
  return 0
}

prune_update_artifacts() {
  local removed=0 i f d group keep_n pinned
  prune_consumed_downloads
  # Release metadata and diff archives are needed only for the active and the
  # target version; keep the newest 4 (with sidecars) so a resumed apply still
  # finds its chain, and prune older.
  for pattern in 'manifest-*.json.gz' 'diff-*.tar.gz'; do
    i=0
    while IFS= read -r f; do
      [ -e "$f" ] || continue
      i=$((i + 1))
      [ "$i" -le 4 ] && continue
      if rm -f "$f" "$f.sha256" 2>/dev/null; then removed=$((removed + 1)); else warn "could not prune cached release artifact $f"; fi
    done < <(ls -1t "$PREFIX/harness/.cache"/$pattern 2>/dev/null)
  done
  prune_update_reports
  prune_orphaned_update_artifacts
  for group in "$PREFIX/harness" "$PROFILE_DIR"; do
    [ -d "$group" ] || continue
    keep_n=5
    pinned=""
    if [ "$group" = "$PREFIX/harness" ]; then
      keep_n=1
      if [ -f "$group/.staged-apply-backup.json" ]; then
        pinned="$(json_field "$group/.staged-apply-backup.json" backupDir 2>/dev/null || true)"
      fi
    fi
    i=0
    while IFS= read -r d; do
      [ -e "$d" ] || continue
      if [ -n "$pinned" ] && [ "$d" = "$pinned" ]; then continue; fi
      i=$((i + 1))
      [ "$i" -le "$keep_n" ] && continue
      if rm -rf "$d" 2>/dev/null; then removed=$((removed + 1)); else warn "could not prune backup $d"; fi
    done < <(ls -1dt "$group"/.backup-* 2>/dev/null)
    # Patch-file backups live beside the live document (cordis.patch.yml.backup-*
    # and cordis.patch.yml.bak-*); keep the newest 5 across both patterns.
    i=0
    while IFS= read -r d; do
      [ -e "$d" ] || continue
      i=$((i + 1))
      [ "$i" -le 5 ] && continue
      if rm -f "$d" 2>/dev/null; then removed=$((removed + 1)); else warn "could not prune backup $d"; fi
    done < <(ls -1t "$group"/*.backup-* "$group"/*.bak-* 2>/dev/null)
  done
  prune_profile_strays
  prune_corepack_versions
  [ "$removed" -gt 0 ] && log "pruned $removed stale update artifact(s)"
  return 0
}

dir_recently_touched() { # dir minutes -> 0 when modified within the window
  local d="$1" mins="${2:-120}"
  [ -d "$d" ] || return 1
  # -mmin is available on GNU find and macOS find; a find that rejects it
  # prints nothing, which reads as "not recent" and preserves the old
  # removal behavior. find exits 0 with no match, so test the output.
  [ -n "$(find "$d" -maxdepth 0 -mmin "-$mins" 2>/dev/null)" ]
}

cleanup_stale_artifacts() {
  local count=0 p d name pid
  # 1. Clean orphaned staging directories (.staging-*) whose owner is gone.
  # A delta staging (.staging-<version>) records its live owner beside it; a
  # pid-suffixed staging carries the pid in its own name.
  for p in "$PREFIX/harness"/.staging-*; do
    [ -d "$p" ] || continue
    scratch_owner_alive "$p" && continue
    rm -rf -- "$p" "$p.owner" 2>/dev/null && count=$((count + 1))
  done

  # 1b. Delta scratch (release/base views, run dirs, planner files) is always
  # pid-suffixed; keep it while the owner lives.
  for p in "$PREFIX/harness"/.update-* "$PREFIX/harness"/.release-* "$PREFIX/harness"/.base-* "$PREFIX/harness"/.delta-*; do
    [ -e "$p" ] || continue
    is_run_marker_path "$p" && continue
    # The update lock is live state: unlinking a held flock path makes a
    # concurrent acquire create a second inode and both runs proceed.
    case "$(basename "$p")" in .update.lock|.update.lock.d) continue;; esac
    scratch_owner_alive "$p" && continue
    rm -rf -- "$p" 2>/dev/null && count=$((count + 1))
  done

  # 2. Clean temporary downloads (.download-*) where process is dead.
  # The suffix-aware owner check keeps a live `.download-<pid>.tar.gz` while a
  # leftover like `.download-21919.tar.gz` (owner long gone) is reaped.
  for p in "$PREFIX/harness"/.download-*; do
    [ -e "$p" ] || continue
    case "$(basename "$p")" in .download-cache*) continue;; esac
    artifact_owner_alive "$p" && continue
    rm -rf -- "$p" 2>/dev/null && count=$((count + 1))
  done

  # 3. Clean profile staging
  for p in "$PREFIX/harness"/.profile-staging-*; do
    [ -d "$p" ] || continue
    pid="${p##*-}"
    case "$pid" in ''|*[!0-9]*) pid="";; esac
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then continue; fi
    rm -rf -- "$p" 2>/dev/null && count=$((count + 1))
  done

  # 4. Clean incomplete harness version directories (missing .dsh-install-complete).
  # The marker lands only after a build finishes, so a directory without it may
  # be a concurrent installer's live tree; a recent mtime leaves it alone.
  for d in "$PREFIX/harness"/*; do
    [ -d "$d" ] || continue
    name="$(basename "$d")"
    case "$name" in .*|current|*.failed-*) continue;; esac
    if [ ! -f "$d/.dsh-install-complete" ]; then
      if dir_recently_touched "$d" 120; then
        log "keeping recently touched incomplete harness directory: $name (a concurrent install may be building it)"
        continue
      fi
      log "cleaning incomplete harness directory: $name"
      rm -rf -- "$d" 2>/dev/null && count=$((count + 1))
    fi
  done

  # 5. Clean temporary runtime node extractions
  for p in "$PREFIX/runtime"/.node-tmp-*; do
    [ -d "$p" ] || continue
    pid="${p##*-}"
    case "$pid" in ''|*[!0-9]*) pid="";; esac
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then continue; fi
    rm -rf -- "$p" 2>/dev/null && count=$((count + 1))
  done

  # 6. Clean profile build temp directories
  for p in "${TMPDIR:-/tmp}"/dsh-profile-build.*; do
    [ -d "$p" ] || continue
    rm -rf -- "$p" 2>/dev/null && count=$((count + 1))
  done

  prune_failed_versions
  [ "$count" -gt 0 ] && log "cleaned $count stale/incomplete build artifacts from prior runs"
  return 0
}

CLEAN_COUNT=0
CLEAN_FREED=0
CLEAN_FAILED=0

clean_remove() { # path label
  local p="$1" label="$2" sz
  [ -e "$p" ] || [ -L "$p" ] || return 0
  # BSD/macOS du rejects the GNU `--` end-of-options marker; every caller
  # passes an absolute path, so it is not needed.
  sz="$(du -sk "$p" 2>/dev/null | awk '{print $1}')"
  sz="${sz:-0}"
  if [ "$DRY_RUN" = 1 ]; then
    say "  ${C_DIM}would remove${C_RESET} ${label}: $(basename "$p")"
    return 0
  fi
  if rm -rf -- "$p" 2>/dev/null; then
    CLEAN_COUNT=$((CLEAN_COUNT + 1))
    CLEAN_FREED=$((CLEAN_FREED + sz))
    say "  ${C_GREEN}✓${C_RESET} Removed ${label}: $(basename "$p")"
  else
    CLEAN_FAILED=$((CLEAN_FAILED + 1))
    warn "could not remove $p"
  fi
  return 0
}

# A staging path may appear as the directory itself, its journal, or its owner
# record; map any of them back to the staging root for owner checks.
staging_guard_base() { # path -> staging path (suffixes stripped)
  case "$1" in
    *.journal.json) printf '%s' "${1%.journal.json}";;
    *.owner) printf '%s' "${1%.owner}";;
    *) printf '%s' "$1";;
  esac
}

do_clean() {
  # --dry-run must not even open the log file.
  [ "$DRY_RUN" = 1 ] || init_log_file
  detect_os_arch
  resolve_home
  say "${C_BOLD}Enpoi Harness — System Cleanup${C_RESET}"
  if [ "$DRY_RUN" = 1 ]; then
    say "Dry run (no writes): listing what a clean would remove under ${PREFIX}..."
  else
    say "Cleaning build artifacts, failed updates, and temporary files under ${PREFIX}..."
  fi
  say ""

  local f d p name

  # 1. Prune all .failed-* directories
  for f in "$PREFIX/harness"/*.failed-*; do
    [ -d "$f" ] || continue
    clean_remove "$f" "failed tree"
  done

  # 2. Prune incomplete harness version trees (missing .dsh-install-complete).
  # The marker lands only after a build finishes, so a directory without it may
  # be a concurrent installer's live tree; a recent mtime leaves it alone.
  for d in "$PREFIX/harness"/*; do
    [ -d "$d" ] || continue
    name="$(basename "$d")"
    case "$name" in .*|current|*.failed-*) continue;; esac
    if [ ! -f "$d/.dsh-install-complete" ]; then
      if dir_recently_touched "$d" 120; then
        say "  ${C_DIM}skipped${C_RESET} incomplete tree $(basename "$d") (touched within 2h; a concurrent install may be building it)"
        continue
      fi
      clean_remove "$d" "incomplete version tree"
    fi
  done

  # 3. Prune staging, download, backup, and delta scratch directories.
  # Staging with a live owner is never removed: an interrupted update resumes
  # from exactly that directory and journal (`dsh update` continues by
  # fingerprint), so `dsh clean` must not break the resume path.
  for p in "$PREFIX/harness"/.staging-* "$PREFIX/harness"/.profile-staging-* "$PREFIX/harness"/.download-* "$PREFIX/harness"/.backup-* "$PREFIX/harness"/*.replaced-* "$PREFIX/harness"/.update-* "$PREFIX/harness"/.release-* "$PREFIX/harness"/.base-* "$PREFIX/harness"/.delta-*; do
    is_run_marker_path "$p" && continue
    case "$p" in
      "$PREFIX/harness"/.staging-*|"$PREFIX/harness"/.profile-staging-*)
        if scratch_owner_alive "$(staging_guard_base "$p")"; then
          say "  ${C_DIM}skipped${C_RESET} active staging $(basename "$p") (owner still running; an update may resume it)"
          continue
        fi
        ;;
    esac
    clean_remove "$p" "staging artifact"
  done

  # 4. Prune download archive cache
  clean_remove "$PREFIX/harness/.cache" "release archive cache"

  # 5. Prune temporary node runtime staging
  for p in "$PREFIX/runtime"/.node-tmp-*; do
    clean_remove "$p" "runtime staging"
  done

  # 6. Prune temp profile build directories and stale remote-installer scripts
  for p in "${TMPDIR:-/tmp}"/dsh-profile-build.* "${TMPDIR:-/tmp}"/dsh-install-* "${TMPDIR:-/tmp}"/dsh-remote-installer-*.sh; do
    clean_remove "$p" "temp profile build"
  done

  local freed_mb=$(( CLEAN_FREED / 1024 ))
  say ""
  if [ "$DRY_RUN" = 1 ]; then
    say "${C_BOLD}Dry run complete.${C_RESET} No files were removed."
    return 0
  fi
  if [ "$CLEAN_FAILED" -gt 0 ]; then
    say "${C_RED}${C_BOLD}Cleanup incomplete!${C_RESET} Removed ${CLEAN_COUNT} item(s), freed ~${freed_mb}MB; ${CLEAN_FAILED} path(s) could not be removed."
    say "User data in ${DSH_HOME} (sessions, settings, credentials) was left completely intact."
    return 1
  fi
  say "${C_GREEN}${C_BOLD}Cleanup complete!${C_RESET} Removed ${CLEAN_COUNT} item(s), freed ~${freed_mb}MB."
  say "User data in ${DSH_HOME} (sessions, settings, credentials) was left completely intact."
  return 0
}

# ── Update lock: stale-lock reclaim and lock-free subscription ──────────────
# One update per install root: a concurrent update would race the version tree,
# the current symlink, and the user-file backups. flock(1) releases the lock
# when this process exits; macOS ships no flock, so the fallback is an atomic
# mkdir plus the holder's PID. --dry-run is read-only and skips the lock. The
# EXIT trap removes the fallback lock directory.
#
# The flock rung (Linux) cannot go stale: the kernel releases the lock with the
# holder. The mkdir rung (macOS, no flock) makes the directory itself the lock,
# so a holder that died without its EXIT trap leaves a stale lock behind; the
# recorded pid is the only ownership evidence and is checked with pid_live
# (dead, zombie, or unreadable = stale). Reclaiming is safe exactly then; a
# live pid is never touched. A plain `dsh update` subscribes lock-free before
# competing for the lock, so an attach can never leave a lock behind.
update_lock_dir() { printf '%s/harness/.update.lock.d' "$PREFIX"; }

# Recorded owner pid of an mkdir lock ("" when unreadable/absent/invalid).
update_lock_dir_pid() { # lock_dir -> pid or empty
  local pid=""
  pid="$(cat "$1/pid" 2>/dev/null || true)"
  case "$pid" in
    ''|*[!0-9]*) printf '';;
    *) printf '%s' "$pid";;
  esac
}

# Reclaim a dead-owner mkdir lock with one clear warning naming the stale pid.
# A live recorded pid keeps the lock and returns 0 (callers decide whether to
# attach, wait, or refuse). Absent or empty lock = nothing to do.
reap_stale_update_lock_dir() {
  local lock_dir pid note
  lock_dir="$(update_lock_dir)"
  [ -d "$lock_dir" ] || return 0
  pid="$(update_lock_dir_pid "$lock_dir")"
  if [ -n "$pid" ] && pid_live "$pid"; then
    log "update lock: $lock_dir is held by live PID $pid"
    return 0
  fi
  if [ -n "$pid" ]; then
    note="stale PID $pid is not running"
  else
    note="no readable owner PID"
  fi
  warn "reclaiming stale update lock $lock_dir ($note); its owner is gone — no manual removal needed"
  log "update lock: reclaimed stale $lock_dir ($note)"
  rm -rf -- "$lock_dir" 2>/dev/null || {
    warn "could not reclaim stale update lock $lock_dir; the next acquire retries automatically (path kept for diagnostics)"
    return 1
  }
  return 0
}

# True when a subscriable run is active: the update lock is HELD and the run
# marker's pid is live and progressing (the same stall window the plugin uses;
# a recycled pid behind stopped files is stale). Read-only: never creates,
# reclaims, or holds the lock (the flock probe acquires and releases it
# atomically; the mkdir rung only tests directory existence). Used before any
# lock attempt so a plain update subscribes without ever competing for the lock.
update_run_is_subscribable() {
  local marker pid lock_file lock_dir
  marker="$(run_marker_path)"
  [ -f "$marker" ] || return 1
  pid="$(marker_field "$marker" pid)"
  case "$pid" in ''|*[!0-9]*) return 1;; esac
  update_marker_progressing "$marker" "$pid" || return 1
  if command -v flock >/dev/null 2>&1; then
    lock_file="$PREFIX/harness/.update.lock"
    exec 8>>"$lock_file" 2>/dev/null || return 1
    if flock -n 8 2>/dev/null; then
      exec 8>&- 2>/dev/null || true
      return 1
    fi
    exec 8>&- 2>/dev/null || true
  else
    lock_dir="$(update_lock_dir)"
    [ -d "$lock_dir" ] || return 1
  fi
  return 0
}

acquire_update_lock() {
  [ "${DRY_RUN:-0}" != 1 ] || return 0
  # One lock per process: do_update acquires it, and the apply path re-enters
  # through do_apply_staged. Re-acquiring must be a no-op — on the mkdir rung
  # (macOS) a second attempt sees this very process as the live holder and
  # would otherwise refuse the run against itself.
  [ "${UPDATE_LOCK_OWNED:-0}" = 1 ] && return 0
  mkdir -p "$PREFIX/harness" 2>/dev/null || true
  # Always ensure signals trigger the EXIT trap to clean up locks and staged
  # trees; RUN_MARKER_SIGNALLED makes the run marker's terminal phase read
  # `cancelled` for a signalled exit (attach/cancel contract). Past the switch
  # the handler defers instead of exiting (update_signal_exit): interrupting
  # the switch→self-check→rollback window cannot leave a consistent install.
  trap 'update_signal_exit 130' INT
  trap 'update_signal_exit 143' TERM

  # A plain update subscribes before it ever competes for the lock: the
  # subscriber path owns nothing (no create, no reclaim, no hold), so a
  # Ctrl-C/kill/crash/zombie subscriber can never leave a lock behind. If the
  # run ends while we look, attach falls through to normal acquisition.
  if [ "${INSTALL_LOCK:-0}" = 0 ] && [ "${UPDATE_PREPARE:-0}" = 0 ] && [ "${UPDATE_APPLY:-0}" = 0 ]; then
    if update_run_is_subscribable; then
      attach_to_running_update || true
    fi
  fi

  local lock_file="$PREFIX/harness/.update.lock"
  if command -v flock >/dev/null 2>&1; then
    exec 9>>"$lock_file" || die "could not open update lock $lock_file"
    if ! flock -n 9; then
      # Held. The kernel drops flock with its holder, so a failed acquisition
      # means a live holder; a plain update attaches when the run's marker is
      # live, every other mode reports it. No pid is printed here: the file's
      # pid is written only AFTER a successful acquisition, so at this instant
      # it can still name a previous run — the live-holder fact is the honest
      # report (the mkdir rung writes its pid at mkdir time and keeps it).
      update_lock_contention "" ""
    fi
    printf '%s\n' "$$" > "$lock_file" 2>/dev/null || true
    UPDATE_LOCK_FILE="$lock_file"
    UPDATE_LOCK_OWNED=1
    # Hygiene: a stale mkdir-rung lock left on this prefix (copied installs,
    # PATH-restricted runs) must not linger. A live one is kept and logged.
    reap_stale_update_lock_dir || true
    log "update lock acquired: $lock_file (PID $$)"
    return 0
  fi

  local lock_dir pid
  lock_dir="$(update_lock_dir)"
  if ! mkdir "$lock_dir" 2>/dev/null; then
    pid="$(update_lock_dir_pid "$lock_dir")"
    if [ -n "$pid" ] && pid_live "$pid"; then
      # Genuinely live holder: subscribe (plain) or refuse, never break.
      update_lock_contention "$pid" ", or remove $lock_dir only if its recorded PID is a reused or zombie process"
    fi
    # Dead, zombie, or unreadable owner: reclaim (one warning) and continue.
    reap_stale_update_lock_dir \
      || die "could not reclaim stale update lock $lock_dir; the next run retries automatically (path kept for diagnostics)"
    if ! mkdir "$lock_dir" 2>/dev/null; then
      # A concurrent process recreated the lock between reclaim and mkdir: fall
      # back to the normal contention decision for its recorded owner.
      pid="$(update_lock_dir_pid "$lock_dir")"
      update_lock_contention "${pid:-}" ", or remove $lock_dir only if its recorded PID is a reused or zombie process"
    fi
  fi
  printf '%s\n' "$$" > "$lock_dir/pid"
  UPDATE_LOCK_DIR="$lock_dir"
  UPDATE_LOCK_OWNED=1
  log "update lock acquired (mkdir fallback): $lock_dir"
  return 0
}

# ── Two-phase prepare/apply state ───────────────────────────────────────────
# `dsh update --prepare` stops immediately before the switch and records what
# a later `dsh update --apply` needs. The field set written below is the
# UI/plugin contract (profile/web/packages/enpoi-update-check and
# packages/client/ui-update read it): version, treeDirName, channel,
# releaseCommit, prebuilt, preparedAt. Do not add, rename, or drop fields
# without updating both consumers.
STAGED_APPLY_FILE_NAME=".staged-apply.json"
STAGED_APPLY_BACKUP_FILE_NAME=".staged-apply-backup.json"

staged_apply_path() {
  printf '%s' "$PREFIX/harness/$STAGED_APPLY_FILE_NAME"
}

staged_apply_backup_path() {
  printf '%s' "$PREFIX/harness/$STAGED_APPLY_BACKUP_FILE_NAME"
}

staged_apply_rollback_path() {
  printf '%s' "$PREFIX/harness/.staged-apply-rollback.json"
}

refuse_interrupted_staged_rollback() {
  local marker
  marker="$(staged_apply_rollback_path)"
  if [ -e "$marker" ] || [ -L "$marker" ]; then
    die "a staged rollback may be incomplete ($marker). Inspect 'dsh doctor', current, install-state.json, the retained backups and service status; retire the rollback marker only after reconciling the install."
  fi
}

read_staged_apply() {
  [ -f "$1" ] && [ ! -L "$1" ] && cat "$1" 2>/dev/null
}

# Atomic write (temp + rename); releaseCommit is null when the target's commit
# could not be resolved (source builds without git metadata).
write_staged_apply() { # version tree_dir channel release_commit prebuilt [prepared_at]
  local file tmp commit_json now
  file="$(staged_apply_path)"
  mkdir -p "$(dirname "$file")" || return 1
  tmp="$file.tmp.$$"
  now="${6:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"
  if [ -n "$4" ]; then commit_json="\"$(json_escape "$4")\""; else commit_json="null"; fi
  {
    printf '{\n'
    printf '  "version": "%s",\n' "$(json_escape "$1")"
    printf '  "treeDirName": "%s",\n' "$(json_escape "$2")"
    printf '  "channel": "%s",\n' "$(json_escape "$3")"
    printf '  "releaseCommit": %s,\n' "$commit_json"
    printf '  "prebuilt": %s,\n' "$([ "$5" = 1 ] && printf 'true' || printf 'false')"
    printf '  "preparedAt": "%s"\n' "$now"
    printf '}\n'
  } > "$tmp" || { rm -f "$tmp"; return 1; }
  mv "$tmp" "$file" || { rm -f "$tmp"; return 1; }
  return 0
}

# Sibling pointer beside .staged-apply.json: records the pre-prepare backup
# directory and the post-prepare SHA-256 of every backed-up file that prepare
# changed (plus newly seeded profile files). Keeping this in a sibling file
# preserves .staged-apply.json's 6-field UI/plugin contract. Atomic write.
write_staged_apply_backup() { # version tree_dir prepared_at backup_dir [profile-file names absent before prepare...]
  local version="$1" tree_dir="$2" prepared_at="$3" backup_dir="$4"
  shift 4
  local file tmp
  resolve_home
  [ -n "${NODE:-}" ] && [ -x "$NODE" ] || return 1
  file="$(staged_apply_backup_path)"
  mkdir -p "$(dirname "$file")" || return 1
  tmp="$file.tmp.$$"
  if ! "$NODE" -e '
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const [version, treeDirName, preparedAt, backupDirRaw, profileDirRaw, outFile, ...absent] = process.argv.slice(1);
const backupDir = path.resolve(backupDirRaw);
const profileDir = path.resolve(profileDirRaw);
function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}
const files = [];
const seen = new Set();
const backupRoot = path.join(backupDir, "root");
function walk(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { walk(full); continue; }
    if (!entry.isFile()) continue;
    const rel = path.relative(backupRoot, full);
    const live = path.join("/", rel);
    seen.add(live);
    try {
      if (!fs.lstatSync(live).isFile()) continue;
    } catch { continue; }
    const bakHash = sha256(full);
    const liveHash = sha256(live);
    if (liveHash !== bakHash) {
      files.push({ path: live, sha256: liveHash });
    }
  }
}
if (fs.existsSync(backupRoot)) walk(backupRoot);
for (const name of absent) {
  const live = path.join(profileDir, name);
  if (seen.has(live)) continue;
  try {
    if (fs.lstatSync(live).isFile()) {
      files.push({ path: live, sha256: sha256(live), existed: false });
    }
  } catch { /* absent */ }
}
const payload = { version, treeDirName, preparedAt, backupDir, profileDir, files };
fs.writeFileSync(outFile, `${JSON.stringify(payload, null, 2)}\n`);
' "$version" "$tree_dir" "$prepared_at" "$backup_dir" "$PROFILE_DIR" "$tmp" "$@" 2>/dev/null; then
    rm -f "$tmp"
    return 1
  fi
  mv "$tmp" "$file" || { rm -f "$tmp"; return 1; }
  return 0
}

# Validate the sibling backup pointer against this install's backup locations
# and the admitted stage identity when supplied.
# Outputs tab-separated lines on stdout when valid:
#   META\t<backupDir>\t<profileDir>
#   FILE\t<existed(1|0)>\t<sha256>\t<path>
validate_staged_apply_backup() { # record_json [expected_version expected_tree expected_prepared_at]
  local record="$1" exp_ver="${2:-}" exp_tree="${3:-}" exp_prepared="${4:-}"
  [ -n "${NODE:-}" ] && [ -x "$NODE" ] || return 1
  "$NODE" -e '
const fs = require("node:fs");
const path = require("node:path");
const [expVer, expTree, expPrepared, harness, home, profile] = process.argv.slice(1);
let r;
try { r = JSON.parse(fs.readFileSync(0, "utf8")); } catch { process.exit(1); }
if (!r || typeof r !== "object" || Array.isArray(r)) process.exit(1);
const safeStr = (v) => typeof v === "string" && !/[\r\n\0\t]/.test(v);
const safeAbs = (v) => safeStr(v) && v.startsWith("/") && v === path.resolve(v);
if (!safeStr(r.version) || !r.version) process.exit(1);
if (!safeStr(r.treeDirName) || !/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(r.treeDirName) || r.treeDirName.includes("..")) process.exit(1);
if (r.preparedAt !== undefined && !safeStr(r.preparedAt)) process.exit(1);
if (!safeAbs(r.backupDir) || !safeAbs(r.profileDir)) process.exit(1);
if (path.dirname(r.backupDir) !== path.resolve(harness) || !/^\.backup-\d{8}-\d{6}(?:-\d+)?$/.test(path.basename(r.backupDir))) process.exit(1);
if (r.profileDir !== path.resolve(profile)) process.exit(1);
if (expVer && r.version !== expVer) process.exit(1);
if (expTree && r.treeDirName !== expTree) process.exit(1);
if (expVer && (r.preparedAt ?? "") !== expPrepared) process.exit(1);
if (!Array.isArray(r.files)) process.exit(1);
const profileFiles = ["cordis.patch.yml", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "settings.yaml"].map((file) => path.join(profile, file));
const homeFiles = ["settings.yaml", "cordis.patch.yml", "sync-local.yaml", "heavy-server-overlay.json"].map((file) => path.join(home, file));
const subtrees = [path.join(profile, "device-patches"), path.join(home, "pools")];
const lines = [`META\t${r.backupDir}\t${r.profileDir}`];
const seen = new Set();
for (const entry of r.files) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) process.exit(1);
  if (!safeAbs(entry.path) || seen.has(entry.path)) process.exit(1);
  seen.add(entry.path);
  if (typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(entry.sha256)) process.exit(1);
  if (entry.existed !== undefined && typeof entry.existed !== "boolean") process.exit(1);
  const existed = entry.existed === false ? "0" : "1";
  if (!profileFiles.includes(entry.path) && (existed === "0" || (!homeFiles.includes(entry.path) && !subtrees.some((dir) => entry.path.startsWith(dir + "/"))))) process.exit(1);
  lines.push(`FILE\t${existed}\t${entry.sha256}\t${entry.path}`);
}
process.stdout.write(`${lines.join("\n")}\n`);
' "$exp_ver" "$exp_tree" "$exp_prepared" "$PREFIX/harness" "$DSH_HOME" "$PROFILE_DIR" 2>/dev/null <<< "$record"
}

# Restore one regular file by same-directory rename, or unlink a prepare seed.
# Recheck identity and content after staging the copy. The update lock does not
# exclude editors: this check and the final rename/unlink are not a filesystem CAS.
restore_staged_file() { # live_path expected_hash existed backup_file
  "$NODE" -e '
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const [live, expected, existed, backup, home, harness] = process.argv.slice(1);
const stat = (file) => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const hash = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const read = (file) => {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`not a regular file: ${file}`);
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
};
const safeParent = (file, root) => {
  const parent = path.dirname(file);
  return fs.realpathSync(parent) === path.join(fs.realpathSync(root), path.relative(root, parent));
};
function restore() {
  const before = stat(live);
  if (!before && existed === "0") return "already absent";
  if (!before?.isFile() || !safeParent(live, home)) return "edited";
  const liveHash = hash(read(live));
  const backupStat = stat(backup);
  let source;
  if (existed === "1") {
    if (!backupStat?.isFile() || !safeParent(backup, harness)) return "missing backup";
    source = read(backup);
    if (liveHash === hash(source)) return "already restored";
  } else if (backupStat) {
    return "edited";
  }
  if (liveHash !== expected) return "edited";
  let tmp;
  try {
    if (source !== undefined) {
      tmp = fs.mkdtempSync(path.join(path.dirname(live), ".dsh-restore-"));
      fs.writeFileSync(path.join(tmp, "file"), source, { flag: "wx", mode: 0o600 });
      fs.chmodSync(path.join(tmp, "file"), Number(before.mode & 0o777n));
    }
    const after = stat(live);
    if (!after?.isFile() || !safeParent(live, home) || ["dev", "ino", "ctimeNs", "mtimeNs", "size"].some((key) => before[key] !== after[key]) || hash(read(live)) !== expected) return "edited";
    if (tmp) fs.renameSync(path.join(tmp, "file"), live);
    else fs.unlinkSync(live);
    return tmp ? "restored" : "removed";
  } finally {
    if (tmp) {
      fs.rmSync(path.join(tmp, "file"), { force: true });
      fs.rmdirSync(tmp);
    }
  }
}
process.stdout.write(restore());
' "$1" "$2" "$3" "$4" "$DSH_HOME" "$PREFIX/harness"
}

# Restore only files whose post-prepare hash is still current. Derived trees
# lack that witness and need manual reconciliation. Requires the update lock.
restore_staged_profile_backup() { # backup_record_path [admitted_contents]
  local record_path="$1" raw="${2:-}" parsed kind f1 f2 f3 backup_dir="" profile_dir=""
  local bfile outcome failed=0
  local -a recorded_entries=()
  if [ "${UPDATE_LOCK_OWNED:-0}" != 1 ]; then
    warn "rollback: refusing to restore staged profile backup without the update lock held"
    return 1
  fi
  if [ -z "$raw" ]; then
    [ -e "$record_path" ] || [ -L "$record_path" ] || return 0
    raw="$(read_staged_apply "$record_path")" || {
      warn "rollback: could not read staged backup record $record_path"
      return 1
    }
  fi
  parsed="$(validate_staged_apply_backup "$raw")" || {
    printf '%s: ERROR: staged backup record %s is malformed; refusing to restore\n' "$SCRIPT_NAME" "$record_path" >&2
    return 1
  }
  while IFS=$'\t' read -r kind f1 f2 f3; do
    case "$kind" in
      META)
        backup_dir="$f1"
        profile_dir="$f2"
        ;;
      FILE)
        recorded_entries+=("$f1"$'\t'"$f2"$'\t'"$f3")
        ;;
    esac
  done <<< "$parsed"
  [ -n "$backup_dir" ] && [ -n "$profile_dir" ] || {
    printf '%s: ERROR: staged backup record %s is malformed; refusing to restore\n' "$SCRIPT_NAME" "$record_path" >&2
    return 1
  }
  if [ ! -d "$backup_dir" ]; then
    warn "rollback: pre-prepare backup is missing at $backup_dir; cannot restore prepared profile changes automatically"
    failed=1
  else
    local entry existed expected_hash live_path
    for entry in ${recorded_entries[@]+"${recorded_entries[@]}"}; do
      IFS=$'\t' read -r existed expected_hash live_path <<< "$entry"
      bfile="$backup_dir/root/${live_path#/}"
      if ! outcome="$(restore_staged_file "$live_path" "$expected_hash" "$existed" "$bfile" 2>>"${LOG_FILE:-/dev/null}")"; then
        outcome="restore failed"
      fi
      case "$outcome" in
        edited) warn "rollback: keeping operator-modified $live_path (changed after prepare)";;
        'missing backup'|'restore failed') warn "rollback: could not restore $live_path from $bfile ($outcome)"; failed=1;;
        *) log "rollback: $live_path: $outcome";;
      esac
    done
  fi
  if [ -f "$profile_dir/package.json" ] || [ -d "$profile_dir/node_modules" ]; then
    warn "rollback: node_modules left untouched; to reconcile dependencies, run: (cd '$profile_dir' && pnpm install --prefer-offline --config.confirmModulesPurge=false)"
  fi
  if [ -f "$backup_dir/profile-tree/journal" ]; then
    restore_profile_tree "$backup_dir/profile-tree" || failed=1
  fi
  if ! grep -q '^packages/' "$backup_dir/profile-tree/journal" 2>/dev/null \
    && { [ -f "$profile_dir/build-plugins.sh" ] || [ -d "$profile_dir/packages" ]; }; then
    warn "rollback: plugin bundles left untouched; to rebuild them, run: (cd '$profile_dir' && bash '$profile_dir/build-plugins.sh' '$profile_dir')"
  fi

  [ "$failed" -eq 0 ]
}

# The version this invocation would target when that can be answered without
# downloading: the release-tag redirect for the default path, the source's
# package.json for a local --source. An empty answer means "unknown" and the
# full flow must run. Used only by prepare's same-version idempotency probe.
prepare_target_probe() {
  local tag=""
  if [ -n "$SOURCE" ]; then
    if [ -d "$SOURCE" ] && [ -f "$SOURCE/package.json" ]; then read_version "$SOURCE/package.json" 2>/dev/null || true; fi
    return 0
  fi
  tag="$(latest_release_tag 2>/dev/null || true)"
  [ -n "$tag" ] && printf '%s' "${tag#v}"
  return 0
}

# ── Engine run marker (attach/cancel contract) ──────────────────────────────
# The running installer is the sole writer of $PREFIX/harness/.update-run.json;
# `dsh update` (attach) and `dsh update --cancel` read it. Field set is the
# CLI/UI contract: runId, pid, mode (plain|prepare|apply|one-shot), step, steps,
# phase, startedAt, logPath, version, target. Phases: running → switching →
# applying → done, with failed/rolledback/cancelled terminal. A dead pid makes
# the marker stale: it never blocks anything, and the next run replaces it
# (a stale `phase` still names what the last run did). DSH_UPDATE_MODE=one-shot
# lets a launcher label the no-flag rung explicitly.
RUN_MARKER_ACTIVE=0
RUN_MARKER_TERMINAL=""
RUN_MARKER_SIGNALLED=0
RUN_MARKER_PHASE="running"
RUN_MARKER_ID=""
RUN_MARKER_MODE=""
RUN_MARKER_STARTED_AT=""
RUN_MARKER_TARGET=""

run_marker_path() { printf '%s/harness/.update-run.json' "$PREFIX"; }

# The live run marker shares the `.update-*` scratch prefix, so every sweep
# that would otherwise scrape `.update-*` must skip it (it is the runner's
# state; removing it mid-run breaks attach and cancel).
is_run_marker_path() { # path -> 0 when this is the run marker (or its temp)
  case "$(basename "$1")" in .update-run.json|.update-run.json.tmp.*) return 0;; esac
  return 1
}

run_marker_write() { # phase
  local phase="$1" file tmp
  file="$(run_marker_path)"
  RUN_MARKER_PHASE="$phase"
  case "$phase" in done|failed|rolledback|cancelled) RUN_MARKER_TERMINAL="$phase";; esac
  mkdir -p "$PREFIX/harness" 2>/dev/null || return 0
  tmp="$file.tmp.$$"
  {
    printf '{\n'
    printf '  "runId": "%s",\n' "$(json_escape "$RUN_MARKER_ID")"
    printf '  "pid": %s,\n' "$$"
    printf '  "mode": "%s",\n' "$(json_escape "$RUN_MARKER_MODE")"
    printf '  "step": %s,\n' "${STEP_NO:-0}"
    printf '  "steps": %s,\n' "${STEP_TOTAL:-0}"
    printf '  "phase": "%s",\n' "$phase"
    printf '  "startedAt": "%s",\n' "$RUN_MARKER_STARTED_AT"
    printf '  "logPath": "%s",\n' "$(json_escape "${LOG_FILE:-$PREFIX/logs/install.log}")"
    printf '  "version": "%s",\n' "$(json_escape "${VERSION:-}")"
    printf '  "target": "%s"\n' "$(json_escape "${RUN_MARKER_TARGET:-${VERSION:-}}")"
    printf '}\n'
  } > "$tmp" 2>/dev/null && mv "$tmp" "$file" 2>/dev/null || rm -f "$tmp" 2>/dev/null
  return 0
}

run_marker_init() { # mode
  RUN_MARKER_MODE="${1:-plain}"
  RUN_MARKER_ID="$(date +%s)-$$"
  RUN_MARKER_STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  RUN_MARKER_TARGET=""
  RUN_MARKER_PHASE="running"
  RUN_MARKER_TERMINAL=""
  RUN_MARKER_SIGNALLED=0
  RUN_MARKER_ACTIVE=1
  run_marker_write running
  log "run marker: $(run_marker_path) (runId $RUN_MARKER_ID, mode $RUN_MARKER_MODE, pid $$)"
}

run_marker_phase() { # phase
  [ "${RUN_MARKER_ACTIVE:-0}" = 1 ] || return 0
  run_marker_write "$1"
}

# The EXIT-trap hook: a terminal phase is written once, from the real exit
# status, unless the run already finished one (rollback writes rolledback
# before exiting 1). SIGTERM/SIGINT exits carry RUN_MARKER_SIGNALLED and read
# as cancelled.
run_marker_exit_hook() { # exit status
  local rc="$1" phase
  [ "${RUN_MARKER_ACTIVE:-0}" = 1 ] || return 0
  if [ -n "${RUN_MARKER_TERMINAL:-}" ]; then RUN_MARKER_ACTIVE=0; return 0; fi
  case "$rc" in 0) phase=done;; *) phase=failed;; esac
  [ "${RUN_MARKER_SIGNALLED:-0}" = 1 ] && phase=cancelled
  run_marker_write "$phase"
  RUN_MARKER_ACTIVE=0
  return 0
}

# The external launcher (the plugin's update wrapper) may run this engine
# inside a launchd job whose KeepAlive would relaunch it after the run ends
# (DSH_UPDATE_JOB_LABEL names that job, com.dsh.update.<runId>). Removing the
# job would SIGTERM its processes — this engine included — so the removal
# runs detached, one second after the EXIT trap's own cleanup has finished,
# and stays best-effort: darwin only, empty label is a no-op, and a failure
# can neither block the exit nor change its status.
release_update_job_at_exit() {
  local label="${DSH_UPDATE_JOB_LABEL:-}"
  [ -n "$label" ] || return 0
  [ "$(uname -s 2>/dev/null)" = "Darwin" ] || return 0
  ( sleep 1; launchctl remove "$label" ) >/dev/null 2>&1 &
  return 0
}

# Read one marker field without assuming Node is resolved yet (attach must work
# before resolve_node). Quoted strings first, then bare numbers.# A run pid is live only while it can still make progress: a zombie/defunct
# process (its parent never reaped it) holds no locks and writes nothing, so
# attach/cancel must treat it as gone.
pid_live() { # pid -> 0 when the process exists and is not a zombie
  local pid="$1" stat=""
  kill -0 "$pid" 2>/dev/null || return 1
  stat="$(ps -o stat= -p "$pid" 2>/dev/null | tr -d '[:space:]')"
  case "$stat" in Z*) return 1;; esac
  return 0
}

marker_field() { # file key
  local file="$1" key="$2" v
  if [ -n "${NODE:-}" ] && [ -x "$NODE" ]; then
    if v="$("$NODE" -e 'const fs=require("fs");try{const o=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const x=o[process.argv[2]];process.stdout.write(x===undefined||x===null?"":String(x))}catch{process.exit(1)}' "$file" "$key" 2>/dev/null)"; then
      printf '%s' "$v"; return 0
    fi
  fi
  v="$(sed -n "s/.*\"$key\": *\"\([^\"]*\)\".*/\1/p" "$file" 2>/dev/null | head -n 1)"
  if [ -z "$v" ]; then
    v="$(sed -n "s/.*\"$key\": *\([0-9][0-9]*\).*/\1/p" "$file" 2>/dev/null | head -n 1)"
  fi
  printf '%s' "$v"
}

# SIGINT/SIGTERM handling while the update lock is held. Before the switch a
# signalled exit carries RUN_MARKER_SIGNALLED (the EXIT trap writes the
# terminal phase as `cancelled`). Once `switching` is written the
# switch→self-check→rollback window is the protected failure path, so the
# signal is deferred: interrupting it cannot leave a consistent install, and
# `dsh update --cancel` refuses there for the same reason.
update_signal_exit() { # exit code
  local phase=""
  if [ "${RUN_MARKER_ACTIVE:-0}" = 1 ]; then
    phase="$(marker_field "$(run_marker_path)" phase)"
    case "$phase" in
      switching|applying)
        warn "ignoring the interrupt: the update is past the switch (phase $phase); a failure rolls back automatically"
        return 0
        ;;
    esac
  fi
  RUN_MARKER_SIGNALLED=1
  exit "$1"
}

# Newest mtime among the readable files, epoch seconds, or empty when none is
# readable (no evidence must never read as stalled). GNU stat first, then the
# BSD/macOS form.
file_newest_mtime() { # file...
  local f m newest=""
  for f in "$@"; do
    [ -f "$f" ] || continue
    m="$(stat -c %Y "$f" 2>/dev/null || stat -f %m "$f" 2>/dev/null || true)"
    case "$m" in ''|*[!0-9]*) continue;; esac
    if [ -z "$newest" ] || [ "$m" -gt "$newest" ]; then newest="$m"; fi
  done
  [ -n "$newest" ] || return 0
  printf '%s' "$newest"
}

# How long ago the run marker or its log last moved, in seconds; empty when
# neither is readable (no evidence). Mirrors the plugin's marker/log progress
# age (`marker.ts` `markerProgressAge`).
marker_progress_age_seconds() { # marker
  local marker="$1" log newest now
  log="$(marker_field "$marker" logPath)"
  newest="$(file_newest_mtime "$marker" ${log:+"$log"})"
  [ -n "$newest" ] || return 0
  now="$(date +%s)"
  [ "$now" -ge "$newest" ] || { printf '0'; return 0; }
  printf '%s' "$((now - newest))"
}

# The plugin's stall window (`marker.ts` RUN_STALE_WINDOW_MS, 5 min): a marker
# whose pid is live but whose files stopped moving this long ago names a
# recycled pid, not a running update.
RUN_STALE_WINDOW_SECONDS="${DSH_UPDATE_STALE_WINDOW:-300}"

# A recorded run pid is live only while the run is also progressing: the pid
# must be live and non-zombie, and the marker/log must have moved inside
# RUN_STALE_WINDOW_SECONDS. Missing evidence keeps the pid-only behavior
# (never act on absent evidence).
update_marker_progressing() { # marker pid -> 0 when live and progressing
  local marker="$1" pid="$2" age
  pid_live "$pid" || return 1
  age="$(marker_progress_age_seconds "$marker")"
  [ -n "$age" ] || return 0
  [ "$age" -le "$RUN_STALE_WINDOW_SECONDS" ] || return 1
  return 0
}

# Canonical numbered-step labels for attach rendering (do_update's 1..9).
update_step_label() { # n
  case "$1" in
    1) printf 'environment';; 2) printf 'source';; 3) printf 'pnpm';;
    4) printf 'dependencies and build';; 5) printf 'transport';; 6) printf 'profile';;
    7) printf 'home, dependencies and migrations';; 8) printf 'switch, service and backfill';;
    9) printf 'self-check';; *) printf 'working';;
  esac
}

# The source request for this update invocation. A `source` recorded in
# install-state.json is history, not a standing request: prebuilt-only updates
# never build from it. Only an explicit --source (or a non-empty SOURCE in this
# process) selects the source path; the recorded value is named once so the
# operator knows why the release is being installed instead.
load_update_source() { # state_file -> sets SOURCE (empty) and RECORDED_SOURCE_IGNORED
  local state="$1" recorded=""
  [ -n "${SOURCE:-}" ] && return 0
  recorded="$(json_field "$state" source 2>/dev/null || true)"
  if [ -n "$recorded" ]; then RECORDED_SOURCE_IGNORED="$recorded"; fi
  SOURCE=""
  return 0
}

# Name the ignored recorded source once the update log exists (dry runs never
# open one), so the operator sees why the published release is being used.
report_ignored_source() {
  [ -n "${RECORDED_SOURCE_IGNORED:-}" ] || return 0
  log "recorded source '$RECORDED_SOURCE_IGNORED' is not reused: source builds require an explicit --source on this run; using the published release path"
}

do_update() {
  local state="$PREFIX/harness/install-state.json" current backup late_backup rc recorded_home recorded_bin installed_version deferred_restart transport_engine
  local target_is_current=0 staged_file profile_file
  local -a absent_profile_files=()
  STEP_TOTAL=9
  [ -f "$state" ] || die "no install state at $state; run the installer first"
  acquire_update_lock
  if [ "$DRY_RUN" != 1 ]; then refuse_interrupted_staged_rollback; fi
  detect_os_arch
  print_banner "System Updater"
  # Marker for attach/cancel; --dry-run writes nothing, so it never marks.
  if [ "${DRY_RUN:-0}" != 1 ]; then
    if [ "$UPDATE_PREPARE" = 1 ]; then
      run_marker_init prepare
    elif [ "$UPDATE_APPLY" = 1 ]; then
      run_marker_init apply
    else
      case "${DSH_UPDATE_MODE:-}" in
        plain|one-shot) run_marker_init "$DSH_UPDATE_MODE";;
        *) run_marker_init plain;;
      esac
    fi
  fi
  step "environment: existing install under $PREFIX"
  if [ "$DRY_RUN" = 1 ]; then
    # A dry run writes nothing, so it cannot fetch the migrated runtime. It may
    # still use an older Node to read release metadata; the report diff below
    # names the runtime upgrade a real run would perform.
    if ! resolve_node 0 >/dev/null 2>&1; then
      NODE="$(command -v node 2>/dev/null || true)"
      [ -n "$NODE" ] || die "no Node.js runtime found for the dry run"
      NODE_ORIGIN="PATH (below floor; dry run only)"
      warn "dry run: $("$NODE" --version 2>/dev/null) is below the supported floor; a real update would install Node v$DSH_NODE_VERSION first"
    fi
  else
    # Node-22 -> Node-24 migration: install/refresh the installer-managed
    # runtime BEFORE any harness or profile step. The generated unit uses
    # <prefix>/runtime/node/current, which this re-links.
    ensure_managed_runtime || true
    resolve_node 0 || die "no usable Node.js matching ${DSH_MIN_NODE_VERSION} (^24.22.3 || >=26.13.1) found for the update"
  fi
  if [ -z "$CHANNEL" ]; then CHANNEL="$(json_field "$state" channel)"; [ -n "$CHANNEL" ] || CHANNEL=stable; fi
  case "$CHANNEL" in stable|beta) :;; *) die "unknown channel in $state: $CHANNEL (expected stable|beta)";; esac
  if [ -z "$SOURCE" ]; then load_update_source "$state"; fi
  if [ -z "$REF" ]; then REF="$(json_field "$state" ref)"; fi
  if [ -z "$PROFILE" ]; then PROFILE="$(json_field "$state" profile)"; [ -n "$PROFILE" ] || PROFILE=web; fi
  if [ -z "$PROFILE_SOURCE" ]; then PROFILE_SOURCE="$(json_field "$state" profileSource)"; fi
  if [ -z "$PROFILE_REF" ] && [ "$PROFILE_REF_EXPLICIT" != 1 ]; then PROFILE_REF="$(json_field "$state" profileRef)"; fi
  if [ "$(json_field "$state" profileRefDerived)" = "true" ]; then PROFILE_REF_DERIVED=1; fi
  apply_profile_ref_default 1
  # The recorded bin dir is authoritative for an update; this invocation's
  # --bin-dir is the only override. BIN_DIR already holds the default here, so
  # the explicit flag is what distinguishes an override.
  if [ "$BIN_DIR_EXPLICIT" = 0 ]; then
    recorded_bin="$(json_field "$state" binDir)"
    [ -n "$recorded_bin" ] && BIN_DIR="$recorded_bin"
  fi
  if [ -z "$SERVICE_UNIT" ]; then SERVICE_UNIT="$(json_field "$state" serviceUnit)"; fi
  # --no-service is sticky: an install that declined the service must not gain
  # one on a later update. An explicit --no-service on this run always wins.
  if [ "$SERVICE_INSTALL_EXPLICIT" = 0 ] && [ "$(json_field "$state" serviceInstall)" = "false" ]; then
    SERVICE_INSTALL=0
    log "service: install disabled by the recorded --no-service setting"
  fi
  resolve_home
  # The state file records the home this install was seeded with; updating a
  # different home would migrate/seed the wrong tree. Any mismatch is fatal
  # before a single write, with the exact remedy.
  recorded_home="$(json_field "$state" dshHome)"
  if [ -n "$recorded_home" ] && [ "$recorded_home" != "$DSH_HOME" ]; then
    die "DSH_HOME mismatch: $state records dshHome='$recorded_home' but this invocation resolves DSH_HOME='$DSH_HOME'. Nothing was changed. Remedy: export DSH_HOME='$recorded_home' and re-run (or: DSH_HOME='$recorded_home' dsh update). To deliberately move the home, re-run the installer with --dsh-home '$DSH_HOME' --prefix '$PREFIX'."
  fi
  # Identity is resolved once, from the current symlink (the truth), and every
  # other source is cross-checked against it. A split (a stale marker inside
  # the active tree) is healed to the symlink identity before planning; the
  # dry run only reports it, because dry runs write nothing.
  installed_identity_resolve || die "cannot find the active version under $PREFIX/harness (current='$(readlink "$PREFIX/harness/current" 2>/dev/null || true)')"
  current="$INSTALLED_LINK_DIR"
  [ -n "$current" ] && [ -d "$PREFIX/harness/$current" ] || die "cannot find the active version under $PREFIX/harness (current='$current')"
  # Apply must not let identity healing turn evidence of an interrupted switch
  # into a normal starting point. A staged target cannot be its own predecessor.
  if [ "$UPDATE_APPLY" = 1 ]; then
    do_apply_staged "$current"
    return $?
  fi
  if [ "$DRY_RUN" != 1 ] && [ "$(json_field "$(staged_apply_path)" treeDirName 2>/dev/null || true)" = "$current" ]; then
    refuse_current_staged_apply "$current"
  fi
  if [ -n "$INSTALLED_MISMATCH" ]; then
    if [ "$DRY_RUN" = 1 ]; then
      warn "identity mismatch (dry run; nothing was changed): ${INSTALLED_MISMATCH%; }"
      warn "re-run without --dry-run to self-heal it from the current symlink ($current)"
    else
      installed_identity_heal
    fi
  fi
  PREV_VERSION="$current"
  # The release identity for comparison: the symlink directory in base form
  # (a rolling source rebuild appends -<short-sha>; the marker records the
  # base there). The commit is the tree's own, with an inconsistent marker's
  # poisoned commit ignored in favour of the tree build env and the state.
  installed_version="$INSTALLED_VERSION"
  INSTALLED_COMMIT="$INSTALLED_COMMIT"
  update_request_flags_apply
  if [ "$DRY_RUN" = 1 ]; then
    local target_value="" dry_target_commit="" dry_release_tag=""
    if [ -z "$SOURCE" ]; then
      dry_release_tag="$(latest_release_tag 2>/dev/null || true)"
      if [ -n "$dry_release_tag" ]; then
        target_value="${dry_release_tag#v}"
        say "  source:   newest published release $dry_release_tag (prebuilt)"
      else
        say "  source:   no published release on the $CHANNEL channel (an update would stop; pass --source to build explicitly)"
      fi
    elif [ -d "$SOURCE" ]; then
      target_value="$("$NODE" -e 'const fs=require("fs");const p=JSON.parse(fs.readFileSync(process.argv[1]+"/package.json","utf8"));process.stdout.write(String(p.version||""))' "$SOURCE" 2>/dev/null || true)"
      say "  source:   $SOURCE (version ${target_value:-unknown})"
    else
      say "  source:   $SOURCE"
    fi
    if [ -n "$SOURCE" ] && [ -d "$SOURCE/.git" ]; then
      dry_target_commit="$(git -C "$SOURCE" rev-parse HEAD 2>/dev/null || true)"
    elif [ -z "$SOURCE" ] && [ -n "$dry_release_tag" ]; then
      dry_target_commit="$(resolve_target_commit "$dry_release_tag" "$DSH_GITHUB_URL")"
    fi
    case "$dry_target_commit" in *[!0-9a-fA-F]*|'') dry_target_commit="";; esac
    say "dsh update dry run (no writes)"
    say "  active:   $current ($CHANNEL channel)"
    [ -n "$installed_version" ] && [ "$installed_version" != "$current" ] && say "  version:  $installed_version"
    [ -n "$INSTALLED_COMMIT" ] && say "  built:    $INSTALLED_COMMIT"
    if [ -n "$dry_target_commit" ]; then
      if commit_same "$dry_target_commit" "$INSTALLED_COMMIT"; then
        say "  commit:   $dry_target_commit (already built)"
      elif [ -n "$dry_release_tag" ] && [ -z "$SOURCE" ]; then
        say "  commit:   $dry_target_commit (release $dry_release_tag; prebuilt, no source rebuild)"
      else
        say "  commit:   $dry_target_commit (newer than the installed build; an explicit source build resolves ${target_value:-<version>})"
      fi
    fi
    [ -n "$target_value" ] && say "  target:   $target_value"
    if [ -n "$PROFILE_SOURCE" ]; then say "  profile:  $PROFILE (source: $PROFILE_SOURCE${PROFILE_REF:+, ref: $PROFILE_REF})"; else say "  profile:  $PROFILE (no recorded source)"; fi
    say "  steps:    fetch -> install+build -> profile refresh+deps -> migrations -> switch current -> service restart ($([ -n "$SERVICE_UNIT" ] && printf '%s' "$SERVICE_UNIT" || printf 'none recorded')) -> backfill -> self-check"
    say "  rollback: current link + user-file backups would be restored on failure"
    # Manifest-based inspection of the newest release (read-only). Skipped for
    # source builds, which have no release manifest baseline; the module names
    # its own missing inputs (no release, no target manifest, no baseline)
    # rather than guessing.
    if [ -n "$SOURCE" ]; then
      say "  inspection: skipped (a source build has no release manifest baseline)"
      DRY_INSPECTION_JSON='{"available": false, "note": "source build; no release manifest baseline"}'
    else
      local inspect_tag="" inspect_json="" inspect_api=""
      inspect_tag="$(latest_release_tag)"
      if [ -z "$inspect_tag" ]; then
        say "  inspection: skipped (no published release is reachable)"
        DRY_INSPECTION_JSON='{"available": false, "note": "no published release reachable"}'
      else
        case "$DSH_GITHUB_URL" in
          https://github.com/*) inspect_api="https://api.github.com";;
          *) inspect_api="$DSH_GITHUB_URL/api/v3";;
        esac
        local -a inspect_args=(
          --platform "$OS-$ARCH"
          --repo "$DSH_GITHUB_REPO"
          --base-url "$DSH_GITHUB_URL"
          --api-url "$inspect_api"
          --tag "$inspect_tag"
          --channel "$CHANNEL"
          --tree "$PREFIX/harness/$current"
          --pins "$DSH_HOME/update/pins.yaml"
          --tombstones "$DSH_HOME/update/tombstones.txt"
          --tombstones "$DSH_HOME/update/tombstones.yaml"
          --limit 40
        )
        [ -n "$installed_version" ] && inspect_args+=(--from "$installed_version")
        if [ "$JSON_OUT" = 1 ]; then
          inspect_args+=(--json)
          if inspect_json="$(update_inspect_run "${inspect_args[@]}")" && [ -n "$inspect_json" ]; then
            case "$inspect_json" in
              '{'*) DRY_INSPECTION_JSON="$inspect_json";;
              *) DRY_INSPECTION_JSON='{"available": false, "note": "inspection output was not JSON"}';;
            esac
          else
            DRY_INSPECTION_JSON='{"available": false, "note": "inspection module unavailable"}'
          fi
        elif ! update_inspect_run "${inspect_args[@]}"; then
          say "  inspection: unavailable (could not fetch the inspection module; check the network and retry)"
        fi
      fi
    fi
    emit_json update 1
    return 0
  fi
  # A second --prepare for the version already staged must not redo the work.
  # The cheap target probe mirrors the flow's first move (the release-tag
  # redirect for the default path; the source's package.json for a local
  # source). Every other state — a newer target, a changed channel, a missing
  # or incomplete staged tree — falls through to the full flow below, which
  # replaces the staged record.
  if [ "$UPDATE_PREPARE" = 1 ]; then
    local staged_version staged_dir staged_channel staged_prepared probe
    staged_file="$(staged_apply_path)"
    if [ -f "$staged_file" ]; then
      staged_version="$(json_field "$staged_file" version 2>/dev/null || true)"
      staged_dir="$(json_field "$staged_file" treeDirName 2>/dev/null || true)"
      staged_channel="$(json_field "$staged_file" channel 2>/dev/null || true)"
      staged_prepared="$(json_field "$staged_file" preparedAt 2>/dev/null || true)"
      probe="$(prepare_target_probe)"
      if [ -n "$staged_version" ] && [ "$staged_version" = "$probe" ] && [ "$staged_channel" = "$CHANNEL" ] \
        && staged_tree_complete "$staged_dir" \
        && staged_backup_ready "$(staged_apply_backup_path)" "$staged_version" "$staged_dir" "$staged_prepared"; then
        VERSION="$staged_version"
        say "dsh update prepared: $staged_version is already staged ($PREFIX/harness/$staged_dir); nothing to redo"
        emit_json update-prepared 1
        return 0
      fi
    fi
  fi
  # Without this, every run_logged call in update mode redirects to an empty
  # path and fails. After the dry-run return, so --dry-run opens no log file.
  init_log_file
  report_ignored_source
  sudo_trap
  # Disk hygiene before fetching: failed trees are never keep-eligible, so
  # reclaim them before the new tree needs the space.
  prune_failed_versions
  # One-time experimental-updater residue sweep (default path only; the lock
  # is held, the incoming staging is untouched).
  sweep_experimental_residue
  log "update: active $current on the $CHANNEL channel"
  # Ladder selection first: the read-only planner names the rung before any
  # artifact download (the apply path shares the dry-run planner's decision).
  delta_plan_init "$installed_version"
  step "source: ${SOURCE:-$CHANNEL channel archive}"
  if [ "$DELTA_UP_TO_DATE" = 1 ] || [ "$DELTA_MODE" = "delta" ]; then
    # A delta rung (or an already-current target) needs no full-tree download:
    # the target version is the release tag and the tree is assembled from the
    # active tree plus the verified diff chain.
    VERSION="$DELTA_TARGET_VERSION"
    PREBUILT=1
    TREE_DIR_NAME="$current"
    if [ "$DELTA_MODE" = "delta" ]; then
      TREE_DIR_NAME="$VERSION"
      log "delta: target $VERSION via rung $DELTA_RUNG (no full-tarball download)"
    else
      log "delta: already up to date at $VERSION; no download"
    fi
  else
    # Default flow: one cheap release-tag redirect decides "already current"
    # before any 300 MB download (the full tarball is otherwise fetched and
    # then discarded by the no-op check below). The comparison is against the
    # newest PUBLISHED release, never the channel head: a head that moved past
    # the same release must not offer an update loop.
    local quick_current=0 quick_tag=""
    if [ -z "$SOURCE" ] && [ "$FORCE" != 1 ]; then
      quick_tag="$(latest_release_is_installed "$installed_version")"
      [ -n "$quick_tag" ] && quick_current=1
    fi
    if [ "$quick_current" = 1 ]; then
      VERSION="$installed_version"
      PREBUILT=1
      TREE_DIR_NAME="$current"
      log "already up to date at $VERSION; no download"
    else
      prepare_source
      resolve_target_for_source
      if [ "${PREBUILT:-0}" = 1 ]; then
        log "update target: $VERSION (prebuilt release${RELEASE_COMMIT:+; commit ${RELEASE_COMMIT}})"
      else
        log "update target: $VERSION${TARGET_COMMIT:+ (commit $TARGET_COMMIT)}"
      fi
      # A complete tree found by prepare_source for this exact commit is reused
      # as-is: resetting the name to $VERSION (or later to <version>-<short>) would
      # point install_tree at a directory that does not exist while $STAGED is empty
      # (nothing to extract), failing the update with a tar open error.
      if [ -n "${REUSED_TREE_DIR:-}" ]; then
        TREE_DIR_NAME="$REUSED_TREE_DIR"
      else
        TREE_DIR_NAME="$VERSION"
      fi
    fi
  fi

  # A prebuilt release carries a unique version, so version equality alone is
  # "up to date" even when the channel branch moved after the release was
  # published. A source-archive target keeps the old rule: the base version can
  # repeat on a rolling channel, so the recorded commit decides. An
  # unresolvable target (no git, no network) keeps the version-only behavior.
  if [ "$VERSION" = "$installed_version" ] \
    && { [ "${PREBUILT:-0}" = 1 ] || [ -z "$TARGET_COMMIT" ] || commit_same "$TARGET_COMMIT" "$INSTALLED_COMMIT"; }; then
    target_is_current=1
  fi
  if [ "$target_is_current" = 1 ] && [ "$FORCE" != 1 ] \
    && { [ "$UPDATE_PREPARE" = 1 ] || [ -f "$(staged_apply_path)" ]; }; then
    say "dsh is already up to date: $VERSION ($CHANNEL channel)"
    emit_json noop 1
    return 0
  fi
  if [ "$target_is_current" = 1 ] && [ "$FORCE" != 1 ]; then
    # The no-op path self-checks the ACTIVE tree, whose directory may carry a
    # short-SHA suffix after an earlier rolling rebuild.
    HARNESS="$PREFIX/harness/$current"
    if [ -z "$PNPM" ] && [ -x "$PREFIX/bin/pnpm" ]; then PNPM="$PREFIX/bin/pnpm"; fi
    log "already up to date at $VERSION; nothing to fetch/build"
    if [ -n "$STAGED" ]; then rm -rf "$STAGED"; STAGED=""; fi
    step "pnpm: present (nothing to rebuild)"
    step "dependencies and build: already up to date at $VERSION"
    if [ "${DSH_DELTA:-0}" = 1 ]; then
      step "delta transport: nothing to do — already at $VERSION"
    else
      step "transport: up to date — nothing to do ($VERSION)"
    fi
    step "profile: $PROFILE (refresh)"
    substep_info "refreshing profile: fetch → copy → merges → pairings"
    # The refresh merges the profile patch and package.json; arm the same
    # pre-switch restore the full path uses so a failed self-check cannot
    # leave mutated user files behind.
    backup="$PREFIX/harness/.backup-$(date +%Y%m%d-%H%M%S)"
    mkdir -p "$backup" 2>/dev/null || warn "could not create backup dir $backup"
    backup_user_files "$backup"
    PRE_SWITCH_RESTORE="$backup"
    profile_tree_begin "$backup"
    prepare_profile
    step "home: seeding $DSH_HOME and profile dependencies"
    seed_home
    if ! profile_refresh; then
      warn "profile refresh failed; $VERSION remains active"
      restore_pre_switch "$backup" "the profile refresh"
      write_diagnostics profile-failed
      emit_json noop 0
      exit 1
    fi
    ensure_service
    step "switch, service and backfill: $VERSION already active"
    substep_info "switch: nothing to switch — $VERSION is already current"
    step "self-check"
    substep_info "self-check: CLI version/help, profile smoke, error audit"
    if ! selfcheck; then
      warn "self-check of the active tree failed"
      restore_pre_switch "$backup" "already up to date self-check"
      emit_json noop 0
      exit 1
    fi
    PRE_SWITCH_RESTORE=""
    substep_ok "self-check passed"
    # Regenerate the shim even when no new tree was built: a shim fix in the
    # installer must reach an already-current install through `dsh update`.
    write_shim || warn "could not refresh the dsh shim in $BIN_DIR"
    write_peer_cli || warn "could not refresh the peer CLI in $BIN_DIR"
    if [ "$WRITE_RC" = 1 ]; then write_rc; fi
    if [ "${DSH_DELTA:-0}" != 1 ]; then
      substep_info "health: post-update proof (identity, service, profile, shim)"
      if ! health_proof_robust; then
        if [ "$HEALTH_SERVICE_ONLY" = 1 ]; then
          # Nothing was switched on this path; restoring user files cannot fix
          # a service. Report and exit; the next run re-probes.
          warn "post-update health proof failed (service only); no files restored — inspect the service (dsh doctor) and retry"
        else
          warn "post-update health proof failed; restoring the pristine snapshot"
          restore_pre_switch "$backup" "health proof"
        fi
        emit_json noop 0
        exit 1
      fi
    fi
    prune_update_artifacts
    if [ "${DSH_DELTA:-0}" != 1 ]; then sweep_old_tree_backups; fi
    say "dsh is already up to date: $VERSION ($CHANNEL channel)"
    emit_json noop 1
    return 0
  fi
  # A source build of the base version must not land on an existing directory
  # that holds a different build of the same base (the pre-release tree, or an
  # earlier rolling build): the fresh tree gets the identity name
  # `<version>+g<short commit>`. The existing tree's own recorded commit
  # decides, not the active release.
  if [ -z "${REUSED_TREE_DIR:-}" ] && [ "${PREBUILT:-0}" != 1 ] && [ -n "$TARGET_COMMIT" ] \
    && [ -f "$PREFIX/harness/$VERSION/.dsh-install-complete" ] \
    && ! commit_same "$TARGET_COMMIT" "$(installed_tree_commit "$PREFIX/harness/$VERSION")"; then
    local short
    short="$(printf '%s' "$TARGET_COMMIT" | cut -c1-7)"
    TREE_DIR_NAME="$(source_identity_tree_name "$VERSION")"
    log "existing $VERSION tree records $(installed_tree_commit "$PREFIX/harness/$VERSION") -> target $short; building into $TREE_DIR_NAME"
  fi
  HARNESS="$PREFIX/harness/$TREE_DIR_NAME"
  if [ "$UPDATE_PREPARE" = 1 ] && [ "$TREE_DIR_NAME" = "$current" ]; then
    die "dsh update --prepare: cannot stage a replacement of the active tree $current"
  fi
  # A source-archive fallback resolves the tree's base version
  # (`0.1.7-enpoi.2`), which sorts below an installed release of the same line
  # (`0.1.7-enpoi.2.42`) because the release adds prerelease identifiers. That
  # is the same build line, not a downgrade; --no-prebuilt and a release whose
  # platform asset is missing both land here, as does the identity of an
  # installed source build (`0.1.7-enpoi.2+gbb12abc`). A base that is genuinely
  # older (different core or RC marker) still refuses.
  if ver_lt "$VERSION" "$installed_version" && [ "$FORCE_DOWNGRADE" != 1 ]; then
    case "$installed_version" in
      "$VERSION".*|"$VERSION"+*) log "target $VERSION is the same build line as installed $installed_version; not a downgrade";;
      *) die "refusing to downgrade from ${installed_version:-$current} to $VERSION without --force-downgrade";;
    esac
  fi

  step "pnpm: corepack"
  ensure_update_pnpm
  backup="$PREFIX/harness/.backup-$(date +%Y%m%d-%H%M%S)"
  [ -e "$backup" ] && backup="$backup-$$"
  mkdir -p "$backup" 2>/dev/null || warn "could not create backup dir $backup"
  if [ "$UPDATE_PREPARE" = 1 ]; then
    for profile_file in cordis.patch.yml package.json pnpm-lock.yaml pnpm-workspace.yaml settings.yaml; do
      if [ ! -e "$PROFILE_DIR/$profile_file" ] && [ ! -L "$PROFILE_DIR/$profile_file" ]; then
        absent_profile_files+=("$profile_file")
      fi
    done
  fi
  backup_user_files "$backup"
  # Arming this makes the EXIT trap restore the pristine snapshot if a die()
  # path exits before the switch; the explicit calls below disarm it.
  PRE_SWITCH_RESTORE="$backup"
  profile_tree_begin "$backup"
  log "user-file backups: $backup"

  # Every path prints the same nine numbered phases. The engine is resolved
  # before the transport header so the label names what will actually run;
  # fallbacks inside the transport print un-numbered banners (step count stays
  # 1..9).
  transport_engine=""
  if [ "$DELTA_MODE" = "delta" ]; then
    transport_engine="$(update_engine_bundle "$PREFIX/harness/$current" 2>/dev/null || true)"
  elif [ "${DSH_DELTA:-0}" = 1 ] && [ "${PREBUILT:-0}" = 1 ] && [ -z "${REUSED_TREE_DIR:-}" ]; then
    transport_engine="$(update_engine_bundle "$PREFIX/harness/$current" "${STAGED:-}" 2>/dev/null || true)"
  fi
  if [ "$DELTA_MODE" = "delta" ]; then
    step "dependencies and build: delta update (no local build)"
    step "delta transport (rung $DELTA_RUNG, $(grep -c . "$DELTA_CHAIN_FILE" 2>/dev/null || printf '0') artifact(s))"
  elif [ "${PREBUILT:-0}" = 1 ] && [ -z "${REUSED_TREE_DIR:-}" ]; then
    step "dependencies and build: prebuilt release (no local build)"
    if [ "${DSH_DELTA:-0}" = 1 ] && [ -n "$transport_engine" ]; then
      step "full release apply (preservation engine)"
    else
      step "transport: full prebuilt install (unpack + atomic switch)"
    fi
  else
    step "dependencies and build (this takes a few minutes)"
    step "transport: source build install (legacy path; no release manifests)"
  fi
  # A replacement prepare must not leave the old stage admissible if it dies
  # while installing or changing the live profile.
  staged_file="$(staged_apply_path)"
  if [ -e "$staged_file" ] || [ -L "$staged_file" ] || [ "$UPDATE_PREPARE" = 1 ]; then
    rm -f "$staged_file" "$(staged_apply_backup_path)" || die "could not discard the superseded staged apply records"
  fi
  # Three ways to produce the new tree, in order of preference:
  #   1. delta rungs 1-2: the verified diff chain applied over a staging seed;
  #   2. full tarball through the preservation engine (rung 3 and delta
  #      fallback), so the preservation net covers every prebuilt update;
  #   3. the legacy install_tree when no engine/manifests are available.
  update_tree_ok=0
  if [ "$DELTA_MODE" = "delta" ]; then
    delta_apply_delta "$backup"
    delta_rc=$?
    case "$delta_rc" in
      0) update_tree_ok=1;;
      3) exit 1;;
      *)
        if [ "$delta_rc" = 2 ]; then
          log "delta: continuing with the full release"
        else
          warn "delta: apply failed (exit $delta_rc); retrying with the full release"
        fi
        # A killed/failed delta attempt can leave a multi-GB partial staging;
        # the full path re-seeds idempotently, so discard it first.
        if [ -e "$DELTA_STAGING_DIR" ] || [ -e "$DELTA_STAGING_DIR.journal.json" ]; then
          log "delta: discarding the partial staging before the full fallback"
          delta_discard_staging
        fi
        if ! delta_prepare_full_fallback; then
          warn "could not fetch the full release; no changes were made to \$DSH_HOME"
          restore_pre_switch "$backup" "the build"
          write_diagnostics install-failed
          emit_json update 0
          exit 1
        fi
        ;;
    esac
  fi
  if [ "$update_tree_ok" = 0 ] && [ "${DSH_DELTA:-0}" = 1 ] && [ "${PREBUILT:-0}" = 1 ] && [ -z "${REUSED_TREE_DIR:-}" ] \
    && [ -n "${STAGED:-}" ] && [ -d "${STAGED:-}" ]; then
    delta_apply_full "$STAGED"
    delta_rc=$?
    case "$delta_rc" in
      0) update_tree_ok=1;;
      3) exit 1;;
      *) :;;
    esac
  fi
  if [ "$update_tree_ok" = 0 ]; then
    if [ -n "$transport_engine" ] || [ "$DELTA_MODE" = "delta" ]; then
      banner "preservation engine path unavailable; falling back to the legacy install"
    fi
    substep_info "installing the prebuilt tree (finalize + atomic switch prep)…"
    if ! install_tree; then
      warn "update failed before switching; $current remains active"
      restore_pre_switch "$backup" "the build"
      write_diagnostics install-failed
      emit_json update 0
      exit 1
    fi
  fi
  # Post-apply, before the switch: the user's declared pnpm patches are
  # re-applied to the fresh shipped node_modules (a refused patch keeps the
  # shipped bytes and is reported).
  apply_user_patches "$HARNESS" "$PREFIX/harness/$current"
  # From here the installer owns the live profile. Mark the write window so a
  # Host that keeps running (prepare mode, or an in-service update that cannot
  # stop itself) defers every HMR reload until the marker is gone.
  installer_hold_begin
  # A plain update stops the old Host before any profile write: that removes the
  # watcher/HMR race at its source. The in-service path cannot stop its own
  # process tree and relies on the marker plus the deferred restart instead.
  if [ "$UPDATE_PREPARE" != 1 ] && ! running_under_service && [ "${DSH_UPDATE_DEFER_RESTART:-0}" != 1 ]; then
    if ! stop_service_for_update; then
      installer_hold_end
      warn "update aborted before the profile refresh: the running service could not be stopped"
      restore_pre_switch "$backup" "the pre-stop"
      write_diagnostics install-failed
      emit_json update 0
      exit 1
    fi
  fi
  step "profile: $PROFILE"
  substep_info "refreshing profile: fetch → copy → merges → pairings"
  if ! prepare_profile; then
    warn "profile refresh failed before switching; $current remains active"
    restore_pre_switch "$backup" "the profile refresh"
    installer_hold_end
    write_diagnostics profile-failed
    emit_json update 0
    exit 1
  fi
  step "home, dependencies and migrations"
  # Pre-migration $DSH_HOME snapshot: the rollback source once the switch has
  # happened (restoring files migrated for the new tree onto the old tree is
  # exactly what must not happen). Fail-open: without it rollback falls back to
  # the pristine early snapshot.
  PRE_MIGRATION_BACKUP="$PREFIX/harness/.backup-$(date +%Y%m%d-%H%M%S)-pre-migration"
  [ -e "$PRE_MIGRATION_BACKUP" ] && PRE_MIGRATION_BACKUP="$PRE_MIGRATION_BACKUP-$$"
  if mkdir -p "$PRE_MIGRATION_BACKUP" 2>/dev/null; then
    backup_user_files "$PRE_MIGRATION_BACKUP"
    log "pre-migration home snapshot: $PRE_MIGRATION_BACKUP"
  else
    warn "could not create the pre-migration snapshot; rollback will use the early user-file backup"
    PRE_MIGRATION_BACKUP=""
  fi
  if ! run_migrations; then
    warn "migrations failed before switching; $current remains active"
    restore_pre_switch "$backup" "migrations"
    write_diagnostics migrations-failed
    emit_json update 0
    exit 1
  fi

  profile_tree_seal

  # ── Two-phase prepare stop ──
  # Everything durable is done: tree built/verified, profile refreshed, deps
  # installed, migrations run. Record the staged tree and stop here — current,
  # the service, and install-state.json are untouched, and the migrated home
  # is deliberately kept. Publish the ready record last so a killed prepare
  # cannot advertise a new stage without its matching rollback metadata.
  if [ "$UPDATE_PREPARE" = 1 ]; then
    RUN_MARKER_TARGET="$TREE_DIR_NAME"
    local prepared_at
    prepared_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    write_staged_apply_backup "$VERSION" "$TREE_DIR_NAME" "$prepared_at" "$backup" ${absent_profile_files[@]+"${absent_profile_files[@]}"} \
      || die "could not write the staged apply backup record $(staged_apply_backup_path)"
    PRE_SWITCH_RESTORE=""
    if ! write_staged_apply "$VERSION" "$TREE_DIR_NAME" "$CHANNEL" "${RELEASE_COMMIT:-}" "${PREBUILT:-0}" "$prepared_at"; then
      restore_pre_switch "$backup" "publishing the staged apply record"
      die "could not write the staged apply record $(staged_apply_path)"
    fi
    prune_update_artifacts
    log "prepare: staged $VERSION ($TREE_DIR_NAME) for a later --apply; current stays $current"
    say ""
    say "${C_GREEN}${C_BOLD}Update prepared:${C_RESET} $VERSION (${CHANNEL} channel) — nothing was switched or restarted."
    say "  staged:  $(staged_apply_path)"
    say "  tree:    $PREFIX/harness/$TREE_DIR_NAME"
    say "  active:  $current (unchanged)"
    say "  apply:   dsh update --apply  (switch, restart, self-check, health)"
    installer_hold_end
    emit_json update-prepared 1
    return 0
  fi

  step "switch, service and backfill"
  # A second snapshot immediately before the switch is forensic evidence only:
  # the profile merge and migrations have already rewritten the files it holds.
  # Rollback always restores the pristine early $backup, never this one.
  late_backup="$PREFIX/harness/.backup-$(date +%Y%m%d-%H%M%S)-pre-switch"
  [ -e "$late_backup" ] && late_backup="$late_backup-$$"
  if mkdir -p "$late_backup" 2>/dev/null; then
    backup_user_files "$late_backup"
    log "pre-switch user-file backups (forensic): $late_backup"
  else
    warn "could not create the pre-switch backup dir; the early backup remains the restore source"
    late_backup=""
  fi
  substep_info "switch: current → $TREE_DIR_NAME (atomic symlink replace)"
  # Cancel must never race the switch: from here until the terminal marker the
  # run reads as switching/applying and `dsh update --cancel` refuses.
  RUN_MARKER_TARGET="$TREE_DIR_NAME"
  run_marker_phase switching
  switch_current "$TREE_DIR_NAME" || die "could not switch $PREFIX/harness/current to $TREE_DIR_NAME"
  substep_ok "current → $TREE_DIR_NAME"
  # Past the switch, rollback owns restoration from the pristine snapshot.
  PRE_SWITCH_RESTORE=""
  run_marker_phase applying
  log "switched current -> $TREE_DIR_NAME"
  # A process inside the managed unit cannot survive a direct restart: systemd
  # stops the unit's whole process tree and launchd the job's. Such an update
  # does every durable step first — backfill and self-check included — and
  # delegates the restart only after the result is reported, so the caller
  # always receives it. A plain out-of-session `dsh update` restarts as before.
  # One start, then health, then the backfill against that runtime. When the
  # update stopped the unit before the profile writes, this is its only start;
  # no second restart follows. The in-service/deferred path cannot stop
  # itself mid-flow and defers the restart and the backfill to the end: the
  # delegated restart is immediate (the Host drains running turns to a step
  # boundary and resumes them after boot) — nothing waits for a long turn.
  deferred_restart=0
  if running_under_service || [ "${DSH_UPDATE_DEFER_RESTART:-0}" = 1 ]; then deferred_restart=1; fi
  if [ "$deferred_restart" = 0 ]; then
    refresh_service_runtime
    if [ "$SERVICE_STOPPED_FOR_UPDATE" = 1 ]; then
      if ! start_service_after_update; then
        warn "service: the new tree did not start; rolling back"
        SERVICE_STARTED_AFTER_UPDATE=1
        rollback "$current" "${PRE_MIGRATION_BACKUP:-$backup}" "$TREE_DIR_NAME"
        exit 1
      fi
      # A heavy live profile can take far longer than the default 60 s to
      # answer after a cold start. Wait generously and never let this wait
      # restart the unit: the post-update health proof owns that decision, so a
      # slow boot still produces exactly one start.
      if ! web_health_probe "${DSH_HEALTH_TIMEOUT:-180}"; then
        warn "service: $SERVICE_UNIT did not answer within ${DSH_HEALTH_TIMEOUT:-180}s after the start; health will decide"
      fi
    else
      # No unit was running (or one was just installed): ensure_service brings
      # it up and proves HTTP once, so no restart is issued afterwards.
      ensure_service
    fi
    substep_info "backfill: projection status and run"
    run_backfill require-web
  else
    substep_info "service: restart and projection backfill deferred to after the current turn"
  fi
  installer_hold_end

  step "self-check"
  substep_info "self-check: CLI version/help, profile smoke, error audit"
  if ! selfcheck; then
    # Restore the pre-migration snapshot (or the pristine early backup when no
    # snapshot exists): both predate the migrations, so nothing migrated for the
    # new tree lands on the old one. The late pre-switch backup holds migrated
    # files and stays on disk as forensic evidence only.
    rollback "$current" "${PRE_MIGRATION_BACKUP:-$backup}" "$TREE_DIR_NAME"
    exit 1
  fi
  substep_ok "self-check passed"
  write_shim || warn "could not refresh the dsh shim in $BIN_DIR"
  write_peer_cli || warn "could not refresh the peer CLI in $BIN_DIR"
  write_state || warn "could not write $state"
  if [ "$WRITE_RC" = 1 ]; then write_rc; fi
  if [ "${DSH_DELTA:-0}" != 1 ]; then
    substep_info "health: post-update proof (identity, service, profile, shim)"
    if ! health_proof_robust; then
      # Same post-switch semantics as a failed self-check: roll back to the
      # previous tree and restore the pre-migration snapshot (service-only
      # failures also roll back — a switched device must come up healthy).
      rollback "$current" "${PRE_MIGRATION_BACKUP:-$backup}" "$TREE_DIR_NAME"
      exit 1
    fi
  fi
  reconcile_worker_homes
  hint_unrecorded_workers
  prune_versions "$TREE_DIR_NAME" "$current"
  prune_update_artifacts
  if [ "${DSH_DELTA:-0}" != 1 ]; then sweep_old_tree_backups; fi
  # The v2 apply journal is resume state only: once the switch succeeded it is
  # consumed. Sweep this run's trio (head/plan/progress) plus any stale trio
  # from older runs — the update lock guarantees no concurrent consumer.
  rm -f "$PREFIX/harness"/.staging-*.journal.json \
        "$PREFIX/harness"/.staging-*.journal.json.plan.json \
        "$PREFIX/harness"/.staging-*.journal.json.progress.ndjson 2>/dev/null || true
  # Restamp the NEW active tree's scan index after all hardlink churn (delta
  # path only): the next delta update scans it stat-only.
  if [ "${DSH_DELTA:-0}" = 1 ]; then
    update_delta_refresh_index "$PREFIX/harness/$TREE_DIR_NAME" "$(update_engine_bundle "$PREFIX/harness/$TREE_DIR_NAME" 2>/dev/null || true)" "$TREE_DIR_NAME"
  fi
  # Planner scratch files served this run only; their PID suffix keeps a
  # concurrent invocation's files while the matching install-time cleanup
  # reaps leftovers from crashed runs.
  rm -f "${DELTA_PLAN_FILE:-}" "${DELTA_CHAIN_FILE:-}"
  print_summary update
  maybe_open_browser_when_up
  emit_json update 1
  if [ "$deferred_restart" = 1 ]; then delegate_service_restart; fi
  return 0
}

# ── Two-phase apply ─────────────────────────────────────────────────────────
# A stage names only its target. Neither the run marker nor install-state
# authorizes recovery of an interrupted apply's predecessor.
refuse_current_staged_apply() { # tree
  die "staged target $1 is already current; cannot safely resume an interrupted apply. Inspect 'dsh doctor', install-state.json and service status; reconcile the install and retire the stale staged records before updating again."
}

staged_tree_name_valid() { # tree
  case "$1" in ''|[!A-Za-z0-9]*|*..*|*[!A-Za-z0-9._+-]*) return 1;; esac
}

staged_tree_complete() { # tree
  local dir="$PREFIX/harness/$1" marker="$PREFIX/harness/$1/.dsh-install-complete"
  staged_tree_name_valid "$1" && [ -d "$dir" ] && [ ! -L "$dir" ] && [ -f "$marker" ] && [ ! -L "$marker" ]
}

staged_backup_ready() { # pointer version tree prepared_at
  local raw
  [ -e "$1" ] || [ -L "$1" ] || return 0  # Legacy stage without a backup pointer.
  raw="$(read_staged_apply "$1")" && validate_staged_apply_backup "$raw" "$2" "$3" "$4" >/dev/null
}

staged_record_unchanged() { # path admitted_contents (empty means absent)
  if [ -z "$2" ]; then
    [ ! -e "$1" ] && [ ! -L "$1" ]
  else
    [ "$(read_staged_apply "$1")" = "$2" ]
  fi
}

remove_staged_backup_record() { # path admitted_contents
  if ! staged_record_unchanged "$1" "$2"; then
    warn "apply: staged backup record changed after admission; leaving $1 untouched"
  elif [ -n "$2" ]; then
    rm -f "$1" || warn "apply: could not remove the staged backup record $1"
  fi
}

# Invalidate the ready record before repointing current: once rollback starts,
# neither the failed build nor its prepared profile is safe to replay.
fail_staged_apply() { # reason prev tree staged record backup_path backup_record deferred_restart previous_state
  local reason="$1" prev="$2" tree="$3" staged="$4" record="$5" pointer="$6" backup_record="$7" deferred="$8"
  local previous_state="$9" active archive partial=0 rollback_record state="$PREFIX/harness/install-state.json" tmp
  warn "apply: $reason after the switch"
  active="$(readlink "$PREFIX/harness/current" 2>/dev/null || true)"
  rollback_record="$(staged_apply_rollback_path)"
  if [ "$active" != "$tree" ] || ! staged_tree_complete "$prev" \
    || ! staged_record_unchanged "$staged" "$record" \
    || [ -e "$rollback_record" ] || [ -L "$rollback_record" ] || ! mv "$staged" "$rollback_record"; then
    warn "apply: could not safely begin rollback; inspect current, staged records and the service before retrying"
  elif ! switch_current "$prev"; then
    warn "apply: could not repoint current to $prev; no profile files were restored, and the failed tree was not archived"
  else
    ROLLED_BACK=1
    if [ "$(read_staged_apply "$state")" != "$previous_state" ]; then
      tmp="$state.rollback.$$"
      if ! printf '%s\n' "$previous_state" > "$tmp" || ! mv -f "$tmp" "$state"; then
        rm -f "$tmp"
        partial=1
      fi
    fi
    if ! staged_record_unchanged "$pointer" "$backup_record"; then
      warn "rollback: staged backup record changed after admission; no profile files were restored"
      partial=1
    elif [ -n "$backup_record" ]; then
      restore_staged_profile_backup "$pointer" "$backup_record" || partial=1
    fi
    archive="$PREFIX/harness/$tree.failed-$(date +%Y%m%d-%H%M%S)"
    [ -e "$archive" ] && archive="$archive-$$"
    mv "$PREFIX/harness/$tree" "$archive" || warn "rollback: could not archive the failed tree $tree"
    HARNESS="$PREFIX/harness/$prev"
    if [ "$deferred" = 0 ]; then restart_service; fi
    unset DSH_UPDATE_SELFTEST_FAIL
    selfcheck >/dev/null 2>&1 || warn "the previous tree also fails self-check; inspect $HARNESS"
    if [ "$partial" = 1 ]; then
      warn "rollback: install state or profile restore incomplete; inspect the retained backups and install log before retiring $rollback_record"
    else
      remove_staged_backup_record "$pointer" "$backup_record"
      rm -f "$rollback_record" || warn "rollback: could not retire $rollback_record; inspect the install before retrying"
    fi
    run_marker_phase rolledback
    say "Update apply failed; current was rolled back to $prev."
    [ "$partial" = 1 ] || say "Run 'dsh update --prepare' before applying again."
  fi
  write_diagnostics apply-failed
  emit_json apply 0
  if [ "$ROLLED_BACK" = 1 ] && [ "$deferred" = 1 ]; then delegate_service_restart; fi
  return 1
}

do_apply_staged() { # prev_version
  local prev="$1" staged staged_backup record backup_record="" fields version tree channel prepared_at deferred_restart=0 baseline="" active previous_state
  staged="$(staged_apply_path)"
  staged_backup="$(staged_apply_backup_path)"
  record="$(read_staged_apply "$staged")" || die "dsh update --apply: nothing staged at $staged (run 'dsh update --prepare' first)"
  fields="$("$NODE" -e '
const r = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
const fields = [r.version, r.treeDirName, r.channel ?? "", r.preparedAt ?? ""];
if (!fields.every((v) => typeof v === "string" && !/[\r\n\0]/.test(v)) || !r.version) process.exit(1);
process.stdout.write(fields.join("\n"));
' 2>/dev/null <<< "$record")" || die "dsh update --apply: the staged record is malformed; re-run 'dsh update --prepare'"
  { IFS= read -r version; IFS= read -r tree; IFS= read -r channel; IFS= read -r prepared_at || true; } <<< "$fields"
  # The record is a durable/file boundary: validate the directory name before
  # it ever reaches a path expression.
  staged_tree_name_valid "$tree" \
    || die "dsh update --apply: the staged record is malformed (treeDirName='$tree'); re-run 'dsh update --prepare'"
  case "$channel" in ''|stable|beta) :;; *) die "dsh update --apply: invalid staged channel; re-run 'dsh update --prepare'";; esac
  if [ -e "$staged_backup" ] || [ -L "$staged_backup" ]; then
    backup_record="$(read_staged_apply "$staged_backup")" || die "dsh update --apply: could not read staged backup record at $staged_backup; re-run 'dsh update --prepare'"
    validate_staged_apply_backup "$backup_record" "$version" "$tree" "$prepared_at" >/dev/null \
      || die "dsh update --apply: the staged backup record ($staged_backup) is malformed; re-run 'dsh update --prepare'"
  fi
  if ! staged_tree_complete "$tree"; then
    die "dsh update --apply: the staged tree $PREFIX/harness/$tree is missing or incomplete; nothing was switched and the staged record is kept ($staged). Re-run 'dsh update --prepare'"
  fi
  [ -n "$channel" ] && CHANNEL="$channel"
  RUN_MARKER_TARGET="$tree"

  acquire_update_lock
  refuse_interrupted_staged_rollback
  # Compare the entire record, including fields apply does not otherwise use.
  if ! staged_record_unchanged "$staged" "$record" || ! staged_tree_complete "$tree"; then
    die "dsh update --apply: the staged record or its tree changed while waiting for the update lock; nothing was switched. Re-run 'dsh update --prepare'"
  fi
  if ! staged_record_unchanged "$staged_backup" "$backup_record"; then
    die "dsh update --apply: the staged backup record changed while waiting for the update lock; nothing was switched. Re-run 'dsh update --prepare'"
  fi
  [ "$tree" != "$prev" ] || refuse_current_staged_apply "$tree"
  active="$(readlink "$PREFIX/harness/current" 2>/dev/null || true)"
  if ! staged_tree_complete "$prev" || { [ "$active" != "$prev" ] && [ "$active" != "$PREFIX/harness/$prev" ]; }; then
    die "dsh update --apply: current does not name a complete local predecessor ($prev); nothing was switched. Inspect 'dsh doctor'."
  fi
  [ -z "$INSTALLED_MISMATCH" ] || die "dsh update --apply: inconsistent installed identity (${INSTALLED_MISMATCH%; }); inspect 'dsh doctor' before applying"
  previous_state="$(read_staged_apply "$PREFIX/harness/install-state.json")" || die "dsh update --apply: could not read the previous install state"
  init_log_file
  log "apply: consuming staged $version ($tree, prepared ${prepared_at:-unknown}); switching from $prev"
  say "dsh update --apply: switching to $version (staged ${prepared_at:-unknown})"
  # The runner's step lines stay inside the 1..9 contract the UI watcher maps:
  # 8 = switch, 9 = self-check. Prepare ended at 7 (migrations).
  STEP_NO=7
  STEP_TOTAL=9

  step "switch, service and backfill"
  substep_info "switch: current → $tree (atomic symlink replace)"
  installer_hold_begin
  if ! running_under_service && [ "${DSH_UPDATE_DEFER_RESTART:-0}" != 1 ]; then
    if ! stop_service_for_update; then
      installer_hold_end
      die "the running service could not be stopped; nothing was switched"
    fi
  fi
  run_marker_phase switching
  switch_current "$tree" || die "could not switch $PREFIX/harness/current to $tree"
  substep_ok "current → $tree"
  run_marker_phase applying
  log "apply: switched current -> $tree"
  VERSION="$version"
  TREE_DIR_NAME="$tree"
  PREV_VERSION="$prev"
  HARNESS="$PREFIX/harness/$tree"
  # The prepare phase fetched the managed runtime; rewrite a stale generated
  # unit before the restart so it does not come back on the old node path.
  refresh_service_runtime
  # A deferred apply (UI-launched) restarts at the end through the delegated
  # detached restart: the Host drains to a step boundary and resumes on boot.
  if running_under_service || [ "${DSH_UPDATE_DEFER_RESTART:-0}" = 1 ]; then deferred_restart=1; fi
  if [ "$deferred_restart" = 0 ]; then
    if [ -n "$SERVICE_UNIT" ]; then
      baseline="$(service_generation "$SERVICE_UNIT")"
    fi
    if [ "$SERVICE_STOPPED_FOR_UPDATE" = 1 ]; then
      if ! start_service_after_update; then
        installer_hold_end
        fail_staged_apply 'service start failed' "$prev" "$tree" "$staged" "$record" "$staged_backup" "$backup_record" "$deferred_restart" "$previous_state"
        return 1
      fi
      if ! web_health_probe "${DSH_HEALTH_TIMEOUT:-180}"; then
        warn "service: $SERVICE_UNIT did not answer within ${DSH_HEALTH_TIMEOUT:-180}s after the start; health will decide"
      fi
    else
      [ -n "$SERVICE_UNIT" ] && substep_info "service: restarting $SERVICE_UNIT"
      restart_service
    fi
    run_backfill require-web "$baseline"
  else
    substep_info "service: restart and projection backfill deferred to after the current turn"
  fi
  installer_hold_end

  step "self-check"
  substep_info "self-check: CLI version/help, profile smoke, error audit"
  if ! selfcheck; then
    fail_staged_apply 'self-check failed' "$prev" "$tree" "$staged" "$record" "$staged_backup" "$backup_record" "$deferred_restart" "$previous_state"
    return 1
  fi
  substep_ok "self-check passed"
  substep_info "health: post-update proof (identity, service, profile, shim)"
  if ! restore_state_for_tree "$tree" || ! health_proof_robust "$deferred_restart"; then
    fail_staged_apply 'state write or health proof failed' "$prev" "$tree" "$staged" "$record" "$staged_backup" "$backup_record" "$deferred_restart" "$previous_state"
    return 1
  fi
  prune_versions "$tree" "$prev"
  hint_unrecorded_workers
  prune_update_artifacts
  if ! staged_record_unchanged "$staged" "$record"; then
    warn "apply: staged record changed after the switch; leaving $staged untouched"
  elif ! rm -f "$staged"; then
    warn "apply: could not remove the staged record $staged; it names the active tree and cannot be reapplied"
  else
    remove_staged_backup_record "$staged_backup" "$backup_record"
    # The staged rollback backup is no longer pinned: keep only the newest
    # completed snapshot.
    prune_update_artifacts
  fi
  say ""
  say "${C_GREEN}${C_BOLD}Update applied:${C_RESET} $version (${CHANNEL} channel) — current → $tree"
  emit_json apply 1
  run_marker_phase done
  if [ "$deferred_restart" = 1 ]; then delegate_service_restart "$tree"; fi
  return 0
}

# ── Attach and cancel (live-run subscription) ───────────────────────────────
# `dsh update` that meets a held update lock with a live run marker does not
# die: it attaches, renders the running run's progress from the marker + its
# log, and exits with the run's outcome. Ctrl-C detaches (the run continues).
# `dsh update --cancel` stops a live pre-switch run and sweeps its partials.

# Called from acquire_update_lock when the lock is held. A plain update tries
# to attach (never returns when it does); every other mode keeps the original
# refusal. A missing or stale marker keeps the refusal as well. The attach path
# never creates, reclaims, or holds the lock, so any subscriber exit — Ctrl-C,
# signal, crash, or a reaped zombie — leaves no lock behind.
update_lock_contention() { # holder_pid reason_suffix
  local pid="$1" suffix="$2"
  if [ "${INSTALL_LOCK:-0}" = 1 ]; then
    die "another dsh install/update is already running${pid:+ (PID $pid)}; wait for it to finish${suffix}"
  fi
  if [ "${UPDATE_PREPARE:-0}" = 0 ] && [ "${UPDATE_APPLY:-0}" = 0 ] && [ "${UPDATE_CANCEL:-0}" = 0 ]; then
    attach_to_running_update || true
  fi
  die "another update is already running${pid:+ (PID $pid)}; wait for it to finish${suffix}"
}

attach_to_running_update() { # -> attaches (exits) or returns 1 when not attachable
  local marker pid mode phase step steps version target started_at log_path
  local last_step="" last_phase="" last_version="" offset=0 elapsed now
  marker="$(run_marker_path)"
  [ -f "$marker" ] || return 1
  pid="$(marker_field "$marker" pid)"
  case "$pid" in ''|*[!0-9]*) return 1;; esac
  # Pid liveness alone is not enough: a recycled pid behind a marker whose
  # files stopped moving for the stall window is stale, never attached to.
  update_marker_progressing "$marker" "$pid" || return 1

  mode="$(marker_field "$marker" mode)"
  started_at="$(marker_field "$marker" startedAt)"

  say "An update is already running — attaching (mode ${mode:-?}, PID $pid, started ${started_at:-?})."
  say "Ctrl-C detaches: the update keeps running in the background."
  # Detach cleanly on a signal: never forward it to the runner (a different
  # process/unit), and exit 130 so a scripted caller sees the detach.
  trap 'printf "\n" >&2; say "Detached from update PID '"$pid"'. The update continues in the background."; exit 130' INT TERM

  while pid_live "$pid"; do
    step="$(marker_field "$marker" step)"
    steps="$(marker_field "$marker" steps)"
    phase="$(marker_field "$marker" phase)"
    version="$(marker_field "$marker" version)"
    target="$(marker_field "$marker" target)"
    [ -n "$version" ] || version="$target"
    if [ "$step" != "$last_step" ]; then
      say ""
      say "[${step:-?}/${steps:-?}] $(update_step_label "${step:-?}")  (attached${version:+ — $version})"
      last_step="$step"
    elif [ "$version" != "$last_version" ] && [ -n "$version" ]; then
      say "  … target: $version"
    fi
    last_version="$version"
    case "$phase" in
      switching)
        if [ "$last_phase" != "switching" ]; then say "  [live] switching current → ${target:-$version} (the service restarts next)…"; fi
        ;;
      applying)
        if [ "$last_phase" != "applying" ]; then say "  [live] past the switch; finishing self-check and health…"; fi
        ;;
    esac
    last_phase="$phase"
    # Tail the live log from the last consumed line; the log is the runner's,
    # read-only here.
    log_path="$(marker_field "$marker" logPath)"
    if [ -n "$log_path" ] && [ -f "$log_path" ]; then
      local lines=""
      lines="$(wc -l < "$log_path" 2>/dev/null | tr -d ' ')"
      case "$lines" in ''|*[!0-9]*) lines=0;; esac
      # A rotated/truncated log restarts the tail instead of reading nothing.
      [ "$lines" -lt "$offset" ] && offset=0
      if [ "$lines" -gt "$offset" ]; then
        tail -n +"$((offset + 1))" "$log_path" 2>/dev/null || true
        offset="$lines"
      fi
    fi
    sleep "${DSH_ATTACH_INTERVAL:-2}"
  done
  # The pid is gone; a trapped exit may still be writing the terminal phase.
  elapsed=0
  while [ "$elapsed" -lt 10 ]; do
    phase="$(marker_field "$marker" phase)"
    case "$phase" in done|failed|rolledback|cancelled) break;; esac
    sleep 0.2
    elapsed=$((elapsed + 1))
  done
  # Flush whatever the run wrote after the last poll.
  log_path="$(marker_field "$marker" logPath)"
  if [ -n "$log_path" ] && [ -f "$log_path" ]; then
    local final_lines=""
    final_lines="$(wc -l < "$log_path" 2>/dev/null | tr -d ' ')"
    case "$final_lines" in ''|*[!0-9]*) final_lines=0;; esac
    [ "$final_lines" -gt "$offset" ] && tail -n +"$((offset + 1))" "$log_path" 2>/dev/null || true
  fi
  version="$(marker_field "$marker" version)"
  case "$phase" in
    done)
      say ""
      # A prepare run's `done` means "staged", not "installed": current, the
      # service and the live tree were never touched. Reporting it as a
      # completed update would tell an attached operator their install is up to
      # date when they still have to apply. Apply/plain runs really did switch.
      if [ "$mode" = "prepare" ]; then
        say "The attached update prepared${version:+ $version} — nothing was switched or restarted."
        say "Finish it with 'dsh update --apply' (or the Web/TUI Restart to update)."
      else
        say "The attached update finished successfully${version:+: $version}."
      fi
      emit_attach_json 1 "$phase" "$pid" "$mode" "$version"
      exit 0
      ;;
    cancelled)
      say ""
      say "The attached update was cancelled (partial artifacts are swept; re-run 'dsh update')."
      emit_attach_json 0 "$phase" "$pid" "$mode" "$version"
      exit 1
      ;;
    *)
      say ""
      say "The attached update exited without success (phase ${phase:-unknown}); inspect the log above or run 'dsh doctor'."
      emit_attach_json 0 "$phase" "$pid" "$mode" "$version"
      exit 1
      ;;
  esac
}

emit_attach_json() { # ok phase pid mode version
  [ "$JSON_OUT" = 1 ] || return 0
  printf '{"ok": %s, "action": "attach", "phase": "%s", "pid": "%s", "mode": "%s", "version": "%s", "prefix": "%s"}\n' \
    "$1" "$(json_escape "$2")" "$(json_escape "$3")" "$(json_escape "$4")" "$(json_escape "$5")" "$(json_escape "$PREFIX")"
}

# Rewrite only the phase of an existing marker (cancel's fallback when the
# runner was SIGKILLed and could not write its own terminal phase). Preserves
# every other field and the fixed field set.
mark_run_cancelled() { # marker
  local file="$1" tmp
  tmp="$file.tmp.$$"
  sed 's/"phase": *"[^"]*"/"phase": "cancelled"/' "$file" > "$tmp" 2>/dev/null && mv "$tmp" "$file" 2>/dev/null || rm -f "$tmp" 2>/dev/null
  return 0
}

# Dead-owner partial staging from a cancelled run. The .owner file (delta) or
# the embedded pid (plain `.staging-$$`) decides; a live owner is kept.
sweep_dead_staging() {
  local h="$PREFIX/harness" p
  [ -d "$h" ] || return 0
  for p in "$h"/.staging-* "$h"/.profile-staging-*; do
    [ -e "$p" ] || continue
    scratch_owner_alive "$p" && continue
    rm -rf -- "$p" "$p.owner" 2>/dev/null && log "cancel: swept partial staging $(basename "$p")"
  done
  return 0
}

emit_cancel_json() { # ok status
  [ "$JSON_OUT" = 1 ] || return 0
  printf '{"ok": %s, "action": "cancel", "status": "%s", "runId": "%s", "pid": "%s", "phase": "%s", "prefix": "%s"}\n' \
    "$1" "$(json_escape "$2")" "$(json_escape "${CANCEL_RUN_ID:-}")" "$(json_escape "${CANCEL_PID:-}")" \
    "$(json_escape "${CANCEL_PHASE:-}")" "$(json_escape "$PREFIX")"
}

# `dsh update --cancel`: stop a live run. Guarantees after a successful cancel
# (all pre-switch): the runner is gone, the update lock is released by its EXIT
# trap, the pre-switch user-file snapshot was restored by that same trap
# (PRE_SWITCH_RESTORE was armed), `current` was never switched, partial
# downloads/staging are swept, and the marker reads `cancelled` — so a later
# `dsh update` is a normal, idempotent run. Past the switch the run is refused:
# the switch+self-check+rollback window is seconds and cannot be interrupted
# safely, and the engine's own rollback is the protected failure path.
do_cancel() {
  local marker pid phase mode step steps run_id timeout start now
  marker="$(run_marker_path)"
  timeout="${DSH_CANCEL_TIMEOUT:-10}"
  case "$timeout" in ''|*[!0-9]*) timeout=10;; esac
  CANCEL_RUN_ID=""; CANCEL_PID=""; CANCEL_PHASE=""

  # A cancel must never refuse for a lock the next run would auto-break: reap a
  # dead-owner mkdir lock up front (live owners are never touched). This also
  # self-heals the noop paths below, so a stale lock cannot outlive its run.
  reap_stale_update_lock_dir || true

  if [ ! -f "$marker" ]; then
    say "dsh update --cancel: no run marker at $marker — no update is running."
    emit_cancel_json 1 noop
    return 0
  fi
  pid="$(marker_field "$marker" pid)"
  run_id="$(marker_field "$marker" runId)"
  mode="$(marker_field "$marker" mode)"
  phase="$(marker_field "$marker" phase)"
  step="$(marker_field "$marker" step)"
  steps="$(marker_field "$marker" steps)"
  CANCEL_RUN_ID="$run_id"; CANCEL_PID="$pid"; CANCEL_PHASE="$phase"
  case "$pid" in
    ''|*[!0-9]*)
      say "dsh update --cancel: the run marker carries no usable pid; nothing to stop."
      emit_cancel_json 1 noop
      return 0
      ;;
  esac
  # A terminal marker phase is authoritative: the run finished in the window
  # between the caller's decision and this read (or its pid was recycled).
  # NEVER relabel a finished run as cancelled, and never signal the pid.
  case "$phase" in
    done|failed|rolledback|cancelled)
      say "dsh update --cancel: run ${run_id:-?} already finished (phase $phase) — nothing to cancel."
      emit_cancel_json 1 noop
      return 0
      ;;
  esac
  # Pid liveness alone is not eligibility: a recycled pid behind a marker
  # whose files stopped moving for the stall window must never be signalled.
  if ! update_marker_progressing "$marker" "$pid"; then
    say "dsh update --cancel: run ${run_id:-?} (PID $pid) is not progressing (marker phase: ${phase:-?}) — nothing to cancel."
    emit_cancel_json 1 noop
    return 0
  fi
  case "$phase" in
    switching|applying)
      say "dsh update --cancel: refusing — the update is past the switch (phase $phase, step ${step:-?}/${steps:-?})."
      say "The switch→self-check window is seconds; interrupting it cannot leave a consistent install. Let it finish: a failure rolls back automatically."
      emit_cancel_json 0 refused
      return 1
      ;;
  esac

  say "dsh update --cancel: stopping run ${run_id:-?} (mode ${mode:-?}, PID $pid, step ${step:-?}/${steps:-?}, phase ${phase:-?})…"
  kill -TERM "$pid" 2>/dev/null || true
  start="$(date +%s)"
  while pid_live "$pid"; do
    # The TERM may land just as the run crosses the switch; the runner then
    # defers it (update_signal_exit). Never escalate to SIGKILL across that
    # boundary: the rollback path is protected.
    phase="$(marker_field "$marker" phase)"
    case "$phase" in
      switching|applying)
        say ""
        say "dsh update --cancel: the run crossed into $phase while cancelling; deferring to its own rollback path (no SIGKILL)."
        emit_cancel_json 0 refused
        return 1
        ;;
    esac
    now="$(date +%s)"
    [ $((now - start)) -ge "$timeout" ] && break
    sleep 0.5
  done
  if pid_live "$pid"; then
    warn "run $pid did not exit within ${timeout}s; escalating to SIGKILL"
    kill -KILL "$pid" 2>/dev/null || true
    start="$(date +%s)"
    while pid_live "$pid"; do
      now="$(date +%s)"
      [ $((now - start)) -ge 5 ] && break
      sleep 0.2
    done
  fi
  # The runner's EXIT trap writes its terminal phase, and a race can finish
  # the run (done/failed/rolledback) inside the cancel window: a terminal
  # phase is authoritative and is never relabelled cancelled. A SIGKILLed
  # runner cannot write its own phase, so only a still-non-terminal marker is
  # relabelled here.
  phase="$(marker_field "$marker" phase)"
  case "$phase" in
    done|failed|rolledback)
      say "dsh update --cancel: run ${run_id:-?} finished (phase $phase) before the cancel took effect — nothing was cancelled."
      emit_cancel_json 1 noop
      return 0
      ;;
    cancelled) :;;
    *) mark_run_cancelled "$marker"; phase="cancelled";;
  esac
  CANCEL_PHASE="$phase"
  # Sweep the killed run's partials: dead-owner downloads/release scratch and
  # dead-owner staging. A concurrent new run's live artifacts are never touched.
  # (The mkdir lock was already reaped at entry when its owner was dead; a
  # SIGKILLed runner's lock is reaped there on the next cancel/update.)
  prune_orphaned_update_artifacts
  sweep_dead_staging
  say ""
  say "Cancelled run ${run_id:-?}: runner stopped, marker phase $phase."
  say "  swept:    partial downloads and staging with a dead owner (see the log for bytes freed)"
  say "  state:    current was never switched; the pre-switch user-file snapshot was restored by the runner's exit trap"
  say "  re-run:   dsh update  (a normal, idempotent run)"
  emit_cancel_json 0 cancelled
  return 0
}

# ── Repair (self-heal) ──────────────────────────────────────────────────────
# Verifies the install's invariants and fixes the safe ones: a missing shipped
# file (settings, fish function), a broken link (current), a stale staging
# path, a disabled/inactive service unit, an unsafe credentials mode, and the
# projection backfill. Everything else is reported with the exact remedy
# command. --check is report-only and exits non-zero on any finding.
REPAIR_ISSUES=0
REPAIR_FIXED=0
REPAIR_UNFIXABLE=0
REPAIR_FINDINGS=""

repair_issue() {
  REPAIR_ISSUES=$((REPAIR_ISSUES + 1))
  if [ -n "$REPAIR_FINDINGS" ]; then REPAIR_FINDINGS="$REPAIR_FINDINGS
$1"; else REPAIR_FINDINGS="$1"; fi
}

repair_note() { say "  - $1"; }

repair_fixable() { # desc -> 0 when the caller should apply the fix
  repair_issue "$1"
  if [ "$CHECK_ONLY" = 1 ]; then say "  ~ would fix: $1"; return 1; fi
  return 0
}

repair_fixed() { REPAIR_FIXED=$((REPAIR_FIXED + 1)); say "  + fixed: $1"; }

repair_fail() { # desc remedy
  repair_issue "$1"
  REPAIR_UNFIXABLE=$((REPAIR_UNFIXABLE + 1))
  say "  ! $1"
  say "    remedy: $2"
}

repair_json_findings() {
  local first=1 f
  printf '['
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    [ "$first" = 1 ] || printf ', '
    first=0
    printf '"%s"' "$(json_escape "$f")"
  done <<EOF
$REPAIR_FINDINGS
EOF
  printf ']'
}

newest_complete_version() {
  local d name
  while IFS= read -r d; do
    [ -n "$d" ] || continue
    d="${d%/}"
    name="$(basename "$d")"
    case "$name" in .*|current|*.failed-*) continue;; esac
    if [ -f "$d/.dsh-install-complete" ]; then printf '%s' "$name"; return 0; fi
  done <<EOF
$(ls -1dt "$PREFIX/harness"/*/ 2>/dev/null)
EOF
  return 1
}

do_repair() {
  local state="$PREFIX/harness/install-state.json" recorded_home recorded_version active
  local target cand d name v shim unit en st code port url p pid b l rc peer_cli
  local perm complete_any=0 fish_dir fsrc fdst rel

  if [ "$DRY_RUN" = 1 ]; then CHECK_ONLY=1; fi
  detect_os_arch
  printf '%s: repair%s\n' "$SCRIPT_NAME" \
    "$([ "$CHECK_ONLY" = 1 ] && printf ' --check (report only)' || printf ' (self-heal)')" >&2

  # ── install state (recorded version, home, bin dir, unit) ──
  # Resolve Node first so json_field uses the JSON parser, not the sed fallback.
  if [ -z "$NODE" ]; then resolve_node 0 >/dev/null 2>&1 || true; fi
  recorded_version=""
  if [ -f "$state" ]; then
    recorded_home="$(json_field "$state" dshHome)"
    if [ -n "$recorded_home" ] && [ "$recorded_home" != "$DSH_HOME" ]; then
      die "DSH_HOME mismatch: $state records dshHome='$recorded_home' but this invocation resolves DSH_HOME='$DSH_HOME'. Nothing was changed. Remedy: export DSH_HOME='$recorded_home' and re-run (or: DSH_HOME='$recorded_home' dsh repair)."
    fi
    [ -n "$PROFILE" ] || PROFILE="$(json_field "$state" profile)"
    if [ "$BIN_DIR_EXPLICIT" = 0 ]; then
      v="$(json_field "$state" binDir)"
      [ -n "$v" ] && BIN_DIR="$v"
    fi
    [ -n "$SERVICE_UNIT" ] || SERVICE_UNIT="$(json_field "$state" serviceUnit)"
    recorded_version="$(json_field "$state" version)"
    v="$(json_field "$state" node)"
    if [ -z "$NODE" ] && [ -n "$v" ] && [ -x "$v" ]; then NODE="$v"; NODE_ORIGIN="state"; fi
  else
    repair_fail "install state $state is missing" "re-run the installer: install.sh --prefix '$PREFIX' --dsh-home '$DSH_HOME'"
  fi
  [ -n "$PROFILE" ] || PROFILE=web
  [ -n "$BIN_DIR" ] || BIN_DIR="$HOME/.local/bin"
  resolve_home
  # Identity reconciliation (symlink = truth) before any tree/state fixups:
  # --check reports the split read-only, self-heal rewrites the marker and the
  # state to the symlink identity (the 2.59/2.60 stale-marker class).
  installed_identity_resolve || true
  if [ -n "$INSTALLED_MISMATCH" ]; then
    if [ "$CHECK_ONLY" = 1 ]; then
      repair_fail "identity split: ${INSTALLED_MISMATCH%; }" "re-run without --check to self-heal from the current symlink: install.sh --repair --prefix '$PREFIX'"
    elif repair_fixable "identity split: ${INSTALLED_MISMATCH%; }"; then
      if installed_identity_heal; then
        repair_fixed "identity reconciled to $INSTALLED_LINK_DIR (marker + install-state.json)"
      else
        repair_fail "could not reconcile the identity" "inspect $PREFIX/harness/$INSTALLED_LINK_DIR and $PREFIX/harness/install-state.json"
      fi
    fi
  elif [ -n "$INSTALLED_LINK_DIR" ]; then
    repair_note "identity consistent: $INSTALLED_LINK_DIR (current, marker, install-state.json agree)"
  fi
  HARNESS=""

  # ── version dirs + the current symlink ──
  active=""
  if [ -L "$PREFIX/harness/current" ]; then
    target="$(readlink "$PREFIX/harness/current" 2>/dev/null || true)"
    case "$target" in
      /*) cand="$target";;
      *) cand="$PREFIX/harness/$target";;
    esac
    if [ -n "$target" ] && [ -f "$cand/.dsh-install-complete" ]; then active="$(basename "$target")"; fi
  fi
  if [ -z "$active" ]; then
    if [ -n "$recorded_version" ] && [ -f "$PREFIX/harness/$recorded_version/.dsh-install-complete" ]; then
      active="$recorded_version"
    else
      active="$(newest_complete_version || true)"
    fi
  fi
  for d in "$PREFIX/harness"/*; do
    [ -d "$d" ] || continue
    name="$(basename "$d")"
    case "$name" in .*|current|*.failed-*) continue;; esac
    if [ -f "$d/.dsh-install-complete" ]; then
      complete_any=1
    else
      repair_fail "incomplete version tree $name (no .dsh-install-complete marker)" "remove it and re-run the installer: rm -rf '$d' && install.sh --prefix '$PREFIX'"
    fi
  done
  if [ "$complete_any" = 0 ]; then
    repair_fail "no complete version tree under $PREFIX/harness" "re-run the installer: install.sh --prefix '$PREFIX' --dsh-home '$DSH_HOME'"
  fi
  if [ -n "$active" ]; then
    HARNESS="$PREFIX/harness/$active"
    repair_note "active version: $active"
  fi

  if [ ! -e "$PREFIX/harness/current" ] && [ ! -L "$PREFIX/harness/current" ]; then
    if [ -n "$active" ]; then
      if repair_fixable "current symlink is missing"; then
        if ln -sfn "$active" "$PREFIX/harness/current"; then repair_fixed "current -> $active"; else repair_fail "could not create $PREFIX/harness/current" "ln -sfn '$active' '$PREFIX/harness/current'"; fi
      fi
    else
      repair_fail "current symlink is missing and no complete version tree is available" "re-run the installer: install.sh --prefix '$PREFIX' --dsh-home '$DSH_HOME'"
    fi
  elif [ -L "$PREFIX/harness/current" ]; then
    target="$(readlink "$PREFIX/harness/current" 2>/dev/null || true)"
    case "$target" in
      /*) cand="$target";;
      *) cand="$PREFIX/harness/$target";;
    esac
    if [ ! -f "$cand/.dsh-install-complete" ]; then
      if [ -n "$active" ]; then
        if repair_fixable "current is broken (-> ${target:-?})"; then
          if ln -sfn "$active" "$PREFIX/harness/current"; then repair_fixed "current -> $active"; else repair_fail "could not repoint $PREFIX/harness/current" "ln -sfn '$active' '$PREFIX/harness/current'"; fi
        fi
      else
        repair_fail "current is broken (-> ${target:-?}) and no complete version tree is available" "re-run the installer: install.sh --prefix '$PREFIX' --dsh-home '$DSH_HOME'"
      fi
    fi
  else
    repair_fail "$PREFIX/harness/current exists but is not a symlink" "move it aside and re-run the installer: mv '$PREFIX/harness/current' '$PREFIX/harness/current.manual'"
  fi

  # ── stale staging/lock paths (only when their owner is gone) ──
  for p in "$PREFIX/harness"/.staging-* "$PREFIX/harness"/.download-* "$PREFIX/harness"/.profile-staging-* \
    "$PREFIX/harness"/.update-* "$PREFIX/harness"/.release-* "$PREFIX/harness"/.base-* "$PREFIX/harness"/.delta-*; do
    [ -e "$p" ] || [ -L "$p" ] || continue
    if is_run_marker_path "$p"; then
      repair_note "live run marker $p (left alone)"
      continue
    fi
    if scratch_owner_alive "$p"; then
      repair_note "active staging $p (owner alive; left alone)"
      continue
    fi
    if repair_fixable "stale staging path $p"; then
      if rm -rf -- "$p" "$p.owner"; then repair_fixed "pruned $p"; else repair_fail "could not prune $p" "rm -rf '$p'"; fi
    fi
  done

  # ── shim + PATH ──
  shim="$BIN_DIR/dsh"
  if [ ! -e "$shim" ] && [ ! -L "$shim" ]; then
    if repair_fixable "shim $shim is missing"; then
      if [ -n "$NODE" ] && write_shim; then repair_fixed "re-created $shim"; else repair_fail "could not re-create $shim" "re-run the installer with --bin-dir '$BIN_DIR'"; fi
    fi
  elif [ ! -x "$shim" ]; then
    if repair_fixable "shim $shim is not executable"; then
      if chmod +x "$shim"; then repair_fixed "chmod +x $shim"; else repair_fail "could not chmod $shim" "chmod +x '$shim'"; fi
    fi
  elif ! grep -qF -- "$PREFIX" "$shim" 2>/dev/null; then
    if repair_fixable "shim $shim does not reference $PREFIX"; then
      if [ -n "$NODE" ] && write_shim; then repair_fixed "regenerated $shim"; else repair_fail "could not regenerate $shim" "re-run the installer with --bin-dir '$BIN_DIR'"; fi
    fi
  fi
  peer_cli="$BIN_DIR/dsh-peer"
  if [ ! -e "$peer_cli" ]; then
    if repair_fixable "peer CLI $peer_cli is missing"; then
      if write_peer_cli; then repair_fixed "seeded $peer_cli"; else repair_note "could not seed $peer_cli (the active tree may predate it; a real update brings it)"; fi
    fi
  elif [ ! -x "$peer_cli" ]; then
    if repair_fixable "peer CLI $peer_cli is not executable"; then
      if chmod +x "$peer_cli"; then repair_fixed "chmod +x $peer_cli"; else repair_fail "could not chmod $peer_cli" "chmod +x '$peer_cli'"; fi
    fi
  fi
  case ":$PATH:" in
    *":$BIN_DIR:"*) repair_note "shim dir $BIN_DIR is on PATH";;
    *) repair_fail "shim dir $BIN_DIR is not on PATH" "re-run the installer with --write-rc, or add '$BIN_DIR' to PATH yourself";;
  esac

  # ── profile tree, its node_modules links, and the config overlay ──
  if [ ! -d "$PROFILE_DIR" ]; then
    if [ -n "$(json_field "$state" profileSource 2>/dev/null || true)" ]; then
      repair_fail "profile tree $PROFILE_DIR is missing" "re-run the installer (it fetches the recorded profile source)"
    fi
  else
    if [ -f "$PROFILE_DIR/package.json" ] && [ ! -d "$PROFILE_DIR/node_modules" ]; then
      repair_fail "profile dependencies are missing ($PROFILE_DIR/node_modules)" "(cd '$PROFILE_DIR' && pnpm install)"
    fi
    profile_repair_foreign_links
    while IFS= read -r l; do
      [ -n "$l" ] || continue
      [ -L "$l" ] || continue
      if [ ! -e "$l" ]; then
        repair_fail "broken link $l" "(cd '$PROFILE_DIR' && pnpm install)  # or restore what it pointed at"
      fi
    done <<EOF
$(find "$PROFILE_DIR/node_modules" -maxdepth 2 -type l 2>/dev/null)
EOF
    if [ ! -f "$PROFILE_DIR/cordis.patch.yml" ]; then
      repair_fail "$PROFILE_DIR/cordis.patch.yml is missing (the config-editor document)" "restore it from a backup under $PROFILE_DIR/.backup-*/ or re-run the installer"
    fi
  fi

  # ── fish function/completions (re-seed only when missing) ──
  # The profile ships fish/ds.fish and fish/completions/ds.fish; the first one
  # is seeded into ~/.config/fish/functions/ds.fish (see seed_profile_home).
  fish_dir="${XDG_CONFIG_HOME:-$HOME/.config}/fish"
  if [ -d "$fish_dir" ] && [ -f "$PROFILE_DIR/fish/ds.fish" ]; then
    for pair in "ds.fish:functions/ds.fish" "completions/ds.fish:completions/ds.fish"; do
      fsrc="$PROFILE_DIR/fish/${pair%%:*}"
      fdst="$fish_dir/${pair#*:}"
      [ -f "$fsrc" ] || continue
      if [ ! -f "$fdst" ]; then
        if repair_fixable "fish file $fdst is missing"; then
          if mkdir -p "$(dirname "$fdst")" && cp -p "$fsrc" "$fdst"; then repair_fixed "re-seeded $fdst"; else repair_fail "could not re-seed $fdst" "cp '$fsrc' '$fdst'"; fi
        fi
      fi
    done
  fi

  # ── settings + credentials ──
  if [ ! -f "$PROFILE_DIR/settings.yaml" ] && [ ! -f "$DSH_HOME/settings.yaml" ]; then
    if repair_fixable "$DSH_HOME/settings.yaml is missing and $PROFILE_DIR/settings.yaml is absent"; then
      rc=1
      if [ -n "$NODE" ] && [ -n "$HARNESS" ] && [ -f "$HARNESS/apps/cli/lib/bin.js" ]; then
        seed_home || true
        if [ -f "$PROFILE_DIR/settings.yaml" ] || [ -f "$DSH_HOME/settings.yaml" ]; then rc=0; fi
      fi
      if [ "$rc" = 0 ]; then repair_fixed "re-seeded settings.yaml"; else repair_fail "could not re-seed settings.yaml" "re-run the installer, or: DSH_HOME='$DSH_HOME' dsh update"; fi
    fi
  fi
  if [ -f "$DSH_HOME/.credentials.yaml" ]; then
    perm="$(stat -c '%a' "$DSH_HOME/.credentials.yaml" 2>/dev/null || stat -f '%Lp' "$DSH_HOME/.credentials.yaml" 2>/dev/null || true)"
    if [ -n "$perm" ] && [ "$perm" != "600" ]; then
      if repair_fixable "$DSH_HOME/.credentials.yaml is mode $perm (want 600)"; then
        if chmod 600 "$DSH_HOME/.credentials.yaml"; then repair_fixed "chmod 600 $DSH_HOME/.credentials.yaml"; else repair_fail "could not chmod $DSH_HOME/.credentials.yaml" "chmod 600 '$DSH_HOME/.credentials.yaml'"; fi
      fi
    fi
  fi

  # ── service unit + bound port ──
  unit="$SERVICE_UNIT"
  if [ -z "$unit" ]; then unit="$(detect_service_unit)"; fi
  if [ -n "$unit" ]; then
    case "$OS" in
      linux)
        if ! command -v systemctl >/dev/null 2>&1; then
          repair_note "systemctl not available; unit check skipped"
        elif ! systemctl --user cat "$unit" >/dev/null 2>&1; then
          repair_fail "unit $unit is recorded but systemd cannot find it" "re-create the unit (the profile ships systemd/$unit) and run: systemctl --user daemon-reload"
        else
          en="$(systemctl --user is-enabled "$unit" 2>/dev/null || true)"
          case "$en" in
            disabled|masked)
              if repair_fixable "unit $unit is $en"; then
                if systemctl --user enable "$unit" >/dev/null 2>&1; then repair_fixed "enabled $unit"; else repair_fail "could not enable $unit" "systemctl --user enable '$unit'"; fi
              fi;;
            *) repair_note "unit $unit enabled ($en)";;
          esac
          st="$(systemctl --user is-active "$unit" 2>/dev/null || true)"
          if [ "$st" != "active" ]; then
            if repair_fixable "unit $unit is ${st:-inactive}"; then
              if systemctl --user start "$unit" >/dev/null 2>&1; then repair_fixed "started $unit"; else repair_fail "could not start $unit" "ds restart; journalctl --user -u '$unit' -n 50"; fi
            fi
          else
            repair_note "unit $unit active"
          fi
        fi
        ;;
      darwin)
        local plist="$HOME/Library/LaunchAgents/$unit.plist"
        if [ ! -f "$plist" ]; then
          repair_fail "launchd unit $plist is missing" "re-create the unit (the profile ships systemd/$unit) and load it: launchctl bootstrap gui/$(id -u) '$plist'"
        elif launchctl print "gui/$(id -u)/$unit" >/dev/null 2>&1; then
          repair_note "launchd $unit loaded"
        elif repair_fixable "launchd $unit is not loaded"; then
          launchagent_enable "$unit"
          if launchctl bootstrap "gui/$(id -u)" "$plist" >/dev/null 2>&1; then repair_fixed "loaded $unit"; else repair_fail "could not load $unit" "launchctl bootstrap gui/$(id -u) '$plist'"; fi
        fi
        ;;
    esac
  else
    repair_note "no service unit references this install; service check skipped"
  fi
  if [ -n "$unit" ] && [ "$OS" = linux ] && command -v curl >/dev/null 2>&1 \
     && [ "$(systemctl --user is-active "$unit" 2>/dev/null || true)" = "active" ]; then
    port="${DSH_WEB_PORT:-3080}"
    case "$port" in ''|*[!0-9]*) port=3080;; esac
    url="http://127.0.0.1:$port/"
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "$url" 2>/dev/null || true)"
    case "$code" in
      2*|3*|401|403) repair_note "web port $port answers (HTTP $code)";;
      *) repair_fail "web port $port does not answer (HTTP ${code:-none})" "ds restart; journalctl --user -u '$unit' -n 50";;
    esac
  fi

  # ── projection backfill ──
  if [ -n "$HARNESS" ]; then
    b="$(find_backfill)"
    if [ -z "$b" ]; then
      repair_note "projection backfill script not present; skipped"
    elif [ "$CHECK_ONLY" = 1 ]; then
      repair_note "projection backfill would run: $b"
    elif [ -z "$NODE" ]; then
      repair_fail "projection backfill cannot run (no Node.js found)" "ds backfill"
    elif ( run_limited 300 "$NODE" "$b" status >/dev/null 2>&1 ); then
      repair_note "projection backfill: status ok"
      if [ -n "$unit" ]; then
        if ( run_limited 600 "$NODE" "$b" run >/dev/null 2>&1 ); then repair_note "projection backfill: run complete"; else repair_fail "projection backfill run failed" "DSH_HOME='$DSH_HOME' node '$b' run"; fi
      fi
    else
      repair_fail "projection backfill status failed" "DSH_HOME='$DSH_HOME' node '$b' status"
    fi
  fi

  if [ "$CHECK_ONLY" = 1 ]; then
    say "dsh repair --check: $REPAIR_ISSUES finding(s) ($REPAIR_UNFIXABLE unfixable)"
  else
    say "dsh repair: $REPAIR_FIXED fixed, $REPAIR_UNFIXABLE unfixable ($REPAIR_ISSUES finding(s))"
  fi
  if [ "$JSON_OUT" = 1 ]; then
    if [ "$CHECK_ONLY" = 1 ]; then
      if [ "$REPAIR_ISSUES" = 0 ]; then v=1; else v=0; fi
    else
      if [ "$REPAIR_UNFIXABLE" = 0 ]; then v=1; else v=0; fi
    fi
    printf '{"ok": %s, "action": "repair", "check": %s, "prefix": "%s", "dshHome": "%s", "profile": "%s", "fixed": %s, "unfixable": %s, "findings": %s}\n' \
      "$v" "$CHECK_ONLY" "$(json_escape "$PREFIX")" "$(json_escape "$DSH_HOME")" "$(json_escape "$PROFILE")" \
      "$REPAIR_FIXED" "$REPAIR_UNFIXABLE" "$(repair_json_findings)"
  fi
  if [ "$CHECK_ONLY" = 1 ]; then [ "$REPAIR_ISSUES" = 0 ] || return 1; return 0; fi
  [ "$REPAIR_UNFIXABLE" = 0 ] || return 1
  return 0
}

# ── Uninstall ───────────────────────────────────────────────────────────────
uninstall_plan=""
uninstall_kept=""
uninstall_outside=""

uninstall_add() {
  [ -n "${1:-}" ] || return 0
  if [ -n "$uninstall_plan" ]; then uninstall_plan="$uninstall_plan
$1"; else uninstall_plan="$1"; fi
}

uninstall_keep() {
  [ -n "${1:-}" ] || return 0
  if [ -n "$uninstall_kept" ]; then uninstall_kept="$uninstall_kept
$1"; else uninstall_kept="$1"; fi
}

uninstall_outside_add() {
  [ -n "${1:-}" ] || return 0
  if [ -n "$uninstall_outside" ]; then uninstall_outside="$uninstall_outside
$1"; else uninstall_outside="$1"; fi
}

plan_size_suffix() {
  local s
  s="$(du -sh -- "$1" 2>/dev/null | awk '{print $1}')"
  [ -n "$s" ] && printf ' (%s)' "$s"
  return 0
}

uninstall_strip() { # path -> path without trailing slashes ("/" stays)
  local p="$1"
  while [ "${#p}" -gt 1 ] && [ "${p%/}" != "$p" ]; do p="${p%/}"; done
  printf '%s' "$p"
}

uninstall_physical() { # absolute path -> physical path; works for absent paths too
  local p tail=""
  p="$(uninstall_strip "$1")"
  while [ ! -d "$p" ] && [ "$p" != / ] && [ -n "$p" ]; do
    tail="/$(basename "$p")$tail"; p="$(dirname "$p")"
  done
  p="$(cd -P -- "$p" 2>/dev/null && pwd -P)" || return 1
  [ "$p" = / ] && [ -n "$tail" ] && p=""
  printf '%s' "$p$tail"
}

# Refuse targets that hold more than our install. Compared by identity (-ef), so
# trailing slashes, "..", links, letter case and /private spellings cannot slip by.
uninstall_guard() { # path label
  local p label="$2" phys up d rest
  p="$(uninstall_strip "$1")"
  case "$p" in /*) :;; *) die "refusing to remove $label '$1' (not an absolute path); nothing was removed";; esac
  case "/$p/" in */../*) die "refusing to remove $label '$1' (contains ..); nothing was removed";; esac
  phys="$(uninstall_physical "$p")" || die "refusing to remove $label '$1' (cannot resolve it); nothing was removed"
  up="$(uninstall_physical "$HOME")" || die "cannot resolve \$HOME ($HOME); nothing was removed"
  while :; do
    if [ "$phys" = "$up" ] || [ "$p" -ef "$up" ]; then
      die "refusing to remove $label '$1' (it is or contains your home folder); nothing was removed"
    fi
    [ "$up" != / ] || break
    up="$(dirname "$up")"
  done
  rest="${phys#/}"
  case "$rest" in ''|private/*/*/*) :;; private/*/*) :;; private/*) rest="${rest#private/}";; esac
  case "$rest" in */*) :;; *) die "refusing to remove $label '$1' (too close to the filesystem root); nothing was removed";; esac
  for d in /usr/local /usr/bin /usr/lib /usr/share /var/lib /var/log /etc/systemd /Library/Application\ Support \
    "$HOME/Desktop" "$HOME/Documents" "$HOME/Downloads" "$HOME/Pictures" "$HOME/Music" "$HOME/Movies" "$HOME/Videos" \
    "$HOME/Library" "$HOME/Library/Application Support" "$HOME/.config" "$HOME/.cache" "$HOME/.ssh" "$HOME/.gnupg" \
    "$HOME/.local" "$HOME/.local/share" "$HOME/.local/state" "$HOME/.local/bin"; do
    if [ "$p" = "$d" ] || [ "$p" -ef "$d" ]; then
      die "refusing to remove $label '$1' (shared folder, not only ours); nothing was removed"
    fi
  done
  return 0
}

uninstall_dir_empty() { [ -z "$(ls -A -- "$1" 2>/dev/null)" ]; }

# 0 when the data folder holds something only the harness writes.
uninstall_home_is_ours() {
  local e
  for e in profiles sessions storages .credentials.yaml settings.yaml .agent-presets .anonymous-user-id; do
    [ -e "$DSH_HOME/$e" ] && return 0
  done
  return 1
}

# 0 when the prefix shows a dsh install, complete, damaged or half finished.
uninstall_prefix_is_ours() {
  local e
  for e in "$PREFIX/harness/install-state.json" "$PREFIX/harness/current" "$PREFIX/harness/.update.lock" \
    "$PREFIX/harness/.update.lock.d" "$PREFIX/runtime/node" "$PREFIX/bin/pnpm" \
    "$PREFIX/harness"/*/.dsh-install-complete "$PREFIX/harness"/.staging-* "$PREFIX/harness"/.download-*; do
    if [ -e "$e" ] || [ -L "$e" ]; then return 0; fi
  done
  [ "$PREFIX" -ef "$DSH_HOME" ] && uninstall_home_is_ours
}

# 0 when the launcher in BIN_DIR was written by this install (any release).
uninstall_shim_is_ours() { # name
  local f="$BIN_DIR/$1" owner target
  if [ -L "$f" ]; then
    target="$(readlink "$f" 2>/dev/null || true)"
    case "$target" in
      "$PREFIX"/*) return 0;;
      dsh|./dsh|"$BIN_DIR/dsh") [ "$1" != dsh ] || return 1; [ ! -e "$BIN_DIR/dsh" ] || uninstall_shim_is_ours dsh; return $?;;
    esac
    return 1
  fi
  [ -f "$f" ] || return 1
  if head -n 12 "$f" 2>/dev/null | grep -qF "launcher shim generated by the dsh installer"; then
    owner="$(sed -n 's/^PREFIX="\(.*\)"$/\1/p' "$f" 2>/dev/null | head -n 1)"
    [ "$(uninstall_strip "$owner")" = "$PREFIX" ] || [ "$owner" -ef "$PREFIX" ]
    return $?
  fi
  case "$1" in
    enpoi) head -n 5 "$f" 2>/dev/null | grep -qF "opens the ENPOI Harness TUI" || return 1;;
    dsh-peer) head -n 6 "$f" 2>/dev/null | grep -qF "dsh-peer — " || return 1;;
    *) return 1;;
  esac
  [ ! -e "$BIN_DIR/dsh" ] || uninstall_shim_is_ours dsh
}

uninstall_plan_shims() {
  local n
  for n in dsh ds dsh-peer enpoi; do
    [ -e "$BIN_DIR/$n" ] || [ -L "$BIN_DIR/$n" ] || continue
    if uninstall_shim_is_ours "$n"; then uninstall_add "$BIN_DIR/$n"
    else uninstall_keep "$BIN_DIR/$n (not written by this install; kept)"; fi
  done
}

unit_belongs() { # unit -> 0 when it runs this install prefix
  local u="$1" f
  if command -v systemctl >/dev/null 2>&1 && systemctl --user cat "$u" 2>/dev/null | unit_text_belongs; then return 0; fi
  for f in "$HOME/.config/systemd/user/$u" "$HOME/Library/LaunchAgents/$u.plist"; do
    [ -f "$f" ] && unit_text_belongs < "$f" && return 0
  done
  return 1
}

# True when $BIN_DIR holds anything besides the launcher shims this installer
# writes. Removing the PATH block then would break the user's other commands
# (many machines already had ~/.local/bin before the harness), so the block is
# kept and reported instead.
uninstall_bin_dir_has_other_tools() {
  local e name
  [ -d "$BIN_DIR" ] || return 1
  for e in "$BIN_DIR"/* "$BIN_DIR"/.[!.]* "$BIN_DIR"/..?*; do
    [ -e "$e" ] || [ -L "$e" ] || continue
    name="$(basename "$e")"
    case "$name" in
      dsh|ds|dsh-peer|enpoi) uninstall_shim_is_ours "$name" && continue;;
    esac
    return 0
  done
  return 1
}

# Remove the installer's PATH marker block (marker line + the one line it
# guards) from every startup file write_rc may have touched. The block is the
# only thing the installer adds; the rest of the user's rc is preserved byte for
# byte. Missing files are skipped, never created. When $BIN_DIR still holds
# other tools the block is kept (and named) so their commands keep working.
uninstall_rc_lines() {
  local f marker="# dsh installer" tmp keep_block=0
  if uninstall_bin_dir_has_other_tools; then keep_block=1; fi
  for f in "$HOME/.profile" "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.bash_login" \
    "${ZDOTDIR:-$HOME}/.zshrc" "${ZDOTDIR:-$HOME}/.zprofile" \
    "${XDG_CONFIG_HOME:-$HOME/.config}/fish/config.fish"; do
    [ -f "$f" ] || continue
    grep -qF "$marker" "$f" 2>/dev/null || continue
    if [ "$keep_block" = 1 ]; then
      say "  kept the dsh PATH block in: $f (other tools live in $BIN_DIR)"
      uninstall_keep "PATH block in $f (kept: $BIN_DIR holds other tools)"
      continue
    fi
    if [ "$DRY_RUN" = 1 ]; then
      say "  would remove the dsh PATH block from: $f"
      continue
    fi
    tmp="$f.dsh-uninstall.$$"
    # write_rc appends a blank line before the marker; drop that blank line too
    # so the user's file is restored byte for byte.
    awk -v marker="$marker" '
      $0 == marker {
        if (have_prev && prev == "") { have_prev = 0 }
        else if (have_prev) { print prev; have_prev = 0 }
        skip = 1; next
      }
      skip == 1 { skip = 0; next }
      { if (have_prev) print prev; prev = $0; have_prev = 1 }
      END { if (have_prev) print prev }
    ' "$f" > "$tmp" 2>/dev/null || { rm -f "$tmp"; warn "could not rewrite $f"; continue; }
    if ! grep -q '[^[:space:]]' "$tmp" 2>/dev/null; then
      # The file held only our block (and blank lines): remove it entirely so
      # a purge leaves no empty rc file the installer created.
      rm -f -- "$tmp"
      if rm -f -- "$f"; then log "removed the dsh PATH block and empty $f"; else warn "could not remove $f"; fi
    elif mv "$tmp" "$f"; then log "removed the dsh PATH block from $f"; else rm -f "$tmp"; warn "could not update $f"; fi
  done
}

# Remove the tailnet serve mapping recorded by `dsh tailscale serve`, and only
# that mapping: a port served to another service is left untouched. The
# tailscale binary is optional; without it the recorded state is still cleared
# (the prefix/state is removed) so a later serve does not think it is active.
uninstall_tailnet_serve() {
  local state="$PREFIX/harness/install-state.json" port bin="" status block web
  [ -f "$state" ] || return 0
  web="$(grep -Eo '"webPort": *[0-9]+' "$state" | grep -Eo '[0-9]+$' | head -n 1)"
  [ -n "$web" ] || web="${DSH_WEB_PORT:-3080}"
  grep -Eq '"enabled": *true' "$state" 2>/dev/null || return 0
  port="$(grep -Eo '"httpsPort": *[0-9]+' "$state" | grep -Eo '[0-9]+$' | head -n 1)"
  case "$port" in ''|*[!0-9]*) port="${DSH_TAILNET_PORT:-8443}";; esac
  if command -v tailscale >/dev/null 2>&1; then
    bin="$(command -v tailscale)"
  elif [ -x "/Applications/Tailscale.app/Contents/MacOS/Tailscale" ]; then
    bin="/Applications/Tailscale.app/Contents/MacOS/Tailscale"
  fi
  if [ -z "$bin" ]; then
    if [ "$DRY_RUN" = 1 ]; then
      say "  would release tailnet HTTPS :$port if it still maps to 127.0.0.1:$web (tailscale CLI not found)"
    else
      warn "tailnet: tailscale CLI not found; could not release HTTPS :$port"
    fi
    return 0
  fi
  # Read-only status check: only release a mapping that points at our web port.
  if ! status="$("$bin" serve status 2>/dev/null)"; then
    if [ "$DRY_RUN" = 1 ]; then
      say "  would release tailnet HTTPS :$port if it still maps to 127.0.0.1:$web (status unreadable)"
    else
      warn "tailnet: could not read tailscale serve status; leaving HTTPS :$port untouched"
    fi
    return 0
  fi
  block="$(printf '%s\n' "$status" | grep -A1 -E "https?://[^ ]*:$port([^0-9]|$)" || true)"
  if [ -n "$block" ] && ! printf '%s\n' "$block" | grep -qE "(127\.0\.0\.1|localhost):$web([^0-9]|\$)"; then
    say "  kept tailnet HTTPS :$port (served to another service)"
    uninstall_keep "tailnet HTTPS :$port mapping (belongs to another service; kept)"
    return 0
  fi
  if [ -z "$block" ]; then
    log "tailnet: no serve mapping on HTTPS :$port to release"
    return 0
  fi
  if [ "$DRY_RUN" = 1 ]; then
    say "  would release tailnet HTTPS :$port (tailscale serve --https=$port off)"
    return 0
  fi
  if "$bin" serve --https="$port" off >/dev/null 2>&1; then
    log "tailnet: released HTTPS :$port"
  else
    warn "tailnet: could not release HTTPS :$port; run: tailscale serve --https=$port off"
  fi
  return 0
}

# Find a unit file that references this prefix even when systemctl is missing
# (containers) or the state file is gone. Only files that name $PREFIX count.
uninstall_find_unit_file() {
  local f
  if [ "$OS" = darwin ]; then
    for f in "$HOME/Library/LaunchAgents"/*.plist; do
      [ -f "$f" ] || continue
      unit_text_belongs < "$f" || continue
      basename "$f" .plist; return 0
    done
  else
    for f in "$HOME/.config/systemd/user"/*.service; do
      [ -f "$f" ] || continue
      unit_text_belongs < "$f" || continue
      basename "$f"; return 0
    done
  fi
  return 0
}

# Worker units (`dsh worker install`) run this harness too: left behind they
# would restart forever against a deleted tree. Only generated ones are removed.
uninstall_worker_units() {
  local f u w
  [ "$OS" = linux ] || return 0
  for f in "$HOME/.config/systemd/user"/*.service; do
    [ -f "$f" ] || continue
    u="$(basename "$f")"
    [ "$u" != "$SERVICE_UNIT" ] || continue
    unit_text_belongs < "$f" || continue
    if ! grep -qF "Generated by dsh worker install" "$f" 2>/dev/null; then
      say "  kept a unit you wrote that runs this harness: $f"
      uninstall_keep "$f (not generated by dsh; kept)"
      continue
    fi
    if [ "$DRY_RUN" = 1 ]; then say "  would stop and remove worker service: $u"; continue; fi
    systemctl --user stop "$u" >/dev/null 2>&1 || true
    systemctl --user disable "$u" >/dev/null 2>&1 || true
    systemctl --user reset-failed "$u" >/dev/null 2>&1 || true
    rm -f -- "$f" && log "removed worker unit $f"
    for w in "$HOME/.config/systemd/user"/*.wants/"$u"; do
      [ -L "$w" ] || continue
      rm -f -- "$w" && log "removed enabled symlink $w"
    done
    systemctl --user daemon-reload >/dev/null 2>&1 || true
    uninstall_keep "data folder of worker $u (kept)"
  done
  return 0
}

uninstall_services() {
  local unit="$SERVICE_UNIT" ufile plist w
  if [ -z "$unit" ]; then unit="$(detect_service_unit)"; fi
  if [ -z "$unit" ]; then unit="$(uninstall_find_unit_file)"; fi
  if [ -z "$unit" ] || ! unit_belongs "$unit"; then
    say "  services: none recorded for this install"
    uninstall_worker_units
    uninstall_tailnet_forwarder
    uninstall_tailnet_serve
    return 0
  fi
  SERVICE_UNIT="$unit"
  case "$OS" in
    linux)
      if [ "$DRY_RUN" = 1 ]; then
        say "  would stop and disable service: $unit"
      else
        systemctl --user stop "$unit" >/dev/null 2>&1 || true
        systemctl --user disable "$unit" >/dev/null 2>&1 || true
        systemctl --user reset-failed "$unit" >/dev/null 2>&1 || true
        log "service: stopped and disabled $unit"
      fi
      ufile="$HOME/.config/systemd/user/$unit"
      if [ -f "$ufile" ]; then
        if [ "$DRY_RUN" = 1 ]; then
          say "  would remove: $ufile"
        else
          rm -f -- "$ufile" && log "removed unit file $ufile"
          systemctl --user daemon-reload >/dev/null 2>&1 || true
        fi
      fi
      for w in "$HOME/.config/systemd/user"/*.wants/"$unit"; do
        [ -L "$w" ] || continue
        if [ "$DRY_RUN" = 1 ]; then say "  would remove: $w"; else rm -f -- "$w" && log "removed enabled symlink $w"; fi
      done
      ;;
    darwin)
      plist="$HOME/Library/LaunchAgents/$unit.plist"
      if [ "$DRY_RUN" = 1 ]; then
        say "  would bootout service: $unit"
      else
        launchctl bootout "gui/$(id -u)/$unit" >/dev/null 2>&1 || true
        # Clear any disabled mark an older uninstall left behind so a later
        # install can bootstrap the label again.
        launchctl enable "gui/$(id -u)/$unit" >/dev/null 2>&1 || true
        log "service: booted out $unit"
      fi
      if [ -f "$plist" ]; then
        if [ "$DRY_RUN" = 1 ]; then say "  would remove: $plist"; else rm -f -- "$plist" && log "removed unit file $plist"; fi
      fi
      ;;
  esac
  uninstall_worker_units
  uninstall_tailnet_forwarder
  uninstall_tailnet_serve
  return 0
}

# Stop every process that belongs to this prefix (and only those): a running
# harness, its workers, or a leftover node from a half-finished install. The
# uninstaller itself and its ancestors are never matched.
# PIDs that RUN from this prefix: the program itself, or the script an
# interpreter was started with. A path that is only an argument (an editor, tail,
# grep) never counts. Ancestors of this uninstaller are left out.
uninstall_prefix_pids() {
  local pid cmd p rest first ancestors=" " root
  root="$(uninstall_physical "$PREFIX" 2>/dev/null || true)"; [ -n "$root" ] || root="$PREFIX"
  p=$$
  while [ -n "$p" ] && [ "$p" != 0 ] && [ "$p" != 1 ]; do
    ancestors="$ancestors$p "
    p="$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')"
  done
  ps -axo pid=,command= 2>/dev/null | while read -r pid cmd; do
    case "$pid" in ''|*[!0-9]*) continue;; esac
    case "$ancestors" in *" $pid "*) continue;; esac
    rest="$cmd"
    first="${cmd%% *}"
    case "${first##*/}" in
      node|nodejs|bash|-bash|sh|dash|zsh|env|python|python3)
        rest="${cmd#"$first"}"; rest="${rest# }"
        while case "$rest" in -*) true;; *) false;; esac; do
          case "$rest" in *' '*) rest="${rest#* }";; *) rest="";; esac
        done;;
    esac
    for p in "$cmd" "$rest"; do
      case "$p" in
        "$PREFIX/harness/"*|"$PREFIX/runtime/"*|"$PREFIX/bin/"*|"$root/harness/"*|"$root/runtime/"*|"$root/bin/"*)
          printf '%s\n' "$pid"; break;;
      esac
    done
  done
}

uninstall_stop_prefix_processes() {
  local p pids alive i=0
  pids="$(uninstall_prefix_pids | tr '\n' ' ')"
  [ -n "${pids// /}" ] || return 0
  if [ "$DRY_RUN" = 1 ]; then
    say "  would stop processes of this prefix: $pids"
    return 0
  fi
  for p in $pids; do kill -TERM "$p" 2>/dev/null || true; done
  while [ "$i" -lt 50 ]; do
    alive=""
    for p in $pids; do pid_live "$p" && alive="$alive $p"; done
    [ -n "$alive" ] || break
    sleep 0.1; i=$((i + 1))
  done
  for p in $alive; do kill -KILL "$p" 2>/dev/null || true; done
  [ -z "$alive" ] || sleep 0.3
  # Look again: whatever still runs (or was restarted) would use deleted files.
  alive="$(uninstall_prefix_pids | tr '\n' ' ')"
  if [ -n "${alive// /}" ]; then
    die "the harness is still running (PID $alive) and could not be stopped; its files were not removed. Stop it, then run the uninstall again"
  fi
  log "stopped prefix processes: $pids"
  return 0
}

# Refuse when started from inside the running harness: stopping it would kill
# this uninstaller half way.
uninstall_refuse_inside_harness() {
  local p=$$ cmd
  while [ -n "$p" ] && [ "$p" != 0 ] && [ "$p" != 1 ]; do
    cmd="$(ps -o command= -p "$p" 2>/dev/null || true)"
    case "$cmd" in
      *"$PREFIX/harness/"*/apps/cli/lib/bin.js*)
        die "this uninstall was started from inside the running harness (PID $p), which it has to stop. Run it from a normal terminal; nothing was removed";;
    esac
    p="$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')"
  done
  return 0
}

# Remove the fish function/completions the installer seeded, using the recorded
# seed hashes: an unedited copy (live hash == recorded shipped hash) is removed
# with its .dsh-seeded sidecar and .dsh-shipped-* backups; an edited copy is
# kept and named. Never touches a file without a seed record.
uninstall_fish_files() {
  local fish_dir="${XDG_CONFIG_HOME:-$HOME/.config}/fish" rel dst stamp shipped have backup
  for rel in "functions/ds.fish" "completions/ds.fish"; do
    dst="$fish_dir/$rel"
    stamp="$dst.dsh-seeded"
    if [ -f "$dst" ]; then
      if [ -f "$stamp" ]; then
        shipped="$(sed -n '1p' "$stamp" 2>/dev/null || true)"
        have="$(sha256_of "$dst" 2>/dev/null || true)"
        if [ -n "$have" ] && [ -n "$shipped" ] && [ "$have" = "$shipped" ]; then
          if [ "$DRY_RUN" = 1 ]; then say "  would remove: $dst"; else rm -f -- "$dst" && log "removed seeded $dst"; fi
        else
          say "  kept edited fish file: $dst"
          uninstall_keep "$dst (edited; kept)"
        fi
      else
        say "  kept fish file without a seed record: $dst"
        uninstall_keep "$dst (no seed record; kept)"
      fi
    fi
    for backup in "$stamp" "$dst".dsh-shipped-*; do
      [ -e "$backup" ] || continue
      if [ "$DRY_RUN" = 1 ]; then say "  would remove: $backup"; else rm -f -- "$backup" && log "removed $backup"; fi
    done
  done
  if [ "$DRY_RUN" != 1 ]; then
    rmdir "$fish_dir/functions" "$fish_dir/completions" "$fish_dir" 2>/dev/null || true
  fi
  return 0
}

uninstall_plan_lines() {
  local p
  if [ -z "$uninstall_plan" ]; then say "  (nothing)"; return 0; fi
  printf '%s\n' "$uninstall_plan" | while IFS= read -r p; do
    [ -n "$p" ] || continue
    say "  - $p$(plan_size_suffix "$p")"
  done
  return 0
}

uninstall_kept_lines() {
  local p
  printf '%s\n' "$uninstall_kept" | while IFS= read -r p; do
    [ -n "$p" ] || continue
    say "    - $p"
  done
  return 0
}

uninstall_outside_lines() {
  local l
  say "  outside traces this uninstall cannot remove:"
  printf '%s\n' "$uninstall_outside" | while IFS= read -r l; do
    [ -n "$l" ] || continue
    say "    - $l"
  done
  return 0
}

emit_uninstall_json() { # ok mode
  printf '{"ok": %s, "action": "uninstall", "mode": "%s", "dryRun": %s, "prefix": "%s", "dshHome": "%s", "binDir": "%s", "serviceUnit": "%s", "removed": %s, "kept": %s, "outsideTraces": %s}\n' \
    "$1" "$2" "$DRY_RUN" "$(json_escape "$PREFIX")" "$(json_escape "$DSH_HOME")" "$(json_escape "$BIN_DIR")" "$(json_escape "$SERVICE_UNIT")" \
    "$(printf '%s\n' "$uninstall_plan" | json_lines)" \
    "$(printf '%s\n' "$uninstall_kept" | json_lines)" \
    "$(printf '%s\n' "$uninstall_outside" | json_lines)"
}

do_uninstall() {
  local state="$PREFIX/harness/install-state.json" recorded_home mode answer removed failed p v harness_phys home_phys
  detect_os_arch
  PREFIX="$(uninstall_strip "$PREFIX")"
  DSH_HOME="$(uninstall_strip "$DSH_HOME")"
  if [ -f "$state" ]; then
    if [ "$BIN_DIR_EXPLICIT" = 0 ]; then
      v="$(json_field "$state" binDir)"
      [ -n "$v" ] && BIN_DIR="$v"
    fi
    [ -n "$SERVICE_UNIT" ] || SERVICE_UNIT="$(json_field "$state" serviceUnit)"
    [ -n "$PROFILE" ] || PROFILE="$(json_field "$state" profile)"
    recorded_home="$(json_field "$state" dshHome)"
    if [ -n "$recorded_home" ] && [ "$recorded_home" != "$DSH_HOME" ]; then
      die "DSH_HOME mismatch: $state records dshHome='$recorded_home' but this invocation resolves DSH_HOME='$DSH_HOME'. Nothing was changed. Remedy: export DSH_HOME='$recorded_home' and re-run (or: DSH_HOME='$recorded_home' dsh uninstall ...)."
    fi
  fi
  [ -n "$BIN_DIR" ] || BIN_DIR="$HOME/.local/bin"
  [ -n "$PROFILE" ] || PROFILE=web
  resolve_home
  BIN_DIR="$(uninstall_strip "$BIN_DIR")"
  mode="keep-data"
  [ "$PURGE" = 1 ] && mode="purge"

  # Every refusal happens here, before the first change and in --dry-run too.
  uninstall_guard "$PREFIX" "prefix"
  if [ -d "$PREFIX" ] && ! uninstall_dir_empty "$PREFIX" && ! uninstall_prefix_is_ours; then
    die "refusing to remove '$PREFIX': it does not look like a dsh install; nothing was removed"
  fi
  if [ "$PURGE" = 1 ]; then
    uninstall_guard "$DSH_HOME" "harness home"
    if [ -e "$DSH_HOME" ] && ! uninstall_dir_empty "$DSH_HOME" && ! uninstall_home_is_ours && ! [ "$DSH_HOME" -ef "$PREFIX" ]; then
      die "refusing to purge '$DSH_HOME': it does not look like harness data; nothing was removed"
    fi
    for p in "$PREFIX" "$DSH_HOME"; do
      [ -L "$p" ] && uninstall_keep "$(uninstall_physical "$p") (only the link $p is removed; the folder it points to is kept)"
    done
    uninstall_add "$PREFIX"
    [ "$DSH_HOME" != "$PREFIX" ] && uninstall_add "$DSH_HOME"
    uninstall_plan_shims
    uninstall_add "$HOME/.dsh-tui"
    uninstall_outside_add "cloned harness repo (e.g. $HOME/enpoi-harness)"
    uninstall_outside_add "profile/dotfiles clone (e.g. $HOME/dotfiles/dsh-dotfiles)"
    uninstall_outside_add "browser localStorage for the Web UI origin (http://127.0.0.1:${DSH_WEB_PORT:-3080})"
    uninstall_outside_add "user systemd journal entries for the removed unit"
  else
    harness_phys="$(uninstall_physical "$PREFIX/harness")"
    home_phys="$(uninstall_physical "$DSH_HOME")"
    case "$home_phys/" in
      "$harness_phys"/*) die "refusing to remove '$PREFIX/harness': your data folder '$DSH_HOME' is inside it; nothing was removed";;
    esac
    uninstall_add "$PREFIX/harness"
    uninstall_plan_shims
    # The failing sudo stub is installer scaffolding, not user data; remove it
    # only while it is still the exact file sudo_trap wrote.
    if grep -qF "sudo is never used by this installer" "$PREFIX/bin/sudo" 2>/dev/null; then
      uninstall_add "$PREFIX/bin/sudo"
    fi
    uninstall_keep "$PREFIX/runtime (Node runtime cache)"
    uninstall_keep "$PREFIX/bin (pnpm)"
    uninstall_keep "$PREFIX/logs (install logs)"
    uninstall_keep "$DSH_HOME (sessions, settings, credentials, overlay, profile)"
    for p in "${XDG_CONFIG_HOME:-$HOME/.config}/fish/functions/ds.fish" "${XDG_CONFIG_HOME:-$HOME/.config}/fish/completions/ds.fish"; do
      [ -f "$p" ] && uninstall_keep "$p (fish integration)"
    done
  fi

  if [ "$DRY_RUN" = 1 ]; then
    say "dsh uninstall --dry-run ($mode) — nothing is removed"
    uninstall_services
    uninstall_stop_prefix_processes
    uninstall_rc_lines
    [ "$PURGE" = 1 ] && uninstall_fish_files
    say "  would remove:"
    uninstall_plan_lines
    if [ -n "$uninstall_kept" ]; then
      say "  would keep:"
      uninstall_kept_lines
    fi
    if [ "$PURGE" = 1 ]; then
      uninstall_outside_lines
    fi
    emit_uninstall_json 1 "$mode"
    return 0
  fi

  uninstall_refuse_inside_harness
  say "dsh uninstall ($mode)"
  say "  removing:"
  uninstall_plan_lines
  # Confirm BEFORE any change: a declined purge must leave the install intact.
  if [ "$PURGE" = 1 ] && [ "$CONFIRM_PURGE" != 1 ]; then
    printf '%s: this PERMANENTLY removes the paths above. Type "purge" to confirm: ' "$SCRIPT_NAME" >&2
    answer=""
    IFS= read -r answer || answer=""
    if [ "$answer" != "purge" ]; then
      say "dsh uninstall aborted: typed confirmation 'purge' not given; nothing was removed"
      emit_uninstall_json 0 "$mode"
      return 1
    fi
  fi

  # Never race an install or update; a live one keeps everything as it is.
  if [ -d "$PREFIX/harness" ]; then INSTALL_LOCK=1; acquire_update_lock; fi

  # The service first: it would restart a process that is merely killed.
  uninstall_services
  uninstall_stop_prefix_processes
  uninstall_rc_lines
  [ "$PURGE" = 1 ] && uninstall_fish_files

  removed=0; failed=0
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    if [ -e "$p" ] || [ -L "$p" ]; then
      if rm -rf -- "$p"; then log "removed $p"; removed=$((removed + 1)); else warn "could not remove $p"; failed=$((failed + 1)); fi
    else
      log "already absent: $p"
    fi
  done <<EOF
$uninstall_plan
EOF
  # Remove the shim directory only when it is now empty (never a user's tools).
  rmdir "$BIN_DIR" 2>/dev/null || true
  say ""
  if [ "$failed" -gt 0 ]; then
    say "dsh uninstall INCOMPLETE ($mode) — $removed path(s) removed, $failed could not be removed (see above)"
    emit_uninstall_json 0 "$mode"
    return 1
  fi
  say "dsh uninstall complete ($mode) — $removed path(s) removed"
  if [ -n "$uninstall_kept" ]; then
    say "  kept:"
    uninstall_kept_lines
  fi
  if [ "$PURGE" = 1 ]; then
    uninstall_outside_lines
  else
    say "  reinstall: re-run the installer — a re-install resumes this home"
  fi
  emit_uninstall_json 1 "$mode"
  return 0
}

# ── Defaults + dispatch ─────────────────────────────────────────────────────
# Sourcing with DSH_INSTALL_LIB_ONLY=1 defines the helpers and runs no mode;
# scratch-HOME tests of write_rc use it instead of re-implementing the logic.
# Never silent: an exported value must not masquerade as a successful install.
if [ "${DSH_INSTALL_LIB_ONLY:-0}" = 1 ]; then
  printf 'dsh-install: sourced as a library (DSH_INSTALL_LIB_ONLY=1); no install performed\n' >&2
  return 0 2>/dev/null || exit 0
fi
if [ -z "$PREFIX" ]; then PREFIX="$HOME/.dsh"; fi
if [ -z "$BIN_DIR" ]; then BIN_DIR="$HOME/.local/bin"; fi
if [ "$UPDATE_MODE" = 1 ] && { [ "$REPAIR_MODE" = 1 ] || [ "$UNINSTALL_MODE" = 1 ] || [ "$CLEAN_MODE" = 1 ]; }; then
  die "choose one of --update, --repair, --uninstall, --clean"
fi
if [ "$REPAIR_MODE" = 1 ] && { [ "$UNINSTALL_MODE" = 1 ] || [ "$CLEAN_MODE" = 1 ]; }; then
  die "choose one of --repair, --uninstall, --clean"
fi
if [ "$UNINSTALL_MODE" = 1 ] && [ "$CLEAN_MODE" = 1 ]; then
  die "choose one of --uninstall, --clean"
fi
if [ "$CHECK_ONLY" = 1 ] && [ "$REPAIR_MODE" != 1 ]; then
  die "--check applies to --repair only"
fi
if [ "$PURGE" = 1 ] && [ "$UNINSTALL_MODE" != 1 ]; then
  die "--purge applies to --uninstall only (run: --uninstall --purge)"
fi
if [ "$CONFIRM_PURGE" = 1 ] && { [ "$UNINSTALL_MODE" != 1 ] || [ "$PURGE" != 1 ]; }; then
  die "--confirm-purge applies to --uninstall --purge only"
fi
if [ -n "$MERGE_BASELINE" ] && [ "$UPDATE_MODE" != 1 ]; then
  die "--merge-baseline applies to --update only"
fi
if { [ "$UPDATE_PREPARE" = 1 ] || [ "$UPDATE_APPLY" = 1 ]; } && [ "$UPDATE_MODE" != 1 ]; then
  die "--prepare/--apply apply to --update only (run: dsh update --prepare | dsh update --apply)"
fi
if [ "$UPDATE_PREPARE" = 1 ] && [ "$UPDATE_APPLY" = 1 ]; then
  die "choose one of --prepare, --apply"
fi
if [ "$UPDATE_CANCEL" = 1 ] && { [ "$UPDATE_PREPARE" = 1 ] || [ "$UPDATE_APPLY" = 1 ] || [ "$DRY_RUN" = 1 ]; }; then
  die "choose one of --prepare, --apply, --cancel (--cancel takes no other update flag)"
fi
if [ "$UPDATE_CANCEL" = 1 ] && [ "$UPDATE_MODE" != 1 ]; then
  die "--cancel applies to --update only (run: dsh update --cancel)"
fi
if [ "$UPDATE_APPLY" = 1 ] && [ "$DRY_RUN" = 1 ]; then
  die "--dry-run does not apply to --apply (it switches and restarts; inspect the staged record $PREFIX/harness/.staged-apply.json instead)"
fi
if [ "$UPDATE_APPLY" = 1 ] && { [ -n "$FORGET_PATHS" ] || [ -n "$ACCEPT_SHIPPED_PATHS" ]; }; then
  die "--forget/--accept-shipped apply to a full update, not --apply (use them with --prepare or a plain update)"
fi
if { [ -n "$FORGET_PATHS" ] || [ -n "$ACCEPT_SHIPPED_PATHS" ]; } && [ "$UPDATE_MODE" != 1 ]; then
  die "--forget/--accept-shipped apply to --update only"
fi
if [ "$CLEAN_MODE" = 1 ]; then
  do_clean
  exit $?
fi
if [ "$UPDATE_MODE" = 0 ] && [ "$REPAIR_MODE" = 0 ] && [ "$UNINSTALL_MODE" = 0 ]; then
  if [ -z "$CHANNEL" ]; then CHANNEL=stable; fi
  if [ -z "$PROFILE" ]; then PROFILE=web; fi
  if [ -n "$PROFILE_SOURCE" ]; then PROFILE_SOURCE_REQUIRED=1; fi
  if [ -z "$PROFILE_SOURCE" ] && [ "$PROFILE" = web ] && [ -n "$DEFAULT_PROFILE_SOURCE" ]; then
    PROFILE_SOURCE="$DEFAULT_PROFILE_SOURCE"
  fi
  apply_profile_ref_default 0
else
  if [ "$UPDATE_MODE" = 1 ]; then
    if [ -z "$PROFILE" ]; then PROFILE=web; fi
  fi
fi
if [ -n "$CHANNEL" ]; then
  case "$CHANNEL" in stable|beta) :;; *) die "unknown channel: $CHANNEL (stable|beta)";; esac
fi
case "$PREFIX" in /*) :;; *) die "--prefix must be an absolute path: $PREFIX";; esac
case "$BIN_DIR" in /*) :;; *) die "--bin-dir must be an absolute path: $BIN_DIR";; esac
if [ -z "$DSH_HOME" ]; then DSH_HOME="$HOME/.dsh"; fi
case "$DSH_HOME" in /*) :;; *) die "\$DSH_HOME/--dsh-home must be an absolute path: $DSH_HOME";; esac
export DSH_HOME

# Never let the run inherit a cwd that is already gone (curl|bash from inside a
# prefix the installer replaces) or that lives inside the prefix it will wipe.
ensure_safe_cwd

# The internal --service-guard mode: the detached verifier spawned by
# delegate_service_restart. It verifies or recovers the unit and, for a
# staged apply, backfills only after the restarted Web runtime answers.
if [ "$GUARD_MODE" = 1 ]; then
  [ -n "$SERVICE_UNIT" ] || die "--service-guard needs --service-unit"
  [ -n "$GUARD_HOME" ] && export HOME="$GUARD_HOME"
  detect_os_arch
  init_log_file
  do_service_guard
  exit $?
fi

# The `dsh update --cancel` mode: stop the live run recorded in the engine run
# marker, sweep its partials, and report. It never takes the update lock (it is
# stopping the process that holds it) and never switches anything.
if [ "$UPDATE_CANCEL" = 1 ]; then
  detect_os_arch
  init_log_file
  do_cancel
  exit $?
fi

if [ "$DRY_RUN" = 1 ] && [ "$UPDATE_MODE" = 0 ] && [ "$REPAIR_MODE" = 0 ] && [ "$UNINSTALL_MODE" = 0 ]; then
  detect_os_arch
  dry_run_plan
  exit 0
fi

if [ "$UPDATE_MODE" = 1 ]; then
  do_update
elif [ "$REPAIR_MODE" = 1 ]; then
  do_repair || exit 1
elif [ "$UNINSTALL_MODE" = 1 ]; then
  do_uninstall || exit 1
else
  do_install
fi
