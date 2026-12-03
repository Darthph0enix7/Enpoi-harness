/** Locale bundles for the agent-preset hero chip, header label, and management section. */

import { guideEn, guideJa, guideEs, guideFr, guideDe, guideRu, guidePt, guideZh, type PresetGuideKey } from './guide-locales.ts'

/** Locale keys these surfaces render. */
export type AgentPresetSettingsKey =
  | PresetGuideKey
  | 'builtInGroup'
  | 'customGroup'
  | 'seatHint'
  | 'headerHint'
  | 'nav'
  | 'sectionIntro'
  | 'setDefault'
  | 'view'
  | 'presetStandardName'
  | 'presetStandardDescription'
  | 'presetPtcName'
  | 'presetPtcDescription'
  | 'presetMinimalName'
  | 'presetMinimalDescription'
  | 'presetCordisName'
  | 'presetCordisDescription'
  | 'inUse'
  | 'noDescription'
  | 'brokenBadge'
  | 'switchRefused'
  | 'standardUnavailable'
  | 'agentSwitchIdle'
  | 'close'
  | 'creatorDraft'
  | 'createPlugin'
  | 'createPluginDescription'
  | 'createPluginChecking'
  | 'createPluginUnavailable'
  | 'createPluginMissing'
  | 'creatorStarterPrompt'
  | 'enableDevToolsToSetDefault'
  | 'enableDevToolsToCreate'
  | 'manualNew'
  | 'manualNewTitle'
  | 'manualEditTitle'
  | 'manualBase'
  | 'manualId'
  | 'manualName'
  | 'manualDescription'
  | 'manualPersona'
  | 'manualPersonaHint'
  | 'manualCreate'
  | 'manualSave'
  | 'manualCancel'
  | 'manualEdit'
  | 'manualDelete'
  | 'manualDeleteTitle'
  | 'manualDeleteConfirm'
  | 'manualProtected'
  | 'manualUnavailable'
  | 'manualErrorId'
  | 'manualErrorName'
  | 'manualErrorPersona'
  | 'manualErrorBase'
  | 'manualCreateFailed'
  | 'manualUpdateFailed'
  | 'manualDeleteFailed'
  | 'manualDetailFailed'

/** English copy. */
export const en: Record<AgentPresetSettingsKey, string> = {
  ...guideEn,
  builtInGroup: 'Built-in', customGroup: 'Custom',
  sectionIntro: 'Choose the agent’s tools and how it works. Use Standard mode for everyday tasks, or Creator mode to add capabilities to DSH.',

  seatHint: 'Choose the agent preset for your new task',
  headerHint: 'The agent preset chosen when this task started',
  nav: 'Agent presets',

  setDefault: 'Set as new task default',
  view: 'View configuration',

  presetStandardName: 'Standard mode',
  presetStandardDescription:
    'Work with code, files, and information. Suitable for most tasks, with search, editing, terminal commands, and other tools available as needed.',
  presetPtcName: 'PTC mode',
  presetPtcDescription:
    'Includes all Standard mode capabilities. Better suited to tasks that call tools in batches and then filter, organize, deduplicate, count, or summarize the results.',
  presetMinimalName: 'Minimal mode',
  presetMinimalDescription:
    'The agent uses a terminal and image reading, with context compaction. Useful for testing and comparing its basic performance.',
  presetCordisName: 'Creator mode',
  presetCordisDescription:
    'Customize DSH through conversation. Let the agent write plugins that add features or UI, or combine tools and prompts to create your own mode.',

  inUse: 'New task default',

  noDescription: 'No description.',
  brokenBadge: 'Failed to load',

  switchRefused: 'Could not switch to {name}: {reason}',
  standardUnavailable: 'Standard mode is unavailable. Restore it or choose another available mode.',

  agentSwitchIdle: 'Agent switching is available when the session is idle',

  close: 'Close',

  creatorDraft: 'Let the agent help me create a preset',
  createPlugin: 'Let the agent create a plugin',
  createPluginDescription: 'Enter Creator mode and make your own DSH plugin',
  createPluginChecking: 'Checking whether Creator mode is available',
  createPluginUnavailable: 'Temporarily unavailable. Reopen this menu to retry',
  createPluginMissing: 'Creator mode is not included in this configuration',
  creatorStarterPrompt: 'Help me create a small plugin. Ask me what it should do, then scaffold, build, mount and test it.',

  enableDevToolsToSetDefault: 'Turn on Coding Tools in General settings to choose a default',
  enableDevToolsToCreate: 'Turn on Coding Tools in General settings to start Creator mode',

  // Manual authoring (Agent presets section)
  manualNew: 'New preset',
  manualNewTitle: 'New agent preset',
  manualEditTitle: 'Edit agent preset',
  manualBase: 'Base preset',
  manualId: 'Id',
  manualName: 'Name',
  manualDescription: 'Description',
  manualPersona: 'Persona (doctrine suffix)',
  manualPersonaHint: 'The shared system-prompt prefix is inherited unchanged; only this suffix is yours.',
  manualCreate: 'Create',
  manualSave: 'Save',
  manualCancel: 'Cancel',
  manualEdit: 'Edit',
  manualDelete: 'Delete',
  manualDeleteTitle: 'Delete preset',
  manualDeleteConfirm: 'Delete “{name}”? Sessions already created keep their composition.',
  manualProtected: 'Shipped preset — edit it in the profile, not here',
  manualUnavailable: 'Manual authoring is unavailable on this host.',
  manualErrorId: 'A kebab-case id is required ([a-z0-9]+(-[a-z0-9]+)*).',
  manualErrorName: 'A name is required.',
  manualErrorPersona: 'A persona is required.',
  manualErrorBase: 'Choose a base preset.',
  manualCreateFailed: 'Could not create: {reason}',
  manualUpdateFailed: 'Could not save: {reason}',
  manualDeleteFailed: 'Could not delete: {reason}',
  manualDetailFailed: 'Could not load the preset: {reason}',
}

/** Simplified Chinese copy. */
export const zh: Record<AgentPresetSettingsKey, string> = {
  ...guideZh,
  builtInGroup: '内置', customGroup: '自定义',
  sectionIntro: '选择 Agent 的工具和工作方式。日常任务用「标准模式」，扩展 DSH 的能力用「创造模式」。',

  seatHint: '选择新任务使用的 Agent 预设',
  headerHint: '本任务的 Agent 预设，在任务开始时确定',
  nav: 'Agent 预设',

  setDefault: '设为新任务默认',
  view: '查看配置',

  presetStandardName: '标准模式',
  presetStandardDescription: '处理代码、文件和资料，适合大多数任务。Agent 会按需使用检索、编辑和终端等工具。',
  presetPtcName: 'PTC 模式',
  presetPtcDescription: '包含标准模式的所有能力，更适合批量调用工具，并对结果进行筛选、整理、去重、统计或汇总的任务。',
  presetMinimalName: '极简模式',
  presetMinimalDescription: 'Agent 使用终端和图片读取工具，并支持上下文压缩，适合测试和对比其基础表现。',
  presetCordisName: '创造模式',
  presetCordisDescription: '用对话定制 DSH：让 Agent 编写插件，添加新功能或界面；也能组合工具和提示词，创建自己的模式。',

  inUse: '新任务默认',

  noDescription: '暂无描述。',
  brokenBadge: '加载失败',

  switchRefused: '无法切换到「{name}」：{reason}',
  standardUnavailable: '标准模式不可用，请恢复该模式或选择其他可用模式。',

  agentSwitchIdle: '会话空闲时才能切换 Agent 预设',

  close: '关闭',

  creatorDraft: '让 Agent 帮我创建预设模式',
  createPlugin: '让 Agent 创建插件',
  createPluginDescription: '进入创造模式，制作属于你的 DSH 插件',
  createPluginChecking: '正在确认创造模式是否可用',
  createPluginUnavailable: '暂时不可用，请重新打开菜单重试',
  createPluginMissing: '当前配置未提供创造模式',
  creatorStarterPrompt: '帮我创建一个小插件。请先问我它应该做什么，然后搭建、构建、挂载并测试它。',

  enableDevToolsToSetDefault: '请先在通用设置中开启代码工作工具，再设置默认值',
  enableDevToolsToCreate: '请先在通用设置中开启代码工作工具，再启动创造模式',

  // Manual authoring (Agent presets section)
  manualNew: '新建预设',
  manualNewTitle: '新建 Agent 预设',
  manualEditTitle: '编辑 Agent 预设',
  manualBase: '基础预设',
  manualId: 'Id',
  manualName: '名称',
  manualDescription: '描述',
  manualPersona: '人格（准则后缀）',
  manualPersonaHint: '共享的系统提示前缀会原样继承，只有此后缀归你所有。',
  manualCreate: '创建',
  manualSave: '保存',
  manualCancel: '取消',
  manualEdit: '编辑',
  manualDelete: '删除',
  manualDeleteTitle: '删除预设',
  manualDeleteConfirm: '删除「{name}」？已创建的会话会保留其组合。',
  manualProtected: '随附预设——请在配置中修改，而非此处',
  manualUnavailable: '此主机不支持手动创建。',
  manualErrorId: '需要 kebab-case 的 Id（[a-z0-9]+(-[a-z0-9]+)*）。',
  manualErrorName: '名称不能为空。',
  manualErrorPersona: '人格不能为空。',
  manualErrorBase: '请选择基础预设。',
  manualCreateFailed: '创建失败：{reason}',
  manualUpdateFailed: '保存失败：{reason}',
  manualDeleteFailed: '删除失败：{reason}',
  manualDetailFailed: '预加载失败：{reason}',
}

// The resolution itself is the shared fold in `dsh-agent-preset-registry/display`,
// re-exported here so every surface in this plugin reads one path; the
// Settings plugin list inlines the same fold over this plugin's dictionaries.
export { isBuiltInPreset, presetDisplayText } from '@deepseek-ai/dsh-agent-preset-registry/display'
export type { PresetDisplaySource, PresetDisplayText } from '@deepseek-ai/dsh-agent-preset-registry/types'

/** Japanese copy, checked against the English keys. */
export const ja = {
  ...guideJa,
  'builtInGroup': '組み込み',
  'customGroup': 'カスタム',
  'sectionIntro': 'エージェントのツールと動作を選択します。日々のタスクには標準モードを、DSH に機能を追加するにはクリエイターモードを使用してください。',
  'seatHint': '新しいタスクで使用するエージェントプリセットを選択',
  'headerHint': 'このタスクの開始時に選択されたエージェントプリセット',
  'nav': 'エージェントプリセット',
  'setDefault': '新しいタスクの既定に設定',
  'view': '設定を表示',
  'presetStandardName': '標準モード',
  'presetStandardDescription': 'コード、ファイル、情報を扱います。検索、編集、ターミナルコマンドなどのツールを必要に応じて利用でき、ほとんどのタスクに適しています。',
  'presetPtcName': 'PTC モード',
  'presetPtcDescription': '標準モードのすべての機能を含みます。ツールを一括で呼び出し、その結果を絞り込み、整理、重複排除、集計、要約するタスクに適しています。',
  'presetMinimalName': '最小モード',
  'presetMinimalDescription': 'エージェントはターミナルと画像読み取りを使用し、コンテキスト圧縮にも対応します。基本的な性能のテストや比較に役立ちます。',
  'presetCordisName': 'クリエイターモード',
  'presetCordisDescription': '会話を通じて DSH をカスタマイズします。機能や UI を追加するプラグインをエージェントに書かせたり、ツールとプロンプトを組み合わせて独自のモードを作成したりできます。',
  'inUse': '新しいタスクの既定',
  'noDescription': '説明はありません。',
  'brokenBadge': '読み込みに失敗',
  'switchRefused': '{name} に切り替えられませんでした: {reason}',
  'standardUnavailable': '標準モードは利用できません。復元するか、利用可能な別のモードを選択してください。',
  'agentSwitchIdle': 'セッションが待機中の場合のみエージェントを切り替えられます',
  'close': '閉じる',
  'creatorDraft': 'エージェントにプリセット作成を手伝ってもらう',
  'createPlugin': 'エージェントにプラグインを作成してもらう',
  'createPluginDescription': 'クリエイターモードに入り、独自の DSH プラグインを作成',
  'createPluginChecking': 'クリエイターモードが利用可能か確認中',
  'createPluginUnavailable': '一時的に利用できません。このメニューを開き直して再試行してください',
  'createPluginMissing': 'この構成にはクリエイターモードが含まれていません',
  'creatorStarterPrompt': '小さなプラグインを作成してください。まず何をするべきか私に質問し、その後スキャフォールド、ビルド、マウント、テストまで行ってください。',
  'enableDevToolsToSetDefault': '既定値を選択するには一般設定でコーディングツールを有効にしてください',
  'enableDevToolsToCreate': 'クリエイターモードを開始するには一般設定でコーディングツールを有効にしてください',
  'manualNew': '新しいプリセット',
  'manualNewTitle': '新しいエージェントプリセット',
  'manualEditTitle': 'エージェントプリセットを編集',
  'manualBase': 'ベースプリセット',
  'manualId': 'Id',
  'manualName': '名前',
  'manualDescription': '説明',
  'manualPersona': 'ペルソナ（指針サフィックス）',
  'manualPersonaHint': '共有システムプロンプトの接頭辞は変更せず継承されます。このサフィックスのみが固有です。',
  'manualCreate': '作成',
  'manualSave': '保存',
  'manualCancel': 'キャンセル',
  'manualEdit': '編集',
  'manualDelete': '削除',
  'manualDeleteTitle': 'プリセットを削除',
  'manualDeleteConfirm': '「{name}」を削除しますか？作成済みのセッションは構成を保持します。',
  'manualProtected': '同梱プリセット — ここではなくプロファイルで編集してください',
  'manualUnavailable': 'このホストでは手動作成を利用できません。',
  'manualErrorId': 'kebab-case の ID が必要です ([a-z0-9]+(-[a-z0-9]+)*)。',
  'manualErrorName': '名前は必須です。',
  'manualErrorPersona': 'ペルソナは必須です。',
  'manualErrorBase': 'ベースプリセットを選択してください。',
  'manualCreateFailed': '作成できませんでした: {reason}',
  'manualUpdateFailed': '保存できませんでした: {reason}',
  'manualDeleteFailed': '削除できませんでした: {reason}',
  'manualDetailFailed': 'プリセットを読み込めませんでした: {reason}',
} satisfies Record<keyof typeof en, string>

/** Spanish dictionary, checked against the English keys. */
export const es = {
  ...guideEs,
  builtInGroup: 'Incorporado', customGroup: 'personalizado',
  sectionIntro: 'Elija las herramientas del agente y cómo funciona. Utilice el modo Estándar para las tareas diarias o el modo Creador para agregar capacidades a DSH.',

  seatHint: 'Elija el agente preestablecido para su nueva tarea',
  headerHint: 'El agente preestablecido elegido cuando comenzó esta tarea',
  nav: 'Ajustes preestablecidos del agente',

  setDefault: 'Establecer como nueva tarea predeterminada',
  view: 'Ver configuración',

  presetStandardName: 'Modo estándar',
  presetStandardDescription:
    'Trabaje con código, archivos e información. Adecuado para la mayoría de las tareas, con búsqueda, edición, comandos de terminal y otras herramientas disponibles según sea necesario.',
  presetPtcName: 'Modo PTC',
  presetPtcDescription:
    'Incluye todas las capacidades del modo Estándar. Más adecuado para tareas que llaman a herramientas en lotes y luego filtran, organizan, deduplican, cuentan o resumen los resultados.',
  presetMinimalName: 'modo mínimo',
  presetMinimalDescription:
    'El agente utiliza un terminal y lectura de imágenes, con compactación de contexto. Útil para probar y comparar su rendimiento básico.',
  presetCordisName: 'Modo creador',
  presetCordisDescription:
    'Personaliza DSH a través de la conversación. Deje que el agente escriba complementos que agreguen funciones o interfaz de usuario, o combine herramientas e indicaciones para crear su propio modo.',

  inUse: 'Nueva tarea predeterminada',

  noDescription: 'Sin descripción.',
  brokenBadge: 'No se pudo cargar',

  switchRefused: 'No se pudo cambiar a {name}: {reason}',
  standardUnavailable: 'El modo estándar no está disponible. Restáuralo o elige otro modo disponible.',
  agentSwitchIdle: 'El cambio de agente está disponible cuando la sesión está inactiva',

  close: 'Cerrar',

  creatorDraft: 'Deja que el agente me ayude a crear un preset',
  createPlugin: 'Deje que el agente cree un complemento',
  createPluginDescription: 'Ingrese al modo Creador y cree su propio complemento DSH',
  createPluginChecking: 'Comprobando si el modo Creador está disponible',
  createPluginUnavailable: 'Temporalmente no disponible. Vuelve a abrir este menú para volver a intentarlo.',
  createPluginMissing: 'El modo creador no está incluido en esta configuración.',
  creatorStarterPrompt: 'Ayúdame a crear un complemento pequeño. Pregúntame qué debe hacer y luego créalo, compílalo, móntalo y pruébalo.',
  enableDevToolsToSetDefault: 'Active las herramientas de programación en Ajustes generales para elegir un predeterminado',
  enableDevToolsToCreate: 'Active las herramientas de programación en Ajustes generales para iniciar el modo Creador',
  manualNew: 'Nuevo ajuste preestablecido',
  manualNewTitle: 'Nuevo ajuste preestablecido del agente',
  manualEditTitle: 'Editar ajuste preestablecido del agente',
  manualBase: 'Ajuste base',
  manualId: 'Id',
  manualName: 'Nombre',
  manualDescription: 'Descripción',
  manualPersona: 'Persona (sufijo de doctrina)',
  manualPersonaHint: 'El prefijo del mensaje del sistema compartido se hereda sin cambios; solo este sufijo es suyo.',
  manualCreate: 'Crear',
  manualSave: 'Guardar',
  manualCancel: 'Cancelar',
  manualEdit: 'Editar',
  manualDelete: 'Eliminar',
  manualDeleteTitle: 'Eliminar ajuste preestablecido',
  manualDeleteConfirm: '¿Eliminar “{name}”? Las sesiones ya creadas conservan su composición.',
  manualProtected: 'Ajuste incluido: edítelo en el perfil, no aquí',
  manualUnavailable: 'La creación manual no está disponible en este host.',
  manualErrorId: 'Se requiere un id en kebab-case ([a-z0-9]+(-[a-z0-9]+)*).',
  manualErrorName: 'Se requiere un nombre.',
  manualErrorPersona: 'Se requiere una persona.',
  manualErrorBase: 'Elija un ajuste base.',
  manualCreateFailed: 'No se pudo crear: {reason}',
  manualUpdateFailed: 'No se pudo guardar: {reason}',
  manualDeleteFailed: 'No se pudo eliminar: {reason}',
  manualDetailFailed: 'No se pudo cargar el ajuste: {reason}',

} satisfies Record<keyof typeof en, string>

/** French dictionary, checked against the English keys. */
export const fr = {
  ...guideFr,
  builtInGroup: 'Intégré', customGroup: 'Personnalisé',
  sectionIntro: 'Choisissez les outils de l’agent et son fonctionnement. Utilisez le mode Standard pour les tâches quotidiennes ou le mode Créateur pour ajouter des fonctionnalités à DSH.',

  seatHint: "Choisissez le préréglage d'agent pour votre nouvelle tâche",
  headerHint: "Le préréglage d'agent choisi au démarrage de cette tâche",
  nav: "Préréglages d'agent",

  setDefault: 'Définir comme nouvelle tâche par défaut',
  view: 'Afficher la configuration',

  presetStandardName: 'Mode standard',
  presetStandardDescription:
    'Travaillez avec du code, des fichiers et des informations. Convient à la plupart des tâches, avec recherche, édition, commandes de terminal et autres outils disponibles selon les besoins.',
  presetPtcName: 'Mode PTC',
  presetPtcDescription:
    'Inclut toutes les fonctionnalités du mode Standard. Mieux adapté aux tâches qui appellent des outils par lots, puis filtrent, organisent, dédupliquent, comptent ou résument les résultats.',
  presetMinimalName: 'Mode minimal',
  presetMinimalDescription:
    "L'agent utilise un terminal et une lecture d'image, avec compactage du contexte. Utile pour tester et comparer ses performances de base.",
  presetCordisName: 'Mode Créateur',
  presetCordisDescription:
    "Personnalisez DSH via la conversation. Laissez l'agent écrire des plugins qui ajoutent des fonctionnalités ou une interface utilisateur, ou combinez des outils et des invites pour créer votre propre mode.",

  inUse: 'Nouvelle tâche par défaut',

  noDescription: 'Aucune description.',
  brokenBadge: 'Échec du chargement',

  switchRefused: 'Impossible de passer à {name} : {reason}',
  standardUnavailable: "Le mode standard n'est pas disponible. Restaurez-le ou choisissez un autre mode disponible.",
  agentSwitchIdle: "Le changement d'agent est disponible lorsque la session est inactive",

  close: 'Fermer',

  creatorDraft: "Laissez l'agent m'aider à créer un préréglage",
  createPlugin: "Laissez l'agent créer un plugin",
  createPluginDescription: 'Entrez en mode Créateur et créez votre propre plugin DSH',
  createPluginChecking: 'Vérifier si le mode Créateur est disponible',
  createPluginUnavailable: 'Temporairement indisponible. Rouvrez ce menu pour réessayer',
  createPluginMissing: "Le mode Créateur n'est pas inclus dans cette configuration",
  creatorStarterPrompt: 'Aide-moi à créer un petit plugin. Demande-moi ce qu’il doit faire, puis génère, compile, monte et teste-le.',
  enableDevToolsToSetDefault: 'Activez les outils de programmation dans les paramètres généraux pour choisir une valeur par défaut',
  enableDevToolsToCreate: 'Activez les outils de programmation dans les paramètres généraux pour démarrer le mode Créateur',
  manualNew: 'Nouveau préréglage',
  manualNewTitle: "Nouveau préréglage d'agent",
  manualEditTitle: "Modifier le préréglage d'agent",
  manualBase: 'Préréglage de base',
  manualId: 'Id',
  manualName: 'Nom',
  manualDescription: 'Description',
  manualPersona: 'Persona (suffixe de doctrine)',
  manualPersonaHint: 'Le préfixe de prompt système partagé est hérité tel quel ; seul ce suffixe vous appartient.',
  manualCreate: 'Créer',
  manualSave: 'Enregistrer',
  manualCancel: 'Annuler',
  manualEdit: 'Modifier',
  manualDelete: 'Supprimer',
  manualDeleteTitle: 'Supprimer le préréglage',
  manualDeleteConfirm: 'Supprimer « {name} » ? Les sessions déjà créées conservent leur composition.',
  manualProtected: 'Préréglage intégré — modifiez-le dans le profil, pas ici',
  manualUnavailable: "La création manuelle n'est pas disponible sur cet hôte.",
  manualErrorId: 'Un identifiant en kebab-case est requis ([a-z0-9]+(-[a-z0-9]+)*).',
  manualErrorName: 'Un nom est requis.',
  manualErrorPersona: 'Un persona est requis.',
  manualErrorBase: 'Choisissez un préréglage de base.',
  manualCreateFailed: 'Impossible de créer : {reason}',
  manualUpdateFailed: "Impossible d'enregistrer : {reason}",
  manualDeleteFailed: 'Impossible de supprimer : {reason}',
  manualDetailFailed: 'Impossible de charger le préréglage : {reason}',

} satisfies Record<keyof typeof en, string>

/** German dictionary, checked against the English keys. */
export const de = {
  ...guideDe,
  builtInGroup: 'Eingebaut', customGroup: 'Benutzerdefiniert',
  sectionIntro: 'Wählen Sie die Tools des Agenten und deren Funktionsweise aus. Verwenden Sie den Standardmodus für alltägliche Aufgaben oder den Creator-Modus, um DSH Funktionen hinzuzufügen.',

  seatHint: 'Wählen Sie die Agentenvoreinstellung für Ihre neue Aufgabe',
  headerHint: 'Die Agentenvoreinstellung, die beim Start dieser Aufgabe ausgewählt wurde',
  nav: 'Agentenvoreinstellungen',

  setDefault: 'Als Standard für neue Aufgabe festlegen',
  view: 'Konfiguration anzeigen',

  presetStandardName: 'Standardmodus',
  presetStandardDescription:
    'Arbeiten Sie mit Code, Dateien und Informationen. Geeignet für die meisten Aufgaben, da bei Bedarf Suche, Bearbeitung, Terminalbefehle und andere Tools verfügbar sind.',
  presetPtcName: 'PTC-Modus',
  presetPtcDescription:
    'Beinhaltet alle Funktionen des Standardmodus. Besser geeignet für Aufgaben, bei denen Tools stapelweise aufgerufen und die Ergebnisse dann gefiltert, organisiert, dedupliziert, gezählt oder zusammengefasst werden.',
  presetMinimalName: 'Minimalmodus',
  presetMinimalDescription:
    'Der Agent verwendet ein Terminal und das Lesen von Bildern mit Kontextkomprimierung. Nützlich zum Testen und Vergleichen der Grundleistung.',
  presetCordisName: 'Erstellermodus',
  presetCordisDescription:
    'Passen Sie DSH durch Gespräche an. Lassen Sie den Agenten Plugins schreiben, die Funktionen oder Benutzeroberflächen hinzufügen, oder kombinieren Sie Tools und Eingabeaufforderungen, um Ihren eigenen Modus zu erstellen.',

  inUse: 'Neuer Aufgabenstandard',

  noDescription: 'Keine Beschreibung.',
  brokenBadge: 'Laden fehlgeschlagen',

  switchRefused: 'Konnte nicht zu {name} wechseln: {reason}',
  standardUnavailable: 'Der Standardmodus ist nicht verfügbar. Stellen Sie es wieder her oder wählen Sie einen anderen verfügbaren Modus.',
  agentSwitchIdle: 'Der Agentwechsel ist verfügbar, wenn die Sitzung im Leerlauf ist',

  close: 'Schließen',

  creatorDraft: 'Lassen Sie sich vom Agenten beim Erstellen einer Voreinstellung helfen',
  createPlugin: 'Lassen Sie den Agenten ein Plugin erstellen',
  createPluginDescription: 'Wechseln Sie in den Erstellermodus und erstellen Sie Ihr eigenes DSH-Plugin',
  createPluginChecking: 'Prüfen, ob der Creator-Modus verfügbar ist',
  createPluginUnavailable: 'Vorübergehend nicht verfügbar. Öffnen Sie dieses Menü erneut, um es erneut zu versuchen',
  createPluginMissing: 'Der Creator-Modus ist in dieser Konfiguration nicht enthalten',
  creatorStarterPrompt: 'Hilf mir, ein kleines Plugin zu erstellen. Frag mich, was es tun soll, und baue, montiere und teste es dann.',
  enableDevToolsToSetDefault: 'Aktivieren Sie Coding-Tools in den allgemeinen Einstellungen, um einen Standard auszuwählen',
  enableDevToolsToCreate: 'Aktivieren Sie Coding-Tools in den allgemeinen Einstellungen, um den Erstellermodus zu starten',
  manualNew: 'Neue Voreinstellung',
  manualNewTitle: 'Neue Agentenvoreinstellung',
  manualEditTitle: 'Agentenvoreinstellung bearbeiten',
  manualBase: 'Basisvoreinstellung',
  manualId: 'Id',
  manualName: 'Name',
  manualDescription: 'Beschreibung',
  manualPersona: 'Persona (Richtlinien-Suffix)',
  manualPersonaHint: 'Das gemeinsame System-Prompt-Präfix wird unverändert übernommen; nur dieses Suffix gehört Ihnen.',
  manualCreate: 'Erstellen',
  manualSave: 'Speichern',
  manualCancel: 'Abbrechen',
  manualEdit: 'Bearbeiten',
  manualDelete: 'Löschen',
  manualDeleteTitle: 'Voreinstellung löschen',
  manualDeleteConfirm: '„{name}“ löschen? Bereits erstellte Sitzungen behalten ihre Zusammensetzung.',
  manualProtected: 'Mitgelieferte Voreinstellung — bitte im Profil bearbeiten, nicht hier',
  manualUnavailable: 'Manuelle Erstellung ist auf diesem Host nicht verfügbar.',
  manualErrorId: 'Eine ID im kebab-case ist erforderlich ([a-z0-9]+(-[a-z0-9]+)*).',
  manualErrorName: 'Ein Name ist erforderlich.',
  manualErrorPersona: 'Eine Persona ist erforderlich.',
  manualErrorBase: 'Wählen Sie eine Basisvoreinstellung.',
  manualCreateFailed: 'Erstellen fehlgeschlagen: {reason}',
  manualUpdateFailed: 'Speichern fehlgeschlagen: {reason}',
  manualDeleteFailed: 'Löschen fehlgeschlagen: {reason}',
  manualDetailFailed: 'Voreinstellung konnte nicht geladen werden: {reason}',

} satisfies Record<keyof typeof en, string>

/** Russian dictionary, checked against the English keys. */
export const ru = {
  ...guideRu,
  builtInGroup: 'Встроенный', customGroup: 'Пользовательский',
  sectionIntro: 'Выбирайте инструменты агента и то, как они работают. Используйте стандартный режим для повседневных задач или режим Creator, чтобы расширить возможности DSH.',

  seatHint: 'Выберите предустановку агента для вашей новой задачи',
  headerHint: 'Предварительная настройка агента, выбранная при запуске этой задачи',
  nav: 'Настройки агента',

  setDefault: 'Установить в качестве новой задачи по умолчанию',
  view: 'Посмотреть конфигурацию',

  presetStandardName: 'Стандартный режим',
  presetStandardDescription:
    'Работайте с кодом, файлами и информацией. Подходит для большинства задач, с поиском, редактированием, командами терминала и другими инструментами, доступными по мере необходимости.',
  presetPtcName: 'Режим PTC',
  presetPtcDescription:
    'Включает все возможности стандартного режима. Лучше подходит для задач, которые вызывают инструменты в пакетном режиме, а затем фильтруют, организуют, дедуплицируют, подсчитывают или суммируют результаты.',
  presetMinimalName: 'Минимальный режим',
  presetMinimalDescription:
    'Агент использует терминал и чтение изображений со сжатием контекста. Полезно для тестирования и сравнения его базовой производительности.',
  presetCordisName: 'Режим автора',
  presetCordisDescription:
    'Настройте DSH через разговор. Позвольте агенту писать плагины, которые добавляют функции или пользовательский интерфейс, или комбинируйте инструменты и подсказки для создания собственного режима.',

  inUse: 'Новая задача по умолчанию',

  noDescription: 'Нет описания.',
  brokenBadge: 'Не удалось загрузить',

  switchRefused: 'Не удалось переключиться на {name}: {reason}',
  standardUnavailable: 'Стандартный режим недоступен. Восстановите его или выберите другой доступный режим.',
  agentSwitchIdle: 'Переключение агента доступно, когда сеанс неактивен',

  close: 'Закрыть',

  creatorDraft: 'Позвольте агенту помочь мне создать пресет',
  createPlugin: 'Позвольте агенту создать плагин',
  createPluginDescription: 'Войдите в режим Creator и создайте свой собственный плагин DSH.',
  createPluginChecking: 'Проверка доступности режима Creator',
  createPluginUnavailable: 'Временно недоступен. Откройте это меню еще раз, чтобы повторить попытку.',
  createPluginMissing: 'Режим Creator не включен в эту конфигурацию.',
  creatorStarterPrompt: 'Помоги мне создать небольшой плагин. Спроси, что он должен делать, затем создай, собери, подключи и проверь его.',
  enableDevToolsToSetDefault: 'Включите инструменты разработки в общих настройках, чтобы выбрать значение по умолчанию',
  enableDevToolsToCreate: 'Включите инструменты разработки в общих настройках, чтобы запустить режим Creator',
  manualNew: 'Новый пресет',
  manualNewTitle: 'Новый пресет агента',
  manualEditTitle: 'Редактировать пресет агента',
  manualBase: 'Базовый пресет',
  manualId: 'Id',
  manualName: 'Имя',
  manualDescription: 'Описание',
  manualPersona: 'Персона (суффикс правил)',
  manualPersonaHint: 'Общий префикс системного промпта наследуется без изменений; вам принадлежит только этот суффикс.',
  manualCreate: 'Создать',
  manualSave: 'Сохранить',
  manualCancel: 'Отмена',
  manualEdit: 'Изменить',
  manualDelete: 'Удалить',
  manualDeleteTitle: 'Удалить пресет',
  manualDeleteConfirm: 'Удалить «{name}»? Уже созданные сеансы сохранят свой состав.',
  manualProtected: 'Встроенный пресет — редактируйте его в профиле, а не здесь',
  manualUnavailable: 'Ручное создание недоступно на этом хосте.',
  manualErrorId: 'Требуется идентификатор в формате kebab-case ([a-z0-9]+(-[a-z0-9]+)*).',
  manualErrorName: 'Требуется имя.',
  manualErrorPersona: 'Требуется персона.',
  manualErrorBase: 'Выберите базовый пресет.',
  manualCreateFailed: 'Не удалось создать: {reason}',
  manualUpdateFailed: 'Не удалось сохранить: {reason}',
  manualDeleteFailed: 'Не удалось удалить: {reason}',
  manualDetailFailed: 'Не удалось загрузить пресет: {reason}',

} satisfies Record<keyof typeof en, string>

/** Portuguese dictionary, checked against the English keys. */
export const pt = {
  ...guidePt,
  builtInGroup: 'Integrado', customGroup: 'Personalizado',
  sectionIntro: 'Escolha as ferramentas do agente e como funciona. Use o modo Padrão para tarefas diárias ou o modo Criador para adicionar recursos ao DSH.',

  seatHint: 'Escolha a predefinição de agente para sua nova tarefa',
  headerHint: 'A predefinição do agente escolhida quando esta tarefa foi iniciada',
  nav: 'Predefinições de agente',

  setDefault: 'Definir como nova tarefa padrão',
  view: 'Ver configuração',

  presetStandardName: 'Modo padrão',
  presetStandardDescription:
    'Trabalhe com código, arquivos e informações. Adequado para a maioria das tarefas, com pesquisa, edição, comandos de terminal e outras ferramentas disponíveis conforme necessário.',
  presetPtcName: 'modo PTC',
  presetPtcDescription:
    'Inclui todos os recursos do modo Padrão. Mais adequado para tarefas que chamam ferramentas em lotes e depois filtram, organizam, desduplicam, contam ou resumem os resultados.',
  presetMinimalName: 'Modo mínimo',
  presetMinimalDescription:
    'O agente utiliza terminal e leitura de imagens, com compactação de contexto. Útil para testar e comparar seu desempenho básico.',
  presetCordisName: 'Modo criador',
  presetCordisDescription:
    'Personalize DSH por meio de conversa. Deixe o agente escrever plug-ins que adicionem recursos ou UI, ou combine ferramentas e prompts para criar seu próprio modo.',

  inUse: 'Novo padrão de tarefa',

  noDescription: 'Nenhuma descrição.',
  brokenBadge: 'Falha ao carregar',

  switchRefused: 'Não foi possível mudar para {name}: {reason}',
  standardUnavailable: 'O modo padrão não está disponível. Restaure-o ou escolha outro modo disponível.',
  agentSwitchIdle: 'A troca de agente fica disponível quando a sessão está ociosa',

  close: 'Fechar',

  creatorDraft: 'Deixe o agente me ajudar a criar uma predefinição',
  createPlugin: 'Deixe o agente criar um plugin',
  createPluginDescription: 'Entre no modo Criador e crie seu próprio plug-in DSH',
  createPluginChecking: 'Verificando se o modo Criador está disponível',
  createPluginUnavailable: 'Temporariamente indisponível. Reabra este menu para tentar novamente',
  createPluginMissing: 'O modo criador não está incluído nesta configuração',
  creatorStarterPrompt: 'Ajude-me a criar um pequeno plugin. Pergunte o que ele deve fazer e depois crie, compile, monte e teste.',
  enableDevToolsToSetDefault: 'Ative as ferramentas de código nas configurações gerais para escolher um padrão',
  enableDevToolsToCreate: 'Ative as ferramentas de código nas configurações gerais para iniciar o modo Criador',
  manualNew: 'Nova predefinição',
  manualNewTitle: 'Nova predefinição de agente',
  manualEditTitle: 'Editar predefinição de agente',
  manualBase: 'Predefinição base',
  manualId: 'Id',
  manualName: 'Nome',
  manualDescription: 'Descrição',
  manualPersona: 'Persona (sufixo de diretriz)',
  manualPersonaHint: 'O prefixo compartilhado do prompt do sistema é herdado sem alterações; apenas este sufixo é seu.',
  manualCreate: 'Criar',
  manualSave: 'Salvar',
  manualCancel: 'Cancelar',
  manualEdit: 'Editar',
  manualDelete: 'Excluir',
  manualDeleteTitle: 'Excluir predefinição',
  manualDeleteConfirm: 'Excluir “{name}”? As sessões já criadas mantêm sua composição.',
  manualProtected: 'Predefinição integrada — edite no perfil, não aqui',
  manualUnavailable: 'A criação manual está indisponível neste host.',
  manualErrorId: 'É necessário um id em kebab-case ([a-z0-9]+(-[a-z0-9]+)*).',
  manualErrorName: 'Um nome é obrigatório.',
  manualErrorPersona: 'Uma persona é obrigatória.',
  manualErrorBase: 'Escolha uma predefinição base.',
  manualCreateFailed: 'Não foi possível criar: {reason}',
  manualUpdateFailed: 'Não foi possível salvar: {reason}',
  manualDeleteFailed: 'Não foi possível excluir: {reason}',
  manualDetailFailed: 'Não foi possível carregar a predefinição: {reason}',

} satisfies Record<keyof typeof en, string>
