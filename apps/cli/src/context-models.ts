/**
 * `dsh context models` — inspect, fetch and remove the local embedding model
 * set without booting a profile (D3 §10, D4 Phase 4b).
 *
 * The release never bundles a model: first use downloads it in the background.
 * This command is the explicit, scriptable path for air-gapped hosts (fetch
 * before disconnecting) and for reclaiming disk (remove models no project's
 * index references). It reads the same shipped catalog and downloader as the
 * embedder service, so checksums, mirrors and the verified-skip rule match.
 *
 * @module @deepseek-ai/dsh/context-models
 */

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  SHIPPED_MODELS,
  catalogIndex,
  downloadModel,
  embeddingsRoot,
  gcModels,
  mergeCatalog,
  modelDirectoryName,
  probeHardware,
  resolveTier,
  type ModelManifest,
  type ArtifactVariant,
} from '@deepseek-ai/dsh-embedder'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'

/** Parsed `dsh context models <command>` invocation. */
export interface ContextModelsInvocation {
  command: 'status' | 'fetch' | 'remove'
  /** `--mirror <url>` / `DSH_CONTEXT_MIRROR`. */
  mirror?: string | undefined
  /** `--tier auto|light|standard|quality|off`. */
  tier?: string | undefined
  /** `--model <catalog id>`. */
  model?: string | undefined
  /** `--json` for machine-readable output. */
  json: boolean
  /** `remove --dry-run`. */
  dryRun: boolean
}

/** Parse `dsh context models ...` arguments. Throws a printable usage error. */
export function parseContextModelsArgs(argv: readonly string[]): ContextModelsInvocation {
  if (argv[0] !== 'models') throw new Error('usage: dsh context models <status|fetch|remove> [options]')
  const command = argv[1]
  if (command !== 'status' && command !== 'fetch' && command !== 'remove') {
    throw new Error('usage: dsh context models <status|fetch|remove> [options]')
  }
  const result: ContextModelsInvocation = { command, json: false, dryRun: false }
  for (let index = 2; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') result.json = true
    else if (arg === '--dry-run') result.dryRun = true
    else if (arg === '--mirror') {
      const value = argv[index + 1]
      if (value === undefined) throw new Error('--mirror requires a URL')
      result.mirror = value
      index += 1
    } else if (arg === '--tier') {
      const value = argv[index + 1]
      if (value === undefined) throw new Error('--tier requires a value')
      result.tier = value
      index += 1
    } else if (arg === '--model') {
      const value = argv[index + 1]
      if (value === undefined) throw new Error('--model requires a catalog id')
      result.model = value
      index += 1
    } else {
      throw new Error(`unknown option: ${arg}`)
    }
  }
  return result
}

/** Resolved model set for the current host/settings. */
export interface ResolvedModels {
  root: string
  hardware: Awaited<ReturnType<typeof probeHardware>>
  manifest: ModelManifest
  variant: ArtifactVariant
  tier: string
  reason: string
}

/** Resolve the catalog entry the host would use (without downloading). */
export async function resolveModels(invocation: ContextModelsInvocation): Promise<ResolvedModels> {
  const home = resolveDshHome()
  const root = embeddingsRoot(home)
  const hardware = await probeHardware()
  const catalog = mergeCatalog(SHIPPED_MODELS, {})
  const decision = resolveTier(hardware, {
    enabled: invocation.tier !== 'off',
    tier: (invocation.tier ?? 'auto') as never,
    model: invocation.model ?? 'auto',
    dims: 'auto',
    catalog,
  })
  if (decision.tier === 'off' || decision.modelId === undefined || decision.artifact === undefined) {
    throw new Error(`embeddings are off on this host: ${decision.reason}`)
  }
  const manifest = catalogIndex(catalog).get(decision.modelId)
  if (manifest === undefined) throw new Error(`model ${decision.modelId} is not in the catalog`)
  return { root, hardware, manifest, variant: decision.artifact, tier: decision.tier, reason: decision.reason }
}

/** One installed model directory. */
export interface InstalledModel {
  dir: string
  path: string
}

/** List downloaded model directories under the embeddings root. */
export function installedModels(root: string): InstalledModel[] {
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(entry => ({ dir: entry.name, path: join(root, entry.name) }))
}

/** Model directory names referenced by any project's index manifest. */
export function referencedModelDirs(dshHome: string): Set<string> {
  const keep = new Set<string>()
  const projects = join(dshHome, 'context', 'projects')
  if (!existsSync(projects)) return keep
  for (const entry of readdirSync(projects, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dbPath = join(projects, entry.name, 'context.db')
    if (!existsSync(dbPath)) continue
    let db: DatabaseSync | undefined
    try {
      db = new DatabaseSync(dbPath, { readOnly: true })
      const rows = db.prepare(
        'SELECT DISTINCT model_id, model_revision, quantization FROM index_manifest',
      ).all() as Array<{ model_id: string | null; model_revision: string | null; quantization: string | null }>
      for (const row of rows) {
        if (row.model_id === null || row.model_revision === null || row.quantization === null) continue
        keep.add(modelDirectoryName({ id: row.model_id, revision: row.model_revision }, { quant: row.quantization }))
      }
    } catch {
      // A corrupt/unreadable project db cannot reference a model; ignore it.
    } finally {
      try {
        db?.close()
      } catch {
        // Already closed.
      }
    }
  }
  return keep
}

/** Format a status report. */
export function formatStatus(resolved: ResolvedModels, installed: readonly InstalledModel[], json: boolean): string {
  if (json) {
    return JSON.stringify({
      tier: resolved.tier,
      reason: resolved.reason,
      model: resolved.manifest.id,
      revision: resolved.manifest.revision,
      quant: resolved.variant.quant,
      root: resolved.root,
      installed: installed.map(model => model.dir),
    }, null, 2)
  }
  return [
    `tier: ${resolved.tier} (${resolved.reason})`,
    `model: ${resolved.manifest.id}@${resolved.manifest.revision} ${resolved.variant.quant}`,
    `root: ${resolved.root}`,
    `installed: ${installed.length === 0 ? '(none)' : installed.map(model => model.dir).join(', ')}`,
  ].join('\n')
}

/** Run `dsh context models ...` and return the process exit code. */
export async function runContext(args: readonly string[]): Promise<number> {
  let invocation: ContextModelsInvocation
  try {
    invocation = parseContextModelsArgs(args)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
  const mirror = invocation.mirror ?? process.env.DSH_CONTEXT_MIRROR ?? null
  try {
    const resolved = await resolveModels(invocation)
    if (invocation.command === 'status') {
      process.stdout.write(`${formatStatus(resolved, installedModels(resolved.root), invocation.json)}\n`)
      return 0
    }
    if (invocation.command === 'fetch') {
      const result = await downloadModel({
        root: resolved.root,
        manifest: resolved.manifest,
        variant: resolved.variant,
        mirror,
      })
      if (invocation.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      else process.stdout.write(`model ready: ${result.dir} (downloaded ${String(result.downloaded)}, verified ${String(result.skipped)})\n`)
      return 0
    }
    // remove: keep every model an index references plus the host's active one.
    const home = resolveDshHome()
    const keep = referencedModelDirs(home)
    keep.add(modelDirectoryName(resolved.manifest, resolved.variant))
    const candidates = installedModels(resolved.root).filter(model => !keep.has(model.dir)).map(model => model.dir)
    if (invocation.dryRun) {
      process.stdout.write(`${JSON.stringify({ dryRun: true, remove: candidates }, null, 2)}\n`)
      return 0
    }
    const removed = await gcModels(resolved.root, keep)
    if (invocation.json) process.stdout.write(`${JSON.stringify({ removed }, null, 2)}\n`)
    else process.stdout.write(removed.length === 0 ? 'nothing to remove\n' : `removed: ${removed.join(', ')}\n`)
    return 0
  } catch (error) {
    process.stderr.write(`context models: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}
