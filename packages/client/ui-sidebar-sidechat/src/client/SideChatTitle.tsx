/** The side chat tab chip: the chat glyph before the type's label. */
import type { ReactNode } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { SideChatGlyph } from './definition.tsx'
import css from './SideChatBody.module.css'

/**
 * The title as the chip and a floating panel's header show it.
 * @param props - the tab information hook.
 * @returns the chat glyph followed by the tab's title text.
 */
export function SideChatTitle({ useTabInfo }: PropsRuntime<'sidebar.right.pane.tab.title'>): ReactNode {
  const { tab } = useTabInfo()
  return (
    <>
      <span className={css.titleIcon}><SideChatGlyph size={16} /></span>
      {tab.title}
    </>
  )
}
