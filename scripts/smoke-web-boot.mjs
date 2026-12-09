#!/usr/bin/env node
/**
 * Release smoke: open the Web UI in a real headless browser and require the
 * client to leave the boot page ("Loading plugins…") and mount the app.
 *
 * An HTTP 200 for the page proves only that the server answered. Twice a
 * release served 200 while every browser stayed on the boot page forever
 * (client namespace recursion), so the release gate also boots the client.
 *
 * Usage: node scripts/smoke-web-boot.mjs <tokenized-url> [timeoutMs]
 * Browser: system Chrome (GitHub runners ship it), else $CHROME_PATH.
 * Exit 0 = booted; 1 = stuck/failed (prints boot text, page errors, console errors).
 */
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'

const url = process.argv[2]
const timeoutMs = Number(process.argv[3] ?? 120_000)
if (url === undefined) {
  console.error('usage: smoke-web-boot.mjs <url> [timeoutMs]')
  process.exit(2)
}

const require = createRequire(new URL('../apps/web/package.json', import.meta.url))
const { chromium } = require('playwright')

const candidates = [
  process.env.CHROME_PATH,
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(value => value !== undefined && value !== '' && existsSync(value))
const executablePath = candidates[0]
if (executablePath === undefined) {
  console.error('smoke-web-boot: no Chrome/Chromium found (set CHROME_PATH)')
  process.exit(1)
}

const browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] })
const page = await browser.newPage()
const problems = []
page.on('pageerror', error => problems.push(`pageerror: ${String(error).slice(0, 400)}`))
page.on('console', (message) => {
  if (message.type() === 'error') problems.push(`console: ${message.text().slice(0, 400)}`)
})

let booted = false
try {
  await page.goto(url, { timeout: 60_000 })
  // The boot page removes itself when the application mounts.
  await page.waitForFunction(() => document.querySelector('[data-dsh-boot]') === null, undefined, { timeout: timeoutMs })
  booted = true
} catch {
  // reported below
}
const bootText = booted
  ? ''
  : await page.evaluate(() => document.querySelector('[data-dsh-boot]')?.textContent ?? '').catch(() => '')
await browser.close()

if (booted) {
  console.log('smoke-web-boot: client booted and mounted')
  process.exit(0)
}
console.error(`smoke-web-boot: client did not boot within ${String(timeoutMs)} ms`)
console.error(`boot page: ${bootText.replace(/\s+/g, ' ').trim()}`)
for (const line of problems.slice(-20)) console.error(line)
process.exit(1)
