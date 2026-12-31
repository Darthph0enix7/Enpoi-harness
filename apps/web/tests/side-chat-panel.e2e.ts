/** Side chat panel: no-free-model error, shared model picker, scripted answer, and screenshots. */
import { mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { launchWebScaffold, watchConsole, type WebScaffold } from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const FIXTURE = fileURLToPath(new URL('../../../snapshots/web/lifecycle-chrome/session.v3.jsonl', import.meta.url))
const SHOTS = '/tmp/opencode/w170-sidechat'

describe('web e2e: Side chat panel', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({ replayFixture: FIXTURE, compareReplaySession: false })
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
    await browser?.close()
    await scaffold?.close()
  })

  it('shows the no-free-model error, picks a model, answers, and keeps the panel beside the chat', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-side-chat-panel'))
    const column = page.locator('[data-rightbar-col]')
    await column.locator('[data-sidebar-right-rail-item="sideChat"]').click()
    await column.locator('[data-side-chat-page]').waitFor({ timeout: 15_000 })
    const input = column.locator('[data-side-chat-input]')
    await input.fill('What is the secret word?')
    await column.locator('[data-side-chat-send]').click()
    await column.locator('[data-side-chat-error]').waitFor({ timeout: 15_000 })
    expect(await column.locator('[data-side-chat-error]').innerText()).toContain('No free model is available')

    await column.locator('[data-side-chat-picker] [data-model-trigger]').click()
    await page.locator('[data-model-row] button[data-model-name="deepseek-v4-flash"]').click()
    await input.fill('What is the secret word?')
    await column.locator('[data-side-chat-send]').click()
    await column.locator('[data-side-chat-answer]').waitFor({ timeout: 15_000 })
    expect(await column.locator('[data-side-chat-answer]').innerText()).toBe('LIGHTHOUSE')
    expect(await column.locator('[data-side-chat-model]').innerText()).toContain('deepseek-official/deepseek-v4-flash')
    expect(await column.locator('[data-side-chat-asof]').innerText()).toContain('Based on chat up to event')

    await mkdir(SHOTS, { recursive: true })
    await page.screenshot({ path: `${SHOTS}/desktop-light.png` })
    await page.evaluate(() => { document.body.setAttribute('data-ds-dark-theme', '') })
    await page.screenshot({ path: `${SHOTS}/desktop-dark.png` })
    await page.setViewportSize({ width: 390, height: 844 })
    await page.screenshot({ path: `${SHOTS}/phone.png` })
    expect(tripwire.pageErrors).toEqual([])
  })
})
