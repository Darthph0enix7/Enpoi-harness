/**
 * Real-browser proof for the portable stick browser mode. A throwaway Chromium
 * profile types a draft, opens a seeded chat with unique markers, changes a
 * setting, reloads, and is then killed hard. The whole profile folder is
 * searched for the markers, the draft, the login token, and the session title.
 * The same flow runs with the normal setting to show the difference.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { chromium, type BrowserContext, type Page } from 'playwright'
import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { launchWebScaffold, seedSession, type WebScaffold } from './scaffold.ts'
import { writeComposerDraft } from './support.ts'

const UI_STATE_PACKAGE = join(process.cwd(), 'profile/web/packages/enpoi-ui-state/package.json')

/** Use the already-installed Chromium when Playwright's pinned revision is absent. */
function chromiumExecutable(): string | undefined {
  const pinned = chromium.executablePath()
  if (existsSync(pinned)) return undefined
  const cache = join(homedir(), '.cache', 'ms-playwright')
  if (!existsSync(cache)) return undefined
  const candidates = readdirSync(cache)
    .filter(name => /^chromium-\d+$/u.test(name))
    .sort()
    .reverse()
    .map(name => join(cache, name, 'chrome-linux64', 'chrome'))
    .filter(path => existsSync(path))
  return candidates[0]
}

function fixture(chatMarker: string, titleMarker: string): string {
  return [
    JSON.stringify({
      version: 3, isSeeded: false, createdAt: 0, cwd: '{{cwd}}', delegationDepth: 0,
      type: 'session', id: '{{session:1}}',
    }),
    JSON.stringify({ type: 'turn/start', data: { turn: 1 } }),
    JSON.stringify({ type: 'step/start', data: { turn: 1, step: 1 } }),
    JSON.stringify({
      type: 'user/message',
      data: {
        content: [{ type: 'text', text: chatMarker }],
        source: { kind: 'user', rpcId: '{{rpc:1}}' },
        role: 'user', id: '{{message:1}}',
      },
      surfaceOp: 'append',
    }),
    JSON.stringify({
      type: 'session/title',
      data: { title: titleMarker, messageSeqs: [2], source: { kind: 'fallback' } },
    }),
    JSON.stringify({ type: 'step/end', data: { turn: 1, step: 1 } }),
    JSON.stringify({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }),
    '',
  ].join('\n')
}

async function filesUnder(root: string): Promise<string[]> {
  const out: string[] = []
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile()) out.push(path)
    }
  }
  await walk(root)
  return out
}

/** Whether a profile file is one of the browser storage/cache/cookie stores. */
function isStorageFile(path: string): boolean {
  return /(?:Local Storage|Session Storage|IndexedDB|Cache|Cookies|Service Worker|WebStorage)/u.test(path)
}

async function searchProfile(root: string, needles: readonly string[]): Promise<Record<string, string[]>> {
  const files = await filesUnder(root)
  const found: Record<string, string[]> = Object.fromEntries(needles.map(needle => [needle, []]))
  for (const file of files) {
    let bytes: Buffer
    try { bytes = await readFile(file) } catch { continue }
    for (const needle of needles) {
      const utf8 = Buffer.from(needle, 'utf8')
      const utf16 = Buffer.from(needle, 'utf16le')
      if (bytes.includes(utf8) || bytes.includes(utf16)) found[needle]?.push(relative(root, file))
    }
  }
  return found
}

/** Kill every Chromium process using this throwaway profile (hard kill, no clean shutdown). */
function killBrowserProcesses(profileDir: string): void {
  let output = ''
  try { output = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }) } catch { return }
  for (const line of output.split('\n')) {
    if (!line.includes(profileDir)) continue
    const pid = Number(line.trim().split(/\s+/u)[0])
    if (!Number.isInteger(pid) || pid <= 0) continue
    try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
  }
}

async function openSeededSession(page: Page, title: string): Promise<void> {
  const opener = page.getByRole('button', { name: 'Open sidebar', exact: true })
  if (await opener.count() > 0 && await opener.isVisible()) await opener.click()
  for (const groupName of ['Other sessions', 'Ungrouped']) {
    const group = page.getByRole('treeitem').filter({ hasText: groupName })
    if (await group.count() > 0 && await group.first().getAttribute('aria-expanded') === 'false') {
      await group.first().click()
    }
  }
  const row = page.getByRole('treeitem').filter({ has: page.getByText(title, { exact: true }) })
  await row.first().waitFor({ timeout: 15_000 })
  await row.first().click()
  await page.locator('[data-composer-input][contenteditable="true"]').first().waitFor({ timeout: 15_000 })
}

async function runMode(ephemeral: boolean): Promise<Record<string, string[]>> {
  const suffix = `${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`
  const chatMarker = `EPHEMERAL_CHAT_MARKER_${suffix}`
  const titleMarker = `EPHEMERAL_TITLE_MARKER_${suffix}`
  const draftMarker = `EPHEMERAL_DRAFT_MARKER_${suffix}`
  const profileDir = await mkdtemp(join(tmpdir(), 'dsh-ephemeral-profile-'))
  let scaffold: WebScaffold | undefined
  let context: BrowserContext | undefined
  try {
    const overlayPath = join(profileDir, 'ui-state.patch.yml')
    await writeFile(overlayPath, [
      '- insert:',
      '    - id: enpoi-ui-state',
      "      name: 'dsh-enpoi-ui-state'",
      '',
    ].join('\n'))
    scaffold = await launchWebScaffold({
      ephemeralBrowser: ephemeral,
      extraOverlayPath: overlayPath,
      extraInstallAnchors: [UI_STATE_PACKAGE],
    })
    await scaffold.ctx.settings.update('ui-settings-general', { onboardingCompleted: '2026-10-03.1' })
    const sessionId = brandString<SessionId>(`ephemeral-profile-${suffix}`)
    await seedSession(scaffold, fixture(chatMarker, titleMarker), sessionId)
    await scaffold.ctx.sessionController.rename({ sessionId, title: titleMarker })
    const loginToken = new URL(scaffold.authenticatedUrl).searchParams.get('token') ?? ''
    expect(loginToken).not.toBe('')

    const executablePath = chromiumExecutable()
    context = await chromium.launchPersistentContext(profileDir, {
      headless: true,
      ...executablePath === undefined ? {} : { executablePath },
      viewport: { width: 1680, height: 1000 },
      locale: 'en-US',
      timezoneId: 'Asia/Shanghai',
    })
    const page = context.pages()[0] ?? await context.newPage()
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    expect(page.url()).not.toContain(loginToken)
    const cookies = await context.cookies()
    const cookieValue = cookies.find(cookie => cookie.name.startsWith('dsh-auth-'))?.value ?? ''
    // The entry token is single-use: replaying it after the browser used it fails.
    const replay = await fetch(scaffold.authenticatedUrl, { redirect: 'manual' })
    expect(replay.status).toBe(ephemeral ? 401 : 303)
    await openSeededSession(page, titleMarker)
    const composer = page.locator('[data-composer-input]').first()
    await writeComposerDraft(page, composer, draftMarker)
    // Let the host-side draft mirror receive the debounced push.
    await page.waitForTimeout(1_200)

    const opener = page.getByRole('button', { name: 'Open sidebar', exact: true })
    if (await opener.count() > 0 && await opener.isVisible()) await opener.click()
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
    await dialog.getByRole('button', { name: 'General', exact: true }).click()
    await dialog.getByRole('button', { name: 'Dark', exact: true }).click()
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached', timeout: 10_000 })

    await page.reload({ waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await openSeededSession(page, titleMarker)
    await expect.poll(async () => await page.locator('[data-composer-input]').first().textContent(), { timeout: 15_000 })
      .toContain(draftMarker)
    await page.waitForTimeout(1_000)

    // Kill the browser hard: no clean shutdown code can run.
    killBrowserProcesses(profileDir)
    await new Promise<void>((resolve) => { setTimeout(resolve, 1_500) })
    const needles = [chatMarker, titleMarker, draftMarker, loginToken, ...cookieValue === '' ? [] : [cookieValue]]
    const findings = await searchProfile(profileDir, needles)
    console.log(`[ephemeral-browser-profile] ${ephemeral ? 'stick' : 'normal'} findings:`, JSON.stringify({
      chatMarker: findings[chatMarker],
      titleMarker: findings[titleMarker],
      draftMarker: findings[draftMarker],
      loginToken: findings[loginToken],
      cookieValue: cookieValue === '' ? [] : findings[cookieValue],
    }))
    return { ...findings, __cookieValue: cookieValue === '' ? [] : [cookieValue] }
  } finally {
    await context?.close().catch(() => {})
    await scaffold?.close().catch(() => {})
    await rm(profileDir, { recursive: true, force: true })
  }
}

describe('real browser profile leftovers', () => {
  it('leaves no marker, draft, cookie, or session title in the profile with the stick setting', async () => {
    const findings = await runMode(true)
    const cookieValue = findings.__cookieValue?.[0] ?? ''
    for (const [needle, files] of Object.entries(findings)) {
      if (needle === '__cookieValue') continue
      if (needle === cookieValue) {
        expect(files, 'stick profile contains the login cookie').toEqual([])
        continue
      }
      if (needle.startsWith('EPHEMERAL_')) {
        expect(files, `stick profile contains ${needle}`).toEqual([])
        continue
      }
      // The entry token is in the URL by design; it must not reach storage,
      // cache, or cookie files, and it is single-use (asserted above).
      expect(files.filter(isStorageFile), 'stick storage contains the entry token').toEqual([])
    }
  }, 180_000)

  it('keeps the normal browser behavior (draft persists in the profile)', async () => {
    const findings = await runMode(false)
    const draftFiles = Object.entries(findings).find(([needle]) => needle.startsWith('EPHEMERAL_DRAFT_MARKER_'))?.[1] ?? []
    expect(draftFiles.length).toBeGreaterThan(0)
  }, 180_000)
})
