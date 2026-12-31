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

export interface AffectedSelection {
  mode: 'all' | 'affected'
  reason: string
  filters: string[]
  files: string[]
}

export function workspacePackages(root: string): WorkspacePackages
export function reverseDependencies(packages: WorkspacePackages): Map<string, Set<string>>
export function allTestFiles(root: string): string[]
export function selectAffectedTests(root: string, changed: string[]): AffectedSelection
