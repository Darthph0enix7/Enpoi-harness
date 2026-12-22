/**
 * Pure model-selection rules for the Enpoi session backend: the shipped
 * group-only contract, event provider naming, and the display/representative
 * helpers shared by the catalog picker and the footer.
 *
 * A stored/default group selection is `{ provider: '', model: '',
 * chain: '<group-id>' }`: the group owns the live member, so the TUI never
 * pins a member when a group is chosen. The Host may still echo a concrete
 * provider/model for a session; the display helpers keep the group label as
 * the user-facing selection.
 * @module enpoi/modelSelection
 */
import type { ModelGroupRow, WireModelSelection } from './host.js'

/** The wire selection a model group sends: the group decides, no pinned member. */
export function groupSelection(groupId: string): WireModelSelection {
  return { provider: '', model: '', chain: groupId }
}

/** Whether a selection is the group-only shape (blank provider and model, chain set). */
export function isGroupOnly(selection: WireModelSelection): boolean {
  return typeof selection.chain === 'string' && selection.chain !== ''
    && (selection.provider ?? '') === '' && (selection.model ?? '') === ''
}

/** The provider label a model.changed event carries for a selection. */
export function selectionEventProvider(selection: WireModelSelection | undefined, fallback?: string): string | undefined {
  if (selection?.chain !== undefined && selection.chain !== '') return `chain:${selection.chain}`
  if (selection?.provider !== undefined && selection.provider !== '') return selection.provider
  return fallback
}

/** First member/fallback link model id of one resolved group, when known. */
export function groupHeadModel(groupId: string, groups: readonly ModelGroupRow[], fallbackModel = ''): string {
  const group = groups.find(candidate => candidate.id === groupId)
  return group?.members[0]?.model ?? group?.links[0]?.model ?? fallbackModel
}

/** The model id shown/selected for a group-aware selection. */
export function displayModelOf(
  selection: WireModelSelection | undefined,
  groups: readonly ModelGroupRow[],
  fallbackModel = '',
): string {
  if (selection === undefined) return fallbackModel
  if (selection.chain !== undefined && selection.chain !== '') {
    return groupHeadModel(selection.chain, groups, selection.model || fallbackModel)
  }
  return selection.model || fallbackModel
}

/**
 * Resolve a selection to a concrete route used only for metadata lookups
 * (reasoning-effort ladders). A group selection resolves to one member of the
 * group; the stored/sent selection stays group-only.
 */
export function representativeSelection(
  selection: WireModelSelection | undefined,
  groups: readonly ModelGroupRow[],
  fallback?: WireModelSelection,
): WireModelSelection | undefined {
  const base = selection ?? fallback
  if (base === undefined) return undefined
  const chain = base.chain
  if (chain === undefined || chain === '') return base
  const group = groups.find(candidate => candidate.id === chain)
  const member = group?.members.find(candidate =>
    (base.model === '' || candidate.model === base.model)
    && (base.provider === '' || candidate.provider === base.provider))
    ?? group?.members[0] ?? group?.links[0]
  if (member === undefined) return base.model !== '' && base.provider !== '' ? base : undefined
  return { ...base, provider: member.provider, model: member.model }
}

/**
 * Adopt the Host default's group when a selection names the same route (or
 * carries the blank group-only default) without a chain. A resumed session
 * whose projection lagged the catalog keeps its member route but is painted as
 * the group; a concrete route outside the group is never re-bound.
 */
export function withDefaultChain(
  selection: WireModelSelection,
  fallback: WireModelSelection | undefined,
  groups: readonly ModelGroupRow[] = [],
): WireModelSelection {
  if (selection.chain !== undefined && selection.chain !== '') return selection
  const chain = fallback?.chain
  if (chain === undefined || chain === '') return selection
  const blank = (value: string | undefined): boolean => value === undefined || value === ''
  const fallbackBlank = blank(fallback?.provider) || blank(fallback?.model)
  const matches = fallbackBlank
    ? blank(selection.provider) || blank(selection.model)
    : selection.provider === fallback?.provider && selection.model === fallback?.model
  const inGroup = groups.find(candidate => candidate.id === chain)?.members
    .some(member => member.provider === selection.provider && member.model === selection.model) === true
  return matches || inGroup ? { ...selection, chain } : selection
}

/** The current model reference the picker highlights for a group selection. */
export function currentRefOf(
  selection: WireModelSelection | undefined,
  groups: readonly ModelGroupRow[],
): { provider?: string; model: string } {
  if (selection === undefined) return { model: '' }
  if (selection.chain !== undefined && selection.chain !== '') {
    return { provider: `chain:${selection.chain}`, model: groupHeadModel(selection.chain, groups, selection.model) }
  }
  return { provider: selection.provider, model: selection.model }
}

/** Whether two selections name the same route (used to decide state emits). */
export function sameSelection(left: WireModelSelection | undefined, right: WireModelSelection | undefined): boolean {
  if (left === undefined || right === undefined) return left === right
  return (left.provider ?? '') === (right.provider ?? '')
    && (left.model ?? '') === (right.model ?? '')
    && (left.chain ?? '') === (right.chain ?? '')
}
