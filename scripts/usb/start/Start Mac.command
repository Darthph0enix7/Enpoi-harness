#!/bin/sh
# Start the harness from this stick. Chats and settings stay in its data folder.
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || exit 1
# A terminal running under Rosetta reports x86_64 on an Apple chip.
if [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ]; then target=darwin-arm64; else target=darwin-x64; fi
# The smoke harness switch is never honoured by a normal start.
unset DSH_USB_TEST_HARNESS DSH_STICK_TEST_MACHINE_ID
exec "$here/node/$target/node" "$here/app/lib/main.js" --data "$here/data" "$@"
