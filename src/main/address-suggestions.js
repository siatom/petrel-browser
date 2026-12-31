const path = require('node:path');
const { BrowserWindow, ipcMain, nativeTheme } = require('electron');
const { t, getLanguage } = require('./i18n');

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

function createAddressSuggestions({ owner, getHistory, getBookmarks, internalPages, resolveAddress, navigate, rendererUrl, getUi }) {
  let popup;
  let ready = false;
  let snapshot;

  const trusted = event => !owner.isDestroyed() && event.sender === owner.webContents && event.senderFrame === owner.webContents.mainFrame;
  const trustedPopup = event => popup && !popup.isDestroyed() && event.sender === popup.webContents && event.senderFrame === popup.webContents.mainFrame;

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
    popup = new BrowserWindow({
      parent: owner, show: false, frame: false, transparent: true, backgroundColor: '#00000000',
      focusable: false, skipTaskbar: true, resizable: false, movable: false, hasShadow: false,
      webPreferences: { sandbox: true, preload: path.join(__dirname, '../preload/address-suggestions.js') },
    });
    popup.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    popup.webContents.on('will-navigate', event => event.preventDefault());
    popup.on('closed', () => { ready = false; popup = undefined; close('dismiss'); });
    popup.loadURL(rendererUrl).catch(() => close('dismiss'));
  }

  function suggest(event, value) {
    if (!trusted(event)) return { rows: [] };
    const { query, bounds, engine } = value ?? {};
    if (typeof query !== 'string' || query.length > 512 || !bounds ||
      !['x', 'y', 'width'].every(key => Number.isFinite(bounds[key]))) return { rows: [] };
    const spec = engine && typeof engine === 'object' && typeof engine.template === 'string' && /^https?:\/\//i.test(engine.template) ? engine : null;
    const resolve = input => resolveAddress(input, spec ?? (engine === 'Bing' ? 'Bing' : 'Google'));
    let rows;
    try {
      rows = matchAddressSuggestions({ query, history: getHistory(), bookmarks: getBookmarks(), internalPages, resolveAddress: resolve });
    } catch {
      rows = matchAddressSuggestions({ query, history: null, bookmarks: getBookmarks(), internalPages, resolveAddress: resolve });
    }
    if (!rows.length) { close('dismiss'); return { rows }; }
    const content = owner.getContentBounds();
    const x = Math.max(0, Math.min(content.width - 40, Math.round(bounds.x)));
    const y = Math.max(0, Math.min(content.height - 40, Math.round(bounds.y)));
    const width = Math.max(40, Math.min(content.width - x, Math.round(bounds.width)));
    const height = Math.min(content.height - y, 84 + rows.length * 54);
    ensurePopup();
    snapshot = { query, rows, selected: -1 };
    popup.setBounds({ x: content.x + x, y: content.y + y, width, height });
    update();
    return { rows };
  }

  function command(event, action, value) {
    if (trustedPopup(event)) {
      if (action === 'ready') { ready = true; update(); }
      if (action === 'choose' && Number.isInteger(value) && snapshot?.rows[value]) {
        const url = snapshot.rows[value].url;
        close('chosen');
        navigate(url);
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
  owner.once('closed', () => {
    for (const event of ownerEvents) owner.off(event, dismiss);
    owner.off('focus', update);
    nativeTheme.off('updated', update);
    ipcMain.removeHandler('address:suggest');
    ipcMain.off('address:command', command);
    if (popup && !popup.isDestroyed()) popup.destroy();
  });
  return { close, handleEscape, prewarm: ensurePopup };
}

module.exports = { createAddressSuggestions, matchAddressSuggestions };
