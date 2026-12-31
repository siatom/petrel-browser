'use strict';

// 宿主层接线测试：A4 provider 宿主侧 payload 规整与事件链路、P4 降级快照/采集判定、
// A7 选区坐标换算与入口映射、preload 契约静态检查。全部可脱离 Electron 运行。

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const host = require('../src/main/agent-host');
const { createEventBus, AGENT_EVENTS } = require('../src/main/context/events');
const { createProviderRegistry } = require('../src/main/context/providers');
const { registerBuiltinProviders } = require('../src/main/context/providers/builtin');
const { createDegradeController } = require('../src/main/context/runtime-mode');

const ROOT = path.resolve(__dirname, '..');

// ---------------------------------------------------------------------------
// P4 降级快照与采集判定
// ---------------------------------------------------------------------------

test('P4 默认降级快照与 controller.snapshot() 字段对齐且为全新对象', () => {
  const a = host.defaultDegradeSnapshot();
  const b = host.defaultDegradeSnapshot();
  assert.notStrictEqual(a, b);
  assert.deepStrictEqual(a, {
    state: 'normal',
    level: 0,
    reason: null,
    reasons: [],
    preferPerformance: false,
    autoCollect: true,
    bufferFactor: 1,
    diffHistory: true,
    screenshotPrefetch: true,
    hardRulesIntact: true,
  });
  const live = createDegradeController().snapshot();
  for (const key of ['state', 'level', 'reason', 'reasons', 'preferPerformance', 'autoCollect', 'bufferFactor', 'diffHistory', 'screenshotPrefetch', 'hardRulesIntact']) {
    assert.ok(Object.prototype.hasOwnProperty.call(live, key), 'controller 快照应包含 ' + key);
    assert.strictEqual(typeof a[key], typeof live[key], key + ' 类型应与 controller 快照一致');
  }
  assert.strictEqual(a.state, live.state);
  assert.strictEqual(a.autoCollect, live.autoCollect);
  assert.strictEqual(a.hardRulesIntact, true);
});

test('P4 mergeDegradeState：合并 degrade 不修改原状态，空状态原样返回', () => {
  const state = { running: false, policy: { runtimeMode: 'standard' } };
  const degrade = host.defaultDegradeSnapshot();
  const merged = host.mergeDegradeState(state, degrade);
  assert.notStrictEqual(merged, state);
  assert.strictEqual(merged.degrade, degrade);
  assert.deepStrictEqual(state, { running: false, policy: { runtimeMode: 'standard' } });
  assert.strictEqual(merged.policy, state.policy);
  assert.strictEqual(host.mergeDegradeState(null, degrade), null);
  const fallback = host.mergeDegradeState({ running: true }, null);
  assert.deepStrictEqual(fallback.degrade, host.defaultDegradeSnapshot());
});

test('P4 shouldStartCollectors：侧栏开关 + autoCollection + 未降级 三者同时满足才启动', () => {
  const autoOn = { performance: { autoCollection: true, performanceFirst: false } };
  const autoOff = { performance: { autoCollection: false, performanceFirst: false } };
  const normal = host.defaultDegradeSnapshot();
  const degraded = { ...normal, state: 'degraded', autoCollect: false, level: 1, reason: 'prefer-performance' };
  assert.strictEqual(host.shouldStartCollectors({ open: true, policy: autoOn, degrade: normal }), true);
  assert.strictEqual(host.shouldStartCollectors({ open: false, policy: autoOn, degrade: normal }), false);
  assert.strictEqual(host.shouldStartCollectors({ open: true, policy: autoOff, degrade: normal }), false);
  assert.strictEqual(host.shouldStartCollectors({ open: true, policy: autoOn, degrade: degraded }), false);
  assert.strictEqual(host.shouldStartCollectors({ open: true, policy: autoOn, degrade: null }), true);
  assert.strictEqual(host.shouldStartCollectors({ open: true, policy: null, degrade: normal }), false);
  assert.strictEqual(host.shouldStartCollectors(), false);
  // 真实控制器：手动性能优先立即降级 → 采集必须停
  const controller = createDegradeController();
  controller.setPreferPerformance(true);
  assert.strictEqual(host.shouldStartCollectors({ open: true, policy: autoOn, degrade: controller.snapshot() }), false);
  controller.setPreferPerformance(false);
  assert.strictEqual(host.shouldStartCollectors({ open: true, policy: autoOn, degrade: controller.snapshot() }), true);
  controller.dispose();
});

test('P4 策略阈值映射与比较', () => {
  assert.deepStrictEqual(host.degradeThresholdsFromPolicy({ degrade: { eventLoopDelaySustainedMs: 30, sustainedSamples: 5 } }), {
    lagThresholdMs: 30,
    minOverSamples: 5,
  });
  assert.deepStrictEqual(host.degradeThresholdsFromPolicy(null), {});
  assert.deepStrictEqual(host.degradeThresholdsFromPolicy({ degrade: { eventLoopDelaySustainedMs: 'x', sustainedSamples: 0 } }), {});
  const controller = createDegradeController({ thresholds: { lagThresholdMs: 20, minOverSamples: 3 } });
  assert.strictEqual(host.thresholdsMatch(controller.thresholds, { lagThresholdMs: 20, minOverSamples: 3 }), true);
  assert.strictEqual(host.thresholdsMatch(controller.thresholds, { lagThresholdMs: 25, minOverSamples: 3 }), false);
  assert.strictEqual(host.thresholdsMatch(controller.thresholds, {}), true);
  assert.strictEqual(host.thresholdsMatch(null, { lagThresholdMs: 20 }), false);
  controller.dispose();
});

// ---------------------------------------------------------------------------
// A7 选区、坐标换算与入口
// ---------------------------------------------------------------------------

test('A7 toOwnerRect：视口坐标按视图 bounds 偏移换算为主窗口内容区坐标并夹紧', () => {
  const view = { x: 380, y: 88, width: 820, height: 712 };
  assert.deepStrictEqual(host.toOwnerRect(view, { x: 10, y: 20, width: 100, height: 24 }, { x: 0, y: 0, width: 1200, height: 800 }), {
    x: 390, y: 108, width: 100, height: 24,
  });
  // 侧栏在左侧
  assert.deepStrictEqual(host.toOwnerRect({ x: 0, y: 88, width: 820, height: 712 }, { x: 5, y: 6, width: 10, height: 12 }), {
    x: 5, y: 94, width: 10, height: 12,
  });
  // 超出内容区夹紧到边界
  assert.deepStrictEqual(host.toOwnerRect(view, { x: 5000, y: -100, width: 10, height: 10 }, { x: 0, y: 0, width: 1200, height: 800 }), {
    x: 1200, y: 0, width: 10, height: 10,
  });
  // 非法入参
  assert.strictEqual(host.toOwnerRect(null, { x: 0, y: 0, width: 1, height: 1 }), null);
  assert.strictEqual(host.toOwnerRect(view, { x: 0, y: 0, width: -1, height: 1 }), null);
  assert.strictEqual(host.toOwnerRect(view, { x: '0', y: 0, width: 1, height: 1 }), null);
  assert.strictEqual(host.toOwnerRect({ x: 0, y: 0, width: 0, height: 0 }, { x: 0, y: 0, width: 1, height: 1 }), null);
});

test('A7 normalizeSelectionPayload / normalizeEntryText：校验、截断与空值过滤', () => {
  const valid = host.normalizeSelectionPayload({
    text: '  hello world  ',
    rect: { x: 1, y: 2, width: 3, height: 4 },
    url: 'https://example.com/page',
  });
  assert.deepStrictEqual(valid, { text: 'hello world', rect: { x: 1, y: 2, width: 3, height: 4 }, url: 'https://example.com/page' });
  assert.strictEqual(host.normalizeSelectionPayload({ text: '   ', rect: { x: 0, y: 0, width: 1, height: 1 } }), null);
  assert.strictEqual(host.normalizeSelectionPayload({ text: 'hi', rect: null }), null);
  assert.strictEqual(host.normalizeSelectionPayload(null), null);
  assert.strictEqual(host.normalizeSelectionPayload('hi'), null);
  const long = 'a'.repeat(5000);
  const clipped = host.normalizeSelectionPayload({ text: long, rect: { x: 0, y: 0, width: 1, height: 1 } });
  assert.strictEqual(Array.from(clipped.text).length, 2000);
  assert.strictEqual(host.normalizeEntryText(undefined), '');
  assert.strictEqual(host.normalizeEntryText('  ask  '), 'ask');
  // 代理对按码点截断，不产生半个字符
  const emoji = '😀'.repeat(2100);
  assert.strictEqual(Array.from(host.clipChars(emoji, 2000)).length, 2000);
});

test('A7 入口动作与图标映射：动作白名单、图标使用内置图标集名字', () => {
  assert.deepStrictEqual([...host.AGENT_ENTRY_ACTIONS], ['ask', 'summarize', 'explain', 'translate']);
  for (const action of host.AGENT_ENTRY_ACTIONS) {
    assert.strictEqual(host.isAgentEntryAction(action), true);
    assert.ok(typeof host.ENTRY_ICON_BY_ACTION[action] === 'string' && host.ENTRY_ICON_BY_ACTION[action]);
  }
  assert.deepStrictEqual({ ...host.ENTRY_ICON_BY_ACTION }, {
    ask: 'sparkles',
    summarize: 'text-cursor-input',
    explain: 'search',
    translate: 'languages',
  });
  assert.strictEqual(host.isAgentEntryAction('delete'), false);
  assert.strictEqual(host.isAgentEntryAction(null), false);
  // 图标名必须存在于 menu-icons.js 的内置图标集（静态读取，避免 require electron）
  const source = fs.readFileSync(path.join(ROOT, 'src/main/menu-icons.js'), 'utf8');
  const names = /const names = '([^']+)'/.exec(source)[1].split(' ');
  for (const icon of Object.values(host.ENTRY_ICON_BY_ACTION)) {
    assert.ok(names.includes(icon), '图标 ' + icon + ' 必须在 menu-icons 内置图标集中');
  }
});

// ---------------------------------------------------------------------------
// A4 事件 payload 规整
// ---------------------------------------------------------------------------

test('A4 consoleEventPayload：兼容旧签名 (event, level, message, line, sourceId) 与新签名 (event, details)', () => {
  const legacy = host.consoleEventPayload([{}, 3, 'boom', 12, 'https://e.com/a.js'], 7);
  assert.deepStrictEqual(legacy, { tabId: 7, level: 'error', text: 'boom', url: 'https://e.com/a.js', line: 12 });
  const legacyWarn = host.consoleEventPayload([{}, 2, 'careful', 1, ''], 7, 'https://e.com/page');
  assert.strictEqual(legacyWarn.level, 'warn');
  assert.strictEqual(legacyWarn.url, 'https://e.com/page');
  const modern = host.consoleEventPayload([{}, { level: 'warning', message: 'deprecated', lineNumber: 3, sourceId: 'https://e.com/b.js' }], 8);
  assert.deepStrictEqual(modern, { tabId: 8, level: 'warn', text: 'deprecated', url: 'https://e.com/b.js', line: 3 });
  const modernDebug = host.consoleEventPayload([{}, { level: 'debug', message: 'dbg', lineNumber: 0, sourceId: '' }], null);
  assert.strictEqual(modernDebug.level, 'debug');
  assert.strictEqual(modernDebug.tabId, null);
  assert.strictEqual(host.consoleEventPayload([{}, 1, ''], 1), null);
  assert.strictEqual(host.consoleEventPayload([], 1), null);
  assert.strictEqual(host.consoleEventPayload(null, 1), null);
  const long = host.consoleEventPayload([{}, 3, 'x'.repeat(5000), 0, ''], 1);
  assert.strictEqual(long.text.length, 2000);
  assert.strictEqual(host.normalizeConsoleLevel(0), 'verbose');
  assert.strictEqual(host.normalizeConsoleLevel('ERROR'), 'error');
  assert.strictEqual(host.normalizeConsoleLevel(undefined), 'log');
});

test('A4 networkEventPayload：只输出摘要字段（不含 headers/body），tabId 可由解析器覆盖', () => {
  const record = {
    id: 1,
    requestId: 'r1',
    method: 'POST',
    url: 'https://e.com/api?token=%3Credacted%3E',
    resourceType: 'XHR',
    status: 200,
    durationMs: 12.6,
    startedAt: 1700000000000,
    requestHeaders: { authorization: 'secret' },
    postData: 'password=1',
    responseHeaders: { 'set-cookie': 'x' },
    body: 'raw-body',
  };
  const payload = host.networkEventPayload(record, 3);
  assert.deepStrictEqual(payload, {
    tabId: 3,
    url: record.url,
    method: 'POST',
    status: 200,
    type: 'XHR',
    duration: 13,
    ts: 1700000000000,
  });
  for (const key of ['requestHeaders', 'responseHeaders', 'postData', 'body', 'headers', 'bodySize']) {
    assert.ok(!Object.prototype.hasOwnProperty.call(payload, key), 'payload 不应包含 ' + key);
  }
  assert.strictEqual(host.networkEventPayload(record).tabId, null);
  assert.strictEqual(host.networkEventPayload({ ...record, status: 0 }).status, null);
  assert.strictEqual(host.networkEventPayload({ ...record, durationMs: null }).duration, null);
  assert.strictEqual(host.networkEventPayload({ url: '' }, 1), null);
  assert.strictEqual(host.networkEventPayload(null), null);
});

test('A4 downloadEventPayload：row → 摘要（filename 取 row.name，state/size/received 透传）', () => {
  const payload = host.downloadEventPayload({
    id: 'd1', name: 'report.pdf', url: 'https://e.com/report.pdf', state: 'active', total: 1024, received: 128, path: 'C:\\Users\\me\\Downloads\\report.pdf',
  });
  assert.deepStrictEqual(payload, {
    id: 'd1', filename: 'report.pdf', url: 'https://e.com/report.pdf', state: 'active', size: 1024, received: 128,
  });
  assert.ok(!Object.prototype.hasOwnProperty.call(payload, 'path'));
  assert.strictEqual(host.downloadEventPayload({ id: 'd2', name: 'x.bin' }).state, 'started');
  assert.strictEqual(host.downloadEventPayload({}), null);
  assert.strictEqual(host.downloadEventPayload(null), null);
});

test('A4 存储摘要：脚本无定时器/无写入，normalizeStorageSnapshot 限量截断并丢弃非法值', () => {
  assert.strictEqual(typeof host.STORAGE_SUMMARY_SCRIPT, 'string');
  assert.ok(!/setTimeout|setInterval|requestIdleCallback|requestAnimationFrame/.test(host.STORAGE_SUMMARY_SCRIPT));
  assert.ok(!/setItem|removeItem|clear\(/.test(host.STORAGE_SUMMARY_SCRIPT));
  assert.ok(/localStorage/.test(host.STORAGE_SUMMARY_SCRIPT) && /sessionStorage/.test(host.STORAGE_SUMMARY_SCRIPT));

  const raw = {
    localStorage: { a: 'x'.repeat(2000), n: 5, bad: { nested: true }, list: [1] },
    sessionStorage: { s: 'ok' },
    extra: { ignored: true },
  };
  const out = host.normalizeStorageSnapshot(raw);
  assert.deepStrictEqual(Object.keys(out).sort(), ['localStorage', 'sessionStorage']);
  assert.strictEqual(out.localStorage.n, '5');
  assert.strictEqual(out.localStorage.a.length, 1025);
  assert.ok(out.localStorage.a.endsWith('…'));
  assert.ok(!Object.prototype.hasOwnProperty.call(out.localStorage, 'bad'));
  assert.ok(!Object.prototype.hasOwnProperty.call(out.localStorage, 'list'));
  assert.deepStrictEqual(out.sessionStorage, { s: 'ok' });

  const many = {};
  for (let i = 0; i < 120; i += 1) many['k' + i] = 'v';
  const capped = host.normalizeStorageSnapshot({ localStorage: many });
  assert.strictEqual(Object.keys(capped.localStorage).length, host.MAX_STORAGE_KEYS);
  assert.deepStrictEqual(host.normalizeStorageSnapshot(null), { localStorage: {}, sessionStorage: {} });
  assert.deepStrictEqual(host.normalizeStorageSnapshot({ localStorage: [] }), { localStorage: {}, sessionStorage: {} });
});

// ---------------------------------------------------------------------------
// A4 宿主事件链路集成：规整后的 payload 经事件总线 → provider 注册表 → provider 摘要
// ---------------------------------------------------------------------------

test('A4 集成：宿主规整 payload 驱动内置 provider 采集，stopAll 后总线回到零订阅零定时器', async () => {
  const bus = createEventBus({ batchMs: 5 });
  const registry = createProviderRegistry({ subscribe: (events, handler) => bus.subscribe(events, handler) });
  const released = [];
  const registered = registerBuiltinProviders(registry, {
    readStorage: async () => ({ localStorage: { token: 'secret-token-value', theme: 'dark' }, sessionStorage: { step: '2' } }),
    captureTab: tabId => ({ title: 'Example', url: 'https://example.com/', summary: 'summary text', capturedAt: 1000 }),
    releaseSnapshot: tabId => released.push(tabId),
    now: () => 1000,
  });
  assert.deepStrictEqual(registered.ids, ['console', 'storage', 'network', 'tabs', 'downloads']);
  assert.strictEqual(bus.subscriberCount(), 0, '注册不应订阅');
  assert.strictEqual(registry.stats().started, 0);

  const started = registry.startAll();
  assert.deepStrictEqual(started, ['console', 'storage', 'network', 'tabs', 'downloads']);
  assert.ok(bus.subscriberCount() > 0);

  bus.publish(AGENT_EVENTS.CONSOLE_MESSAGE, host.consoleEventPayload([{}, { level: 'error', message: 'boom password=123', lineNumber: 3, sourceId: 'https://example.com/a.js' }], 1));
  bus.publish(AGENT_EVENTS.NETWORK_REQUEST, host.networkEventPayload({ url: 'https://example.com/api?token=abc', method: 'GET', status: 200, resourceType: 'XHR', durationMs: 5, startedAt: 1000 }, 1));
  bus.publish(AGENT_EVENTS.DOWNLOAD_START, host.downloadEventPayload({ id: 'd1', name: 'a.zip', url: 'https://example.com/a.zip', state: 'active', total: 10, received: 0 }));
  bus.publish(AGENT_EVENTS.DOWNLOAD_DONE, host.downloadEventPayload({ id: 'd1', name: 'a.zip', url: 'https://example.com/a.zip', state: 'completed', total: 10, received: 10 }));
  bus.publish(AGENT_EVENTS.TAB_CREATE, { tabId: 1, url: 'https://example.com/' });
  bus.publish(AGENT_EVENTS.TAB_ACTIVATE, { tabId: 1, url: 'https://example.com/' });
  bus.flush();

  const consoleSnap = registry.get('console').snapshot();
  assert.strictEqual(consoleSnap.total, 1);
  assert.strictEqual(consoleSnap.items[0].level, 'error');
  assert.ok(!consoleSnap.items[0].text.includes('123'), '控制台文本应被脱敏');

  const networkSnap = registry.get('network').snapshot();
  assert.strictEqual(networkSnap.total, 1);
  assert.strictEqual(networkSnap.items[0].method, 'GET');
  assert.strictEqual(networkSnap.items[0].status, 200);
  assert.strictEqual(networkSnap.items[0].type, 'XHR');
  assert.strictEqual(networkSnap.items[0].duration, 5);
  assert.strictEqual(networkSnap.items[0].tabId, 1);

  const downloadsSnap = registry.get('downloads').snapshot();
  assert.strictEqual(downloadsSnap.total, 2);
  assert.strictEqual(downloadsSnap.stored, 1);
  assert.strictEqual(downloadsSnap.items[0].state, 'completed');
  assert.strictEqual(downloadsSnap.items[0].filename, 'a.zip');

  const tabsSnap = registry.get('tabs').snapshot();
  assert.strictEqual(tabsSnap.count, 1);
  assert.strictEqual(tabsSnap.active.title, 'Example');

  await registry.get('storage').refresh();
  const storageSnap = registry.get('storage').snapshot();
  assert.strictEqual(storageSnap.local.count, 2);
  assert.strictEqual(storageSnap.error, null);

  // 标签关闭：释放该标签关联的快照（releaseSnapshot 回调）
  bus.publish(AGENT_EVENTS.TAB_CLOSE, { tabId: 1, url: 'https://example.com/' });
  bus.flush();
  assert.ok(released.includes(1), '标签关闭应触发 releaseSnapshot');

  // 关闭/降级时 stopAll：订阅释放，总线回到惰性（无定时器、无缓冲）
  registry.stopAll();
  assert.strictEqual(bus.subscriberCount(), 0);
  const stats = bus.stats();
  assert.strictEqual(stats.active, false);
  assert.strictEqual(stats.timerActive, false);
  registry.disposeAll();
  assert.strictEqual(registry.stats().providers, 0);
  bus.dispose();
});

// ---------------------------------------------------------------------------
// A4 网络事件上游（network-capture → agentEvents）
// ---------------------------------------------------------------------------

test('A4 活动标签解析器：注入后可解析，异常/非法值回退 null', () => {
  assert.strictEqual(host.resolveActiveTabId(), null);
  host.setActiveTabIdResolver(() => 5);
  assert.strictEqual(host.resolveActiveTabId(), 5);
  host.setActiveTabIdResolver(() => { throw new Error('boom'); });
  assert.strictEqual(host.resolveActiveTabId(), null);
  host.setActiveTabIdResolver(() => 'bad');
  assert.strictEqual(host.resolveActiveTabId(), null);
  host.setActiveTabIdResolver(null);
  assert.strictEqual(host.resolveActiveTabId(), null);
});

test('A4 network-capture 上游：请求完成时发布 network:request 摘要（无订阅者时不发布、不激活总线）', async () => {
  const { EventEmitter } = require('node:events');
  const { agentEvents } = require('../src/main/context/events');
  const { createNetworkCapture } = require('../src/main/network-capture');
  const debuggerBus = new EventEmitter();
  let debuggerAttached = false;
  debuggerBus.isAttached = () => debuggerAttached;
  debuggerBus.attach = () => { debuggerAttached = true; };
  debuggerBus.detach = () => { debuggerAttached = false; };
  debuggerBus.sendCommand = async () => ({});
  const page = { debugger: debuggerBus, isDestroyed: () => false };
  const capture = createNetworkCapture();
  host.setActiveTabIdResolver(() => 42);
  try {
    assert.strictEqual(await capture.follow(page), true);
    const received = [];
    const unsubscribe = agentEvents.subscribe([AGENT_EVENTS.NETWORK_REQUEST], batch => received.push(...batch));
    assert.strictEqual(agentEvents.subscriberCount(), 1);
    debuggerBus.emit('message', {}, 'Network.requestWillBeSent', {
      requestId: 'r1',
      type: 'XHR',
      wallTime: 1700000000,
      timestamp: 10,
      request: { method: 'POST', url: 'https://e.com/api?token=secret-value', headers: { authorization: 'Bearer secret' }, postData: 'password=1' },
    });
    debuggerBus.emit('message', {}, 'Network.responseReceived', {
      requestId: 'r1',
      response: { status: 200, statusText: 'OK', mimeType: 'application/json', headers: {} },
    });
    debuggerBus.emit('message', {}, 'Network.loadingFinished', { requestId: 'r1', timestamp: 10.25 });
    agentEvents.flush();
    assert.strictEqual(received.length, 1);
    const payload = received[0].payload;
    assert.strictEqual(payload.tabId, 42);
    assert.strictEqual(payload.method, 'POST');
    assert.strictEqual(payload.status, 200);
    assert.strictEqual(payload.type, 'XHR');
    assert.strictEqual(payload.duration, 250);
    assert.strictEqual(payload.ts, 1700000000000);
    const serialized = JSON.stringify(payload);
    assert.ok(!serialized.includes('Bearer'), 'payload 不应包含请求头');
    assert.ok(!serialized.includes('password=1'), 'payload 不应包含请求体');
    assert.ok(!payload.url.includes('secret-value'), 'URL 查询参数应已脱敏');

    // 取消订阅后不再发布（总线回到零订阅惰性状态）
    unsubscribe();
    assert.strictEqual(agentEvents.subscriberCount(), 0);
    debuggerBus.emit('message', {}, 'Network.requestWillBeSent', {
      requestId: 'r2', type: 'Fetch', wallTime: 1700000001, timestamp: 11,
      request: { method: 'GET', url: 'https://e.com/next', headers: {} },
    });
    debuggerBus.emit('message', {}, 'Network.loadingFinished', { requestId: 'r2', timestamp: 11.01 });
    agentEvents.flush();
    assert.strictEqual(received.length, 1);
    const stats = agentEvents.stats();
    assert.strictEqual(stats.active, false);
    assert.strictEqual(stats.timerActive, false);
  } finally {
    capture.stop();
    host.setActiveTabIdResolver(null);
    agentEvents.dispose();
  }
});

// ---------------------------------------------------------------------------
// 静态接线检查：index.js 顶层不新增重模块 require、preload 契约
// ---------------------------------------------------------------------------

test('index.js 顶层 require 不新增 providers/runtime-mode/selection-popup/agent-entries 等重模块', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src/main/index.js'), 'utf8');
  const topLevelRequires = source.split(/\r?\n/)
    .filter(line => /^const .*require\(|^let .*require\(|^var .*require\(|^require\(/.test(line))
    .join('\n');
  for (const heavy of ['context/providers', 'context/runtime-mode', 'selection-popup', 'agent-entries', 'agent-policy-store', 'agent-policy-actions', 'agent-memory']) {
    assert.ok(!topLevelRequires.includes(heavy), 'index.js 顶层不应 require ' + heavy);
  }
  // 关键接线点存在
  for (const marker of [
    "ipcMain.on('page:selection', handlePageSelection)",
    'selection-watch.js',
    "send('agent:entry', entry)",
    "action === 'degrade-state'",
    "action === 'trace-stats'",
    "action === 'trace-list'",
    "action === 'trace-get'",
    "action === 'trace-export'",
    "action === 'trace-clear'",
    "action === 'task-continue'",
    'createMemoryEncryption()',
    "memoryFile: path.join(app.getPath('userData'), 'agent', 'memory.bin')",
    'setActiveTabIdResolver',
    'onStart: row => publishDownloadEvent',
    'onDone: row => publishDownloadEvent',
    'disposeAgentHost()',
    'handleAddressAiCommand',
    'buildAgentEntryMenuItems(selectionText)',
    'mergeDegradeState(instance.snapshot(), degradeSnapshot())',
  ]) {
    assert.ok(source.includes(marker), 'index.js 缺少接线标记：' + marker);
  }
});

test('preload：shell.js 暴露 onAgentEntry，selection-watch.js 被动监听且无定时器', () => {
  const shell = fs.readFileSync(path.join(ROOT, 'src/preload/shell.js'), 'utf8');
  assert.ok(shell.includes("ipcRenderer.on('agent:entry'"));
  assert.ok(shell.includes('onAgentEntry'));
  assert.ok(shell.includes("removeListener('agent:entry'"));

  const watch = fs.readFileSync(path.join(ROOT, 'src/preload/selection-watch.js'), 'utf8');
  assert.ok(watch.includes("ipcRenderer.send('page:selection'"));
  assert.ok(watch.includes("{ passive: true, capture: true }"));
  assert.ok(!/setTimeout|setInterval|requestAnimationFrame|requestIdleCallback/.test(watch), 'selection-watch 不应使用定时器/轮询');
  assert.ok(watch.includes('getSelection'));
  assert.ok(watch.includes('getBoundingClientRect'));
  assert.ok(watch.includes('2000'));
});

test('agent-host 模块自身无定时器/监听（require 后可直接使用）', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src/main/agent-host.js'), 'utf8');
  assert.ok(!/setTimeout|setInterval|process\.on\(|addEventListener/.test(source));
  assert.ok(!/require\(['"]electron['"]\)/.test(source));
});
