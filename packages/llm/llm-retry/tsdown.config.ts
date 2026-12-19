import { defineConfig } from 'tsdown'

const build = (entry: string) => ({
  entry: [entry],
  outDir: 'lib',
  format: ['esm'] as const,
  platform: 'node' as const,
  target: 'es2024' as const,
  fixedExtension: false,
  dts: false,
  clean: false,
})

/** Build the package root and the quota-park plugin entry as self-contained bundles. */
export default defineConfig([
  build('lib/types/index.js'),
  build('lib/types/quota-park.js'),
])
