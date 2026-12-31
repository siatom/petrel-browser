const path = require('node:path');
const { BrowserWindow, ipcMain } = require('electron');

const menuWidth = 300;
const margin = 12;

function createToolsMenu({ owner, rendererUrl, getState, onAction, onOpenChange }) {
  let popup;
  let ready = false;
  let open = false;
  let menuHeight = 0;
  let anchor = { x: 0, y: 0 };

  const trusted = event => popup && !popup.isDestroyed() &&
    event.sender === popup.webContents && event.senderFrame === popup.webContents.mainFrame;

  function update() {
    if (!popup || popup.isDestroyed() || !ready || !open) return;
    popup.webContents.send('tools-menu:state', getState());
  }

  function close(focusOwner = false) {
    if (!open) return;
    open = false;
    if (popup && !popup.isDestroyed()) popup.hide();
    onOpenChange(false);
    if (focusOwner && !owner.isDestroyed()) owner.focus();
  }

  function place() {
    if (!popup || popup.isDestroyed() || !open || !menuHeight) return;
    const content = owner.getContentBounds();
    const width = menuWidth + margin * 2;
    const height = Math.ceil(menuHeight) + margin * 2;
    const left = content.x + Math.max(8, Math.min(anchor.x, content.width - menuWidth - 8));
    const top = content.y + Math.max(8, Math.min(anchor.y, content.height - menuHeight - 8));
    popup.setBounds({
      x: Math.round(left - margin),
      y: Math.round(top - margin),
      width,
      height,
    });
    if (!popup.isVisible()) {
      popup.show();
      popup.focus();
    }
  }

  function ensurePopup() {
    if (popup && !popup.isDestroyed()) return;
    ready = false;
    popup = new BrowserWindow({
      parent: owner, show: false, frame: false, transparent: true, backgroundColor: '#00000000',
      resizable: false, movable: false, minimizable: false, maximizable: false,
      skipTaskbar: true, hasShadow: false,
      webPreferences: { sandbox: true, preload: path.join(__dirname, '../preload/tools-menu.js') },
    });
    popup.setMenu(null);
    popup.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    popup.webContents.on('will-navigate', event => event.preventDefault());
    popup.on('blur', () => close(false));
    popup.on('closed', () => {
      ready = false;
      popup = undefined;
      if (open) {
        open = false;
        onOpenChange(false);
      }
    });
    popup.loadURL(rendererUrl).catch(() => close(false));
  }

  function handle(event, action, value) {
    if (!trusted(event)) return;
    if (action === 'ready') {
      ready = true;
      if (open) update();
      return;
    }
    if (!open) return;
    if (action === 'close') {
      close(true);
      return;
    }
    if (action === 'size' && Number.isFinite(value) && value > 0 && value < 2000) {
      menuHeight = value;
      place();
      return;
    }
    if (['zoom-in', 'zoom-out', 'zoom-reset', 'theme-set'].includes(action)) {
      onAction(action, value);
      update();
      return;
    }
    if (action === 'run' && typeof value === 'string') {
      close(true);
      onAction(value);
    }
  }

  function openAt(point) {
    if (open) return;
    ensurePopup();
    anchor = point;
    open = true;
    onOpenChange(true);
    if (ready) update();
  }

  const ownerEvents = ['move', 'resize', 'hide', 'minimize', 'enter-full-screen', 'leave-full-screen'];
  const closeOnOwnerEvent = () => close(false);
  for (const event of ownerEvents) owner.on(event, closeOnOwnerEvent);
  ipcMain.on('tools-menu:action', handle);
  owner.once('closed', () => {
    for (const event of ownerEvents) owner.off(event, closeOnOwnerEvent);
    ipcMain.off('tools-menu:action', handle);
    if (popup && !popup.isDestroyed()) popup.destroy();
  });

  return {
    open: openAt,
    close: () => close(false),
    update,
    isOpen: () => open,
    prewarm: ensurePopup,
  };
}

module.exports = { createToolsMenu };
