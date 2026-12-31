const path = require('node:path');

const PRELOAD_DIR = path.join(__dirname, '../preload');

// 覆盖网页的透明子窗口共用同一组窗口开关，避免各弹层重复声明或遗漏。
const POPUP_WINDOW_DEFAULTS = {
  show: false,
  frame: false,
  transparent: true,
  backgroundColor: '#00000000',
  resizable: false,
  movable: false,
  minimizable: false,
  maximizable: false,
  skipTaskbar: true,
  hasShadow: false,
};

function popupWindowOptions({ owner, preload, preloadDir = PRELOAD_DIR, ...overrides }) {
  const webPreferences = {
    sandbox: true,
    preload: preload ? (path.isAbsolute(preload) ? preload : path.join(preloadDir, preload)) : undefined,
    ...(overrides.webPreferences ?? {}),
  };
  return { parent: owner, ...POPUP_WINDOW_DEFAULTS, ...overrides, webPreferences };
}

// 统一加固子窗口：不提供应用菜单，并禁止页面打开新窗口或跳转到其他地址。
function hardenWindow(win) {
  win.setMenu(null);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  return win;
}

function createPopupWindow(options) {
  const { BrowserWindow } = require('electron');
  return hardenWindow(new BrowserWindow(popupWindowOptions(options)));
}

function isTrustedPopupEvent(popup, event) {
  return Boolean(popup && !popup.isDestroyed() &&
    event.sender === popup.webContents && event.senderFrame === popup.webContents.mainFrame);
}

// 独立窗口通过 URL 参数完成首帧外观初始化，与模态对话框使用同一套参数名。
function popupBootstrapUrl(href, { theme, language, ui } = {}) {
  const url = new URL(href);
  if (theme === 'dark' || theme === 'light') url.searchParams.set('theme', theme);
  if (typeof language === 'string' && language) url.searchParams.set('language', language);
  if (typeof ui?.font === 'string' && ui.font) url.searchParams.set('uiFont', ui.font);
  if (['small', 'standard', 'large'].includes(ui?.size)) url.searchParams.set('uiSize', ui.size);
  return url.href;
}

module.exports = {
  POPUP_WINDOW_DEFAULTS,
  popupWindowOptions,
  hardenWindow,
  createPopupWindow,
  isTrustedPopupEvent,
  popupBootstrapUrl,
};
