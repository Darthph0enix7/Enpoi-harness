/**
 * The tool pipeline refuses a result that is not plain JSON, for example one
 * with an undefined field. Test harnesses call `execute` directly, so they
 * apply the same rule here.
 */
import { isJsonValue } from '../../../../../packages/util/values/src/index.ts'

interface Executable { readonly name: string }

/** Wrap a registered tool so that `execute` fails on a result the pipeline would refuse. */
export function withLosslessOutput<T extends Executable>(definition: T): T {
  const execute = (definition as unknown as { execute: (...args: unknown[]) => unknown }).execute
  return {
    ...definition,
    execute: async (...args: unknown[]) => {
      const value = await execute.apply(definition, args)
      if (!isJsonValue(value)) throw new Error(`tool "${definition.name}" returned invalid output: value is not lossless JSON`)
      return value
    },
  }
}
