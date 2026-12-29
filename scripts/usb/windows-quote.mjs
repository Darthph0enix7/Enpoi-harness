/**
 * Quote one argument for a Windows command line (cmd.exe / CreateProcess).
 * A trailing backslash is doubled so a drive root such as `E:\` does not
 * escape the closing quote and swallow the following arguments.
 * @param {string} part - one argument.
 * @returns {string} the quoted argument.
 */
export function windowsQuote(part) {
  return `"${part.replace(/(\\+)$/, '$1$1')}"`
}
