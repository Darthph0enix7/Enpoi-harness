/** One real-command-line table through every Harness process matcher copy. */
import { describe, expect, it } from 'vitest'
import { isHarnessCommandLine as stateMatcher } from '../packages/bundle/web-app/src/state.ts'
import { isHarnessCommandLine as peerMatcher } from '../packages/api/peer/src/connections/store.ts'
// oxlint-disable-next-line typescript/ban-ts-comment -- nested standalone TUI project outside tsconfig.host.json
// @ts-ignore
import { isHarnessCommandLine as tuiMatcher } from '../apps/enpoi-tui/src/agent/harness-command-line.ts'

type Matcher = (command: string) => boolean

const table: { readonly label: string; readonly command: string; readonly harness: boolean }[] = [
  { label: 'linux cli install', command: '/usr/bin/node /home/me/.local/share/dsh/runtime/node_modules/@deepseek-ai/dsh/apps/cli/lib/bin.js web --port 3080 --host 127.0.0.1', harness: true },
  { label: 'macOS cli install', command: '/Applications/Enpoi Harness.app/Contents/Resources/node /Applications/Enpoi Harness.app/Contents/Resources/dsh/node_modules/@deepseek-ai/dsh/apps/cli/lib/bin.js web --no-open', harness: true },
  { label: 'windows cli install', command: 'C:\\Users\\me\\AppData\\Local\\Programs\\Enpoi Harness\\node.exe C:\\Users\\me\\AppData\\Local\\Programs\\Enpoi Harness\\resources\\dsh\\node_modules\\@deepseek-ai\\dsh\\apps\\cli\\lib\\bin.js web --port 3080', harness: true },
  { label: 'dev checkout cli', command: '/home/dev/.nvm/versions/node/v24.22.3/bin/node /home/dev/src/enpoi-harness/apps/cli/lib/bin.js web --foreground --profile web', harness: true },
  { label: 'desktop linux host', command: '/opt/Enpoi/resources/node --expose-internals /opt/Enpoi/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js /opt/Enpoi/resources/runtime /home/me/.dsh/profiles/desktop', harness: true },
  { label: 'desktop macOS host', command: '/Applications/Enpoi Harness.app/Contents/MacOS/DeepSeek Harness --expose-internals /Applications/Enpoi Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js /runtime /project', harness: true },
  { label: 'desktop windows host', command: 'C:\\Users\\me\\AppData\\Local\\Programs\\Enpoi Harness\\DeepSeek Harness.exe --expose-internals C:\\Users\\me\\AppData\\Local\\Programs\\Enpoi Harness\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\index.js C:\\runtime C:\\project', harness: true },
  { label: 'desktop dev host', command: '/repo/node_modules/electron/dist/electron --expose-internals /repo/apps/desktop-host/lib/index.js /runtime /project', harness: true },
  { label: 'desktop cli launcher', command: '/opt/Enpoi/DeepSeek Harness --expose-internals /opt/Enpoi/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js status', harness: true },
  { label: 'dsh launcher', command: '/usr/local/bin/dsh web', harness: true },
  { label: 'dsh js launcher', command: 'node /usr/local/lib/dsh.mjs web', harness: true },
  { label: 'unrelated node server', command: '/usr/bin/node /home/me/scripts/server.js', harness: false },
  { label: 'unrelated node eval', command: '/usr/bin/node -e setInterval(() => {}, 1000)', harness: false },
  { label: 'unrelated node test runner', command: '/usr/bin/node /repo/node_modules/vitest/vitest.mjs run', harness: false },
  { label: 'unrelated npm cli', command: '/usr/bin/node /usr/lib/node_modules/npm/bin/npm-cli.js install', harness: false },
  { label: 'unrelated dsh package file', command: '/usr/bin/node /opt/app/node_modules/@deepseek-ai/dsh-session/lib/index.js', harness: false },
  { label: 'unrelated python', command: '/usr/bin/python3 /home/me/scripts/worker.py bin.js', harness: false },
]

const matchers: { readonly name: string; readonly match: Matcher }[] = [
  { name: 'web-app state', match: stateMatcher },
  { name: 'api-peer store', match: peerMatcher },
  { name: 'enpoi-client', match: tuiMatcher },
]

describe('Harness process command-line matchers', () => {
  it('agree on the shared real command-line table', async () => {
    // oxlint-disable-next-line typescript/ban-ts-comment -- standalone plain-node script
    // @ts-ignore
    const doctor = await import('./doctor.mjs') as { isHarnessCommandLine?: Matcher }
    expect(typeof doctor.isHarnessCommandLine).toBe('function')
    const all = [...matchers, { name: 'doctor', match: doctor.isHarnessCommandLine as Matcher }]
    for (const entry of table) {
      for (const matcher of all) {
        expect.soft(matcher.match(entry.command), `${matcher.name} on ${entry.label}: ${entry.command}`).toBe(entry.harness)
      }
    }
  })
})
