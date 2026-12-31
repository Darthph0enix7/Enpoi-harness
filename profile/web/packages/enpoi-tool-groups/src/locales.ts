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
  'group.agents.label': '子代理应答',
  'group.agents.purpose': '回答子代理提问并将受阻的子代理升级给用户',
  'group.fleet.label': '舰队控制',
  'group.fleet.purpose': '向子代理发消息、列出、等待并中断子代理',
  'group.tuning.label': '工具调优',
  'group.tuning.purpose': '优化会话工具面',
  'group.goals.label': '目标',
  'group.goals.purpose': '创建、读取并更新会话目标',
  'group.plan.label': '计划模式',
  'group.plan.purpose': '提交实现计划以供审批',
  'group.councils.label': '委员会',
  'group.councils.purpose': 'oracle 评审、证据请求与委员会名册',
  'group.council-admin.label': '委员会管理',
  'group.council-admin.purpose': '在共享注册表中注册新委员会',
  'group.deliberation.label': '商议',
  'group.deliberation.purpose': '圆桌辩论与 chorus 头脑风暴',
  'group.jobs.label': '后台任务',
  'group.jobs.purpose': '列出、读取并停止后台 shell 任务',
  'group.ralph.label': 'Ralph',
  'group.ralph.purpose': '运行确定性的 ralph 循环',
  'group.board.label': '看板（项目简报）',
  'group.board.purpose': '读取并编辑与每个子代理共享的项目简报',
  'group.memory.label': '记忆',
  'group.memory.purpose': '保存、搜索、展开、确认并撤回持久项目事实',
  'group.recall.label': '回溯',
  'group.recall.purpose': '对决策、变更、分段与早期消息进行时间感知检索',
  'group.research.label': '研究',
  'group.research.purpose': '归档公开来源并对其声明进行机械核验',
  'group.deliverables.label': '交付物',
  'group.deliverables.purpose': '声明本任务产出的交付物',
  'group.sessions.label': '会话',
  'group.sessions.purpose': '查找、读取、发消息并控制本机、配对设备与 U 盘上的聊天',
  'group.devices.label': '设备',
  'group.devices.purpose': '在配对设备与 U 盘上执行命令、编辑文件并管理设备',
  'group.peer.label': '对等互联',
  'group.peer.purpose': '跨设备对等会话、提问、派发与结果',
  'group.peer-host.label': '对等主机访问',
  'group.peer-host.purpose': '在配对设备上执行原生命令与文件访问',
  'group.peer-admin.label': '对等管理',
  'group.peer-admin.purpose': '对等模型发现、远程会话设置、提供商与调试',
  'group.debug.label': '调试与可观测性',
  'group.debug.purpose': '会话日志、事件轨迹、诊断与快速进度报告',
  'group.creator.label': '创建者（harness 编写）',
  'group.creator.purpose': '检查并管理 harness 插件组合与实时设置',
  'group.connections.label': '连接状态',
  'group.connections.purpose': '查看连接配对与同步状态',
  'group.connections-admin.label': '连接管理',
  'group.connections-admin.purpose': '配对设备并驱动选择性同步',
  'group.automation.label': '自动化任务',
  'group.automation.purpose': '列出并查看宿主机定时任务',
  'group.automation-write.label': '自动化写入',
  'group.automation-write.purpose': '创建并编辑宿主机定时任务',
  'group.scripts.label': '会话脚本',
  'group.scripts.purpose': '运行会话创建的脚本（子代理同样可用）',
  'group.mcp.label': 'MCP 服务器',
  'group.mcp.purpose': '已挂载 MCP 服务器（hub、浏览器与 Jarvis 自有服务器）提供的工具',
  'group.mcp-browser.label': 'MCP 浏览器',
  'group.mcp-browser.purpose': '浏览器网关 MCP 工具（按需；hub MCP 保持静态）',
  'group.jarvis.label': 'Jarvis 工具',
  'group.jarvis.purpose': 'Jarvis 记忆、技能编写与助手自建工具',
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
  'group.agents.label': 'Agents',
  'group.agents.purpose': 'answer a child question and escalate a blocked child to the user',
  'group.fleet.label': 'Fleet controls',
  'group.fleet.purpose': 'message, list, wait for, and interrupt delegated child agents',
  'group.tuning.label': 'Tool tuning',
  'group.tuning.purpose': 'optimize the session tool surface',
  'group.goals.label': 'Goals',
  'group.goals.purpose': 'create, read, and update the session goal',
  'group.plan.label': 'Plan mode',
  'group.plan.purpose': 'submit an implementation plan for approval',
  'group.councils.label': 'Councils',
  'group.councils.purpose': 'oracle review, evidence requests, and the council roster',
  'group.council-admin.label': 'Council admin',
  'group.council-admin.purpose': 'register a new council in the shared registry',
  'group.deliberation.label': 'Deliberation',
  'group.deliberation.purpose': 'roundtable debate and chorus brainstorming',
  'group.jobs.label': 'Jobs',
  'group.jobs.purpose': 'list, read, and stop background shell jobs',
  'group.ralph.label': 'Ralph',
  'group.ralph.purpose': 'run deterministic ralph loops',
  'group.board.label': 'Board (project briefing)',
  'group.board.purpose': 'read and edit the project briefing shared with every subagent',
  'group.memory.label': 'Memory',
  'group.memory.purpose': 'save, search, expand, confirm, and rescind durable project facts',
  'group.recall.label': 'Recall',
  'group.recall.purpose': 'time-aware recall of decisions, changes, compartments and earlier messages',
  'group.research.label': 'Research',
  'group.research.purpose': 'archive public sources and mechanically verify claims against them',
  'group.deliverables.label': 'Deliverables',
  'group.deliverables.purpose': 'declare deliverables produced by this task',
  'group.sessions.label': 'Sessions',
  'group.sessions.purpose': 'find, read, message, and control chats on this host, paired devices, and USB sticks',
  'group.devices.label': 'Devices',
  'group.devices.purpose': 'run commands, edit files, and manage paired devices and USB sticks',
  'group.peer.label': 'Peer interconnect',
  'group.peer.purpose': 'cross-device peer sessions, asks, dispatch, and results',
  'group.peer-host.label': 'Peer host access',
  'group.peer-host.purpose': 'native execution and filesystem access on a paired device',
  'group.peer-admin.label': 'Peer admin',
  'group.peer-admin.purpose': 'peer model discovery, remote session settings, providers, and debug',
  'group.debug.label': 'Debug & observability',
  'group.debug.purpose': 'session log, event trace, diagnostics, and fast progress reports',
  'group.creator.label': 'Creator (harness authoring)',
  'group.creator.purpose': 'inspect and manage the harness plugin composition and live settings',
  'group.connections.label': 'Connections status',
  'group.connections.purpose': 'inspect connection pairing and sync status',
  'group.connections-admin.label': 'Connections admin',
  'group.connections-admin.purpose': 'pair devices and drive selective sync',
  'group.automation.label': 'Automation tasks',
  'group.automation.purpose': 'list and view Host-wide scheduled tasks',
  'group.automation-write.label': 'Automation write',
  'group.automation-write.purpose': 'create and edit Host-wide scheduled tasks',
  'group.scripts.label': 'Session scripts',
  'group.scripts.purpose': 'run session-created scripts (available to subagent children too)',
  'group.mcp.label': 'MCP servers',
  'group.mcp.purpose': 'tools from mounted MCP servers (hub, browser, Jarvis-owned servers)',
  'group.mcp-browser.label': 'MCP browser',
  'group.mcp-browser.purpose': 'browser gateway MCP tools (on-demand; hub MCP stays static)',
  'group.jarvis.label': 'Jarvis tools',
  'group.jarvis.purpose': 'Jarvis memory, skill authoring, and assistant-authored tools',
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
