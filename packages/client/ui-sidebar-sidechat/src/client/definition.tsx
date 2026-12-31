/** Static Side chat tab type and guide declaration. */
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { IconProps } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SidebarRightTabDefinition } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from './locales.ts'

/** Side chat tab kind. */
export const SIDE_CHAT_KIND = 'sideChat'

/** Side chat implementation identity and keyed Slot dispatch key. */
export const SIDE_CHAT_ID = '@deepseek-ai/dsh-client-ui-sidebar-sidechat'

/** Monochrome chat-bubble glyph shared by the guide entry and the tab chip. */
export function SideChatGlyph({ size = 16, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M2.2 3.4A1.4 1.4 0 0 1 3.6 2h8.8a1.4 1.4 0 0 1 1.4 1.4v6.2a1.4 1.4 0 0 1-1.4 1.4H6.4L3.2 13.6v-2.6h-.0A1.4 1.4 0 0 1 2.2 9.6z" />
      <path d="M5 5.4h6M5 7.8h4" />
    </svg>
  )
}

/**
 * The side chat type's registry definition.
 * @param t - namespace-bound translate, read fresh on every label call.
 * @returns the definition to register.
 */
export function sideChatDefinition(t: TranslateNS<'sidebarChat'>): SidebarRightTabDefinition {
  return {
    id: SIDE_CHAT_ID,
    kind: SIDE_CHAT_KIND,
    priority: 'builtin',
    title: () => t('type.label'),
    guide: [{
      id: 'open',
      commandId: 'sideChat.open' as ShortcutCommandId,
      order: 40,
      title: () => t('guide.title'),
      description: () => t('guide.description'),
      icon: SideChatGlyph,
    }],
  }
}
