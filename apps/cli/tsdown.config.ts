import { defineConfig } from 'tsdown'
import { decoratorPlugin } from '../../packages/typert/generator/lib/types/tsdown-plugin.js'

/**
 * The dsh CLI ships its command and the profile lifecycle shared with Desktop.
 * Declarations come from `tsc -b` (dts: false), matching every package.
 */
export default defineConfig({
  entry: { bin: 'lib/types/installed-bin.js', 'profile-boot': 'lib/types/profile-boot.js' },
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: ['lib/*.js'],
  // Fork: profile-boot now imports the LLM message factory (restart-resume
  // developer note), which pulls the Host Typert decorator surface into this
  // bundle; apply the same standard-decorator transform as the root config.
  plugins: [decoratorPlugin()],
})
