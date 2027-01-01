const { ipcMain, nativeTheme } = require('electron');
const { t, getLanguage } = require('./i18n');
const { createPopupWindow, isTrustedPopupEvent } = require('./popup-window');
const { onOwnerClosed } = require('./owner-lifecycle');
const { matchAddressCommands } = require('./address-commands');

const suggestionTimeoutMs = 350;

function matchAddressSuggestions({ query, history, bookmarks, internalPages, resolveAddress }) {
  const term = query.trim().toLocaleLowerCase();
  const normalize = value => value.toLocaleLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '');
  const matches = new Map();
  const add = (type, title, url, visitedAt) => {
    if (!url || !/^(https?:\/\/|petrel:\/\/)/i.test(url)) return;
    if (term && !title.toLocaleLowerCase().includes(term) && !url.toLocaleLowerCase().includes(term)) return;
    const address = normalize(url);
    const score = !term ? 0 : address === normalize(term) ? 4
      : address.startsWith(normalize(term)) ? 3 : title.toLocaleLowerCase().startsWith(term) ? 2 : 1;
    const previous = matches.get(url);
    if (previous?.type === 'bookmark') return;
    matches.set(url, { type, title, url, visitedAt, score });
  };
  for (const row of history?.suggest ? history.suggest(query.trim(), 50) : history?.list(query.trim(), 0)?.rows ?? []) add('history', row.title, row.url, row.visitedAt);
  for (const item of bookmarks) if (item.url) add('bookmark', item.title, item.url, matches.get(item.url)?.visitedAt ?? 0);
  for (const [name, title] of internalPages) add('page', t(title), 'petrel://' + name, 0);
  const rows = [...matches.values()].sort((left, right) =>
    right.score - left.score || right.visitedAt - left.visitedAt ||
    Number(right.type === 'bookmark') - Number(left.type === 'bookmark'));
  const results = rows.slice(0, query.trim() ? 7 : 8).map(({ type, title, url }) => ({ type, title, url }));
  if (query.trim()) {
    const url = resolveAddress(query.trim());
    const existing = results.findIndex(row => row.url === url);
    if (existing >= 0) results.unshift(...results.splice(existing, 1));
    else if (url) results.unshift({ type: 'input', title: query.trim(), url });
  }
  return results;
}

function tabSearchMode(query) {
  const trimmed = query.trim();
  if (/^@tab(?=\s|$)/i.test(trimmed)) return { active: true, term: trimmed.replace(/^@tab/i, '').trim() };
  if (trimmed.startsWith('%')) return { active: true, term: trimmed.slice(1).trim() };
  return { active: false, term: '' };
}

function matchTabSuggestions(term, tabs) {
  const needle = term.toLocaleLowerCase();
  return (Array.isArray(tabs) ? tabs : [])
    .filter(tab => !needle || tab.title.toLocaleLowerCase().includes(needle) || (tab.url ?? '').toLocaleLowerCase().includes(needle))
    .slice(0, 8)
    .map(tab => ({ type: 'tab', title: tab.title || tab.url || String(tab.id), url: tab.url ?? '', tabId: tab.id }));
}

function suggestionEngineKind(engine) {
  if (!engine) return 'google';
  if (typeof engine === 'object') {
    if (engine.kind === 'ai') return '';
    const label = [engine.id, engine.name, engine.template].join(' ');
    if (/\bbing\b|bing\.com/i.test(label)) return 'bing';
    if (/\bgoogle\b|google\.com/i.test(label)) return 'google';
    return '';
  }
  return engine === 'Bing' ? 'bing' : engine === 'Google' ? 'google' : '';
}

async function fetchSearchSuggestions(kind, query, language, fetchImpl = globalThis.fetch) {
  if (!kind || typeof fetchImpl !== 'function' || !query.trim()) return [];
  const trimmed = query.trim();
  const url = kind === 'bing'
    ? 'https://api.bing.com/osjson.aspx?query=' + encodeURIComponent(trimmed)
    : 'https://suggestqueries.google.com/complete/search?client=firefox&hl=' + encodeURIComponent(language || 'zh-CN') + '&q=' + encodeURIComponent(trimmed);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), suggestionTimeoutMs);
  try {
    const response = await fetchImpl(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
    if (!response.ok) return [];
    const data = await response.json();
    const list = Array.isArray(data) && Array.isArray(data[1]) ? data[1] : [];
    return [...new Set(list
      .filter(item => typeof item === 'string' && item.trim())
      .map(item => item.trim()))].slice(0, 7);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

function createAddressSuggestions({
  owner, getHistory, getBookmarks, getTabs, internalPages, resolveAddress, searchAddress, navigate, selectTab, onCommand,
  rendererUrl, getUi, getLanguage: languageProvider,
}) {
  let popup;
  let ready = false;
  let snapshot;
  let request = 0;

  const trusted = event => !owner.isDestroyed() && event.sender === owner.webContents && event.senderFrame === owner.webContents.mainFrame;
  const trustedPopup = event => isTrustedPopupEvent(popup, event);

  function close(reason) {
    const wasOpen = Boolean(snapshot);
    snapshot = undefined;
    if (popup && !popup.isDestroyed()) popup.hide();
    if (wasOpen && !owner.isDestroyed()) owner.webContents.send('address:closed', reason);
  }

  function update() {
    if (!snapshot || !ready || !popup || popup.isDestroyed() || !owner.isVisible() || !owner.isFocused()) return;
    popup.webContents.send('address:state', { ...snapshot, dark: nativeTheme.shouldUseDarkColors, language: getLanguage(), ui: typeof getUi === 'function' ? getUi() : undefined });
    popup.showInactive();
  }

  function ensurePopup() {
    if (popup && !popup.isDestroyed()) return;
    ready = false;
    popup = createPopupWindow({ owner, preload: 'address-suggestions.js', focusable: false });
    popup.on('closed', () => { ready = false; popup = undefined; close('dismiss'); });
    const href = typeof rendererUrl === 'function' ? rendererUrl() : rendererUrl;
    popup.loadURL(href).catch(() => close('dismiss'));
  }

  function showPopup({ query, bounds, rows, mode = '' }) {
    if (!rows.length) { close('dismiss'); return; }
    const content = owner.getContentBounds();
    const x = Math.max(0, Math.min(content.width - 40, Math.round(bounds.x)));
    const y = Math.max(0, Math.min(content.height - 40, Math.round(bounds.y)));
    const width = Math.max(40, Math.min(content.width - x, Math.round(bounds.width)));
    const height = Math.min(content.height - y, 84 + rows.length * 54);
    ensurePopup();
    snapshot = { query, rows, selected: -1, mode };
    popup.setBounds({ x: content.x + x, y: content.y + y, width, height });
    update();
  }

  async function suggest(event, value) {
    if (!trusted(event)) return { rows: [] };
    const { query, bounds, engine } = value ?? {};
    if (typeof query !== 'string' || query.length > 512 || !bounds ||
      !['x', 'y', 'width'].every(key => Number.isFinite(bounds[key]))) return { rows: [] };
    const id = ++request;
    const spec = engine && typeof engine === 'object' && typeof engine.template === 'string' && /^https?:\/\//i.test(engine.template) ? engine : null;
    const resolve = input => resolveAddress(input, spec ?? (engine === 'Bing' ? 'Bing' : 'Google'));

    const tabsMode = tabSearchMode(query);
    if (tabsMode.active) {
      const rows = matchTabSuggestions(tabsMode.term, typeof getTabs === 'function' ? getTabs() : []);
      showPopup({ query, bounds, rows, mode: 'tabs' });
      return { rows };
    }
    if (query.trimStart().startsWith('>')) {
      const term = query.trimStart().slice(1).trim();
      const rows = matchAddressCommands(term, t).slice(0, 8).map(command => ({
        type: 'command', title: command.title, subtitle: command.subtitle, url: '', commandId: command.id,
      }));
      showPopup({ query, bounds, rows, mode: 'commands' });
      return { rows };
    }

    let rows;
    try {
      rows = matchAddressSuggestions({ query, history: getHistory(), bookmarks: getBookmarks(), internalPages, resolveAddress: resolve });
    } catch {
      rows = matchAddressSuggestions({ query, history: null, bookmarks: getBookmarks(), internalPages, resolveAddress: resolve });
    }
    const trimmed = query.trim();
    const kind = suggestionEngineKind(engine ?? 'Google');
    if (trimmed && kind) {
      const language = typeof languageProvider === 'function' ? languageProvider() : undefined;
      const terms = await fetchSearchSuggestions(kind, trimmed, language);
      if (id !== request) return { rows: [] };
      if (terms.length) {
        const seen = new Set(rows.map(row => row.url));
        const leading = rows[0]?.type === 'input' ? rows[0] : null;
        const rest = leading ? rows.slice(1) : rows;
        const extra = [];
        for (const term of terms) {
          const target = typeof searchAddress === 'function'
            ? searchAddress(term, spec ?? (engine === 'Bing' ? 'Bing' : 'Google'))
            : resolve(term);
          if (!target || seen.has(target)) continue;
          seen.add(target);
          extra.push({ type: 'search', title: term, url: target });
          if (extra.length >= 5) break;
        }
        if (extra.length) rows = [...(leading ? [leading] : []), ...extra, ...rest].slice(0, 8);
      }
    }
    if (id !== request) return { rows: [] };
    showPopup({ query, bounds, rows });
    return { rows };
  }

  function command(event, action, value) {
    if (trustedPopup(event)) {
      if (action === 'ready') { ready = true; update(); }
      if (action === 'choose' && Number.isInteger(value) && snapshot?.rows[value]) {
        const row = snapshot.rows[value];
        if (row.type === 'tab' && Number.isInteger(row.tabId)) {
          close('chosen');
          selectTab?.(row.tabId);
          return;
        }
        if (row.type === 'command' && typeof row.commandId === 'string') {
          close('chosen');
          onCommand?.(row.commandId);
          return;
        }
        close('chosen');
        navigate(row.url);
      }
      return;
    }
    if (!trusted(event)) return;
    if (action === 'close') close('dismiss');
    if (action === 'select' && Number.isInteger(value) && snapshot && value >= -1 && value < snapshot.rows.length) {
      snapshot.selected = value;
      update();
    }
  }

  function handleEscape(event, input) {
    if (!snapshot || input.type !== 'keyDown' || input.key.toLowerCase() !== 'escape' || input.control || input.meta || input.alt || input.shift || input.isComposing) return false;
    close('escape');
    event.preventDefault();
    return true;
  }

  const dismiss = () => close('dismiss');
  const ownerEvents = ['move', 'resize', 'blur', 'hide', 'minimize', 'enter-full-screen', 'leave-full-screen'];
  for (const event of ownerEvents) owner.on(event, dismiss);
  owner.on('focus', update);
  nativeTheme.on('updated', update);
  ipcMain.handle('address:suggest', suggest);
  ipcMain.on('address:command', command);
  onOwnerClosed(owner, () => {
    for (const event of ownerEvents) owner.off(event, dismiss);
    owner.off('focus', update);
    nativeTheme.off('updated', update);
    ipcMain.removeHandler('address:suggest');
    ipcMain.off('address:command', command);
    if (popup && !popup.isDestroyed()) popup.destroy();
  });
  return { close, handleEscape, prewarm: ensurePopup };
}

module.exports = {
  createAddressSuggestions,
  matchAddressSuggestions,
  tabSearchMode,
  matchTabSuggestions,
  suggestionEngineKind,
  fetchSearchSuggestions,
};
