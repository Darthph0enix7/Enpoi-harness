import { defineConfig } from 'tsdown'

/**
 * The relay ships the library entry and the `dsh-relay` CLI. The root tsdown
 * builds only `lib/types/index.js`, so this override adds `lib/types/bin.js`
 * and keeps each entry self-contained.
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
  {
    entry: ['lib/types/bin.js'],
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
