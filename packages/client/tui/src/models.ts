/**
 * Owned view models for the two Host selections the TUI presents: the model
 * catalog (typed Remote value) and the deployment's resolved model groups (an
 * untyped settings artifact validated here once).
 * @module @deepseek-ai/dsh-client-tui/models
 */

import type { ModelCatalog, ModelCatalogModel, ModelReasoningEffort } from '@deepseek-ai/dsh-api-session-controller/types'
import { asArray, asRecord, asString } from './events.ts'

/** One exact route a group or provider row selects. */
export interface ModelLink {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** One resolved Host model group. */
export interface ModelGroupRow {
  readonly id: string
  readonly label: string
  readonly links: readonly ModelLink[]
  readonly members: readonly ModelLink[]
  readonly disabled: boolean
}

/** One row in the model picker. */
export type ModelRow =
  | { readonly kind: 'group'; readonly id: string; readonly label: string; readonly members: readonly ModelLink[]; readonly disabled: boolean }
  | { readonly kind: 'model'; readonly provider: string; readonly model: string; readonly label: string; readonly effort?: string }

/** Exact model selection requested by the picker. */
export interface Selection extends ModelLink {
  readonly chain?: string
}

function parseLink(value: unknown): ModelLink | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  const provider = asString(record.provider)
  const model = asString(record.model)
  if (provider === undefined || model === undefined) return undefined
  const reasoningEffort = asString(record.reasoningEffort)
  return reasoningEffort === undefined ? { provider, model } : { provider, model, reasoningEffort }
}

function parseLinks(value: unknown): ModelLink[] {
  return (asArray(value) ?? []).flatMap((entry) => {
    const link = parseLink(entry)
    return link === undefined ? [] : [link]
  })
}

/**
 * Validate the `modelChains.resolved` artifact. The Host publishes a record
 * keyed by group id; a list is accepted for forward compatibility.
 */
export function parseModelGroups(value: unknown): ModelGroupRow[] {
  const entries: Array<[string, unknown]> = asArray(value) !== undefined
    ? (asArray(value) ?? []).map((group, index) => [asString(asRecord(group)?.id) ?? String(index), group])
    : Object.entries(asRecord(value) ?? {})
  const rows: ModelGroupRow[] = []
  for (const [key, value] of entries) {
    const group = asRecord(value)
    if (group === undefined) continue
    const id = asString(group.id) ?? key
    if (id === '') continue
    rows.push({
      id,
      label: asString(group.label) ?? id,
      links: parseLinks(group.links),
      members: parseLinks(group.members),
      disabled: group.disabled === true,
    })
  }
  return rows
}

/** Build picker rows from the typed catalog plus validated Host groups. */
export function buildModelRows(catalog: ModelCatalog | undefined, groups: readonly ModelGroupRow[]): ModelRow[] {
  const rows: ModelRow[] = []
  for (const group of groups) {
    if (group.disabled && group.members.length === 0) continue
    rows.push({ kind: 'group', id: group.id, label: group.label || group.id, members: group.members, disabled: group.disabled })
  }
  for (const provider of catalog?.groups ?? []) {
    for (const model of provider.models) {
      rows.push({ kind: 'model', provider: provider.id, model: model.id, label: `${provider.name} / ${model.name}` })
    }
  }
  return rows
}

/** Find one catalog model for effort discovery. */
export function findModel(catalog: ModelCatalog | undefined, provider: string, model: string): ModelCatalogModel | undefined {
  return catalog?.groups.find(group => group.id === provider)?.models.find(entry => entry.id === model)
}

/** Human label for the current selection. */
export function labelForSelection(selection: Selection | undefined): string {
  if (selection === undefined) return ''
  const base = `${selection.provider}/${selection.model}`
  if (selection.chain !== undefined) return `${base} · group:${selection.chain}${selection.reasoningEffort === undefined ? '' : ` · ${selection.reasoningEffort}`}`
  return `${base}${selection.reasoningEffort === undefined ? '' : ` · ${selection.reasoningEffort}`}`
}

/** Efforts selectable for one route. */
export function effortsFor(model: ModelCatalogModel | undefined): readonly ModelReasoningEffort[] {
  return model?.reasoning?.efforts ?? []
}
