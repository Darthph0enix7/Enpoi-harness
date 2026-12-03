/** Copy for the More menu rows: navigation actions, and Creator draft prompts per region. */
export const en = {
  'pinTooltip': 'Pin to left sidebar',
  'pin': 'Pin {name} to sidebar',
  install: 'Browse other plugins',
  create: 'Create your plugin',
  'createPrompt.sidebar': 'Help me create a small plugin: a left sidebar entry. Ask me what it should do, then scaffold, build, mount and test it.',
  'createPrompt.conversation': 'Help me create a small plugin: a conversation view. Ask me what it should do, then scaffold, build, mount and test it.',
  'createPrompt.rightbar': 'Help me create a small plugin: a right sidebar entry. Ask me what it should do, then scaffold, build, mount and test it.',
} as const

/** Chinese counterpart of the entry-customization dictionary. */
export const zh: Record<keyof typeof en, string> = {
  'pinTooltip': '固定到左侧栏',
  'pin': '将{name}固定到侧边栏',
  install: '浏览更多插件',
  create: '创建你的插件',
  'createPrompt.sidebar': '帮我创建一个小插件：一个左侧栏入口。请先问我它应该做什么，然后搭建、构建、挂载并测试它。',
  'createPrompt.conversation': '帮我创建一个小插件：一个会话视图。请先问我它应该做什么，然后搭建、构建、挂载并测试它。',
  'createPrompt.rightbar': '帮我创建一个小插件：一个右侧栏入口。请先问我它应该做什么，然后搭建、构建、挂载并测试它。',
}

/** Japanese copy, checked against the English keys. */
export const ja = {
  'pinTooltip': '左サイドバーに固定',
  'pin': '{name}をサイドバーに固定',
  'install': '他のプラグインを探す',
  'create': 'プラグインを作成',
  'createPrompt.sidebar': '小さなプラグイン（左サイドバーのエントリ）を作成してください。まず何をするべきか私に質問し、その後スキャフォールド、ビルド、マウント、テストまで行ってください。',
  'createPrompt.conversation': '小さなプラグイン（会話ビュー）を作成してください。まず何をするべきか私に質問し、その後スキャフォールド、ビルド、マウント、テストまで行ってください。',
  'createPrompt.rightbar': '小さなプラグイン（右サイドバーのエントリ）を作成してください。まず何をするべきか私に質問し、その後スキャフォールド、ビルド、マウント、テストまで行ってください。',
} satisfies Record<keyof typeof en, string>

/** Spanish dictionary, checked against the English keys. */
export const es = {
  'pinTooltip': 'Fijar a la barra lateral izquierda',
  'pin': 'Fijar {name} en la barra lateral',
  install: 'Explorar otros complementos',
  create: 'Crea tu complemento',
  'createPrompt.sidebar': 'Ayúdame a crear un complemento pequeño: una entrada en la barra lateral izquierda. Pregúntame qué debe hacer y luego créalo, compílalo, móntalo y pruébalo.',
  'createPrompt.conversation': 'Ayúdame a crear un complemento pequeño: una vista de conversación. Pregúntame qué debe hacer y luego créalo, compílalo, móntalo y pruébalo.',
  'createPrompt.rightbar': 'Ayúdame a crear un complemento pequeño: una entrada en la barra lateral derecha. Pregúntame qué debe hacer y luego créalo, compílalo, móntalo y pruébalo.',
} satisfies Record<keyof typeof en, string>

/** French dictionary, checked against the English keys. */
export const fr = {
  'pinTooltip': 'Épingler sur la barre latérale gauche',
  'pin': 'Épingler {name} à la barre latérale',
  install: "Parcourir d'autres plugins",
  create: 'Créez votre plugin',
  'createPrompt.sidebar': 'Aide-moi à créer un petit plugin : une entrée dans la barre latérale gauche. Demande-moi ce qu’il doit faire, puis génère, compile, monte et teste-le.',
  'createPrompt.conversation': 'Aide-moi à créer un petit plugin : une vue de conversation. Demande-moi ce qu’il doit faire, puis génère, compile, monte et teste-le.',
  'createPrompt.rightbar': 'Aide-moi à créer un petit plugin : une entrée dans la barre latérale droite. Demande-moi ce qu’il doit faire, puis génère, compile, monte et teste-le.',
} satisfies Record<keyof typeof en, string>

/** German dictionary, checked against the English keys. */
export const de = {
  'pinTooltip': 'An die linke Seitenleiste anpinnen',
  'pin': '{name} an der Seitenleiste anheften',
  install: 'Durchsuchen Sie andere Plugins',
  create: 'Erstellen Sie Ihr Plugin',
  'createPrompt.sidebar': 'Hilf mir, ein kleines Plugin zu erstellen: ein Eintrag in der linken Seitenleiste. Frag mich, was es tun soll, und baue, montiere und teste es dann.',
  'createPrompt.conversation': 'Hilf mir, ein kleines Plugin zu erstellen: eine Konversationsansicht. Frag mich, was es tun soll, und baue, montiere und teste es dann.',
  'createPrompt.rightbar': 'Hilf mir, ein kleines Plugin zu erstellen: ein Eintrag in der rechten Seitenleiste. Frag mich, was es tun soll, und baue, montiere und teste es dann.',
} satisfies Record<keyof typeof en, string>

/** Russian dictionary, checked against the English keys. */
export const ru = {
  'pinTooltip': 'Закрепить на левой боковой панели',
  'pin': 'Закрепить {name} на боковой панели',
  install: 'Просмотрите другие плагины',
  create: 'Создайте свой плагин',
  'createPrompt.sidebar': 'Помоги мне создать небольшой плагин: запись на левой боковой панели. Спроси, что он должен делать, затем создай, собери, подключи и проверь его.',
  'createPrompt.conversation': 'Помоги мне создать небольшой плагин: представление диалога. Спроси, что он должен делать, затем создай, собери, подключи и проверь его.',
  'createPrompt.rightbar': 'Помоги мне создать небольшой плагин: запись на правой боковой панели. Спроси, что он должен делать, затем создай, собери, подключи и проверь его.',
} satisfies Record<keyof typeof en, string>

/** Portuguese dictionary, checked against the English keys. */
export const pt = {
  'pinTooltip': 'Fixar na barra lateral esquerda',
  'pin': 'Fixar {name} na barra lateral',
  install: 'Procure outros plug-ins',
  create: 'Crie seu plug-in',
  'createPrompt.sidebar': 'Ajude-me a criar um pequeno plugin: uma entrada na barra lateral esquerda. Pergunte o que ele deve fazer e depois crie, compile, monte e teste.',
  'createPrompt.conversation': 'Ajude-me a criar um pequeno plugin: uma visualização de conversa. Pergunte o que ele deve fazer e depois crie, compile, monte e teste.',
  'createPrompt.rightbar': 'Ajude-me a criar um pequeno plugin: uma entrada na barra lateral direita. Pergunte o que ele deve fazer e depois crie, compile, monte e teste.',
} satisfies Record<keyof typeof en, string>
