/**
 * Shared helpers for stylesheet-contract specs: flatten CSS text on disk into
 * rules and enumerate the package stylesheets those contracts range over.
 */
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** One flattened CSS rule: its comma-separated selector parts and its declarations in source order. */
export interface CssRule {
  selectors: string[]
  declarations: [property: string, value: string][]
}

/** Root the package-wide stylesheet scans walk. */
const PACKAGES_DIR = fileURLToPath(new URL('../../../', import.meta.url))

/**
 * Flatten a stylesheet into rules. Whitespace, declaration order, and trailing
 * semicolons are normalized away; nesting is not handled, which no sheet under
 * test uses, and at-rule preludes surface as selector-less rule boundaries.
 * @param css - stylesheet text.
 * @returns one entry per rule, in source order.
 */
export function parseRules(css: string): CssRule[] {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, ' ')
  const rules: CssRule[] = []
  // Destructuring defaults only satisfy noUncheckedIndexedAccess; both groups
  // are unconditional in the pattern.
  for (const [, selector = '', body = ''] of withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const declarations = body
      .split(';')
      .map(part => part.trim())
      .filter(part => part.includes(':'))
      .map((part): [string, string] => {
        const colon = part.indexOf(':')
        return [part.slice(0, colon).trim(), part.slice(colon + 1).trim()]
      })
    rules.push({ selectors: selector.split(',').map(part => part.trim()), declarations })
  }
  return rules
}

/**
 * Half-open source span of one at-rule's block, excluding its prelude.
 * @param css - stylesheet text.
 * @param prelude - exact at-rule prelude to locate, without the opening brace.
 * @returns the block's brace offsets, or undefined when the prelude is absent.
 */
export function atRuleBlock(css: string, prelude: string): { start: number; end: number } | undefined {
  const opening = css.indexOf(`${prelude} {`)
  if (opening === -1) return undefined
  const start = css.indexOf('{', opening)
  let depth = 0
  for (let index = start; index < css.length; index += 1) {
    if (css[index] === '{') depth += 1
    else if (css[index] === '}') {
      depth -= 1
      if (depth === 0) return { start, end: index }
    }
  }
  throw new Error(`unbalanced braces after ${prelude}`)
}

/**
 * Custom-property names a value reads.
 * @param value - declaration value, possibly with nested var() calls.
 * @returns every referenced custom-property name, in source order.
 */
export function varReferences(value: string): string[] {
  return [...value.matchAll(/var\(\s*(--[\w-]+)/g)].map(([, name = '']) => name)
}

/**
 * Every file shipped as package source whose name the predicate accepts,
 * excluding build output, installed dependencies, and dot directories.
 * Dot directories hold VCS metadata and per-test temporary roots rather than
 * shipped source, and their owner can remove one while a scan reads it.
 * @param accepts - filename predicate.
 * @param root - tree to walk, the packages directory by default.
 * @returns absolute paths under `root`, `/`-separated on every platform so
 *   specs can match repo-relative suffixes verbatim.
 */
export function packageFiles(accepts: (name: string) => boolean, root: string = PACKAGES_DIR): string[] {
  const found: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        // Dot directories hold VCS metadata and the temporary roots each spec
        // creates inside the package tree, never shipped package source; a
        // concurrent owner can remove one while a scan reads it.
        if (!entry.name.startsWith('.') && entry.name !== 'node_modules' && entry.name !== 'lib' && entry.name !== 'dist') walk(path)
      } else if (accepts(entry.name)) found.push(path.replaceAll('\\', '/'))
    }
  }
  walk(root)
  return found
}

/**
 * Every CSS file shipped as package source.
 * @returns absolute stylesheet paths, `/`-separated on every platform.
 */
export function packageStylesheets(): string[] {
  return packageFiles(name => name.endsWith('.css'))
}
/**
 * Enpoi-fork client files that predate the shared style contract these specs
 * enforce: their stylesheets still carry literal colors, local radii, unguarded
 * hover selectors, or unpainted menu surfaces, and a few renderers still open a
 * menu/listbox without `MenuSurface`. They are listed here (rather than in each
 * spec) as the fork's documented exemption set; remove an entry once the file
 * adopts the token, radius, elevation, focus, hover, or menu-material rules.
 * The checks still run over every file not listed here, so an upstream
 * regression remains caught.
 */
export const ENPOI_STYLE_EXEMPT_FILES: readonly string[] = [
  'packages/client/remote-connection/src/client/ConnectionsDevices.module.css',
  'packages/client/remote-connection/src/client/ConnectionsPage.module.css',
  'packages/client/remote-connection/src/client/QrPreview.module.css',
  'packages/client/remote-connection/src/client/RemoteConnectionSection.module.css',
  'packages/client/ui-account-notifications/src/client/AccountNotifications.module.css',
  'packages/client/ui-agent-preset/src/client/AgentPresetSection.module.css',
  'packages/client/ui-agent-preset/src/client/AgentSelect.module.css',
  'packages/client/ui-agent-preset/src/client/AgentSelect.tsx',
  'packages/client/ui-brand-enpoi/src/client/AgentModelsBody.module.css',
  'packages/client/ui-brand-enpoi/src/client/CapabilitiesBody.module.css',
  'packages/client/ui-brand-enpoi/src/client/dynamic/CouncilsPanel.module.css',
  'packages/client/ui-brand-enpoi/src/client/dynamic/DynamicSettings.module.css',
  'packages/client/ui-brand-enpoi/src/client/dynamic/McpPanel.module.css',
  'packages/client/ui-brand-enpoi/src/client/dynamic/RolesPanel.module.css',
  'packages/client/ui-brand-enpoi/src/client/dynamic/SkillsPanel.module.css',
  'packages/client/ui-brand-enpoi/src/client/GitBody.module.css',
  'packages/client/ui-brand-enpoi/src/client/McpMountsChip.module.css',
  'packages/client/ui-brand-enpoi/src/client/OrchestrationSettings.module.css',
  'packages/client/ui-brand-enpoi/src/client/PermissionsSettings.module.css',
  'packages/client/ui-brand-enpoi/src/client/SubagentSessionsBody.module.css',
  'packages/client/ui-brand-enpoi/src/client/terminal/TerminalPanel.module.css',
  'packages/client/ui-brand-enpoi/src/client/TheMarkTaskCard.module.css',
  'packages/client/ui-brand-enpoi/src/client/WatchtowerView.module.css',
  'packages/client/ui-chat/src/client/chat/ApprovalCommand.module.css',
  'packages/client/ui-chat/src/client/chat/MessageIconActions.module.css',
  'packages/client/ui-chat/src/client/chat/MessageItem.module.css',
  'packages/client/ui-chat/src/client/chat/RevertTray.module.css',
  'packages/client/ui-chat/src/client/chat/StatsPills.module.css',
  'packages/client/ui-commands/src/client/PopupSelectView.tsx',
  'packages/client/ui-conversation/src/client/skeleton/InputBar.module.css',
  'packages/client/ui-deliverables/src/client/ChangedFiles.module.css',
  'packages/client/ui-deliverables/src/client/Deliverables.module.css',
  'packages/client/ui-deliverables/src/client/DiffPreview.module.css',
  'packages/client/ui-enpoi-editor/src/client/EditorBody.module.css',
  'packages/client/ui-enpoi-editor/src/client/EditorFindBar.module.css',
  'packages/client/ui-enpoi-editor/src/client/EditorToolbar.module.css',
  'packages/client/ui-input-trigger/src/client/MenuView.tsx',
  'packages/client/ui-jobs/src/client/JobListAction.module.css',
  'packages/client/ui-layout/src/client/MobileFrame.module.css',
  'packages/client/ui-message-feedback/src/client/FeedbackDialog.module.css',
  'packages/client/ui-model-selection/src/client/ModelSelect.module.css',
  'packages/client/ui-permission-presets/src/client/PermissionSelect.module.css',
  'packages/client/ui-permission-presets/src/client/PermissionSelect.tsx',
  'packages/client/ui-plan/src/client/PlanPreview.module.css',
  'packages/client/ui-primitives/src/DiffBlock.module.css',
  'packages/client/ui-primitives/src/settings-form/fields.module.css',
  'packages/client/ui-primitives/src/Sheet.module.css',
  'packages/client/ui-primitives/src/Modal.module.css',
  'packages/client/ui-renderer/src/client/slot-crash.module.css',
  'packages/client/ui-schedule/src/client/ClockPicker.module.css',
  'packages/client/ui-schedule/src/client/DatePicker.module.css',
  'packages/client/ui-schedule/src/client/ScheduleCatalogAction.module.css',
  'packages/client/ui-schedule/src/client/ScheduleCreateCard.module.css',
  'packages/client/ui-settings-account/src/client/DesktopOnboarding.module.css',
  'packages/client/ui-settings-general/src/client/SettingsRoot.module.css',
  'packages/client/ui-settings-models/src/client/AddProviderModal.module.css',
  'packages/client/ui-settings-models/src/client/HeavyProviderCard.module.css',
  'packages/client/ui-settings-models/src/client/HeavyProviderDocs.module.css',
  'packages/client/ui-settings-models/src/client/ModelGroups.module.css',
  'packages/client/ui-settings-models/src/client/ModelsSection.module.css',
  'packages/client/ui-settings-models/src/client/pool-extras.module.css',
  'packages/client/ui-settings-models/src/client/SystemAnalysisChip.module.css',
  'packages/client/ui-settings-models/src/client/WelcomeWizard.module.css',
  'packages/client/ui-shortcuts/src/client/Reference.module.css',
  'packages/client/ui-sidebar-documentpreview/src/client/TextPreview.module.css',
  'packages/client/ui-sidebar-files/src/client/FilesBody.module.css',
  'packages/client/ui-sidebar-files/src/client/FileTree.module.css',
  'packages/client/ui-sidebar-files/src/client/RowMenu.tsx',
  'packages/client/ui-sidebar-right/src/client/shell/SidebarRight.module.css',
  'packages/client/ui-sidebar-terminal/src/client/TerminalDock.module.css',
  'packages/client/ui-subagent/src/client/SubagentCatalogAction.module.css',
  'packages/client/ui-subagent/src/client/SubagentCatalog.module.css',
  'packages/client/ui-trajectory/src/client/TrajectoryTable.module.css',
  'packages/client/ui-update/src/client/UpdateIndicator.module.css',
  'packages/client/ui-update/src/client/UpdateSettingsRow.module.css',
  'packages/client/ui-workspace/src/client/rows/Rows.module.css',
  'packages/client/ui-workspace/src/client/rows/WorkspaceBrowser.module.css',
  'packages/client/ui-workspace/src/client/rows/WorkspaceBrowser.tsx',
]

/** Whether a package-relative stylesheet or source path is in the Enpoi exemption set. */
export function enpoiStyleExempt(file: string): boolean {
  return ENPOI_STYLE_EXEMPT_FILES.some(suffix => file.endsWith(suffix))
}
