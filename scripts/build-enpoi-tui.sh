#!/usr/bin/env bash
# Build the vendored ENPOI Harness TUI (apps/enpoi-tui) for the release tree.
#
# The TUI is a self-contained nested pnpm project: it speaks the Host's Remote
# protocol and is deliberately NOT part of the harness workspace/lockfile, so
# its peer line cannot force a second copy of the harness packages. After the
# production install this script links the needed @deepseek-ai workspace
# packages into the app so the compiled client shares the Host's module
# identity (one Cordis instance) instead of downloading a registry duplicate.
#
# Usage: bash scripts/build-enpoi-tui.sh [--no-compile]
#
# DSH_TUI_COPY_LINKS=1 copies each workspace package into
# node_modules/@deepseek-ai/<name> instead of creating a relative symlink
# (the Windows release build is symlink-free; Unix keeps the symlinks).
# DSH_TUI_STICK=1 builds the symlink-free hoisted runtime closure the USB
# stick stages (the dev install stays on the default linker).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP="$ROOT/apps/enpoi-tui"
COMPILE=1
[ "${1:-}" = "--no-compile" ] && COMPILE=0
COPY_LINKS="${DSH_TUI_COPY_LINKS:-0}"
STICK="${DSH_TUI_STICK:-0}"
case "$(uname -s 2>/dev/null || true)" in
  MINGW*|MSYS*|CYGWIN*|Windows_NT) [ -n "${DSH_TUI_COPY_LINKS:-}" ] || COPY_LINKS=1 ;;
esac
# The USB stick ships a symlink-free, hoisted runtime closure. Keep the dev
# install (and its nested vendor build) on the default linker; only the prod
# install and the workspace copies need the stick layout.
[ "$STICK" = 1 ] && COPY_LINKS=1

if [ ! -f "$APP/package.json" ]; then
  echo "build-enpoi-tui: missing $APP/package.json" >&2
  exit 2
fi

cd "$APP"

# Symlink-free copy mode also asks pnpm for a hoisted flat node_modules (no
# junctions) so the Windows zip carries no links and packing stays linear.
LINKER_FLAGS=()
if [ "$COPY_LINKS" = 1 ] && [ "$STICK" != 1 ]; then
  export pnpm_config_node_linker=hoisted
  LINKER_FLAGS=(--config.node-linker=hoisted)
fi

# 1. Full install for the compiler (tsx/typescript/tsdown); the 664 MB dev tree
#    is transient and never shipped. Start clean: a previous --prod prune leaves
#    pnpm's install state thinking the dev tree is present.
rm -rf node_modules
pnpm install --frozen-lockfile --ignore-scripts ${LINKER_FLAGS[@]+"${LINKER_FLAGS[@]}"}

if [ "$COMPILE" = 1 ]; then
  pnpm run compile
  # The client must recover from a missing, stale, or slow Host record on every
  # release platform. The check needs the dev tree, so it runs before the drop.
  env -u ENPOI_HOST_URL node --import tsx/esm scripts/verify-host-recovery.ts
  node --import tsx/esm scripts/verify-enpoi-session-list.ts
fi

# 2. Drop the dev tree: the shipped closure is the runtime dependencies only.
rm -rf node_modules
if [ "$STICK" = 1 ]; then
  pnpm_config_node_linker=hoisted pnpm install --prod --frozen-lockfile --ignore-scripts --config.node-linker=hoisted
else
  pnpm install --prod --frozen-lockfile --ignore-scripts ${LINKER_FLAGS[@]+"${LINKER_FLAGS[@]}"}
fi

# 3. Link the harness workspace packages the compiled client imports statically.
#    Relative links survive the release tarball; the packages resolve their own
#    dependencies from the already-installed harness tree.
LINKED_NAMES=()
link_workspace() {
  local name="$1" dir="$2"
  local target="$ROOT/$dir"
  [ -d "$target" ] || { echo "build-enpoi-tui: missing workspace package $name at $dir" >&2; exit 1; }
  LINKED_NAMES+=("$name")
  mkdir -p "node_modules/@deepseek-ai"
  if [ "$COPY_LINKS" = 1 ]; then
    # Symlink-free Windows release: copy the real package contents, resolving
    # workspace links into real files. Nested node_modules are skipped: the TUI
    # resolves dependencies from the harness tree (and copying pnpm's nested
    # link closure is both cyclic and enormous).
    node "$ROOT/scripts/lifecycle/deref-copy.mjs" --skip-node-modules "$target" "node_modules/@deepseek-ai/$name"
    return
  fi
  # Relative links survive the staged/tarred release tree. Compute them with
  # Node: GNU `realpath --relative-to` is not available on the macOS runners.
  local rel
  rel="$(node -e 'process.stdout.write(require("node:path").relative(process.argv[1], process.argv[2]))' "node_modules/@deepseek-ai" "$target")"
  ln -sfn "$rel" "node_modules/@deepseek-ai/$name"
}

link_workspace cordis vendor/cordis
link_workspace schemastery vendor/schemastery
link_workspace dsh-session packages/core/session
link_workspace dsh-agent packages/core/agent
link_workspace dsh-llm packages/llm/llm
link_workspace dsh-commands packages/interaction/commands
link_workspace dsh-home-paths packages/util/home-paths
link_workspace dsh-app-boot packages/boot/app-boot
link_workspace dsh-atomic-write packages/util/atomic-write
link_workspace dsh-user-questions packages/interaction/user-questions
link_workspace dsh-llm-pi-ai packages/llm/llm-pi-ai
link_workspace dsh-skill packages/skill/skill
link_workspace dsh-plugin-manager packages/boot/plugin-manager
link_workspace dsh-deepseek-account packages/account/deepseek-account
link_workspace dsh-user-approval packages/interaction/user-approval
link_workspace dsh-scope packages/core/scope
link_workspace dsh-tool-ask-user packages/interaction/tool-ask-user
link_workspace dsh-system-prompt packages/core/system-prompt
link_workspace dsh-session-persistence-jsonl packages/session/session-persistence-jsonl
link_workspace dsh-http-proxy packages/util/http-proxy
link_workspace dsh-cmdline packages/boot/cmdline
link_workspace dsh-agent-instructions packages/context/agent-instructions

# 3b. In hoisted copy mode (Windows), `pnpm install --prod --config.node-linker=hoisted`
#     also hoists older registry copies of @deepseek-ai/* (e.g.
#     dsh-session-persistence@0.1.1-rc.2, cordis-plugin-loader@1.1.0,
#     cosmokit@1.9.0) directly into node_modules/@deepseek-ai/. Those shadow
#     the root release packages and crash `bin/dsh-tui.js` at runtime (e.g.
#     missing SessionAlreadyExistsError). Drop any unlinked entry that the
#     root harness tree provides so Node resolves upward to the single release copy.
if [ "$COPY_LINKS" = 1 ] && [ -d node_modules/@deepseek-ai ]; then
  is_linked() {
    local want="$1"
    for n in "${LINKED_NAMES[@]}"; do
      [ "$n" = "$want" ] && return 0
    done
    return 1
  }
  for entry in node_modules/@deepseek-ai/*; do
    [ -e "$entry" ] || continue
    name="$(basename "$entry")"
    if is_linked "$name"; then
      continue
    fi
    if [ -e "$ROOT/node_modules/@deepseek-ai/$name" ]; then
      rm -rf "$entry"
    fi
  done
fi

# 4. Guard the lockfile boundary: every @deepseek-ai/dsh-* under the app must
#    be one of the links/copies above, never a registry copy. The nested
#    lockfile is frozen on the older type-only line (0.2.2-rc.5 / sqlite-island
#    0.1.1-rc.2); without this check a lockfile edit could quietly restore a
#    second runtime identity that imports its own Cordis. Fail the release.
if [ -d node_modules/@deepseek-ai ]; then
  for entry in node_modules/@deepseek-ai/dsh-*; do
    [ -e "$entry" ] || continue
    if [ "$COPY_LINKS" = 1 ]; then
      name="$(basename "$entry")"
      [ -d "$entry" ] && [ ! -L "$entry" ] || {
        echo "build-enpoi-tui: workspace copy is not a real directory: $entry" >&2
        exit 1
      }
      if ! is_linked "$name" && [ -e "$ROOT/node_modules/@deepseek-ai/$name" ]; then
        echo "build-enpoi-tui: stale registry copy shadows root release package: $entry" >&2
        exit 1
      fi
    else
      [ -L "$entry" ] || {
        echo "build-enpoi-tui: registry copy leaked into the runtime closure: $entry" >&2
        exit 1
      }
    fi
  done
fi

# 5. The launcher refuses to start without the compiled entry.
test -f lib/types/dsh-adapter/host-entry.js || {
  echo "build-enpoi-tui: compiled entry missing at $APP/lib/types/dsh-adapter/host-entry.js" >&2
  exit 1
}
node --input-type=module -e "await import('./lib/types/index.js')" >/dev/null 2>&1 || {
  echo "build-enpoi-tui: compiled entry does not load" >&2
  exit 1
}
echo "build-enpoi-tui: ready ($(du -sh node_modules | cut -f1) runtime closure, $(du -sh lib | cut -f1) compiled)"
