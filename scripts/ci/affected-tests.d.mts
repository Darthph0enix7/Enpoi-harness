/** Declarations for scripts/ci/affected-tests.mjs. */

export interface WorkspacePackage {
  dir: string
  name: string
  manifest: Record<string, unknown>
}

export interface WorkspacePackages {
  byDir: Map<string, WorkspacePackage>
  byName: Map<string, WorkspacePackage>
}

export interface Selection {
  mode: 'all' | 'affected' | 'none'
  reason: string
  filters: string[]
  files: string[]
}

export interface AffectedSelection {
  root: Selection
  profile: Selection
}

export interface ImportTarget {
  kind: 'workspace' | 'profile'
  dir: string
}

export interface ImportGraph {
  packages: WorkspacePackages
  profile: WorkspacePackages
  rootTests: string[]
  profileTests: string[]
  rootTestImports: Map<string, Set<ImportTarget>>
  profileTestImports: Map<string, Set<ImportTarget>>
  rootTestsByTarget: Map<string, Set<string>>
  profileTestsByTarget: Map<string, Set<string>>
  workspaceSourceImports: Map<string, Set<string>>
  profileSourceImports: Map<string, Set<ImportTarget>>
  workspaceReverse: Map<string, Set<string>>
  profileReverse: Map<string, Set<string>>
}

export function changedFiles(root: string, options?: {
  base?: string
  head?: string
  before?: string
  releaseBranch?: string
}): string[] | undefined
export function workspacePackages(root: string): WorkspacePackages
export function profilePackages(root: string): WorkspacePackages
export function reverseDependencies(packages: WorkspacePackages): Map<string, Set<string>>
export function allTestFiles(root: string): string[]
export function allProfileTestFiles(root: string): string[]
export function parseImports(source: string): string[]
export function resolveSpecifier(
  root: string,
  fromFile: string,
  spec: string,
  packages: WorkspacePackages,
  profile: WorkspacePackages,
): ImportTarget | undefined
export function buildImportGraph(root: string): ImportGraph
export function selectAffectedTests(root: string, changed: string[], graph?: ImportGraph): AffectedSelection
