/** Declarations for scripts/usb/manifest.mjs. */

export const MANIFEST_NAME: string
export const FORMAT_VERSION: number

export interface ManifestEntry {
  size: number
  sha256: string
}

export interface StickManifest {
  formatVersion: number
  files: Record<string, ManifestEntry>
}

export interface VerifyResult {
  ok: boolean
  errors: string[]
  checked: number
  bytes: number
}

export function listStickFiles(root: string): string[]
export function writeManifest(root: string): StickManifest
export function verifyManifest(root: string): VerifyResult
