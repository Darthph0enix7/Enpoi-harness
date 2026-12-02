/**
 * SidePanelColumn: PanelBar, the active panel surface and a one-row key hint.
 * The hint follows focus, and the rules brighten with the divider as one surface.
 * Tabs follow the enabled registration order and carry each panel's icon and badge.
 */
import React from 'react'
import { Box, Text, useTerminalSize } from '../../ui.js'
import { t } from '../../i18n.js'
import type { ChannelUi } from '../../adapter/channel/ui-policy.js'
import { useSurfaceEdges } from '../SurfaceEdges.js'
import { PanelBar, type PanelBarTab } from './PanelBar.js'
import { PanelHost } from './PanelHost.js'
import { panelStore } from './PanelStore.js'
import { fitKeyHints, KeyHelpOverlay, type KeyHint } from '../keyHints.js'
import { registerBuiltinPanels } from './builtinPanels.js'
import type { SidePanelController } from './useSidePanel.js'

registerBuiltinPanels()

export interface SidePanelColumnProps {
  readonly width: number
  readonly controller: SidePanelController
  readonly channel: ChannelUi
  readonly activity?: import('../../dsh-adapter/activity-store.js').ActivityView
  readonly attention?: { readonly approvals: number; readonly questions: number }
  /** 宿主提供的「全屏」出口（Chat 把活动面板切到整屏形态）。 */
  readonly onExpand?: (panelId: string) => void
  /** Fleet 面板的完整设置出口（Chat 注入）。 */
  readonly onOpenFleet?: () => void
  /** 会话轨迹投影（轨迹 Panel 的数据源）。 */
  readonly trajectory?: import('../../dsh-adapter/trajectory/index.js').TrajBuild
  /** 插件生命周期动作入口（由 Chat 注入）。 */
  readonly managePlugin?: (action: 'enable' | 'disable' | 'remove', bundleName: string) => void
  /** 插件面板 `d` 出口（由 Chat 注入）。 */
  readonly showPluginDiagnostics?: () => void
  /** 插件安装引导入口（由 Chat 注入）。 */
  readonly installPlugin?: () => void
  /** Chat 侧插件写操作结算版本。 */
  readonly pluginWriteRevision?: number
}

function fallbackTitle(id: string): string {
  const bare = id.includes(':') ? id.slice(id.indexOf(':') + 1) : id
  return bare.charAt(0).toUpperCase() + bare.slice(1)
}

function Rule({ focused }: { readonly focused: boolean }): React.ReactNode {
  // Structural chrome bleeds: the rule runs past the content column to the
  // terminal's right edge (the panel surface's SurfaceEdges allow right
  // bleed; zero without a page margin, so this is a no-op there).
  const edges = useSurfaceEdges()
  return (
    <Box
      height={1}
      flexShrink={0}
      marginRight={-edges.right}
      borderStyle="single"
      borderTop
      borderBottom={false}
      borderLeft={false}
      borderRight={false}
      borderColor={focused ? 'accent' : 'inactive'}
    />
  )
}

/** 没有「已启用 ∩ 已注册」面板时的空态。 */
function EmptyNone(): React.ReactNode {
  return (
    <Box flexDirection="column" flexGrow={1} alignItems="center" justifyContent="center" paddingX={1}>
      <Text dimColor wrap="truncate-end">{t('panel-empty-none')}</Text>
    </Box>
  )
}

export function SidePanelColumn({
  width,
  controller,
  channel,
  activity,
  attention,
  onExpand,
  onOpenFleet,
  trajectory,
  managePlugin,
  showPluginDiagnostics,
  installPlugin,
  pluginWriteRevision,
}: SidePanelColumnProps): React.ReactNode {
  const focused = controller.focus === 'panel'
  const { rows } = useTerminalSize()
  const entries = React.useSyncExternalStore(panelStore.subscribe, () => panelStore.list())
  const tabs: PanelBarTab[] = controller.enabledPanelIds.map(id => {
    const entry = entries.find(candidate => candidate.definition.id === id)
    if (entry === undefined) return { id, title: fallbackTitle(id) }
    const def = entry.definition
    return {
      id,
      title: def.titleKey !== undefined ? t(def.titleKey) : def.title ?? fallbackTitle(id),
      icon: def.icon,
      badge: entry.badge,
    }
  })
  const anyRegistered = tabs.length > 0 && entries.length > 0 &&
    controller.enabledPanelIds.some(id => entries.some(entry => entry.definition.id === id))
  // ⤢ 只对「活动面板 + 声明了整屏形态 + 宿主接了出口」出现：能力位是
  // 声明的唯一真源，没有整屏对应物的面板（info/companion）不画。
  const activeEntry = entries.find(entry => entry.definition.id === controller.activePanelId)
  // 没有轨迹来源（unsupported）时收起轨迹的 ⤢：全屏只会放大同一句「不支
  // 持」，面板自己的文案说明了原因。channel 不报告来源（旧夹具/部分
  // channel）时照旧显示。
  // oxlint-disable-next-line typescript/no-unnecessary-condition -- runtime guard: partial fixture channels
  const trajectoryUnsupported = controller.activePanelId === 'trajectory' && channel.trajectorySource?.() === 'unsupported'
  const canExpand = activeEntry?.definition.capabilities?.fullscreen === true && onExpand !== undefined && !trajectoryUnsupported
  // 底栏拼序 = 重要性：导航 → 面板自己绑的键 → 列控制。宿主不点名任何面板：
  // 面板经 panelStore 广告自己此刻的键位（例如 btw 在编辑层只说「↑ 回标题」、
  // 在列表层才说 s/c），没广告过的才退回能力位那一段。窄面板从尾部截断，所以
  // 面板键排在列控制前；未聚焦时面板收不到按键，那一格继续只说怎么把焦点拿过来。
  //
  // Wave 9A: one structured declaration (PanelEntry.hints) feeds the footer,
  // the panel's own help row and the `?` overlay. The footer adds `… ? more`
  // when it had to drop hints instead of silently clipping them.
  const panelTitle = activeEntry === undefined
    ? ''
    : activeEntry.definition.titleKey !== undefined
      ? t(activeEntry.definition.titleKey)
      : activeEntry.definition.title ?? fallbackTitle(activeEntry.definition.id)
  const panelHints: readonly KeyHint[] = activeEntry?.hints ?? (
    activeEntry?.hint !== undefined && activeEntry.hint !== '' ? [{ keys: '', label: activeEntry.hint }] : []
  )
  // Capability fallback only for a panel that declares NO keys at all: a
  // structured declaration (even an empty one) is authoritative, so a panel
  // that says "nothing to advertise right now" does not get an `s` injected,
  // and one that already lists `s` does not get it twice.
  const capabilityHint: readonly KeyHint[] = activeEntry?.hints === undefined
    && activeEntry?.hint === undefined
    && activeEntry?.definition.capabilities?.sendToChat === true
    ? [{ keys: 's', label: t('panel-hint-send-to-chat') }]
    : []
  const hostHints: readonly KeyHint[] = [
    ...(canExpand ? [{ keys: '⤢', label: t('key-hint-full') }] : []),
    { keys: 'z', label: t('key-hint-zoom') },
    { keys: '?', label: t('key-hint-keys') },
    { keys: 'Esc', label: t('key-hint-chat') },
  ]
  const allHints: readonly KeyHint[] = [...panelHints, ...capabilityHint, ...hostHints]
  const focusedHint = fitKeyHints(
    [{ keys: '←/→', label: t('key-hint-panel') }, ...allHints],
    Math.max(1, width - 2),
  )
  const overlayUp = controller.helpOpen && focused && activeEntry !== undefined

  // 标签点击与 ←/→ 宿主键走同一条路（openPanel 会顺带把焦点给右栏）。
  const onSelectPanel = React.useCallback(
    (id: string) => { controller.openPanel(id, { focus: true }) },
    // openPanel 在 useSidePanel 里是空依赖 useCallback（引用稳定）；
    // controller 对象本身每次渲染都是新的，不能进依赖表。
    [controller.openPanel],
  )
  // Host 高度 = 列高 - PanelBar/上规/下规/hint 四行 chrome。
  const hostHeight = Math.max(1, rows - 4)
  return (
    <Box flexDirection="column" width={width} flexGrow={1}>
      <PanelBar
        tabs={tabs}
        activeId={controller.activePanelId}
        width={width - 2}
        focused={focused}
        canExpand={canExpand}
        onExpand={canExpand ? () => onExpand?.(controller.activePanelId ?? '') : undefined}
        onSelect={onSelectPanel}
      />
      <Rule focused={focused} />
      <Box flexDirection="column" flexGrow={1} overflow="hidden">
        {anyRegistered
          ? (
            <PanelHost
              controller={controller}
              channel={channel}
              width={width}
              height={hostHeight}
              activity={activity}
              attention={attention}
              trajectory={trajectory}
              openFullscreen={onExpand}
              openFleet={onOpenFleet}
              managePlugin={managePlugin}
              showPluginDiagnostics={showPluginDiagnostics}
              installPlugin={installPlugin}
              pluginWriteRevision={pluginWriteRevision}
            />
          )
          : <EmptyNone />}
        {/* The `?` legend is an opaque layer OVER the mounted body — the body
            stays mounted (draft, scroll, focus and subscriptions survive), and
            the overlay owns only the cells it paints. Replacing the body here
            reset its state every time the legend opened. */}
        {overlayUp
          ? (
            <Box position="absolute" top={0} left={0} right={0} bottom={0} paddingX={1} opaque backgroundColor="toolCardBackground">
              <KeyHelpOverlay
                title={panelTitle}
                hints={allHints}
                size={{ columns: Math.max(8, width - 2), rows: hostHeight }}
              />
            </Box>
          )
          : null}
      </Box>
      <Rule focused={focused} />
      <Box height={1} flexShrink={0} paddingX={1} overflow="hidden">
        <Text dimColor wrap="truncate-end">
          {focused ? focusedHint : t('panel-hint-unfocused')}
        </Text>
      </Box>
    </Box>
  )
}
