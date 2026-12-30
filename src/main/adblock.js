const fs = require('node:fs');
const path = require('node:path');
const { ipcMain } = require('electron');
const { ElectronBlocker } = require('@ghostery/adblocker-electron');

const fetchTimeout = 20000;
const cacheMaxAge = 7 * 24 * 60 * 60 * 1000;
const retryDelay = 30 * 60 * 1000;
const filterLists = [
  [
    'https://easylist-downloads.adblockplus.org/easylist.txt',
    'https://easylist.to/easylist/easylist.txt',
    'https://cdn.jsdelivr.net/gh/ghostery/adblocker@master/packages/adblocker/assets/easylist/easylist.txt',
  ],
  ['https://easylist-downloads.adblockplus.org/easylistchina.txt'],
];
const resourcePatterns = ['http://*/*', 'https://*/*'];

function resolvePreloadPath() {
  const blockerPath = require.resolve('@ghostery/adblocker-electron');
  return require.resolve('@ghostery/adblocker-electron-preload', { paths: [path.dirname(blockerPath)] });
}

async function fetchList(urls) {
  let lastError;
  for (const url of urls) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(fetchTimeout) });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const text = await response.text();
      if (text.length < 1024) throw new Error('规则列表内容为空');
      return text;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error('无法获取过滤规则');
}

function createAdBlock({ cacheFile, onRequest }) {
  let blocker = null;
  let preloadPath = '';
  let cosmeticHandlersReady = false;
  let retryTimer;
  const wiredSessions = new WeakSet();

  try {
    preloadPath = resolvePreloadPath();
  } catch {
    preloadPath = '';
  }

  function report(request) {
    if (!request || typeof request.url !== 'string' || !request.tabId) return;
    onRequest?.({ webContentsId: request.tabId, url: request.url });
  }

  function bind(next) {
    next.on('request-blocked', report);
    next.on('request-redirected', report);
  }

  function registerCosmeticHandlers() {
    if (cosmeticHandlersReady || !preloadPath) return;
    cosmeticHandlersReady = true;
    ipcMain.handle('@ghostery/adblocker/inject-cosmetic-filters', (event, url, message) => {
      if (!blocker) return undefined;
      return blocker.onInjectCosmeticFilters(event, url, message);
    });
    ipcMain.handle('@ghostery/adblocker/is-mutation-observer-enabled', event => {
      if (!blocker) return false;
      return blocker.onIsMutationObserverEnabled(event);
    });
  }

  function attachSession(session) {
    if (!session || wiredSessions.has(session)) return;
    wiredSessions.add(session);
    session.webRequest.onBeforeRequest({ urls: resourcePatterns }, (details, callback) => {
      if (!blocker) {
        callback({});
        return;
      }
      try {
        blocker.onBeforeRequest(details, callback);
      } catch {
        callback({});
      }
    });
    if (preloadPath) {
      try {
        session.registerPreloadScript({ type: 'frame', filePath: preloadPath, matches: resourcePatterns });
      } catch {}
    }
  }

  function loadCache() {
    try {
      const buffer = fs.readFileSync(cacheFile);
      const restored = ElectronBlocker.deserialize(new Uint8Array(buffer));
      bind(restored);
      blocker = restored;
      return fs.statSync(cacheFile).mtimeMs;
    } catch {
      return 0;
    }
  }

  function saveCache(next) {
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      const temporary = cacheFile + '.tmp';
      fs.writeFileSync(temporary, Buffer.from(next.serialize()));
      fs.renameSync(temporary, cacheFile);
    } catch {}
  }

  async function refresh() {
    const texts = await Promise.all(filterLists.map(fetchList));
    const next = ElectronBlocker.parse(texts.join('\n'));
    bind(next);
    blocker = next;
    saveCache(next);
  }

  function scheduleRefresh() {
    if (retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (!blocker) void attemptRefresh();
    }, retryDelay);
    retryTimer.unref?.();
  }

  async function attemptRefresh() {
    try {
      await refresh();
    } catch {
      if (!blocker) scheduleRefresh();
    }
  }

  function init(profileSession) {
    registerCosmeticHandlers();
    attachSession(profileSession);
    const cachedAt = loadCache();
    if (!blocker || Date.now() - cachedAt > cacheMaxAge) void attemptRefresh();
  }

  return { init, attachSession };
}

module.exports = { createAdBlock };
