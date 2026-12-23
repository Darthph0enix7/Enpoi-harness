#!/usr/bin/env node
/**
 * Regenerate `src/adapter/provider-catalog.ts` from the Web Add Provider table.
 *
 * The Web stays the authority: run this against a Host source checkout after
 * `packages/client/ui-settings-models/src/client/provider-presets.ts` changes.
 * Only the fields the TUI list renders are copied (id, name, env, protocol,
 * baseURL, doc, keyless, popular); configured/detected state never comes from
 * this file.
 *
 * Usage:
 *   node scripts/gen-provider-catalog.mjs [--from <host-src>]
 * Default host source: $ENPOI_HOST_SRC or the implementation-20261129 copy.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const args = process.argv.slice(2)
const check = args.includes('--check')
const at = args.indexOf('--from')
const hostSrc = at >= 0 && args[at + 1] !== undefined
  ? path.resolve(args[at + 1])
  : (process.env.ENPOI_HOST_SRC
    ?? '/data/enpoi-merge-20261127/work/implementation-20261129/host-tui-src')
const source = path.join(hostSrc, 'packages/client/ui-settings-models/src/client/provider-presets.ts')
const target = path.join(root, 'src/adapter/provider-catalog.ts')

const text = fs.readFileSync(source, 'utf8')
const start = text.indexOf('[', text.indexOf('export default '))
const end = text.lastIndexOf('] as const')
if (start < 0 || end < 0) throw new Error(`could not locate the preset array in ${source}`)
const presets = Function(`return (${text.slice(start, end + 1)})`)()
const rows = presets.map(preset => ({
  id: preset.id,
  name: preset.name,
  env: preset.env,
  protocol: preset.protocol,
  ...(preset.baseURL ? { baseURL: preset.baseURL } : {}),
  ...(preset.doc ? { doc: preset.doc } : {}),
  ...(preset.sessionHeader ? { sessionHeader: preset.sessionHeader } : {}),
  ...(preset.compat ? { compat: preset.compat } : {}),
  ...(preset.includeModels ? { includeModels: preset.includeModels } : {}),
  ...(preset.keyless ? { keyless: true } : {}),
  ...(preset.popular ? { popular: preset.popular } : {}),
}))

const header = [
  '/**',
  " * The Web Models page's Add Provider catalog, reduced to the fields the TUI",
  ' * list renders: id, display name, credential environment variables, wire',
  ' * protocol, endpoint and documentation. Generated from',
  ' * `packages/client/ui-settings-models/src/client/provider-presets.ts`',
  ' * (models.dev mirror) in the Enpoi Host source; the Web stays the authority',
  ' * for the full preset table (dashboard links, session headers, heavy rows).',
  ' *',
  ' * This is data, not policy: `readProviderRows()` still decides configured /',
  ' * detected state from the Host directory and credential descriptions, and a',
  ' * route absent here is still addable through the Custom form.',
  ' *',
  ' * Regenerate: node scripts/gen-provider-catalog.mjs [--from <host-src>]',
  ' *',
  ' * @module enpoi/provider-catalog',
  ' */',
  'export interface ProviderCatalogPreset {',
  '  readonly id: string',
  '  readonly name: string',
  '  readonly env: readonly string[]',
  '  readonly protocol: string',
  '  readonly baseURL?: string',
  '  readonly doc?: string',
  '  readonly sessionHeader?: string',
  '  readonly compat?: Readonly<Record<string, unknown>>',
  '  readonly includeModels?: readonly string[]',
  '  readonly keyless?: boolean',
  '  readonly popular?: number',
  '}',
  '',
  '/** Mainstream provider presets in the Web Add Provider order. */',
  `export const PROVIDER_CATALOG: readonly ProviderCatalogPreset[] = ${JSON.stringify(rows, null, 2)} as const`,
  '',
].join('\n')

if (check) {
  const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : ''
  if (current !== header) {
    console.error(`provider catalog is stale: regenerate with node scripts/gen-provider-catalog.mjs --from <host-src>`)
    process.exit(1)
  }
  console.log(`provider catalog: ${rows.length} presets up to date`)
} else {
  fs.writeFileSync(target, header)
  console.log(`provider catalog: ${rows.length} presets -> ${path.relative(root, target)}`)
}
