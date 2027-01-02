const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

// 用最小桩替换 electron 与 popup-window，直接驱动书签菜单控制器的完整生命周期。
const electronPath = require.resolve('electron');
const popupWindowPath = require.resolve('../src/main/popup-window');
const originalElectron = require.cache[electronPath];
const originalPopupWindow = require.cache[popupWindowPath];

const ipc = new EventEmitter();
let popupWindow;

require.cache[electronPath] = {
  id: electronPath, filename: electronPath, loaded: true,
  exports: { ipcMain: ipc },
};
require.cache[popupWindowPath] = {
  id: popupWindowPath, filename: popupWindowPath, loaded: true,
  exports: {
    createPopupWindow: () => {
      const win = new EventEmitter();
      win.bounds = null;
      win.visible = false;
      win.hidden = 0;
      win.sent = [];
      win.destroyed = false;
      win.loadedUrl = '';
      win.isDestroyed = () => win.destroyed;
      win.isVisible = () => win.visible;
      win.setBounds = bounds => { win.bounds = bounds; };
      win.show = () => { win.visible = true; };
      win.hide = () => { win.visible = false; win.hidden += 1; };
      win.focus = () => { win.focused = (win.focused ?? 0) + 1; };
      win.loadURL = url => { win.loadedUrl = url; return Promise.resolve(); };
      win.webContents = {
        mainFrame: win,
        send: (channel, payload) => { win.sent.push({ channel, payload }); },
      };
      popupWindow = win;
      return win;
    },
    isTrustedPopupEvent: (popup, event) => event?.trusted === true && popup != null,
  },
};

const { createBookmarkMenu } = require('../src/main/bookmark-menu');

function main() {
  const owner = new EventEmitter();
  owner.isDestroyed = () => false;
  owner.focus = () => {};
  owner.getContentBounds = () => ({ x: 0, y: 0, width: 1200, height: 800 });

  const actions = [];
  const state = { item: { url: 'https://example.com' }, barMode: 'home' };
  const menu = createBookmarkMenu({
    owner,
    rendererUrl: 'petrel://bookmark-menu',
    getState: () => state,
    onAction: action => actions.push(action),
  });

  // 回归：index.js publishFull 会调用 bookmarkMenu?.update()，返回值必须暴露 update。
  assert.equal(typeof menu.update, 'function');
  assert.equal(typeof menu.open, 'function');
  assert.equal(typeof menu.close, 'function');
  assert.equal(typeof menu.prewarm, 'function');

  // 未打开时 update 为空操作。
  assert.doesNotThrow(() => menu.update());

  menu.open({ x: 40, y: 40 });
  assert.ok(popupWindow, 'open 后应创建弹层窗口');
  assert.equal(popupWindow.loadedUrl, 'petrel://bookmark-menu');

  // 尚未 ready 时 update 不应发送状态。
  menu.update();
  assert.equal(popupWindow.sent.length, 0);

  const trusted = { trusted: true };
  ipc.emit('bookmark-menu:action', trusted, 'ready');
  assert.equal(popupWindow.sent.length, 1);
  assert.equal(popupWindow.sent[0].channel, 'bookmark-menu:state');
  assert.deepEqual(popupWindow.sent[0].payload, state);

  // 已打开状态下 update 会把最新状态推给弹层。
  state.barMode = 'always';
  menu.update();
  assert.equal(popupWindow.sent.length, 2);
  assert.equal(popupWindow.sent[1].payload.barMode, 'always');

  // size 消息触发定位与显示。
  ipc.emit('bookmark-menu:action', trusted, 'size', 180);
  assert.equal(popupWindow.visible, true);
  assert.ok(popupWindow.bounds && popupWindow.bounds.width > 0 && popupWindow.bounds.height > 0);

  // 不可信事件被忽略。
  ipc.emit('bookmark-menu:action', { trusted: false }, 'run', 'delete');
  assert.deepEqual(actions, []);

  // 可信 run 消息关闭弹层并转发动作。
  ipc.emit('bookmark-menu:action', trusted, 'run', 'copy-url');
  assert.deepEqual(actions, ['copy-url']);
  assert.equal(popupWindow.visible, false);

  // 关闭后 update 不再发送。
  const before = popupWindow.sent.length;
  menu.update();
  assert.equal(popupWindow.sent.length, before);

  // 重新打开后收到 bar-mode 消息。
  menu.open({ x: 20, y: 60 });
  ipc.emit('bookmark-menu:action', trusted, 'bar-mode', 'always');
  assert.deepEqual(actions, ['copy-url', 'bookmark-bar-mode']);

  // 恢复模块缓存。
  if (originalElectron) require.cache[electronPath] = originalElectron;
  else delete require.cache[electronPath];
  if (originalPopupWindow) require.cache[popupWindowPath] = originalPopupWindow;
  else delete require.cache[popupWindowPath];

  console.log('bookmark-menu tests passed');
}

try {
  main();
} catch (error) {
  if (originalElectron) require.cache[electronPath] = originalElectron;
  else delete require.cache[electronPath];
  if (originalPopupWindow) require.cache[popupWindowPath] = originalPopupWindow;
  else delete require.cache[popupWindowPath];
  throw error;
}
