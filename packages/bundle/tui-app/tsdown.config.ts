import { defineConfig } from 'tsdown'

/** The bundle carries data in cordis.patch.yml; the entry itself exports nothing. */
export default defineConfig({
  entry: ['lib/types/index.js'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  dts: false,
  clean: false,
  fixedExtension: false,
  deps: { neverBundle: [/^@deepseek-ai\//u] },
})
