/** `approval` namespace dictionaries. */

/** Simplified Chinese dictionary and key-set source of truth. */
export const zh = {
  waiting: '等待审批',
  'detail.aria': '审批详情',
  escalation: '工具 {toolName} 请求越权执行',
  reject: '拒绝',
  allow: '允许',
  allowOnce: '允许一次',
  allowAlways: '始终允许',
  allowAll: '全部允许 {label}',
  recommendation: '建议',
  recommendationHint: '仅供参考：模型建议 {suggestion}，不会自动执行。',
  submit: '提交',
  freeText: '其他答案…',
  question: '问题',
} satisfies Record<string, string>

/** Approval dictionary key union. */
export type ApprovalKey = keyof typeof zh

/** English dictionary, checked against the Chinese key set. */
export const en = {
  waiting: 'Waiting for approval',
  'detail.aria': 'Approval details',
  escalation: 'Tool {toolName} requests privileged execution',
  reject: 'Reject',
  allow: 'Allow',
  allowOnce: 'Allow once',
  allowAlways: 'Always allow',
  allowAll: 'Allow all {label}',
  recommendation: 'Recommendation',
  recommendationHint: 'Advisory only: the model suggests {suggestion} — it is never applied automatically.',
  submit: 'Submit',
  freeText: 'Type an answer…',
  question: 'Question',
} satisfies Record<ApprovalKey, string>

/** Japanese copy, checked against the English keys. */
export const ja = {
  'waiting': '承認待ち',
  'detail.aria': '承認の詳細',
  'escalation': 'ツール {toolName} が特権実行を要求しています',
  'reject': '拒否',
  'allow': '許可',
  'allowOnce': '1 回だけ許可',
  'allowAlways': '常に許可',
  'allowAll': '{label} をすべて許可',
  'recommendation': '推奨',
  'recommendationHint': '参考のみ: モデルは {suggestion} を推奨しています（自動適用はされません）。',
  submit: '送信',
  freeText: '回答を入力…',
  question: '質問',
} satisfies Record<keyof typeof en, string>

/** Spanish dictionary, checked against the English keys. */
export const es = {
  waiting: 'Esperando aprobación',
  'detail.aria': 'Detalles de aprobación',
  escalation: 'La herramienta {toolName} solicita ejecución privilegiada',
  reject: 'Rechazar',
  allow: 'Permitir',
  allowOnce: 'permitir una vez',
  allowAlways: 'Permitir siempre',
  allowAll: 'Permitir todo {label}',
  recommendation: 'Recomendación',
  recommendationHint: 'Solo informativo: el modelo sugiere {suggestion}; nunca se aplica automáticamente.',
  submit: 'Enviar',
  freeText: 'Escribe una respuesta…',
  question: 'Pregunta',
} satisfies Record<keyof typeof en, string>

/** French dictionary, checked against the English keys. */
export const fr = {
  waiting: "En attente d'approbation",
  'detail.aria': "Détails de l'approbation",
  escalation: "L'outil {toolName} demande une exécution privilégiée",
  reject: 'Rejeter',
  allow: 'Autoriser',
  allowOnce: 'Autoriser une fois',
  allowAlways: 'Toujours autoriser',
  allowAll: 'Tout autoriser {label}',
  recommendation: 'Recommandation',
  recommendationHint: "À titre indicatif uniquement : le modèle suggère {suggestion} — ce n'est jamais appliqué automatiquement.",
  submit: 'Envoyer',
  freeText: 'Saisir une réponse…',
  question: 'Question',
} satisfies Record<keyof typeof en, string>

/** German dictionary, checked against the English keys. */
export const de = {
  waiting: 'Warten auf Genehmigung',
  'detail.aria': 'Einzelheiten zur Genehmigung',
  escalation: 'Tool {toolName} fordert privilegierte Ausführung an',
  reject: 'Ablehnen',
  allow: 'Erlauben',
  allowOnce: 'Einmal zulassen',
  allowAlways: 'Immer zulassen',
  allowAll: 'Alle {label} zulassen',
  recommendation: 'Empfehlung',
  recommendationHint: 'Nur als Hinweis: Das Modell schlägt {suggestion} vor — dies wird niemals automatisch angewendet.',
  submit: 'Senden',
  freeText: 'Antwort eingeben…',
  question: 'Frage',
} satisfies Record<keyof typeof en, string>

/** Russian dictionary, checked against the English keys. */
export const ru = {
  waiting: 'Ожидание одобрения',
  'detail.aria': 'Детали утверждения',
  escalation: 'Инструмент {toolName} запрашивает привилегированное выполнение',
  reject: 'Отклонить',
  allow: 'Разрешить',
  allowOnce: 'Разрешить один раз',
  allowAlways: 'Всегда разрешать',
  allowAll: 'Разрешить все {label}',
  recommendation: 'Рекомендация',
  recommendationHint: 'Только для справки: модель предлагает {suggestion} — автоматически не применяется.',
  submit: 'Отправить',
  freeText: 'Введите ответ…',
  question: 'Вопрос',
} satisfies Record<keyof typeof en, string>

/** Portuguese dictionary, checked against the English keys. */
export const pt = {
  waiting: 'Aguardando aprovação',
  'detail.aria': 'Detalhes de aprovação',
  escalation: 'A ferramenta {toolName} solicita execução privilegiada',
  reject: 'Rejeitar',
  allow: 'Permitir',
  allowOnce: 'Permitir uma vez',
  allowAlways: 'Sempre permitir',
  allowAll: 'Permitir tudo {label}',
  recommendation: 'Recomendação',
  recommendationHint: 'Apenas consultivo: o modelo sugere {suggestion} — nunca é aplicado automaticamente.',
  submit: 'Enviar',
  freeText: 'Digite uma resposta…',
  question: 'Pergunta',
} satisfies Record<keyof typeof en, string>
