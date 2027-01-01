const { ipcMain } = require('electron');
const { createPopupWindow, isTrustedPopupEvent } = require('./popup-window');
const { onOwnerClosed } = require('./owner-lifecycle');

const panelWidth = 320;
const margin = 12;

function createSiteControls({ owner, rendererUrl, getState, onAction }) {
  let popup;
  let ready = false;
  let open = false;
  let panelHeight = 0;
  let anchor = { x: 0, y: 0 };

  const trusted = event => isTrustedPopupEvent(popup, event);

  function update() {
    if (!popup || popup.isDestroyed() || !ready || !open) return;
    popup.webContents.send('site-controls:state', getState());
  }

  function close(focusOwner = false) {
    if (!open) return;
    open = false;
    if (popup && !popup.isDestroyed()) popup.hide();
    if (focusOwner && !owner.isDestroyed()) owner.focus();
  }

  function place() {
    if (!popup || popup.isDestroyed() || !open || !panelHeight) return;
    const content = owner.getContentBounds();
    const width = panelWidth + margin * 2;
    const height = Math.ceil(panelHeight) + margin * 2;
    const left = content.x + Math.max(8, Math.min(anchor.x, content.width - panelWidth - 8));
    const top = content.y + Math.max(8, Math.min(anchor.y, content.height - panelHeight - 8));
    popup.setBounds({ x: Math.round(left - margin), y: Math.round(top - margin), width, height });
    if (!popup.isVisible()) {
      popup.show();
      popup.focus();
    }
  }

  function ensurePopup() {
    if (popup && !popup.isDestroyed()) return;
    ready = false;
    popup = createPopupWindow({ owner, preload: 'site-controls.js' });
    popup.on('blur', () => close(false));
    popup.on('closed', () => {
      ready = false;
      popup = undefined;
      if (open) open = false;
    });
    const href = typeof rendererUrl === 'function' ? rendererUrl() : rendererUrl;
    popup.loadURL(href).catch(() => close(false));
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
      panelHeight = value;
      place();
      return;
    }
    if (action === 'site-data') {
      close(true);
      onAction(action);
      return;
    }
    if (['zoom-in', 'zoom-out', 'zoom-reset'].includes(action)) {
      onAction(action);
      update();
    }
  }

  function openAt(point) {
    if (open) return;
    ensurePopup();
    anchor = point;
    open = true;
    if (ready) update();
  }

  const ownerEvents = ['move', 'resize', 'hide', 'minimize', 'enter-full-screen', 'leave-full-screen'];
  const closeOnOwnerEvent = () => close(false);
  for (const event of ownerEvents) owner.on(event, closeOnOwnerEvent);
  ipcMain.on('site-controls:action', handle);
  onOwnerClosed(owner, () => {
    for (const event of ownerEvents) owner.off(event, closeOnOwnerEvent);
    ipcMain.off('site-controls:action', handle);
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

module.exports = { createSiteControls };
