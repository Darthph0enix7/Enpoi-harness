import { fileURLToPath } from 'node:url'
import { defineConfig } from 'tsdown'
import { decoratorPlugin } from '../../packages/typert/generator/lib/types/tsdown-plugin.js'

const PROFILE_BOOT = fileURLToPath(new URL('../cli/lib/types/profile-boot.js', import.meta.url))

/** Runs before the workspace path mapping, which would otherwise win over an alias. */
const compiledProfileBoot = {
  name: 'usb-compiled-profile-boot',
  resolveId: {
    order: 'pre' as const,
    handler: (id: string) => id === '@deepseek-ai/dsh/profile-boot' ? PROFILE_BOOT : null,
  },
}

/**
 * One launcher file. The profile lifecycle shared with the `dsh` command is
 * inlined so that command's package closure stays off the stick. It comes from
 * the compiler's output, not through the workspace path mapping: the bundler
 * cannot inline a `const enum` that lives in another package's source.
 */
export default defineConfig({
  entry: { main: 'lib/types/main.js', 'attach-client': 'lib/types/attach-client.js' },
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  outputOptions: { codeSplitting: true },
  fixedExtension: false,
  dts: false,
  clean: ['lib/*.js'],
  plugins: [compiledProfileBoot, decoratorPlugin()],
})
