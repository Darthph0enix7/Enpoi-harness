import React from 'react'
import { t } from '../i18n.js'
import { Box, Text, useTerminalSize } from '../ui.js'
import type { EffortOption, LlmModelInfo } from '../adapter/ports/channel-view.js'
import type { ModelGroupRow } from '../modelGroups.js'
import { MODEL_GROUPS_LABEL_PLACEHOLDER, MODEL_GROUPS_PROVIDER, RECENTS_GROUP_PROVIDER } from '../modelGroups.js'
import type { ModelCursorZone } from '../screens/chat/useModelPicker.js'
import { useDeclaredCursor, useNativeCursor } from '../ink/hooks/use-declared-cursor.js'
import { stringWidth } from '../ink/stringWidth.js'
import { truncateToWidth } from '../ink/truncateToWidth.js'
import { Pane } from './design-system/Pane.js'
import { ListItem } from './design-system/ListItem.js'
import { HintLine } from './design-system/HintLine.js'
import { listWindow } from './listWindow.js'
import { fitKeyHintList } from './keyHints.js'
import { useOverlayListRows, useOverlayWidth } from './OverlayAbove.js'
import { matchRanges } from '../modelGroups.js'

/**
 * Optional provider tabs, a windowed model list, and the focused model's effort draft.
 *
 * The native caret is parked on the region the user last touched
 * (`cursorZone`): the provider strip, the focused model row, or the effort
 * strip. Terminals with cursor animation or trail effects then glide the
 * caret from one region to the next. Static rendering keeps the painted
 * highlights (inverse tabs, ❯ pointer) as the fallback.
 */
export function ModelPicker({
  groups, provider, models, focusIndex, currentModel, loading,
  efforts, effortId, effortsLoading, effortError, levelsFallback,
  cursorZone = 'model',
  query = '',
  searching = false,
  expandedGroups = new Set(),
  hiddenVisible = false,
  hiddenCount = 0,
  emptyHint,
  catalogueEmpty = false,
  onProvider, onFocus, onEffort, onMove, onConfirm, onCancel,
}: {
  groups: readonly ModelGroupRow[]
  provider: string
  models: readonly LlmModelInfo[]
  focusIndex: number
  currentModel: string
  loading: boolean
  efforts: readonly EffortOption[]
  effortId: string | undefined
  effortsLoading: boolean
  effortError: boolean
  levelsFallback: boolean
  /** Region that owns the native caret; falls back to the model list when absent. */
  cursorZone?: ModelCursorZone
  /** Type-to-filter query (empty = normal provider/group navigation). */
  query?: string
  /** True while the query filters across every provider/group. */
  searching?: boolean
  /** Chain groups the user expanded (collapsed by default). */
  expandedGroups?: ReadonlySet<string>
  /** The Web's hidden-model set is currently revealed (Alt+H). */
  hiddenVisible?: boolean
  /** How many models the stored preference hides (0 = no toggle hint). */
  hiddenCount?: number
  /** One-line prompt when the catalog is empty (e.g. no Host provider yet). */
  emptyHint?: string
  /** The underlying catalogue has no routes (the Add row may still exist). */
  catalogueEmpty?: boolean
  onProvider(provider: string): void
  onFocus(index: number): void
  onEffort(index: number): void
  onMove(delta: 1 | -1): void
  onConfirm(): void
  onCancel(): void
}): React.ReactNode {
  const { columns } = useTerminalSize()
  // A launchpad overlay is only as wide as the input card that anchors it, not
  // the terminal. Budget against the measured overlay width so a hint line is
  // wrapped/dropped instead of being clipped mid-word with `…` by the overlay.
  const overlayWidth = useOverlayWidth()
  const width = Math.max(1, (overlayWidth ?? columns) - 4) // Pane's horizontal padding.
  const availableRows = useOverlayListRows(0)
  const showProviders = groups.length > 0
  const focusedModel = models[focusIndex]
  const groupHint = focusedModel?.chainHead === true
  const shortcuts = [
    ...(showProviders ? [{ text: t('hint-model-provider'), onPick: undefined }] : []),
    { text: t('hint-model-navigation'), onPick: undefined },
    ...(groupHint ? [{ text: t('hint-model-group'), onPick: undefined }] : []),
    { text: t('hint-model-select'), onPick: onConfirm },
    { text: t('hint-model-cancel'), onPick: onCancel },
    ...(hiddenCount > 0 ? [{ text: t(hiddenVisible ? 'hint-model-hide-hidden' : 'hint-model-show-hidden', { n: hiddenCount }), onPick: undefined }] : []),
  ]
  const cellWidthOf = (shortcut: { text: string }): number => stringWidth(shortcut.text.replaceAll('**', ''))
  const shortcutRows: (typeof shortcuts)[] = []
  let usedWidth = 0
  for (const shortcut of shortcuts) {
    const cellWidth = cellWidthOf(shortcut)
    // A single hint wider than the panel can never render whole; dropping it is
    // better than the ellipsis the old clip produced.
    if (cellWidth > width) continue
    if (shortcutRows.length === 0 || usedWidth + 3 + cellWidth > width) {
      shortcutRows.push([shortcut])
      usedWidth = cellWidth
    } else {
      shortcutRows.at(-1)!.push(shortcut)
      usedWidth += 3 + cellWidth
    }
  }
  // Short overlays show one footer row. Reuse the shared key-hint fitter to keep
  // the most useful tail hints (select / cancel / hidden) and drop the rest
  // without ever truncating a label.
  const compactHints = shortcuts.slice(-3).map(shortcut => ({ keys: '', label: shortcut.text.replaceAll('**', '') }))
  const compactShortcuts = fitKeyHintList(compactHints, width).shown
    .map(hint => shortcuts.find(shortcut => shortcut.text.replaceAll('**', '') === hint.label))
    .filter((shortcut): shortcut is (typeof shortcuts)[number] => shortcut !== undefined)
  const frameRows = showProviders ? 7 : 6
  const gaps = showProviders ? 3 : 2
  const compact = availableRows < frameRows + shortcutRows.length + gaps + 3
  const showHeaderHints = availableRows >= frameRows + shortcutRows.length + 2
  const description = efforts.find(effort => effort.id === effortId)?.description
    ?? (levelsFallback ? t('effort-fallback-tier-note') : undefined)
  const showDescription = !compact && description !== undefined
  const showEfforts = availableRows >= 3
  // Pane 2 + title 1 + optional tabs 1 + effort 2 + wrapper margin 1,
  // plus the width-aware header, section gaps and optional description.
  // Short anchors show just the focused name before effort and actions.
  // At two rows, omit effort too; only decorative headers may be clipped.
  const listRows = Math.max(1, availableRows - (showHeaderHints
    ? frameRows + shortcutRows.length + (compact ? 0 : gaps) + (showDescription ? 1 : 0)
    : frameRows - (showEfforts ? 0 : 1)))
  const showModelDescriptions = listRows >= 2
  const modelHeights = models.map(model => showModelDescriptions && model.description ? 2 : 1)
  const { start, end } = listWindow(modelHeights, focusIndex, listRows)
  const providerFocus = groups.findIndex(group => group.provider === provider)
  const effortFocus = efforts.findIndex(effort => effort.id === effortId)
  const showEffortTabs = showEfforts && !effortsLoading && !effortError && efforts.length > 0
  // Without header hints the overlay clips from the top. A mounted provider
  // strip is visible only if the models, effort row and footer leave it space.
  const rowsBelowProviders = Math.max(1, modelHeights.slice(start, end).reduce((sum, rows) => sum + rows, 0))
    + (showEfforts ? 1 : 0) + 1
  const providerVisible = showHeaderHints || availableRows > rowsBelowProviders
  // The caret follows the last-touched region, but only while that region is
  // rendered with a focused cell; otherwise it rests on the model list so it
  // can never be parked nowhere (which reads as a vanished caret).
  const caretZone: ModelCursorZone = cursorZone === 'provider' && showProviders && providerVisible && providerFocus >= 0 ? 'provider'
    : cursorZone === 'effort' && showEffortTabs && effortFocus >= 0 ? 'effort'
      : 'model'
  const shortcutBar = (
    <Box flexDirection="column">
      {(showHeaderHints ? shortcutRows : (compactShortcuts.length === 0 ? [] : [compactShortcuts])).map((row, rowIndex) => (
        <Box key={rowIndex} height={1} flexShrink={0} overflow="hidden" gap={1}>
          {row.map((shortcut, index) => (
            <React.Fragment key={shortcut.text}>
              {index > 0 ? <Text dimColor>·</Text> : null}
              <Box flexShrink={0} maxWidth={width} onClick={shortcut.onPick ? event => {
                event.stopImmediatePropagation()
                shortcut.onPick!()
              } : undefined}>
                <Text dimColor wrap="truncate"><HintLine text={shortcut.text} /></Text>
              </Box>
            </React.Fragment>
          ))}
        </Box>
      ))}
    </Box>
  )
  return (
    /* Summer-liquid-glass: `toolCardBackground` is the same subtle tint the
       composer/tool cards paint over the page background (the terminal cannot
       blur, so a translucent-looking tint is the emulation). A saturated
       `surface` block read as a navy slab against the page. The
       permission-coloured top rule keeps the soft visual border. */
    <Box flexDirection="column" backgroundColor="toolCardBackground">
      <Pane color="permission">
        <Text color="remember" bold wrap="truncate">{t('picker-title-model')}</Text>
        {query !== '' ? <Text dimColor wrap="truncate">{`search: ${query}`}</Text> : null}
        {showHeaderHints ? shortcutBar : null}
        {showProviders ? <Box marginTop={compact ? 0 : 1} marginBottom={compact ? 0 : 1}>
          <PickerTabs
            labels={groups.map(group => group.provider === RECENTS_GROUP_PROVIDER
              ? t('picker-group-recent')
              : group.provider === MODEL_GROUPS_PROVIDER
                ? (group.label === MODEL_GROUPS_LABEL_PLACEHOLDER ? 'Model groups' : group.label)
                : group.label)}
            focusIndex={providerFocus}
            width={width}
            cursor={caretZone === 'provider'}
            onPick={index => onProvider(groups[index]!.provider)}
          />
        </Box> : null}
        <Box flexDirection="column" marginTop={!showProviders && !compact ? 1 : 0} onWheel={event => {
          event.stopImmediatePropagation()
          if (event.deltaY !== 0) onMove(event.deltaY < 0 ? -1 : 1)
        }}>
          {catalogueEmpty && emptyHint !== undefined
            ? <Text dimColor wrap="truncate">{emptyHint}</Text>
            : null}
          {models.length === 0 ? (
            <Text dimColor wrap="truncate">{loading
              ? t('model-loading')
              : emptyHint !== undefined
                ? emptyHint
                : t(provider === RECENTS_GROUP_PROVIDER ? 'picker-recents-empty' : 'picker-models-empty')}</Text>
          ) : models.slice(start, end).map((model, index) => {
            const absoluteIndex = start + index
            const marker = model.chainHead === true
              ? (model.group !== undefined && expandedGroups.has(model.group) ? '▾ ' : '▸ ')
              : ''
            const label = provider === RECENTS_GROUP_PROVIDER || searching
              ? `${model.provider} / ${model.name}`
              : model.name
            return (
              <ListItem
                key={`${model.provider}/${model.id}`}
                isFocused={absoluteIndex === focusIndex}
                isSelected={`${model.provider}/${model.id}` === currentModel}
                description={showModelDescriptions ? model.description : undefined}
                showScrollUp={absoluteIndex === start && start > 0}
                showScrollDown={absoluteIndex === end - 1 && end < models.length}
                declareCursor={caretZone === 'model'}
                nativeCursor
                onClick={event => { event.stopImmediatePropagation(); onFocus(absoluteIndex) }}
              >
                <Highlighted text={`${marker}${label}`} query={query} />
              </ListItem>
            )
          })}
        </Box>
        {showEfforts ? <Box marginTop={compact ? 0 : 1} flexDirection={showHeaderHints ? 'column' : 'row'}>
          <Box height={1} flexShrink={0} overflow="hidden">
            <Text color="remember" bold>{t('picker-title-effort')}{showHeaderHints ? '' : '  '}</Text>
            {showHeaderHints && !effortsLoading && !effortError && efforts.length > 1 ? (
              <Text dimColor>{'  '}<HintLine text={t('hint-model-effort')} /></Text>
            ) : null}
          </Box>
          <Box height={1} flexShrink={0} overflow="hidden">
            {effortsLoading || effortError || efforts.length === 0 ? (
              <Text dimColor wrap="truncate">
                {models.length === 0 ? '—' : t(effortsLoading ? 'picker-effort-loading' : effortError ? 'picker-effort-error' : 'picker-effort-unavailable')}
              </Text>
            ) : (
              <>
                {effortId === undefined ? <Text color="text">{t('picker-effort-default')}{'  '}</Text> : null}
                <PickerTabs
                  labels={efforts.map(effort => effort.name)}
                  focusIndex={effortFocus}
                  width={Math.max(1, width - (showHeaderHints ? 0 : stringWidth(t('picker-title-effort')) + 2)
                    - (effortId === undefined ? stringWidth(t('picker-effort-default')) + 2 : 0))}
                  muted={false}
                  cursor={caretZone === 'effort'}
                  onPick={onEffort}
                  onConfirm={onConfirm}
                />
              </>
            )}
          </Box>
        </Box> : null}
        {showDescription ? <Text dimColor wrap="truncate">{description!.replace(/[\r\n]+/g, ' ')}</Text> : null}
        {!showHeaderHints ? shortcutBar : null}
      </Pane>
    </Box>
  )
}

/**
 * Render a model row with the query's fuzzy hits marked. Matched characters
 * stay in the row's normal colour but are bold + underlined, so the highlight
 * reads in every palette (focused rows already use the accent colour).
 */
function Highlighted({ text, query }: { text: string; query: string }): React.ReactNode {
  const ranges = matchRanges(text, query)
  if (ranges.length === 0) return <>{text}</>
  const parts: React.ReactNode[] = []
  let cursor = 0
  for (const [index, range] of ranges.entries()) {
    if (range.start > cursor) parts.push(<React.Fragment key={`t${index}`}>{text.slice(cursor, range.start)}</React.Fragment>)
    parts.push(<Text key={`m${index}`} bold underline>{text.slice(range.start, range.end)}</Text>)
    cursor = range.end
  }
  if (cursor < text.length) parts.push(<React.Fragment key="tail">{text.slice(cursor)}</React.Fragment>)
  return <>{parts}</>
}

/** Keep the active cell visible when a provider or effort strip exceeds its width. */
function PickerTabs({ labels, focusIndex, width, muted = true, cursor = false, onPick, onConfirm }: {
  labels: readonly string[]
  focusIndex: number
  width: number
  muted?: boolean
  /** This strip owns the native caret — its region was the last one used. */
  cursor?: boolean
  onPick(index: number): void
  /** Confirm a clicked label; overflow arrows only navigate. */
  onConfirm?(): void
}): React.ReactNode {
  const singleLines = labels.map(label => label.replace(/[\r\n]+/g, ' '))
  const allFit = singleLines.reduce((sum, label) => sum + stringWidth(label) + 2, 0)
    + Math.max(0, labels.length - 1) <= width
  const cells = allFit ? singleLines : singleLines.map(singleLine => {
    const limit = Math.max(1, width - 6)
    return stringWidth(singleLine) > limit ? `${truncateToWidth(singleLine, limit - 1)}…` : singleLine
  })
  const { start, end } = allFit ? { start: 0, end: cells.length }
    : listWindow(cells.map(label => stringWidth(label) + 2), Math.max(0, focusIndex), Math.max(1, width - 4), 1)
  return (
    <Box height={1} flexShrink={0} overflow="hidden" gap={1}>
      {start > 0 ? <Box onClick={event => { event.stopImmediatePropagation(); onPick(start - 1) }}><Text dimColor>‹</Text></Box> : null}
      {cells.slice(start, end).map((label, index) => (
        <PickerTab
          key={start + index}
          label={label}
          isFocused={start + index === focusIndex}
          muted={muted}
          cursor={cursor}
          onPick={() => {
            onPick(start + index)
            onConfirm?.()
          }}
        />
      ))}
      {end < cells.length ? <Box onClick={event => { event.stopImmediatePropagation(); onPick(end) }}><Text dimColor>›</Text></Box> : null}
    </Box>
  )
}

/**
 * One tab cell. The focused tab declares the native caret when its strip owns
 * it (terminals animate the caret between providers/levels); a strip is
 * structural focus, so its native caret hides after 500 ms at rest. The
 * inverse block stays painted either way so static rendering keeps a focus
 * mark.
 */
function PickerTab({ label, isFocused, muted, cursor, onPick }: {
  label: string
  isFocused: boolean
  muted: boolean
  cursor: boolean
  onPick(): void
}): React.ReactNode {
  const nativeCursor = useNativeCursor()
  const cursorRef = useDeclaredCursor({
    line: 0,
    column: 0,
    active: isFocused && cursor,
    visible: nativeCursor,
    hideOnIdle: true,
  })
  return (
    <Box ref={cursorRef} flexShrink={0} onClick={event => { event.stopImmediatePropagation(); onPick() }}>
      <Text color={isFocused ? 'remember' : muted ? undefined : 'text'} inverse={isFocused} bold={isFocused} dimColor={muted && !isFocused}>
        {` ${label} `}
      </Text>
    </Box>
  )
}
