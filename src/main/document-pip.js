const { BaseWindow, WebContentsView, nativeTheme } = require('electron');

const DEFAULT_WIDTH = 360;
const DEFAULT_HEIGHT = 240;
const MIN_WIDTH = 200;
const MIN_HEIGHT = 120;
const hostsByOpener = new Map();

// Electron 尚未原生承载 Document Picture-in-Picture 窗口：接管 Chromium 创建的子 WebContents，
// 放进独立置顶窗口展示，并在关闭时销毁内容以触发原页面的 pagehide 与元素回流。
function openDocumentPictureInPicture({ opener, contents, width, height }) {
  if (!opener || opener.isDestroyed() || !contents || contents.isDestroyed()) return null;
  const initialWidth = Number.isFinite(width) && width > 0 ? Math.max(MIN_WIDTH, Math.round(width)) : DEFAULT_WIDTH;
  const initialHeight = Number.isFinite(height) && height > 0 ? Math.max(MIN_HEIGHT, Math.round(height)) : DEFAULT_HEIGHT;
  const host = new BaseWindow({
    width: initialWidth,
    height: initialHeight,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    show: false,
    alwaysOnTop: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1d2320' : '#f5f4ee',
  });
  host.setMenu(null);
  const view = new WebContentsView({ webContents: contents });
  host.contentView.addChildView(view);
  const syncBounds = () => {
    if (host.isDestroyed()) return;
    const [contentWidth, contentHeight] = host.getContentSize();
    view.setBounds({ x: 0, y: 0, width: contentWidth, height: contentHeight });
  };
  host.on('resize', syncBounds);
  syncBounds();

  // 托管窗口只展示页面移交的画中画内容，不开放导航与新窗口能力。
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', event => event.preventDefault());
  const applyTitle = title => {
    if (host.isDestroyed() || !title || title === 'about:blank') return;
    host.setTitle(title);
  };
  contents.on('page-title-updated', (_event, title) => applyTitle(title));
  applyTitle(contents.getTitle());
  applyTitle(opener.getTitle());

  let closingContents = false;
  let cleaned = false;
  const closeContents = () => {
    if (closingContents) return;
    closingContents = true;
    if (!contents.isDestroyed()) contents.close();
  };
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    const hosts = hostsByOpener.get(opener.id);
    if (hosts) {
      hosts.delete(host);
      if (!hosts.size) hostsByOpener.delete(opener.id);
    }
    if (!host.isDestroyed()) host.destroy();
  };
  let hosts = hostsByOpener.get(opener.id);
  if (!hosts) {
    hosts = new Set();
    hostsByOpener.set(opener.id, hosts);
  }
  hosts.add(host);
  host.on('close', closeContents);
  host.on('closed', () => {
    closeContents();
    cleanup();
  });
  contents.on('destroyed', cleanup);
  host.showInactive();
  return host;
}

function closeHosts(hosts) {
  if (!hosts) return;
  for (const host of hosts) {
    host.emit('close');
    if (!host.isDestroyed()) host.close();
  }
}

function closeDocumentPictureInPicture(opener) {
  if (!opener) return;
  const hosts = hostsByOpener.get(opener.id);
  if (!hosts) return;
  hostsByOpener.delete(opener.id);
  closeHosts(hosts);
}

function closeAllDocumentPictureInPicture() {
  for (const openerId of [...hostsByOpener.keys()]) {
    const hosts = hostsByOpener.get(openerId);
    hostsByOpener.delete(openerId);
    closeHosts(hosts);
  }
}

module.exports = {
  openDocumentPictureInPicture,
  closeDocumentPictureInPicture,
  closeAllDocumentPictureInPicture,
};
