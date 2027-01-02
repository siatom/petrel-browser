'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { exportBookmarks, importBookmarks, bookmarkIcon } = require('../bookmark-html');
const { syncMissingBookmarkIcons } = require('../bookmark-icon-sync');
const { checkBookmarkLinks, invalidBookmarkKeys } = require('../bookmark-links');
const { ancestors, updateBookmarks, mergeBookmarks, syncBookmarkIcons, bookmarkIconOrigins, bookmarkFolderList } = require('../bookmarks');
const { bookmarkItems, openBookmarkPopup } = require('../bookmark-popup');
const { menuItem } = require('../menu-icons');
const { httpUrl } = require('../address');
const i18n = require('../i18n');
const { t } = i18n;

function createBookmarkController(deps) {
  const {
    app, dialog, Menu, nativeImage, nativeTheme,
    getWindow, getTabs, getActive, getPanel, getProfile, getHistory, getIconLoader, getPopupRendererUrl,
    publish, send, layout, togglePanel, navigate, createTab, writeClipboardText,
    touchTab, scheduleTopSitesRefresh, setHistoryMessage, closeAddressSuggestions,
    uiAppearanceSnapshot, shortcutAccelerator, shortcutAccelerators,
  } = deps;

  let bookmarks = [];
  let iconDark;
  let bookmarkPath;
  let bookmarkMessage = '';
  let bookmarkRevision = 0;
  let bookmarkIconSyncing = false;
  let bookmarkLinkCheck = { checking: false, completed: 0, total: 0, results: [] };
  let bookmarkBarMode = 'home';
  let bookmarkPopup;
  let bookmarkPopupDrag = false;
  let bookmarkRenaming = false;
  let bookmarkMenu;
  let bookmarkMenuTargetKey = null;
  let bookmarkMenuAnchor = { x: 0, y: 0 };
  let bookmarkQuick;
  let bookmarkQuickKey = null;
  let bookmarkQuickSession = 0;

function syncBookmarkIconTheme(dark) {
  if (iconDark === dark) return;
  iconDark = dark;
  const synced = withCachedIcons(bookmarks);
  if (synced !== bookmarks) saveBookmarks(synced, bookmarkMessage);
}


function showBookmarkBar() {
  if (bookmarkBarMode === 'never') return false;
  const tab = getTabs().get(getActive());
  return bookmarkBarMode === 'always' || Boolean(!getPanel() && tab && (tab.home || tab.view?.webContents.getURL() === 'about:blank'));
}

function setBookmarkBarMode(mode) {
  if (!['home', 'always', 'never'].includes(mode) || mode === bookmarkBarMode) return;
  const file = path.join(app.getPath('userData'), 'bookmark-bar-mode');
  try {
    fs.writeFileSync(file + '.tmp', mode, 'utf8');
    fs.renameSync(file + '.tmp', file);
    bookmarkBarMode = mode;
    bookmarkMessage = '';
  } catch {
    bookmarkMessage = t('bookmark.error.saveBarMode');
    togglePanel('bookmarks', true);
    return;
  }
  layout();
  publish();
}

function loadBookmarks() {
  bookmarkPath = path.join(app.getPath('userData'), 'bookmarks.json');
  try {
    const saved = JSON.parse(fs.readFileSync(bookmarkPath, 'utf8'));
    if (!Array.isArray(saved) || !saved.every(item => item && typeof item.title === 'string' &&
        (item.id ? typeof item.id === 'string' && !item.url :
          typeof item.url === 'string' && httpUrl(item.url) === item.url))) {
      throw new Error('invalid bookmark format');
    }
    for (const item of saved) {
      if (item.favicon && !bookmarkIcon(item.favicon, undefined, httpUrl)) delete item.favicon;
      if (item.iconUrl && httpUrl(item.iconUrl) !== item.iconUrl) delete item.iconUrl;
    }
    const folders = new Map(saved.filter(item => item.id).map(item => [item.id, item]));
    if (!saved.every(item => ancestors(folders, item.parentId))) throw new Error('invalid bookmark folder');
    bookmarks = saved;
  } catch (error) {
    if (error.code === 'ENOENT') return;
    bookmarkPath = null;
    bookmarkMessage = t('bookmark.error.readFailed');
  }
}

function withCachedIcons(items) {
  try {
    return syncBookmarkIcons(items, getHistory(), nativeTheme.shouldUseDarkColors);
  } catch {
    setHistoryMessage(t('history.error.iconRead'));
    return items;
  }
}

function hydrateBookmarkIcons() {
  if (!getWindow() || getWindow().isDestroyed()) return;
  const synced = withCachedIcons(bookmarks);
  if (synced !== bookmarks) saveBookmarks(synced, bookmarkMessage);
}

function saveBookmarks(next, message = '') {
  if (!bookmarkPath) return;
  const temporary = bookmarkPath + '.tmp';
  try {
    fs.mkdirSync(path.dirname(bookmarkPath), { recursive: true });
    fs.writeFileSync(temporary, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(temporary, bookmarkPath);
    bookmarks = next;
    bookmarkRevision++;
    bookmarkMessage = message;
  } catch {
    bookmarkMessage = t('bookmark.error.saveFailed');
  }
  publish();
}

async function checkBookmarkUrls() {
  if (bookmarkLinkCheck.checking) return;
  bookmarkLinkCheck = { checking: true, completed: 0, total: 0, results: [] };
  try {
    await checkBookmarkLinks({
      items: bookmarks, profile: getProfile(), httpUrl, timeoutMs: 8000, concurrency: 4,
      onProgress: (results, total) => {
        bookmarkLinkCheck = { checking: true, completed: results.length, total, results };
        publish();
      },
    });
  } catch {
    bookmarkMessage = t('bookmark.error.checkFailed');
  } finally {
    // 生成新快照，保证字段级 diff 能识别 checking 从 true 变为 false。
    bookmarkLinkCheck = { ...bookmarkLinkCheck, checking: false };
    publish();
  }
}

async function syncBookmarkFavicons() {
  if (bookmarkIconSyncing) return;
  if (!bookmarkPath) {
    bookmarkMessage = t('bookmark.error.storageUnavailable');
    publish();
    return;
  }
  bookmarkIconSyncing = true;
  const dark = nativeTheme.shouldUseDarkColors;
  try {
    const cached = withCachedIcons(bookmarks);
    const next = bookmarks.map((item, index) => item.favicon ? item : cached[index]);
    if (next.some((item, index) => item !== bookmarks[index])) saveBookmarks(next);
    await syncMissingBookmarkIcons({
      getBookmarks: () => bookmarks,
      saveBookmarks: (items, { total, updated, failed }) => saveBookmarks(items, total
        ? (failed
          ? t('bookmark.status.iconsUpdatedFailed', { updated, failed })
          : t('bookmark.status.iconsUpdated', { updated }))
        : t('bookmark.status.allIconsPresent')),
      loadIcon: url => getIconLoader().loadPageIcon(url, dark),
      onProgress: (completed, total) => {
        bookmarkMessage = t('bookmark.status.syncingIcons', { completed, total });
        publish();
      },
      concurrency: 4,
    });
  } catch {
    bookmarkMessage = t('bookmark.error.syncFailed');
  } finally {
    bookmarkIconSyncing = false;
    publish();
  }
}

async function exchangeBookmarks(action) {
  const filters = [{ name: t('bookmark.dialog.filterName'), extensions: ['html', 'htm'] }];
  try {
    if (action === 'bookmark-import') {
      const result = await dialog.showOpenDialog(getWindow(), {
        title: t('bookmark.dialog.importTitle'), defaultPath: app.getPath('downloads'), filters, properties: ['openFile'],
      });
      if (result.canceled) return;
      if (!bookmarkPath) throw new Error('bookmark storage unavailable');
      const file = result.filePaths[0];
      if ((await fs.promises.stat(file)).size > 8 * 1024 * 1024) throw new Error('bookmark file too large');
      const incoming = await importBookmarks(await fs.promises.readFile(file, 'utf8'), httpUrl);
      const merged = mergeBookmarks(bookmarks, incoming);
      const additions = merged.slice(bookmarks.length);
      if (additions.length) {
        const folders = additions.filter(item => item.id).length;
        const pages = additions.length - folders;
        const summary = [
          pages ? t('bookmark.status.summaryBookmarks', { count: pages }) : '',
          folders ? t('bookmark.status.summaryFolders', { count: folders }) : '',
        ].filter(Boolean).join(t('common.listSeparator'));
        saveBookmarks(withCachedIcons(merged), t('bookmark.status.imported', { summary }));
        return;
      }
      bookmarkMessage = incoming.length ? t('bookmark.status.allExist') : t('bookmark.status.nothingToImport');
    } else {
      const result = await dialog.showSaveDialog(getWindow(), {
        title: t('bookmark.dialog.exportTitle'), defaultPath: path.join(app.getPath('downloads'), 'petrel-bookmarks.html'), filters,
      });
      if (result.canceled) return;
      await fs.promises.writeFile(result.filePath, exportBookmarks(bookmarks), 'utf8');
      bookmarkMessage = t('bookmark.status.exported');
    }
  } catch {
    bookmarkMessage = action === 'bookmark-import' ? t('bookmark.error.importFailed') : t('bookmark.error.exportFailed');
  }
  publish();
}

function toggleBookmark(tab, point) {
  const page = tab?.view?.webContents;
  const url = tab && !tab.panel ? httpUrl(tab.error || page?.getURL()) : null;
  if (!url) return;
  const existing = bookmarks.find(item => item.url === url);
  const anchor = Number.isFinite(point?.x) && Number.isFinite(point?.y) ? point : null;
  if (existing) {
    if (anchor) openBookmarkQuick(anchor, existing.id ?? existing.url);
    else saveBookmarks(bookmarks.filter(item => item.url !== url));
  } else {
    const favicon = tab.favicon;
    saveBookmarks([...bookmarks, { url, title: page?.getTitle() || url, ...(favicon && { favicon }) }]);
    if (anchor) openBookmarkQuick(anchor, url);
  }
}

function bookmarkQuickTarget() {
  if (bookmarkQuickKey === null) return null;
  return bookmarks.find(item => item.url && (item.id ?? item.url) === bookmarkQuickKey) ?? null;
}

function bookmarkQuickState() {
  const item = bookmarkQuickTarget();
  if (!item) return null;
  return {
    session: bookmarkQuickSession,
    key: bookmarkQuickKey,
    title: item.title,
    url: item.url ?? '',
    parentId: item.parentId ?? '',
    folders: bookmarkFolderList(bookmarks).map(folder => ({ id: folder.id, title: folder.title, path: folder.path })),
    existingUrls: bookmarks.filter(entry => entry.url && (entry.id ?? entry.url) !== bookmarkQuickKey).map(entry => entry.url),
    dark: nativeTheme.shouldUseDarkColors,
    language: i18n.getLanguage(),
    ui: uiAppearanceSnapshot(),
  };
}

function openBookmarkQuick(point, key) {
  if (!bookmarks.some(item => item.url && (item.id ?? item.url) === key)) return;
  bookmarkQuickSession++;
  bookmarkQuickKey = key;
  closeAddressSuggestions();
  bookmarkQuick?.open(point);
}

function saveBookmarkQuick(value) {
  const item = bookmarkQuickTarget();
  if (!item) return;
  const key = item.id ?? item.url;
  const title = typeof value?.title === 'string' ? value.title.trim().slice(0, 256) : '';
  if (!title) return;
  const url = typeof value?.url === 'string' ? value.url.trim() : (item.url ?? '');
  const parentId = typeof value?.parentId === 'string' && value.parentId ? value.parentId : undefined;
  try {
    let next = bookmarks;
    if ((item.parentId ?? undefined) !== parentId) {
      next = updateBookmarks(next, 'bookmark-move', { keys: [key], parentId }, httpUrl);
    }
    if (title !== item.title || url !== (item.url ?? '')) {
      next = updateBookmarks(next, 'bookmark-edit', { key, title, url }, httpUrl);
    }
    if (next !== bookmarks) saveBookmarks(next);
  } catch (error) {
    bookmarkMessage = error.message;
    publish();
  }
}

function removeBookmarkQuick() {
  const item = bookmarkQuickTarget();
  if (item) deleteBookmark(item);
}

async function refreshPageIcon(tab, sources) {
  if (tab.incognito || !tab.view) return;
  const page = tab.view.webContents;
  const url = httpUrl(page.getURL());
  if (!url || tab.error) return;
  const { origin } = new URL(url);
  const dark = nativeTheme.shouldUseDarkColors;
  if (tab.iconCached) {
    if (!tab.iconTimer) {
      tab.iconTimer = setTimeout(() => {
        tab.iconTimer = undefined;
        tab.iconCached = false;
        void refreshPageIcon(tab, tab.iconSources?.sources ?? []);
      }, 3000);
      tab.iconTimer.unref?.();
    }
    return;
  }
  const favicon = await getIconLoader().loadIcons(tab, origin, sources, dark);
  if (dark !== nativeTheme.shouldUseDarkColors) return;
  if (!favicon || page.isDestroyed() || tab.error || URL.parse(page.getURL())?.origin !== origin) return;
  if (tab.favicon === favicon) return;
  if (tab.visitId) {
    try {
      getHistory().saveIcon(origin, favicon, tab.visitId, dark);
      scheduleTopSitesRefresh();
    } catch {
      setHistoryMessage(t('history.error.iconCache'));
    }
  }
  tab.favicon = favicon;
  touchTab(tab);
  let changed = false;
  const next = bookmarks.map(item => {
    if (!item.url || item.favicon === favicon || !bookmarkIconOrigins(item.url, item.iconUrl).includes(origin)) return item;
    changed = true;
    return { ...item, favicon };
  });
  if (changed) {
    saveBookmarks(next, bookmarkMessage);
  } else {
    publish();
  }
}

function bookmarkMenuTarget() {
  if (bookmarkMenuTargetKey === null) return null;
  return bookmarks.find(entry => (entry.id ?? entry.url) === bookmarkMenuTargetKey) ?? null;
}

function bookmarkMenuState() {
  const item = bookmarkMenuTarget();
  const page = getTabs().get(getActive())?.view?.webContents;
  return {
    bookmarkBarMode,
    hasItem: Boolean(item),
    hasUrl: Boolean(item?.url),
    canAddCurrent: Boolean(httpUrl(page?.getURL())),
    dark: nativeTheme.shouldUseDarkColors,
    language: i18n.getLanguage(),
    ui: uiAppearanceSnapshot(),
    shortcuts: shortcutAccelerators(),
  };
}

function runBookmarkMenuAction(action, value) {
  const item = bookmarkMenuTarget();
  switch (action) {
    case 'open-new': if (item?.url) createTab(item.url, false); break;
    case 'open-current': if (item?.url) navigate(getTabs().get(getActive()), item.url); break;
    case 'copy-url': if (item?.url) writeClipboardText(item.url); break;
    case 'rename': {
      if (!item) break;
      bookmarkRenaming = true;
      getWindow().webContents.focus();
      send('browser:bookmark-command', { action: 'rename', key: item.id ?? item.url });
      break;
    }
    case 'edit': if (item?.url) openBookmarkQuick(bookmarkMenuAnchor, item.id ?? item.url); break;
    case 'delete': if (item) deleteBookmark(item); break;
    case 'add-current': {
      const tab = getTabs().get(getActive());
      const page = tab?.view?.webContents;
      const url = httpUrl(page?.getURL());
      if (!url) break;
      const existing = bookmarks.find(entry => entry.url === url);
      if (existing) openBookmarkQuick(bookmarkMenuAnchor, existing.id ?? existing.url);
      else saveBookmarks([...bookmarks, { url, title: page.getTitle() || url, favicon: tab.favicon, parentId: item?.id ?? item?.parentId }]);
      break;
    }
    case 'new-folder': bookmarkCommand('folder', item); break;
    case 'manager': togglePanel('bookmarks', true); break;
    case 'bookmark-bar-mode': if (typeof value === 'string') setBookmarkBarMode(value); break;
  }
}

function buildBookmarkFolderMenu(id, icons, start) {
  const children = new Map();
  for (const item of bookmarks) {
    if (!children.has(item.parentId)) children.set(item.parentId, []);
    children.get(item.parentId).push(item);
  }
  function items(parent) {
    const entries = children.get(parent) ?? [];
    if (!entries.length) return [{ label: t('bookmark.menu.emptyFolder'), enabled: false }];
    return entries.map(item => {
      const label = item.title.replaceAll('&', '&&');
      if (item.id) return menuItem('folder', { label, submenu: items(item.id) });
      const entry = menuItem('bookmark', { label, toolTip: item.title + '\n' + item.url, click: () => navigate(getTabs().get(getActive()), item.url) });
      const source = icons[item.url];
      if (!source) return entry;
      const image = nativeImage.createFromDataURL(source);
      if (image.isEmpty()) return entry;
      entry.icon = image.resize({ width: 16, height: 16 });
      entry.icon.addRepresentation({ scaleFactor: 2, dataURL: source });
      return entry;
    });
  }
  if (!id) children.set(undefined, (children.get(undefined) ?? []).slice(start));
  return Menu.buildFromTemplate(items(id));
}

function bookmarkCommand(action, item) {
  togglePanel('bookmarks', true);
  send('browser:bookmark-command', { action, key: item?.id ?? item?.url, parentId: item?.id ?? item?.parentId });
}

function buildBookmarkMenu(key, onRename, onDelete, onEdit) {
  const item = bookmarks.find(entry => (entry.id ?? entry.url) === key);
  const entries = [];
  if (item?.url) entries.push(menuItem('external-link', {
    id: 'bookmark-open-new', label: t('bookmark.menu.openNew'),
    click: () => createTab(item.url, false),
  }));
  if (item?.url) entries.push(
    menuItem('panel-top', { id: 'bookmark-open-current', label: t('bookmark.menu.openCurrent'), click: () => navigate(getTabs().get(getActive()), item.url) }),
    menuItem('link', { id: 'bookmark-copy', label: t('bookmark.menu.copyUrl'), click: () => writeClipboardText(item.url) }),
  );
  if (item && entries.length) entries.push({ type: 'separator' });
  if (item) entries.push(
    menuItem('pencil', { id: 'bookmark-rename', label: t('bookmark.menu.rename'), click: () => onRename?.(item) }),
    ...(item.url ? [menuItem('file-pen-line', { id: 'bookmark-edit', label: t('bookmark.menu.edit'), click: () => (onEdit ? onEdit(item) : bookmarkCommand('edit', item)) })] : []),
    menuItem('trash-2', { id: 'bookmark-delete', label: t('bookmark.menu.delete'), click: () => { deleteBookmark(item); onDelete?.(item); } }),
  );
  if (entries.length) entries.push({ type: 'separator' });
  entries.push(
    menuItem('bookmark-plus', { id: 'bookmark-add-current', label: t('bookmark.menu.addCurrent'), enabled: Boolean(httpUrl(getTabs().get(getActive())?.view?.webContents.getURL())), click: () => {
      const tab = getTabs().get(getActive());
      const page = tab?.view?.webContents;
      const url = httpUrl(page?.getURL());
      if (!url) return;
      const existing = bookmarks.find(entry => entry.url === url);
      if (existing) bookmarkCommand('edit', existing);
      else saveBookmarks([...bookmarks, { url, title: page.getTitle() || url, favicon: tab.favicon, parentId: item?.id ?? item?.parentId }]);
    } }),
    menuItem('folder-plus', { id: 'bookmark-folder-new', label: t('bookmark.menu.newFolder'), click: () => bookmarkCommand('folder', item) }),
    { type: 'separator' },
    menuItem('library', { id: 'bookmark-manager', label: t('bookmark.menu.manager'), accelerator: shortcutAccelerator('bookmarks'), click: () => togglePanel('bookmarks', true) }),
    {
      id: 'bookmark-bar-toggle', label: t('bookmark.menu.alwaysShowBar'), type: 'checkbox', checked: bookmarkBarMode === 'always',
      accelerator: shortcutAccelerator('bookmark-bar'), registerAccelerator: false,
      click: item => setBookmarkBarMode(item.checked ? 'always' : 'home'),
    },
  );
  return Menu.buildFromTemplate(entries);
}

function deleteBookmark(item) {
  try {
    saveBookmarks(updateBookmarks(bookmarks, 'bookmark-delete-many', { keys: [item.id ?? item.url] }, httpUrl));
  } catch (error) {
    bookmarkMessage = error.message;
    publish();
  }
}

function renameBookmark(value) {
  try {
    saveBookmarks(updateBookmarks(bookmarks, 'bookmark-rename', value, httpUrl));
  } catch (error) {
    bookmarkMessage = error.message;
    publish();
  }
  return bookmarks.find(item => (item.id ?? item.url) === value?.key)?.title;
}

function showBookmarkContextMenu(value) {
  const { key, x, y } = value ?? {};
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  if (key !== undefined && key !== null && typeof key !== 'string') return;
  if (typeof key === 'string' && !bookmarks.some(entry => (entry.id ?? entry.url) === key)) return;
  bookmarkMenuTargetKey = typeof key === 'string' ? key : null;
  bookmarkMenuAnchor = { x, y };
  bookmarkMenu?.open({ x, y });
}

function reorderBookmark(value) {
  try {
    saveBookmarks(updateBookmarks(bookmarks, 'bookmark-reorder', value, httpUrl));
  } catch (error) {
    bookmarkMessage = error.message;
    publish();
  }
}

function moveBookmarkToRoot(key) {
  const last = bookmarks.filter(item => !item.parentId && (item.id ?? item.url) !== key).at(-1);
  if (last) {
    reorderBookmark({ key, targetKey: last.id ?? last.url, position: 'after' });
    return;
  }
  try {
    saveBookmarks(updateBookmarks(bookmarks, 'bookmark-move', { keys: [key], parentId: undefined }, httpUrl));
  } catch (error) {
    bookmarkMessage = error.message;
    publish();
  }
}

function showBookmarkPopup(value) {
  const { id, start, x, y } = value ?? {};
  if (!Array.isArray(value?.folders)) return;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  if (id ? !bookmarks.some(item => item.id === id) : !Number.isInteger(start) || start < 0) return;
  if (bookmarkPopup && !bookmarkPopup.isDestroyed()) bookmarkPopup.close();
  const bar = value.bar && ['left', 'top', 'right', 'bottom'].every(key => Number.isFinite(value.bar[key])) ? value.bar : null;
  const barItems = Array.isArray(value.barItems)
    ? value.barItems.filter(item => typeof item?.key === 'string' && Number.isFinite(item.left) && Number.isFinite(item.right)
      && bookmarks.some(entry => (entry.id ?? entry.url) === item.key && !entry.parentId))
    : [];
  const dragKey = typeof value.dragKey === 'string'
    && bookmarks.some(entry => (entry.id ?? entry.url) === value.dragKey) ? value.dragKey : '';
  bookmarkPopupDrag = Boolean(dragKey);
  bookmarkPopup = openBookmarkPopup({
    owner: getWindow(), items: bookmarkItems(bookmarks, id, id ? 0 : start), x, y,
    folders: value.folders.filter(folder => bookmarks.some(item => item.id === folder.id && !item.parentId)),
    bar, barItems, dragKey, folderId: id || '',
    rendererUrl: getPopupRendererUrl()('bookmark-popup.html'),
    getFolderItems: key => bookmarkItems(bookmarks, key, 0),
    onOpen: (url, newTab) => {
      if (!bookmarks.some(item => item.url === url)) return;
      if (newTab) createTab(url, false);
      else navigate(getTabs().get(getActive()), url);
    },
    onContext: (key, position, host, dismiss) => {
      let renameKey;
      let deleted = false;
      const [width, height] = host.getContentSize();
      buildBookmarkMenu(key, item => { renameKey = item.id ?? item.url; }, () => { deleted = true; }, item => {
        if (item?.url) openBookmarkQuick(position, item.id ?? item.url);
      }).popup({
        window: host, callback: () => dismiss(renameKey, deleted),
        x: Math.round(Math.max(0, Math.min(position.x, width))),
        y: Math.round(Math.max(0, Math.min(position.y, height))),
      });
    },
    onDrop: value => {
      if (value.position === 'root') moveBookmarkToRoot(value.key);
      else reorderBookmark(value);
    },
    onRename: renameBookmark,
    isRootTarget: key => bookmarks.some(item => (item.id ?? item.url) === key && !item.parentId),
  });
}

function clearInvalid(value) {
  if (bookmarkLinkCheck.checking) return;
  const selected = new Set(Array.isArray(value?.keys) ? value.keys : []);
  const keys = invalidBookmarkKeys(bookmarks, bookmarkLinkCheck.results).filter(key => selected.has(key));
  if (!keys.length) return;
  const next = updateBookmarks(bookmarks, 'bookmark-delete-many', { keys }, httpUrl);
  saveBookmarks(next, t('bookmark.status.invalidCleared', { count: keys.length }));
}

function endDrag() {
  if (bookmarkPopup && !bookmarkPopup.isDestroyed() && bookmarkPopupDrag) bookmarkPopup.close();
  bookmarkPopupDrag = false;
}

function updatePopups() {
  bookmarkMenu?.update();
  bookmarkQuick?.update();
}

function updateQuick() {
  bookmarkQuick?.update();
}

function prewarmMenu() {
  bookmarkMenu?.prewarm();
}

function prewarmQuick() {
  bookmarkQuick?.prewarm();
}

function applyUpdate(action, value) {
  try {
    const next = updateBookmarks(bookmarks, action, value, httpUrl);
    saveBookmarks(action === 'bookmark-edit' ? withCachedIcons(next) : next);
  } catch (error) {
    bookmarkMessage = error.message;
    publish();
  }
}

function bindMenu(menu) {
  bookmarkMenu = menu;
}

function bindQuick(quick) {
  bookmarkQuick = quick;
}

  function loadBarMode() {
    try {
      const savedMode = fs.readFileSync(path.join(app.getPath('userData'), 'bookmark-bar-mode'), 'utf8').trim();
      if (['home', 'always', 'never'].includes(savedMode)) bookmarkBarMode = savedMode;
    } catch (error) {
      if (error.code !== 'ENOENT') bookmarkMessage = t('bookmark.error.readBarMode');
    }
  }

  return {
    loadBookmarks,
    loadBarMode,
    hydrateBookmarkIcons,
    saveBookmarks,
    withCachedIcons,
    syncBookmarkIconTheme,
    showBookmarkBar,
    setBookmarkBarMode,
    checkBookmarkUrls,
    syncBookmarkFavicons,
    exchangeBookmarks,
    toggleBookmark,
    refreshPageIcon,
    bookmarkQuickState,
    saveBookmarkQuick,
    removeBookmarkQuick,
    bookmarkMenuState,
    runBookmarkMenuAction,
    buildBookmarkFolderMenu,
    bookmarkCommand,
    buildBookmarkMenu,
    renameBookmark,
    showBookmarkContextMenu,
    reorderBookmark,
    showBookmarkPopup,
    clearInvalid,
    endDrag,
    updatePopups,
    updateQuick,
    prewarmMenu,
    prewarmQuick,
    applyUpdate,
    bindMenu,
    bindQuick,
    get bookmarks() { return bookmarks; },
    get bookmarkMessage() { return bookmarkMessage; },
    get bookmarkRevision() { return bookmarkRevision; },
    get bookmarkIconSyncing() { return bookmarkIconSyncing; },
    get bookmarkLinkCheck() { return bookmarkLinkCheck; },
    get bookmarkBarMode() { return bookmarkBarMode; },
    get bookmarkRenaming() { return bookmarkRenaming; },
    set bookmarkRenaming(value) { bookmarkRenaming = value; },
    get hasStorage() { return Boolean(bookmarkPath); },
  };
}

module.exports = { createBookmarkController };
