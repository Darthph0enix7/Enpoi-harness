/** The free-form Markdown board is live operator state, not a static config. */
import { expect, it } from 'vitest'
import { Config } from '../src/index.ts'

it('admits the free-form board as a live settings section', () => {
  const schema = Config as unknown as {
    dict?: Record<string, { meta?: { volatile?: boolean } }>
  }
  // The board tools commit through `settings.mutate`; the settings service
  // refuses any path that is not marked volatile.
  expect(schema.dict?.board?.meta?.volatile).toBe(true)
})
