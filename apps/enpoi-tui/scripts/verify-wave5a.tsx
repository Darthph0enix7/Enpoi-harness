/**
 * Wave 5A gates: clipboard support detection, footer separator integrity at
 * every width 40..200, and the right-edge side-panel tab visibility.
 *
 * Run: node --import tsx/esm scripts/verify-wave5a.tsx
 */
process.env.FORCE_COLOR = '0'
process.env.DSH_TUI_THEME = 'dark'
process.env.DSH_TUI_LANG = 'en'

import { PassThrough, Writable } from 'node:stream'
import React from 'react'
import xterm from '@xterm/headless'
import { render } from '../src/ui.js'
import { StatusLine } from '../src/screens/StatusLine.js'
import { MessageMetadata } from '../src/components/messages/MessageMetadata.js'
import { clipboardSupport, detectTerminalFamily, getClipboardPath, nativeSelectModifier, nativeSelectHint } from '../src/ink/termio/osc.js'
import { canSplit } from '../src/components/sidePanel/dimensions.js'
import { settled, viewportLines } from './lib/term-test.mjs'

const { Terminal: XTerm } = xterm
let failed = 0
function check(name: string, ok: boolean, extra = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${extra ? `  (${extra})` : ''}`)
  if (!ok) failed += 1
}

// ── clipboard support (Apple Terminal has no OSC 52; iTerm2/others do) ──
check('Apple Terminal is unsupported', clipboardSupport({ TERM_PROGRAM: 'Apple_Terminal' }) === 'unsupported')
check('iTerm2 is supported', clipboardSupport({ TERM_PROGRAM: 'iTerm.app' }) === 'supported')
check('WezTerm/kitty/Ghostty are supported',
  clipboardSupport({ TERM_PROGRAM: 'WezTerm' }) === 'supported'
  && clipboardSupport({ TERM: 'xterm-kitty' }) === 'supported'
  && clipboardSupport({ TERM_PROGRAM: 'ghostty' }) === 'supported')
check('unknown terminals stay neutral', clipboardSupport({ TERM: 'xterm-256color' }) === 'unknown')
check('native-select modifier is terminal-specific',
  nativeSelectModifier({ TERM_PROGRAM: 'Apple_Terminal' }) === 'Fn'
  && nativeSelectModifier({ TERM_PROGRAM: 'iTerm.app' }) === 'Option (⌥)')
check('native-select uses Shift on Ghostty/kitty/WezTerm',
  nativeSelectModifier({ TERM_PROGRAM: 'ghostty' }) === 'Shift'
  && nativeSelectModifier({ TERM: 'xterm-kitty' }) === 'Shift'
  && nativeSelectModifier({ TERM_PROGRAM: 'WezTerm' }) === 'Shift')
check('SSH with no TERM_PROGRAM is identified through LC_TERMINAL',
  detectTerminalFamily({ TERM: 'xterm-256color', LC_TERMINAL: 'iTerm2' }) === 'iterm2'
  && nativeSelectModifier({ TERM: 'xterm-256color', LC_TERMINAL: 'iTerm2' }) === 'Option (⌥)')
check('unidentifiable SSH client lists the candidate keys, never one false promise',
  detectTerminalFamily({ TERM: 'xterm-256color' }) === 'unknown'
  && /Fn .*Option .*Shift/u.test(nativeSelectHint({ TERM: 'xterm-256color' })))

// ── footer: no glued separators, no double ellipses, 40..200 columns ──
const channel = {
  minimalUi: false,
  model: 'kilo/baidu/ernie-5.5-flash-preview:free',
  modelDisplay: 'Free',
  provider: 'chain:free',
  sessionTitle: 'Fix copy and footer layout',
  agentId: 'abcdef0123456789',
  displayCwd: '~/tui-spike-home/workspace',
  cwd: '/home/adam/tui-spike-home/workspace',
  gitBranch: 'enpoi/5a',
  mode: { plan: false },
  modeIndex: 0,
  reasoningEffort: 'high',
  tokens: { input: 57000, output: 1200 },
  contextWindow: 262000,
  contextUsed: 57000,
  contextSegments: {},
  contextBreakdown: undefined,
  contextBarEnabled: true,
  working: false,
  turnStart: Date.now() - 3000,
  spinnerMode: 'requesting',
  responseChars: 1024,
  activeToolCount: 0,
  tps: 157,
  tpsSamples: [],
  lastUsage: { input: 2217, output: 325, cacheRead: 18432, cacheWrite: 0, at: Date.now() },
  costReport: { currency: 'CNY', amount: 1.02, source: 'estimate' },
  backgroundJobs: [],
  activityFrames: [],
  goal: undefined,
  statusBar: {
    sessionTitle: true, cache: true, cost: true, tps: true,
    contextUsage: true, gitBranch: true, compact: false, sessionId: true,
  },
}

class FakeStderr extends Writable {
  isTTY = true
  _write(_c: unknown, _e: BufferEncoding, cb: () => void): void { cb() }
}
class FakeStdin extends PassThrough {
  isTTY = true
  setRawMode(): this { return this }
  ref(): this { return this }
  unref(): this { return this }
}

async function footerLines(
  cols: number,
  sidePanelTab?: { open: boolean; onToggle: () => void },
  update?: { label: string; onClick: () => void },
  presetPicker?: { name: string; color?: `#${string}`; hint?: string; onOpen: () => void },
): Promise<string[]> {
  const term = new XTerm({ cols, rows: 20, scrollback: 20, allowProposedApi: true })
  const stdout: any = new Writable({ write(c, _e, cb) { term.write(String(c), cb) } })
  stdout.columns = cols
  stdout.rows = 20
  stdout.isTTY = true
  const instance = await render(
    <StatusLine channel={channel as never} sidePanelTab={sidePanelTab} update={update} presetPicker={presetPicker} />,
    { stdout, stdin: new FakeStdin() as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false },
  )
  await settled(() => viewportLines(term, 20).some(line => line.trim() !== ''))
  await new Promise(resolve => setTimeout(resolve, 40))
  const lines = viewportLines(term, 20).filter(line => line.trim() !== '')
  instance.unmount()
  term.dispose()
  return lines
}

const glued: string[] = []
for (let cols = 40; cols <= 200; cols += 1) {
  for (const line of await footerLines(cols)) {
    if (/\S·|·\S/.test(line) || line.includes('… …') || /… {2,}·/.test(line)) glued.push(`${cols}: ${line}`)
  }
}
check('footer 40..200 has no glued separators or doubled ellipses', glued.length === 0, glued.slice(0, 3).join(' | '))

// The last row is the status row; the right-edge tab is only supplied when
// the layout can actually split (Chat does the canSplit gate).
check('side panel split threshold', !canSplit(84) && canSplit(85))
const wide = await footerLines(120, { open: false, onToggle: () => {} })
check('wide footer shows the Ctrl+B side-panel tab', wide.some(line => line.includes('▸ Ctrl+B')))
const narrow = await footerLines(80, { open: false, onToggle: () => {} })
check('narrow footer still shows the Ctrl+B tab (no drawer, widen notice)', narrow.some(line => line.includes('▸ Ctrl+B')))
const both40 = await footerLines(40, { open: false, onToggle: () => {} }, { label: 'Update 0.1.7-enpoi.2.199', onClick: () => {} })
check('40-col footer keeps the update badge and the Ctrl+B tab together',
  both40.some(line => line.includes('Ctrl+B')) && both40.some(line => /↑ (?:Upd|Update)/u.test(line)),
  both40.join(' | '))

// PRESET chip (Web composer parity): restored after the 6A footer + 6C update
// refit, priority 0 so the update badge / build stamp cannot evict it, visible
// at >=60 columns and deliberately hidden at 40.
const preset = { name: 'Standard', color: '#67DCE7' as const, hint: 'Alt+P', onOpen: () => {} }
const preset120 = await footerLines(120, { open: false, onToggle: () => {} }, undefined, preset)
check('120-col footer shows the preset chip with its colour', preset120.some(line => line.includes('Standard')), preset120.join(' | '))
const preset80 = await footerLines(80, { open: false, onToggle: () => {} }, { label: 'Update 0.1.7-enpoi.2.199', onClick: () => {} }, preset)
check('80-col footer keeps the preset chip beside the update badge', preset80.some(line => line.includes('Standard')), preset80.join(' | '))
const preset60 = await footerLines(60, { open: false, onToggle: () => {} }, { label: 'Update 0.1.7-enpoi.2.199', onClick: () => {} }, preset)
check('60-col footer still shows the preset chip', preset60.some(line => line.includes('Standard')), preset60.join(' | '))
const preset40 = await footerLines(40, { open: false, onToggle: () => {} }, undefined, preset)
check('40-col footer intentionally drops the preset chip', !preset40.some(line => line.includes('Standard')), preset40.join(' | '))

// ── transcript metadata: timestamps are Ctrl+O detail, the used-model
// badge stays visible on every grouped turn ──
async function metadataLines(node: React.ReactNode): Promise<string[]> {
  const term = new XTerm({ cols: 80, rows: 6, scrollback: 6, allowProposedApi: true })
  const stdout: any = new Writable({ write(c, _e, cb) { term.write(String(c), cb) } })
  stdout.columns = 80
  stdout.rows = 6
  stdout.isTTY = true
  const instance = await render(node, { stdout, stdin: new FakeStdin() as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false })
  await settled(() => viewportLines(term, 6).some(line => line.trim() !== ''))
  const lines = viewportLines(term, 6).filter(line => line.trim() !== '')
  instance.unmount()
  term.dispose()
  return lines
}
{
  const collapsed = await metadataLines(<MessageMetadata timestamp={Date.UTC(2026, 0, 1, 12, 34)} model="x" provider="kilo" chain="free" chainLabel="Free" />)
  const text = collapsed.join('\n')
  check('metadata: grouped turn keeps the Free -> model badge', text.includes('Free → kilo/x'), text)
  check('metadata: timestamp hidden until Ctrl+O', !/\d{1,2}:\d{2}/u.test(text), text)
  const expanded = await metadataLines(<MessageMetadata timestamp={Date.UTC(2026, 0, 1, 12, 34)} model="x" provider="kilo" chain="free" chainLabel="Free" showTimestamp />)
  const expandedText = expanded.join('\n')
  check('metadata: Ctrl+O reveals the timestamp with the badge', expandedText.includes('Free → kilo/x') && /\d{1,2}:\d{2}/u.test(expandedText), expandedText)
  const plain = await metadataLines(<MessageMetadata timestamp={Date.UTC(2026, 0, 1, 12, 34)} model="x" provider="kilo" />)
  check('metadata: an ungrouped collapsed turn shows nothing', plain.length === 0, JSON.stringify(plain))
}

console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
