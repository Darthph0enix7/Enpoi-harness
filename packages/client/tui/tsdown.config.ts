import { defineConfig } from 'tsdown'

/** One Node entry; dependencies stay external and are resolved by the workspace. */
export default defineConfig({
  entry: ['lib/types/index.js'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  dts: false,
  clean: false,
  fixedExtension: false,
  deps: { neverBundle: [/^@deepseek-ai\//u, 'ws'] },
})
