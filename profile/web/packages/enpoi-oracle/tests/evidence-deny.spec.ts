import { describe, expect, it } from 'vitest'
import { EVIDENCE_CHILD_DENY } from '../src/index.ts'

describe('evidence child shell fence', () => {
  it('denies both bash and pwsh so evidence children cannot run a shell on Windows', () => {
    expect(EVIDENCE_CHILD_DENY).toContain('bash')
    expect(EVIDENCE_CHILD_DENY).toContain('pwsh')
  })
})
