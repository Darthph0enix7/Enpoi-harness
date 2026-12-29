import { describe, expect, it } from 'vitest'
import { runRemoval } from '../src/removal.ts'

describe('removal cleanup', () => {
  it('closes the vault before any cleanup step and isolates failures', () => {
    const order: string[] = []
    runRemoval(
      () => { order.push('vault') },
      [
        () => { order.push('link') },
        () => { order.push('throws'); throw new Error('boom') },
        () => { order.push('processes') },
      ],
    )
    expect(order).toEqual(['vault', 'link', 'throws', 'processes'])
  })

  it('still runs cleanup when closing the vault throws', () => {
    const order: string[] = []
    runRemoval(
      () => { order.push('vault'); throw new Error('already closed') },
      [() => { order.push('processes') }],
    )
    expect(order).toEqual(['vault', 'processes'])
  })
})
