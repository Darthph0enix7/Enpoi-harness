/** Declarations for scripts/ci/release-candidate.mjs. */

export const PLATFORMS: string[]
export const REQUIRED_TESTS: string[]

export interface ReleaseAsset {
  name: string
}

export interface ReleaseRecord {
  tag_name?: string
  tag?: string
  draft?: boolean
  target_commitish?: string
  commit?: string
  assets?: Array<ReleaseAsset | string>
}

export interface VersionChoice {
  action: 'skip' | 'reuse' | 'create'
  version: string
  tag: string
  reason: string
}

export interface CandidateAssessment {
  action: 'promote' | 'rebuild' | 'fail' | 'skip'
  reasons: string[]
}

export interface DigestVerification {
  ok: boolean
  action: 'promote' | 'rebuild' | 'fail'
  reasons: string[]
}

export interface TestResultEntry {
  status: string
  asset?: string
  digest?: string
}

export interface TestResultsRecord {
  schema: number
  commit: string
  version: string
  tests: Record<string, TestResultEntry>
}

export interface TestResultInput {
  name: string
  commit: string
  version: string
  status: string
  asset?: string
  digest?: string
}

export function assetName(version: string, platform: string): string
export function expectedAssets(version: string): string[]
export function parseSidecar(text: string): { digest: string; name: string } | undefined
export function chooseVersion(input: { base: string; commit: string; releases?: unknown[]; tags?: string[] }): VersionChoice
export function assessCandidate(input: {
  version: string
  commit: string
  releases?: unknown[]
  testResults?: unknown
  sidecars?: Record<string, string>
  requiredTests?: string[]
}): CandidateAssessment
export function verifyDigests(input: {
  version: string
  actual: Record<string, string>
  recorded: Record<string, string>
  sidecars: Record<string, string>
}): DigestVerification
export function mergeTestResults(input: { commit: string; version: string; results: TestResultInput[] }): TestResultsRecord
export function sha256File(path: string): string
