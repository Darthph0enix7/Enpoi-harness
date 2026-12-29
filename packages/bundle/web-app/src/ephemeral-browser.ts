/**
 * Early page script for the portable stick edition. It runs in the served
 * index head before any client module, so every storage writer in the client
 * tree sees memory-only `localStorage` and `sessionStorage` without a change
 * at each call site. It also keeps the document title generic (so session
 * titles never enter browser history) and disables browser notifications (so
 * session text never reaches the operating system's notification store).
 *
 * The script is intentionally plain ES5-compatible JavaScript: it is injected
 * as text into the HTML head and must run before the module graph.
 */

/** Page global set by the script so client code can detect the ephemeral mode. */
export const EPHEMERAL_BROWSER_GLOBAL = '__DSH_EPHEMERAL_BROWSER__'

/** Inline head script installed when `ephemeralBrowserStorage` is enabled. */
export const EPHEMERAL_BROWSER_SCRIPT = `(() => {
  if (globalThis[${JSON.stringify(EPHEMERAL_BROWSER_GLOBAL)}] === true) return;
  globalThis[${JSON.stringify(EPHEMERAL_BROWSER_GLOBAL)}] = true;
  function MemoryStorage() { this._data = new Map(); }
  Object.defineProperty(MemoryStorage.prototype, 'length', {
    get: function () { return this._data.size; },
  });
  MemoryStorage.prototype.key = function (index) {
    if (typeof index !== 'number' || index < 0 || index >= this._data.size) return null;
    var keys = Array.from(this._data.keys());
    return keys[index];
  };
  MemoryStorage.prototype.getItem = function (key) {
    var name = String(key);
    return this._data.has(name) ? this._data.get(name) : null;
  };
  MemoryStorage.prototype.setItem = function (key, value) {
    this._data.set(String(key), String(value));
  };
  MemoryStorage.prototype.removeItem = function (key) {
    this._data.delete(String(key));
  };
  MemoryStorage.prototype.clear = function () {
    this._data.clear();
  };
  function installStorage(name) {
    var storage = new MemoryStorage();
    try {
      Object.defineProperty(globalThis, name, {
        configurable: true,
        enumerable: true,
        get: function () { return storage; },
      });
    } catch (_error) {
      try { globalThis[name] = storage; } catch (_ignored) {}
    }
  }
  installStorage('localStorage');
  installStorage('sessionStorage');
  try {
    Object.defineProperty(document, 'title', {
      configurable: true,
      get: function () {
        var element = document.querySelector('title');
        return element === null ? '' : (element.textContent || '');
      },
      set: function () {},
    });
  } catch (_error) {}
  try {
    function DeniedNotification() {}
    DeniedNotification.permission = 'denied';
    DeniedNotification.requestPermission = function () { return Promise.resolve('denied'); };
    Object.defineProperty(globalThis, 'Notification', {
      configurable: true,
      writable: true,
      value: DeniedNotification,
    });
  } catch (_error) {}
})();`
