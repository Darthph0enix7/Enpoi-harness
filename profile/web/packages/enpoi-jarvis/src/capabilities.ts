/**
 * Jarvis-owned `capabilities.mcp` switches.
 *
 * A Jarvis-owned MCP server needs its capability switch declared before the
 * guard lets the server's tools run. The plugin writes a missing switch as
 * `true` and records every key it wrote in a small ownership file under
 * `$DSH_HOME/jarvis`; when the server is removed or disabled, the sync removes
 * exactly those plugin-created keys whose value is still the `true` it wrote.
 * An explicit operator `true`/`false` is never overwritten or deleted.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Settings path op understood by the settings service. */
export interface CapabilityPathOp {
  op: 'set' | 'unset'
  path: string[]
  value?: unknown
}

/** The narrow settings-service surface this sync needs. */
export interface CapabilitySettingsHandle {
  describe?: () => readonly { ns: string; revision?: number; value?: unknown }[]
  mutate?: (ns: string, ops: readonly CapabilityPathOp[], revision?: number) => Promise<void>
}

/** The orchestration namespace holding `capabilities.mcp`. */
export const ORCHESTRATION_NAMESPACE = 'enpoi-orchestration'

/**
 * Ownership file path for one harness home.
 * @param dshHome - the active `$DSH_HOME` directory.
 * @returns `<dshHome>/jarvis/capability-keys.json`.
 */
export function capabilityOwnershipFile(dshHome: string): string {
  return join(dshHome, 'jarvis', 'capability-keys.json')
}

/** Read the plugin-created capability keys recorded on disk. */
export function readOwnedCapabilityKeys(file: string): string[] {
  if (!existsSync(file)) return []
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (!Array.isArray(parsed)) return []
    return [...new Set(parsed.filter((key): key is string => typeof key === 'string' && key.trim() !== ''))]
  } catch {
    return []
  }
}

/** Persist the plugin-created capability keys atomically. */
export function writeOwnedCapabilityKeys(file: string, keys: readonly string[]): void {
  const sorted = [...new Set(keys)].sort()
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.tmp-${String(process.pid)}`
  writeFileSync(temp, JSON.stringify(sorted))
  renameSync(temp, file)
}

/** Capability keys one server name owns (`<name>-mcp` and the bare name). */
export function capabilityKeysFor(serverName: string): string[] {
  const name = serverName.trim()
  if (name === '') return []
  return [...new Set([`${name}-mcp`, name])]
}

/** What one sync changed. */
export interface CapabilitySyncResult {
  /** Keys written as `true` for newly configured servers. */
  readonly added: string[]
  /** Plugin-created keys removed after their server disappeared. */
  readonly removed: string[]
}

/**
 * Reconcile the `capabilities.mcp` switches with the configured Jarvis servers.
 * Missing keys are written `true` and recorded as plugin-owned; plugin-owned
 * keys whose server is no longer configured are unset only while their value
 * is still `true` (an explicit operator value always wins). Retries a revision
 * conflict a few times, like the original ensure-only helper.
 * @param settings - the settings service handle.
 * @param serverNames - currently configured server names (including `jarvis-hub`).
 * @param ownershipFile - file recording the keys this plugin created.
 * @returns the added and removed keys (empty arrays when nothing changed).
 */
export async function syncJarvisCapabilities(
  settings: CapabilitySettingsHandle | undefined,
  serverNames: readonly string[],
  ownershipFile: string,
): Promise<CapabilitySyncResult> {
  if (settings?.describe === undefined || settings.mutate === undefined) return { added: [], removed: [] }
  const desired = new Set<string>()
  for (const name of serverNames) {
    for (const key of capabilityKeysFor(name)) desired.add(key)
  }
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const descriptor = settings.describe().find(row => row.ns === ORCHESTRATION_NAMESPACE)
      const capabilities = (descriptor?.value as { capabilities?: { mcp?: Record<string, boolean> } } | undefined)?.capabilities
      const mcp = capabilities?.mcp ?? {}
      const owned = new Set(readOwnedCapabilityKeys(ownershipFile))
      const ops: CapabilityPathOp[] = []
      const nextOwned = new Set<string>()
      const added: string[] = []
      const removed: string[] = []
      for (const key of desired) {
        if (mcp[key] === undefined) {
          ops.push({ op: 'set', path: ['capabilities', 'mcp', key], value: true })
          nextOwned.add(key)
          added.push(key)
        } else if (owned.has(key)) {
          // Still desired and still ours: keep the ownership record.
          nextOwned.add(key)
        }
      }
      for (const key of owned) {
        if (desired.has(key)) continue
        // Removed server: only a value this plugin wrote (`true`) is cleaned up.
        // An operator's explicit `false` (or an edited value) stays untouched.
        if (mcp[key] === true) {
          ops.push({ op: 'unset', path: ['capabilities', 'mcp', key] })
          removed.push(key)
        }
      }
      if (ops.length === 0) {
        if (!sameKeys(owned, nextOwned)) writeOwnedCapabilityKeys(ownershipFile, [...nextOwned])
        return { added: [], removed: [] }
      }
      await settings.mutate(ORCHESTRATION_NAMESPACE, ops, descriptor?.revision)
      writeOwnedCapabilityKeys(ownershipFile, [...nextOwned])
      return { added: added.sort(), removed: removed.sort() }
    } catch {
      await new Promise(resolve => setTimeout(resolve, 150 * (attempt + 1)))
    }
  }
  return { added: [], removed: [] }
}

function sameKeys(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false
  for (const key of a) if (!b.has(key)) return false
  return true
}
