/**
 * Guard: the peer Remote is never mounted into the Client assembly.
 *
 * Mounting `@deepseek-ai/dsh-api-peer/remote` there nests `connections.pairs`
 * below the `connections` namespace the Host connections remote owns. Cordis
 * resolves that nested mount recursively and the Web boot never leaves
 * "Loading plugins…" ("Maximum call stack size exceeded"). It shipped twice
 * (2.4 candidate, 2.24–2.27). Client code reaches peer/connections endpoints
 * through the Host HTTP seam (`POST api/<namespace>/<method>`) instead.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const CLIENT_ASSEMBLY = join(import.meta.dirname, '..', 'src', 'client', 'index.ts')

describe('client assembly guard', () => {
  it('never imports or mounts the peer Remote', () => {
    const source = readFileSync(CLIENT_ASSEMBLY, 'utf8')
    expect(source).not.toMatch(/dsh-api-peer\/remote/)
  })
})
