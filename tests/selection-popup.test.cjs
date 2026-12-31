const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const MODULE_PATH = require.resolve('../src/main/selection-popup');
const SOURCE = require('node:fs').readFileSync(MODULE_PATH, 'utf8');

function timerCount() {
  const info = typeof process.getActiveResourcesInfo === 'function' ? process.getActiveResourcesInfo() : [];
  return info.filter(name => name === 'Timeout' || name === 'Interval' || name === 'Immediate').length;
}

function processListenerCount() {
  return process.eventNames().reduce((sum, name) => sum + process.listenerCount(name), 0);
}

// 性能契约：模块顶层不 require('electron')（纯 Node 下 require 成功即证明，electron 只在函数内按需加载）
assert.equal(/^[^\s/].*require\(\s*['"]electron['"]\s*\)/m.test(SOURCE), false, '模块顶层不得 require electron');
assert.equal((SOURCE.match(/require\(\s*['"]electron['"]\s*\)/g) || []).length, 1, 'electron 只应在缺省依赖解析处懒加载一次');
// 无定时器轮询：源码不含定时器 API，且 require 后不新增活跃资源
assert.equal(/setTimeout|setInterval|setImmediate/.test(SOURCE), false, '浮条模块不得使用定时器');
const timersBefore = timerCount();
const listenersBefore = processListenerCount();
const { createSelectionPopup, MAX_SELECTION_CHARS, POPUP_WIDTH, INITIAL_HEIGHT } = require(MODULE_PATH);
assert.equal(timerCount(), timersBefore, 'require 后不得新增定时器');
assert.equal(processListenerCount(), listenersBefore, 'require 后不得新增全局监听');
assert.equal(MAX_SELECTION_CHARS, 2000);
assert.equal(POPUP_WIDTH, 280);
assert.equal(INITIAL_HEIGHT, 52);

function totalListeners(emitter) {
  return emitter.eventNames().reduce((sum, name) => sum + emitter.listenerCount(name), 0);
}

const DEFAULT_OWNER_BOUNDS = { x: 100, y: 80, width: 1000, height: 700 };
const RECT = { x: 200, y: 300, width: 120, height: 20 };

class FakeOwner extends EventEmitter {
  constructor(bounds) {
    super();
    this.bounds = { ...bounds };
    this.destroyed = false;
  }
  getContentBounds() {
    return { ...this.bounds };
  }
  isDestroyed() {
    return this.destroyed;
  }
}

class FakeWindow extends EventEmitter {
  constructor(id) {
    super();
    this.id = id;
    this.destroyed = false;
    this.destroyCalls = 0;
    this.bounds = null;
    this.boundsHistory = [];
    this.loadedUrls = [];
    this.showInactiveCalls = 0;
    this.sent = [];
    this.mainFrame = { id: 'main-frame-' + id };
    this.webContents = {
      mainFrame: this.mainFrame,
      send: (channel, payload) => this.sent.push({ channel, payload }),
    };
  }
  isDestroyed() {
    return this.destroyed;
  }
  setBounds(bounds) {
    this.bounds = { ...bounds };
    this.boundsHistory.push({ ...bounds });
  }
  loadURL(href) {
    this.loadedUrls.push(href);
    return Promise.resolve();
  }
  showInactive() {
    this.showInactiveCalls += 1;
  }
  destroy() {
    this.destroyCalls += 1;
    this.destroyed = true;
    this.emit('closed');
  }
}

function createHarness({ bounds = DEFAULT_OWNER_BOUNDS, appearance } = {}) {
  const owner = new FakeOwner(bounds);
  const ipcMain = new EventEmitter();
  const createdWindows = [];
  const actions = [];
  const popup = createSelectionPopup({
    owner,
    rendererUrl: 'file:///app/dist/renderer/selection-popup.html?theme=dark&language=en-US',
    getAppearance: () => appearance ?? { dark: true, language: 'en-US', ui: { font: 'Inter', size: 'large' } },
    onAction: payload => actions.push(payload),
    deps: {
      ipcMain,
      createWindow: () => {
        const win = new FakeWindow(createdWindows.length + 1);
        createdWindows.push(win);
        return win;
      },
    },
  });
  const currentWindow = () => createdWindows[createdWindows.length - 1];
  const emit = (win, action, value, options = {}) => {
    const event = options.event ?? { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    ipcMain.emit('selection-popup:action', event, action, value);
  };
  return { owner, ipcMain, createdWindows, actions, popup, currentWindow, emit };
}

function boundsForOpen(payload, bounds) {
  const harness = createHarness({ bounds });
  assert.equal(harness.popup.open(payload), true);
  const win = harness.currentWindow();
  const result = { ...win.bounds };
  assert.equal(win.boundsHistory.length, 1, '首次定位只 setBounds 一次');
  harness.popup.destroy();
  assert.equal(harness.popup.isOpen(), false);
  return result;
}

// 1) 无选区 / 空文本 / 非字符串：open 返回 false 且不创建任何窗口
{
  const h = createHarness();
  assert.equal(h.popup.open({ text: '', rect: RECT }), false);
  assert.equal(h.popup.open({ text: '   \n\t  ', rect: RECT }), false);
  assert.equal(h.popup.open({ text: null, rect: RECT }), false);
  assert.equal(h.popup.open({ text: 42, rect: RECT }), false);
  assert.equal(h.popup.open({ rect: RECT }), false);
  assert.equal(h.popup.open(), false);
  assert.equal(h.createdWindows.length, 0, '空选区不得创建窗口');
  assert.equal(h.popup.isOpen(), false);
  assert.deepEqual(h.popup.stats(), { active: 0, created: 0, destroyed: 0 });
  assert.equal(h.popup.close(), false, '无窗口时 close 返回 false');
  h.popup.destroy();
  assert.equal(h.popup.open({ text: '已销毁后不可再打开', rect: RECT }), false);
  assert.equal(h.createdWindows.length, 0);
}

// 2) open 创建窗口、加载页面并以 showInactive 显示；默认定位在选区上方 8px 且横向居中
{
  const h = createHarness();
  assert.equal(h.popup.open({ text: '  选中文本  ', rect: RECT }), true);
  assert.equal(h.createdWindows.length, 1);
  const win = h.currentWindow();
  assert.equal(win.showInactiveCalls, 1, '首帧必须 showInactive');
  assert.match(win.loadedUrls[0], /selection-popup\.html/);
  // 选区屏幕坐标：x=100+200=300, y=80+300=380, width=120, height=20
  // 横向：300 + (120-280)/2 = 220；纵向：380 - 8 - 52 = 320
  assert.deepEqual(win.bounds, { x: 220, y: 320, width: 280, height: 52 });
  assert.equal(h.popup.isOpen(), true);
  assert.deepEqual(h.popup.stats(), { active: 1, created: 1, destroyed: 0 });
  assert.equal(win.sent.length, 0, 'ready 之前不发送 state');
  h.popup.destroy();
}

// 3) 定位：owner 位置偏移换算为屏幕坐标
{
  const bounds = boundsForOpen(
    { text: '选区', rect: { x: 300, y: 200, width: 80, height: 18 } },
    { x: 50, y: 40, width: 900, height: 600 },
  );
  // left=50+300=350 → x=350+(80-280)/2=250，clamp [50, 50+900-280=670] → 250
  // top=40+200=240 → y=240-8-52=180，clamp [40, 40+600-52=588] → 180
  assert.deepEqual(bounds, { x: 250, y: 180, width: 280, height: 52 });
}

// 4) 定位：超出内容区上边界时翻转到选区下方
{
  const bounds = boundsForOpen({ text: '选区', rect: { x: 200, y: 5, width: 100, height: 20 } });
  // top=85 → 85-8-52=25 < 80 翻转：bottom=85+20=105 → y=105+8=113
  assert.deepEqual(bounds, { x: 210, y: 113, width: 280, height: 52 });
}

// 5) 定位：横向 clamp 在 owner 内容区内（右边界 / 左边界）
{
  const right = boundsForOpen({ text: '选区', rect: { x: 950, y: 300, width: 40, height: 20 } });
  // left=1050 → x=1050+(40-280)/2=930 → clamp 到 100+1000-280=820
  assert.deepEqual(right, { x: 820, y: 320, width: 280, height: 52 });
  const left = boundsForOpen({ text: '选区', rect: { x: 0, y: 300, width: 10, height: 20 } });
  // left=100 → x=100+(10-280)/2=-35 → clamp 到 100
  assert.deepEqual(left, { x: 100, y: 320, width: 280, height: 52 });
}

// 6) 定位：翻转后超出内容区底部 / 内容区比浮条更矮时仍被 clamp 在内容区内
{
  const bottom = boundsForOpen(
    { text: '选区', rect: { x: 10, y: 2, width: 50, height: 10 } },
    { x: 0, y: 0, width: 1000, height: 200 },
  );
  // top=2 → 2-8-52 < 0 翻转：bottom=2+10=12 → y=20；clamp [0, 200-52=148] → 20
  assert.deepEqual(bottom, { x: 0, y: 20, width: 280, height: 52 });
  const short = boundsForOpen(
    { text: '选区', rect: { x: 10, y: 0, width: 50, height: 10 } },
    { x: 0, y: 0, width: 1000, height: 40 },
  );
  // y=0+10+8=18 → clamp [0, 40-52=-12] → 取上边界 0
  assert.deepEqual(short, { x: 0, y: 0, width: 280, height: 52 });
}

// 7) 定位：rect 非法（缺失 / 非数字 / 负尺寸 / 非对象）回退到内容区顶部居中
{
  const expected = { x: 100 + (1000 - 280) / 2, y: 80, width: 280, height: 52 };
  for (const rect of [
    undefined,
    null,
    'bad',
    { x: NaN, y: 10, width: 100, height: 20 },
    { x: 10, y: Infinity, width: 100, height: 20 },
    { x: 10, y: 10, width: -1, height: 20 },
    { x: 10, y: 10, width: 20, height: -5 },
    { x: 10, y: 10, width: 20 },
  ]) {
    const bounds = boundsForOpen({ text: '选区', rect });
    assert.deepEqual(bounds, expected, '非法 rect 应回退顶部居中：' + JSON.stringify(rect));
  }
}

// 8) ready 后下发 state：截断文本、外观与首帧参数；不支持不可信来源
{
  const h = createHarness();
  const longText = '  ' + 'x'.repeat(2500) + '  ';
  assert.equal(h.popup.open({ text: longText, rect: RECT }), true);
  const win = h.currentWindow();
  h.emit(win, 'ready');
  assert.equal(win.sent.length, 1);
  const [message] = win.sent;
  assert.equal(message.channel, 'selection-popup:state');
  assert.equal(message.payload.text.length, MAX_SELECTION_CHARS, '文本必须截断到 2000 字符');
  assert.equal(message.payload.text, 'x'.repeat(2000));
  assert.equal(message.payload.dark, true);
  assert.equal(message.payload.language, 'en-US');
  assert.deepEqual(message.payload.ui, { font: 'Inter', size: 'large' });
  h.popup.destroy();
}

// 8b) 截断按字符（码点）计算，不切坏代理对；payload.appearance 覆盖默认外观
{
  const h = createHarness();
  assert.equal(h.popup.open({
    text: '😀'.repeat(2500),
    rect: RECT,
    appearance: { dark: false, language: 'zh-CN' },
  }), true);
  const win = h.currentWindow();
  h.emit(win, 'ready');
  const { payload } = win.sent[0];
  assert.equal(Array.from(payload.text).length, MAX_SELECTION_CHARS);
  assert.equal(payload.text, '😀'.repeat(2000));
  assert.equal(payload.dark, false);
  assert.equal(payload.language, 'zh-CN');
  h.popup.destroy();
}

// 9) size：合法高度调整窗口并重新 clamp 定位；非法高度忽略；相同高度不重复定位
{
  const h = createHarness();
  assert.equal(h.popup.open({ text: '选中文本', rect: { x: 200, y: 70, width: 120, height: 20 } }), true);
  const win = h.currentWindow();
  // top=80+70=150 → y=150-8-52=90 ≥ 80（上方）
  assert.deepEqual(win.bounds, { x: 220, y: 90, width: 280, height: 52 });
  h.emit(win, 'ready');
  h.emit(win, 'size', 100);
  // 高度 100：上方 150-8-100=42 < 80 → 翻转到下方：bottom=150+20=170 → y=178
  assert.deepEqual(win.bounds, { x: 220, y: 178, width: 280, height: 100 });
  assert.equal(win.boundsHistory.length, 2);
  h.emit(win, 'size', 100);
  assert.equal(win.boundsHistory.length, 2, '相同高度不重复 setBounds');
  for (const invalid of [0, -5, 1000, 1500, '100', NaN, Infinity, null, undefined]) {
    h.emit(win, 'size', invalid);
  }
  assert.equal(win.boundsHistory.length, 2, '非法高度必须忽略');
  assert.equal(win.bounds.height, 100);
  // 接近上限的合法高度：高度 999 在 700 高的内容区内仍被 clamp 到内容区顶部
  h.emit(win, 'size', 999);
  assert.deepEqual(win.bounds, { x: 220, y: 80, width: 280, height: 999 });
  h.popup.destroy();
}

// 10) action：四种动作都触发 onAction({ action, text }) 随后销毁窗口；非法动作忽略
{
  for (const action of ['ask', 'summarize', 'explain', 'translate']) {
    const h = createHarness();
    assert.equal(h.popup.open({ text: '  hello world  ', rect: RECT }), true);
    const win = h.currentWindow();
    h.emit(win, 'ready');
    h.emit(win, 'action', action);
    assert.deepEqual(h.actions, [{ action, text: 'hello world' }]);
    assert.equal(win.destroyed, true, '执行动作后必须销毁窗口');
    assert.equal(win.destroyCalls, 1);
    assert.equal(h.popup.isOpen(), false);
    assert.deepEqual(h.popup.stats(), { active: 0, created: 1, destroyed: 1 });
    assert.equal(totalListeners(h.ipcMain), 0, '动作完成后不残留 ipcMain 监听');
    assert.equal(totalListeners(h.owner), 0, '动作完成后不残留 owner 监听');
  }
  const h = createHarness();
  assert.equal(h.popup.open({ text: 'hello', rect: RECT }), true);
  const win = h.currentWindow();
  h.emit(win, 'ready');
  for (const invalid of ['delete', '', null, undefined, 1, 'ASK']) h.emit(win, 'action', invalid);
  assert.equal(h.actions.length, 0);
  assert.equal(win.destroyed, false);
  assert.equal(h.popup.isOpen(), true);
  // onAction 抛错时仍要销毁窗口（错误继续向上抛出）
  const owner = new FakeOwner(DEFAULT_OWNER_BOUNDS);
  const ipcMain = new EventEmitter();
  let failingWindow = null;
  const failing = createSelectionPopup({
    owner,
    rendererUrl: 'file:///app/dist/renderer/selection-popup.html',
    onAction: () => { throw new Error('boom'); },
    deps: {
      ipcMain,
      createWindow: () => {
        failingWindow = new FakeWindow(99);
        return failingWindow;
      },
    },
  });
  assert.equal(failing.open({ text: 'hello', rect: RECT }), true);
  assert.throws(
    () => ipcMain.emit('selection-popup:action', { sender: failingWindow.webContents, senderFrame: failingWindow.mainFrame }, 'action', 'ask'),
    /boom/,
  );
  assert.equal(failingWindow.destroyed, true, 'onAction 抛错也要销毁窗口');
  assert.deepEqual(failing.stats(), { active: 0, created: 1, destroyed: 1 });
  assert.equal(totalListeners(ipcMain), 0);
  assert.equal(totalListeners(owner), 0);
  h.popup.destroy();
}

// 11) blur / 渲染层 close / owner 关闭 / 外部销毁 都会立即销毁窗口并归零 active 与监听
{
  const h = createHarness();
  assert.equal(h.popup.open({ text: 'hello', rect: RECT }), true);
  const win = h.currentWindow();
  win.emit('blur');
  assert.equal(win.destroyed, true, 'blur 必须销毁窗口');
  assert.equal(win.destroyCalls, 1);
  assert.deepEqual(h.popup.stats(), { active: 0, created: 1, destroyed: 1 });
  assert.equal(h.popup.isOpen(), false);
  assert.equal(totalListeners(h.ipcMain), 0);
  assert.equal(totalListeners(h.owner), 0);
  assert.equal(totalListeners(win), 0, '窗口级监听也要清理');

  // 渲染层 close
  assert.equal(h.popup.open({ text: 'hello again', rect: RECT }), true);
  const second = h.currentWindow();
  h.emit(second, 'ready');
  h.emit(second, 'close');
  assert.equal(second.destroyed, true);
  assert.deepEqual(h.popup.stats(), { active: 0, created: 2, destroyed: 2 });
  assert.equal(totalListeners(h.owner), 0);

  // owner 关闭
  assert.equal(h.popup.open({ text: 'owner close', rect: RECT }), true);
  const third = h.currentWindow();
  h.owner.emit('closed');
  assert.equal(third.destroyed, true, 'owner 关闭必须销毁浮条');
  assert.deepEqual(h.popup.stats(), { active: 0, created: 3, destroyed: 3 });
  assert.equal(totalListeners(h.ipcMain), 0);
  assert.equal(totalListeners(h.owner), 0);
  assert.equal(h.popup.open({ text: 'owner 已关闭', rect: RECT }), false);
  assert.equal(h.createdWindows.length, 3);
}

// 11b) 窗口被外部销毁（触发 closed）时同步归零 active 与监听
{
  const h = createHarness();
  assert.equal(h.popup.open({ text: 'hello', rect: RECT }), true);
  const win = h.currentWindow();
  win.destroy();
  assert.equal(win.destroyed, true);
  assert.deepEqual(h.popup.stats(), { active: 0, created: 1, destroyed: 1 });
  assert.equal(totalListeners(h.ipcMain), 0);
  assert.equal(totalListeners(h.owner), 0);
}

// 12) 重入：open 时已有窗口先销毁旧的再新建，绝不复用；监听数不累积
{
  const h = createHarness();
  assert.equal(h.popup.open({ text: 'first', rect: RECT }), true);
  const first = h.currentWindow();
  assert.equal(h.popup.open({ text: 'second', rect: RECT }), true);
  const second = h.currentWindow();
  assert.notEqual(first, second, '重入必须新建窗口而不是复用旧窗口');
  assert.equal(first.destroyed, true, '旧窗口必须销毁');
  assert.equal(first.destroyCalls, 1);
  assert.equal(second.destroyed, false);
  assert.equal(second.showInactiveCalls, 1);
  assert.deepEqual(h.popup.stats(), { active: 1, created: 2, destroyed: 1 });
  assert.equal(h.popup.isOpen(), true);
  assert.equal(h.ipcMain.listenerCount('selection-popup:action'), 1, 'ipcMain 监听不因重入累积');
  assert.equal(h.owner.listenerCount('closed'), 1, 'owner 监听不因重入累积');
  h.emit(second, 'ready');
  assert.equal(second.sent.length, 1);
  assert.equal(second.sent[0].payload.text, 'second');
  assert.equal(first.sent.length, 0, '旧窗口不再接收任何状态');
  h.popup.destroy();
  assert.equal(totalListeners(h.ipcMain), 0);
  assert.equal(totalListeners(h.owner), 0);
}

// 13) 不可信来源的 IPC 被忽略（sender 不是该 popup.webContents 或非主框架）
{
  const h = createHarness();
  assert.equal(h.popup.open({ text: 'hello', rect: RECT }), true);
  const win = h.currentWindow();
  const foreignWebContents = { mainFrame: win.mainFrame, send: () => {} };
  const trustedEvent = { sender: win.webContents, senderFrame: win.mainFrame };
  h.ipcMain.emit('selection-popup:action', { sender: foreignWebContents, senderFrame: win.mainFrame }, 'ready');
  h.ipcMain.emit('selection-popup:action', { sender: win.webContents, senderFrame: { id: 'sub-frame' } }, 'action', 'ask');
  h.ipcMain.emit('selection-popup:action', { sender: foreignWebContents, senderFrame: win.mainFrame }, 'action', 'ask');
  h.ipcMain.emit('selection-popup:action', { sender: foreignWebContents, senderFrame: win.mainFrame }, 'close');
  h.ipcMain.emit('selection-popup:action', { sender: foreignWebContents, senderFrame: win.mainFrame }, 'size', 300);
  h.ipcMain.emit('selection-popup:action', {}, 'ready');
  assert.equal(win.sent.length, 0, '不可信来源不得触发 state 下发');
  assert.equal(h.actions.length, 0, '不可信来源不得触发动作');
  assert.equal(win.destroyed, false, '不可信来源不得关闭窗口');
  assert.equal(win.boundsHistory.length, 1, '不可信来源不得改变定位');
  assert.equal(h.popup.isOpen(), true);
  // 窗口销毁后到达的旧来源消息也不再生效
  h.emit(win, 'ready');
  assert.equal(win.sent.length, 1);
  h.ipcMain.emit('selection-popup:action', trustedEvent, 'action', 'ask');
  assert.equal(h.actions.length, 1);
  h.ipcMain.emit('selection-popup:action', trustedEvent, 'action', 'explain');
  assert.equal(h.actions.length, 1, '窗口销毁后不再响应 IPC');
  assert.deepEqual(h.popup.stats(), { active: 0, created: 1, destroyed: 1 });
  h.popup.destroy();
}

// 14) 连续 20 次 open + action：无进程/监听泄漏，绝不复用窗口
{
  const h = createHarness();
  for (let index = 0; index < 20; index += 1) {
    assert.equal(h.popup.open({ text: '第 ' + index + ' 次选中', rect: { x: 100, y: 200, width: 60, height: 18 } }), true);
    const win = h.currentWindow();
    assert.equal(win.showInactiveCalls, 1);
    assert.equal(h.ipcMain.listenerCount('selection-popup:action'), 1);
    assert.equal(h.owner.listenerCount('closed'), 1);
    h.emit(win, 'ready');
    h.emit(win, 'action', 'summarize');
    assert.equal(win.destroyed, true);
    assert.equal(win.destroyCalls, 1);
    assert.equal(h.popup.isOpen(), false);
  }
  assert.deepEqual(h.popup.stats(), { active: 0, created: 20, destroyed: 20 });
  assert.equal(h.createdWindows.length, 20);
  assert.equal(new Set(h.createdWindows.map(win => win.id)).size, 20, '20 次触发必须是 20 个独立窗口');
  assert.equal(h.createdWindows.every(win => win.destroyed && win.destroyCalls === 1), true);
  assert.equal(h.createdWindows.every(win => totalListeners(win) === 0), true, '每个窗口销毁后不得残留监听');
  assert.equal(h.actions.length, 20);
  assert.equal(h.actions[19].text, '第 19 次选中');
  assert.equal(h.ipcMain.listenerCount('selection-popup:action'), 0, '20 次后 ipcMain 无残留监听');
  assert.equal(totalListeners(h.ipcMain), 0);
  assert.equal(h.owner.listenerCount('closed'), 0, '20 次后 owner 无残留监听');
  assert.equal(totalListeners(h.owner), 0);
}

// 15) destroy() 是完整卸载：销毁窗口、移除模块级监听、幂等且之后拒绝 open
{
  const h = createHarness();
  assert.equal(h.popup.open({ text: 'hello', rect: RECT }), true);
  const win = h.currentWindow();
  assert.equal(h.ipcMain.listenerCount('selection-popup:action'), 1);
  assert.equal(h.owner.listenerCount('closed'), 1);
  h.popup.destroy();
  assert.equal(win.destroyed, true);
  assert.equal(win.destroyCalls, 1);
  assert.deepEqual(h.popup.stats(), { active: 0, created: 1, destroyed: 1 });
  assert.equal(h.popup.isOpen(), false);
  assert.equal(h.ipcMain.listenerCount('selection-popup:action'), 0);
  assert.equal(totalListeners(h.owner), 0);
  h.popup.destroy();
  assert.deepEqual(h.popup.stats(), { active: 0, created: 1, destroyed: 1 });
  assert.equal(h.popup.open({ text: 'again', rect: RECT }), false);
  assert.equal(h.popup.close(), false);
  assert.equal(h.createdWindows.length, 1);
  assert.equal(totalListeners(h.ipcMain), 0);
  assert.equal(totalListeners(h.owner), 0);
}

// 16) 模块全局零污染：全部用例结束后 process 上不新增任何监听与定时器
assert.equal(timerCount(), timersBefore, '测试过程不得遗留定时器');
assert.equal(processListenerCount(), listenersBefore, '测试过程不得在 process 上遗留监听');

console.log('selection-popup tests passed');
