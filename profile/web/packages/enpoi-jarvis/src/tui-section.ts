/**
 * TUI settings section contributed by the Jarvis plugin through the
 * `tuiSettingsSections` seam. It exists only while the plugin is enabled
 * (registration is disposed with the plugin fiber) and exposes every Jarvis
 * setting as an editable field, including the list/record fields as JSON or
 * comma text with parse/format so the generic TUI form can edit them too.
 */
interface LocalizedDescriptions { readonly zh?: string; readonly en?: string }

interface TuiSettingsFieldWriteSet { kind: 'set'; value: unknown }
interface TuiSettingsFieldWriteClear { kind: 'clear' }
type TuiSettingsFieldWrite = TuiSettingsFieldWriteSet | TuiSettingsFieldWriteClear

interface TuiSettingsField {
  path: readonly string[]
  label: string
  descriptions?: LocalizedDescriptions
  hint?: string
  hintDescriptions?: LocalizedDescriptions
  group?: string
  kind: 'text' | 'number' | 'boolean' | 'select'
  format?: (value: unknown) => string
  parse?: (text: string) => TuiSettingsFieldWrite | undefined
}

interface TuiSettingsGroup { id: string; title: string; descriptions?: LocalizedDescriptions }
interface TuiSettingsPage { id: string; title: string; descriptions?: LocalizedDescriptions }
interface TuiSettingsSection {
  ns: string
  title: string
  descriptions?: LocalizedDescriptions
  page?: TuiSettingsPage
  groups?: readonly TuiSettingsGroup[]
  fields: readonly TuiSettingsField[]
}

/** Minimal service shape the registration needs (optional when no TUI runs). */
export interface TuiSettingsSectionsLike {
  register?: (section: TuiSettingsSection) => () => void
}

function loc(zh: string, en: string): LocalizedDescriptions {
  return { zh, en }
}

function jsonField(path: readonly string[], label: string, descriptions: LocalizedDescriptions, hint?: string, hintDescriptions?: LocalizedDescriptions): TuiSettingsField {
  return {
    path: [...path],
    label,
    descriptions,
    ...hint === undefined ? {} : { hint },
    ...hintDescriptions === undefined ? {} : { hintDescriptions },
    kind: 'text',
    format: value => value === undefined ? '' : JSON.stringify(value),
    parse: (text): TuiSettingsFieldWrite | undefined => {
      const trimmed = text.trim()
      if (trimmed === '') return { kind: 'clear' }
      try {
        return { kind: 'set', value: JSON.parse(trimmed) }
      } catch {
        return undefined
      }
    },
  }
}

function listField(path: readonly string[], label: string, descriptions: LocalizedDescriptions, hint?: string, hintDescriptions?: LocalizedDescriptions): TuiSettingsField {
  return {
    path: [...path],
    label,
    descriptions,
    ...hint === undefined ? {} : { hint },
    ...hintDescriptions === undefined ? {} : { hintDescriptions },
    kind: 'text',
    format: value => Array.isArray(value) ? value.map(String).join(', ') : '',
    parse: (text): TuiSettingsFieldWrite | undefined => {
      const trimmed = text.trim()
      if (trimmed === '') return { kind: 'clear' }
      return { kind: 'set', value: trimmed.split(',').map(part => part.trim()).filter(part => part !== '') }
    },
  }
}

/**
 * Build the Jarvis TUI settings section.
 * @param ns - the plugin's settings namespace (profile entry id).
 * @returns the section descriptor.
 */
export function buildJarvisTuiSection(ns: string): TuiSettingsSection {
  return {
    ns,
    title: 'Jarvis',
    descriptions: loc('Jarvis', 'Jarvis'),
    page: { id: 'jarvis', title: 'Jarvis', descriptions: loc('Jarvis', 'Jarvis') },
    groups: [
      { id: 'connection', title: 'Hub & connection', descriptions: loc('Hub 与连接', 'Hub & connection') },
      { id: 'routes', title: 'Routes', descriptions: loc('路由', 'Routes') },
      { id: 'limits', title: 'Limits & asks', descriptions: loc('限制与询问', 'Limits & asks') },
      { id: 'behavior', title: 'Behaviour', descriptions: loc('行为', 'Behaviour') },
      { id: 'memory', title: 'Memory', descriptions: loc('记忆', 'Memory') },
      { id: 'content', title: 'Skills, tools & roles', descriptions: loc('技能、工具与角色', 'Skills, tools & roles') },
      { id: 'prompt', title: 'Prompt', descriptions: loc('提示词', 'Prompt') },
    ],
    fields: [
      { path: ['enabled'], label: 'Enabled', descriptions: loc('启用', 'Enabled'), kind: 'boolean', hint: 'Master switch for the Jarvis plugin.', hintDescriptions: loc('Jarvis 插件总开关。', 'Master switch for the Jarvis plugin.') },
      { path: ['workdir'], label: 'Workspace directory', descriptions: loc('工作目录', 'Workspace directory'), kind: 'text', group: 'connection' },
      { path: ['hub', 'url'], label: 'Hub URL', descriptions: loc('Hub 地址', 'Hub URL'), kind: 'text', group: 'connection' },
      { path: ['hub', 'credential'], label: 'Hub credential reference', descriptions: loc('Hub 凭据引用', 'Hub credential reference'), kind: 'text', group: 'connection', hint: 'Credential reference name, never the token.', hintDescriptions: loc('凭据引用名称，不是令牌本身。', 'Credential reference name, never the token.') },
      { path: ['hub', 'mcpUrl'], label: 'Hub MCP URL', descriptions: loc('Hub MCP 地址', 'Hub MCP URL'), kind: 'text', group: 'connection' },
      { path: ['listen', 'port'], label: 'Protocol port', descriptions: loc('协议端口', 'Protocol port'), kind: 'number', group: 'connection' },
      { path: ['browser', 'url'], label: 'Browser MCP URL', descriptions: loc('浏览器 MCP 地址', 'Browser MCP URL'), kind: 'text', group: 'connection' },
      { path: ['orchestrator', 'route'], label: 'Orchestrator route', descriptions: loc('编排器路由', 'Orchestrator route'), kind: 'text', group: 'routes' },
      { path: ['subagents', 'route'], label: 'Sub-agent route', descriptions: loc('子代理路由', 'Sub-agent route'), kind: 'text', group: 'routes' },
      jsonField(['subagents', 'roles'], 'Per-role routes', loc('按角色的路由', 'Per-role routes'), 'JSON object of role → route.', loc('角色到路由的 JSON 对象。', 'JSON object of role → route.')),
      { path: ['hubRouteOverride'], label: 'Hub route override', descriptions: loc('允许 Hub 覆盖路由', 'Allow hub route override'), kind: 'boolean', group: 'routes' },
      listField(['allowedRoutes'], 'Allowed routes', loc('允许的路由', 'Allowed routes'), 'Comma-separated routes the hub may request.', loc('Hub 可请求的路由，逗号分隔。', 'Comma-separated routes the hub may request.')),
      { path: ['jobs', 'maxConcurrent'], label: 'Max concurrent jobs', descriptions: loc('最大并发任务', 'Max concurrent jobs'), kind: 'number', group: 'limits', hint: 'Each job runs in its own session; extra jobs queue. 1 = one at a time.', hintDescriptions: loc('每个任务独立会话；超出队列等待。1 = 串行。', 'Each job runs in its own session; extra jobs queue. 1 = one at a time.') },
      { path: ['limits', 'defaultTokens'], label: 'Default tokens', descriptions: loc('默认令牌数', 'Default tokens'), kind: 'number', group: 'limits' },
      { path: ['limits', 'defaultWallMs'], label: 'Default wall time (ms)', descriptions: loc('默认墙钟时间 (ms)', 'Default wall time (ms)'), kind: 'number', group: 'limits' },
      { path: ['limits', 'defaultToolCalls'], label: 'Default tool calls', descriptions: loc('默认工具调用数', 'Default tool calls'), kind: 'number', group: 'limits' },
      { path: ['limits', 'maxTokens'], label: 'Max tokens', descriptions: loc('最大令牌数', 'Max tokens'), kind: 'number', group: 'limits' },
      { path: ['limits', 'maxWallMs'], label: 'Max wall time (ms)', descriptions: loc('最大墙钟时间 (ms)', 'Max wall time (ms)'), kind: 'number', group: 'limits' },
      { path: ['limits', 'maxToolCalls'], label: 'Max tool calls', descriptions: loc('最大工具调用数', 'Max tool calls'), kind: 'number', group: 'limits' },
      { path: ['limits', 'goalMaxChars'], label: 'Max goal characters', descriptions: loc('目标最大字符数', 'Max goal characters'), kind: 'number', group: 'limits' },
      { path: ['limits', 'maxConcurrentSubagents'], label: 'Max concurrent sub-agents', descriptions: loc('最大并发的子代理', 'Max concurrent sub-agents'), kind: 'number', group: 'limits' },
      { path: ['asks', 'timeoutMs'], label: 'Ask timeout (ms)', descriptions: loc('询问超时 (ms)', 'Ask timeout (ms)'), kind: 'number', group: 'limits' },
      { path: ['fullAccess'], label: 'Full access', descriptions: loc('完全访问', 'Full access'), kind: 'boolean', group: 'behavior' },
      { path: ['debug'], label: 'Debug activity', descriptions: loc('调试活动', 'Debug activity'), kind: 'boolean', group: 'behavior' },
      { path: ['visibility', 'hideSessions'], label: 'Hide sessions', descriptions: loc('隐藏会话', 'Hide sessions'), kind: 'boolean', group: 'behavior' },
      { path: ['resume', 'afterRestart'], label: 'Resume after restart', descriptions: loc('重启后恢复', 'Resume after restart'), kind: 'boolean', group: 'behavior' },
      { path: ['guard', 'shellTimeoutMs'], label: 'Shell timeout (ms)', descriptions: loc('Shell 超时 (ms)', 'Shell timeout (ms)'), kind: 'number', group: 'behavior' },
      { path: ['guard', 'maxShellCallsPerJob'], label: 'Max shell calls per job', descriptions: loc('每任务最大 Shell 调用', 'Max shell calls per job'), kind: 'number', group: 'behavior' },
      listField(['effects', 'readOnlyTools'], 'Read-only tool patterns', loc('只读工具模式', 'Read-only tool patterns'), 'Comma-separated tool names or * patterns.', loc('只读工具名或 * 模式，逗号分隔。', 'Comma-separated tool names or * patterns.')),
      listField(['effects', 'readOnlyCommands'], 'Read-only shell commands', loc('只读 Shell 命令', 'Read-only shell commands'), 'Comma-separated shell command basenames treated as read-only by the effects parser.', loc('被效果解析器视为只读的 Shell 命令名，逗号分隔。', 'Comma-separated shell command basenames treated as read-only by the effects parser.')),
      { path: ['memory', 'path'], label: 'Memory database path', descriptions: loc('记忆数据库路径', 'Memory database path'), kind: 'text', group: 'memory' },
      { path: ['memory', 'searchOtherStores'], label: 'Search coding store', descriptions: loc('搜索编码记忆库', 'Search coding store'), kind: 'boolean', group: 'memory' },
      { path: ['memory', 'keepOnRemove'], label: 'Keep memory on remove', descriptions: loc('移除时保留记忆', 'Keep memory on remove'), kind: 'boolean', group: 'memory' },
      { path: ['skills', 'dir'], label: 'Skills directory', descriptions: loc('技能目录', 'Skills directory'), kind: 'text', group: 'content' },
      listField(['skills', 'include'], 'Include coding skills', loc('包含编码技能', 'Include coding skills'), 'Comma-separated coding skill names allowed into Jarvis sessions.', loc('允许进入 Jarvis 会话的编码技能名，逗号分隔。', 'Comma-separated coding skill names allowed into Jarvis sessions.')),
      { path: ['tools', 'dir'], label: 'Tools directory', descriptions: loc('工具目录', 'Tools directory'), kind: 'text', group: 'content' },
      jsonField(['mcpServers'], 'MCP servers', loc('MCP 服务器', 'MCP servers'), 'JSON array of server entries (name, url or command+args, headers, enabled).', loc('服务器条目的 JSON 数组（name、url 或 command+args、headers、enabled）。', 'JSON array of server entries (name, url or command+args, headers, enabled).')),
      jsonField(['roles'], 'Owned roles', loc('自有角色', 'Owned roles'), 'JSON array of role entries (id, label, persona, route, tools, mcp, skills, groups, spawnable).', loc('角色条目的 JSON 数组（id、label、persona、route、tools、mcp、skills、groups、spawnable）。', 'JSON array of role entries (id, label, persona, route, tools, mcp, skills, groups, spawnable).')),
      { path: ['prompt'], label: 'Jarvis prompt', descriptions: loc('Jarvis 提示词', 'Jarvis prompt'), kind: 'text', group: 'prompt', hint: 'Clear the field to restore the shipped prompt.', hintDescriptions: loc('清空该项可恢复内置提示词。', 'Clear the field to restore the shipped prompt.') },
    ],
  }
}

/**
 * Register the Jarvis TUI settings section when the TUI seam exists.
 * @param ctx - owning plugin context.
 * @param ns - the plugin's settings namespace.
 * @returns the disposer, or a no-op when no TUI settings service is mounted.
 */
export function registerJarvisTuiSection(ctx: { get?: (name: string) => unknown }, ns: string): () => void {
  const service = ctx.get?.('tuiSettingsSections') as TuiSettingsSectionsLike | undefined
  if (typeof service?.register !== 'function') return () => {}
  try {
    const dispose = service.register(buildJarvisTuiSection(ns))
    return typeof dispose === 'function' ? dispose : () => {}
  } catch {
    return () => {}
  }
}
