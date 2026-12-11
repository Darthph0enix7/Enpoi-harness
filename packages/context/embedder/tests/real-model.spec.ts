/** Gated real-model smoke test: the bench's MiniLM int8 artifact, when present. */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SidecarSupervisor, type EmbedderChild } from '../src/index.ts'

const modelDir = join(homedir(), '.cache', 'enpoi-embed-bench', 'minilm-l6-v2')
const artifact = join(modelDir, 'onnx/model_quantized.onnx')
const sidecar = new URL('../src/sidecar.ts', import.meta.url).pathname
const present = existsSync(artifact)

function spawnTsx(entry: string, env: NodeJS.ProcessEnv): EmbedderChild {
  const child = spawn(process.execPath, ['--import', 'tsx', entry], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    serialization: 'advanced',
    env,
    cwd: new URL('../../..', import.meta.url).pathname,
  })
  return child as unknown as EmbedderChild
}

describe.skipIf(!present)('real MiniLM sidecar', () => {
  it('loads the int8 graph and returns normalized quantized vectors', async () => {
    const supervisor = new SidecarSupervisor({
      entry: sidecar,
      modelId: 'minilm-l6-v2',
      tier: 'light',
      reason: 'test',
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
    try {
      const vectors = await supervisor.embed(['hello world', 'a second short sentence'], 'query')
      expect(vectors).toHaveLength(2)
      expect(vectors[0]?.values).toHaveLength(384)
      const norm = Math.hypot(...Array.from(vectors[0]!.values).map(value => value / 127))
      expect(norm).toBeGreaterThan(0.98)
      expect(norm).toBeLessThan(1.02)
      expect(supervisor.status().state).toBe('ready')
    } finally {
      supervisor.dispose()
    }
  }, 60_000)
})
