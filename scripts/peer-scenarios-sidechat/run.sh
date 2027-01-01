#!/usr/bin/env bash
# Enter an unprivileged user+network namespace and run the real-process peer
# scenarios. Nothing outside the namespace is touched.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO="$(cd "$HERE/../.." && pwd -P)"
NODE_BIN="${NODE_BIN:-$HOME/.dsh/runtime/node/current/bin/node}"
if [ -d "$NODE_BIN" ]; then NODE_BIN="$NODE_BIN/bin/node"; fi
export PATH="$(dirname "$NODE_BIN"):$PATH"
exec unshare -rn "$NODE_BIN" "$HERE/run.mjs" "$@"
