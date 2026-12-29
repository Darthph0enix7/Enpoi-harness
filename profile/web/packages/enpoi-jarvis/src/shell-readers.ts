/**
 * Readers for the arguments and small programs of shell commands, used by the
 * effects classifier. Each one answers a single question: can this be proven
 * to only read? Text a reader does not fully understand is a problem, never a
 * guess, so an unknown spelling counts as a write.
 */

/** How one long option takes a value: never, always, or only attached with `=`. */
type LongOptionKind = 'flag' | 'value' | 'optional'

/** The options one command accepts. Anything outside the spec is refused. */
export interface OptionSpec {
  /** Short options without a value. */
  readonly flags: string
  /** Short options whose value is attached or the next argument. */
  readonly values?: string
  /** Short options whose value can only be attached. */
  readonly optional?: string
  readonly long: Readonly<Record<string, LongOptionKind>>
  /** Options end at the first operand (awk, xargs) instead of being permuted. */
  readonly stopAtOperand?: boolean
}

/** One option as the command's own parser would see it. */
export interface ReadOption {
  /** Short letter or full long name. */
  readonly name: string
  readonly value?: string
}

/** The parsed arguments, or why they could not be parsed. */
export type ReadOptions =
  | { readonly problem: string }
  | { readonly problem?: undefined; readonly options: readonly ReadOption[]; readonly operands: readonly string[] }

/** Build the long-option table of an {@link OptionSpec}. */
export function longOptions(flags: string, values = '', optional = ''): Readonly<Record<string, LongOptionKind>> {
  const table: Record<string, LongOptionKind> = { help: 'flag', version: 'flag' }
  for (const [names, kind] of [[flags, 'flag'], [values, 'value'], [optional, 'optional']] as const) {
    for (const name of names.split(' ')) if (name !== '') table[name] = kind
  }
  return table
}

/**
 * Read arguments the way getopt does: grouped short options, attached values,
 * shortened long options and `--`.
 * @param args - arguments after the command name.
 * @param spec - every option the command accepts.
 * @returns options and operands, or the first argument the spec does not cover.
 */
export function readOptions(args: readonly string[], spec: OptionSpec): ReadOptions {
  const options: ReadOption[] = []
  const operands: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ''
    if (arg === '--') { operands.push(...args.slice(index + 1)); break }
    if (arg === '-' || !arg.startsWith('-')) {
      if (spec.stopAtOperand === true) { operands.push(...args.slice(index)); break }
      operands.push(arg)
      continue
    }
    if (arg.startsWith('--')) {
      const equals = arg.indexOf('=')
      const written = arg.slice(2, equals < 0 ? undefined : equals)
      const matches = Object.hasOwn(spec.long, written)
        ? [written]
        : Object.keys(spec.long).filter(name => name.startsWith(written))
      const name = matches[0]
      if (matches.length !== 1 || name === undefined) return { problem: `option ${arg}` }
      if (equals >= 0) options.push({ name, value: arg.slice(equals + 1) })
      else if (spec.long[name] === 'value') {
        index += 1
        const value = args[index]
        if (value === undefined) return { problem: `option ${arg} without a value` }
        options.push({ name, value })
      } else options.push({ name })
      continue
    }
    for (let cursor = 1; cursor < arg.length; cursor += 1) {
      const name = arg[cursor] ?? ''
      if (spec.flags.includes(name)) { options.push({ name }); continue }
      const attached = arg.slice(cursor + 1)
      if (spec.optional?.includes(name) === true) {
        options.push(attached === '' ? { name } : { name, value: attached })
        break
      }
      if (spec.values?.includes(name) !== true) return { problem: `option -${name}` }
      if (attached !== '') options.push({ name, value: attached })
      else {
        index += 1
        const value = args[index]
        if (value === undefined) return { problem: `option -${name} without a value` }
        options.push({ name, value })
      }
      break
    }
  }
  return { options, operands }
}

const SED_UNCLEAR = 'sed script is not understood'

/**
 * Whether a sed script can write a file or run a command.
 * @param script - script text; several `-e` parts are joined with newlines.
 * @returns the problem, or undefined for a script that only reads.
 */
export function sedScriptProblem(script: string): string | undefined {
  let index = 0
  const skip = (pattern: RegExp): void => {
    while (index < script.length && pattern.test(script[index] ?? '')) index += 1
  }
  /** Skip text up to an unescaped delimiter; false when it does not end on this line. */
  const delimited = (delimiter: string): boolean => {
    while (index < script.length) {
      const char = script[index]
      if (char === '\\') { index += 2; continue }
      index += 1
      if (char === delimiter) return true
      if (char === '\n') return false
    }
    return false
  }
  /** Skip one address; undefined when it is malformed. */
  const address = (): boolean | undefined => {
    const char = script[index] ?? ''
    if (/[0-9]/u.test(char)) { skip(/[0-9~]/u); return true }
    if (char === '$') { index += 1; return true }
    if (char !== '/' && char !== '\\') return false
    index += char === '/' ? 1 : 2
    const delimiter = script[index - 1]
    if (delimiter === undefined || delimiter === '\n' || delimiter === '\\' || !delimited(delimiter)) return undefined
    skip(/[IM]/u)
    return true
  }
  for (;;) {
    skip(/[\s;]/u)
    if (index >= script.length) return undefined
    const first = address()
    if (first === undefined) return SED_UNCLEAR
    if (first) {
      skip(/[ \t]/u)
      if (script[index] === ',') {
        index += 1
        skip(/[ \t]/u)
        if (/[+~]/u.test(script[index] ?? '')) { index += 1; skip(/[0-9]/u) }
        else if (address() !== true) return SED_UNCLEAR
      }
    }
    skip(/[ \t!]/u)
    const command = script[index] ?? ''
    index += 1
    if (command === '{') continue
    if (command === '#' || command === 'r' || command === 'R') { skip(/[^\n]/u); continue }
    if (command === 'a' || command === 'i' || command === 'c') {
      // Text runs to the end of the line; a backslash continues it.
      while (index < script.length && script[index] !== '\n') index += script[index] === '\\' ? 2 : 1
      continue
    }
    if (command === 'w' || command === 'W') return 'sed script writes a file'
    if (command === 'e') return 'sed script runs a command'
    if (command === 's' || command === 'y') {
      const delimiter = script[index]
      index += 1
      if (delimiter === undefined || delimiter === '\n' || delimiter === '\\') return SED_UNCLEAR
      if (!delimited(delimiter) || !delimited(delimiter)) return SED_UNCLEAR
      if (command === 's') {
        skip(/[gpiImM0-9]/u)
        if (script[index] === 'w') return 'sed script writes a file'
        if (script[index] === 'e') return 'sed script runs a command'
      }
    } else if (command === ':' || command === 'b' || command === 't' || command === 'T' || command === 'v') {
      skip(/[ \t]/u)
      skip(/[^\s;}]/u)
    } else if (command === 'l' || command === 'L' || command === 'q' || command === 'Q') {
      skip(/[ \t0-9]/u)
    } else if (command === '' || !'=dDgGhHnNpPxzF}'.includes(command)) return SED_UNCLEAR
    skip(/[ \t\r]/u)
    if (index < script.length && !/[\n;}#]/u.test(script[index] ?? '')) return SED_UNCLEAR
  }
}

const AWK_UNCLEAR = 'awk program is not understood'
/** Words after which a slash starts a regular expression, not a division. */
const AWK_KEYWORDS: ReadonlySet<string> = new Set([
  'print', 'printf', 'return', 'in', 'else', 'do', 'case', 'if', 'while', 'for', 'switch', 'exit', 'delete',
])

/**
 * Whether an awk program can write a file or run a command.
 * @param program - program text.
 * @returns the problem, or undefined for a program that only reads.
 */
export function awkProgramProblem(program: string): string | undefined {
  /** Open brackets; true for the condition of `if`, `while`, `for` and `switch`. */
  const open: boolean[] = []
  let printDepth: number | undefined
  /** Whether the previous token ends a value, so that a slash divides. */
  let value = false
  let word = ''
  let index = 0
  while (index < program.length) {
    const char = program[index] ?? ''
    const next = program[index + 1]
    const before = word
    if (char === ' ' || char === '\t' || char === '\r') { index += 1; continue }
    word = ''
    if (char === '\\') {
      if (next !== '\n') return AWK_UNCLEAR
      index += 2
      word = before
    } else if (char === '#') {
      while (index < program.length && program[index] !== '\n') index += 1
    } else if (char === '"' || (char === '/' && !value)) {
      // `getline /x/` and `getline / x` cannot be told apart here.
      if (char === '/' && before === 'getline') return AWK_UNCLEAR
      let bracket = false
      for (index += 1; program[index] !== char; index += 1) {
        const inner = program[index]
        if (inner === undefined || inner === '\n') return AWK_UNCLEAR
        if (inner === '\\') index += 1
        else if (inner === '[') bracket = true
        else if (inner === ']') bracket = false
      }
      // awk versions disagree whether a slash in brackets ends the expression.
      if (char === '/' && bracket) return AWK_UNCLEAR
      index += 1
      value = true
    } else if (/[A-Za-z_]/u.test(char)) {
      const start = index
      while (/[A-Za-z0-9_]/u.test(program[index] ?? '')) index += 1
      word = program.slice(start, index)
      if (word === 'system') return 'awk system() runs a command'
      if (word === 'print' || word === 'printf') printDepth = open.length
      value = !AWK_KEYWORDS.has(word) && word !== 'getline'
    } else if (/[0-9.]/u.test(char)) {
      while (/[A-Za-z0-9_.]/u.test(program[index] ?? '')) index += 1
      value = true
    } else if (char === '(' || char === '[') {
      open.push(char === '(' && ['if', 'while', 'for', 'switch'].includes(before))
      index += 1
      value = false
    } else if (char === ')' || char === ']') {
      value = open.pop() !== true
      index += 1
    } else if ((char === '+' || char === '-') && next === char) {
      index += 2
    } else {
      if (char === '@' || char === "'" || char === '`') return AWK_UNCLEAR
      if (char === '|' && next !== '|') return 'awk pipe runs a command'
      // Outside brackets a `>` after print redirects; a newline does not end that reading, which only errs towards writing.
      if (char === '>' && printDepth !== undefined && open.length <= printDepth) return 'awk redirect writes a file'
      if (char === ';' || char === '{' || char === '}') printDepth = undefined
      index += char === '|' ? 2 : 1
      value = false
    }
  }
  return undefined
}
