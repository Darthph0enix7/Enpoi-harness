/** Side chat panel: errors, Markdown, stop, new thread while running, switching, draft persistence, and screenshots. */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { launchWebScaffold, watchConsole, type WebScaffold } from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const FIXTURE = fileURLToPath(new URL('../../../snapshots/web/lifecycle-chrome/session.v3.jsonl', import.meta.url))
const SHOTS = '/tmp/opencode/w170-sidechat'
const MARKDOWN = '- first item\n- second item\n\n```ts\nconst answer = 42\n```'

function textChunks(text: string) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

describe('web e2e: Side chat panel', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  let replayRoot: string | undefined

  beforeAll(async () => {
    replayRoot = await mkdtemp(join(tmpdir(), 'dsh-side-chat-replay-'))
    const replayOverride = join(replayRoot, 'replay.override.json')
    await writeFile(replayOverride, JSON.stringify([
      { kind: 'chunks', chunks: textChunks(MARKDOWN) },
      { kind: 'chunks', chunks: textChunks('Second answer') },
      { kind: 'hang' },
    ]))
    scaffold = await launchWebScaffold({ replayFixture: FIXTURE, replayOverride, compareReplaySession: false })
    await scaffold.ctx.settings.update('ui-settings-general', { onboardingCompleted: '2026-10-03.1' })
    browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE === undefined
      ? {}
      : { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE })
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
  })

  afterAll(async () => {
    try {
      await browser?.close()
    } finally {
      try {
        await scaffold?.close()
      } finally {
        if (replayRoot !== undefined) await rm(replayRoot, { recursive: true, force: true })
      }
    }
  })

  it('covers errors, Markdown, stop, new thread while running, switching, draft persistence, and screenshots', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-side-chat-panel'))
    const column = page.locator('[data-rightbar-col]')
    await column.locator('[data-sidebar-right-rail-item="sideChat"]').click()
    await column.locator('[data-side-chat-page]').waitFor({ timeout: 15_000 })
    const input = column.locator('[data-side-chat-input]')
    const send = column.locator('[data-side-chat-send]')

    // Default free group has no model in this scaffold: clear typed error.
    await input.fill('What is the secret word?')
    await send.click()
    await column.locator('[data-side-chat-error]').waitFor({ timeout: 15_000 })
    expect(await column.locator('[data-side-chat-error]').innerText()).toContain('No free model is available')

    // Pick a concrete model and get a Markdown answer.
    await column.locator('[data-side-chat-picker] [data-model-trigger]').click()
    await page.locator('[data-model-row] button[data-model-name="deepseek-v4-flash"]').click()
    await input.fill('First question')
    await send.click()
    await column.locator('[data-side-chat-answer]').waitFor({ timeout: 15_000 })
    const answer = column.locator('[data-side-chat-answer]')
    expect(await answer.locator('ul li').count()).toBe(2)
    expect(await answer.locator('pre, code').first().innerText()).toContain('const answer = 42')
    expect(await column.locator('[data-side-chat-model]').innerText()).toContain('deepseek-official/deepseek-v4-flash')
    expect(await column.locator('[data-side-chat-asof]').getAttribute('title')).toContain('event')
    const answerColor = await answer.evaluate(el => getComputedStyle(el).color)
    const questionColor = await column.locator('[data-side-chat-question]').first().evaluate(el => getComputedStyle(el).color)
    expect(answerColor).toBe(questionColor)

    // Desktop light and dark screenshots after transitions settle.
    await mkdir(SHOTS, { recursive: true })
    await page.waitForTimeout(300)
    await page.screenshot({ path: `${SHOTS}/desktop-light.png` })
    await page.evaluate(() => { document.body.setAttribute('data-ds-dark-theme', '') })
    await page.waitForTimeout(300)
    await page.screenshot({ path: `${SHOTS}/desktop-dark.png` })
    await page.evaluate(() => { document.body.removeAttribute('data-ds-dark-theme') })
    await page.waitForTimeout(300)

    // Follow-up on the same thread.
    await input.fill('Second question')
    await send.click()
    await column.locator('[data-side-chat-answer]').filter({ hasText: 'Second answer' }).waitFor({ timeout: 15_000 })
    expect(await column.locator('[data-side-chat-turn]').count()).toBe(2)

    // New thread while a question is running: the old thread keeps running in its own thread.
    await column.locator('[data-side-chat-new]').click()
    await column.locator('[data-side-chat-empty]').waitFor()
    await input.fill('Running question')
    await send.click()
    await column.locator('[data-side-chat-turn][data-state="running"]').waitFor({ timeout: 15_000 })
    await column.locator('[data-side-chat-new]').click()
    await column.locator('[data-side-chat-empty]').waitFor()
    expect(await column.locator('[data-side-chat-turn]').count()).toBe(0)

    // Switch back to the running thread and stop it.
    await column.locator('[data-side-chat-switcher-button]').click()
    const runningItem = page.locator('[role="menuitem"]').filter({ hasText: 'Running question' })
    await runningItem.waitFor({ timeout: 10_000 })
    await runningItem.click()
    await column.locator('[data-side-chat-turn][data-state="running"]').waitFor({ timeout: 10_000 })
    await column.locator('[data-side-chat-stop]').click()
    await column.locator('[data-side-chat-turn][data-state="stopped"]').waitFor({ timeout: 15_000 })
    expect(await column.locator('[data-side-chat-badge="stopped"]').innerText()).toBe('Stopped')
    expect(await input.inputValue()).toBe('')

    // Switch to the other thread and back.
    await column.locator('[data-side-chat-switcher-button]').click()
    const otherItem = page.locator('[role="menuitem"]').filter({ hasText: 'First question' })
    await otherItem.waitFor({ timeout: 10_000 })
    await otherItem.click()
    await column.locator('[data-side-chat-question]').filter({ hasText: 'First question' }).waitFor({ timeout: 10_000 })
    expect(await column.locator('[data-side-chat-turn]').count()).toBe(2)

    // Phone light and dark screenshots after transitions settle.
    await page.setViewportSize({ width: 390, height: 844 })
    // Entering the phone layout starts with the panel closed, by design.
    await page.locator('[data-side-chat-page]').waitFor({ state: 'hidden', timeout: 10_000 })
    await page.locator('[data-mobile-surface="sideChat"]').click()
    await page.locator('[data-side-chat-page]').waitFor({ state: 'visible', timeout: 10_000 })
    await page.waitForTimeout(300)
    await page.screenshot({ path: `${SHOTS}/phone-light.png` })
    // A real theme change keeps the open panel on screen.
    await scaffold.ctx.settings.update('ui-theme', { preference: 'dark' })
    await expect.poll(() => page.evaluate(() => document.body.hasAttribute('data-ds-dark-theme'))).toBe(true)
    await page.waitForTimeout(500)
    expect(await page.locator('[data-side-chat-page]').isVisible()).toBe(true)
    await page.screenshot({ path: `${SHOTS}/phone-dark.png` })
    await scaffold.ctx.settings.update('ui-theme', { preference: 'light' })
    await expect.poll(() => page.evaluate(() => document.body.hasAttribute('data-ds-dark-theme'))).toBe(false)
    await page.setViewportSize({ width: 1680, height: 1000 })
    await page.waitForTimeout(300)

    // Draft survives closing and reopening the panel.
    await input.fill('draft survives')
    await column.locator('[data-sidebar-right-rail-item="sideChat"]').click()
    await column.locator('[data-side-chat-page]').waitFor({ state: 'hidden', timeout: 10_000 })
    await column.locator('[data-sidebar-right-rail-item="sideChat"]').click()
    await column.locator('[data-side-chat-page]').waitFor({ state: 'visible', timeout: 15_000 })
    expect(await column.locator('[data-side-chat-input]').inputValue()).toBe('draft survives')
    expect(tripwire.pageErrors).toEqual([])
  })
})
