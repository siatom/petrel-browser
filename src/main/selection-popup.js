const { isTrustedPopupEvent } = require('./popup-window');
const { onOwnerClosed: subscribeOwnerClosed } = require('./owner-lifecycle');

const MAX_SELECTION_CHARS = 2000;
const MAX_POPUP_HEIGHT = 1000;
const POPUP_WIDTH = 280;
const INITIAL_HEIGHT = 52;
const SELECTION_GAP = 8;
const FALLBACK_BOUNDS = Object.freeze({ x: 0, y: 0, width: 1280, height: 800 });
const ACTION_CHANNEL = 'selection-popup:action';
const STATE_CHANNEL = 'selection-popup:state';
const ACTIONS = Object.freeze(['ask', 'summarize', 'explain', 'translate']);

function removeListener(emitter, event, handler) {
  if (!emitter) return;
  if (typeof emitter.off === 'function') emitter.off(event, handler);
  else if (typeof emitter.removeListener === 'function') emitter.removeListener(event, handler);
}

function normalizeText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

// 按字符（码点）截断，避免把代理对切成半个字符。
function truncateChars(value, max) {
  const chars = Array.from(value);
  return chars.length > max ? chars.slice(0, max).join('') : value;
}

function validRect(rect) {
  return Boolean(rect && typeof rect === 'object') &&
    ['x', 'y', 'width', 'height'].every(key => Number.isFinite(rect[key])) &&
    rect.width >= 0 && rect.height >= 0;
}

function clamp(value, min, max) {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

function readBounds(owner, screen) {
  if (owner && typeof owner.getContentBounds === 'function' &&
    !(typeof owner.isDestroyed === 'function' && owner.isDestroyed())) {
    try {
      const bounds = owner.getContentBounds();
      if (bounds && ['x', 'y', 'width', 'height'].every(key => Number.isFinite(bounds[key])) &&
        bounds.width > 0 && bounds.height > 0) return bounds;
    } catch {
      // 忽略宿主窗口不可用时的异常，走屏幕工作区回退。
    }
  }
  try {
    const area = typeof screen?.getPrimaryDisplay === 'function' ? screen.getPrimaryDisplay()?.workArea : null;
    if (area && ['x', 'y', 'width', 'height'].every(key => Number.isFinite(area[key])) &&
      area.width > 0 && area.height > 0) return area;
  } catch {
    // 忽略屏幕信息不可用。
  }
  return FALLBACK_BOUNDS;
}

// 划词浮条：打开时按需创建透明子窗口，关闭（失焦 / Esc / 完成动作）立即销毁，绝不复用隐藏窗口。
// 所有 electron 依赖都可由 deps 注入，模块顶层不触碰 electron，加载后不创建任何定时器或全局监听。
function createSelectionPopup({ owner, rendererUrl, onAction, getAppearance, deps } = {}) {
  const injected = deps && typeof deps === 'object' ? deps : {};
  const needsElectron = !injected.ipcMain || typeof injected.createWindow !== 'function';
  const electron = needsElectron ? require('electron') : null;
  const ipcMain = injected.ipcMain || (electron ? electron.ipcMain : undefined);
  const screen = injected.screen || (electron ? electron.screen : undefined);
  const createWindow = typeof injected.createWindow === 'function'
    ? injected.createWindow
    : () => {
      const { createPopupWindow } = require('./popup-window');
      return createPopupWindow({ owner, preload: 'selection.js' });
    };

  let popup = null;
  let session = null;
  let windowHandlers = null;
  let created = 0;
  let destroyed = 0;
  let attached = false;
  let stopOwnerClosed = null;
  let disposed = false;
  let ownerGone = false;

  function resolveUrl() {
    try {
      const href = typeof rendererUrl === 'function' ? rendererUrl() : rendererUrl;
      return typeof href === 'string' ? href : '';
    } catch {
      return '';
    }
  }

  function resolveAppearance(payload) {
    let base = {};
    if (typeof getAppearance === 'function') {
      try {
        base = getAppearance() || {};
      } catch {
        base = {};
      }
    }
    const nested = payload && typeof payload.appearance === 'object' && payload.appearance ? payload.appearance : {};
    const pick = key => (nested[key] !== undefined ? nested[key]
      : payload && payload[key] !== undefined ? payload[key] : base[key]);
    const dark = pick('dark');
    const theme = pick('theme');
    return {
      dark: dark === true || dark === 'dark' || (dark === undefined && theme === 'dark'),
      language: pick('language'),
      ui: pick('ui'),
    };
  }

  function computeBounds(current) {
    const content = readBounds(owner, screen);
    const width = POPUP_WIDTH;
    const height = current.height;
    if (!current.rect) {
      // 无有效选区坐标：回退到内容区顶部居中。
      return {
        x: Math.round(content.x + Math.max(0, (content.width - width) / 2)),
        y: Math.round(content.y),
        width,
        height,
      };
    }
    const { rect } = current;
    const left = content.x + rect.x;
    const top = content.y + rect.y;
    const bottom = top + rect.height;
    const x = clamp(Math.round(left + (rect.width - width) / 2), content.x, content.x + content.width - width);
    // 浮条优先贴在选区上方 8px；越过内容区上边界则翻转到选区下方，最后整体 clamp 在内容区内。
    let y = Math.round(top - SELECTION_GAP - height);
    if (y < content.y) y = Math.round(bottom + SELECTION_GAP);
    y = clamp(y, content.y, content.y + content.height - height);
    return { x, y, width, height };
  }

  function place() {
    if (!popup || !session || popup.isDestroyed()) return;
    popup.setBounds(computeBounds(session));
  }

  function sendState() {
    if (!popup || !session || session.ready !== true || popup.isDestroyed()) return;
    popup.webContents.send(STATE_CHANNEL, {
      text: session.text,
      dark: session.appearance.dark,
      language: session.appearance.language,
      ui: session.appearance.ui,
    });
  }

  function clearWindowListeners(win) {
    const handlers = windowHandlers;
    windowHandlers = null;
    if (!win || !handlers) return;
    removeListener(win, 'blur', handlers.onBlur);
    removeListener(win, 'closed', handlers.onClosed);
  }

  // 模块级监听（ipcMain 与 owner）随弹层会话挂载/卸载：任何时刻最多一份，绝不在 open/close 间累积。
  function attach() {
    if (attached || disposed || ownerGone) return;
    attached = true;
    if (ipcMain && typeof ipcMain.on === 'function') ipcMain.on(ACTION_CHANNEL, handle);
    if (owner && typeof owner.once === 'function') stopOwnerClosed = subscribeOwnerClosed(owner, onOwnerClosed);
  }

  function detach() {
    if (!attached) return;
    attached = false;
    removeListener(ipcMain, ACTION_CHANNEL, handle);
    if (stopOwnerClosed) {
      stopOwnerClosed();
      stopOwnerClosed = null;
    }
  }

  // 只销毁当前浮条窗口并释放其渲染进程；模块仍可继续服务下一次 open。
  function destroyPopup() {
    const win = popup;
    if (!win) {
      session = null;
      return false;
    }
    popup = null;
    session = null;
    clearWindowListeners(win);
    destroyed += 1;
    detach();
    if (typeof win.isDestroyed !== 'function' || !win.isDestroyed()) {
      if (typeof win.destroy === 'function') win.destroy();
    }
    return true;
  }

  function teardownForOwner() {
    ownerGone = true;
    destroyPopup();
    detach();
  }

  function onOwnerClosed() {
    teardownForOwner();
  }

  function handle(event, action, value) {
    if (!popup || !session) return;
    if (!isTrustedPopupEvent(popup, event)) return;
    if (action === 'ready') {
      session.ready = true;
      sendState();
      return;
    }
    if (action === 'size') {
      if (!Number.isFinite(value) || value <= 0 || value >= MAX_POPUP_HEIGHT) return;
      const height = Math.max(Math.ceil(value), 1);
      if (height === session.height) return;
      session.height = height;
      place();
      return;
    }
    if (action === 'close') {
      destroyPopup();
      return;
    }
    if (action === 'action' && ACTIONS.includes(value)) {
      const win = popup;
      const payload = { action: value, text: session.text };
      try {
        if (typeof onAction === 'function') onAction(payload);
      } finally {
        // onAction 内部若已重新 open，则不要销毁新窗口。
        if (popup === win) destroyPopup();
      }
    }
  }

  function open(payload) {
    if (disposed || ownerGone) return false;
    if (owner && typeof owner.isDestroyed === 'function' && owner.isDestroyed()) return false;
    const raw = normalizeText(payload && payload.text);
    if (!raw) return false;
    // 防重入：已有存活窗口先销毁旧窗口再按需新建，绝不复用隐藏窗口。
    if (popup) destroyPopup();

    const rect = validRect(payload && payload.rect) ? payload.rect : null;
    const text = truncateChars(raw, MAX_SELECTION_CHARS);
    const nextSession = {
      text,
      rect,
      appearance: resolveAppearance(payload),
      height: INITIAL_HEIGHT,
      ready: false,
    };

    let win;
    try {
      win = createWindow();
    } catch {
      return false;
    }
    if (!win) return false;

    popup = win;
    session = nextSession;
    created += 1;
    attach();

    const onBlur = () => {
      if (popup === win) destroyPopup();
    };
    const onClosed = () => {
      // 窗口被外部销毁（系统关闭等）：同步清理状态，避免 active 残留。
      if (popup !== win) return;
      popup = null;
      session = null;
      clearWindowListeners(win);
      destroyed += 1;
      detach();
    };
    windowHandlers = { onBlur, onClosed };
    if (typeof win.on === 'function') {
      win.on('blur', onBlur);
      win.on('closed', onClosed);
    }

    win.setBounds(computeBounds(session));
    const href = resolveUrl();
    if (href && typeof win.loadURL === 'function') {
      let loading;
      try {
        loading = win.loadURL(href);
      } catch {
        loading = null;
      }
      if (loading && typeof loading.catch === 'function') {
        loading.catch(() => {
          if (popup === win) destroyPopup();
        });
      }
    }
    // 首帧以 showInactive 显示：不抢焦点，不破坏页面选区与滚动。
    if (typeof win.showInactive === 'function' && !win.isDestroyed()) win.showInactive();
    return true;
  }

  function close() {
    return destroyPopup();
  }

  function isOpen() {
    return Boolean(popup && session && !(typeof popup.isDestroyed === 'function' && popup.isDestroyed()));
  }

  function destroy() {
    disposed = true;
    destroyPopup();
    detach();
  }

  function stats() {
    return { active: isOpen() ? 1 : 0, created, destroyed };
  }

  attach();

  return { open, close, isOpen, destroy, stats };
}

module.exports = { createSelectionPopup, MAX_SELECTION_CHARS, POPUP_WIDTH, INITIAL_HEIGHT };
