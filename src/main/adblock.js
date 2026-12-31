const fs = require('node:fs');
const path = require('node:path');
const { ipcMain } = require('electron');
const { ElectronBlocker } = require('@ghostery/adblocker-electron');
const { t, getLanguage } = require('./i18n');

const fetchTimeout = 20000;
const cacheMaxAge = 7 * 24 * 60 * 60 * 1000;
const retryDelay = 30 * 60 * 1000;
const maxCustomUrls = 20;
const builtinLists = [
  {
    id: 'easylist',
    name: 'EasyList',
    descriptionKey: 'adblock.rule.easylist.description',
    urls: [
      'https://easylist-downloads.adblockplus.org/easylist.txt',
      'https://easylist.to/easylist/easylist.txt',
      'https://cdn.jsdelivr.net/gh/ghostery/adblocker@master/packages/adblocker/assets/easylist/easylist.txt',
    ],
  },
  {
    id: 'easylistChina',
    name: 'EasyList China',
    descriptionKey: 'adblock.rule.easylistChina.description',
    urls: ['https://easylist-downloads.adblockplus.org/easylistchina.txt'],
  },
];
const resourcePatterns = ['http://*/*', 'https://*/*'];

function resolvePreloadPath() {
  const blockerPath = require.resolve('@ghostery/adblocker-electron');
  return require.resolve('@ghostery/adblocker-electron-preload', { paths: [path.dirname(blockerPath)] });
}

function parseCustomUrl(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const url = new URL(trimmed);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

function defaultSettings() {
  return {
    enabled: true,
    rules: Object.fromEntries(builtinLists.map(list => [list.id, true])),
    customUrls: [],
  };
}

function normalizeSettings(value) {
  const base = defaultSettings();
  const source = value && typeof value === 'object' ? value : {};
  const rules = source.rules && typeof source.rules === 'object' ? source.rules : {};
  const customUrls = [];
  if (Array.isArray(source.customUrls)) {
    for (const item of source.customUrls) {
      const url = parseCustomUrl(item);
      if (url && !customUrls.includes(url)) customUrls.push(url);
    }
  }
  return {
    enabled: source.enabled !== false,
    rules: Object.fromEntries(builtinLists.map(list => [list.id, rules[list.id] !== false])),
    customUrls: customUrls.slice(0, maxCustomUrls),
  };
}

function parseCustomUrlsInput(raw) {
  if (typeof raw !== 'string') return { error: t('adblock.error.invalidUrl') };
  const urls = [];
  for (const line of raw.split(/\r?\n/).map(item => item.trim()).filter(Boolean)) {
    const url = parseCustomUrl(line);
    if (!url) return { error: t('adblock.error.invalidUrlFormat') };
    if (!urls.includes(url)) urls.push(url);
  }
  if (urls.length > maxCustomUrls) return { error: t('adblock.error.tooManyUrls', { max: maxCustomUrls }) };
  return { urls };
}

async function fetchList(name, urls) {
  let lastError;
  for (const url of urls) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(fetchTimeout) });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const text = await response.text();
      if (text.trim().length < 8) throw new Error(t('adblock.error.emptyList'));
      return text;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(t('adblock.error.fetchFailed', { name, detail: lastError ? t('adblock.error.fetchDetail', { message: lastError.message }) : '' }));
}

function createAdBlock({ cacheFile, settingsFile, onRequest, onChange }) {
  let blocker = null;
  let preloadPath = '';
  let cosmeticHandlersReady = false;
  let updating = false;
  let refreshQueued = false;
  let retryTimer;
  let updatedAt = 0;
  let message = '';
  let settings = defaultSettings();
  let stateCache;
  const wiredSessions = new WeakSet();
  const metaFile = cacheFile + '.json';

  try {
    preloadPath = resolvePreloadPath();
  } catch {
    preloadPath = '';
  }

  function notify() {
    onChange?.();
  }

  function report(request) {
    if (!settings.enabled || !request || typeof request.url !== 'string' || !request.tabId) return;
    onRequest?.({ webContentsId: request.tabId, url: request.url });
  }

  function bind(next) {
    next.on('request-blocked', report);
    next.on('request-redirected', report);
  }

  function registerCosmeticHandlers() {
    if (cosmeticHandlersReady || !preloadPath) return;
    cosmeticHandlersReady = true;
    ipcMain.handle('@ghostery/adblocker/inject-cosmetic-filters', (event, url, msg) => {
      if (!blocker || !settings.enabled) return undefined;
      return blocker.onInjectCosmeticFilters(event, url, msg);
    });
    ipcMain.handle('@ghostery/adblocker/is-mutation-observer-enabled', event => {
      if (!blocker || !settings.enabled) return false;
      return blocker.onIsMutationObserverEnabled(event);
    });
  }

  function attachSession(session) {
    if (!session || wiredSessions.has(session)) return;
    wiredSessions.add(session);
    session.webRequest.onBeforeRequest({ urls: resourcePatterns }, (details, callback) => {
      if (!blocker || !settings.enabled) {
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

  function loadSettings() {
    try {
      settings = normalizeSettings(JSON.parse(fs.readFileSync(settingsFile, 'utf8')));
    } catch (error) {
      settings = defaultSettings();
      if (error.code !== 'ENOENT') message = t('adblock.error.readFailed');
    }
  }

  function saveSettings() {
    try {
      fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
      const temporary = settingsFile + '.tmp';
      fs.writeFileSync(temporary, JSON.stringify(settings, null, 2), 'utf8');
      fs.renameSync(temporary, settingsFile);
    } catch {
      message = t('adblock.error.saveFailed');
    }
  }

  function signature() {
    return JSON.stringify({
      rules: builtinLists.map(list => settings.rules[list.id]),
      customUrls: settings.customUrls,
    });
  }

  function loadCache() {
    try {
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      if (meta.signature !== signature()) return 0;
      const restored = ElectronBlocker.deserialize(new Uint8Array(fs.readFileSync(cacheFile)));
      bind(restored);
      blocker = restored;
      updatedAt = Number(meta.updatedAt) || 0;
      return updatedAt;
    } catch {
      return 0;
    }
  }

  function saveCache(next, at) {
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      const temporary = cacheFile + '.tmp';
      fs.writeFileSync(temporary, Buffer.from(next.serialize()));
      fs.renameSync(temporary, cacheFile);
      fs.writeFileSync(metaFile + '.tmp', JSON.stringify({ signature: signature(), updatedAt: at }), 'utf8');
      fs.renameSync(metaFile + '.tmp', metaFile);
    } catch {}
  }

  function activeSources() {
    const sources = [];
    for (const list of builtinLists) {
      if (settings.rules[list.id]) sources.push({ name: list.name, urls: list.urls });
    }
    for (const url of settings.customUrls) sources.push({ name: t('adblock.error.customSource'), urls: [url] });
    return sources;
  }

  async function refresh() {
    const sources = activeSources();
    const texts = await Promise.all(sources.map(source => fetchList(source.name, source.urls)));
    const next = ElectronBlocker.parse(texts.join('\n'));
    bind(next);
    blocker = next;
    updatedAt = Date.now();
    saveCache(next, updatedAt);
  }

  function scheduleRefresh() {
    if (retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (!blocker && settings.enabled) void attemptRefresh();
    }, retryDelay);
    retryTimer.unref?.();
  }

  async function attemptRefresh() {
    if (updating) {
      refreshQueued = true;
      return;
    }
    updating = true;
    message = '';
    notify();
    try {
      do {
        refreshQueued = false;
        try {
          await refresh();
          message = '';
        } catch (error) {
          message = error instanceof Error ? error.message : t('adblock.error.updateFailed');
          if (!blocker) scheduleRefresh();
        }
      } while (refreshQueued);
    } finally {
      updating = false;
      notify();
    }
  }

  // 状态快照按输入签名缓存，未变化时返回同一引用，配合主进程字段级 diff 跳过重复下发。
  function state() {
    const signature = JSON.stringify({
      language: getLanguage(), enabled: settings.enabled, updating, updatedAt, message,
      rules: settings.rules, customUrls: settings.customUrls,
    });
    if (stateCache?.signature === signature) return stateCache.value;
    const value = {
      enabled: settings.enabled,
      updating,
      updatedAt,
      message,
      rules: builtinLists.map(list => ({
        id: list.id,
        name: list.name,
        description: t(list.descriptionKey),
        enabled: settings.rules[list.id],
      })),
      customUrls: [...settings.customUrls],
    };
    stateCache = { signature, value };
    return value;
  }

  function setEnabled(value) {
    const enabled = value === true;
    if (settings.enabled === enabled) return enabled;
    settings.enabled = enabled;
    message = '';
    saveSettings();
    if (enabled && (!blocker || Date.now() - updatedAt > cacheMaxAge)) void attemptRefresh();
    notify();
    return enabled;
  }

  function setRule(id, enabled) {
    if (!builtinLists.some(list => list.id === id) || settings.rules[id] === (enabled === true)) return;
    settings.rules[id] = enabled === true;
    message = '';
    saveSettings();
    void attemptRefresh();
    notify();
  }

  function setCustomUrls(raw) {
    const parsed = parseCustomUrlsInput(raw);
    if (parsed.error) {
      message = parsed.error;
      notify();
      return false;
    }
    if (parsed.urls.join('\n') === settings.customUrls.join('\n')) return true;
    settings.customUrls = parsed.urls;
    message = '';
    saveSettings();
    void attemptRefresh();
    notify();
    return true;
  }

  function updateNow() {
    if (!settings.enabled) return;
    void attemptRefresh();
  }

  function init(profileSession) {
    registerCosmeticHandlers();
    attachSession(profileSession);
    loadSettings();
    const cachedAt = loadCache();
    if (settings.enabled && (!blocker || Date.now() - cachedAt > cacheMaxAge)) void attemptRefresh();
  }

  return { init, attachSession, state, setEnabled, setRule, setCustomUrls, updateNow };
}

module.exports = { createAdBlock };
