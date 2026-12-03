/** Copy for the More menu rows: navigation actions, and Creator draft prompts per region. */
export const en = {
  'pinTooltip': 'Pin to left sidebar',
  'pin': 'Pin {name} to sidebar',
  install: 'Browse other plugins',
  create: 'Create your plugin',
  'createPrompt.sidebar': 'Create a new left-sidebar plugin that ',
  'createPrompt.conversation': 'Create a new conversation-view plugin that ',
  'createPrompt.rightbar': 'Create a new right-sidebar plugin that ',
  'createPrompt.plugin': 'Create a new plugin that ',
  'command.plugin.label': 'Create a plugin',
  'command.plugin.description': 'Switch to Creator and start a new plugin request',
} as const

/** Chinese counterpart of the entry-customization dictionary. */
export const zh: Record<keyof typeof en, string> = {
  'pinTooltip': '固定到左侧栏',
  'pin': '将{name}固定到侧边栏',
  install: '浏览更多插件',
  create: '创建你的插件',
  'createPrompt.sidebar': '创建一个新的左侧栏插件：',
  'createPrompt.conversation': '创建一个新的会话视图插件：',
  'createPrompt.rightbar': '创建一个新的右侧栏插件：',
  'createPrompt.plugin': '创建一个新插件：',
  'command.plugin.label': '创建插件',
  'command.plugin.description': '切换到创造模式并开始新的插件请求',
} satisfies Record<keyof typeof en, string>

/** Japanese copy, checked against the English keys. */
export const ja = {
  'pinTooltip': '左サイドバーに固定',
  'pin': '{name}をサイドバーに固定',
  install: '他のプラグインを探す',
  create: 'プラグインを作成',
  'createPrompt.sidebar': '新しい左サイドバープラグインを作成してください：',
  'createPrompt.conversation': '新しい会話ビュープラグインを作成してください：',
  'createPrompt.rightbar': '新しい右サイドバープラグインを作成してください：',
  'createPrompt.plugin': '新しいプラグインを作成してください：',
  'command.plugin.label': 'プラグインを作成',
  'command.plugin.description': 'クリエイターモードに切り替えて新しいプラグインの依頼を開始',
} satisfies Record<keyof typeof en, string>

/** Spanish dictionary, checked against the English keys. */
export const es = {
  'pinTooltip': 'Fijar a la barra lateral izquierda',
  'pin': 'Fijar {name} en la barra lateral',
  install: 'Explorar otros complementos',
  create: 'Crea tu complemento',
  'createPrompt.sidebar': 'Crea un nuevo complemento de barra lateral izquierda que ',
  'createPrompt.conversation': 'Crea un nuevo complemento de vista de conversación que ',
  'createPrompt.rightbar': 'Crea un nuevo complemento de barra lateral derecha que ',
  'createPrompt.plugin': 'Crea un nuevo complemento que ',
  'command.plugin.label': 'Crear un complemento',
  'command.plugin.description': 'Cambia al modo Creador e inicia una nueva solicitud de complemento',
} satisfies Record<keyof typeof en, string>

/** French dictionary, checked against the English keys. */
export const fr = {
  'pinTooltip': 'Épingler sur la barre latérale gauche',
  'pin': 'Épingler {name} à la barre latérale',
  install: "Parcourir d'autres plugins",
  create: 'Créez votre plugin',
  'createPrompt.sidebar': 'Crée un nouveau plugin de barre latérale gauche qui ',
  'createPrompt.conversation': 'Crée un nouveau plugin de vue de conversation qui ',
  'createPrompt.rightbar': 'Crée un nouveau plugin de barre latérale droite qui ',
  'createPrompt.plugin': 'Crée un nouveau plugin qui ',
  'command.plugin.label': 'Créer un plugin',
  'command.plugin.description': 'Passe en mode Créateur et démarre une nouvelle demande de plugin',
} satisfies Record<keyof typeof en, string>

/** German dictionary, checked against the English keys. */
export const de = {
  'pinTooltip': 'An die linke Seitenleiste anpinnen',
  'pin': '{name} an der Seitenleiste anheften',
  install: 'Durchsuchen Sie andere Plugins',
  create: 'Erstellen Sie Ihr Plugin',
  'createPrompt.sidebar': 'Erstelle ein neues Plugin für die linke Seitenleiste, das ',
  'createPrompt.conversation': 'Erstelle ein neues Plugin für die Konversationsansicht, das ',
  'createPrompt.rightbar': 'Erstelle ein neues Plugin für die rechte Seitenleiste, das ',
  'createPrompt.plugin': 'Erstelle ein neues Plugin, das ',
  'command.plugin.label': 'Plugin erstellen',
  'command.plugin.description': 'Wechsle in den Erstellermodus und beginne eine neue Plugin-Anfrage',
} satisfies Record<keyof typeof en, string>

/** Russian dictionary, checked against the English keys. */
export const ru = {
  'pinTooltip': 'Закрепить на левой боковой панели',
  'pin': 'Закрепить {name} на боковой панели',
  install: 'Просмотрите другие плагины',
  create: 'Создайте свой плагин',
  'createPrompt.sidebar': 'Создай новый плагин для левой боковой панели, который ',
  'createPrompt.conversation': 'Создай новый плагин вида диалога, который ',
  'createPrompt.rightbar': 'Создай новый плагин для правой боковой панели, который ',
  'createPrompt.plugin': 'Создай новый плагин, который ',
  'command.plugin.label': 'Создать плагин',
  'command.plugin.description': 'Переключиться в режим создателя и начать новый запрос плагина',
} satisfies Record<keyof typeof en, string>

/** Portuguese dictionary, checked against the English keys. */
export const pt = {
  'pinTooltip': 'Fixar na barra lateral esquerda',
  'pin': 'Fixar {name} na barra lateral',
  install: 'Procure outros plug-ins',
  create: 'Crie seu plug-in',
  'createPrompt.sidebar': 'Crie um novo plugin de barra lateral esquerda que ',
  'createPrompt.conversation': 'Crie um novo plugin de visualização de conversa que ',
  'createPrompt.rightbar': 'Crie um novo plugin de barra lateral direita que ',
  'createPrompt.plugin': 'Crie um novo plugin que ',
  'command.plugin.label': 'Criar um plugin',
  'command.plugin.description': 'Mude para o modo Criador e inicie uma nova solicitação de plugin',
} satisfies Record<keyof typeof en, string>
