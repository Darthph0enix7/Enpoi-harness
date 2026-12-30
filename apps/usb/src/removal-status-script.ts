/** Inline page script: polls the in-memory status route and shows a banner. */
export const REMOVAL_STATUS_SCRIPT = `(() => {
  const texts = {"en": {"removed": "The USB stick was removed. This page can be closed.", "canRemove": "The stick can be removed. This page can be closed.", "ended": "The program ended. This page can be closed.", "endedUnsaved": "The program ended. Some chats could not be saved. This page can be closed."}, "zh": {"removed": "USB 棒已被移除。可以关闭此页面。", "canRemove": "现在可以移除 USB 棒。可以关闭此页面。", "ended": "程序已结束。可以关闭此页面。", "endedUnsaved": "程序已结束。部分聊天未能保存。可以关闭此页面。"}, "ja": {"removed": "USB スティックが取り外されました。このページは閉じられます。", "canRemove": "スティックを取り外せます。このページは閉じられます。", "ended": "プログラムは終了しました。このページは閉じられます。", "endedUnsaved": "プログラムは終了しました。一部のチャットを保存できませんでした。このページは閉じられます。"}, "es": {"removed": "Se quitó la memoria USB. Esta página se puede cerrar.", "canRemove": "Ya se puede quitar la memoria. Esta página se puede cerrar.", "ended": "El programa terminó. Esta página se puede cerrar.", "endedUnsaved": "El programa terminó. Algunos chats no se pudieron guardar. Esta página se puede cerrar."}, "fr": {"removed": "La clé USB a été retirée. Cette page peut être fermée.", "canRemove": "La clé peut être retirée. Cette page peut être fermée.", "ended": "Le programme s’est terminé. Cette page peut être fermée.", "endedUnsaved": "Le programme s’est terminé. Certaines discussions n’ont pas pu être enregistrées. Cette page peut être fermée."}, "de": {"removed": "Der USB-Stick wurde entfernt. Diese Seite kann geschlossen werden.", "canRemove": "Der Stick kann entfernt werden. Diese Seite kann geschlossen werden.", "ended": "Das Programm wurde beendet. Diese Seite kann geschlossen werden.", "endedUnsaved": "Das Programm wurde beendet. Einige Chats konnten nicht gespeichert werden. Diese Seite kann geschlossen werden."}, "ru": {"removed": "USB-накопитель извлечён. Эту страницу можно закрыть.", "canRemove": "Накопитель можно извлечь. Эту страницу можно закрыть.", "ended": "Программа завершена. Эту страницу можно закрыть.", "endedUnsaved": "Программа завершена. Некоторые чаты не удалось сохранить. Эту страницу можно закрыть."}, "pt": {"removed": "O pendrive USB foi removido. Esta página pode ser fechada.", "canRemove": "O pendrive pode ser removido. Esta página pode ser fechada.", "ended": "O programa terminou. Esta página pode ser fechada.", "endedUnsaved": "O programa terminou. Alguns chats não puderam ser salvos. Esta página pode ser fechada."}}
  const language = String(navigator.language || 'en').toLowerCase().split('-')[0]
  const copy = texts[language] || texts.en
  const show = (text) => {
    if (document.getElementById('enpoi-stick-removed')) return
    const box = document.createElement('div')
    box.id = 'enpoi-stick-removed'
    box.setAttribute('role', 'alert')
    box.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.72);color:#fff;font:16px system-ui,sans-serif;padding:24px;text-align:center'
    box.textContent = text
    document.body.appendChild(box)
  }
  let misses = 0
  let saved
  const poll = async () => {
    let response
    try {
      response = await fetch('/__enpoi-stick-status', { cache: 'no-store' })
    } catch {
      misses += 1
    }
    if (response !== undefined) {
      // Any HTTP answer proves the server is still running, including a 401
      // after the login cookie was cleared by the finish action.
      misses = 0
      if (response.ok) {
        try {
          const status = await response.json()
          if (status.removed === true) { show(copy.removed); return }
          // An abandoned finish must not leave an old result behind.
          saved = status.finishing === true || status.finished === true ? status.saved : undefined
        } catch {
          // A malformed body still proves the server answered.
        }
      }
    }
    if (misses >= 3) {
      // The page that sent the finish request keeps its answer here, because
      // clearing the login cookie ends its access to the status route.
      const answer = window.__enpoiStickFinish
      if (answer && typeof answer.saved === 'boolean') saved = answer.saved
      show(saved === true ? copy.canRemove : saved === false ? copy.endedUnsaved : copy.ended)
      return
    }
    setTimeout(poll, 500)
  }
  setTimeout(poll, 500)
})()`
