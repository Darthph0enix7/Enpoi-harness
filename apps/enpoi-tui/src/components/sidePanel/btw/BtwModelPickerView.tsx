/** Shared model picker surface for the btw panel and full-screen scene. */
import React from 'react'
import { ModelPicker } from '../../ModelPicker.js'
import type { useBtwModelPicker } from './useBtwThread.js'

export function BtwModelPickerView({
  picker,
  currentModel,
}: {
  readonly picker: ReturnType<typeof useBtwModelPicker>
  readonly currentModel: string
}): React.ReactNode {
  const p = picker.picker
  return (
    <ModelPicker
      groups={p.groups}
      provider={p.provider}
      models={p.models}
      focusIndex={p.index}
      currentModel={currentModel}
      loading={picker.modelsLoading}
      efforts={p.efforts}
      effortId={p.effortId}
      effortsLoading={p.effortsLoading}
      effortError={p.effortError}
      levelsFallback={p.levelsFallback}
      cursorZone={p.cursorZone}
      query={p.query}
      searching={p.searching}
      expandedGroups={p.expandedGroups}
      hiddenVisible={p.showHidden}
      hiddenCount={p.hiddenCount}
      onProvider={p.focusProvider}
      onFocus={p.focusModel}
      onEffort={p.pickEffort}
      onMove={p.moveModel}
      onConfirm={p.confirm}
      onCancel={p.cancel}
    />
  )
}
