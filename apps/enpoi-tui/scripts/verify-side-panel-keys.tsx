/**
 * Side-panel controller regression (Phase 1, keyboard): drives useSidePanel
 * through REAL stdin key injection (FakeStdin PassThrough + ink raw mode,
 * the repro-ctrlc pattern). A harness component forwards every parsed key
 * to sidePanel.handleKey — exactly Chat's call point — and renders the
 * controller state as a text line; when handleKey returns false the key is
 * counted as "received by chat" (the fall-through contract).
 *
 * Locked behavior:
 *  a. ctrl+b three-state at 120 cols: closed -> open+focus panel ->
 *     close+focus chat -> open+focus panel (panel-focus press closes);
 *     a fresh open session with chat focus -> panel focus (not close).
 *  b. panel-focused keys: arrows and [ ] cycle activePanelId, '2' jumps,
 *     z toggles zoom (chatColumns 83<->64), +/- resize by 4 columns each
 *     way, plain 'x' swallowed (no chat key), ctrl combos (ctrl+l) fall
 *     through to chat; global alt+z zooms from any focus.
 *  e. Esc: a real lone ESC arrives from this ink fork as
 *     {escape:true, meta:true}; the ctrl/meta fall-through guard exempts
 *     escape (meta && escape!==true), so Esc returns focus to chat, and
 *     ctrl+b afterwards re-focuses the panel (three-state intact).
 *  c. inline mode (fullscreen=false): ctrl+b returns false, no state move.
 *  d. editorOpen=true at 120 cols: ctrl+b likewise inert.
 * Run: node --import tsx/esm scripts/verify-side-panel-keys.tsx
 */
process.env.FORCE_COLOR = '3'
process.env.DSH_TUI_LANG = 'en'

const [{ PassThrough, Writable }, React, { Terminal: XTerm }, ui, { useSidePanel }, prefs, termTest, { registerBuiltinPanels }, { panelStore }] = await Promise.all([
  import('node:stream'),
  import('react'),
  import('@xterm/headless'),
  import('../src/ui.js'),
  import('../src/components/sidePanel/useSidePanel.js'),
  import('../src/tuiDisplayPrefs.js'),
  import('./lib/term-test.mjs'),
  import('../src/components/sidePanel/builtinPanels.js'),
  import('../src/components/sidePanel/PanelStore.js'),
])
const { render, AlternateScreen, Box, Text, useInput } = ui
const { applySidePanelOpen, applySidePanelRatio, getSidePanelOpen, setTemporarySidePanelHidden } = prefs
const { settled, viewportLines } = termTest

// `sidePanel.panels` defaults to `*`, which derives the tab list from the
// registry: register the built-ins the way the app does before any mount
// (otherwise the controller legitimately has no enabled panel).
registerBuiltinPanels()

// The fixture must not hard-code the panel roster: built-ins were added after
// this script was first written (the chat width also moved to the compact
// default). Derive the order the bar actually shows so '[' / ']' / digits test
// the cycling contract, not a historical list.
const PANELS = prefs.resolveSidePanelIds(
  prefs.ALL_SIDE_PANELS,
  panelStore.list().map(entry => entry.definition.id),
)
const FIRST = PANELS[0]!
const SECOND = PANELS[1]!
const LAST = PANELS[PANELS.length - 1]!

const COLS = 84
const ROWS = 6

let failed = 0
function check(name: string, ok: boolean, extra = '') {
  console.log((ok ? 'PASS' : 'FAIL') + ': ' + name + (extra ? '  (' + extra + ')' : ''))
  if (!ok) failed += 1
}

// Mutable probes the harness reports on its state line.
let chatKeyCount = 0
let lastHandled = -1 // -1 none yet, 1 handled by panel, 0 fell through
let exposedHandleKey: ((input: string, key: Record<string, boolean | undefined>) => boolean) | undefined
let exposedFocus = ''
let notices: string[] = []

function Harness({ columns, fullscreen, editorOpen }: { columns: number; fullscreen: boolean; editorOpen: boolean }): React.ReactNode {
  const sp = useSidePanel({ columns, fullscreen, editorOpen, onUnavailable: reason => notices.push(reason) })
  const [, bump] = React.useState(0)
  exposedHandleKey = sp.handleKey
  exposedFocus = sp.focus
  useInput((input: string, key: { escape?: boolean; leftArrow?: boolean; rightArrow?: boolean; ctrl?: boolean; meta?: boolean }) => {
    // Chat's call point (v2.1 contract): sidePanel.handleKey first; only a
    // false return lets the key reach the chat surface.
    const handled = sp.handleKey(input, key)
    lastHandled = handled ? 1 : 0
    if (!handled) chatKeyCount += 1
    bump(t => t + 1)
  })
  return (
    <Box flexDirection="column" paddingX={1}>
      <Text>{'SP split=' + (sp.split ? 1 : 0) + ' focus=' + sp.focus + ' zoom=' + (sp.zoom ? 1 : 0) + ' active=' + (sp.activePanelId ?? 'none') + ' chat=' + sp.chatColumns + ' avail=' + (sp.splitAvailable ? 1 : 0) + ' handled=' + lastHandled + ' chatKeys=' + chatKeyCount}</Text>
    </Box>
  )
}

class FakeStdout extends Writable {
  columns = COLS
  rows = ROWS
  isTTY = true
  term: import('@xterm/headless').Terminal
  constructor(term: import('@xterm/headless').Terminal) { super(); this.term = term }
  _write(chunk: unknown, _e: BufferEncoding, cb: () => void) { this.term.write(String(chunk), cb) }
}
class FakeStderr extends Writable { isTTY = true; _write(_c: unknown, _e: BufferEncoding, cb: () => void) { cb() } }
class FakeStdin extends PassThrough { isTTY = true; setRawMode() { return this }; ref() { return this }; unref() { return this } }

interface Session {
  stdin: FakeStdin
  state(): string
  close(): Promise<void>
}

async function openSession(columns: number, fullscreen = true, editorOpen = false, preOpen = false): Promise<Session> {
  // Live stores are module-level: reset them so every scenario starts at
  // the default ratio (focus/zoom are component state, fresh per mount;
  // open/ratio persist across mounts within this process).
  applySidePanelOpen(preOpen)
  applySidePanelRatio(0.68)
  chatKeyCount = 0
  lastHandled = -1
  notices = []
  const term = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(term)
  const stdin = new FakeStdin()
  const app = await render(
    <AlternateScreen mouseTracking={false}>
      <Harness columns={columns} fullscreen={fullscreen} editorOpen={editorOpen} />
    </AlternateScreen>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: new FakeStderr() as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  )
  const session: Session = {
    stdin,
    state() { return viewportLines(term, ROWS).find(l => l.includes('SP ')) ?? '' },
    async close() { await app.unmount() },
  }
  await settled(() => session.state().includes('split='))
  return session
}

async function press(session: Session, bytes: string, expectState: string): Promise<string> {
  session.stdin.write(bytes)
  const ok = await settled(() => session.state().includes(expectState), { timeout: 4000 })
  const state = session.state()
  if (!ok) throw new Error('state never reached ' + JSON.stringify(expectState) + '; last: ' + JSON.stringify(state))
  return state
}

// --- a. ctrl+b three-state at 120 columns --------------------------------
{
  const s = await openSession(120)
  check('a: initial state is closed, chat focus, chat=120', s.state().includes('split=0 focus=chat zoom=0 active=todo chat=120 avail=1'), s.state())
  await press(s, '\x02', 'split=1 focus=panel zoom=0 active=todo chat=83')
  check('a: ctrl+b #1 opens and focuses the panel (chat=83)', s.state().includes('split=1 focus=panel zoom=0 active=todo chat=83 avail=1 handled=1'), s.state())
  await press(s, '\x02', 'split=0 focus=chat zoom=0 active=todo chat=120')
  check('a: ctrl+b #2 (panel focused) closes and returns to chat', s.state().includes('split=0 focus=chat zoom=0 active=todo chat=120 avail=1 handled=1'), s.state())
  await press(s, '\x02', 'split=1 focus=panel zoom=0 active=todo chat=83')
  check('a: ctrl+b #3 re-opens with panel focus', s.state().includes('split=1 focus=panel zoom=0 active=todo chat=83 avail=1 handled=1'), s.state())
  await s.close()
  // open + focus chat -> ctrl+b moves focus to the panel (not close).
  const s2 = await openSession(120, true, false, true)
  check('a: pre-opened session starts open with chat focus', s2.state().includes('split=1 focus=chat zoom=0 active=todo chat=83'), s2.state())
  await press(s2, '\x02', 'split=1 focus=panel zoom=0 active=todo chat=83')
  check('a: ctrl+b with open+chat-focus focuses the panel', s2.state().includes('split=1 focus=panel zoom=0 active=todo chat=83'), s2.state())
  await s2.close()
}

// --- b. panel-focused host keys -------------------------------------------
{
  const s = await openSession(120)
  await press(s, '\x02', `split=1 focus=panel zoom=0 active=${FIRST} chat=83`)
  await press(s, '\x1b[D', `active=${LAST}`)
  check('b: leftArrow cycles first -> last panel (wrap)', s.state().includes(`active=${LAST}`), s.state())
  await press(s, '\x1b[C', `active=${FIRST}`)
  check('b: rightArrow cycles back to the first panel', s.state().includes(`active=${FIRST}`), s.state())
  await press(s, '[', `active=${LAST}`)
  check('b: [ cycles backwards', s.state().includes(`active=${LAST}`), s.state())
  await press(s, ']', `active=${FIRST}`)
  check('b: ] cycles forwards', s.state().includes(`active=${FIRST}`), s.state())
  await press(s, '2', `active=${SECOND}`)
  check('b: 2 jumps to the second panel', s.state().includes(`active=${SECOND}`), s.state())
  // Resize (ratio store, split stays): the panel-focused '+' WIDENS THE
  // PANEL (nudge -4 → chat 83->79); '-' gives the width back to chat.
  await press(s, '+', 'chat=79')
  check('b: + widens the panel (chat shrinks by 4)', s.state().includes('chat=79'), s.state())
  await press(s, '-', 'chat=83')
  check('b: - returns the width to the chat column', s.state().includes('chat=83'), s.state())
  // Zoom: chat pinned to CHAT_MIN (56) and back.
  await press(s, 'z', 'zoom=1')
  check('b: z zooms (chat=56)', s.state().includes(`zoom=1 active=${SECOND} chat=56`), s.state())
  await press(s, 'z', 'zoom=0')
  check('b: z again restores the split (chat=83)', s.state().includes(`zoom=0 active=${SECOND} chat=83`), s.state())
  // Plain letter swallowed: handled=1 and the chat counter does not move.
  const before = chatKeyCount
  await press(s, 'x', 'handled=1 chatKeys=' + before)
  check('b: plain x swallowed by the panel (no chat key)', s.state().includes('handled=1') && chatKeyCount === before, s.state() + ' chatKeys=' + chatKeyCount)
  // Ctrl combo falls through to Chat.
  await press(s, '\x0c', 'chatKeys=' + (before + 1))
  check('b: ctrl+l falls through to chat (handled=0, counted)', s.state().includes('handled=0') && chatKeyCount === before + 1, s.state())
  // Global alt+z zoom works from panel focus too (input 'z' + meta).
  await press(s, '\x1bz', 'zoom=1')
  check('b: alt+z (global) toggles zoom from panel focus', s.state().includes(`zoom=1 active=${SECOND} chat=56`), s.state())
  await press(s, '\x1bz', 'zoom=0')
  check('b: alt+z toggles zoom back', s.state().includes(`zoom=0 active=${SECOND} chat=83`), s.state())
  await s.close()
}

// --- f. a temporary panel's visibility is this run's state ------------------
// `/settings` hides one by moving the session set, never the stored value, so
// the bar's ONE derivation must drop it — and bring it back — on its own.
{
  const id = 'session:act777:scratch'
  const dispose = panelStore.register({ id, title: 'Scratch', icon: '◉', source: 'plugin', component: () => null }, { pluginId: 'session:act777' })
  const s = await openSession(120)
  await press(s, '\x02', 'split=1 focus=panel')
  // A plugin panel registers after the built-ins, so it is the last entry;
  // '[' from the first panel wraps to it.
  await press(s, '[', 'active=' + id)
  check('f: a registered temporary panel is reachable under *', s.state().includes('active=' + id), s.state())
  setTemporarySidePanelHidden(id, true)
  check('f: hiding it removes it from the bar', await settled(() => s.state().includes(`active=${FIRST}`)), s.state())
  setTemporarySidePanelHidden(id, false)
  // unhiding puts it back at the tail; now at the first panel, ']' steps to
  // the second, '1' returns to the first, '[' wraps to it again.
  await press(s, ']', `active=${SECOND}`)
  await press(s, '1', `active=${FIRST}`)
  await press(s, '[', 'active=' + id)
  check('f: unhiding brings it back without a stored id', s.state().includes('active=' + id), s.state())
  await s.close()
  dispose()
}

// --- e. Esc returns focus to chat (real key path) --------------------------
{
  const s = await openSession(120)
  await press(s, '\x02', 'split=1 focus=panel zoom=0 active=todo chat=83')
  // e.1 Programmatic: the escape branch itself handles {escape:true}.
  const handledEsc = exposedHandleKey?.('', { escape: true }) ?? null
  await settled(() => exposedFocus === 'chat')
  check('e: handleKey({escape:true}) returns to chat focus (branch works)', handledEsc === true && exposedFocus === 'chat', 'handled=' + String(handledEsc) + ' focus=' + exposedFocus)
  await press(s, '\x02', 'split=1 focus=panel zoom=0 active=todo chat=83')
  // e.2 Real lone ESC arrives as {escape:true, meta:true} from this ink
  //     fork; the ctrl/meta fall-through guard exempts escape, so the key
  //     is consumed here and focus returns to chat (split stays open).
  await press(s, '\x1b', 'split=1 focus=chat zoom=0 active=todo chat=83')
  check('e: real Esc key returns focus to chat (stays open, handled)', s.state().includes('split=1 focus=chat zoom=0 active=todo chat=83 avail=1 handled=1'), s.state())
  // e.3 Three-state intact: ctrl+b re-focuses the panel, next press closes.
  await press(s, '\x02', 'split=1 focus=panel zoom=0 active=todo chat=83')
  check('e: ctrl+b after Esc re-focuses the panel', s.state().includes('split=1 focus=panel zoom=0 active=todo chat=83'), s.state())
  await press(s, '\x02', 'split=0 focus=chat zoom=0 active=todo chat=120')
  check('e: ctrl+b from panel focus closes and returns to chat', s.state().includes('split=0 focus=chat zoom=0 active=todo chat=120 avail=1 handled=1'), s.state())
  await s.close()
}

// --- g. below the split floor: no drawer, Ctrl+B gives a widen notice ------
{
  const s = await openSession(70, true, false, true)
  check('g: 70 cols pre-opened -> no split, no drawer (avail=0)', s.state().includes('split=0 focus=chat zoom=0 active=todo chat=70 avail=0'), s.state())
  await press(s, '\x02', 'handled=1')
  check('g: Ctrl+B below threshold is consumed (not a silent no-op)', s.state().includes('handled=1') && chatKeyCount === 0, s.state())
  check('g: Ctrl+B below threshold tells the user to widen the terminal',
    notices.some(reason => reason.toLowerCase().includes('widen the terminal')), JSON.stringify(notices))
  check('g: the pre-opened state survives (widen will show the same split)', getSidePanelOpen() === true, String(getSidePanelOpen()))
  check('g: no state move while narrow', s.state().includes('split=0 focus=chat') && s.state().includes('chat=70'), s.state())
  await s.close()
}

// --- c. inline mode: the panel cannot render, ctrl+b inert -----------------
{
  const s = await openSession(80, false)
  check('c: inline -> splitAvailable=false', s.state().includes('split=0 focus=chat zoom=0 active=todo chat=80 avail=0'), s.state())
  // Ctrl+B is always consumed when the panel cannot render, so it is never a
  // silent no-op: handled=1, but no state move and no chat key.
  await press(s, '\x02', 'handled=1')
  check('c: ctrl+b is consumed (not a silent no-op)', s.state().includes('handled=1') && chatKeyCount === 0, s.state())
  check('c: state unchanged (still closed, chat focus, chat=80)', s.state().includes('split=0 focus=chat zoom=0 active=todo chat=80'), s.state())
  await s.close()
}

// --- d. editorOpen=true: ctrl+b inert -------------------------------------
{
  const s = await openSession(120, true, true)
  check('d: editorOpen -> splitAvailable=false at 120 cols', s.state().includes('avail=0'), s.state())
  await press(s, '\x02', 'handled=1')
  check('d: ctrl+b is consumed with the editor open', s.state().includes('handled=1') && chatKeyCount === 0, s.state())
  check('d: state unchanged', s.state().includes('split=0 focus=chat zoom=0 active=todo chat=120 avail=0'), s.state())
  await s.close()
}

if (failed > 0) {
  console.error('FAILED: ' + failed + ' check(s).')
  process.exit(1)
}
console.log('OK: side-panel keys all checks passed.')
process.exit(0)
