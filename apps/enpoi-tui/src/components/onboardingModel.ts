/**
 * Pure derivation for the first-run onboarding wizard, kept free of React and
 * channel state so `scripts/verify-onboarding-wizard.tsx` can drive it
 * headless (the `modelGroups.ts` precedent, for the same reason: the parts
 * worth pinning are the ones with an opinion, not the JSX).
 *
 * @module dsh-tui/components/onboardingModel
 */
import { t } from '../i18n.js'
import type { LlmModelInfo, LlmProviderInfo } from '../adapter/ports/channel-view.js'
import type { BalanceResult } from '../adapter/ports/channel-catalog.js'

/** 引导的五个配置域，按"先解决拦路的事、再解决好不好看、最后解决怎么用"排。 */
export const ONBOARDING_STEPS = ['access', 'look', 'model', 'keys', 'security', 'web', 'intelligence', 'analysis'] as const
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number]

/**
 * 步骤条需要的**最小**尺寸：四步的标题横排（`❯ 账号与模型接入 · ...`）
 * 在 76 列下会被截成残句，在 8 行下会把内容挤没——那时整条不画，进度改由
 * 头部那行"第 N / 4 步"承担（信息不丢，只是换了个地方）。
 */
export const STEP_BAR_MIN_COLUMNS = 76
export const STEP_BAR_MIN_ROWS = 10

/** 第四步（招式卡）里的一张卡。 */
export interface TutorialCard {
  /** 稳定 id（"试过没有"记在它上面）。 */
  readonly id: string
  readonly titleKey: string
  readonly descKey: string
  /**
   * 可试的命令名（不含斜杠）；`undefined` = 只能读的键位卡。
   *
   * 键位卡故意不给"试一下"：`Esc` / `Ctrl+C` 只有在真回合里才有意义，在引导
   * 里按下去要么没反应、要么把引导关掉——那是在骗人。命令卡则真的能开：
   * 交给 Chat 的 `runCommand`，与手敲 `/help` 走同一条路。
   */
  readonly command?: string
  /** 键位卡的按键动作 id（`utils/keymap` 的 `ShortcutActionId`）。 */
  readonly action?: 'cancel'
  // 注意：'cancel' 必须同时出现在 `utils/keymap.ts` 的 `ShortcutActionId`
  // 联合里，否则 `effectiveComboDisplay(card.action)` 通不过编译（Esc/Ctrl+C
  // 是硬绑定，不在可重绑动作表内——所以这里只登记它，不参与重映射）。
  /** 纯字面量的键（`/` / `?` 这类不是可重绑动作的）。 */
  readonly literal?: string
}

/**
 * 招式卡表：四张能**直接试用**的命令卡 + 两张只能读的键位卡。
 * 顺序 = 使用频率，不按重要性；第一张是用户最先会需要的。
 */
export const TUTORIAL_CARDS: readonly TutorialCard[] = [
  { id: 'cmd', titleKey: 'onboarding-card-cmd-title', descKey: 'onboarding-card-cmd-desc', literal: '/' },
  { id: 'help', titleKey: 'onboarding-card-help-title', descKey: 'onboarding-card-help-desc', command: 'help', literal: '?' },
  { id: 'model', titleKey: 'onboarding-card-model-title', descKey: 'onboarding-card-model-desc', command: 'model' },
  { id: 'sessions', titleKey: 'onboarding-card-sessions-title', descKey: 'onboarding-card-sessions-desc', command: 'home' },
  { id: 'rewind', titleKey: 'onboarding-card-rewind-title', descKey: 'onboarding-card-rewind-desc', command: 'rewind' },
  { id: 'interrupt', titleKey: 'onboarding-card-interrupt-title', descKey: 'onboarding-card-interrupt-desc', action: 'cancel' },
]

/**
 * 每一步的标题与说明 key，**写成字面量表而不是拼串**。
 *
 * 拼串（`` `onboarding-step-${step}-title` ``）能跑，但 `verify-i18n` 的死键
 * 检查是**文本**检查：它按引号字面量找引用，拼出来的键在源码里不存在，只能
 * 靠登记 `DYNAMIC_PREFIXES` 放行——那是一张"这里不检查"的白名单，放行一次就
 * 少一处保护。这里总共只有八条，写成表既能被检查器看见，也让"哪一步用哪条
 * 文案"一眼可读。
 */
const STEP_TEXT: Readonly<Record<OnboardingStep, { readonly title: string; readonly desc: string }>> = {
  access: { title: 'onboarding-step-access-title', desc: 'onboarding-step-access-desc' },
  look: { title: 'onboarding-step-look-title', desc: 'onboarding-step-look-desc' },
  model: { title: 'onboarding-step-model-title', desc: 'onboarding-step-model-desc' },
  keys: { title: 'onboarding-step-keys-title', desc: 'onboarding-step-keys-desc' },
  security: { title: 'onboarding-step-security-title', desc: 'onboarding-step-security-desc' },
  web: { title: 'onboarding-step-web-title', desc: 'onboarding-step-web-desc' },
  intelligence: { title: 'onboarding-step-intelligence-title', desc: 'onboarding-step-intelligence-desc' },
  analysis: { title: 'onboarding-step-analysis-title', desc: 'onboarding-step-analysis-desc' },
}

/** Shipped free model group the setup seats and default selections use. */
export const ONBOARDING_FREE_CHAIN = 'free'

/** Background-helper choices the intelligence step writes. */
export interface OnboardingHelperChoice {
  readonly compaction: boolean
  readonly keeper: boolean
  readonly whiteboard: boolean
}

/** One path-addressed settings mutation for the new setup steps. */
export type OnboardingSettingsOp =
  | { readonly op: 'set'; readonly path: readonly (string | number)[]; readonly value: unknown }
  | { readonly op: 'unset'; readonly path: readonly (string | number)[] }

/** Stored helper state read from the `enpoi-orchestration` document. */
export interface StoredHelperState {
  readonly compaction: boolean
  readonly keeper: boolean
  readonly whiteboard: boolean
  readonly compactionSeatPresent: boolean
  readonly keeperSeatPresent: boolean
  /** Effective legacy keeper switch (`capabilities.tools.keeper`, default true). */
  readonly toolsKeeper: boolean
  /** Effective v2 fold-keeper switch (`parameters.context.keeper.enabled`, default true). */
  readonly contextKeeperEnabled: boolean
  /** Effective board group toggle (`toolGroups.groups.board.enabled`, legacy alias read, default true). */
  readonly boardEnabled: boolean
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function hasSeatAssignment(value: unknown): boolean {
  const seat = asRecord(value)
  if (seat === undefined) return false
  const filled = (field: unknown): boolean => typeof field === 'string' && field !== ''
  return (filled(seat['provider']) && filled(seat['model'])) || filled(seat['chain'])
}

function boardGroupEnabled(doc: Record<string, unknown> | undefined): boolean {
  const groups = asRecord(asRecord(doc?.['toolGroups'])?.['groups'])
  const board = asRecord(groups?.['board'])
  const legacy = asRecord(groups?.['whiteboard'])
  if (board !== undefined) {
    if (typeof board['enabled'] === 'boolean') return board['enabled']
    return true
  }
  if (legacy !== undefined && typeof legacy['enabled'] === 'boolean') return legacy['enabled']
  return true
}

/** Stored sandbox preset in one `permission` namespace value, if present. */
export function permissionPresetOf(value: unknown): string | undefined {
  const preset = asRecord(value)?.['defaultPreset']
  return typeof preset === 'string' && preset !== '' ? preset : undefined
}

/** The security step's choice with its loaded control baseline. */
export interface SandboxWriteChoice {
  readonly mode: string
  readonly baseline: string
  readonly storedPresent: boolean
}

/**
 * Plan the security step against the latest `permission` namespace value.
 * Only an explicit change (or filling a truly absent fresh default when none
 * was stored at load) writes; a concurrent pick elsewhere is never replaced
 * by an untouched step, and the write is one leaf `defaultPreset` op.
 * @param freshValue - the fresh `permission` namespace value.
 * @param choice - the user's control value and the loaded baseline.
 * @returns the leaf operations to apply (empty for no change).
 */
export function sandboxWriteOps(freshValue: unknown, choice: SandboxWriteChoice): OnboardingSettingsOp[] {
  const fresh = permissionPresetOf(freshValue)
  const changed = choice.mode !== choice.baseline
  if (!changed) {
    if (choice.storedPresent) return []
    if (fresh !== undefined) return []
  } else if (fresh === choice.mode) {
    return []
  }
  return [{ op: 'set', path: ['defaultPreset'], value: choice.mode }]
}

/**
 * Read the background-helper switches and seat presence from the stored
 * orchestration document. The summarizer switch is `parameters.compaction.mode`
 * (`llm` default / `mechanical` = no summarizer model call); Keeper is shown on
 * when either implementation's switch is on (`capabilities.tools.keeper` for
 * the legacy plugin, `parameters.context.keeper.enabled` for the v2 fold); the
 * board group is on unless disabled. Missing values use the shipped defaults
 * (all on).
 * @param value - the `enpoi-orchestration` settings value, or undefined.
 * @returns effective stored helper state.
 */
export function helperStateFromOrchestration(value: unknown): StoredHelperState {
  const doc = asRecord(value)
  const capabilities = asRecord(doc?.['capabilities'])
  const tools = asRecord(capabilities?.['tools'])
  const compaction = asRecord(asRecord(doc?.['parameters'])?.['compaction'])
  const contextKeeper = asRecord(asRecord(asRecord(doc?.['parameters'])?.['context'])?.['keeper'])
  const personas = asRecord(doc?.['personas'])
  const compactionSeatPresent = hasSeatAssignment(personas?.['compaction'])
  const keeperSeatPresent = hasSeatAssignment(personas?.['keeper'])
  const toolsKeeper = tools?.['keeper'] !== false
  const contextKeeperEnabled = contextKeeper?.['enabled'] !== false
  const boardEnabled = boardGroupEnabled(doc)
  return {
    compaction: compaction?.['mode'] !== 'mechanical',
    keeper: toolsKeeper || contextKeeperEnabled,
    whiteboard: boardEnabled,
    compactionSeatPresent,
    keeperSeatPresent,
    toolsKeeper,
    contextKeeperEnabled,
    boardEnabled,
  }
}

/**
 * The switch positions that show one stored state. Used on load and after a
 * save, so a change made elsewhere is displayed instead of later being
 * mistaken for the user's own choice.
 * @param stored - helper state read from the orchestration document.
 * @returns the matching on-screen choice.
 */
export function helperChoiceOf(stored: StoredHelperState): OnboardingHelperChoice {
  return { compaction: stored.compaction, keeper: stored.keeper, whiteboard: stored.whiteboard }
}

/** Leaf ops that fill the default Free-group Keeper seat, preserving siblings. */
function keeperSeatFillOps(freshValue: unknown): OnboardingSettingsOp[] {
  const seat = asRecord(asRecord(asRecord(freshValue)?.['personas'])?.['keeper'])
  const ops: OnboardingSettingsOp[] = []
  for (const field of ['provider', 'model', 'chain'] as const) {
    const value = field === 'chain' ? ONBOARDING_FREE_CHAIN : ''
    if (seat?.[field] !== value) {
      ops.push({ op: 'set', path: ['personas', 'keeper', field], value })
    }
  }
  return ops
}

/**
 * The `enpoi-orchestration` ops for the background-helper step, writing only
 * what the user changed against the latest document. Unchanged toggles never
 * normalize the owner's other switch. The summarizer writes only
 * `parameters.compaction.mode` (`llm` / `mechanical`) and never touches the
 * owner's `personas.compaction` seat; Keeper off writes each of its switches
 * that differs; whiteboard off writes the canonical board group toggle.
 * @param choice - which helpers stay on.
 * @param stored - stored helper state loaded at step open.
 * @param freshValue - the fresh orchestration document value; when omitted,
 * the stored baseline is treated as fresh.
 * @returns the path operations in application order.
 */
export function intelligenceWriteOps(
  choice: OnboardingHelperChoice,
  stored: StoredHelperState = helperStateFromOrchestration(undefined),
  ...freshArgs: [freshValue?: unknown]
): OnboardingSettingsOp[] {
  const hasFresh = freshArgs.length > 0
  const freshValue = freshArgs[0]
  const fresh = hasFresh ? helperStateFromOrchestration(freshValue) : stored
  const ops: OnboardingSettingsOp[] = []
  if (choice.compaction !== stored.compaction && fresh.compaction !== choice.compaction) {
    ops.push({ op: 'set', path: ['parameters', 'compaction', 'mode'], value: choice.compaction ? 'llm' : 'mechanical' })
  }
  if (choice.keeper !== stored.keeper) {
    if (fresh.toolsKeeper !== choice.keeper) {
      ops.push({ op: 'set', path: ['capabilities', 'tools', 'keeper'], value: choice.keeper })
    }
    if (fresh.contextKeeperEnabled !== choice.keeper) {
      ops.push({ op: 'set', path: ['parameters', 'context', 'keeper', 'enabled'], value: choice.keeper })
    }
    if (choice.keeper && !fresh.keeperSeatPresent) {
      ops.push(...keeperSeatFillOps(hasFresh ? freshValue : undefined))
    }
  }
  if (choice.whiteboard !== stored.whiteboard && fresh.whiteboard !== choice.whiteboard) {
    ops.push({ op: 'set', path: ['toolGroups', 'groups', 'board', 'enabled'], value: choice.whiteboard })
  }
  return ops
}

/**
 * 某一步的标题 key。
 * @param step - 步骤 id。
 * @returns 该步标题的 i18n key。
 */
export function stepTitleKey(step: OnboardingStep): string {
  return STEP_TEXT[step].title
}

/**
 * 某一步的说明 key。
 * @param step - 步骤 id。
 * @returns 该步说明的 i18n key。
 */
export function stepDescKey(step: OnboardingStep): string {
  return STEP_TEXT[step].desc
}

/**
 * One top-level row of the onboarding model step: either a model-chain group
 * (`chain: true`, selecting the group itself) or a provider bucket.
 */
export interface OnboardingModelGroup {
  /** Stable row key. */
  readonly key: string
  /** Provider value handed to `channel.switchModel` (a chain group is `chain:<id>`). */
  readonly provider: string
  /** Catalog model id sent with the group selector (first member). */
  readonly model: string
  /** Display label: the Host's group label for a chain group, the registry name for a provider. */
  readonly label: string
  /** True when Enter selects the whole model group instead of one model. */
  readonly chain: boolean
  /** Models listed when the row is drilled into. */
  readonly models: readonly LlmModelInfo[]
  readonly count: number
}

/**
 * Group the model catalogue for the onboarding model step. A resolved model
 * group (the Host's `chainHead` row plus its grouped members) is one row
 * labelled with the Host's group label — the shipped "Free" group is the
 * preselected default, never shown as a raw `chain:free` id. Plain provider
 * rows follow, labelled from the provider registry (route key fallback).
 * @param models - the flat catalogue from `channel.listModels()`.
 * @param providers - provider registry rows (empty on backends without one).
 * @returns rows in catalogue order.
 */
export function modelGroupsOf(
  models: readonly LlmModelInfo[],
  providers: readonly LlmProviderInfo[],
): readonly OnboardingModelGroup[] {
  const headedGroups = new Set(models.flatMap(model =>
    model.chainHead === true && model.group !== undefined ? [model.group] : []))
  const members = new Map<string, LlmModelInfo[]>()
  for (const model of models) {
    if (model.chainHead === true || model.group === undefined || !headedGroups.has(model.group)) continue
    const list = members.get(model.group)
    if (list === undefined) members.set(model.group, [model])
    else list.push(model)
  }
  const rows: OnboardingModelGroup[] = []
  const emittedGroups = new Set<string>()
  const providerRows = new Map<string, { row: OnboardingModelGroup; models: LlmModelInfo[] }>()
  for (const model of models) {
    if (model.chainHead === true && model.group !== undefined) {
      if (emittedGroups.has(model.group)) continue
      emittedGroups.add(model.group)
      const groupMembers = members.get(model.group) ?? []
      rows.push({
        key: `chain:${model.group}`,
        provider: model.provider.startsWith('chain:') ? model.provider : `chain:${model.group}`,
        model: model.id,
        label: model.groupLabel ?? (model.name !== '' ? model.name : model.group),
        chain: true,
        models: groupMembers,
        count: groupMembers.length,
      })
      continue
    }
    // A grouped member is shown inside its chain row, not as a separate provider.
    if (model.group !== undefined && headedGroups.has(model.group)) continue
    const existing = providerRows.get(model.provider)
    if (existing !== undefined) {
      existing.models.push(model)
      continue
    }
    const list = [model]
    const row: OnboardingModelGroup = {
      key: model.provider,
      provider: model.provider,
      model: model.id,
      label: providers.find(info => info.id === model.provider)?.name ?? model.provider,
      chain: false,
      models: list,
      count: 1,
    }
    providerRows.set(model.provider, { row, models: list })
    rows.push(row)
  }
  return rows.map(row => {
    const entry = providerRows.get(row.provider)
    return entry === undefined ? row : { ...entry.row, models: entry.models, count: entry.models.length }
  })
}

/**
 * The row that should carry the selected state for the current channel route.
 * A chain selection (`channel.provider === 'chain:<id>'`) highlights the group
 * row; a concrete route highlights its provider row or member.
 * @param groups - rows from {@link modelGroupsOf}.
 * @param provider - current channel provider (`chain:<id>` for a group).
 * @param model - current channel model id.
 * @returns the matching row index, or 0 when nothing matches.
 */
export function selectedModelGroupIndex(
  groups: readonly OnboardingModelGroup[],
  provider: string,
  model: string,
): number {
  const chain = provider.startsWith('chain:') ? provider : undefined
  if (chain !== undefined) {
    const index = groups.findIndex(group => group.chain && group.provider === chain)
    if (index >= 0) return index
  }
  const direct = groups.findIndex(group => group.provider === provider && (group.model === model || group.models.some(member => member.id === model && member.provider === provider)))
  if (direct >= 0) return direct
  const member = groups.findIndex(group => group.models.some(entry => entry.provider === provider && entry.id === model))
  return member >= 0 ? member : 0
}

/**
 * 余额显示串：取第一条，币种码直接用接口给的（不猜符号）。
 *
 * @param result - `channel.balanceInfo()` 的返回值。
 * @returns `"CNY 110.00"` 这类串；没有可用条目时 `null`。
 */
export function formatBalance(result: BalanceResult): string | null {
  if (!result.ok) return null
  const first = result.balances[0]
  if (first === undefined) return null
  return `${first.currency} ${first.total.toFixed(2)}`
}

/**
 * 连通性失败分类 → 可执行的下一步。
 *
 * 分类口径与 `BalanceResult.reason` 一一对应，因为"检查网络"这种话对
 * `unauthorized` 的用户毫无用处——五种原因要指向五个不同的动作，这正是
 * `BalanceResult` 分了五类的原因。
 *
 * @param reason - `BalanceResult.reason`。
 * @param status - 非 2xx 时的状态码。
 * @returns 给用户看的排查方向。
 */
export function connFailText(reason: string, status?: number): string {
  switch (reason) {
    case 'no-key': return t('onboarding-conn-fail-no-key')
    case 'network': return t('onboarding-conn-fail-network')
    case 'unauthorized': return t('onboarding-conn-fail-unauthorized')
    case 'http': return t('onboarding-conn-fail-http', { status: status ?? 0 })
    case 'invalid': return t('onboarding-conn-fail-invalid')
    default: return t('onboarding-conn-fail-unknown')
  }
}

/**
 * 凭证来源的显示文案。`CredentialStatus.source` 是 adapter 自己的口径
 * （`'env'` / `'config'` / 其他），这里只做展示映射，认不出的值一律走
 * "未知"而不是把原始串丢到界面上——那个串属于 adapter 内部词汇。
 *
 * @param source - `CredentialStatus.source`。
 * @returns 一句中文/英文来源说明。
 */
export function credentialSourceText(source: string | undefined): string {
  if (source === 'env') return t('onboarding-key-source-env')
  if (source === 'config') return t('onboarding-key-source-config')
  return t('onboarding-key-source-unknown')
}
