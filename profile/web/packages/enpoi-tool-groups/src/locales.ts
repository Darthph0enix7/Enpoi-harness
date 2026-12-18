/**
 * Host-locale dictionaries for the tool-group catalog labels.
 *
 * The catalog is host data, but its labels and purposes render in the browser
 * menu and in the `tool_groups` meta-tool output, so they are product copy.
 * zh is the key-set source of truth; en is checked complete against it. The
 * locale resolves from the durable `locale.preference` setting the client
 * writes, with the launch environment as the fallback before any preference
 * exists.
 *
 * @module dsh-enpoi-tool-groups/locales
 */

/** Locale ids this surface ships dictionaries for. */
export type HostLocale = 'en' | 'zh'

/**
 * The host locale from the launch environment: an explicit `DSH_LOCALE` wins
 * over the POSIX tags. Anything but a `zh` tag resolves to `en`.
 * @param env - environment to read; defaults to the process environment.
 * @returns the resolved host locale.
 */
export function hostLocale(env: NodeJS.ProcessEnv = process.env): HostLocale {
  const tag = env.DSH_LOCALE ?? env.LC_ALL ?? env.LC_MESSAGES ?? env.LANG ?? ''
  return /^zh\b/i.test(tag.replaceAll('_', '-')) ? 'zh' : 'en'
}

/**
 * Normalize one durable `locale.preference` value.
 * @param preference - the stored preference, if any.
 * @param env - environment used when no preference is stored.
 * @returns the resolved host locale.
 */
export function localeFromPreference(preference: unknown, env: NodeJS.ProcessEnv = process.env): HostLocale {
  if (typeof preference !== 'string' || preference === '') return hostLocale(env)
  return /^zh\b/i.test(preference.replaceAll('_', '-')) ? 'zh' : 'en'
}

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'group.core.label': '核心',
  'group.core.purpose': '日常实现所需的工具面',
  'group.goals.label': '目标',
  'group.goals.purpose': '创建、读取并更新会话目标',
  'group.plan.label': '计划模式',
  'group.plan.purpose': '提交实现计划以供审批',
  'group.councils.label': '委员会',
  'group.councils.purpose': 'oracle 评审、圆桌辩论与 chorus 头脑风暴',
  'group.jobs.label': '后台任务',
  'group.jobs.purpose': '列出、读取并停止后台 shell 任务',
  'group.ralph.label': 'Ralph',
  'group.ralph.purpose': '运行确定性的 ralph 循环',
  'group.reporting.label': '报告',
  'group.reporting.purpose': '快速的结构化进度报告',
  'group.whiteboard.label': '看板（项目简报）',
  'group.whiteboard.purpose': '读取并编辑与每个子代理共享的项目简报',
  'group.memory.label': '记忆',
  'group.memory.purpose': '保存、搜索、确认并撤回持久项目事实',
  'group.context.label': '上下文',
  'group.context.purpose': '对决策、变更、分段与早期消息进行时间感知检索',
  'group.recall.label': '回溯',
  'group.recall.purpose': '搜索并读取本会话及其他会话的早期消息',
  'group.peer.label': '对等互联',
  'group.peer.purpose': '跨设备对等会话、派发与原生执行：状态、发现、提问、文件、命令',
  'group.debug.label': '调试与可观测性',
  'group.debug.purpose': '会话日志、事件轨迹与诊断检查',
  'group.creator.label': '创建者（harness 编写）',
  'group.creator.purpose': '检查并管理 harness 插件组合与实时设置',
  'group.connections.label': '连接与同步',
  'group.connections.purpose': '配对设备、查看连接并驱动选择性同步',
  'group.automation.label': '自动化任务',
  'group.automation.purpose': '创建、列出、查看并编辑宿主机定时任务',
  'group.mcp.label': 'MCP 服务器',
  'group.mcp.purpose': '已挂载 MCP 服务器（hub、浏览器与 Jarvis 自有服务器）提供的工具',
  'group.jarvis.label': 'Jarvis 工具',
  'group.jarvis.purpose': 'Jarvis 技能编写与助手自建工具',
  'group.jarvis-admin.label': 'Jarvis 管理',
  'group.jarvis-admin.purpose': '管理 Jarvis 自有设置、角色、技能、工具、MCP 服务器与席位工具组',
  'group.compressor.label': '压缩器',
  'group.compressor.purpose': '通过压缩器定位符还原被压缩的工具输出',
} satisfies Record<string, string>

/** The tool-group text key union. */
export type ToolGroupTextKey = keyof typeof zh

/** English dictionary, checked complete against the zh key set. */
export const en = {
  'group.core.label': 'Core',
  'group.core.purpose': 'the everyday implementation surface',
  'group.goals.label': 'Goals',
  'group.goals.purpose': 'create, read, and update the session goal',
  'group.plan.label': 'Plan mode',
  'group.plan.purpose': 'submit an implementation plan for approval',
  'group.councils.label': 'Councils',
  'group.councils.purpose': 'oracle review, roundtable debate, and chorus brainstorming',
  'group.jobs.label': 'Jobs',
  'group.jobs.purpose': 'list, read, and stop background shell jobs',
  'group.ralph.label': 'Ralph',
  'group.ralph.purpose': 'run deterministic ralph loops',
  'group.reporting.label': 'Reporting',
  'group.reporting.purpose': 'fast structured progress reports',
  'group.whiteboard.label': 'Board (project briefing)',
  'group.whiteboard.purpose': 'read and edit the project briefing shared with every subagent',
  'group.memory.label': 'Memory',
  'group.memory.purpose': 'save, search, confirm, and rescind durable project facts',
  'group.context.label': 'Context',
  'group.context.purpose': 'time-aware recall of decisions, changes, compartments and earlier messages',
  'group.recall.label': 'Recall',
  'group.recall.purpose': 'search and read earlier messages of this and other sessions',
  'group.peer.label': 'Peer interconnect',
  'group.peer.purpose': 'cross-device peer sessions, dispatch, and native execution: status, discovery, asks, files, commands',
  'group.debug.label': 'Debug & observability',
  'group.debug.purpose': 'session log, event trace, and diagnostics inspection',
  'group.creator.label': 'Creator (harness authoring)',
  'group.creator.purpose': 'inspect and manage the harness plugin composition and live settings',
  'group.connections.label': 'Connections & sync',
  'group.connections.purpose': 'pair devices, inspect connections, and drive selective sync',
  'group.automation.label': 'Automation tasks',
  'group.automation.purpose': 'create, list, view, and edit Host-wide scheduled tasks',
  'group.mcp.label': 'MCP servers',
  'group.mcp.purpose': 'tools from mounted MCP servers (hub, browser, Jarvis-owned servers)',
  'group.jarvis.label': 'Jarvis tools',
  'group.jarvis.purpose': 'Jarvis skill authoring and assistant-authored tools',
  'group.jarvis-admin.label': 'Jarvis admin',
  'group.jarvis-admin.purpose': 'manage Jarvis-owned settings, roles, skills, tools, MCP servers and seat groups',
  'group.compressor.label': 'Compressor',
  'group.compressor.purpose': 'restore crushed tool output from a compressor locator',
} satisfies Record<ToolGroupTextKey, string>

/** Shipped group copy by locale; a group without a dictionary entry keeps its code copy. */
export function toolGroupText(
  locale: HostLocale,
  id: string,
  field: 'label' | 'purpose',
  fallback: string,
): string {
  const key = `group.${id}.${field}` as ToolGroupTextKey
  const value = (locale === 'zh' ? zh : en)[key]
  return value ?? fallback
}
