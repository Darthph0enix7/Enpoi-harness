#!/usr/bin/env bash
# Rebuild or verify every enpoi-* profile plugin bundle with the canonical
# esbuild flags.
#
# Harness packages and schemastery stay external (they resolve at runtime from
# the profile's node_modules links into the harness workspace); everything else
# is inlined. Run after any plugin source port, then restart dsh-web.service.
#
# Packages whose manifest declares `scripts.build:types` are declaration
# producers: a source rebuild first runs the local TypeScript compiler and the
# package's known `scripts/rewrite-dts-imports.mjs` postprocess, then bundles
# JS. A verified prebuilt install skips both tools. The fingerprint map covers
# the emitted declarations, so a missing or changed `.d.ts` cannot verify.
#
# Freshness is content-based, not mtime-based. `scripts/profile-bundle-
# fingerprint.mjs` writes one map at `<profile-root>/.bundle-fingerprints.json`
# with, per plugin, a SHA-256 of the build inputs (src TypeScript/JavaScript/
# JSON plus package.json/tsconfig.json; producers also hash scripts/**/*.mjs),
# a SHA-256 of lib/index.js, and a SHA-256 of the canonical build flags.
# Producers additionally record a SHA-256 over every emitted lib/**/*.d.ts. A
# shipped prebuilt bundle is skipped only when every recorded value matches, so
# a source edit with a preserved timestamp still rebuilds and a
# truncated/tampered bundle or declaration is restored. Missing entries request
# a build: source checkouts and older installs can never silently keep a stale
# bundle.
#
# A build hashes its sources before esbuild and again before publishing the
# temporary output. If the hash moved, the temporary bundle is discarded and
# the previous lib/index.js plus fingerprint stay in place. The record step
# also revalidates that pre-build hash, so a build cannot bless bytes from one
# source revision with a hash from another. Source symlinks are rejected by the
# helper rather than silently ignored.
#
# The release workflow passes FORCE_BUILD=1. That is the authoritative
# all-bundle build: every lib/index.js is regenerated and every fingerprint is
# rewritten before the artifact is staged, so the shipped map describes the
# bytes in that tarball. Prebuilt installs then verify that map without needing
# esbuild.
#
# esbuild is deliberately resolved as an argv array, never a command string:
# paths with spaces stay a single executable argument. ESBUILD_BIN, when set,
# is one executable path (or a JS entry run with node). There is no
# `pnpm exec`/`npm exec` fallback because those commands may install into the
# profile; changed sources need a real esbuild binary, and a verified prebuilt
# release needs none.
#
# Usage: bash build-plugins.sh [profile-root]
# Env: FORCE_BUILD=1  rebuild every bundle even when its fingerprint matches
#      VERIFY_ONLY=1  rebuild every bundle to a temporary file and FAIL when it
#                     differs from the committed lib/index.js (no writes)
#      ESBUILD_BIN=/path/to/esbuild  explicit esbuild binary (single path)
set -u

PROFILE_ROOT_INPUT="${1:-$HOME/.dsh/profiles/web}"
if ! PROFILE_ROOT="$(cd "$PROFILE_ROOT_INPUT" 2>/dev/null && pwd -P)"; then
  echo "FAIL profile root is not a directory: $PROFILE_ROOT_INPUT" >&2
  exit 1
fi
PACKAGES_DIR="$PROFILE_ROOT/packages"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
FINGERPRINT_HELPER="$SCRIPT_DIR/scripts/profile-bundle-fingerprint.mjs"
FINGERPRINT_FILE="$PROFILE_ROOT/.bundle-fingerprints.json"

if [ ! -d "$PACKAGES_DIR" ]; then
  echo "FAIL profile has no packages directory: $PACKAGES_DIR" >&2
  exit 1
fi
if [ ! -f "$FINGERPRINT_HELPER" ]; then
  echo "FAIL profile fingerprint helper is missing: $FINGERPRINT_HELPER" >&2
  exit 1
fi

NODE_BIN="${NODE_BIN:-${NODE:-node}}"
# Build lanes often export NODE_BIN as the Node *installation directory* (for
# example /opt/node-v24/bin or /opt/node-v24). Accept that form instead of
# executing the directory as if it were the binary.
if [ -d "$NODE_BIN" ]; then
  if [ -x "$NODE_BIN/bin/node" ]; then
    NODE_BIN="$NODE_BIN/bin/node"
  elif [ -x "$NODE_BIN/node" ]; then
    NODE_BIN="$NODE_BIN/node"
  else
    echo "FAIL NODE_BIN is a directory with no node binary: $NODE_BIN" >&2
    exit 1
  fi
fi
case "$NODE_BIN" in
  */*) ;;
  *) NODE_BIN="$(command -v "$NODE_BIN" 2>/dev/null || printf '%s' "$NODE_BIN")" ;;
esac
if [ ! -f "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  echo "FAIL node is not executable: $NODE_BIN" >&2
  exit 1
fi

# Using the helper as the flag source keeps the hashed argv and the argv passed
# to esbuild identical.
if ! FLAGS_OUT="$("$NODE_BIN" "$FINGERPRINT_HELPER" flags 2>&1)"; then
  echo "FAIL could not read canonical build flags: $FLAGS_OUT" >&2
  exit 1
fi
BUILD_ARGS=()
while IFS= read -r flag; do
  [ -n "$flag" ] && BUILD_ARGS[${#BUILD_ARGS[@]}]="$flag"
done <<< "$FLAGS_OUT"
if [ ${#BUILD_ARGS[@]} -eq 0 ]; then
  echo "FAIL canonical build flag list is empty" >&2
  exit 1
fi

# Locate esbuild directly. Keep each candidate as an argv element so a path
# containing spaces is never split; the old `ESBUILD_BIN='node path'` string
# form is intentionally gone.
ESBUILD_CMD=()
if [ -n "${ESBUILD_BIN:-}" ]; then
  if [ -x "$ESBUILD_BIN" ]; then
    ESBUILD_CMD=("$ESBUILD_BIN")
  elif [ -f "$ESBUILD_BIN" ]; then
    ESBUILD_CMD=("$NODE_BIN" "$ESBUILD_BIN")
  else
    echo "FAIL ESBUILD_BIN is not a file: $ESBUILD_BIN" >&2
    exit 1
  fi
elif [ -x "$PROFILE_ROOT/node_modules/.bin/esbuild" ]; then
  ESBUILD_CMD=("$PROFILE_ROOT/node_modules/.bin/esbuild")
elif [ -n "${HARNESS_ROOT:-}" ] && [ -x "$HARNESS_ROOT/node_modules/.bin/esbuild" ]; then
  ESBUILD_CMD=("$HARNESS_ROOT/node_modules/.bin/esbuild")
# pnpm's hoisted fallback store: the release workflow installs only the root
# workspace, so profile-local bins are absent on the runner; the root store
# still links every hoisted bin (esbuild ships as a vite/vitest dependency).
elif [ -n "${HARNESS_ROOT:-}" ] && [ -x "$HARNESS_ROOT/node_modules/.pnpm/node_modules/.bin/esbuild" ]; then
  ESBUILD_CMD=("$HARNESS_ROOT/node_modules/.pnpm/node_modules/.bin/esbuild")
elif [ -x "$PROFILE_ROOT/../../harness/current/node_modules/.bin/esbuild" ]; then
  ESBUILD_CMD=("$PROFILE_ROOT/../../harness/current/node_modules/.bin/esbuild")
elif [ -f "$PROFILE_ROOT/node_modules/esbuild/bin/esbuild" ]; then
  ESBUILD_CMD=("$NODE_BIN" "$PROFILE_ROOT/node_modules/esbuild/bin/esbuild")
elif [ -n "${HARNESS_ROOT:-}" ] && [ -f "$HARNESS_ROOT/node_modules/esbuild/bin/esbuild" ]; then
  ESBUILD_CMD=("$NODE_BIN" "$HARNESS_ROOT/node_modules/esbuild/bin/esbuild")
elif [ -f "$PROFILE_ROOT/../../harness/current/node_modules/esbuild/bin/esbuild" ]; then
  ESBUILD_CMD=("$NODE_BIN" "$PROFILE_ROOT/../../harness/current/node_modules/esbuild/bin/esbuild")
elif command -v esbuild >/dev/null 2>&1; then
  ESBUILD_CMD=("$(command -v esbuild)")
fi

# Compiler identity is recorded with each built bundle. A verify run compares
# fresh bytes only when it rebuilds with the same compiler; an older map without
# an identity still proves the committed output hash.
ESBUILD_ID=""
if [ ${#ESBUILD_CMD[@]} -gt 0 ]; then
  ESBUILD_ID="$("${ESBUILD_CMD[@]}" --version 2>/dev/null || true)"
fi

# Declaration emit is opt-in per producer manifest (`scripts.build:types`). The
# build runs the known tsc entry and an optional known postprocess module as
# direct argv; it never evaluates the manifest string through a shell and never
# invokes pnpm. A verified prebuilt install skips both tsc and esbuild.
TSC_JS=""
for candidate in \
  "$PROFILE_ROOT/node_modules/typescript/lib/tsc.js" \
  "${HARNESS_ROOT:-}/node_modules/typescript/lib/tsc.js" \
  "$PROFILE_ROOT/../../harness/current/node_modules/typescript/lib/tsc.js"; do
  if [ -n "$candidate" ] && [ -f "$candidate" ]; then
    TSC_JS="$candidate"
    break
  fi
done

ERRDIR="$(mktemp -d "${TMPDIR:-/tmp}/dsh-profile-build.XXXXXX")" || exit 1
TMP_OUT=""
# VERIFY_ONLY compares a fresh build with the committed artifact without
# publishing either the bundle or a new fingerprint.
VERIFY_ONLY="${VERIFY_ONLY:-0}"

file_sha() {
  "$NODE_BIN" -e 'const {createHash}=require("node:crypto"); const fs=require("node:fs"); const h=createHash("sha256"); h.update(fs.readFileSync(process.argv[1])); process.stdout.write(h.digest("hex"))' "$1"
}

cleanup() {
  if [ -n "${TMP_OUT:-}" ]; then
    rm -f "$TMP_OUT"
  fi
}
trap cleanup EXIT

# A producer opts into declarations through its manifest. This only reads the
# manifest; the actual build is the fixed tsc argv below, never that string.
is_declaration_producer() {
  "$NODE_BIN" -e 'const fs=require("node:fs"); const manifest=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); process.exit(manifest.scripts && typeof manifest.scripts["build:types"]==="string" ? 0 : 1)' "$1/package.json" >/dev/null 2>&1
}

# Build declarations for one producer before its JS bundle. A missing compiler
# or missing tsconfig is an explicit failure, never a silent/untyped success.
build_declarations() {
  local pkg="$1"
  local package_dir="$PACKAGES_DIR/$pkg"
  if [ ! -f "$package_dir/tsconfig.json" ]; then
    echo "FAIL $pkg  — build:types requires tsconfig.json"
    return 1
  fi
  if [ -z "$TSC_JS" ]; then
    echo "FAIL $pkg  — TypeScript compiler not found; declarations cannot be rebuilt"
    echo "     Prebuilt declarations verify from $FINGERPRINT_FILE; edited producer sources need typescript."
    return 1
  fi
  # Keep the last verified declarations intact when type checking fails.
  if ! (cd "$package_dir" && "$NODE_BIN" "$TSC_JS" -p tsconfig.json --noEmitOnError >"$ERRDIR/types-$pkg.err" 2>&1); then
    echo "FAIL $pkg  — declaration build failed"
    sed -n '1,5p' "$ERRDIR/types-$pkg.err"
    return 1
  fi
  if [ -f "$package_dir/scripts/rewrite-dts-imports.mjs" ]; then
    if ! "$NODE_BIN" "$package_dir/scripts/rewrite-dts-imports.mjs"; then
      echo "FAIL $pkg  — declaration postprocess failed"
      return 1
    fi
  fi
  if ! "$NODE_BIN" -e 'const fs=require("node:fs"); const path=require("node:path"); const manifest=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); const target=manifest.exports?.["."]?.types ?? manifest.types; if (typeof target !== "string") process.exit(1); const info=fs.statSync(path.join(process.argv[2], target)); if (!info.isFile() || info.size === 0) process.exit(1)' "$package_dir/package.json" "$package_dir"; then
    echo "FAIL $pkg  — declaration build produced no exported types"
    return 1
  fi
  return 0
}

cd "$PACKAGES_DIR" || exit 1

fail=0
# Only the version-owned release tree gets the worker resolver links. Never
# project the human profile's node_modules (which may point at another release).
if [ -f "$SCRIPT_DIR/../../scripts/worker-release-links.mjs" ] && [ "$PROFILE_ROOT" = "$SCRIPT_DIR" ]; then
  "$NODE_BIN" "$SCRIPT_DIR/../../scripts/worker-release-links.mjs" || exit 1
fi
# A source release checkout has no profile dependency install, so a
# `build:types` producer cannot resolve the harness `@deepseek-ai/*` peers its
# runtime bundle externalizes. Project those links the way an installed profile
# carries them, before any declaration build. An installed profile already has
# the links; the helper only fills missing/inside-tree rows.
if [ -f "$SCRIPT_DIR/../../scripts/profile-release-links.mjs" ] && [ "$PROFILE_ROOT" = "$SCRIPT_DIR" ]; then
  "$NODE_BIN" "$SCRIPT_DIR/../../scripts/profile-release-links.mjs" "$PROFILE_ROOT" "${HARNESS_ROOT:-$SCRIPT_DIR/../..}" || exit 1
fi
for dir in enpoi-*/; do
  [ -d "$dir" ] || continue
  pkg="${dir%/}"
  [ -f "$pkg/src/index.ts" ] || { echo "SKIP (no src/index.ts): $pkg"; continue; }

  build_reason=""
  if [ "$VERIFY_ONLY" = 1 ]; then
    # First prove the committed bytes still match their recorded hash. That is
    # the truncation/tamper check the release artifact must pass.
    check_out="$("$NODE_BIN" "$FINGERPRINT_HELPER" check "$PROFILE_ROOT" "$pkg" 2>&1)"
    check_rc=$?
    if [ "$check_rc" -ne 0 ]; then
      echo "FAIL $pkg  — committed fingerprint check failed: $check_out"
      fail=1
      continue
    fi
    recorded_compiler="$("$NODE_BIN" -e 'const fs=require("node:fs"); const map=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(String(map.packages?.[process.argv[2]]?.compiler ?? ""))' "$FINGERPRINT_FILE" "$pkg" 2>/dev/null || true)"
    if [ -z "$ESBUILD_ID" ] || [ "$recorded_compiler" != "$ESBUILD_ID" ]; then
      echo "OK   $pkg  (committed hash verified; fresh-byte diff skipped: compiler identity ${recorded_compiler:-unrecorded} vs ${ESBUILD_ID:-unavailable})"
      continue
    fi
    build_reason="verify: committed bundle vs fresh build"
  elif [ "${FORCE_BUILD:-0}" = 1 ]; then
    build_reason="forced by FORCE_BUILD=1"
  else
    check_out="$("$NODE_BIN" "$FINGERPRINT_HELPER" check "$PROFILE_ROOT" "$pkg" 2>&1)"
    check_rc=$?
    if [ "$check_rc" -eq 0 ]; then
      echo "OK   $pkg  ($(du -h "$pkg/lib/index.js" | cut -f1)) (prebuilt fingerprint verified)"
      continue
    fi
    if [ "$check_rc" -ne 3 ]; then
      echo "FAIL $pkg  — fingerprint check failed: $check_out"
      fail=1
      continue
    fi
    build_reason="${check_out#STALE $pkg: }"
    [ "$build_reason" = "$check_out" ] && build_reason="$check_out"
  fi

  # A prebuilt release ships a hash-valid bundle but no build tools. If the
  # shipped source baseline is known, a stale source fingerprint is almost
  # always an operator edit or a stray file (the release itself never ships
  # stale sources). Keeping a verified bundle is always safe: reconcile the
  # live sources to the shipped tree, preserving each drifted/stray file as
  # `<file>.user-<ts>`, and never abort the whole update for lack of a
  # compiler when the prebuilt artifacts are intact.
  if [ ${#ESBUILD_CMD[@]} -eq 0 ] && [ -n "${DSH_SHIPPED_PROFILE:-}" ]; then
    shipped_pkg="$DSH_SHIPPED_PROFILE/packages/$pkg"
    if [ -d "$shipped_pkg" ]; then
      prebuilt_out="$("$NODE_BIN" "$FINGERPRINT_HELPER" check-bundle "$PROFILE_ROOT" "$pkg" 2>&1)"
      prebuilt_rc=$?
      if [ "$prebuilt_rc" -eq 0 ]; then
        ts="$(date +%Y%m%d-%H%M%S)"
        if reconcile_out="$("$NODE_BIN" "$FINGERPRINT_HELPER" reconcile-sources "$PROFILE_ROOT" "$pkg" "$shipped_pkg" "$ts" 2>&1)"; then
          while IFS= read -r line; do
            [ -n "$line" ] && echo "WARN $pkg  — $line"
          done <<< "$reconcile_out"
          echo "WARN $pkg  — source inputs differed ($build_reason); kept the verified prebuilt bundle and preserved edits as .user-$ts"
        else
          echo "WARN $pkg  — could not reconcile sources ($reconcile_out); keeping the verified prebuilt bundle"
        fi
        if verify_out="$("$NODE_BIN" "$FINGERPRINT_HELPER" check "$PROFILE_ROOT" "$pkg" 2>&1)"; then
          echo "OK   $pkg  ($(du -h "$pkg/lib/index.js" | cut -f1)) (prebuilt fingerprint verified after source reconcile)"
        else
          # The bundle itself is intact; source-only drift must never fail an
          # update with no build tools available.
          echo "OK   $pkg  ($(du -h "$pkg/lib/index.js" | cut -f1)) (verified prebuilt kept; sources still differ)"
        fi
        continue
      fi
    fi
  fi

  # Capture the inputs before esbuild reads them. This also rejects a
  # symlinked/otherwise unhashable source explicitly instead of building a
  # bundle whose freshness cannot be verified.
  source_before="$("$NODE_BIN" "$FINGERPRINT_HELPER" source-hash "$PROFILE_ROOT" "$pkg" 2>&1)"
  source_rc=$?
  if [ "$source_rc" -ne 0 ]; then
    echo "FAIL $pkg  — source fingerprint failed: $source_before"
    fail=1
    continue
  fi

  if [ "$VERIFY_ONLY" != 1 ] && is_declaration_producer "$pkg"; then
    if ! build_declarations "$pkg"; then
      fail=1
      continue
    fi
  fi

  if [ ${#ESBUILD_CMD[@]} -eq 0 ]; then
    echo "FAIL $pkg  — esbuild not found; cannot rebuild ($build_reason)"
    echo "     Prebuilt bundles verify from $FINGERPRINT_FILE; edited sources need an esbuild binary."
    fail=1
    continue
  fi

  if ! mkdir -p "$pkg/lib"; then
    echo "FAIL $pkg  — cannot create $pkg/lib"
    fail=1
    continue
  fi
  if ! TMP_OUT="$(mktemp "$PROFILE_ROOT/packages/$pkg/lib/.index.js.XXXXXX")"; then
    echo "FAIL $pkg  — cannot create a temporary output file"
    fail=1
    continue
  fi
  # mktemp creates 0600; the bundle keeps normal readable artifact permissions.
  chmod 0644 "$TMP_OUT" 2>/dev/null || true

  echo "BUILD $pkg  ($build_reason)"
  build_ok=0
  if (cd "$pkg" && "${ESBUILD_CMD[@]}" "${BUILD_ARGS[@]}" "--outfile=$TMP_OUT" --log-level=warning 2>"$ERRDIR/build-$pkg.err"); then
    build_ok=1
  fi

  if [ "$build_ok" = 1 ] && [ -s "$TMP_OUT" ]; then
    source_after="$("$NODE_BIN" "$FINGERPRINT_HELPER" source-hash "$PROFILE_ROOT" "$pkg" 2>&1)"
    source_after_rc=$?
    if [ "$source_after_rc" -ne 0 ]; then
      rm -f "$TMP_OUT"
      TMP_OUT=""
      echo "FAIL $pkg  — source fingerprint failed after build: $source_after"
      fail=1
      continue
    fi
    if [ "$source_after" != "$source_before" ]; then
      rm -f "$TMP_OUT"
      TMP_OUT=""
      echo "FAIL $pkg  — source inputs changed during build; previous bundle and fingerprint preserved"
      fail=1
      continue
    fi
    if [ "$VERIFY_ONLY" = 1 ]; then
      fresh_sha="$(file_sha "$TMP_OUT")"
      committed_sha="$(file_sha "$pkg/lib/index.js" 2>/dev/null || true)"
      if [ "$fresh_sha" = "$committed_sha" ]; then
        echo "OK   $pkg  (committed bundle matches a fresh build)"
      else
        echo "FAIL $pkg  — committed bundle differs from a fresh build (committed ${committed_sha:-missing}, fresh $fresh_sha)"
        fail=1
      fi
      rm -f "$TMP_OUT"
      TMP_OUT=""
    elif mv -f "$TMP_OUT" "$pkg/lib/index.js"; then
      TMP_OUT=""
      if record_out="$(PROFILE_ESBUILD_ID="$ESBUILD_ID" "$NODE_BIN" "$FINGERPRINT_HELPER" record "$PROFILE_ROOT" "$pkg" "$source_before" 2>&1)"; then
        echo "OK   $pkg  ($(du -h "$pkg/lib/index.js" | cut -f1))"
      else
        echo "FAIL $pkg  — lib/index.js rebuilt but fingerprint record failed: $record_out"
        fail=1
      fi
    else
      rm -f "$TMP_OUT"
      TMP_OUT=""
      echo "FAIL $pkg  — could not move the rebuilt bundle into $pkg/lib/index.js"
      fail=1
    fi
  else
    rm -f "$TMP_OUT"
    TMP_OUT=""
    echo "FAIL $pkg  — see $ERRDIR/build-$pkg.err"
    sed -n '1,5p' "$ERRDIR/build-$pkg.err"
    fail=1
  fi
done
[ "$fail" = 0 ] && rm -rf "$ERRDIR"
exit $fail
