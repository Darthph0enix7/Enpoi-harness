#!/usr/bin/env node
// Resolve the context-embeddings tier for install-state.json. Install and
// update only RECORD the choice: no model file is downloaded here. The host
// downloads in the background on first use.
//
// The probe imports the built embedder package from this tree. A prebuilt
// release has it; on a source build the compile step ran before write_state.
import { probeHardware } from '../packages/context/embedder/lib/index.js'
import { resolveTier, resolveThreads } from '../packages/context/embedder/lib/index.js'
import { SHIPPED_MODELS } from '../packages/context/embedder/lib/index.js'

try {
  const hardware = await probeHardware()
  const decision = resolveTier(hardware, { catalog: SHIPPED_MODELS })
  const threads = resolveThreads(hardware, 'auto')
  process.stdout.write(JSON.stringify({
    tier: decision.tier,
    model: decision.modelId ?? null,
    dims: decision.dims ?? null,
    reason: decision.reason,
    threads,
    expectedRssMB: decision.expectedRssMB ?? null,
    detectedAt: hardware.detectedAt,
    hardware,
  }))
} catch (error) {
  process.stderr.write(`context-embeddings-probe: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 0
}
