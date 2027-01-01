const { ipcMain } = require('electron');
const { createPopupWindow, isTrustedPopupEvent } = require('./popup-window');
const { onOwnerClosed } = require('./owner-lifecycle');

function bookmarkItems(bookmarks, parentId, start) {
  const children = new Map();
  for (const item of bookmarks) {
    if (!children.has(item.parentId)) children.set(item.parentId, []);
    children.get(item.parentId).push(item);
  }
  const build = parent => (children.get(parent) ?? []).map(item => ({
    key: item.id ?? item.url, title: item.title, url: item.url, favicon: item.favicon,
    ...(item.id && { children: build(item.id) }),
  }));
  return build(parentId).slice(start);
}

function openBookmarkPopup({ owner, rendererUrl, items, x, y, folders, bar, barItems, getFolderItems, onOpen, onContext, onDrop, onRename, isRootTarget, dragKey, folderId }) {
  let rootFolderId = typeof folderId === 'string' ? folderId : '';
  // 弹层铺满宿主内容区，便于接收书签栏区域的拖拽与悬停事件。
  const popup = createPopupWindow({ owner, preload: 'bookmark-popup.js', ...owner.getContentBounds() });
  const keys = new Map();
  const collect = entries => {
    for (const item of entries) {
      keys.set(item.key, item);
      if (item.children) collect(item.children);
    }
  };
  collect(items);
  const removeItem = key => {
    const remove = entries => {
      const index = entries.findIndex(entry => entry.key === key);
      if (index >= 0) return entries.splice(index, 1)[0];
      for (const entry of entries) {
        const removed = entry.children && remove(entry.children);
        if (removed) return removed;
      }
    };
    const removed = remove(items);
    if (!removed) return;
    const forget = entry => { keys.delete(entry.key); entry.children?.forEach(forget); };
    forget(removed);
  };
  let contextOpen = false;
  let windowReady = false;
  let viewReady = false;
  const close = () => { if (!popup.isDestroyed()) popup.close(); };
  const reveal = () => {
    if (popup.isDestroyed() || popup.isVisible() || !windowReady) return;
    if (dragKey) { popup.showInactive(); return; }
    if (!viewReady) return;
    popup.show();
    popup.focus();
  };
  const action = (event, command, value) => {
    if (!isTrustedPopupEvent(popup, event)) return;
    if (command === 'ready') { event.sender.send('bookmark-popup:items', { items, x, y, folders, bar, barItems, dragKey, folderId: rootFolderId }); return; }
    if (command === 'view-ready') { viewReady = true; reveal(); return; }
    if (command === 'switch' && !contextOpen) {
      const folder = folders.find(entry => entry.id === value);
      if (!folder) return;
      items = getFolderItems(folder.id);
      rootFolderId = folder.id;
      keys.clear();
      collect(items);
      event.sender.send('bookmark-popup:items', { items, x: folder.left, y: folder.bottom, folderId: rootFolderId });
      return;
    }
    if (command === 'close') { close(); return; }
    if (command === 'drop' && typeof value?.key === 'string' && ['before', 'after', 'inside', 'root'].includes(value.position)) {
      const { key, position } = value;
      const targetKey = typeof value.targetKey === 'string' ? value.targetKey : '';
      const valid = position === 'root'
        || (['before', 'after'].includes(position) && (keys.has(targetKey) || isRootTarget?.(targetKey)))
        || (position === 'inside' && (keys.has(targetKey) || targetKey === rootFolderId || folders.some(folder => folder.id === targetKey)));
      if (valid) {
        close();
        onDrop({ key, targetKey: targetKey || undefined, position });
      }
      return;
    }
    const item = keys.get(value?.key);
    if (!item) return;
    if (command === 'open' && item.url) {
      close();
      onOpen(item.url, value.newTab === true);
    }
    if (command === 'context' && Number.isFinite(value.x) && Number.isFinite(value.y)) {
      if (contextOpen) return;
      contextOpen = true;
      popup.off('blur', close);
      onContext(item.key, { x: value.x, y: value.y }, popup, (renameKey, deleted) => {
        if (popup.isDestroyed()) return;
        if (deleted) {
          removeItem(item.key);
          contextOpen = false;
          popup.on('blur', close);
          popup.focus();
          popup.webContents.send('bookmark-popup:removed', item.key);
          return;
        }
        if (renameKey !== item.key) { close(); return; }
        contextOpen = false;
        popup.on('blur', close);
        popup.focus();
        popup.webContents.send('bookmark-popup:rename', item.key);
      });
    }
    if (command === 'rename' && typeof value.title === 'string' && value.title.trim() && value.title.length <= 256) {
      const title = onRename({ key: item.key, title: value.title });
      if (typeof title !== 'string') return;
      item.title = title;
      event.sender.send('bookmark-popup:renamed', { key: item.key, title });
    }
  };
  ipcMain.on('bookmark-popup:action', action);
  popup.once('ready-to-show', () => {
    windowReady = true;
    reveal();
  });
  popup.on('blur', close);
  for (const event of ['move', 'resize']) owner.on(event, close);
  const stopOwnerClosed = onOwnerClosed(owner, close);
  popup.on('closed', () => {
    ipcMain.off('bookmark-popup:action', action);
    for (const event of ['move', 'resize']) owner.off(event, close);
    stopOwnerClosed();
  });
  const href = typeof rendererUrl === 'function' ? rendererUrl() : rendererUrl;
  popup.loadURL(href).catch(close);
  return popup;
}

module.exports = { bookmarkItems, openBookmarkPopup };
