/**
 * Model groups row on the Providers page — the ONLY creation surface for
 * failover groups.
 *
 * Collapsed it is one line (`Model groups · <n>`); expanded it lists the groups
 * the host's resolved projection reports (label, resolved member count, ordered
 * provider preview, selector/dynamic marker, warnings, enable/disable, edit,
 * delete) plus an editor drawer whose link list adds and reorders links through
 * the shared model picker, with `attempts` and `onCut` behind an Advanced
 * disclosure. Every link row keeps that picker mounted over the stored route,
 * so its reasoning-effort pill (same catalog levels and names as a seat row)
 * edits `links[].effort` in place.
 *
 * The row reads the resolved-group artifact, never the raw `chains` map: a
 * selector-only group shows its resolved members, and saving patches ONLY the
 * fields the operator changed, so stored `selectors`/`adopt` survive an edit.
 */
import { useEffect, useRef, useState, useSyncExternalStore, type DragEvent, type ReactNode } from 'react'
import type { SettingsNamespaceView, SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import {
  ModelSelect, getModelGroupsSnapshot, refreshModelGroups, subscribeModelGroups,
  type ModelSelectOverride,
} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import {
  customizeGroupOps, groupEditOps, groupWriteOps, isValidGroupId, linkLabel, linkProviderPreview,
  resetGroupOps, sameModelGroups, writeGroupOps,
  type GroupWriteFailure, type ModelGroup, type ModelGroupLink,
} from './model-groups.ts'
import type { ModelPickerFace } from './picker-face.ts'
import { coolingStatusFor, useRouteHealth } from './route-health.ts'
import type { ModelsWire } from './store.ts'
import type { en } from './locales.ts'
import css from './ModelGroups.module.css'

/** Props of {@link ModelGroupsRow}: mirrored namespace, wire face, and copy seats. */
export interface ModelGroupsRowProps {
  /** The `enpoi-orchestration` namespace view, or undefined before the first load. */
  namespace: SettingsNamespaceView | undefined
  /** Settings Remote face for the fenced writes. */
  api: ModelsWire
  /** Whether the settings document accepts writes. */
  readOnly: boolean
  /** Catalog-backed picker face for the link editor, or null when unavailable. */
  picker: ModelPickerFace | null
  /** Providers-page copy seat. */
  t: (key: keyof typeof en, params?: Record<string, unknown>) => string
  /** Shared picker's own copy seat. */
  modelT: TranslateNS<'model'>
  /** Ask the page to re-read its settings mirror after a committed write. */
  onSaved: () => void
}

/** One editor draft (attempts stays text while the operator types). */
interface GroupDraft {
  id: string
  label: string
  links: ModelGroupLink[]
  attempts: string
  onCut: 'failover' | 'continue'
}

/** One picker submission: the shared picker's own selection type. */
type PickerSelection = Parameters<ModelSelectOverride['select']>[0]

/**
 * Fold one picker submission onto a stored link. The seat rows persist the
 * picker's `reasoningEffort` verbatim; a group link stores the same value as
 * its `effort`, and absence keeps the adapter's own default (inherit).
 * @param selection - the picker's provider/model/effort choice.
 * @returns the link as `chains.<id>.links[]` stores it.
 */
function linkOfSelection(selection: PickerSelection): ModelGroupLink {
  return {
    provider: selection.provider,
    model: selection.model,
    ...selection.reasoningEffort === undefined || selection.reasoningEffort === ''
      ? {}
      : { effort: selection.reasoningEffort },
  }
}

/** Format an epoch cooldown as local HH:MM. */
function clockOf(epochMs: number): string {
  const date = new Date(epochMs)
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return `${hours}:${minutes}`
}

/** Monochrome chain glyph (stroke currentColor, same style as the picker icons). */
function ChainGlyph({ size = 13 }: { size?: number }): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
    </svg>
  )
}

/** Monochrome grip glyph for link reordering. */
function GripGlyph(): ReactNode {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor">
      <circle cx="8" cy="5" r="2.2" />
      <circle cx="16" cy="5" r="2.2" />
      <circle cx="8" cy="12" r="2.2" />
      <circle cx="16" cy="12" r="2.2" />
      <circle cx="8" cy="19" r="2.2" />
      <circle cx="16" cy="19" r="2.2" />
    </svg>
  )
}

/** The Model groups row. */
export function ModelGroupsRow({
  namespace, api, readOnly, picker, t, modelT, onSaved,
}: ModelGroupsRowProps): ReactNode {
  const stored = useSyncExternalStore(subscribeModelGroups, getModelGroupsSnapshot)
  const [expanded, setExpanded] = useState(false)
  const [optimistic, setOptimistic] = useState<readonly ModelGroup[] | null>(null)
  const [editorId, setEditorId] = useState<string | null>(null)
  const [draft, setDraft] = useState<GroupDraft | null>(null)
  const [advanced, setAdvanced] = useState(false)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<string | null>(null)
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null)
  const [dragLink, setDragLink] = useState<number | null>(null)

  const groups = optimistic ?? stored
  const health = useRouteHealth()
  const now = Date.now()

  // The settings mirror is the push signal: the host republished the artifact
  // before forwarding the event, so re-reading here sees the new projection.
  useEffect(() => {
    void refreshModelGroups()
  }, [namespace])

  // The settings echo republishes a fresh namespace object for the same stored
  // registry. The overlay is owned by the governed value moving, not by object
  // identity: an echo carrying the same parsed groups keeps the optimistic
  // value (the provider panel's Fix-44 reconciliation), and only a real group
  // move — our own commit landing, or another client's edit — clears it.
  const lastStored = useRef<readonly ModelGroup[]>(stored)
  useEffect(() => {
    const previous = lastStored.current
    lastStored.current = stored
    if (sameModelGroups(previous, stored)) return
    setOptimistic(null)
  }, [stored])

  // The row is always rendered: it is the ONLY creation surface for groups, so
  // hiding it while the registry is empty would make the first group impossible
  // to create from the UI. With no groups it is a single collapsed line.

  const failureText = (failure: GroupWriteFailure): string => {
    if (failure.message !== undefined) return failure.message
    if (failure.code === 'conflict') return t('groupsWriteConflict')
    if (failure.code === 'timeout') return t('groupsWriteTimeout')
    if (failure.code === 'unavailable') return t('groupsWriteUnavailable')
    return t('groupsWriteRejected')
  }

  const persist = async (ops: SettingsPathOpView[], previous: readonly ModelGroup[]): Promise<boolean> => {
    setBusy(true)
    setStatus(null)
    const failure = await writeGroupOps(api, ops)
    setBusy(false)
    if (failure !== null) {
      setOptimistic(previous)
      setStatus(failureText(failure))
      return false
    }
    // The picker reads the registry through its own cache: wake it up now
    // (ui-model-selection's `dsh:model-groups-changed` event).
    window.dispatchEvent(new CustomEvent('dsh:model-groups-changed'))
    onSaved()
    return true
  }

  const openEditor = (group: ModelGroup | null): void => {
    setStatus(null)
    setAdvanced(false)
    setConfirmRemove(null)
    if (group === null) {
      setEditorId('')
      setDraft({ id: '', label: '', links: [], attempts: '2', onCut: 'failover' })
      return
    }
    setEditorId(group.id)
    setDraft({
      id: group.id,
      label: group.label,
      links: group.links.map(link => ({ ...link })),
      attempts: String(group.attempts),
      onCut: group.onCut,
    })
  }

  const closeEditor = (): void => {
    setEditorId(null)
    setDraft(null)
    setStatus(null)
  }

  const applyGroup = (group: ModelGroup): void => {
    setOptimistic((current) => {
      const list = current ?? stored
      return list.some(item => item.id === group.id)
        ? list.map(item => item.id === group.id ? group : item)
        : [...list, group]
    })
  }

  const toggleEnabled = async (group: ModelGroup): Promise<void> => {
    const next = { ...group, disabled: !group.disabled }
    const previous = groups
    applyGroup(next)
    // A leaf write: enable/disable must never clobber a concurrent link edit.
    await persist([{ op: 'set', path: ['chains', group.id, 'disabled'], value: next.disabled }], previous)
  }

  const removeGroup = async (group: ModelGroup): Promise<void> => {
    setConfirmRemove(null)
    const previous = groups
    setOptimistic(previous.filter(item => item.id !== group.id))
    await persist(resetGroupOps(group.id), previous)
  }

  // A built-in is read-only: "Customize" copies it into settings as one whole
  // spec, after which the row is an ordinary operator-owned group.
  const customizeGroup = async (group: ModelGroup): Promise<void> => {
    const next: ModelGroup = { ...group, source: 'settings', overridesBuiltin: true }
    const previous = groups
    applyGroup(next)
    await persist(customizeGroupOps(next), previous)
  }

  // "Reset to shipped" removes the row that shadows a built-in; the built-in
  // reappears on the next projection, so the optimistic overlay is dropped.
  const resetGroup = async (group: ModelGroup): Promise<void> => {
    setStatus(null)
    const previous = groups
    if (!await persist(resetGroupOps(group.id), previous)) return
    setOptimistic(null)
    await refreshModelGroups()
  }

  const saveDraft = async (): Promise<void> => {
    if (draft === null) return
    setStatus(null)
    const id = draft.id.trim()
    const label = draft.label.trim()
    const creating = editorId === null || editorId === ''
    if (id === '') { setStatus(t('groupsIdRequired')); return }
    if (!isValidGroupId(id)) { setStatus(t('groupsIdInvalid')); return }
    if (creating && groups.some(group => group.id === id)) { setStatus(t('groupsIdTaken')); return }
    if (label === '') { setStatus(t('groupsLabelRequired')); return }
    const original = groups.find(item => item.id === id)
    // A selector-backed group is valid with no explicit link: its members
    // resolve at run time, and the UI has no selector editor to re-add one.
    const hasSelectors = (original?.selectors.length ?? 0) > 0
    if (draft.links.length === 0 && !hasSelectors) { setStatus(t('groupsLinksRequired')); return }
    const attempts = Number(draft.attempts)
    if (!Number.isInteger(attempts) || attempts < 1) { setStatus(t('groupsAttemptsInvalid')); return }
    // The edited group keeps every projection field the draft does not edit
    // (selectors, candidates, warnings, source); only the four editable values
    // move and only those are written, so stored selectors survive an edit.
    const group: ModelGroup = original === undefined
      ? {
        id,
        label,
        links: draft.links,
        selectors: [],
        selectorMatches: [],
        members: draft.links,
        candidates: [],
        warnings: [],
        attempts,
        onCut: draft.onCut,
        disabled: false,
        source: 'settings',
      }
      : { ...original, label, links: draft.links, attempts, onCut: draft.onCut }
    const previous = groups
    applyGroup(group)
    if (creating || original === undefined) {
      if (await persist(groupWriteOps(group), previous)) closeEditor()
      return
    }
    const ops = groupEditOps(group, original)
    // A save that changed nothing needs no write at all.
    if (ops.length === 0) { closeEditor(); return }
    if (await persist(ops, previous)) closeEditor()
  }

  const addLink = (selection: PickerSelection): void => {
    setDraft(current => current === null
      ? current
      : { ...current, links: [...current.links, linkOfSelection(selection)] })
  }

  const replaceLink = (index: number, selection: PickerSelection): void => {
    setDraft(current => current === null
      ? current
      : { ...current, links: current.links.map((link, i) => i === index ? linkOfSelection(selection) : link) })
  }

  const removeLink = (index: number): void => {
    setDraft(current => current === null ? current : { ...current, links: current.links.filter((_, i) => i !== index) })
  }

  const moveLink = (from: number, to: number): void => {
    setDraft((current) => {
      if (current === null || from === to) return current
      const links = [...current.links]
      const moved = links[from]
      if (moved === undefined) return current
      links.splice(from, 1)
      links.splice(to, 0, moved)
      return { ...current, links }
    })
  }

  const handleLinkDrop = (event: DragEvent, targetIndex: number): void => {
    event.preventDefault()
    if (dragLink !== null) moveLink(dragLink, targetIndex)
    setDragLink(null)
  }

  const addLinkOverride: ModelSelectOverride = {
    current: null,
    placeholder: t('groupsAddModel'),
    select: (selection) => {
      addLink(selection)
      return Promise.resolve(true)
    },
  }

  return (
    <section className={css.row}>
      <div className={css.header}>
        <button
          type="button"
          className={css.headerToggle}
          aria-expanded={expanded}
          onClick={() => { setExpanded(!expanded); setStatus(null) }}
        >
          <span className={css.chevron} aria-hidden>{expanded ? '▾' : '▸'}</span>
          <span className={css.headerGlyph} aria-hidden><ChainGlyph /></span>
          <span className={css.headerTitle}>{t('groupsTitle')}</span>
          <span className={css.headerCount}>· {groups.length}</span>
        </button>
        {expanded && !readOnly && (
          <button
            type="button"
            className={css.newBtn}
            onClick={() => { openEditor(null) }}
            disabled={busy}
          >
            {t('groupsNew')}
          </button>
        )}
      </div>

      {expanded && (
        <div className={css.body}>
          {status !== null && <p className={css.status} role="alert">{status}</p>}
          {groups.length === 0 && <div className={css.empty}>{t('groupsEmpty')}</div>}
          {groups.map(group => (
            <div className={css.groupRow} key={group.id}>
              <div className={css.groupInfo}>
                <div className={css.groupNameRow}>
                  <span className={css.groupLabel}>{group.label}</span>
                  <span className={css.groupId}>{group.id}</span>
                </div>
                <div className={css.groupMeta}>
                  <span>
                    {group.members.length === 1
                      ? t('groupsLinkCountOne')
                      : t('groupsLinkCount', { count: group.members.length })}
                  </span>
                  {group.members.length > 0 && (
                    <span className={css.groupPreview} title={group.members.map(linkLabel).join('\n')}>
                      · {linkProviderPreview(group)}
                    </span>
                  )}
                  {group.selectors.length > 0 && (
                    <span
                      className={css.groupDisabled}
                      title={group.selectors
                        .map(selector => selector.label ?? JSON.stringify(selector.when))
                        .join('\n')}
                    >
                      · {t('groupsDynamic')}
                    </span>
                  )}
                  {group.warnings.length > 0 && (
                    <span className={css.groupDisabled} title={group.warnings.join('')}>
                      · {group.warnings.length === 1
                        ? t('groupsWarningOne')
                        : t('groupsWarnings', { count: group.warnings.length })}
                    </span>
                  )}
                  {group.source === 'builtin' && (
                    <span className={css.groupDisabled}>· {t('groupsBuiltin')}</span>
                  )}
                  {group.migratedFrom !== undefined && (
                    <span className={css.groupDisabled} title={t('groupsMigratedHint')}>
                      · {t('groupsMigrated')}
                    </span>
                  )}
                  {group.disabled && <span className={css.groupDisabled}>· {t('groupsDisabled')}</span>}
                </div>
                {group.members.length === 0 && group.selectors.length === 0 && (
                  <div className={css.groupWarning}>{t('groupsDangling')}</div>
                )}
                {group.members.length > 0 && (
                  <div className={css.memberHealth}>
                    {group.members.map((link) => {
                      const cooling = coolingStatusFor(health, link.provider, link.model, now)
                      const reason = cooling?.reason ?? cooling?.class ?? 'cooling'
                      return (
                        <span
                          key={`${link.provider}/${link.model}`}
                          className={cooling === undefined ? css.memberReady : css.memberCooling}
                          data-health={cooling === undefined ? 'ready' : 'cooling'}
                        >
                          {linkLabel(link)}: {cooling === undefined
                            ? t('groupsHealthReady')
                            : t('groupsHealthCooling', { time: clockOf(cooling.coolingUntil), reason })}
                        </span>
                      )
                    })}
                  </div>
                )}
                {(() => {
                  const failing = group.members
                    .map(link => ({ link, status: health.find(entry => entry.provider === link.provider && entry.model === link.model) }))
                    .find(entry => entry.status !== undefined && (entry.status.failures ?? 0) >= 2)
                  if (failing?.status === undefined) return null
                  return (
                    <div className={css.groupWarning} role="status">
                      {t('groupsHealthDiagnostics', {
                        model: linkLabel(failing.link),
                        count: failing.status.failures ?? 0,
                        reason: failing.status.reason ?? failing.status.class ?? 'cooling',
                      })}
                    </div>
                  )
                })()}
              </div>
              <div className={css.groupActions}>
                {group.source === 'builtin' ? (
                  // A built-in has no stored row to edit, disable, or delete:
                  // copying it into settings is the one write it offers.
                  <button
                    type="button"
                    className={css.rowBtn}
                    disabled={busy || readOnly}
                    onClick={() => { void customizeGroup(group) }}
                  >
                    {t('groupsCustomize')}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className={css.rowBtn}
                      disabled={busy || readOnly}
                      onClick={() => { void toggleEnabled(group) }}
                    >
                      {group.disabled ? t('groupsEnable') : t('groupsDisable')}
                    </button>
                    <button
                      type="button"
                      className={css.rowBtn}
                      disabled={busy || readOnly}
                      onClick={() => { openEditor(group) }}
                    >
                      {t('groupsEdit')}
                    </button>
                    {group.overridesBuiltin === true ? (
                      <button
                        type="button"
                        className={css.rowBtn}
                        disabled={busy || readOnly}
                        onClick={() => { void resetGroup(group) }}
                      >
                        {t('groupsReset')}
                      </button>
                    ) : confirmRemove === group.id ? (
                      <>
                        <span className={css.confirmText}>{t('groupsDeleteConfirm')}</span>
                        <button
                          type="button"
                          className={css.confirmBtn}
                          disabled={busy}
                          onClick={() => { void removeGroup(group) }}
                        >
                          {t('groupsDelete')}
                        </button>
                        <button type="button" className={css.rowBtn} onClick={() => { setConfirmRemove(null) }}>
                          {t('groupsCancel')}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className={css.removeBtn}
                        aria-label={`${t('groupsDelete')} ${group.label}`}
                        disabled={busy || readOnly}
                        onClick={() => { setStatus(null); setConfirmRemove(group.id) }}
                      >
                        ×
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
          ))}

          {editorId !== null && draft !== null && (
            <div className={css.editor}>
              <div className={css.editorGrid}>
                <label className={css.field}>
                  <span className={css.fieldLabel}>{t('groupsId')}</span>
                  <input
                    className={css.input}
                    value={draft.id}
                    disabled={editorId !== ''}
                    aria-label={t('groupsId')}
                    placeholder={t('groupsIdPlaceholder')}
                    onChange={(event) => { setDraft({ ...draft, id: event.target.value }) }}
                  />
                </label>
                <label className={css.field}>
                  <span className={css.fieldLabel}>{t('groupsLabel')}</span>
                  <input
                    className={css.input}
                    value={draft.label}
                    aria-label={t('groupsLabel')}
                    placeholder={t('groupsLabelPlaceholder')}
                    onChange={(event) => { setDraft({ ...draft, label: event.target.value }) }}
                  />
                </label>
              </div>

              <div className={css.fieldLabel}>{t('groupsLinks')}</div>
              {draft.links.map((link, index) => (
                <div
                  className={css.linkRow}
                  key={`${link.provider}/${link.model}/${index}`}
                  draggable
                  onDragStart={() => { setDragLink(index) }}
                  onDragOver={(event) => { event.preventDefault() }}
                  onDrop={(event) => { handleLinkDrop(event, index) }}
                >
                  <span className={css.linkDrag} title={t('groupsDragLink')}><GripGlyph /></span>
                  {picker !== null ? (
                    // Each link row mirrors a seat row: the shared picker owns
                    // the route AND its effort pill, so the levels and their
                    // names come from the same catalog metadata the seats use.
                    <div className={css.linkPicker}>
                      <ModelSelect
                        locked={readOnly}
                        available
                        directory={picker.directory}
                        load={picker.load}
                        select={() => Promise.resolve(true)}
                        compact
                        override={{
                          current: {
                            provider: link.provider,
                            model: link.model,
                            ...link.effort === undefined ? {} : { reasoningEffort: link.effort },
                          },
                          select: (selection) => {
                            replaceLink(index, selection)
                            return Promise.resolve(true)
                          },
                        }}
                        t={modelT}
                      />
                    </div>
                  ) : (
                    <span className={css.linkText}>{linkLabel(link)}</span>
                  )}
                  <button
                    type="button"
                    className={css.removeBtn}
                    aria-label={`${t('groupsRemoveLink')} ${linkLabel(link)}`}
                    onClick={() => { removeLink(index) }}
                  >
                    ×
                  </button>
                </div>
              ))}
              {draft.links.length === 0 && (
                <div className={css.editorHint}>
                  {(groups.find(item => item.id === editorId)?.selectors.length ?? 0) > 0
                    ? t('groupsNoExplicitLinks')
                    : t('groupsNoLinks')}
                </div>
              )}

              <div className={css.addLinkRow}>
                {picker !== null ? (
                  <ModelSelect
                    locked={false}
                    available
                    directory={picker.directory}
                    load={picker.load}
                    select={() => Promise.resolve(true)}
                    compact
                    override={addLinkOverride}
                    t={modelT}
                  />
                ) : (
                  <span className={css.editorHint}>{t('groupsPickerUnavailable')}</span>
                )}
              </div>

              <button
                type="button"
                className={css.advancedToggle}
                aria-expanded={advanced}
                onClick={() => { setAdvanced(!advanced) }}
              >
                <span aria-hidden>{advanced ? '▾' : '▸'}</span> {t('groupsAdvanced')}
              </button>
              {advanced && (
                <div className={css.editorGrid}>
                  <label className={css.field}>
                    <span className={css.fieldLabel}>{t('groupsAttempts')}</span>
                    <input
                      className={css.input}
                      inputMode="numeric"
                      value={draft.attempts}
                      aria-label={t('groupsAttempts')}
                      onChange={(event) => { setDraft({ ...draft, attempts: event.target.value }) }}
                    />
                  </label>
                  <label className={css.field}>
                    <span className={css.fieldLabel}>{t('groupsOnCut')}</span>
                    <select
                      className={`${css.input} ${css.selectInput}`}
                      value={draft.onCut}
                      aria-label={t('groupsOnCut')}
                      onChange={(event) => {
                        setDraft({ ...draft, onCut: event.target.value === 'continue' ? 'continue' : 'failover' })
                      }}
                    >
                      <option value="failover">{t('groupsOnCutFailover')}</option>
                      <option value="continue">{t('groupsOnCutContinue')}</option>
                    </select>
                  </label>
                </div>
              )}

              <div className={css.editorActions}>
                <button
                  type="button"
                  className={css.saveBtn}
                  disabled={busy || readOnly}
                  onClick={() => { void saveDraft() }}
                >
                  {busy ? t('groupsSaving') : t('groupsSave')}
                </button>
                <button type="button" className={css.rowBtn} onClick={closeEditor}>
                  {t('groupsCancel')}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
