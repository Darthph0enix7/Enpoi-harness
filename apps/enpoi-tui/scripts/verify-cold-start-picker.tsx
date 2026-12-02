/**
 * verify-cold-start-picker — the cold-open race (Wave 11).
 *
 * A picker opened at t≈0 (before the Host catalog has landed) used to land on
 * the synthetic recent tab, which is empty at boot; when `models` arrived
 * moments later the cursor stayed on that empty tab, so the first open looked
 * broken until the user closed and reopened. Wave 10's bounded backend settle
 * only shortened that window; the UI still painted the unsettled state.
 *
 * This gate mounts the REAL `useModelPicker` + `ModelPicker` twice:
 *  - COLD: opens at mount with an empty catalog, then the real rows arrive
 *    ~350 ms later during the same open (no reopen, no keystroke);
 *  - WARM: opens with the real rows already present.
 * It asserts the final picker rows are identical, i.e. the live re-land gives
 * the same view a warm open does.
 *
 * Run after `npm run compile`:
 *   node --import tsx/esm scripts/verify-cold-start-picker.tsx
 */
process.env.FORCE_COLOR = '3'
process.env.DSH_TUI_LANG = 'en'
process.env.DSH_TUI_THEME = 'dark'
delete process.env.TMUX

import type { LlmModelInfo, LlmProviderInfo } from '../src/adapter/ports/channel-view.js'

const [
  { PassThrough, Writable },
  { default: React },
  { Terminal },
  { render, Box },
  { ModelPicker },
  { useModelPicker },
  { settled, viewportLines },
] = await Promise.all([
  import('node:stream'),
  import('react'),
  import('@xterm/headless'),
  import('../src/ui.js'),
  import('../src/components/ModelPicker.js'),
  import('../src/screens/chat/useModelPicker.js'),
  import('./lib/term-test.mjs'),
])

const COLS = 100
const ROWS = 34

const MODELS: readonly LlmModelInfo[] = [
  { provider: 'kilo', id: 'kimi-k2', name: 'Kimi K2', group: 'free', groupLabel: 'Free', chainHead: true, description: 'fast' },
  { provider: 'kilo', id: 'glm-5', name: 'GLM 5', group: 'free', groupLabel: 'Free' },
  { provider: 'kilo', id: 'qwen3', name: 'Qwen 3', group: 'free', groupLabel: 'Free' },
  { provider: 'deepseek', id: 'deepseek-chat', name: 'DeepSeek Chat' },
]
const PROVIDERS: readonly LlmProviderInfo[] = [
  { id: 'kilo', name: 'Kilo Gateway' },
  { id: 'deepseek', name: 'DeepSeek' },
]
const RECENTS = [{ provider: 'kilo', id: 'glm-5' }]

const channel = {
  provider: 'kilo',
  model: 'kimi-k2',
  reasoningEffort: undefined,
  listEfforts: async () => ({ efforts: [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }], defaultEffort: 'off' }),
  listModels: async () => MODELS,
  listProviders: async () => PROVIDERS,
  notify: () => {},
}

function harness(cold: boolean): React.ReactNode {
  return <ColdStartHarness cold={cold} />
}

function ColdStartHarness({ cold }: { cold: boolean }): React.ReactNode {
  const [models, setModels] = React.useState<readonly LlmModelInfo[]>(cold ? [] : MODELS)
  const [open, setOpen] = React.useState(false)
  const opened = React.useRef(false)
  const picker = useModelPicker({
    channel: channel as never,
    models,
    providers: PROVIDERS,
    recents: RECENTS,
    open,
    onPick: () => {},
    onCancel: () => {},
  })
  React.useEffect(() => {
    if (opened.current) return
    opened.current = true
    // The scripted open at t≈0: exactly what Alt+M / `/model` does before the
    // catalog has arrived.
    setOpen(true)
    picker.reset()
    if (!cold) return undefined
    const timer = setTimeout(() => setModels(MODELS), 350)
    return () => clearTimeout(timer)
  }, [])
  if (!open) return null
  return (
    <Box flexDirection="column">
      <ModelPicker
        groups={picker.groups}
        provider={picker.provider}
        models={picker.models}
        focusIndex={picker.index}
        currentModel={'kimi-k2'}
        loading={false}
        efforts={picker.efforts}
        effortId={picker.effortId}
        effortsLoading={picker.effortsLoading}
        effortError={picker.effortError}
        levelsFallback={picker.levelsFallback}
        cursorZone={picker.cursorZone}
        query={picker.query}
        searching={picker.searching}
        expandedGroups={picker.expandedGroups}
        hiddenVisible={picker.showHidden}
        hiddenCount={picker.hiddenCount}
        onProvider={picker.focusProvider}
        onFocus={picker.focusModel}
        onEffort={picker.pickEffort}
        onMove={picker.moveModel}
        onConfirm={picker.confirm}
        onCancel={picker.cancel}
      />
    </Box>
  )
}

function terminalHarness(): { term: InstanceType<typeof Terminal>; stdout: Writable; stdin: PassThrough; stderr: Writable } {
  const term = new Terminal({ cols: COLS, rows: ROWS, scrollback: 2000, allowProposedApi: true })
  class Output extends Writable {
    columns = COLS
    rows = ROWS
    isTTY = true
    _write(chunk: unknown, _encoding: BufferEncoding, done: () => void) {
      term.write(String(chunk), done)
    }
  }
  class Input extends PassThrough {
    isTTY = true
    setRawMode() { return this }
    ref() { return this }
    unref() { return this }
  }
  return {
    term,
    stdout: new Output(),
    stdin: new Input(),
    stderr: new Writable({ write(_chunk, _encoding, done) { done() } }),
  }
}

/** The rows a user compares: tab strip and the model list, without chrome. */
function pickerRows(lines: readonly string[]): string[] {
  const wanted = ['Model groups', 'Kimi K2', 'GLM 5', 'Qwen 3', 'DeepSeek Chat', 'Free', 'Kilo Gateway']
  return lines
    .filter(line => wanted.some(text => line.includes(text)))
    .map(line => line.replace(/\s+$/u, ''))
}

async function capture(cold: boolean): Promise<string[]> {
  const { term, stdout, stdin, stderr } = terminalHarness()
  const app = await render(harness(cold) as never, { stdin, stdout, stderr, exitOnCtrlC: false, patchConsole: false })
  // Cold seeds arrive at 350 ms; wait past that and let the re-land paint.
  await settled(() => pickerRows(viewportLines(term)).some(line => line.includes('Kimi K2')), 3000)
  await new Promise(resolve => setTimeout(resolve, 250))
  const rows = pickerRows(viewportLines(term))
  app.unmount()
  return rows
}

const warm = await capture(false)
const cold = await capture(true)

let failed = 0
const check = (name: string, ok: boolean, extra = ''): void => {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${extra === '' ? '' : `  (${extra})`}`)
  if (!ok) failed += 1
}

check('warm open lists the chain head and members', warm.some(row => row.includes('Kimi K2')), JSON.stringify(warm))
check('cold open settles into the same rows without reopening', JSON.stringify(cold) === JSON.stringify(warm), `cold=${JSON.stringify(cold)} warm=${JSON.stringify(warm)}`)
check('cold open is not stuck on the empty recents tab', cold.some(row => row.includes('Kimi K2')), JSON.stringify(cold))

if (failed > 0) process.exitCode = 1
console.log(failed === 0 ? 'PASS cold-start picker' : `FAIL ${failed} check(s)`)
