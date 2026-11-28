# History-gate fixtures

Copied verbatim from `/data/enpoi-merge-20261127/checks/history` (see that
directory's `README.md` and `probe.ts`). They are synthetic: no user Session
data, and no command/provider/plugin action is executed by reading them.

Upstream rows target `4b399c39a6d1479cd84ca591b4d7c88e24d38a96`; the fork
checkpoint targets `0a8c3c1ad98f9b34f525ee8c47703e045ab594be`.
Verify integrity with `sha256sum --strict -c SHA256SUMS` from this directory.
The spec `tests/upstream-vocabulary-gate.spec.ts` additionally re-checks every
fixture digest before running the admission assertions.
