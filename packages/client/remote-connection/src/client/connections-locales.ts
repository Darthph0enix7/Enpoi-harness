/** Copy for the Paired devices panel, translated for every shipped locale. */
export const en = {
  title: 'Paired devices',
  description: 'Pair another device by showing a single-use code. The other device must confirm before any access is granted.',
  thisDevice: 'This device',
  endpoints: 'Advertised addresses',
  createInvite: 'Create pairing code',
  inviteLabel: 'Pairing code',
  inviteExpires: 'Expires at {time} · single use',
  joinTitle: 'Join with a code',
  joinPlaceholder: 'enpoi-pair:v1:…',
  join: 'Join',
  pending: 'Requests waiting for you',
  pendingDetail: '{name} · fingerprint {fingerprint}',
  accept: 'Accept',
  deny: 'Deny',
  paired: 'Paired devices',
  pairDetail: '{alias} · fingerprint {fingerprint}',
  noPairs: 'No devices are paired yet.',
  noPending: 'No requests are waiting.',
  remove: 'Remove',
  rename: 'Rename',
  renamePrompt: 'New name for this device',
  rekey: 'Re-key',
  rekeyHint: 'Rotates the shared key and notifies the peer.',
  loading: 'Loading paired devices…',
  failed: 'Could not load paired devices.',
  lastSeen: 'Last seen {time}',
  neverSeen: 'Never seen',
  dismiss: 'Dismiss',
  codeCopied: 'Pairing code ready.',
}

/** Key authority for the panel. */
export type ConnectionsLocaleKey = keyof typeof en

export const zh: Record<ConnectionsLocaleKey, string> = {
  ...en,
  title: '已配对设备',
  description: '出示一次性配对码来配对另一台设备。在授予任何访问权限之前，对方设备必须确认。',
  thisDevice: '本设备',
  endpoints: '对外公布的地址',
  createInvite: '生成配对码',
  inviteLabel: '配对码',
  inviteExpires: '{time} 过期 · 仅可使用一次',
  joinTitle: '使用配对码加入',
  joinPlaceholder: 'enpoi-pair:v1:…',
  join: '加入',
  pending: '等待您确认的请求',
  pendingDetail: '{name} · 指纹 {fingerprint}',
  accept: '接受',
  deny: '拒绝',
  paired: '已配对设备',
  pairDetail: '{alias} · 指纹 {fingerprint}',
  noPairs: '尚未配对任何设备。',
  noPending: '没有等待中的请求。',
  remove: '移除',
  rename: '重命名',
  renamePrompt: '此设备的新名称',
  rekey: '重新生成密钥',
  rekeyHint: '轮换共享密钥并通知对方。',
  loading: '正在加载已配对设备…',
  failed: '无法加载已配对设备。',
  lastSeen: '最近出现 {time}',
  neverSeen: '从未出现',
  dismiss: '关闭',
  codeCopied: '配对码已生成。',
}

export const ja: Record<ConnectionsLocaleKey, string> = {
  ...en,
  title: 'ペアリング済みデバイス',
  description: '1回限りのコードで別のデバイスをペアリングします。アクセスを許可する前に相手側の確認が必要です。',
  thisDevice: 'このデバイス', endpoints: '公開アドレス', createInvite: 'ペアリングコードを作成',
  inviteLabel: 'ペアリングコード', inviteExpires: '{time} に期限切れ · 1回限り',
  joinTitle: 'コードで参加', join: '参加', pending: '確認待ちのリクエスト',
  accept: '承認', deny: '拒否', paired: 'ペアリング済み', remove: '削除', rename: '名前を変更',
  rekey: 'キーを更新', loading: '読み込み中…', failed: '読み込めませんでした。', dismiss: '閉じる',
}

export const es: Record<ConnectionsLocaleKey, string> = {
  ...en,
  title: 'Dispositivos emparejados',
  description: 'Empareja otro dispositivo con un código de un solo uso. El otro dispositivo debe confirmar antes de conceder acceso.',
  thisDevice: 'Este dispositivo', endpoints: 'Direcciones anunciadas', createInvite: 'Crear código de emparejamiento',
  inviteLabel: 'Código de emparejamiento', inviteExpires: 'Caduca a las {time} · un solo uso',
  joinTitle: 'Unirse con un código', join: 'Unirse', pending: 'Solicitudes pendientes',
  accept: 'Aceptar', deny: 'Rechazar', paired: 'Dispositivos emparejados', remove: 'Quitar', rename: 'Renombrar',
  rekey: 'Rotar clave', loading: 'Cargando…', failed: 'No se pudo cargar.', dismiss: 'Cerrar',
}

export const fr: Record<ConnectionsLocaleKey, string> = {
  ...en,
  title: 'Appareils appairés',
  description: 'Appairez un autre appareil avec un code à usage unique. L’autre appareil doit confirmer avant tout accès.',
  thisDevice: 'Cet appareil', endpoints: 'Adresses annoncées', createInvite: 'Créer un code d’appairage',
  inviteLabel: 'Code d’appairage', inviteExpires: 'Expire à {time} · usage unique',
  joinTitle: 'Rejoindre avec un code', join: 'Rejoindre', pending: 'Demandes en attente',
  accept: 'Accepter', deny: 'Refuser', paired: 'Appareils appairés', remove: 'Retirer', rename: 'Renommer',
  rekey: 'Renouveler la clé', loading: 'Chargement…', failed: 'Impossible de charger.', dismiss: 'Fermer',
}

export const de: Record<ConnectionsLocaleKey, string> = {
  ...en,
  title: 'Gekoppelte Geräte',
  description: 'Koppeln Sie ein weiteres Gerät mit einem Einmalcode. Das andere Gerät muss bestätigen, bevor Zugriff gewährt wird.',
  thisDevice: 'Dieses Gerät', endpoints: 'Angekündigte Adressen', createInvite: 'Kopplungscode erstellen',
  inviteLabel: 'Kopplungscode', inviteExpires: 'Läuft um {time} ab · einmalig',
  joinTitle: 'Mit Code beitreten', join: 'Beitreten', pending: 'Wartende Anfragen',
  accept: 'Annehmen', deny: 'Ablehnen', paired: 'Gekoppelte Geräte', remove: 'Entfernen', rename: 'Umbenennen',
  rekey: 'Schlüssel erneuern', loading: 'Wird geladen…', failed: 'Laden fehlgeschlagen.', dismiss: 'Schließen',
}

export const ru: Record<ConnectionsLocaleKey, string> = {
  ...en,
  title: 'Сопряжённые устройства',
  description: 'Сопрягите другое устройство одноразовым кодом. Перед предоставлением доступа устройство должно подтвердить.',
  thisDevice: 'Это устройство', endpoints: 'Объявленные адреса', createInvite: 'Создать код сопряжения',
  inviteLabel: 'Код сопряжения', inviteExpires: 'Истекает в {time} · одноразовый',
  joinTitle: 'Присоединиться по коду', join: 'Присоединиться', pending: 'Ожидающие запросы',
  accept: 'Принять', deny: 'Отклонить', paired: 'Сопряжённые устройства', remove: 'Удалить', rename: 'Переименовать',
  rekey: 'Сменить ключ', loading: 'Загрузка…', failed: 'Не удалось загрузить.', dismiss: 'Закрыть',
}

export const pt: Record<ConnectionsLocaleKey, string> = {
  ...en,
  title: 'Dispositivos emparelhados',
  description: 'Emparelhe outro dispositivo com um código de uso único. O outro dispositivo deve confirmar antes de conceder acesso.',
  thisDevice: 'Este dispositivo', endpoints: 'Endereços anunciados', createInvite: 'Criar código de emparelhamento',
  inviteLabel: 'Código de emparelhamento', inviteExpires: 'Expira às {time} · uso único',
  joinTitle: 'Entrar com um código', join: 'Entrar', pending: 'Pedidos pendentes',
  accept: 'Aceitar', deny: 'Recusar', paired: 'Dispositivos emparelhados', remove: 'Remover', rename: 'Renomear',
  rekey: 'Rodar chave', loading: 'Carregando…', failed: 'Não foi possível carregar.', dismiss: 'Fechar',
}
