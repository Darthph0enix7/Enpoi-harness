/**
 * Cross-project embedding-model garbage collection (D3 §10.2 step 4). After an
 * atomic swap, a model directory is deleted only when no project index manifest
 * references it; the keep set is the union of every project's active manifest
 * (not just the shipped catalog), so a user-added model pinned by any project
 * is never collected.
 *
 * @module @deepseek-ai/dsh-context-recall/gc
 */

import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { ModelManifest } from '@deepseek-ai/dsh-embedder'
import { modelDirectoryName } from '@deepseek-ai/dsh-embedder'
import { gcModels } from '@deepseek-ai/dsh-embedder'

/** Read the active model directories referenced by every project store. */
export async function collectActiveModelDirs(
  dshHome: string,
  catalog: readonly ModelManifest[],
): Promise<Set<string>> {
  void catalog
  const root = join(dshHome, 'context', 'projects')
  const keep = new Set<string>()
  let projects: string[]
  try {
    projects = await readdir(root)
  } catch {
    return keep
  }
  const { DatabaseSync } = await import('node:sqlite')
  for (const project of projects) {
    let db: InstanceType<typeof DatabaseSync> | undefined
    try {
      db = new DatabaseSync(join(root, project, 'context.db'), { readOnly: true })
      const rows = db.prepare(
        "SELECT data FROM index_manifest WHERE kind = 'embedding'",
      ).all() as Array<{ data: string | null }>
      for (const row of rows) {
        if (row.data === null) continue
        let fingerprint: { modelId?: string; revision?: string; quant?: string } = {}
        try {
          fingerprint = JSON.parse(row.data) as { modelId?: string; revision?: string; quant?: string }
        } catch {
          continue
        }
        // Build the directory name from the manifest itself so a model the
        // catalog no longer ships (but a project still uses) stays referenced.
        if (typeof fingerprint.modelId !== 'string' || typeof fingerprint.revision !== 'string') continue
        keep.add(modelDirectoryName({ id: fingerprint.modelId, revision: fingerprint.revision }, { quant: fingerprint.quant ?? '' }))
      }
    } catch {
      // A missing/locked/unrelated project DB never blocks a GC pass.
    } finally {
      try {
        db?.close()
      } catch {
        // Ignore close failures on a read-only handle.
      }
    }
  }
  return keep
}

/**
 * Delete embedding model directories no active project manifest references.
 * @param options - harness home, embeddings root and the active catalog.
 * @returns removed directory names.
 */
export async function gcEmbeddingModels(options: {
  dshHome: string
  root: string
  catalog: readonly ModelManifest[]
}): Promise<string[]> {
  const keep = await collectActiveModelDirs(options.dshHome, options.catalog)
  return await gcModels(options.root, keep)
}
