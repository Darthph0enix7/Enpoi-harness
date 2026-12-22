import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeAll, afterAll, describe, expect, it } from 'vitest'

/**
 * Behavior guard for `scripts/prune-release-tree.sh`: which weight the prebuilt
 * harness asset drops, and which trees must survive (the updater's `scripts/`,
 * the unresolved `apps/desktop*` consumers, `.agents/skills`, LICENSE files,
 * and every runtime module). harness-release.yml runs this script and then
 * smoke-boots the pruned tree, so a wrong deletion here surfaces as a red
 * release too; this spec pins the categories without needing a built tree.
 */

const script = join(dirname(fileURLToPath(import.meta.url)), 'prune-release-tree.sh')

let root: string
let tree: string

function write(relative: string, contents = ''): void {
  const path = join(tree, relative)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
}

function exists(relative: string): boolean {
  return existsSync(join(tree, relative))
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-prune-'))
  tree = join(root, 'dsh-harness-1.2.3')

  // Removed: VCS and non-runtime trees.
  write('.git/config', '[core]\n')
  write('docs/architecture.md', '# doc\n')
  write('docs/.draft', 'x\n')
  write('docs/subsystems/index.md', '# subsystems\n')
  write('docs/creator/00-index.md', '# Creator\n')
  write('docs/creator/examples/nested.md', '# example\n')
  write('docs/creator/examples/tests/snippet.spec.ts', 'example\n')
  write('snapshots/case/expected.txt', 'x\n')
  write('benchmarks/bench.ts', 'x\n')
  write('python/README.md', 'x\n')
  write('website/index.md', 'x\n')
  write('dist/out.js', 'x\n')
  write('coverage/lcov.info', 'x\n')

  // Removed: per-device settings patches are operator state, never released.
  write('profile/web/device-patches/README.md', '# patches\n')
  write('profile/web/device-patches/serverlocal.yaml', 'merge:\n')
  write('profile/web/device-patches/serverlocal/presets/sysadmin/preset.yml', 'name: sysadmin\n')

  // Removed: source maps and incremental build metadata.
  write('tsconfig.host.tsbuildinfo', '{}')
  write('packages/foo/lib/index.js.map', '{}')
  write('apps/web/dist/assets/index.js.map', '{}')
  write('node_modules/dep/index.js.map', '{}')
  write('profile/web/node_modules/openai/internal/line.mjs.map', '{}')
  write('apps/web/dist/index.html', '<html></html>\n')

  // Removed: committed specs and tests outside installed dependencies.
  write('packages/foo/src/index.js', 'code\n')
  write('packages/foo/src/foo.spec.ts', 'test\n')
  write('packages/foo/tests/foo.spec.ts', 'test\n')
  write('packages/foo/tests/fixture.json', '{}\n')
  write('apps/cli/src/command.spec.mjs', 'test\n')
  write('apps/cli/tests/fixtures/web-browser-open/register.mjs', '// fixture\n')
  write('profile/web/tests/scaffold.ts', 'test\n')
  write('profile/web/packages/enpoi-demo/tests/keeper.spec.ts', 'test\n')
  write('lib/desktop-keyboard-test-types/tests/types.spec.ts', 'test\n')

  // Kept: the CLIProxyAPI provider's runtime helper scripts, metadata bundle,
  // and upstream license are read by the shipped installer/sync, not tests.
  write('profile/web/packages/enpoi-heavy-providers/scripts/cliproxyapi-install.mjs', '// helper\n')
  write('profile/web/packages/enpoi-heavy-providers/scripts/cliproxyapi-release.mjs', '// release helper\n')
  write('profile/web/packages/enpoi-heavy-providers/scripts/cliproxyapi-install.d.mts', 'export {}\n')
  write('profile/web/packages/enpoi-provider-sync/cliproxyapi-metadata.v8.0.54.json', '{}\n')
  write('profile/web/packages/enpoi-provider-sync/CLIProxyAPI-LICENSE.txt', 'MIT License\n')

  // Removed: Agent Notes (`.agents/skills` stays).
  write('.agents/notes/README.i18n.yaml', 'x\n')
  write('.agents/notes/implemented/process/note.md', 'x\n')
  write('.agents/skills/dsh-prose-standard/SKILL.md', '# skill\n')

  // Removed: installed-package docs. LICENSE files and runtime modules stay.
  write('node_modules/dep/index.js', 'code\n')
  write('node_modules/dep/README.md', '# readme\n')
  write('node_modules/dep/CHANGELOG.md', '# changes\n')
  write('node_modules/dep/HISTORY.md', '# history\n')
  write('node_modules/dep/LICENSE', 'MIT\n')
  write('node_modules/dep/license.txt', 'MIT\n')
  write('node_modules/dep/History.js', 'module.exports = 1\n')
  write('node_modules/dep/History.d.ts', 'export {}\n')
  write('profile/web/node_modules/openai/README.md', '# readme\n')
  write('profile/web/node_modules/openai/LICENSE', 'MIT\n')

  // Removed: optional native vendor binaries, documentation generators, and wasm engines.
  write('node_modules/.pnpm/@openai+codex@0.153.4-linux-x64/bin/codex', 'binary\n')
  write('node_modules/.pnpm/@anthropic-ai+claude-agent-sdk-linux-x64@0.3.263/bin/claude', 'binary\n')
  write('node_modules/.pnpm/@deepseek-ai+libreoffice-kit-wasm@0.1.1/assets/soffice.wasm', 'wasm\n')
  write('node_modules/.pnpm/mermaid@11.16.0/dist/mermaid.js', 'doc\n')
  write('node_modules/.pnpm/@mermaid-js+parser@1.2.0/dist/parser.js', 'doc\n')
  write('node_modules/.pnpm/vitepress-plugin-mermaid@2.0.17/index.js', 'doc\n')

  // Removed: build/dev/packaging-only packages; kept: TUI/browser runtime packages.
  write('node_modules/.pnpm/electron-winstaller@5.4.0_supports-color@9.4.0/node_modules/electron-winstaller/package.json', '{}')
  write('node_modules/.pnpm/lefthook@2.1.12/node_modules/lefthook/package.json', '{}')
  write('node_modules/.pnpm/lefthook-linux-x64@2.1.12/node_modules/lefthook-linux-x64/lefthook', 'bin')
  write('node_modules/.pnpm/oxlint@1.81.0_oxlint-tsgolint@7.0.2001/node_modules/oxlint/package.json', '{}')
  write('node_modules/.pnpm/@oxlint+binding-linux-x64-gnu@1.81.0/node_modules/@oxlint/binding/package.json', '{}')
  write('node_modules/.pnpm/oxlint-tsgolint@7.0.2001/node_modules/oxlint-tsgolint/package.json', '{}')
  write('node_modules/.pnpm/@oxlint-tsgolint+linux-x64@7.0.2001/node_modules/@oxlint-tsgolint/linux-x64/binding', 'bin')
  write('node_modules/.pnpm/typescript@6.0.3/node_modules/typescript/lib/typescript.js', 'ts')
  write('node_modules/.pnpm/@rolldown+binding-linux-x64-gnu@1.1.1/node_modules/@rolldown/binding/binding', 'bin')
  write('node_modules/.pnpm/@rolldown+pluginutils@1.0.1/node_modules/@rolldown/pluginutils/index.js', 'js')
  write('node_modules/.pnpm/rolldown@1.1.1/node_modules/rolldown/package.json', '{}')
  write('node_modules/.pnpm/tencentcloud-sdk-nodejs-teo@4.1.330/node_modules/tencentcloud-sdk-nodejs-teo/index.js', 'js')
  write('node_modules/.pnpm/tencentcloud-sdk-nodejs-common@4.1.220/node_modules/tencentcloud-sdk-nodejs-common/index.js', 'js')
  write('node_modules/.pnpm/onnxruntime-web@1.22.0-dev.20250409-89f8206ba4/node_modules/onnxruntime-web/dist/ort.js', 'js')
  write('node_modules/.pnpm/simple-icons@16.31.0/node_modules/simple-icons/data/simple-icons.json', '{}')
  write('node_modules/.pnpm/guid-typescript@1.0.9/node_modules/guid-typescript/index.js', 'js')
  write('node_modules/.pnpm/pnpm@11.28.5/node_modules/pnpm/bin/pnpm.cjs', 'js')
  write('node_modules/.pnpm/@trycua+cua-driver-linux-x64-gnu@0.28.0/node_modules/@trycua/driver/index.js', 'js')
  write('node_modules/.pnpm/sherpa-onnx-linux-x64@1.13.8/node_modules/sherpa-onnx-linux-x64/index.js', 'js')
  write('node_modules/.pnpm/chrome-devtools-mcp@1.9.0/node_modules/chrome-devtools-mcp/index.js', 'js')
  write('node_modules/.pnpm/chrome-devtools-frontend@1.0.1638082/node_modules/chrome-devtools-frontend/index.js', 'js')
  write('node_modules/.pnpm/playwright-core@1.61.1/node_modules/playwright-core/index.js', 'js')
  write('node_modules/.pnpm/@tencentcloud+tmeet@1.0.18/node_modules/@tencentcloud/tmeet/package.json', '{}')
  write('node_modules/.pnpm/@tencentcloud+tmeet@1.0.18/node_modules/@tencentcloud/tmeet/dist/tmeet-Linux-x86_64', 'bin')
  write('node_modules/.pnpm/@tencentcloud+tmeet@1.0.18/node_modules/@tencentcloud/tmeet/dist/tmeet-Linux-ARM64', 'bin')
  write('node_modules/.pnpm/@tencentcloud+tmeet@1.0.18/node_modules/@tencentcloud/tmeet/dist/tmeet-macOS-AppleSilicon', 'bin')
  write('node_modules/.pnpm/@tencentcloud+tmeet@1.0.18/node_modules/@tencentcloud/tmeet/dist/tmeet-macOS-Intel', 'bin')
  write('node_modules/.pnpm/@tencentcloud+tmeet@1.0.18/node_modules/@tencentcloud/tmeet/dist/tmeet-Windows-x86_64.exe', 'bin')

  // Removed: ENPOI TUI repo/dev artifacts; kept: compiled runtime surfaces.
  write('apps/enpoi-tui/WAVE10-REPORT.md', 'report\n')
  write('apps/enpoi-tui/ADAPTER-REPORT.md', 'report\n')
  write('apps/enpoi-tui/SYNC-FIXES-MERGE.md', 'notes\n')
  write('apps/enpoi-tui/TRY-IT.md', 'notes\n')
  write('apps/enpoi-tui/ADAPTER.md', 'docs\n')
  write('apps/enpoi-tui/AGENTS.md', 'agents\n')
  write('apps/enpoi-tui/CLAUDE.md', 'agents\n')
  write('apps/enpoi-tui/CODE_OF_CONDUCT.en.md', 'coc\n')
  write('apps/enpoi-tui/CODE_OF_CONDUCT.md', 'coc\n')
  write('apps/enpoi-tui/HOST-API-GAPS.md', 'notes\n')
  write('apps/enpoi-tui/README.md', 'readme\n')
  write('apps/enpoi-tui/README_ZH.md', 'readme\n')
  write('apps/enpoi-tui/THIRD_PARTY_LICENSES/LICENSE.txt', 'licenses\n')
  write('apps/enpoi-tui/captures/session.jsonl', 'capture\n')
  write('apps/enpoi-tui/docs/architecture.md', 'docs\n')
  write('apps/enpoi-tui/guide/dsh-tui-guide/cli.md', 'guide\n')
  write('apps/enpoi-tui/src/index.ts', 'source\n')
  write('apps/enpoi-tui/scripts/build.sh', 'build\n')
  write('apps/enpoi-tui/vendor/dsh-std/node_modules/typescript/lib/typescript.js', 'ts\n')
  write('apps/enpoi-tui/vendor/dsh-std/packages/core/lib/index.js', 'export {}\n')
  write('apps/enpoi-tui/lib/types/index.js', 'export {}\n')
  write('apps/enpoi-tui/lib/types/index.js.map', '{}')
  write('apps/enpoi-tui/bin/dsh-tui.js', '#!/usr/bin/env node\n')
  write('apps/enpoi-tui/assets/icon.txt', 'asset\n')
  write('apps/enpoi-tui/tui-profile/registry/registry-0.15.json', '{}\n')
  write('apps/enpoi-tui/LICENSE', 'MIT\n')
  write('apps/enpoi-tui/NOTICE', 'notice\n')

  // Kept: the updater tree, the unresolved desktop consumers, and product files.
  write('scripts/install.sh', '#!/usr/bin/env bash\n')
  write('scripts/tests/install.spec.ts', 'test\n')
  write('scripts/install-profile-merge.spec.ts', 'test\n')
  write('apps/desktop/tests/desktop.spec.ts', 'test\n')
  write('apps/desktop/src/main.js', 'code\n')
  write('apps/desktop-host/tests/host.spec.ts', 'test\n')
  write('apps/desktop-host/src/host.js', 'code\n')
  write('apps/cli/lib/bin.js', '// bin\n')
  write('package.json', '{}\n')
  write('THIRD_PARTY_NOTICES.md', 'notices\n')

  const result = spawnSync('bash', [script, tree], { encoding: 'utf8' })
  if (result.status !== 0) {
    throw new Error(`prune-release-tree.sh failed (${result.status}):\n${result.stdout}${result.stderr}`)
  }
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('prune-release-tree.sh', () => {
  it('removes the VCS, documentation, build-output, and device-patch trees', () => {
    for (const path of ['snapshots', 'benchmarks', 'python', 'website', 'dist', 'coverage', '.git', '.agents/notes', 'profile/web/device-patches']) {
      expect(exists(path), path).toBe(false)
    }
  })

  it('keeps the entire Creator documentation subtree and removes its siblings', () => {
    expect(exists('docs/creator/00-index.md')).toBe(true)
    expect(exists('docs/creator/examples/nested.md')).toBe(true)
    expect(exists('docs/creator/examples/tests/snippet.spec.ts')).toBe(true)
    expect(readdirSync(join(tree, 'docs'))).toEqual(['creator'])
  })

  it('removes source maps and tsbuildinfo files everywhere, including node_modules', () => {
    for (const path of [
      'tsconfig.host.tsbuildinfo',
      'packages/foo/lib/index.js.map',
      'apps/web/dist/assets/index.js.map',
      'node_modules/dep/index.js.map',
      'profile/web/node_modules/openai/internal/line.mjs.map',
    ]) {
      expect(exists(path), path).toBe(false)
    }
  })

  it('removes committed specs and tests outside node_modules', () => {
    for (const path of [
      'packages/foo/src/foo.spec.ts',
      'apps/cli/src/command.spec.mjs',
      'apps/cli/tests',
      'packages/foo/tests',
      'profile/web/tests',
      'profile/web/packages/enpoi-demo/tests',
      'lib/desktop-keyboard-test-types/tests',
    ]) {
      expect(exists(path), path).toBe(false)
    }
  })

  it('removes installed-package docs without touching LICENSE files or runtime modules', () => {
    for (const path of ['node_modules/dep/README.md', 'node_modules/dep/CHANGELOG.md', 'node_modules/dep/HISTORY.md', 'profile/web/node_modules/openai/README.md']) {
      expect(exists(path), path).toBe(false)
    }
    for (const path of ['node_modules/dep/LICENSE', 'node_modules/dep/license.txt', 'node_modules/dep/History.js', 'node_modules/dep/History.d.ts', 'node_modules/dep/index.js', 'profile/web/node_modules/openai/LICENSE']) {
      expect(exists(path), path).toBe(true)
    }
  })

  it('removes optional native vendor binaries, documentation generators, and wasm engines from node_modules', () => {
    for (const path of [
      'node_modules/.pnpm/@openai+codex@0.153.4-linux-x64',
      'node_modules/.pnpm/@anthropic-ai+claude-agent-sdk-linux-x64@0.3.263',
      'node_modules/.pnpm/@deepseek-ai+libreoffice-kit-wasm@0.1.1',
      'node_modules/.pnpm/mermaid@11.16.0',
      'node_modules/.pnpm/@mermaid-js+parser@1.2.0',
      'node_modules/.pnpm/vitepress-plugin-mermaid@2.0.17',
    ]) {
      expect(exists(path), path).toBe(false)
    }
  })

  it('keeps scripts/, apps/desktop*, .agents/skills, and product files', () => {
    for (const path of [
      'scripts/install.sh',
      'scripts/tests/install.spec.ts',
      'scripts/install-profile-merge.spec.ts',
      'apps/desktop/tests/desktop.spec.ts',
      'apps/desktop/src/main.js',
      'apps/desktop-host/tests/host.spec.ts',
      'apps/desktop-host/src/host.js',
      'apps/cli/lib/bin.js',
      '.agents/skills/dsh-prose-standard/SKILL.md',
      'apps/web/dist/index.html',
      'package.json',
      'THIRD_PARTY_NOTICES.md',
    ]) {
      expect(exists(path), path).toBe(true)
    }
  })

  it('keeps the CLIProxyAPI helper scripts, metadata bundle, and license', () => {
    for (const path of [
      'profile/web/packages/enpoi-heavy-providers/scripts/cliproxyapi-install.mjs',
      'profile/web/packages/enpoi-heavy-providers/scripts/cliproxyapi-release.mjs',
      'profile/web/packages/enpoi-heavy-providers/scripts/cliproxyapi-install.d.mts',
      'profile/web/packages/enpoi-provider-sync/cliproxyapi-metadata.v8.0.54.json',
      'profile/web/packages/enpoi-provider-sync/CLIProxyAPI-LICENSE.txt',
    ]) {
      expect(exists(path), path).toBe(true)
    }
  })

  it('removes build/dev/packaging-only packages while keeping browser, TUI, and native runtime packages', () => {
    for (const path of [
      'node_modules/.pnpm/electron-winstaller@5.4.0_supports-color@9.4.0',
      'node_modules/.pnpm/lefthook@2.1.12',
      'node_modules/.pnpm/lefthook-linux-x64@2.1.12',
      'node_modules/.pnpm/oxlint@1.81.0_oxlint-tsgolint@7.0.2001',
      'node_modules/.pnpm/@oxlint+binding-linux-x64-gnu@1.81.0',
      'node_modules/.pnpm/oxlint-tsgolint@7.0.2001',
      'node_modules/.pnpm/@oxlint-tsgolint+linux-x64@7.0.2001',
      'node_modules/.pnpm/typescript@6.0.3',
      'node_modules/.pnpm/@rolldown+binding-linux-x64-gnu@1.1.1',
      'node_modules/.pnpm/@rolldown+pluginutils@1.0.1',
      'node_modules/.pnpm/rolldown@1.1.1',
      'node_modules/.pnpm/tencentcloud-sdk-nodejs-teo@4.1.330',
      'node_modules/.pnpm/tencentcloud-sdk-nodejs-common@4.1.220',
      'node_modules/.pnpm/onnxruntime-web@1.22.0-dev.20250409-89f8206ba4',
      'node_modules/.pnpm/simple-icons@16.31.0',
      'apps/desktop-publisher',
    ]) {
      expect(exists(path), path).toBe(false)
    }
    for (const path of [
      'node_modules/.pnpm/guid-typescript@1.0.9/node_modules/guid-typescript/index.js',
      'node_modules/.pnpm/pnpm@11.28.5/node_modules/pnpm/bin/pnpm.cjs',
      'node_modules/.pnpm/@trycua+cua-driver-linux-x64-gnu@0.28.0/node_modules/@trycua/driver/index.js',
      'node_modules/.pnpm/sherpa-onnx-linux-x64@1.13.8/node_modules/sherpa-onnx-linux-x64/index.js',
      'node_modules/.pnpm/chrome-devtools-mcp@1.9.0/node_modules/chrome-devtools-mcp/index.js',
      'node_modules/.pnpm/chrome-devtools-frontend@1.0.1638082/node_modules/chrome-devtools-frontend/index.js',
      'node_modules/.pnpm/playwright-core@1.61.1/node_modules/playwright-core/index.js',
    ]) {
      expect(exists(path), path).toBe(true)
    }
  })

  it('strips foreign platform binaries from @tencentcloud/tmeet for the target platform', () => {
    const dist = 'node_modules/.pnpm/@tencentcloud+tmeet@1.0.18/node_modules/@tencentcloud/tmeet/dist'
    expect(exists(`${dist}/tmeet-Linux-x86_64`)).toBe(true)
    expect(exists('node_modules/.pnpm/@tencentcloud+tmeet@1.0.18/node_modules/@tencentcloud/tmeet/package.json')).toBe(true)
    for (const name of ['tmeet-Linux-ARM64', 'tmeet-macOS-AppleSilicon', 'tmeet-macOS-Intel', 'tmeet-Windows-x86_64.exe']) {
      expect(exists(`${dist}/${name}`), name).toBe(false)
    }
  })

  it('removes ENPOI TUI repo/dev artifacts without touching the compiled runtime surfaces', () => {
    for (const path of [
      'apps/enpoi-tui/WAVE10-REPORT.md',
      'apps/enpoi-tui/ADAPTER-REPORT.md',
      'apps/enpoi-tui/SYNC-FIXES-MERGE.md',
      'apps/enpoi-tui/TRY-IT.md',
      'apps/enpoi-tui/ADAPTER.md',
      'apps/enpoi-tui/AGENTS.md',
      'apps/enpoi-tui/CLAUDE.md',
      'apps/enpoi-tui/CODE_OF_CONDUCT.md',
      'apps/enpoi-tui/CODE_OF_CONDUCT.en.md',
      'apps/enpoi-tui/HOST-API-GAPS.md',
      'apps/enpoi-tui/README.md',
      'apps/enpoi-tui/README_ZH.md',
      'apps/enpoi-tui/THIRD_PARTY_LICENSES',
      'apps/enpoi-tui/captures',
      'apps/enpoi-tui/docs',
      'apps/enpoi-tui/guide',
      'apps/enpoi-tui/src',
      'apps/enpoi-tui/scripts',
      'apps/enpoi-tui/vendor/dsh-std/node_modules',
      'apps/enpoi-tui/lib/types/index.js.map',
    ]) {
      expect(exists(path), path).toBe(false)
    }
    for (const path of [
      'apps/enpoi-tui/lib/types/index.js',
      'apps/enpoi-tui/bin/dsh-tui.js',
      'apps/enpoi-tui/assets/icon.txt',
      'apps/enpoi-tui/tui-profile/registry/registry-0.15.json',
      'apps/enpoi-tui/vendor/dsh-std/packages/core/lib/index.js',
      'apps/enpoi-tui/LICENSE',
      'apps/enpoi-tui/NOTICE',
    ]) {
      expect(exists(path), path).toBe(true)
    }
  })

  it('fails with usage when the tree argument is missing or not a directory', () => {
    const missing = spawnSync('bash', [script], { encoding: 'utf8' })
    expect(missing.status).toBe(2)
    expect(missing.stderr).toContain('usage: prune-release-tree.sh')
    const notDirectory = spawnSync('bash', [script, join(root, 'does-not-exist')], { encoding: 'utf8' })
    expect(notDirectory.status).toBe(2)
    expect(notDirectory.stderr).toContain('not a directory')
    const badOs = spawnSync('bash', [script, tree, '--os', 'freebsd'], { encoding: 'utf8' })
    expect(badOs.status).toBe(2)
    expect(badOs.stderr).toContain('unsupported target os')
    // win32 is now an accepted target (previously rejected).
    const winOk = spawnSync('bash', [script, tree, '--os', 'win32', '--arch', 'x64'], { encoding: 'utf8' })
    expect(winOk.status, winOk.stderr).toBe(0)
    const badArch = spawnSync('bash', [script, tree, '--arch', 'riscv'], { encoding: 'utf8' })
    expect(badArch.status).toBe(2)
    expect(badArch.stderr).toContain('unsupported target arch')
  })

  it.each([
    ['linux', 'x64', 'linux/x64', 'libonnxruntime.so.1', 'tmeet-Linux-x86_64', 'linux-x64'],
    ['linux', 'arm64', 'linux/arm64', 'libonnxruntime.so.1', 'tmeet-Linux-ARM64', 'linux-arm64'],
    ['darwin', 'arm64', 'darwin/arm64', 'libonnxruntime.1.23.2.dylib', 'tmeet-macOS-AppleSilicon', 'darwin-arm64'],
    ['darwin', 'x64', 'darwin/x64', 'libonnxruntime.1.23.2.dylib', 'tmeet-macOS-Intel', 'darwin-x64'],
    ['win32', 'x64', 'win32/x64', 'onnxruntime.dll', 'tmeet-Windows-x86_64.exe', 'win32-x64'],
    // Windows ARM64 has no tmeet binary: every tmeet binary is dropped cleanly.
    ['win32', 'arm64', 'win32/arm64', 'onnxruntime.dll', null, 'win32-arm64'],
  ] as const)('strips foreign native binaries for --os %s --arch %s', (os, arch, keepDir, keepLib, keepTmeet, ptyKeep) => {
    const platformRoot = mkdtempSync(join(tmpdir(), 'dsh-prune-platform-'))
    try {
      const platformTree = join(platformRoot, 'tree')
      const put = (rel: string, contents = 'x'): void => {
        const path = join(platformTree, rel)
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, contents)
      }
      const onnx = 'node_modules/.pnpm/onnxruntime-node@1.23.2/node_modules/onnxruntime-node/bin/napi-v6'
      for (const [key, lib] of [
        ['linux/x64', 'libonnxruntime.so.1'],
        ['linux/arm64', 'libonnxruntime.so.1'],
        ['darwin/arm64', 'libonnxruntime.1.23.2.dylib'],
        ['darwin/x64', 'libonnxruntime.1.23.2.dylib'],
        ['win32/x64', 'onnxruntime.dll'],
        ['win32/arm64', 'onnxruntime.dll'],
      ] as const) {
        put(`${onnx}/${key}/onnxruntime_binding.node`, 'binding')
        put(`${onnx}/${key}/${lib}`, 'lib')
      }
      // Windows DirectML + DirectX shader compilers: CPU-only embeddings strip them.
      for (const key of ['win32/x64', 'win32/arm64']) {
        put(`${onnx}/${key}/DirectML.dll`, 'dml')
        put(`${onnx}/${key}/dxcompiler.dll`, 'dxc')
        put(`${onnx}/${key}/dxil.dll`, 'dxil')
      }
      put(`${onnx}/linux/x64/libonnxruntime_providers_cuda.so`, 'cuda')
      put(`${onnx}/linux/x64/libonnxruntime_providers_tensorrt.so`, 'tensorrt')
      put(`${onnx}/linux/x64/libonnxruntime_providers_shared.so`, 'shared')
      const tmeet = 'node_modules/.pnpm/@tencentcloud+tmeet@1.0.18/node_modules/@tencentcloud/tmeet/dist'
      for (const bin of ['tmeet-Linux-x86_64', 'tmeet-Linux-ARM64', 'tmeet-macOS-AppleSilicon', 'tmeet-macOS-Intel', 'tmeet-Windows-x86_64.exe']) {
        put(`${tmeet}/${bin}`, 'bin')
      }
      const pty = 'node_modules/.pnpm/node-pty@1.2.0/node_modules/node-pty/prebuilds'
      for (const key of ['linux-x64', 'linux-arm64', 'darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64']) {
        put(`${pty}/${key}/pty.node`, 'native')
      }
      put(`${pty}/win32-x64/conpty.pdb`, 'debug')
      for (const key of ['linux-x64', 'linux-arm64', 'darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64']) {
        put(`node_modules/.pnpm/@img+sharp-libvips-${key}@1.3.4/node_modules/@img/sharp-libvips-${key}/lib/libvips`, 'lib')
      }

      const result = spawnSync('bash', [script, platformTree, '--os', os, '--arch', arch], { encoding: 'utf8' })
      expect(result.status, result.stdout + result.stderr).toBe(0)

      const onnxBase = join(platformTree, onnx)
      const keptOnnx = join(onnxBase, keepDir)
      expect(existsSync(join(keptOnnx, keepLib)), keepLib).toBe(true)
      expect(existsSync(join(keptOnnx, 'onnxruntime_binding.node'))).toBe(true)
      expect(existsSync(join(keptOnnx, 'libonnxruntime_providers_cuda.so'))).toBe(false)
      expect(existsSync(join(keptOnnx, 'libonnxruntime_providers_tensorrt.so'))).toBe(false)
      if (os === 'win32') {
        // CPU-only embeddings: DirectML + DirectX shader compilers are stripped.
        for (const stripped of ['DirectML.dll', 'dxcompiler.dll', 'dxil.dll']) {
          expect(existsSync(join(keptOnnx, stripped)), stripped).toBe(false)
        }
      }
      for (const other of ['linux/x64', 'linux/arm64', 'darwin/arm64', 'darwin/x64', 'win32/x64', 'win32/arm64']) {
        if (other === keepDir) continue
        expect(existsSync(join(onnxBase, other)), other).toBe(false)
      }
      const tmeetBase = join(platformTree, tmeet)
      if (keepTmeet !== null) expect(existsSync(join(tmeetBase, keepTmeet)), keepTmeet).toBe(true)
      for (const bin of ['tmeet-Linux-x86_64', 'tmeet-Linux-ARM64', 'tmeet-macOS-AppleSilicon', 'tmeet-macOS-Intel', 'tmeet-Windows-x86_64.exe']) {
        if (bin === keepTmeet) continue
        expect(existsSync(join(tmeetBase, bin)), bin).toBe(false)
      }

      const ptyBase = join(platformTree, pty)
      expect(existsSync(join(ptyBase, ptyKeep, 'pty.node')), ptyKeep).toBe(true)
      for (const key of ['linux-x64', 'linux-arm64', 'darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64']) {
        if (key === ptyKeep) continue
        expect(existsSync(join(ptyBase, key)), key).toBe(false)
      }
      expect(existsSync(join(ptyBase, 'win32-x64/conpty.pdb'))).toBe(false)

      const sharpKeep = `@img+sharp-libvips-${os}-${arch}@1.3.4`
      expect(existsSync(join(platformTree, 'node_modules/.pnpm', sharpKeep))).toBe(true)
      for (const key of ['linux-x64', 'linux-arm64', 'darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64']) {
        if (key === `${os}-${arch}`) continue
        expect(existsSync(join(platformTree, `node_modules/.pnpm/@img+sharp-libvips-${key}@1.3.4`)), key).toBe(false)
      }
      // The kept platform directory holds the narrow target triplet.
      expect(readdirSync(join(onnxBase, os))).toEqual([arch])
    } finally {
      rmSync(platformRoot, { recursive: true, force: true })
    }
  })
})
