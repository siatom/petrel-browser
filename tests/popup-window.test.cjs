const assert = require('node:assert/strict');
const path = require('node:path');
const { POPUP_WINDOW_DEFAULTS, popupWindowOptions, hardenWindow, isTrustedPopupEvent, popupBootstrapUrl } = require('../src/main/popup-window');

const owner = { id: 'owner' };

// 默认选项：透明无边框、不可缩放移动、不进入任务栏，且启用沙箱与预加载脚本
const options = popupWindowOptions({ owner, preload: 'find.js' });
assert.equal(options.parent, owner);
assert.equal(options.frame, false);
assert.equal(options.transparent, true);
assert.equal(options.skipTaskbar, true);
for (const key of ['resizable', 'movable', 'minimizable', 'maximizable', 'hasShadow']) {
  assert.equal(options[key], false, key);
}
assert.equal(options.show, false);
assert.equal(options.backgroundColor, '#00000000');
assert.equal(options.webPreferences.sandbox, true);
assert.equal(options.webPreferences.preload, path.join(__dirname, '../src/preload/find.js'));

// 覆盖项可覆盖默认值并补充 webPreferences，且保留沙箱约束
const override = popupWindowOptions({ owner, preload: 'find.js', focusable: false, x: 1, y: 2, width: 3, height: 4, webPreferences: { additionalArguments: ['--x'] } });
assert.equal(override.focusable, false);
assert.deepEqual([override.x, override.y, override.width, override.height], [1, 2, 3, 4]);
assert.equal(override.webPreferences.sandbox, true);
assert.deepEqual(override.webPreferences.additionalArguments, ['--x']);

// 绝对路径预加载脚本不被拼接
const absolutePreload = path.join(__dirname, 'custom-preload.js');
assert.equal(popupWindowOptions({ owner, preload: absolutePreload }).webPreferences.preload, absolutePreload);

// 所有默认开关均被覆盖场景校验
assert.equal(Object.keys(POPUP_WINDOW_DEFAULTS).length, 10);

// hardenWindow：移除菜单、拒绝新窗口、阻止页面跳转
const calls = [];
const listeners = {};
const fakeWindow = {
  setMenu: value => calls.push(['setMenu', value]),
  webContents: {
    setWindowOpenHandler: handler => {
      calls.push(['windowOpenHandler', handler({ url: 'https://example.com' })]);
    },
    on: (event, handler) => { listeners[event] = handler; },
  },
};
assert.equal(hardenWindow(fakeWindow), fakeWindow);
assert.deepEqual(calls[0], ['setMenu', null]);
assert.deepEqual(calls[1], ['windowOpenHandler', { action: 'deny' }]);
let prevented = false;
listeners['will-navigate']({ preventDefault: () => { prevented = true; } });
assert.equal(prevented, true);

// isTrustedPopupEvent：仅接受弹层主框架消息
const mainFrame = { id: 'main' };
const popup = {
  isDestroyed: () => false,
  webContents: { mainFrame, send: () => {} },
};
assert.equal(isTrustedPopupEvent(popup, { sender: popup.webContents, senderFrame: mainFrame }), true);
assert.equal(isTrustedPopupEvent(popup, { sender: popup.webContents, senderFrame: { id: 'child' } }), false);
assert.equal(isTrustedPopupEvent(popup, { sender: {}, senderFrame: mainFrame }), false);
assert.equal(isTrustedPopupEvent(undefined, { sender: popup.webContents, senderFrame: mainFrame }), false);
assert.equal(isTrustedPopupEvent({ ...popup, isDestroyed: () => true }, { sender: popup.webContents, senderFrame: mainFrame }), false);

// popupBootstrapUrl：只写入合法的外观参数，保留原地址其他参数
const base = 'file:///app/dist/renderer/find-popup.html?foo=1';
const built = new URL(popupBootstrapUrl(base, {
  theme: 'dark',
  language: 'en-US',
  ui: { font: 'Inter', size: 'large' },
}));
assert.equal(built.searchParams.get('foo'), '1');
assert.equal(built.searchParams.get('theme'), 'dark');
assert.equal(built.searchParams.get('language'), 'en-US');
assert.equal(built.searchParams.get('uiFont'), 'Inter');
assert.equal(built.searchParams.get('uiSize'), 'large');

const filtered = new URL(popupBootstrapUrl(base, {
  theme: 'auto',
  language: '',
  ui: { font: '', size: 'huge' },
}));
assert.equal(filtered.searchParams.has('theme'), false);
assert.equal(filtered.searchParams.has('language'), false);
assert.equal(filtered.searchParams.has('uiFont'), false);
assert.equal(filtered.searchParams.has('uiSize'), false);

const empty = popupBootstrapUrl('http://localhost:5173/adblock-popup.html');
assert.equal(empty, 'http://localhost:5173/adblock-popup.html');

console.log('popup-window tests passed');
