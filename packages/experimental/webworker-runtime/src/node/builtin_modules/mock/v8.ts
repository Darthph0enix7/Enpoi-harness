/**
 * `node:v8` stub. The structured-clone byte format has no browser counterpart;
 * app-boot's profile parse cache reports the gap and parses the profile again.
 */
import { notImplementedFail } from '../../notImplementedFail.ts'

const MODULE = 'node:v8'

/** Structured-clone encoding (unavailable). */
export const serialize: typeof import('node:v8').serialize = notImplementedFail(MODULE, 'serialize')

/** Structured-clone decoding (unavailable). */
export const deserialize: typeof import('node:v8').deserialize = notImplementedFail(MODULE, 'deserialize')

/** CommonJS interop marker: the worker loader hands `default` to default imports (see ./builtins.ts). */
export const __esModule = true

/** The `node:v8` declarations this module stands in for. */
type NodeFace = Partial<typeof import('node:v8')>

/** CommonJS default export: the members `require()` hands a caller of this module. */
export default { serialize, deserialize } satisfies NodeFace
