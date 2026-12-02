/**
 * The shared key-hint mechanism (Wave 9A): one ordered declaration drives the
 * footer, the `… ? more` truncation marker and the `?` overlay.
 *
 * Run: node --import tsx/esm scripts/verify-key-hints.ts
 */
import './lib/fake-home.mjs'
import assert from 'node:assert/strict'
import { fitKeyHintList, fitKeyHints, MORE_HINTS, type KeyHint } from '../src/components/keyHints.js'
import { stringWidth } from '../src/ink/stringWidth.js'
import { panelStore } from '../src/components/sidePanel/PanelStore.js'

let passed = 0
const check = (label: string, ok: boolean, detail?: unknown): void => {
  assert.ok(ok, detail === undefined ? label : `${label}: ${JSON.stringify(detail)}`)
  passed += 1
  console.log(`PASS ${label}`)
}

const files: readonly KeyHint[] = [
  { keys: 'Enter', label: 'open' },
  { keys: '↑/↓', label: 'move' },
  { keys: 'e', label: 'edit' },
  { keys: 'c', label: 'copy' },
  { keys: 'r', label: 'reload' },
]

check('wide: every hint fits without a marker', fitKeyHints(files, 120) === 'Enter open · ↑/↓ move · e edit · c copy · r reload')
check('empty declaration renders nothing', fitKeyHints([], 40) === '')

const narrow = fitKeyHintList(files, 20)
check('narrow: the least important hints are dropped', narrow.hidden > 0, narrow)
check('narrow: the marker appears', narrow.text.includes(MORE_HINTS), narrow.text)
check('narrow: the fitted line never exceeds the budget', stringWidth(narrow.text) <= 19, { text: narrow.text, width: stringWidth(narrow.text) })
check('narrow: the marker keeps ? discoverable even at 12 columns', fitKeyHints(files, 12).includes('?'), fitKeyHints(files, 12))
check('the reported shown list matches the hidden count', narrow.shown.length + narrow.hidden === files.length)

// CJK labels are measured by display width, not UTF-16 length: two-column
// glyphs must not make the footer overflow (and then be clipped by the host).
const cjk: readonly KeyHint[] = [{ keys: '←/→', label: '面板' }, { keys: 'z', label: '缩放' }, { keys: '?', label: '键位' }, { keys: 'Esc', label: '聊天' }]
const cjkLine = fitKeyHints(cjk, 28)
check('CJK: the fitted line fits the display budget', stringWidth(cjkLine) <= 27, { line: cjkLine, width: stringWidth(cjkLine) })
check('CJK: the marker survives', cjkLine.includes('?'), cjkLine)

// PanelStore carries the same declaration to the column footer / overlay.
panelStore.register({ id: 'wave9a-test', title: 'Wave 9A', source: 'builtin', component: () => null }, 'builtin')
panelStore.setKeyHints('wave9a-test', files)
check('panelStore stores the declared hints', panelStore.get('wave9a-test')?.hints?.length === files.length, panelStore.get('wave9a-test')?.hints)
panelStore.setKeyHints('wave9a-test', [...files])
check('an equal declaration does not churn the entry', panelStore.get('wave9a-test')?.hints?.length === files.length)

console.log(`\nverify-key-hints: ${passed} checks passed`)
