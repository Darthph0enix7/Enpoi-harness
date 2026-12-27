#!/bin/sh
# Start the harness from this stick. Chats and settings stay in its data folder.
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || exit 1
case "$(uname -m)" in
  x86_64|amd64) target=linux-x64 ;;
  *) echo "Enpoi stick: this Linux processor is not supported: $(uname -m)" >&2; exit 1 ;;
esac
exec "$here/node/$target/node" "$here/app/lib/main.js" --data "$here/data" "$@"
