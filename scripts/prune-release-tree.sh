#!/usr/bin/env bash
# Prune a staged harness tree before harness-release.yml packs it into a
# prebuilt asset.
#
# The asset carries the full built workspace: a prod-only install fails the
# pruned-tree smoke boot, so this script removes only weight no shipped runtime
# path reads — VCS and non-runtime trees, source maps, incremental build
# metadata, committed specs/tests, Agent Notes, installed-package docs,
# build/dev-only node_modules packages, foreign-platform native binaries, and
# the ENPOI TUI's repo/dev artifacts. `docs/creator/` ships with the Creator
# agent. `scripts/` (the updater) and `apps/desktop*` (unresolved consumer)
# are exempt from test removal, and LICENSE files stay because third-party
# notices read them from node_modules. harness-release.yml boots the result
# before packing, and scripts/prune-release-tree.spec.ts pins every category
# and exclusion here.
#
# Usage: prune-release-tree.sh <tree-root> [--os <linux|darwin|win32>] [--arch <x64|arm64>]
# Target platform also comes from DSH_TARGET_OS / DSH_TARGET_ARCH; omitted
# values default to the current host.
set -euo pipefail

TREE=""
TARGET_OS="${DSH_TARGET_OS:-}"
TARGET_ARCH="${DSH_TARGET_ARCH:-}"

usage() {
  echo "usage: prune-release-tree.sh <tree-root> [--os <linux|darwin|win32>] [--arch <x64|arm64>]" >&2
  exit 2
}

while [ $# -gt 0 ]; do
  case "$1" in
    --os)
      [ $# -ge 2 ] || usage
      TARGET_OS="$2"
      shift 2
      ;;
    --os=*)
      TARGET_OS="${1#--os=}"
      shift
      ;;
    --arch)
      [ $# -ge 2 ] || usage
      TARGET_ARCH="$2"
      shift 2
      ;;
    --arch=*)
      TARGET_ARCH="${1#--arch=}"
      shift
      ;;
    -h|--help)
      usage
      ;;
    -*)
      echo "prune-release-tree: unknown option: $1" >&2
      exit 2
      ;;
    *)
      [ -z "$TREE" ] || usage
      TREE="$1"
      shift
      ;;
  esac
done

[ -n "$TREE" ] || usage
if [ ! -d "$TREE" ]; then
  echo "prune-release-tree: not a directory: $TREE" >&2
  exit 2
fi

if [ -z "$TARGET_OS" ]; then
  case "$(uname -s)" in
    Darwin) TARGET_OS=darwin ;;
    MINGW*|MSYS*|CYGWIN*|Windows_NT) TARGET_OS=win32 ;;
    *) TARGET_OS=linux ;;
  esac
fi
if [ -z "$TARGET_ARCH" ]; then
  case "$(uname -m)" in
    arm64|aarch64) TARGET_ARCH=arm64 ;;
    *) TARGET_ARCH=x64 ;;
  esac
fi
case "$TARGET_OS" in
  linux|darwin|win32) : ;;
  *)
    echo "prune-release-tree: unsupported target os: $TARGET_OS (expected linux|darwin|win32)" >&2
    exit 2
    ;;
esac
case "$TARGET_ARCH" in
  x64|arm64) : ;;
  *)
    echo "prune-release-tree: unsupported target arch: $TARGET_ARCH (expected x64|arm64)" >&2
    exit 2
    ;;
esac

# VCS metadata and trees the smoke does not run.
rm -rf "$TREE/.git" "$TREE/snapshots" "$TREE/benchmarks" \
       "$TREE/python" "$TREE/website" "$TREE/dist" "$TREE/coverage"
if [ -L "$TREE/docs" ]; then
  rm -f "$TREE/docs"
elif [ -d "$TREE/docs" ]; then
  find "$TREE/docs" -mindepth 1 -maxdepth 1 ! -name creator -exec rm -rf {} +
fi

find_release_tree() {
  find "$TREE" -path "$TREE/docs/creator" -prune -o "$@"
}

# Per-device settings patches are operator state (another machine's MCP
# servers and capability flags); the live profile reads its own copy from the
# installed profile directory, and a missing patch means empty input to the
# merge engine. A release must never carry them, or every device stages
# another device's patch next to its runtime tree.
rm -rf "$TREE/profile/web/device-patches"

# The desktop publisher app is CI-only (it publishes installers/website to
# Tencent COS/EdgeOne from release workflows); dsh, dsh web, dsh tui and every
# mounted profile plugin resolve none of it.
rm -rf "$TREE/apps/desktop-publisher"

# Source maps and incremental build metadata are never loaded by the runtime.
find_release_tree -type f \( -name '*.map' -o -name '*.tsbuildinfo' \) -exec rm -f {} +

# Agent Notes are repository documentation; only JSDoc comment links point at
# them. `.agents/skills` stays: the harness loads skills.
rm -rf "$TREE/.agents/notes"

# Committed specs and test trees serve repository development only. Both finds
# skip installed dependencies and the two trees that stay whole: `scripts/`
# (the updater) and `apps/desktop*` (unresolved consumer).
find_release_tree \
  \( -path '*/node_modules' -o -path '*/node_modules/*' \) -prune -o \
  -path "$TREE/scripts" -prune -o \
  -path "$TREE/apps/desktop*" -prune -o \
  -type d \( -name tests -o -name __tests__ \) -prune -exec rm -rf {} +
find_release_tree \
  \( -path '*/node_modules' -o -path '*/node_modules/*' \) -prune -o \
  -path "$TREE/scripts" -prune -o \
  -path "$TREE/apps/desktop*" -prune -o \
  -type f \( \
    -name '*.spec.ts' -o -name '*.spec.tsx' -o -name '*.spec.mts' -o -name '*.spec.cts' \
    -o -name '*.spec.js' -o -name '*.spec.mjs' -o -name '*.spec.cjs' \
    -o -name '*.test.ts' -o -name '*.test.tsx' -o -name '*.test.mts' -o -name '*.test.cts' \
    -o -name '*.test.js' -o -name '*.test.mjs' -o -name '*.test.cjs' \
  \) -exec rm -f {} +

# ENPOI TUI: repo reports/guides/docs/captures, uncompiled sources, build
# scripts, and the vendored dsh-std build tree are not read by the compiled
# launcher (`bin/dsh-tui.js` -> `lib/types/dsh-adapter/host-entry.js`). The
# runtime keeps lib/, bin/, cli/, assets/, locale/, presets/, tui-profile/,
# vendor/dsh-std/packages (built @dsh-std libs), cordis*.yml, LICENSE/NOTICE.
TUI="$TREE/apps/enpoi-tui"
if [ -d "$TUI" ]; then
  rm -rf "$TUI/captures" "$TUI/docs" "$TUI/guide" "$TUI/src" "$TUI/scripts" \
         "$TUI/THIRD_PARTY_LICENSES" "$TUI/vendor/dsh-std/node_modules"
  find "$TUI" -maxdepth 1 \( -type f -o -type l \) \( \
    -name 'WAVE*-REPORT.md' -o -name '*-REPORT.md' -o \
    -name 'SYNC-FIXES-MERGE.md' -o -name 'TRY-IT.md' -o -name 'ADAPTER.md' -o \
    -name 'AGENTS.md' -o -name 'CLAUDE.md' -o -name 'CODE_OF_CONDUCT*.md' -o \
    -name 'HOST-API-GAPS.md' -o -name 'README*.md' \
  \) -exec rm -f {} +
fi

# Package documentation inside installed dependencies. LICENSE files stay:
# third-party notice tooling reads them from node_modules. Only doc extensions
# match, because runtime code ships `history.js`/`History.d.ts`-style modules.
find_release_tree -path '*/node_modules/*' -type f \( \
  -iname 'readme.md' -o -iname 'readme.markdown' -o \
  -iname 'changelog.md' -o -iname 'changelog.markdown' -o \
  -iname 'history.md' -o -iname 'history.markdown' -o \
  -iname 'changes.md' -o -iname 'changes.markdown' \
  \) -exec rm -f {} +

# Optional native vendor binaries for uninstalled/optional subagent providers.
# Codex and Claude-Code are optional plugins with heavy platform CLIs; pruning
# them from the prebuilt release asset frees ~526 MB of uncompressed binaries.
# Users who explicitly install those bundles in a profile can install them on demand.
find_release_tree -path '*/node_modules/*' -type d \( \
  -name '@openai+codex*' -o \
  -name '@anthropic-ai+claude-agent-sdk*' -o \
  -name 'codex-linux-*' -o \
  -name 'codex-darwin-*' -o \
  -name 'codex-win32-*' \
\) -prune -exec rm -rf {} +

# Documentation generation dependencies (Mermaid) not needed by the runtime (~117 MB).
find_release_tree -path '*/node_modules/*' -type d \( \
  -name 'mermaid*' -o \
  -name '@mermaid-js*' -o \
  -name 'vitepress-plugin-mermaid*' \
\) -prune -exec rm -rf {} +

# Optional LibreOffice kit wasm engine (~146 MB uncompressed).
# Office-to-PDF conversion can be installed or downloaded on demand.
find_release_tree -path '*/node_modules/*' -type d \( \
  -name '@deepseek-ai+libreoffice-kit-wasm*' \
\) -prune -exec rm -rf {} +

# Build/dev/packaging-only packages verified absent from every shipped
# runtime path (rg across packages/, apps/, profile/ and the built lib/dist):
#   electron-winstaller (Electron installer packaging)
#   lefthook* (git hooks)
#   oxlint* / @oxlint* (linter + tsgolint binding)
#   typescript (tsc/typert generator/tooling only; tsx bundles its own parser,
#     jiti uses babel, runtime ships compiled lib/ only)
#   @rolldown* / rolldown* (tsdown/vite bundler)
#   tencentcloud-sdk-nodejs-* (desktop-publisher/website CI; NOT @tencentcloud/tmeet)
#   onnxruntime-web (browser-only wasm runtime; node entry ignores it)
#   simple-icons (build-time data bundled into client artifacts)
# Kept on purpose: chrome-devtools-frontend/mcp, playwright, playwright-core,
# @trycua/cua-driver*, sherpa-onnx*, node-pty, pnpm, @tencentcloud/tmeet.
while IFS= read -r pnpm_dir; do
  [ -n "$pnpm_dir" ] || continue
  for entry in "$pnpm_dir"/*; do
    [ -d "$entry" ] || continue
    [ -L "$entry" ] && continue
    name="${entry##*/}"
    drop=0
    case "$name" in
      electron-winstaller@*) drop=1 ;;
      lefthook@*|lefthook-*@*) drop=1 ;;
      oxlint@*|oxlint-tsgolint@*|@oxlint+*|@oxlint-tsgolint+*) drop=1 ;;
      typescript@*) drop=1 ;;
      @rolldown+*|rolldown@*|rolldown-plugin-dts@*) drop=1 ;;
      tencentcloud-sdk-nodejs-*@*) drop=1 ;;
      onnxruntime-web@*) drop=1 ;;
      simple-icons@*) drop=1 ;;
      @img+sharp-libvips-*)
        case "$name" in "@img+sharp-libvips-${TARGET_OS}-${TARGET_ARCH}@"*) : ;; *) drop=1 ;; esac
        ;;
      @img+sharp-*)
        case "$name" in "@img+sharp-${TARGET_OS}-${TARGET_ARCH}@"*) : ;; *) drop=1 ;; esac
        ;;
    esac
    if [ "$drop" = 1 ]; then
      rm -rf "$entry"
    fi
  done
done < <(find_release_tree -type d -path '*/node_modules/.pnpm' -print 2>/dev/null)

# onnxruntime-node: keep only the target platform/arch native binding and drop
# GPU-only provider binaries (CUDA/TensorRT) everywhere — embeddings run on CPU
# only. The macOS CPU dylib and binding stay intact.
while IFS= read -r onnx_dir; do
  [ -n "$onnx_dir" ] || continue
  for napi in "$onnx_dir"/bin/napi-v*; do
    [ -d "$napi" ] || continue
    for os_dir in "$napi"/*; do
      [ -d "$os_dir" ] || continue
      if [ "${os_dir##*/}" != "$TARGET_OS" ]; then
        rm -rf "$os_dir"
        continue
      fi
      for arch_dir in "$os_dir"/*; do
        [ -d "$arch_dir" ] || continue
        [ "${arch_dir##*/}" = "$TARGET_ARCH" ] || rm -rf "$arch_dir"
      done
    done
    find "$napi" -type f \( -name '*cuda*' -o -name '*tensorrt*' \) -delete
    # Windows ONNX Runtime ships DirectML (GPU) and its DirectX shader
    # compilers alongside the CPU runtime. Embeddings are CPU-only (the CPU
    # onnxruntime.dll imports none of them), so strip DirectML/dxcompiler/dxil
    # case-insensitively (~38-42 MB per Windows target) and prove CPU loading
    # in windows-smoke.yml.
    if [ "$TARGET_OS" = win32 ]; then
      find "$napi" -type f \( -iname '*directml*' -o -iname '*dxcompiler*' -o -iname '*dxil*' \) -delete
    fi
  done
done < <(find_release_tree -type d -path '*/node_modules/onnxruntime-node' -print 2>/dev/null)

# @tencentcloud/tmeet (Tencent Meeting plugin) ships one CLI binary per
# platform; keep only the target platform's executable.
TMEET_BIN=""
TMEET_DROP_ALL=0
case "${TARGET_OS}-${TARGET_ARCH}" in
  linux-x64) TMEET_BIN="tmeet-Linux-x86_64" ;;
  linux-arm64) TMEET_BIN="tmeet-Linux-ARM64" ;;
  darwin-arm64) TMEET_BIN="tmeet-macOS-AppleSilicon" ;;
  darwin-x64) TMEET_BIN="tmeet-macOS-Intel" ;;
  win32-x64) TMEET_BIN="tmeet-Windows-x86_64.exe" ;;
  # @tencentcloud/tmeet ships no Windows ARM64 binary (x64 runs under
  # emulation on the host only when a binary exists); drop the foreign
  # binaries cleanly without failing the release.
  win32-arm64) TMEET_DROP_ALL=1 ;;
esac
if [ -n "$TMEET_BIN" ] || [ "$TMEET_DROP_ALL" = 1 ]; then
  while IFS= read -r tmeet_dir; do
    [ -n "$tmeet_dir" ] || continue
    [ -d "$tmeet_dir/dist" ] || continue
    for bin in "$tmeet_dir"/dist/tmeet-*; do
      [ -e "$bin" ] || continue
      if [ "$TMEET_DROP_ALL" = 1 ] || [ "${bin##*/}" != "$TMEET_BIN" ]; then rm -f "$bin"; fi
    done
  done < <(find_release_tree -type d -path '*/node_modules/@tencentcloud/tmeet' -print 2>/dev/null)
fi

# node-pty ships prebuilds for every OS/arch (including Windows .pdb debug
# symbols); keep only the target pair.
while IFS= read -r prebuilds; do
  [ -n "$prebuilds" ] || continue
  for os_dir in "$prebuilds"/*; do
    [ -d "$os_dir" ] || continue
    if [ "${os_dir##*/}" != "${TARGET_OS}-${TARGET_ARCH}" ]; then
      rm -rf "$os_dir"
    fi
  done
  find "$prebuilds" -type f -name '*.pdb' -delete
done < <(find_release_tree -type d -path '*/node_modules/node-pty/prebuilds' -print 2>/dev/null)

# Clean up broken symlinks in node_modules left by pruned packages. The Windows
# release is packed symlink-free (scripts/lifecycle/pack-windows-release.mjs
# dereferences the tree before zipping), so a host without functional symlink
# support only skips this best-effort sweep.
if [ -d "$TREE/node_modules" ]; then
  find "$TREE/node_modules" -type l 2>/dev/null | while read -r link; do
    [ -e "$link" ] || rm -f "$link" 2>/dev/null || true
  done
fi
if [ -d "$TUI/node_modules" ] 2>/dev/null; then
  find "$TUI/node_modules" -type l 2>/dev/null | while read -r link; do
    [ -e "$link" ] || rm -f "$link" 2>/dev/null || true
  done
fi
