/**
 * GENERATED FILE — do not edit by hand; regenerate instead.
 *
 * The client mirror of the host-owned shipped defaults and child role
 * tables. The Permissions page resolves every row against this data, so a
 * stale mirror would show a wrong decision/provenance.
 *
 * Sources: $PROFILE/packages/enpoi-capabilities/src/policy.ts
 *          $PROFILE/packages/enpoi-tool-groups/src/catalog.ts
 *          $REPO/packages/subagent/tool-subagent/src/index.ts
 *          $REPO/scripts/tool-inventory/expected-orchestrator.json
 *
 * Regenerate:
 *   pnpm exec tsx packages/client/ui-brand-enpoi/scripts/generate-permissions-mirror.ts --write
 * Check:
 *   pnpm exec tsx packages/client/ui-brand-enpoi/scripts/generate-permissions-mirror.ts --check
 * `HOST_DEFAULTS_DIGEST` covers the host-owned payload; the host repository's
 * tool-defaults completeness spec verifies it from the other side.
 */

export const HOST_DEFAULTS_DIGEST = '6c93794cd4f04eeafa64eefd6dbac1700ef796fb22214ad6dda387c3afcc79c1'

export const MIRROR_SOURCE_DIGEST = 'c477d1f462046af471ebfa50fc2517c80f52681bd4b0fc58fe5573a9909cb0ef'

/** Shipped per-tool defaults from the host policy resolver. */
export const SHIPPED_TOOL_DEFAULTS: Readonly<Record<string, 'allow' | 'ask' | 'deny'>> = Object.freeze({
  'answer_child': 'allow',
  'ask_user_question': 'allow',
  'bash': 'ask',
  'board_read': 'allow',
  'board_write': 'allow',
  'chorus': 'allow',
  'compressor_retrieve': 'allow',
  'connections_accept': 'ask',
  'connections_deny': 'ask',
  'connections_invite': 'ask',
  'connections_join': 'ask',
  'connections_pending': 'allow',
  'connections_remote_set': 'ask',
  'connections_remove': 'ask',
  'connections_rename': 'ask',
  'connections_status': 'allow',
  'connections_sync_now': 'ask',
  'connections_sync_resolve': 'ask',
  'connections_sync_set': 'ask',
  'connections_sync_status': 'allow',
  'cordis_inspect': 'allow',
  'council_list': 'allow',
  'council_register': 'ask',
  'create_goal': 'allow',
  'ctx_expand': 'allow',
  'ctx_search': 'allow',
  'custom_research-fetch': 'allow',
  'custom_research-verify': 'allow',
  'diagnostics_report': 'allow',
  'edit': 'allow',
  'escalate_to_user': 'allow',
  'exit_plan_mode': 'allow',
  'fast_report': 'allow',
  'get_goal': 'allow',
  'glob': 'allow',
  'grep': 'allow',
  'interrupt_agent': 'allow',
  'jarvis_learning_suggest': 'allow',
  'jarvis_mcp_enable': 'allow',
  'jarvis_mcp_list': 'allow',
  'jarvis_mcp_remove': 'allow',
  'jarvis_mcp_save': 'allow',
  'jarvis_role_list': 'allow',
  'jarvis_role_remove': 'allow',
  'jarvis_role_save': 'allow',
  'jarvis_seat_groups_get': 'allow',
  'jarvis_seat_groups_set': 'allow',
  'jarvis_settings_get': 'allow',
  'jarvis_settings_set': 'allow',
  'jarvis_skill_delete': 'allow',
  'jarvis_skill_list': 'allow',
  'jarvis_skill_read': 'allow',
  'jarvis_skill_write': 'allow',
  'jarvis_tool_create': 'allow',
  'jarvis_tool_list': 'allow',
  'jarvis_tool_read': 'allow',
  'jarvis_tool_remove': 'allow',
  'job_kill': 'ask',
  'job_list': 'allow',
  'job_output': 'allow',
  'list_agents': 'allow',
  'mcp': 'allow',
  'memory_confirm': 'allow',
  'memory_rescind': 'allow',
  'memory_save': 'allow',
  'memory_search': 'allow',
  'optimize_tools': 'allow',
  'oracle_review': 'allow',
  'plugin_manager': 'allow',
  'present': 'allow',
  'ralph': 'allow',
  'read': 'allow',
  'read_image': 'allow',
  'request_evidence': 'allow',
  'roundtable': 'allow',
  'run_code': 'allow',
  'run_session_script': 'allow',
  'schedule_create': 'allow',
  'schedule_edit': 'allow',
  'schedule_list': 'allow',
  'schedule_view': 'allow',
  'send_message': 'allow',
  'session_debug': 'allow',
  'session_event_read': 'allow',
  'session_event_search': 'allow',
  'session_event_trace': 'allow',
  'session_search': 'allow',
  'session_trace': 'allow',
  'settings_describe': 'allow',
  'settings_mutate': 'ask',
  'skill': 'allow',
  'str_replace_editor': 'ask',
  'structured_output': 'allow',
  'subagent': 'allow',
  'switch_child_model': 'allow',
  'task': 'allow',
  'team_task_create': 'allow',
  'team_task_get': 'allow',
  'team_task_list': 'allow',
  'team_task_update': 'allow',
  'todo_write': 'allow',
  'tool_groups': 'allow',
  'update_goal': 'allow',
  'wait_agent': 'allow',
  'web_fetch': 'allow',
  'web_search': 'allow',
  'whiteboard_forget': 'allow',
  'whiteboard_pin': 'allow',
  'whiteboard_read': 'allow',
  'whiteboard_unpin': 'allow',
  'whiteboard_write': 'allow',
  'write': 'allow',
})

/** Host families deliberately left to `defaults.unknownTools` (shipped ask). */
export const SHIPPED_TOOL_DEFAULT_EXEMPTIONS: readonly { prefix: string; except?: readonly string[]; reason: string }[] = Object.freeze([
  { prefix: 'custom_', except: ['custom_research-fetch', 'custom_research-verify'], reason: 'operator-defined custom tools are configured per tool; each renders a command that runs through the bash evaluator, and until the operator sets a row the unknown-tools ask is the intended gate. The first-party research tools (doc 88) are the documented exception: their commands are fixed, local, and read-only, and they carry explicit allow rows above so an unattended research run never parks on a card' },
  { prefix: 'mcp__', reason: 'tools of mounted MCP servers are third-party surface; the MCP wildcard ladder and the unknown-tools ask gate them until the operator trusts a row or a server wildcard' },
  { prefix: 'peer_', reason: "first-party on-demand fleet tools (peer_status, peer_sessions, peer_models, peer_switch_model, peer_ask, peer_asks, peer_answer, peer_cancel) mount from enpoi-peer-bridge only while the peer driver runs; a call reaches another device's agent, so until the operator sets a row the unknown-tools ask is the intended gate" },
])

/** One shipped tool group (profile `enpoi-tool-groups` catalog). */
export interface ShippedToolGroupMirror {
  readonly id: string
  readonly label: string
  readonly purpose: string
  readonly mode: 'static' | 'on-demand'
  readonly members: readonly string[]
  readonly preAttach: readonly string[]
  readonly seats?: readonly string[]
  readonly enabled: boolean
}

/** The shipped tool-group catalog: the Permissions family rows derive from this list. */
export const SHIPPED_TOOL_GROUP_CATALOG: readonly ShippedToolGroupMirror[] = Object.freeze([
  Object.freeze({
    id: 'core',
    label: 'Core',
    purpose: 'the everyday implementation surface',
    mode: 'static',
    members: Object.freeze(['ask_user_question', 'bash', 'edit', 'glob', 'grep', 'list_subagent_models', 'read', 'read_image', 'skill', 'subagent', 'todo_write', 'web_fetch', 'web_search', 'write', 'present', 'answer_child', 'escalate_to_user', 'optimize_tools', 'run_session_script']),
    preAttach: Object.freeze([]),
    enabled: true,
  }),
  Object.freeze({
    id: 'goals',
    label: 'Goals',
    purpose: 'create, read, and update the session goal',
    mode: 'static',
    members: Object.freeze(['create_goal', 'get_goal', 'update_goal']),
    preAttach: Object.freeze([]),
    enabled: true,
  }),
  Object.freeze({
    id: 'plan',
    label: 'Plan mode',
    purpose: 'submit an implementation plan for approval',
    mode: 'static',
    members: Object.freeze(['exit_plan_mode']),
    preAttach: Object.freeze([]),
    enabled: true,
  }),
  Object.freeze({
    id: 'councils',
    label: 'Councils',
    purpose: 'oracle review, roundtable debate, and chorus brainstorming',
    mode: 'static',
    members: Object.freeze(['chorus', 'council_list', 'council_register', 'oracle_review', 'request_evidence', 'roundtable']),
    preAttach: Object.freeze([]),
    enabled: true,
  }),
  Object.freeze({
    id: 'jobs',
    label: 'Jobs',
    purpose: 'list, read, and stop background shell jobs',
    mode: 'static',
    members: Object.freeze(['job_kill', 'job_list', 'job_output']),
    preAttach: Object.freeze([]),
    enabled: true,
  }),
  Object.freeze({
    id: 'ralph',
    label: 'Ralph',
    purpose: 'run deterministic ralph loops',
    mode: 'static',
    members: Object.freeze(['ralph']),
    preAttach: Object.freeze([]),
    enabled: true,
  }),
  Object.freeze({
    id: 'reporting',
    label: 'Reporting',
    purpose: 'fast structured progress reports',
    mode: 'static',
    members: Object.freeze(['fast_report']),
    preAttach: Object.freeze([]),
    enabled: true,
  }),
  Object.freeze({
    id: 'whiteboard',
    label: 'Board (project briefing)',
    purpose: 'read and edit the project briefing shared with every subagent',
    mode: 'static',
    members: Object.freeze(['board_read', 'board_write']),
    preAttach: Object.freeze([]),
    enabled: true,
  }),
  Object.freeze({
    id: 'memory',
    label: 'Memory',
    purpose: 'save, search, confirm, and rescind durable project facts',
    mode: 'static',
    members: Object.freeze(['memory_confirm', 'memory_rescind', 'memory_save', 'memory_search']),
    preAttach: Object.freeze([]),
    enabled: true,
  }),
  Object.freeze({
    id: 'context',
    label: 'Context',
    purpose: 'time-aware recall of decisions, changes, compartments and earlier messages',
    mode: 'static',
    members: Object.freeze(['ctx_search', 'ctx_expand']),
    preAttach: Object.freeze([]),
    enabled: true,
  }),
  Object.freeze({
    id: 'recall',
    label: 'Recall',
    purpose: 'search and read earlier messages of this and other sessions',
    mode: 'static',
    members: Object.freeze(['session_event_read', 'session_event_search', 'session_search']),
    preAttach: Object.freeze([]),
    enabled: true,
  }),
  Object.freeze({
    id: 'peer',
    label: 'Peer interconnect',
    purpose: 'cross-device peer sessions, dispatch, and native execution: status, discovery, asks, files, commands',
    mode: 'on-demand',
    members: Object.freeze(['peer_status', 'peer_sessions', 'peer_find', 'peer_create', 'peer_models', 'peer_switch_model', 'peer_ask', 'peer_asks', 'peer_answer', 'peer_cancel', 'peer_dispatch', 'peer_result', 'peer_settings_get', 'peer_settings_set', 'peer_providers', 'peer_exec', 'peer_fs_read', 'peer_fs_write', 'peer_fs_list', 'peer_fs_stat', 'peer_fs_grep', 'peer_sysinfo']),
    preAttach: Object.freeze([]),
    enabled: true,
  }),
  Object.freeze({
    id: 'debug',
    label: 'Debug & observability',
    purpose: 'session log, event trace, and diagnostics inspection',
    mode: 'on-demand',
    members: Object.freeze(['diagnostics_report', 'session_debug', 'session_event_trace', 'session_trace', 'peer_debug']),
    preAttach: Object.freeze([]),
    enabled: true,
  }),
  Object.freeze({
    id: 'creator',
    label: 'Creator (harness authoring)',
    purpose: 'inspect and manage the harness plugin composition and live settings',
    mode: 'on-demand',
    members: Object.freeze(['cordis_inspect', 'plugin_manager', 'settings_describe', 'settings_mutate']),
    preAttach: Object.freeze(['creator']),
    seats: Object.freeze(['creator']),
    enabled: true,
  }),
  Object.freeze({
    id: 'connections',
    label: 'Connections & sync',
    purpose: 'pair devices, inspect connections, and drive selective sync',
    mode: 'on-demand',
    members: Object.freeze(['connections_status', 'connections_invite', 'connections_join', 'connections_pending', 'connections_accept', 'connections_deny', 'connections_remove', 'connections_rename', 'connections_sync_status', 'connections_sync_set', 'connections_sync_now', 'connections_sync_resolve', 'connections_remote_set']),
    preAttach: Object.freeze(['creator']),
    seats: Object.freeze(['creator']),
    enabled: true,
  }),
  Object.freeze({
    id: 'automation',
    label: 'Automation tasks',
    purpose: 'create, list, view, and edit Host-wide scheduled tasks',
    mode: 'static',
    members: Object.freeze(['schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view']),
    preAttach: Object.freeze([]),
    seats: Object.freeze(['creator']),
    enabled: true,
  }),
  Object.freeze({
    id: 'mcp',
    label: 'MCP servers',
    purpose: 'tools from mounted MCP servers (hub, browser, Jarvis-owned servers)',
    mode: 'static',
    members: Object.freeze(['mcp__*']),
    preAttach: Object.freeze([]),
    enabled: true,
  }),
  Object.freeze({
    id: 'jarvis',
    label: 'Jarvis tools',
    purpose: 'Jarvis skill authoring and assistant-authored tools',
    mode: 'static',
    members: Object.freeze(['jarvis_skill_write', 'jarvis_*']),
    preAttach: Object.freeze([]),
    enabled: true,
  }),
  Object.freeze({
    id: 'jarvis-admin',
    label: 'Jarvis admin',
    purpose: 'manage Jarvis-owned settings, roles, skills, tools, MCP servers and seat groups',
    mode: 'static',
    members: Object.freeze(['jarvis_settings_get', 'jarvis_settings_set', 'jarvis_mcp_list', 'jarvis_mcp_save', 'jarvis_mcp_enable', 'jarvis_mcp_remove', 'jarvis_skill_list', 'jarvis_skill_read', 'jarvis_skill_write', 'jarvis_skill_delete', 'jarvis_tool_list', 'jarvis_tool_read', 'jarvis_tool_create', 'jarvis_tool_remove', 'jarvis_role_list', 'jarvis_role_save', 'jarvis_role_remove', 'jarvis_seat_groups_get', 'jarvis_seat_groups_set', 'jarvis_learning_suggest']),
    preAttach: Object.freeze([]),
    seats: Object.freeze(['jarvis']),
    enabled: true,
  }),
  Object.freeze({
    id: 'compressor',
    label: 'Compressor',
    purpose: 'restore crushed tool output from a compressor locator',
    mode: 'static',
    members: Object.freeze(['compressor_retrieve']),
    preAttach: Object.freeze([]),
    enabled: true,
  }),
])

/** Tools blocked by the read-only session execution veto (`READ_ONLY_VETO_TOOLS`). */
export const READ_ONLY_VETO_TOOLS: readonly string[] = Object.freeze(['bash', 'edit', 'write', 'str_replace_editor', 'peer_switch_model', 'peer_ask', 'peer_answer', 'peer_cancel', 'peer_dispatch', 'peer_settings_set', 'peer_exec', 'peer_fs_write'])

/** Tools the shipped seat guard denies per seat (`SHIPPED_SEAT_TOOL_DENY`). */
export const SHIPPED_SEAT_TOOL_DENY: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'orchestrator': Object.freeze(['plugin_manager', 'cordis_inspect', 'settings_describe', 'settings_mutate']),
  'sysadmin': Object.freeze(['plugin_manager', 'cordis_inspect', 'settings_describe', 'settings_mutate']),
})

/** Shipped per-seat tool policies from the host policy resolver (`SHIPPED_SEAT_TOOL_POLICY`). */
export const SHIPPED_SEAT_TOOL_POLICY: Readonly<Record<string, Readonly<Record<string, 'allow' | 'ask' | 'deny'>>>> = Object.freeze({
  'orchestrator': Object.freeze({
    'peer_answer': 'allow',
    'peer_ask': 'allow',
    'peer_asks': 'allow',
    'peer_cancel': 'allow',
    'peer_create': 'allow',
    'peer_debug': 'allow',
    'peer_dispatch': 'allow',
    'peer_exec': 'allow',
    'peer_find': 'allow',
    'peer_fs_grep': 'allow',
    'peer_fs_list': 'allow',
    'peer_fs_read': 'allow',
    'peer_fs_stat': 'allow',
    'peer_fs_write': 'allow',
    'peer_models': 'allow',
    'peer_providers': 'allow',
    'peer_result': 'allow',
    'peer_sessions': 'allow',
    'peer_settings_get': 'allow',
    'peer_settings_set': 'allow',
    'peer_status': 'allow',
    'peer_switch_model': 'allow',
    'peer_sysinfo': 'allow',
  }),
})

/** Tools every child keeps regardless of role surface (host keep list). */
export const SHARED_CHILD_KEEP: readonly string[] = Object.freeze(['whiteboard_read', 'board_read', 'compressor_retrieve', 'ctx_search', 'ctx_expand', 'run_session_script'])

/** Tools denied to every child (host anti-leak floor). */
export const SHARED_CHILD_DENY: readonly string[] = Object.freeze(['subagent', 'subagent_fork', 'subagent_codex', 'subagent_claude_code', 'roundtable', 'chorus', 'oracle_review', 'create_goal', 'get_goal', 'update_goal', 'exit_plan_mode', 'plan_mode', 'goal', 'ralph', 'ask_user_question', 'send_message', 'interrupt_agent', 'list_agents', 'wait_agent', 'whiteboard_write', 'whiteboard_pin', 'whiteboard_unpin', 'whiteboard_forget', 'board_write', 'plugin_manager', 'cordis_inspect', 'settings_describe', 'settings_mutate', 'review_run', 'optimize_tools', 'fast_report'])

/** Extra per-role child denials (host role table). */
export const ROLE_CHILD_DENY: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'explorer': Object.freeze(['edit', 'write', 'str_replace_editor']),
})

/** The main-agent advertised surface (shipped preset inventory). */
export const OPERATOR_SURFACE: readonly string[] = Object.freeze(['answer_child', 'ask_user_question', 'bash', 'board_read', 'board_write', 'chorus', 'compressor_retrieve', 'council_list', 'council_register', 'create_goal', 'ctx_expand', 'ctx_search', 'custom_research-fetch', 'custom_research-verify', 'edit', 'escalate_to_user', 'fast_report', 'get_goal', 'glob', 'grep', 'interrupt_agent', 'job_kill', 'job_list', 'job_output', 'list_agents', 'mcp', 'memory_confirm', 'memory_rescind', 'memory_save', 'memory_search', 'optimize_tools', 'oracle_review', 'present', 'ralph', 'read', 'read_image', 'request_evidence', 'roundtable', 'run_code', 'run_session_script', 'send_message', 'session_event_read', 'session_event_search', 'session_search', 'skill', 'subagent', 'switch_child_model', 'todo_write', 'tool_groups', 'update_goal', 'wait_agent', 'web_fetch', 'whiteboard_forget', 'whiteboard_pin', 'whiteboard_read', 'whiteboard_unpin', 'whiteboard_write', 'write'])
