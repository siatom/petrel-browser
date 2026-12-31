const { ipcMain } = require('electron');
const { createPopupWindow, isTrustedPopupEvent } = require('./popup-window');
const { onOwnerClosed } = require('./owner-lifecycle');

const width = 54;
const height = 54;

function createFullscreenExit({ owner, rendererUrl }) {
  let popup;
  let bounds;

  const resolveUrl = () => (typeof rendererUrl === 'function' ? rendererUrl() : rendererUrl);

  const trusted = event => isTrustedPopupEvent(popup, event);

  function handle(event, action) {
    if (!trusted(event) || action !== 'exit' || owner.isDestroyed()) return;
    if (owner.isFullScreen()) owner.setFullScreen(false);
  }

  function ensurePopup() {
    if (popup && !popup.isDestroyed()) return;
    popup = createPopupWindow({ owner, preload: 'fullscreen-exit.js', focusable: false });
    popup.on('closed', () => {
      popup = undefined;
      bounds = undefined;
    });
    popup.loadURL(resolveUrl()).catch(() => {});
  }

  function show(target) {
    ensurePopup();
    const next = {
      x: target.x + Math.round((target.width - width) / 2),
      y: target.y + 2,
      width,
      height,
    };
    if (bounds && ['x', 'y', 'width', 'height'].every(key => bounds[key] === next[key])) {
      if (!popup.isVisible()) popup.showInactive();
      return;
    }
    bounds = next;
    popup.setBounds(next);
    if (!popup.isVisible()) popup.showInactive();
  }

  function hide() {
    if (popup && !popup.isDestroyed() && popup.isVisible()) popup.hide();
  }

  function isVisible() {
    return Boolean(popup && !popup.isDestroyed() && popup.isVisible());
  }

  function destroy() {
    if (popup && !popup.isDestroyed()) popup.destroy();
    popup = undefined;
    bounds = undefined;
  }

  ipcMain.on('fullscreen-exit:action', handle);
  onOwnerClosed(owner, () => {
    ipcMain.off('fullscreen-exit:action', handle);
    destroy();
  });

  return { show, hide, isVisible, destroy, prewarm: ensurePopup };
}

module.exports = { createFullscreenExit };
