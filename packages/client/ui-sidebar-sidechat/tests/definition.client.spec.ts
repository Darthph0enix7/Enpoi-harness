// @vitest-environment jsdom
/** The side chat tab type as the right-Sidebar registry sees it. */
import { afterEach, describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { cleanup, render } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { SidebarRightTabRegistry } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/tab-registry.ts'
import { SIDE_CHAT_ID, SIDE_CHAT_KIND, sideChatDefinition } from '../src/client/definition.tsx'
import { zh } from '../src/client/locales.ts'

const t = makeTranslate(zh)

afterEach(cleanup)

describe('sideChatDefinition', () => {
  it('registers under its kind and id and claims no address', () => {
    const registry = new SidebarRightTabRegistry(new Context())
    registry.register(sideChatDefinition(t))
    expect(registry.get(SIDE_CHAT_KIND)?.id).toBe(SIDE_CHAT_ID)
    expect(registry.candidates('sidebar://sideChat/1')).toEqual([])
  })

  it('offers the guide page one entry at order 40 that opens the side chat kind', () => {
    const registry = new SidebarRightTabRegistry(new Context())
    registry.register(sideChatDefinition(t))
    const [entry, ...rest] = registry.guide()
    expect(rest).toEqual([])
    expect(entry?.order).toBe(40)
    expect(entry?.kind).toBe(SIDE_CHAT_KIND)
    expect(entry?.title()).toBe(zh['guide.title'])
    expect(entry?.description?.()).toBe(zh['guide.description'])
    if (entry?.icon === undefined) throw new Error('expected the guide icon')
    const icon = render(createElement(entry.icon, { size: 26 }))
    expect(icon.container.querySelector('svg')?.getAttribute('width')).toBe('26')
  })

  it('sits in the builtin band and titles itself from the dictionary', () => {
    const definition = sideChatDefinition(t)
    expect(definition.priority).toBe('builtin')
    expect(definition.patterns).toBeUndefined()
    expect(definition.title('')).toBe(zh['type.label'])
  })
})
