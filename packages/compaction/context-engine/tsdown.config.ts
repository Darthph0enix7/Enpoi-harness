import { defineConfig } from 'tsdown'

/**
 * Build the pure context-engine entry. tsc emits it under `lib/types/`; tsdown
 * re-emits the single self-contained module admitted by the package whitelist.
 */
export default defineConfig([
  {
    entry: ['lib/types/index.js'],
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    outputOptions: { codeSplitting: false },
    dts: false,
    clean: false,
  },
])
