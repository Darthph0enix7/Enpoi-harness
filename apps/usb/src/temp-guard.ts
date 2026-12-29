/**
 * Delete the stick's temporary folder even when the harness is killed or the
 * stick is pulled out. A shell of the PC itself waits on a pipe; the operating
 * system closes that pipe when the harness ends for any reason.
 * @module @deepseek-ai/dsh-usb/temp-guard
 */

import { spawn } from 'node:child_process'
import { dirname } from 'node:path'
import { untrackProcess } from './process-tracker.ts'

/** Retry for a few seconds: programs the harness started may still hold files. */
const POSIX_SCRIPT = 'read -r _; for _ in 1 2 3 4 5; do rm -rf -- "$1" && [ ! -e "$1" ] && exit 0; sleep 1; done; exit 0'
const WINDOWS_SCRIPT = 'set /p x= & for /l %i in (1,1,5) do if exist "%ENPOI_TEMP_FOLDER%" (rmdir /s /q "%ENPOI_TEMP_FOLDER%" & ping -n 2 127.0.0.1 >nul) & exit /b 0'

/**
 * Start the waiting shell. It never keeps the harness alive.
 * @param folder - absolute path of this run's private temporary folder.
 */
export function guardTempFolder(folder: string): void {
  const windows = process.platform === 'win32'
  const options = {
    // Neither the program nor its working folder may sit on the stick.
    cwd: dirname(folder),
    // Its own process group: Ctrl+C or a closed terminal must not end it first.
    detached: true,
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'ignore'] as ['pipe', 'ignore', 'ignore'],
  }
  const child = windows
    ? spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"${WINDOWS_SCRIPT}"`], {
      ...options,
      env: { ...process.env, ENPOI_TEMP_FOLDER: folder },
      windowsVerbatimArguments: true,
    })
    : spawn('/bin/sh', ['-c', POSIX_SCRIPT, 'sh', folder], options)
  untrackProcess(child)
  child.on('error', (error) => {
    process.stderr.write(`Enpoi stick: temporary files stay on this PC after a crash: ${error.message}\n`)
  })
  child.stdin.on('error', () => { /* the shell ended early; the next start still cleans up */ })
  child.unref()
  ;(child.stdin as unknown as { unref(): void }).unref()
}
