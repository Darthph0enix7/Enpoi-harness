/**
 * Output-schema conformance helper for profile tools.
 *
 * The tool runtime validates every successful `execute()` value against the
 * tool's declared `output.schema` (closed schemas with
 * `additionalProperties: false` reject any undeclared result key). Unit tests
 * that only inspect rendered text miss that gate, so a result field added to
 * `execute()` without declaring it in the schema shipped to production and
 * every live call failed with `INVALID_TOOL_OUTPUT`.
 *
 * This helper runs a tool's real `execute()` result through the same shipped
 * validator (`validateJsonSchemaValue`) and exercises its `render`, and can
 * exhaustively check a registered tool set against a sample table so a newly
 * registered tool without a sample fails CI instead of drifting silently.
 */
import {
  assertSupportedJsonSchema,
  validateJsonSchemaValue,
  type JsonSchemaNode,
} from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

/** Structural slice of one registered tool the helper exercises. */
export interface OutputContractTool {
  readonly name: string
  readonly output: {
    readonly schema: JsonSchemaNode
    render(args: unknown, value: JsonValue): unknown
  }
  execute?(args: unknown, exec?: unknown): Promise<unknown>
}

/** One sample invocation for a tool. */
export interface OutputSample {
  readonly args: unknown
  readonly exec?: unknown
  /** Optional label for failure messages. */
  readonly label?: string
}

/**
 * Validate one value against a tool's declared output schema.
 * @param tool - registered tool definition.
 * @param value - the value returned by `execute()`.
 * @returns violation strings in validation order (empty when conforming).
 */
export function outputViolations(tool: Pick<OutputContractTool, 'output'>, value: unknown): string[] {
  assertSupportedJsonSchema(tool.output.schema)
  return validateJsonSchemaValue(tool.output.schema, value)
}

/**
 * Run one real execute() result through the shipped output validator and the
 * tool's renderer, failing loudly with the tool name on drift.
 * @param tool - registered tool definition.
 * @param args - arguments for this call.
 * @param exec - tool execution context (agent/session).
 * @param label - optional case label for failure messages.
 * @returns the validated canonical value.
 */
export async function exerciseToolOutput(
  tool: OutputContractTool,
  args: unknown = {},
  exec?: unknown,
  label?: string,
): Promise<unknown> {
  if (tool.execute === undefined) throw new Error(`tool "${tool.name}" has no execute()`)
  const value = await tool.execute(args, exec)
  const violations = outputViolations(tool, value)
  if (violations.length > 0) {
    const suffix = label === undefined ? '' : ` (${label})`
    throw new Error(`tool "${tool.name}"${suffix} returned invalid output: ${violations.join('; ')}\nvalue=${JSON.stringify(value)}`)
  }
  tool.output.render(args, value as JsonValue)
  return value
}

/**
 * Exhaustively validate a captured tool registration set against a sample
 * table. Every registered tool must have at least one sample (a new tool with
 * no sample fails the test) and every sample's real execute() result must pass
 * the shipped output validator and renderer.
 * @param tools - every tool registered by the plugin under test.
 * @param samples - tool name → at least one invocation.
 */
export async function validateRegisteredToolOutputs(
  tools: readonly OutputContractTool[],
  samples: Readonly<Record<string, readonly OutputSample[]>>,
): Promise<void> {
  if (tools.length === 0) throw new Error('no tools were captured for output-schema validation')
  const seen = new Set<string>()
  for (const tool of tools) {
    const cases = samples[tool.name]
    if (cases === undefined || cases.length === 0) {
      throw new Error(`registered tool "${tool.name}" has no output-schema sample; add one to the sample table`)
    }
    seen.add(tool.name)
    for (const sample of cases) {
      await exerciseToolOutput(tool, sample.args, sample.exec, sample.label)
    }
  }
  const unknown = Object.keys(samples).filter(name => !seen.has(name))
  if (unknown.length > 0) {
    throw new Error(`output-schema samples name unregistered tool(s): ${unknown.join(', ')}`)
  }
}
