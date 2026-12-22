/**
 * Expected release asset file name for a platform/architecture.
 * Kept in a tiny dependency-free module so portability tests do not load
 * the full update runtime.
 * @param platform - Node.js platform identifier (e.g. `'linux'`, `'win32'`, `'darwin'`).
 * @param arch - Node.js architecture identifier (e.g. `'x64'`, `'arm64'`).
 * @returns The archive file name matching the target platform.
 */
export function getStandaloneAssetName(platform = process.platform, arch = process.arch): string {
  if (platform === 'win32') {
    return arch === 'arm64'
      ? 'dsh-tui-standalone-win-arm64.zip'
      : 'dsh-tui-standalone-win-x64.zip'
  }
  if (platform === 'darwin') {
    return arch === 'arm64'
      ? 'dsh-tui-standalone-darwin-arm64.tar.gz'
      : 'dsh-tui-standalone-darwin-x64.tar.gz'
  }
  return arch === 'arm64'
    ? 'dsh-tui-standalone-linux-arm64.tar.gz'
    : 'dsh-tui-standalone-linux-x64.tar.gz'
}
