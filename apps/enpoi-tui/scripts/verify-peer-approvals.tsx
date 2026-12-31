/**
 * verify-peer-approvals — the non-modal peer approval panel renders the
 * caller, the wrapped command, the folder, and both actions; a long single
 * line that wraps past the preview shows a hint and can be expanded; the
 * Allow guard starts on a new card; and the panel disappears when the Host
 * reports zero pending.
 *
 * Run: node --import tsx/esm scripts/verify-peer-approvals.tsx
 */
import assert from 'node:assert/strict'

process.env.FORCE_COLOR = '3'

const [
  { PassThrough, Writable },
  React,
  { Terminal },
  { render },
  { PeerApprovalsPanel },
  { peerApprovalsStore, peerApprovalsView },
  { setLang },
] = await Promise.all([
  import('node:stream'),
  import('react'),
  import('@xterm/headless'),
  import('../src/ui.js'),
  import('../src/components/PeerApprovalsPanel.js'),
  import('../src/adapter/peer-approvals.js'),
  import('../src/i18n.js'),
])

const sleep = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms) })
const settled = async (): Promise<void> => { await sleep(60) }

let passed = 0
const check = (label: string, ok: boolean, detail?: unknown): void => {
  assert.ok(ok, detail === undefined ? label : `${label}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`)
  passed += 1
  console.log(`PASS ${label}`)
}

const COLS = 100
const ROWS = 30
const terminal = new Terminal({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
class FakeStdout extends Writable {
  columns = COLS
  rows = ROWS
  isTTY = true
  _write(chunk: unknown, _encoding: BufferEncoding, callback: () => void) {
    terminal.write(String(chunk), callback)
  }
}
class FakeStdin extends PassThrough {
  isTTY = true
  setRawMode() { return this }
  ref() { return this }
  unref() { return this }
}
const screen = (): string => Array.from({ length: ROWS }, (_, y) =>
  terminal.buffer.active.getLine(y)?.translateToString(true) ?? '').join('\n')

const longCommand = `${'x'.repeat(700)} END-OF-COMMAND`
let current = [{
  askId: 'ask-1',
  kind: 'exec' as const,
  caller: 'Laptop',
  command: longCommand,
  cwd: '/home/adam',
  createdAt: 1,
}]
const rpc = async (endpoint: string): Promise<unknown> => {
  if (endpoint === 'peerApprovals/list') return { approvals: current }
  throw new Error(`unexpected ${endpoint}`)
}
peerApprovalsStore.bindClient({ rpc } as never)

setLang('en')
const stdin = new FakeStdin()
const stdout = new FakeStdout()
const app = await render(React.createElement(PeerApprovalsPanel), { stdin, stdout, stderr: new FakeStdout(), exitOnCtrlC: false, patchConsole: false })
await sleep(120)
await settled()
let text = screen()
check('shows the title and count', text.includes('Remote requests') && text.includes('1 waiting'), text)
check('shows the caller and kind', text.includes('Command') && text.includes('From Laptop'), text)
check('shows the folder', text.includes('/home/adam'), text)
check('shows both actions and the shortcut hint', text.includes('Allow once') && text.includes('Refuse') && text.includes('Ctrl+Alt+Y'), text)
check('guards Allow right after the card appears', peerApprovalsView.isAllowGuarded(), text)
check('shows a hint when a wrapped single line is hidden', text.includes('Scroll or press Ctrl+Alt+E to see all') && text.includes('Show all'), text)
check('hides the tail of the wrapped line in the preview', !text.includes('END-OF-COMMAND'), text)

peerApprovalsView.toggleExpanded()
await sleep(120)
await settled()
text = screen()
check('expands to the full wrapped text', text.includes('Show less') && text.includes('END-OF-COMMAND'), text)
check('removes the hidden-text hint when expanded', !text.includes('Scroll or press Ctrl+Alt+E'), text)

await sleep(700)
check('releases the Allow guard after 700 ms', !peerApprovalsView.isAllowGuarded(), text)

current = [{
  askId: 'ask-2',
  kind: 'exec' as const,
  caller: 'Phone',
  command: 'printf hi',
  cwd: '/home/adam',
  createdAt: 2,
}]
peerApprovalsStore.consumeChanged(1)
await sleep(120)
await settled()
text = screen()
check('uses the singular line count for one line', text.includes('1 line') && !text.includes('1 lines'), text)

current = []
peerApprovalsStore.consumeChanged(0)
await sleep(120)
await settled()
text = screen()
check('disappears when the Host reports zero pending', !text.includes('Remote requests'), text)

current = [{
  askId: 'chat-ask-1',
  kind: 'approval' as const,
  caller: 'beta',
  createdAt: 3,
  sessionId: 'chat-1',
  requester: { kind: 'agent' as const, device: 'laptop' },
  needsUser: true,
  needsUserReason: 'destructive command: deletion',
  toolName: 'bash',
  reason: 'bash needs approval',
}]
peerApprovalsStore.consumeChanged(1)
await sleep(120)
await settled()
text = screen()
check('renders a session permission ask with needsUser, requester, tool, and reason',
  text.includes('Permission') && text.includes('Needs your decision')
  && text.includes('destructive command: deletion') && text.includes('Asked by an agent on laptop')
  && text.includes('bash') && text.includes('bash needs approval'), text)

current = [{
  askId: 'chat-q-1',
  kind: 'question' as const,
  caller: 'beta',
  createdAt: 4,
  sessionId: 'chat-1',
  requester: { kind: 'user' as const },
  questions: [{ id: 'colour', question: 'Which colour?', options: [{ label: 'red' }, { label: 'blue' }] }],
}]
peerApprovalsStore.consumeChanged(1)
await sleep(120)
await settled()
text = screen()
check('renders a session question with its options',
  text.includes('Question') && text.includes('Which colour?') && text.includes('red') && text.includes('blue'), text)

app.unmount()
console.log(`verify-peer-approvals: ${passed} checks passed`)
