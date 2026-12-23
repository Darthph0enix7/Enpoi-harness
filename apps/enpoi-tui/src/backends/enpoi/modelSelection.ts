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
 * Adopt the Host default's group only for a selection whose provider and model
 * are both blank (the group-only shape). A single concrete model is an
 * explicit pick and stays exactly as picked, even when that model is also a
 * member of the default group; a chain is never guessed for a concrete route.
 * @param selection - the selection as stored/projected.
 * @param fallback - the Host default (may carry a chain).
 * @param groups - resolved model groups (unused; retained for call compatibility).
 * @returns the selection, with the default chain only when both halves are blank.
 */
export function withDefaultChain(
  selection: WireModelSelection,
  fallback: WireModelSelection | undefined,
  groups: readonly ModelGroupRow[] = [],
): WireModelSelection {
  void groups
  if (selection.chain !== undefined && selection.chain !== '') return selection
  const chain = fallback?.chain
  if (chain === undefined || chain === '') return selection
  const blank = (value: string | undefined): boolean => value === undefined || value === ''
  if (!blank(selection.provider) || !blank(selection.model)) return selection
  return { ...selection, chain }
}

/**
 * Resolve one picker ModelRef to the wire selection.
 * A synthetic `chain:<id>` provider is the group itself and becomes the
 * group-only shape (`provider: '', model: '', chain: '<id>'`), never a pinned
 * member. A concrete row is an explicit single-model route and saves only that
 * provider/model, with no chain.
 * @param ref - picker reference (`provider` may be `chain:<id>` or omitted).
 * @param current - current selection, used when the ref omits its provider.
 * @param catalogDefault - Host default selection, used as the last fallback.
 * @returns the wire selection, or undefined when the ref names nothing usable.
 */
export function resolveModelRef(
  ref: { readonly provider?: string; readonly model: string },
  current: WireModelSelection | undefined,
  catalogDefault: WireModelSelection | undefined,
): WireModelSelection | undefined {
  const provider = ref.provider ?? current?.provider ?? catalogDefault?.provider
  if (provider !== undefined && provider.startsWith('chain:')) {
    const groupId = provider.slice('chain:'.length)
    return groupId === '' ? undefined : groupSelection(groupId)
  }
  if (provider === undefined || provider === '') {
    // An omitted provider may still ride a current group selection.
    const chain = current?.chain ?? catalogDefault?.chain
    if (chain !== undefined && chain !== '' && (ref.model === undefined || ref.model === '')) return groupSelection(chain)
    return undefined
  }
  const model = ref.model ?? ''
  return model === '' ? { provider, model } : { provider, model }
}

/**
 * Return a copy of a selection with the effort set (or cleared for null /
 * undefined), preserving the selection's own route and chain exactly.
 * @param selection - current selection.
 * @param effort - effort id, or null to clear.
 * @returns the selection carrying the requested effort.
 */
export function withReasoningEffort(selection: WireModelSelection, effort: string | null | undefined): WireModelSelection {
  const { reasoningEffort: _previous, ...rest } = selection
  return effort === undefined || effort === null ? rest : { ...rest, reasoningEffort: effort }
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
