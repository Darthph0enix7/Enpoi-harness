import { describe, expect, it } from 'vitest'
import { isRetiredModelFailure } from '@deepseek-ai/dsh-llm'
import { classifyPoolFailure } from '../src/pool.ts'
import { classifyPiAiError } from '../src/stream.ts'

/** OpenCode Go's answer for a model it lists but the plan does not serve. */
const NOT_IN_PLAN = '400: {"error":{"type":"server_error","message":"Model space-bunny-free isn\'t included in OpenCode Go. See the models it includes at https://opencode.ai/console/go."}}'

describe('a listed model the plan does not serve', () => {
  it('is a model failure, so a group moves on instead of stopping', () => {
    expect(classifyPiAiError(NOT_IN_PLAN)).toBe('UNKNOWN_MODEL')
    expect(classifyPoolFailure(NOT_IN_PLAN).failureClass).toBe('MODEL_UNAVAILABLE')
    expect(isRetiredModelFailure({ code: 'PROVIDER_MODEL_OUTAGE', message: NOT_IN_PLAN })).toBe(true)
  })

  it('keeps a rejected payload an invalid request', () => {
    expect(classifyPiAiError('400: {"error":{"message":"tools is not included in the request body"}}')).toBe('INVALID_REQUEST')
  })

  it('reads a leading 404 as a model the provider does not serve', () => {
    const gone = '404: {"message":"Provider returned error","code":404,"metadata":{"raw":"Function \'8c55\': Not found for account"}}'
    expect(classifyPiAiError(gone)).toBe('UNKNOWN_MODEL')
    expect(classifyPoolFailure(gone).failureClass).toBe('MODEL_UNAVAILABLE')
    expect(classifyPiAiError('500: upstream answered 404')).toBe('SERVER')
  })
})
