/** Presence-gated integration: index and search with the real MiniLM int8 artifact. */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openContextStore } from '@deepseek-ai/dsh-context-store'
import { SidecarSupervisor, type EmbedderChild } from '@deepseek-ai/dsh-embedder'
import type { Int8Vector } from '@deepseek-ai/dsh-embedder'
import { chunksForUserMessage } from '../src/documents.ts'
import { RecallIndex, type EmbedderLike } from '../src/indexer.ts'
import { fingerprintHash, fingerprintFor, type IndexFingerprint } from '../src/manifest.ts'
import { searchRecall } from '../src/retrieval.ts'
import { SHIPPED_MODELS, selectArtifact } from '@deepseek-ai/dsh-embedder'

const modelDir = join(homedir(), '.cache', 'enpoi-embed-bench', 'minilm-l6-v2')
const artifact = join(modelDir, 'onnx/model_quantized.onnx')
const sidecar = new URL('../../embedder/src/sidecar.ts', import.meta.url).pathname
const present = existsSync(artifact)

function spawnTsx(entry: string, env: NodeJS.ProcessEnv): EmbedderChild {
  return spawn(process.execPath, ['--import', 'tsx', entry], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    serialization: 'advanced',
    env,
    cwd: new URL('../../../..', import.meta.url).pathname,
  }) as unknown as EmbedderChild
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  while (cleanups.length > 0) await (cleanups.pop() as () => Promise<void> | void)()
})

describe.skipIf(!present)('real MiniLM recall integration', () => {
  it('indexes chunks with the real model and returns a vector-backed hit', async () => {
    const supervisor = new SidecarSupervisor({
      entry: sidecar,
      modelId: 'minilm-l6-v2',
      tier: 'light',
      reason: 'integration',
      model: {
        dir: modelDir,
        artifact: 'onnx/model_quantized.onnx',
        pooling: 'mean',
        normalize: true,
        dims: 384,
        nativeDims: 384,
        prompts: { query: '', doc: '' },
        maxTokens: 128,
        threads: 1,
        batchSize: 2,
        arena: true,
      },
      idleUnloadSec: 300,
      requestTimeoutMs: 30_000,
      maxRssMB: 2000,
      spawn: spawnTsx,
    })
    cleanups.push(() => supervisor.dispose())
    const embedder: EmbedderLike = {
      embed: (texts, kind) => supervisor.embed(texts, kind ?? 'doc'),
      embedOptional: async (texts, kind) => {
        try {
          return await supervisor.embed(texts, kind ?? 'doc')
        } catch {
          return undefined
        }
      },
    }
    const home = await mkdtemp(join(tmpdir(), 'dsh-recall-real-'))
    const store = await openContextStore({ dshHome: home, projectId: 'real' })
    cleanups.push(async () => { await store.close(); await rm(home, { recursive: true, force: true }) })
    const index = new RecallIndex(store, embedder, { batchSize: 2 })
    const event = (seq: number, text: string) => ({
      type: 'user/message',
      seq,
      time: Date.UTC(2026, 11, 1) + seq,
      data: { id: `m-${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
    }) as never
    await index.addChunks(chunksForUserMessage('real', 's', event(1, 'sync conflicts resolve with a three-way merge from the base revision')))
    await index.addChunks(chunksForUserMessage('real', 's', event(2, 'the webserver serves static files on port 3000')))
    const model = SHIPPED_MODELS.find(entry => entry.id === 'minilm-l6-v2')
    expect(model).toBeDefined()
    const variant = selectArtifact(model!, { os: 'linux', arch: 'x64', simd: ['avx', 'avx2', 'fma'] } as never)
    const fingerprint: IndexFingerprint = fingerprintFor(model!, variant, 384)
    const progress = await index.reembed(fingerprint)
    expect(progress.complete).toBe(true)
    expect(index.activeNamespace()).toBe(fingerprintHash(fingerprint))
    const queryVector = (await supervisor.embed(['how do sync conflicts resolve'], 'query'))[0] as Int8Vector
    const result = await searchRecall(store, 'how do sync conflicts resolve', queryVector, index.activeNamespace(), { now: new Date() })
    expect(result.mode).toBe('semantic+keyword')
    expect(result.hits.length).toBeGreaterThan(0)
    expect(result.hits.map(hit => hit.text).join(' ')).toContain('three-way merge')
  }, 90_000)
})
