/** Small redacted snippets copied read-only from the private bench corpus. */

export const vitestOutput = `RUN  v4.1.8 /workspace
✓ |thread-safe| packages/api/peer/tests/registry.host.spec.ts (6 tests) 52ms
✓ |thread-safe| packages/api/peer/tests/host.spec.ts (67 tests) 9621ms
Test Files  2 passed (2)
Tests  73 passed (73)
Duration  12.36s`

export const pytestOutput = `..................F...                                                   [100%]
=================================== FAILURES ===================================
________ test_chunker_emits_first_chunk_early ________

tests/test_text.py:35: AssertionError
=========================== short test summary info ============================
FAILED tests/test_text.py::test_chunker_emits_first_chunk_early - AssertionError
1 failed, 21 passed in 0.52s`

export const goTestOutput = `# example.test/hub/unical
hub/unical/unical_test.go:71:2: string literal not terminated
FAIL\texample.test/hub/unical [setup failed]
FAIL`

export const goTestOkOutput = `ok  \texample.test/hub/store\t0.412s
ok  \texample.test/hub/unical\t0.118s`

export const gitCommitOutput = `[slice/wirenew d627b06] Port scoped worker delegation to peer 2.134
 21 files changed, 3228 insertions(+), 335 deletions(-)
 create mode 100644 hub/delegation/peer_lifecycle.go`

export const tscOutput = `src/session.ts:118:9 - error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.
src/router.ts:44:3 - error TS2304: Cannot find name 'route'.

Found 2 errors in 2 files.`

export const jestOutput = `PASS src/session.test.ts
Tests:       12 passed, 1 failed, 13 total
Test Suites: 2 passed, 2 total`

export const cargoOutput = 'test result: ok. 5 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s'

export const bashReadCall = {
  name: 'bash',
  arguments: JSON.stringify({ command: 'cd ~/Jarvis_V2 && go test ./hub/unical/ 2>&1 | tail -30', description: 'Run unical tests' }),
}

export const readCall = {
  name: 'read',
  arguments: JSON.stringify({ file_path: '/home/adam/Jarvis_V2/hub/enpoi/config.go' }),
}

export const editCall = {
  name: 'edit',
  arguments: JSON.stringify({ file_path: '/home/adam/Jarvis_V2/hub/enpoi/config.go', old_string: 'a', new_string: 'b' }),
}

export const writeCall = {
  name: 'write',
  arguments: JSON.stringify({ file_path: '/home/adam/assistant_v2/lab/test_text.py', content: 'x' }),
}
