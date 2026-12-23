/**
 * verify-provider-add-list - the Add provider list stays scannable.
 *
 * A row carries the provider name and only a status worth acting on; protocol,
 * endpoint and key variable belong to the selected row's footer line.
 *
 * Run: node --import tsx/esm scripts/verify-provider-add-list.tsx
 */
process.env.FORCE_COLOR = '3'
process.env.DSH_TUI_LANG = 'en'

import './lib/fake-home.mjs'
import { PassThrough, Writable } from 'node:stream'
import React from 'react'
import xterm from '@xterm/headless'
import { settle, settled, viewportLines } from './lib/term-test.mjs'

const { render, Box, ThemeProvider } = await import('../src/ui.js')
const { ProviderAddDialog } = await import('../src/screens/ProviderPanels.js')

let failures = 0
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) console.log(`ok   ${name}`)
  else { failures += 1; console.error(`FAIL ${name}\n${detail}`) }
}

const term = new xterm.Terminal({ cols: 120, rows: 36, scrollback: 0, allowProposedApi: true })
class Out extends Writable {
  isTTY = true
  frames = 0
  get columns() { return term.cols }
  get rows() { return term.rows }
  _write(chunk: unknown, _e: BufferEncoding, cb: () => void) { this.frames += 1; term.write(String(chunk), cb) }
}
class In extends PassThrough {
  isTTY = true
  setRawMode() { return this }
  ref() { return this }
  unref() { return this }
}
const stdout = new Out()
const stdin = new In()
const app = await render(
  <ThemeProvider theme="dark"><Box width={120} height={36}>
    <ProviderAddDialog rows={[]} onClose={() => {}} onCreated={() => {}} />
  </Box></ThemeProvider>,
  { stdin: stdin as never, stdout: stdout as never, stderr: new Out() as never, exitOnCtrlC: false, patchConsole: false },
)
const lines = () => viewportLines(term) as string[]
const screen = () => lines().join('\n')
await settled(() => screen().includes('All providers'))
const listRows = () => {
  const all = lines()
  return all.slice(all.findIndex(line => line.includes('Popular')), all.findIndex(line => line.includes('↑/↓')))
}
check('A1 rows carry no endpoint, protocol or key variable',
  listRows().length > 5 && !/https?:\/\/|catalog route|openai-completions|env [A-Z_]+/u.test(listRows().join('\n')), screen())
check('A2 rows do not repeat "not configured"', !listRows().join('\n').includes('not configured'), screen())
const before = stdout.frames
stdin.write('\x1b[B')
await settle(() => stdout.frames > before, { timeoutMs: 500 })
check('A3 the selected provider shows its endpoint once, in the footer',
  await settled(() => (screen().match(/https?:\/\//gu) ?? []).length === 1), screen())
for (const ch of 'openrouter') stdin.write(ch)
check('A4 search still matches', await settled(() => /1 match|OpenRouter/u.test(screen())), screen())
if (process.env.SHOW === '1') console.log(screen())
await app.unmount()
console.log(failures === 0 ? 'verify-provider-add-list: all passed' : `verify-provider-add-list: ${failures} failed`)
process.exit(failures === 0 ? 0 : 1)
