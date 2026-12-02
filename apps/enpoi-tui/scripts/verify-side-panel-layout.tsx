/**
 * Side-panel layout regression (Phase 1, render level): mounts
 * SidePanelLayout + SidePanelColumn (real useSidePanel controller + a
 * minimal channel stub — the column's tabs now come from the panel store
 * via the controller) with fake chat content in a headless XTerm
 * (AlternateScreen — fixed-height boxes are only trustworthy there, see
 * verify-divider-width's lesson) and locks the visual contract:
 *  - divider column sits exactly at the chat width; rows 1 and rows-2
 *    draw '├' (teeing into the panel rules), every other row '│';
 *  - PanelBar keeps its title centered, spaces panel icons and arrows on one row;
 *  - the chat-side bordered input never crosses the divider;
 *  the 85-column minimum split keeps the bar and hint on one row;
 *  - geometry=null renders children byte-identically to no layout;
 *  - a 28-column bar shows seven panels without folding and centers a truncated title;
 *  - resize oracle: 120 -> 100 -> 120 settles to the same frame as a
 *    fresh 120 render (terminal-state equivalence); the frame must also
 *    re-split live (geometry resolved from useTerminalSize, mirroring
 *    Chat's call site — a fixed prop would not re-split).
 * Run: node --import tsx/esm scripts/verify-side-panel-layout.tsx
 */
process.env.FORCE_COLOR = '3'
// Pin zh before module imports resolve the startup lang; the en pass
// switches at runtime via setLang (i18n hot-swaps).
process.env.DSH_TUI_LANG = 'zh'

const [{ PassThrough, Writable }, React, { Terminal: XTerm }, ui, { SidePanelLayout }, { SidePanelColumn }, { useSidePanel }, dims, prefs, { setLang }, termTest] = await Promise.all([
  import('node:stream'),
  import('react'),
  import('@xterm/headless'),
  import('../src/ui.js'),
  import('../src/components/sidePanel/SidePanelLayout.js'),
  import('../src/components/sidePanel/SidePanelColumn.js'),
  import('../src/components/sidePanel/useSidePanel.js'),
  import('../src/components/sidePanel/dimensions.js'),
  import('../src/tuiDisplayPrefs.js'),
  import('../src/i18n.js'),
  import('./lib/term-test.mjs'),
])
const { render, ThemeProvider, Box, Text, AlternateScreen, useTerminalSize } = ui
const { resolveSplit, resolveDefaultSplit, defaultRatioForColumns, resolveZoom, resolveSidePanelGeometry } = dims
const { applySidePanelOpen, applySidePanelRatio, applySidePanelPanels } = prefs
const { settled, sleep } = termTest
setLang('zh')

const ROWS = 18

// Minimal channel stub: the todo builtin reads goal/todos/working (all
// empty -> renders nothing); nothing else in the column touches it.
const channelStub: unknown = {
  version: 0,
  rows: [],
  status: 'idle',
  working: false,
  goal: undefined,
  todos: [],
  // jobs/agents 面板默认启用（摘要 length / 名册 filter）
  backgroundJobs: [],
  subagents: [],
  subscribe() { return () => {} },
}

function ChatFake({ width }: { width: number }): React.ReactNode {
  return (
    <Box flexDirection="column" width={width} flexGrow={1}>
      <Box flexGrow={1} flexDirection="column" justifyContent="center">
        <Text>chat-body</Text>
      </Box>
      <Box borderStyle="single" flexShrink={0}>
        <Text>input › _</Text>
      </Box>
      <Box height={1} flexShrink={0}>
        <Text>status:ready</Text>
      </Box>
    </Box>
  )
}

// Controller-driven split: mirrors Chat's call site (useSidePanel reads
// useTerminalSize via its columns prop and resolves geometry per render).
function SplitFixture({ focusPanel, zoom }: { focusPanel: boolean; zoom?: boolean }): React.ReactNode {
  const size = useTerminalSize()
  const sp = useSidePanel({ columns: size.columns, fullscreen: true, editorOpen: false })
  React.useEffect(() => {
    if (focusPanel) sp.focusPanel()
    if (zoom) sp.toggleZoom()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const geo = sp.geometry
  return (
    <SidePanelLayout
      geometry={geo}
      focus={sp.focus}
      side={geo === null ? null : (
        <SidePanelColumn width={geo.panel} controller={sp} channel={channelStub as never} />
      )}
    >
      <ChatFake width={geo === null ? size.columns : geo.chat} />
    </SidePanelLayout>
  )
}

let failed = 0
function check(name: string, ok: boolean, extra = '') {
  console.log((ok ? 'PASS' : 'FAIL') + ': ' + name + (extra ? '  (' + extra + ')' : ''))
  if (!ok) failed += 1
}

class FakeStdout extends Writable {
  columns: number
  rows = ROWS
  isTTY = true
  term: import('@xterm/headless').Terminal
  constructor(term: import('@xterm/headless').Terminal, cols: number) {
    super()
    this.term = term
    this.columns = cols
  }
  _write(chunk: unknown, _e: BufferEncoding, cb: () => void) { this.term.write(String(chunk), cb) }
}
class FakeStderr extends Writable { isTTY = true; _write(_c: unknown, _e: BufferEncoding, cb: () => void) { cb() } }
class FakeStdin extends PassThrough { isTTY = true; setRawMode() { return this }; ref() { return this }; unref() { return this } }

interface Frame {
  term: import('@xterm/headless').Terminal
  stdout: FakeStdout
  app: { unmount: () => Promise<void> }
  lines(): string[]
}

async function mountTree(cols: number, tree: React.ReactNode): Promise<Frame> {
  const term = new XTerm({ cols, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(term, cols)
  const app = await render(
    <AlternateScreen><ThemeProvider theme="dark">{tree}</ThemeProvider></AlternateScreen>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: new FakeStdin() as unknown as NodeJS.ReadStream,
      stderr: new FakeStderr() as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  )
  const frame: Frame = {
    term, stdout, app,
    lines() {
      const buf = term.buffer.active
      const out: string[] = []
      for (let y = 0; y < ROWS; y += 1) out.push((buf.getLine(y)?.translateToString(false) ?? '').padEnd(cols, ' '))
      return out
    },
  }
  await settled(() => frame.lines().some(l => l.includes('status:ready')))
  await sleep(50) // 固定窗:pacing 首帧无单一可轮询锚点（多面板 display:none 切换），等一帧渲染 flush 再交还夹具
  return frame
}

/** Reset the module-level live stores, then mount a controller-driven split. */
async function mountSplit(cols: number, focusPanel: boolean, zoom = false): Promise<Frame> {
  applySidePanelOpen(true)
  applySidePanelRatio(0.68)
  applySidePanelPanels('todo,jobs,agents')
  return mountTree(cols, <SplitFixture focusPanel={focusPanel} zoom={zoom} />)
}

function cells(line: string): string[] { return [...line] }

function assertSplitFrame(name: string, frame: Frame, geo: { chat: number; panel: number }, hintNeedle: string, hintAnti: string) {
  const lines = frame.lines()
  const chatCol = geo.chat
  // Divider column: tee at rule rows, seam elsewhere.
  for (let y = 0; y < ROWS; y += 1) {
    const expected = (y === 1 || y === ROWS - 2) ? '├' : '│'
    const got = cells(lines[y])[chatCol]
    check(name + ': divider row ' + y + ' is ' + expected, got === expected, 'got ' + JSON.stringify(got) + ' line=' + JSON.stringify(lines[y]))
  }
  check(name + ': row 0 carries the active title', lines[0].includes('待办'), JSON.stringify(lines[0]))
  check(name + ': row 0 shows the inactive panel icons', lines[0].includes('▸') && lines[0].includes('◆'), JSON.stringify(lines[0]))
  // Rules frame the host: row 1 and rows-2 are horizontal rules on the panel side.
  const ruleAfter = cells(lines[1]).slice(chatCol + 1).join('').trim()
  check(name + ': row 1 rule right of the divider', ruleAfter.length > 0 && ruleAfter.startsWith('─'), ruleAfter.slice(0, 8))
  const ruleBefore = cells(lines[ROWS - 2]).slice(chatCol + 1).join('').trim()
  check(name + ': rows-2 rule right of the divider', ruleBefore.length > 0 && ruleBefore.startsWith('─'), ruleBefore.slice(0, 8))
  // Hint on the last row, swapping with focus.
  check(name + ': hint row carries ' + JSON.stringify(hintNeedle), lines[ROWS - 1].includes(hintNeedle), JSON.stringify(lines[ROWS - 1]))
  check(name + ': hint row does not carry the other focus copy', !lines[ROWS - 1].includes(hintAnti), JSON.stringify(lines[ROWS - 1]))
  // Chat-side bordered input never crosses the divider.
  const topBorder = lines.find(l => l.includes('┌'))
  const bottomBorder = lines.find(l => l.includes('└'))
  const inputRow = lines.find(l => l.includes('input ›'))
  check(name + ': bordered input rendered', topBorder !== undefined && inputRow !== undefined && bottomBorder !== undefined)
  if (topBorder !== undefined && inputRow !== undefined) {
    const rightCorner = cells(topBorder).indexOf('┐')
    check(name + ': input box right edge (' + rightCorner + ') < divider (' + chatCol + ')', rightCorner >= 0 && rightCorner < chatCol)
    const side = cells(inputRow).indexOf('│')
    check(name + ': input box side border < divider', side >= 0 && side < chatCol)
    // Nothing chat-side bleeds into the divider column.
    check(name + ': chat body stops before the divider', cells(lines.find(l => l.includes('chat-body')) ?? '')[chatCol - 1] === ' ')
  }
}

// --- 1. 120 columns, focus=chat -----------------------------------------
{
  const frame = await mountSplit(120, false)
  assertSplitFrame('120/focus=chat', frame, resolveDefaultSplit(120), 'Ctrl+B 聚焦侧栏', '←/→ 面板')
  await frame.app.unmount()
}

// --- 2. 120 columns, focus=panel (hint swaps) ----------------------------
{
  const frame = await mountSplit(120, true)
  assertSplitFrame('120/focus=panel', frame, resolveDefaultSplit(120), '←/→ 面板', 'Ctrl+B 聚焦侧栏')
  await frame.app.unmount()
}

// --- 3. zoom at 120 keeps every invariant --------------------------------
{
  const frame = await mountSplit(120, true, true)
  const zoomGeo = resolveZoom(120)
  assertSplitFrame(`zoom(120)/chat=${zoomGeo.chat}`, frame, zoomGeo, '←/→ 面板', 'Ctrl+B 聚焦侧栏')
  check(`zoom(120)/chat=${zoomGeo.chat}: divider sits at the chat width`, cells(frame.lines()[5])[zoomGeo.chat] === '│', JSON.stringify(frame.lines()[5]))
  await frame.app.unmount()
}

// --- 4. minimum split: bar/hint stay single rows --------------------------
{
  const geo = resolveDefaultSplit(85)
  if (resolveSidePanelGeometry({ columns: 85, open: true, zoom: false, ratio: 0.68 }) === null) throw new Error('85 columns must split')
  const frame = await mountSplit(85, true)
  const lines = frame.lines()
  assertSplitFrame('85/focus=panel', frame, geo, '←/→ 面板', 'Ctrl+B 聚焦侧栏')
  check('85: carousel arrows and title occupy row 0 without overflow', lines[0]?.includes('◀') && lines[0]?.includes('▶') && !/\+\d+/.test(lines[0]!), JSON.stringify(lines[0]))
  // Hint is exactly one row: rows-2 is the rule, and no hint text above it.
  check('85: hint is exactly one row (rows-2 is the rule)', !lines[ROWS - 2].includes('…') && lines[ROWS - 1].includes('? more'), JSON.stringify(lines[ROWS - 1]))
  await frame.app.unmount()
  // Unfocused hint at the minimum width: full copy fits.
  const frame2 = await mountSplit(85, false)
  check('85: unfocused hint copy fits one row', frame2.lines()[ROWS - 1].includes('Ctrl+B 聚焦侧栏'), JSON.stringify(frame2.lines()[ROWS - 1]))
  await frame2.app.unmount()
}

// --- 5. Centered carousel title and seven-panel narrow layout ------------
{
  const { PanelBar } = await import('../src/components/sidePanel/PanelBar.js')
  const { stringWidth } = await import('../src/ink/stringWidth.js')
  const tabs = [
    { id: 'p0', title: 'P0', icon: '≡', badge: { level: 'info' as const, unread: 3 } },
    { id: 'p1', title: 'Notes' },
    { id: 'p2', title: 'P2', icon: 'ⓘ', badge: { level: 'warning' as const, unread: 4 } },
    { id: 'p3', title: 'P3 long title', icon: '▸' },
    { id: 'p4', title: 'P4', icon: '∿' },
    { id: 'p5', title: 'P5', icon: '◆', badge: { level: 'error' as const, unread: 2 } },
    { id: 'p6', title: 'P6', icon: '♥' },
  ]
  const frame = await mountTree(28, <PanelBar tabs={tabs} activeId="p3" width={28} focused canExpand />)
  const row = frame.lines()[0] ?? ''
  const shownTitle = 'P3 long t…'
  const titlePos = termTest.findText(frame.term, shownTitle)
  check('carousel(28/7): active title truncates to the middle budget', row.includes(shownTitle), JSON.stringify(row))
  check('carousel(28/7): active title center stays within one cell', titlePos !== null && Math.abs(titlePos.col + stringWidth(shownTitle) / 2 - 13) <= 1, JSON.stringify(titlePos))
  check('carousel(28/7): both edge arrows and fullscreen affordance fit', row.includes('◀') && row.includes('▶') && row.includes('⤢'), JSON.stringify(row))
  check('carousel(28/7): all six icons, including the title fallback, stay visible', (row.match(/[≡Nⓘ∿◆♥]/g) ?? []).length === 6, JSON.stringify(row))
  check('carousel(28/7): unread counts follow their panel icons', row.includes('≡3') && row.includes('ⓘ4') && row.includes('◆2'), JSON.stringify(row))
  await frame.app.unmount()

  const single = await mountTree(28, <PanelBar tabs={[{ id: 'solo', title: 'Solo' }]} activeId="solo" width={28} focused canExpand />)
  const singleTitle = termTest.findText(single.term, 'Solo')
  check('carousel(single): title remains centered without arrows', singleTitle !== null && Math.abs(singleTitle.col + 2 - 13) <= 1 && !single.lines()[0]!.includes('◀') && !single.lines()[0]!.includes('▶'), JSON.stringify(single.lines()[0]))
  check('carousel(single): fullscreen affordance remains available', single.lines()[0]!.includes('⤢'))
  await single.app.unmount()
  applySidePanelPanels('todo,jobs,agents')
}

// --- 6. below the 85-column split floor: geometry=null is a byte-identical
// passthrough. There is no drawer/overlay: the panel simply does not show.
{
  const bare = await mountTree(84, <ChatFake width={84} />)
  const bareLines = bare.lines()
  await bare.app.unmount()
  const wrapped = await mountSplit(84, false)
  const wrappedLines = wrapped.lines()
  check('84 cols: geometry=null renders identical to no SidePanelLayout', JSON.stringify(bareLines) === JSON.stringify(wrappedLines),
    JSON.stringify(bareLines) + ' vs ' + JSON.stringify(wrappedLines))
  await wrapped.app.unmount()
}

// --- 6b. cross the split floor: 120 -> 70 -> 120 restores the open split ---
// The open state lives in the live store, so narrowing below 85 hides the
// panel without closing it; widening brings the SAME split back (state kept).
{
  const frame = await mountSplit(120, true)
  const before = frame.lines()
  frame.stdout.columns = 70
  frame.term.resize(70, ROWS)
  frame.stdout.emit('resize')
  await sleep(120)
  const narrow = frame.lines()
  check('resize: 70 cols shows no side-panel column (no drawer)',
    !narrow.some(line => line.includes('待办')) && narrow.some(line => line.includes('chat-body')),
    JSON.stringify(narrow.slice(0, 3)))
  frame.stdout.columns = 120
  frame.term.resize(120, ROWS)
  frame.stdout.emit('resize')
  await sleep(120)
  const after = frame.lines().map(l => l.slice(0, 120))
  check('resize: 120 -> 70 -> 120 restores the open split with state', JSON.stringify(after) === JSON.stringify(before),
    'after=' + JSON.stringify(after.slice(0, 3)) + ' before=' + JSON.stringify(before.slice(0, 3)))
  await frame.app.unmount()
}

// --- 7. resize oracle: 120 -> 100 -> 120 equals a fresh 120 frame ---------
{
  const frame = await mountSplit(120, true)
  // Shrink to 100, let it settle, then back to 120.
  frame.stdout.columns = 100
  frame.term.resize(100, ROWS)
  frame.stdout.emit('resize')
  await sleep(120) // 固定窗:墙钟 resize 触发的是节流重排，渲染节流窗口本身就是被等语义
  const shrunkGeo = resolveSidePanelGeometry({ columns: 100, open: true, zoom: false, ratio: defaultRatioForColumns(100) })
  if (shrunkGeo === null) throw new Error('100 columns must split')
  const shrunkLine = (frame.lines()[5] ?? '').slice(0, 100)
  check('resize: 100-col frame re-splits to the compact panel', [...shrunkLine][shrunkGeo.chat] === '│', JSON.stringify(shrunkLine))
  frame.stdout.columns = 120
  frame.term.resize(120, ROWS)
  frame.stdout.emit('resize')
  await sleep(120) // 固定窗:墙钟 同上：等渲染节流窗口过去再读终态帧
  const backLines = frame.lines().map(l => l.slice(0, 120))
  await frame.app.unmount()
  const fresh = await mountSplit(120, true)
  const freshLines = fresh.lines()
  await fresh.app.unmount()
  check('resize: 120->100->120 equals a fresh 120 render', JSON.stringify(backLines) === JSON.stringify(freshLines),
    'back=' + JSON.stringify(backLines.slice(0, 3)) + ' fresh=' + JSON.stringify(freshLines.slice(0, 3)))
}

// --- 8. en hint pass -------------------------------------------------------
{
  setLang('en')
  const frame = await mountSplit(120, true)
  check('en: focused hint names the panel controls', frame.lines()[ROWS - 1].includes('←/→ panel'), JSON.stringify(frame.lines()[ROWS - 1]))
  await frame.app.unmount()
  const frame2 = await mountSplit(120, false)
  check('en: unfocused hint says Ctrl+B focus panel', frame2.lines()[ROWS - 1].includes('Ctrl+B focus panel'), JSON.stringify(frame2.lines()[ROWS - 1]))
  await frame2.app.unmount()
  setLang('zh')
}

if (failed > 0) {
  console.error('FAILED: ' + failed + ' check(s).')
  process.exit(1)
}
console.log('OK: side-panel layout all checks passed.')
process.exit(0)
