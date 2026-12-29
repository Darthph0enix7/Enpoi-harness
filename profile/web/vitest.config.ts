import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import tsconfigPaths from 'vite-tsconfig-paths'
import { defineConfig } from 'vitest/config'

/**
 * Standard TypeScript decorators (the `@Remote` markers on profile RPC
 * services) must be transpiled before Vitest's default parser sees a source
 * file; without this the profile's remote.ts modules fail to import.
 */
const decoratorSyntax = /^\s*@[A-Za-z_$][\w$]*/m

function standardDecoratorPlugin() {
  return {
    name: 'dsh-standard-decorators',
    enforce: 'pre' as const,
    transform(code: string, id: string) {
      const file = id.split('?', 1)[0]!
      if (!/\.[cm]?tsx?$/.test(file) || !decoratorSyntax.test(code)) return
      const result = ts.transpileModule(code, {
        fileName: file,
        compilerOptions: {
          target: ts.ScriptTarget.ES2024,
          module: ts.ModuleKind.ESNext,
          jsx: file.endsWith('x') ? ts.JsxEmit.ReactJSX : undefined,
          sourceMap: true,
        },
      })
      return {
        code: result.outputText.replace(/\n?\/\/# sourceMappingURL=.*$/u, '\n'),
        map: result.sourceMapText,
      }
    },
  }
}

export default defineConfig({
  // Resolve workspace sources through the shared paths map so profile tests run
  // from source without a second hoisted @deepseek-ai install.
  plugins: [tsconfigPaths({ projects: ['../../tsconfig.base.json'] }), standardDecoratorPlugin()],
  resolve: {
    alias: {
      '@deepseek-ai/schemastery': fileURLToPath(new URL('../../vendor/schemastery/src/index.ts', import.meta.url)),
      '@deepseek-ai/cordis': fileURLToPath(new URL('../../vendor/cordis/src/index.ts', import.meta.url)),
      '@deepseek-ai/dsh-compaction-basic/durable-facts': fileURLToPath(new URL('../../packages/compaction/compaction-basic/src/durable-facts.ts', import.meta.url)),
      // Run the producer's actual source in profile tests; the package ships
      // only a built JS entry and workspace symlinks are not guaranteed.
      'dsh-enpoi-whiteboard': fileURLToPath(new URL('./packages/enpoi-whiteboard/src/index.ts', import.meta.url)),
      // The Oracle suite pulls these through their source so the bare harness
      // imports resolve through the shared tsconfig paths map (a built lib/
      // entry would be externalized and fail on an uninstalled core package).
      'dsh-enpoi-context-keeper': fileURLToPath(new URL('./packages/enpoi-context-keeper/src/index.ts', import.meta.url)),
      // The keeper opens the memory DB through the profile package; the Oracle
      // suite imports the keeper, so it must resolve from source as well.
      'dsh-enpoi-memory': fileURLToPath(new URL('./packages/enpoi-memory/src/index.ts', import.meta.url)),
      'dsh-enpoi-contracts': fileURLToPath(new URL('./packages/enpoi-contracts/src/index.ts', import.meta.url)),
    },
  },
  test: {
    setupFiles: ['../../scripts/test-home-isolation.ts'],
    include: ['packages/*/tests/**/*.spec.ts', 'tests/**/*.spec.ts'],
    environment: 'node',
    // The profile suite boots whole compositions and real host fixtures; on a
    // loaded machine the 5s default trips clean tests. Individual long cases
    // still set their own larger budgets.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})
