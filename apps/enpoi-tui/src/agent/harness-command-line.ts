/**
 * Harness process recognition. Keep this file free of imports: the repository's
 * own type check reads it before the TUI's packages are installed.
 * @module agent/harness-command-line
 */

/**
 * Match one process command line against the Harness launch patterns.
 * @param command - full command line from /proc, ps, or PowerShell.
 * @returns true when the process is a Harness Host (CLI or desktop).
 */
export function isHarnessCommandLine(command: string): boolean {
  const normalized = command.toLowerCase().replaceAll('\\', '/')
  const isNode = /(?:^|[\/\s"'])(?:node|node\.exe|electron|electron\.exe)(?:\s|$)/u.test(normalized)
  return /(?:^|[\/\s"'])apps\/cli\//u.test(normalized)
    || /(?:^|[\/\s"'])dsh-desktop-host\//u.test(normalized)
    || /(?:^|[\/\s"'])(?:apps\/)?desktop-host\/lib\/(?:index|cli)\.js(?:\s|$)/u.test(normalized)
    || (isNode && /(?:^|[\/\s"'])bin\.js(?:\s|$)/u.test(normalized))
    || /(?:^|\s)--profile\s+web(?:\s|$)/u.test(normalized)
    || /(?:^|[\/\s"'])dsh(?:\.m?js|\.cmd)?(?:\s|$)/u.test(normalized)
}
