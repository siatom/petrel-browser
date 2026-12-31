const path = require('node:path');
const { BrowserWindow, ipcMain } = require('electron');

const panelWidth = 320;
const margin = 12;

// 页内查找弹窗：宿主窗口的独立透明子窗口，负责在地址栏下方右侧悬浮显示。
function createFindPopup({ owner, rendererUrl, getState, getTop, onFind, onClose, handleInput }) {
  let popup;
  let ready = false;
  let open = false;
  let panelHeight = 0;
  let pendingFocus = false;
  let lastStateKey = '';

  const trusted = event => popup && !popup.isDestroyed() &&
    event.sender === popup.webContents && event.senderFrame === popup.webContents.mainFrame;

  function sendState() {
    if (!popup || popup.isDestroyed() || !ready || !open) return;
    const state = getState();
    if (!state) return;
    const key = JSON.stringify(state);
    if (key === lastStateKey) return;
    lastStateKey = key;
    popup.webContents.send('find-popup:state', state);
  }

  function deliverFocus() {
    if (!pendingFocus || !open || !ready || !popup || popup.isDestroyed() || !popup.isVisible()) return;
    pendingFocus = false;
    popup.focus();
    popup.webContents.send('find-popup:focus');
  }

  function place() {
    if (!popup || popup.isDestroyed() || !open || !panelHeight) return;
    const content = owner.getContentBounds();
    const width = panelWidth + margin * 2;
    const height = Math.ceil(panelHeight) + margin * 2;
    // getTop() 返回面板顶部相对内容区顶部的偏移，窗口本身额外包含透明阴影边距。
    const windowY = Math.max(0, Math.min(getTop() - margin, content.height - height));
    const left = content.x + Math.max(0, content.width - width);
    popup.setBounds({
      x: Math.round(left),
      y: Math.round(content.y + windowY),
      width,
      height,
    });
    if (!popup.isVisible()) {
      if (pendingFocus) popup.show();
      else popup.showInactive();
    }
    deliverFocus();
  }

  function show() {
    if (!open) {
      open = true;
      pendingFocus = true;
      lastStateKey = '';
      ensurePopup();
      if (ready) sendState();
      place();
      return;
    }
    sendState();
  }

  function hide() {
    if (!open) return;
    open = false;
    pendingFocus = false;
    lastStateKey = '';
    if (popup && !popup.isDestroyed()) popup.hide();
  }

  function focus() {
    if (!open) return;
    pendingFocus = true;
    deliverFocus();
  }

  function ensurePopup() {
    if (popup && !popup.isDestroyed()) return;
    ready = false;
    lastStateKey = '';
    popup = new BrowserWindow({
      parent: owner, show: false, frame: false, transparent: true, backgroundColor: '#00000000',
      resizable: false, movable: false, minimizable: false, maximizable: false,
      skipTaskbar: true, hasShadow: false,
      webPreferences: { sandbox: true, preload: path.join(__dirname, '../preload/find.js') },
    });
    popup.setMenu(null);
    popup.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    popup.webContents.on('will-navigate', event => event.preventDefault());
    if (handleInput) popup.webContents.on('before-input-event', handleInput);
    popup.on('closed', () => {
      ready = false;
      popup = undefined;
      lastStateKey = '';
      if (open) {
        open = false;
        pendingFocus = false;
        onClose();
      }
    });
    popup.loadURL(rendererUrl).catch(() => {
      if (open) onClose();
    });
  }

  function handle(event, action, value) {
    if (!trusted(event)) return;
    if (action === 'ready') {
      ready = true;
      if (open) {
        sendState();
        place();
      }
      return;
    }
    if (action === 'size' && Number.isFinite(value) && value > 0 && value < 2000) {
      const next = Math.ceil(value);
      if (next === panelHeight) return;
      panelHeight = next;
      place();
      return;
    }
    if (!open) return;
    if (action === 'close') {
      onClose();
      return;
    }
    if (action === 'find') onFind(value);
  }

  const onOwnerMove = () => place();
  for (const event of ['move', 'resize']) owner.on(event, onOwnerMove);
  ipcMain.on('find-popup:action', handle);
  owner.once('closed', () => {
    for (const event of ['move', 'resize']) owner.off(event, onOwnerMove);
    ipcMain.off('find-popup:action', handle);
    if (popup && !popup.isDestroyed()) popup.destroy();
  });

  return {
    show,
    hide,
    focus,
    update: sendState,
    reposition: place,
    isOpen: () => open,
    prewarm: ensurePopup,
  };
}

module.exports = { createFindPopup };
