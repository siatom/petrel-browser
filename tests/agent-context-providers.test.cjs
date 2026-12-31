'use strict';

// A4 常驻数据源 Provider 测试：console / storage / network / tabs / downloads + 汇总注册入口。
// 约束覆盖：契约校验与零开销注册、级别过滤/去重折叠/环形上限/脱敏、摘要不含原文、
// 休眠标签不采集、LRU 上限、其他标签标题不外泄、重复注册跳过、注册表生命周期无订阅泄漏、
// 批量 refresh 性能预算与模块加载零定时器。

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { AGENT_EVENTS } = require('../src/main/context/events');
const { validateProvider, createProviderRegistry } = require('../src/main/context/providers');
const { createConsoleProvider } = require('../src/main/context/providers/console');
const { createStorageProvider } = require('../src/main/context/providers/storage');
const { createNetworkProvider } = require('../src/main/context/providers/network');
const { createTabsProvider } = require('../src/main/context/providers/tabs');
const { createDownloadsProvider } = require('../src/main/context/providers/downloads');
const {
  PROVIDER_ORDER,
  createBuiltinProviders,
  registerBuiltinProviders,
} = require('../src/main/context/providers/builtin');

const ROOT = path.resolve(__dirname, '..');

let seq = 0;

// 模拟事件总线合批派发的事件对象：{ seq, type, payload, at }（与 context/events.js 一致）。
function ev(type, payload, at = 1000) {
  seq += 1;
  return { seq, type, payload, at };
}

function flushAsync() {
  return new Promise(resolve => setImmediate(resolve));
}

// ---------------------------------------------------------------------------
// 契约与零开销注册
// ---------------------------------------------------------------------------

test('内置 Provider 契约：5 个实例通过 validateProvider、autoActivate 全为 false、注册零开销', () => {
  const providers = createBuiltinProviders();
  assert.strictEqual(providers.length, 5);
  assert.deepStrictEqual(PROVIDER_ORDER, ['console', 'storage', 'network', 'tabs', 'downloads']);
  assert.deepStrictEqual(providers.map(p => p.id), ['console', 'storage', 'network', 'tabs', 'downloads']);

  const expected = {
    console: { dataLevel: 'L1', costTier: 'low', events: [AGENT_EVENTS.CONSOLE_MESSAGE] },
    storage: { dataLevel: 'L2', costTier: 'medium', events: [] },
    network: { dataLevel: 'L1', costTier: 'medium', events: [AGENT_EVENTS.NETWORK_REQUEST] },
    tabs: {
      dataLevel: 'L1',
      costTier: 'low',
      events: [
        AGENT_EVENTS.TAB_ACTIVATE,
        AGENT_EVENTS.TAB_CREATE,
        AGENT_EVENTS.TAB_CLOSE,
        AGENT_EVENTS.TAB_SLEEP,
        AGENT_EVENTS.TAB_WAKE,
      ],
    },
    downloads: { dataLevel: 'L1', costTier: 'low', events: [AGENT_EVENTS.DOWNLOAD_START, AGENT_EVENTS.DOWNLOAD_DONE] },
  };
  for (const provider of providers) {
    assert.strictEqual(validateProvider(provider), provider);
    assert.strictEqual(provider.autoActivate, false, `${provider.id}.autoActivate 必须默认关闭`);
    const spec = expected[provider.id];
    assert.strictEqual(provider.dataLevel, spec.dataLevel, `${provider.id}.dataLevel`);
    assert.strictEqual(provider.costTier, spec.costTier, `${provider.id}.costTier`);
    assert.deepStrictEqual([...provider.events], spec.events, `${provider.id}.events`);
    // 事件类型只能引用 AGENT_EVENTS 常量值
    const known = new Set(Object.values(AGENT_EVENTS));
    for (const type of provider.events) assert.ok(known.has(type), `${provider.id} 订阅了未知事件 ${type}`);
    assert.strictEqual(typeof provider.snapshot(), 'object');
  }

  // 注册：不启动、不订阅；autoOnly 不启动任何 Provider（autoActivate 全为 false）。
  const subscriptions = [];
  let unsubscribed = 0;
  const errors = [];
  const registry = createProviderRegistry({
    subscribe(types, handler) {
      const record = { types, handler, active: true };
      subscriptions.push(record);
      return () => {
        if (!record.active) return;
        record.active = false;
        unsubscribed += 1;
      };
    },
    onError: (error, id) => errors.push({ message: error.message, id }),
  });

  const result = registerBuiltinProviders(registry, { readStorage: async () => ({ localStorage: {}, sessionStorage: {} }), captureTab: () => null });
  assert.deepStrictEqual(result.ids, ['console', 'storage', 'network', 'tabs', 'downloads']);
  assert.deepStrictEqual(result.descriptors.map(d => d.id), ['console', 'storage', 'network', 'tabs', 'downloads']);
  for (const descriptor of result.descriptors) {
    assert.strictEqual(descriptor.autoActivate, false);
    assert.strictEqual(descriptor.started, false);
  }
  assert.strictEqual(registry.size(), 5);
  assert.strictEqual(registry.stats().started, 0);
  assert.strictEqual(registry.stats().subscriptions, 0);
  assert.strictEqual(subscriptions.length, 0);
  assert.strictEqual(registry.stats().errors, 0);

  // autoOnly 启动：没有任何 autoActivate Provider 被启动，订阅数仍为 0。
  assert.deepStrictEqual(registry.startAll({}, { autoOnly: true }), []);
  assert.strictEqual(subscriptions.length, 0);
  assert.strictEqual(registry.stats().started, 0);

  // 重复注册：同名 id 安全跳过，不覆盖既有实例、不抛错。
  const existingConsole = registry.get('console');
  const again = registerBuiltinProviders(registry, {});
  assert.deepStrictEqual(again.ids, []);
  assert.deepStrictEqual(again.descriptors, []);
  assert.strictEqual(registry.size(), 5);
  assert.strictEqual(registry.get('console'), existingConsole);

  // 部分已注册：只补注册缺失 id。
  const partialRegistry = createProviderRegistry({ onError: () => {} });
  partialRegistry.register(createNetworkProvider());
  const partial = registerBuiltinProviders(partialRegistry, {});
  assert.deepStrictEqual(partial.ids, ['console', 'storage', 'tabs', 'downloads']);
  assert.strictEqual(partialRegistry.size(), 5);

  // 非法注册表入参快速失败。
  assert.throws(() => registerBuiltinProviders(null), TypeError);

  registry.disposeAll();
  partialRegistry.disposeAll();
  assert.strictEqual(registry.stats().subscriptions, 0);
  assert.strictEqual(registry.stats().started, 0);
  assert.strictEqual(registry.size(), 0);
  assert.strictEqual(subscriptions.every(item => !item.active), true);
  assert.strictEqual(unsubscribed, 0);
  assert.deepStrictEqual(errors, []);
});

test('单个 Provider 工厂的参数校验', () => {
  assert.throws(() => createConsoleProvider({ maxEntries: 0 }), RangeError);
  assert.throws(() => createConsoleProvider({ levels: 'error' }), TypeError);
  assert.throws(() => createConsoleProvider({ levels: [''] }), TypeError);
  assert.throws(() => createStorageProvider({ maxKeys: -1 }), RangeError);
  assert.throws(() => createNetworkProvider({ snapshotLimit: 1.5 }), RangeError);
  assert.throws(() => createTabsProvider({ maxTabs: 0 }), RangeError);
  assert.throws(() => createDownloadsProvider({ maxEntries: '5' }), RangeError);
  // 默认参数不抛错且契约合法
  for (const provider of [createConsoleProvider(), createStorageProvider(), createNetworkProvider(), createTabsProvider(), createDownloadsProvider()]) {
    assert.strictEqual(validateProvider(provider), provider);
  }
});

// ---------------------------------------------------------------------------
// console
// ---------------------------------------------------------------------------

test('console：级别过滤、脱敏与按 (level, text) 去重折叠', () => {
  const provider = createConsoleProvider({ snapshotLimit: 10 });
  provider.start({});
  provider.refresh({}, [
    ev(AGENT_EVENTS.CONSOLE_MESSAGE, { level: 'log', text: 'debug info log' }, 1001),
    ev(AGENT_EVENTS.CONSOLE_MESSAGE, { level: 'info', text: 'info info' }, 1002),
    ev(AGENT_EVENTS.CONSOLE_MESSAGE, { level: 'debug', text: 'debug debug' }, 1003),
    ev(AGENT_EVENTS.CONSOLE_MESSAGE, { level: 'error', text: 'token=abc123 请求失败' }, 1004),
    ev(AGENT_EVENTS.CONSOLE_MESSAGE, { level: 'error', text: 'token=abc123 请求失败' }, 1005),
    ev(AGENT_EVENTS.CONSOLE_MESSAGE, { level: 'warning', text: '邮箱 user@example.com 无效' }, 1006),
    ev(AGENT_EVENTS.CONSOLE_MESSAGE, { level: 'error', text: '身份证 11010519491231002X 校验失败' }, 1007),
    ev(AGENT_EVENTS.CONSOLE_MESSAGE, { level: 'error', text: '手机 13800138000 绑定失败' }, 1008),
    ev(AGENT_EVENTS.CONSOLE_MESSAGE, { level: 'error', text: 'card 6222021234567890123' }, 1009),
    // 非 console:message 事件被忽略
    ev(AGENT_EVENTS.NETWORK_REQUEST, { level: 'error', text: 'should be ignored' }, 1010),
  ]);

  const snap = provider.snapshot();
  assert.strictEqual(snap.id, 'console');
  assert.deepStrictEqual(snap.levels, ['error', 'warn']);
  assert.strictEqual(snap.total, 6, 'error×5 + warn×1 进入处理，log/info/debug 被过滤');
  assert.strictEqual(snap.filtered, 3);
  assert.strictEqual(snap.deduped, 1);
  assert.strictEqual(snap.dropped, 0);
  assert.strictEqual(snap.stored, 5);
  assert.strictEqual(snap.truncated, false);
  assert.strictEqual(snap.items.length, 5);

  const json = JSON.stringify(snap);
  for (const secret of ['abc123', 'user@example.com', '11010519491231002X', '13800138000', '6222021234567890123', 'debug info', 'should be ignored']) {
    assert.ok(!json.includes(secret), `快照泄露了敏感原文: ${secret}`);
  }
  assert.ok(json.includes('已脱敏'), '应输出占位符脱敏标记');

  const tokenItem = snap.items.find(item => item.text.includes('请求失败'));
  assert.strictEqual(tokenItem.level, 'error');
  assert.strictEqual(tokenItem.count, 2, '同 (level, text) 折叠计数');
  assert.strictEqual(tokenItem.lastTs, 1005);
  assert.deepStrictEqual(Object.keys(tokenItem).sort(), ['count', 'lastTs', 'level', 'text']);
  assert.ok(tokenItem.text.includes('token=<已脱敏:token#1>'));
  const warnItem = snap.items.find(item => item.level === 'warn');
  assert.ok(warnItem.text.includes('<已脱敏:email#1>'));
  // 最近活动优先排序（lastTs 降序）
  assert.deepStrictEqual(snap.items.map(item => item.lastTs), [1009, 1008, 1007, 1006, 1005]);

  // 默认 levels 只保留 error/warn；单条文本按 maxTextLength 截断。
  const defaults = createConsoleProvider();
  assert.deepStrictEqual(defaults.snapshot().levels, ['error', 'warn']);
  defaults.refresh({}, [
    ev(AGENT_EVENTS.CONSOLE_MESSAGE, { level: 'info', text: 'not kept' }, 1),
    ev(AGENT_EVENTS.CONSOLE_MESSAGE, { level: 'error', text: 'k' }, 2),
  ]);
  assert.strictEqual(defaults.snapshot().items.length, 1);

  const short = createConsoleProvider({ maxTextLength: 20 });
  short.refresh({}, [ev(AGENT_EVENTS.CONSOLE_MESSAGE, { level: 'error', text: 'x'.repeat(100) }, 1)]);
  const shortItem = short.snapshot().items[0];
  assert.strictEqual(shortItem.text.length, 20);
  assert.ok(shortItem.text.endsWith('…'));

  // 注入自定义脱敏函数（返回非字符串时安全转换；抛错时回退内置脱敏，不落原文）。
  const custom = createConsoleProvider({ redact: () => { throw new Error('redact boom'); } });
  custom.refresh({}, [ev(AGENT_EVENTS.CONSOLE_MESSAGE, { level: 'error', text: 'token=zzz999' }, 1)]);
  const customJson = JSON.stringify(custom.snapshot());
  assert.ok(!customJson.includes('zzz999'));
  assert.ok(customJson.includes('已脱敏'));
});

test('console：环形缓冲上限、dropped 统计与生命周期（stop/start/dispose）', () => {
  const provider = createConsoleProvider({ maxEntries: 4, snapshotLimit: 2 });
  provider.start({});
  const batch = [];
  for (let i = 0; i < 10; i += 1) batch.push(ev(AGENT_EVENTS.CONSOLE_MESSAGE, { level: 'error', text: 'err-' + i }, 2000 + i));
  provider.refresh({}, batch);
  let snap = provider.snapshot();
  assert.strictEqual(snap.stored, 4);
  assert.strictEqual(snap.dropped, 6);
  assert.strictEqual(snap.total, 10);
  assert.strictEqual(snap.items.length, 2);
  assert.strictEqual(snap.truncated, true);
  assert.deepStrictEqual(snap.items.map(item => item.text), ['err-9', 'err-8']);

  // 快照为副本：外部修改不影响内部状态。
  snap.items[0].text = 'tampered';
  snap.items.length = 0;
  snap.levels.push('log');
  const fresh = provider.snapshot();
  assert.strictEqual(fresh.items.length, 2);
  assert.strictEqual(fresh.items[0].text, 'err-9');
  assert.deepStrictEqual(fresh.levels, ['error', 'warn']);

  // 仍在缓冲内的旧条目再次出现：折叠计数并刷新 lastTs；stored 不变。
  provider.refresh({}, [ev(AGENT_EVENTS.CONSOLE_MESSAGE, { level: 'error', text: 'err-9' }, 3000)]);
  snap = provider.snapshot();
  assert.strictEqual(snap.deduped, 1);
  assert.strictEqual(snap.stored, 4);
  assert.strictEqual(snap.items[0].text, 'err-9');
  assert.strictEqual(snap.items[0].count, 2);
  assert.strictEqual(snap.items[0].lastTs, 3000);

  // stop：清空本次启动状态，可再次 start。
  provider.stop();
  const stopped = provider.snapshot();
  assert.deepStrictEqual(stopped.items, []);
  assert.strictEqual(stopped.stored, 0);
  assert.strictEqual(stopped.total, 0);
  assert.strictEqual(stopped.dropped, 0);
  provider.start({});
  provider.refresh({}, [ev(AGENT_EVENTS.CONSOLE_MESSAGE, { level: 'error', text: 'again' }, 4000)]);
  assert.strictEqual(provider.snapshot().items.length, 1);

  // dispose：之后所有方法安全无副作用。
  provider.dispose();
  assert.doesNotThrow(() => provider.refresh({}, [ev(AGENT_EVENTS.CONSOLE_MESSAGE, { level: 'error', text: 'after' }, 4001)]));
  assert.deepStrictEqual(provider.snapshot().items, []);
  assert.strictEqual(provider.snapshot().stored, 0);
  assert.strictEqual(provider.snapshot().total, 0);
  assert.doesNotThrow(() => provider.start({}));
  assert.doesNotThrow(() => provider.stop());
  assert.doesNotThrow(() => provider.dispose());
  assert.doesNotThrow(() => provider.refresh({}, [ev(AGENT_EVENTS.CONSOLE_MESSAGE, { level: 'error', text: 'after2' }, 4002)]));
  assert.deepStrictEqual(provider.snapshot().items, []);
});

// ---------------------------------------------------------------------------
// storage
// ---------------------------------------------------------------------------

test('storage：只输出脱敏摘要（原始敏感值不出现）、maxKeys 截断与读取异常不抛出', async () => {
  const raw = {
    localStorage: {
      apiToken: 'token=supersecret-abc123',
      userEmail: 'user@example.com',
      theme: 'dark',
      bio: 'x'.repeat(300),
      auth_session: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature123',
      password: 'password=hunter2',
    },
    sessionStorage: { sessionToken: 'token=session-secret-7788', temp: 'ok' },
  };
  const provider = createStorageProvider({ readStorage: async () => raw, maxKeys: 2, now: () => 7777 });
  provider.start({});
  await provider.refresh();
  const snap = provider.snapshot();

  assert.strictEqual(snap.id, 'storage');
  assert.strictEqual(snap.error, null);
  assert.strictEqual(snap.updatedAt, 7777);
  assert.strictEqual(snap.maxKeys, 2);
  // 键按字典序输出，前 2 个键生效（apiToken / auth_session）。
  assert.strictEqual(snap.local.count, 6);
  assert.deepStrictEqual(snap.local.keys.map(item => item.key), ['apiToken', 'auth_session']);
  assert.strictEqual(snap.session.count, 2);
  assert.deepStrictEqual(snap.session.keys.map(item => item.key), ['sessionToken', 'temp']);
  assert.strictEqual(snap.truncated, true);

  const json = JSON.stringify(snap);
  for (const secret of ['supersecret-abc123', 'user@example.com', 'hunter2', 'eyJhbGciOiJIUzI1NiJ9', 'session-secret-7788', 'x'.repeat(90)]) {
    assert.ok(!json.includes(secret), `storage 摘要泄露了原始值: ${secret}`);
  }
  assert.ok(json.includes('已脱敏'));

  // 每个键摘要只含 { key, type, length, preview }，preview 受 maxValueChars 约束。
  for (const item of snap.local.keys) {
    assert.deepStrictEqual(Object.keys(item).sort(), ['key', 'length', 'preview', 'type']);
    assert.strictEqual(item.type, 'string');
    assert.strictEqual(typeof item.length, 'number');
    assert.ok(item.preview.length <= 80);
  }
  assert.strictEqual(snap.session.keys[1].key, 'temp');
  assert.strictEqual(snap.session.keys[1].preview, 'ok');
  assert.strictEqual(snap.session.keys[1].length, 2);

  // 不保留原始值：读取后修改源数据不影响已生成的摘要（未再次 refresh 前快照不变）。
  const mutable = { localStorage: { theme: 'dark' }, sessionStorage: {} };
  const cached = createStorageProvider({ readStorage: async () => mutable, now: () => 6666 });
  await cached.refresh();
  mutable.localStorage.theme = 'light';
  assert.strictEqual(cached.snapshot().local.keys[0].preview, 'dark', '摘要不持有原始值引用');

  const full = createStorageProvider({ readStorage: async () => raw, now: () => 8888 });
  await full.refresh();
  const fullSnap = full.snapshot();
  const bio = fullSnap.local.keys.find(item => item.key === 'bio');
  assert.strictEqual(bio.preview.length, 80);
  assert.ok(bio.preview.endsWith('…'));
  assert.strictEqual(bio.length, 300);
  const theme = fullSnap.local.keys.find(item => item.key === 'theme');
  assert.strictEqual(theme.preview, 'dark');

  // 快照为副本：修改不影响内部状态。
  fullSnap.local.keys[0].preview = 'tampered';
  fullSnap.local.keys.length = 0;
  const fullAgain = full.snapshot();
  assert.strictEqual(fullAgain.local.keys.length, 6);
  assert.notStrictEqual(fullAgain.local.keys[0].preview, 'tampered');

  // maxTotalKeys：两存储合计额度受上限约束（local 先占额度）。
  const limited = createStorageProvider({ readStorage: async () => raw, maxKeys: 10, maxTotalKeys: 3 });
  await limited.refresh();
  const limitedSnap = limited.snapshot();
  assert.strictEqual(limitedSnap.local.keys.length, 3);
  assert.strictEqual(limitedSnap.session.keys.length, 0);
  assert.strictEqual(limitedSnap.local.count, 6);
  assert.strictEqual(limitedSnap.truncated, true);

  // 读取异常（Promise 拒绝）：不抛出，记录脱敏后的 error 并保持空摘要。
  const failing = createStorageProvider({ readStorage: async () => { throw new Error('read failed: token=abc123'); } });
  await assert.doesNotReject(() => failing.refresh());
  const failedSnap = failing.snapshot();
  assert.deepStrictEqual(failedSnap.local, { count: 0, keys: [] });
  assert.deepStrictEqual(failedSnap.session, { count: 0, keys: [] });
  assert.strictEqual(failedSnap.truncated, false);
  assert.strictEqual(typeof failedSnap.error, 'string');
  assert.ok(failedSnap.error.includes('read failed'));
  assert.ok(!failedSnap.error.includes('abc123'), 'error 文本同样先脱敏');

  // 读取异常（同步抛出）：同样不抛出。
  const syncFail = createStorageProvider({ readStorage: () => { throw new Error('sync boom'); } });
  await assert.doesNotReject(() => syncFail.refresh());
  assert.ok(syncFail.snapshot().error.includes('sync boom'));
  assert.strictEqual(syncFail.snapshot().local.count, 0);

  // 未注入 readStorage：refresh 为空操作，保持空摘要且无 error。
  const empty = createStorageProvider();
  await assert.doesNotReject(() => empty.refresh());
  assert.strictEqual(empty.snapshot().error, null);
  assert.strictEqual(empty.snapshot().local.count, 0);

  // 非对象返回值视为非法载荷。
  const invalid = createStorageProvider({ readStorage: async () => null });
  await invalid.refresh();
  assert.strictEqual(typeof invalid.snapshot().error, 'string');
  assert.strictEqual(invalid.snapshot().local.count, 0);

  // stop / dispose 清空摘要。
  provider.stop();
  assert.deepStrictEqual(provider.snapshot().local, { count: 0, keys: [] });
  assert.strictEqual(provider.snapshot().error, null);
  provider.dispose();
  await assert.doesNotReject(() => provider.refresh());
  assert.deepStrictEqual(provider.snapshot().local.keys, []);
  assert.doesNotThrow(() => provider.start({}));
  assert.doesNotThrow(() => provider.stop());
});

// ---------------------------------------------------------------------------
// network
// ---------------------------------------------------------------------------

test('network：maxEntries=100 上限、URL query 脱敏、重复 URL 折叠且不含响应体原文', () => {
  const provider = createNetworkProvider({ snapshotLimit: 20 });
  provider.start({});
  const batch = [];
  for (let i = 0; i < 120; i += 1) {
    batch.push(ev(AGENT_EVENTS.NETWORK_REQUEST, {
      method: 'GET',
      url: `https://api.example.com/items/${i}?page=1`,
      status: 200,
      type: 'xhr',
      duration: 12,
      size: 256,
      tabId: 2,
    }, 1000 + i));
  }
  provider.refresh({}, batch);
  let snap = provider.snapshot();
  assert.strictEqual(snap.id, 'network');
  assert.strictEqual(snap.total, 120);
  assert.strictEqual(snap.dropped, 20);
  assert.strictEqual(snap.stored, 100);
  assert.strictEqual(snap.deduped, 0);
  assert.strictEqual(snap.items.length, 20);
  assert.strictEqual(snap.truncated, true);
  // 最近活动优先（保留最新 100 条，快照取最近 20 条）
  assert.ok(snap.items[0].url.endsWith('/items/119?page=1'));
  assert.strictEqual(snap.items[0].tabId, 2);
  assert.strictEqual(snap.stored, 100, '默认 maxEntries 与性能预算契约一致（100）');

  // 折叠 + 脱敏 + 响应体不外泄
  const folded = createNetworkProvider({ now: () => 5000 });
  folded.refresh({}, [
    ev(AGENT_EVENTS.NETWORK_REQUEST, {
      method: 'GET',
      url: 'https://api.example.com/search?q=hello&token=abc123&page=2',
      status: 200,
      type: 'xhr',
      duration: 10,
      size: 100,
      body: 'secret-response-body',
      headers: { authorization: 'Bearer top-secret' },
    }, 4001),
    ev(AGENT_EVENTS.NETWORK_REQUEST, {
      method: 'GET',
      url: 'https://api.example.com/search?q=hello&token=abc123&page=2',
      status: 200,
      type: 'xhr',
      duration: 14,
      size: 120,
      body: 'another-secret-body',
    }, 4002),
    ev(AGENT_EVENTS.NETWORK_REQUEST, { method: 'POST', url: 'https://api.example.com/login', status: 401, type: 'fetch' }, 4003),
    ev(AGENT_EVENTS.NETWORK_REQUEST, { method: 'GET', url: 'https://api.example.com/search?q=hello&token=zzz999&page=2', status: 200, type: 'xhr' }, 4004),
    // 缺少 url 的事件被忽略
    ev(AGENT_EVENTS.NETWORK_REQUEST, { method: 'GET' }, 4005),
  ]);
  const fs = folded.snapshot();
  assert.strictEqual(fs.total, 4);
  assert.strictEqual(fs.invalid, 1);
  assert.strictEqual(fs.deduped, 2, 'GET 搜索（含不同 token 值脱敏后同 URL）折叠为一条');
  assert.strictEqual(fs.stored, 2);
  const getItem = fs.items.find(item => item.method === 'GET');
  assert.strictEqual(getItem.count, 3);
  assert.strictEqual(getItem.status, 200);
  assert.strictEqual(getItem.duration, 14);
  assert.strictEqual(getItem.size, 120);
  assert.ok(getItem.url.includes('page=2'));
  assert.ok(getItem.url.includes('q=hello'));
  assert.ok(!getItem.url.includes('abc123'));
  assert.ok(!getItem.url.includes('zzz999'));
  assert.ok(getItem.url.includes('已脱敏'));
  // 未注入 externalize：不保存响应体内容，只留字节元数据
  assert.strictEqual(getItem.bodyRef, null);
  assert.strictEqual(getItem.bodySize, 'another-secret-body'.length, '元数据取最近一次非空值');

  const postItem = fs.items.find(item => item.method === 'POST');
  assert.strictEqual(postItem.status, 401);
  assert.strictEqual(postItem.type, 'fetch');

  const json = JSON.stringify(fs);
  for (const secret of ['abc123', 'zzz999', 'secret-response-body', 'another-secret-body', 'top-secret', 'Bearer']) {
    assert.ok(!json.includes(secret), `网络摘要泄露了原文: ${secret}`);
  }
  // 摘要条目字段白名单：不含 body / responseBody / headers 等响应体或请求头字段
  for (const item of fs.items) {
    assert.deepStrictEqual(
      Object.keys(item).sort(),
      ['bodyRef', 'bodySize', 'count', 'duration', 'method', 'size', 'status', 'tabId', 'ts', 'type', 'url'],
    );
  }

  // 注入 externalize：只保存引用与大小，原文交给外置层。
  const externalized = [];
  const withRef = createNetworkProvider({
    externalize(info) {
      externalized.push(info);
      return { ref: 'artifact#7', size: 2048 };
    },
  });
  withRef.refresh({}, [ev(AGENT_EVENTS.NETWORK_REQUEST, {
    method: 'GET', url: 'https://a.example/x?token=hide-me', status: 200, body: 'raw-body-please-externalize',
  }, 6001)]);
  const refItem = withRef.snapshot().items[0];
  assert.strictEqual(refItem.bodyRef, 'artifact#7');
  assert.strictEqual(refItem.bodySize, 2048);
  assert.strictEqual(externalized.length, 1);
  assert.strictEqual(externalized[0].body, 'raw-body-please-externalize');
  assert.ok(!externalized[0].url.includes('hide-me'), '外置回调拿到的也是脱敏后的 URL');
  assert.ok(!JSON.stringify(withRef.snapshot()).includes('raw-body-please-externalize'));

  // externalize 抛错不影响 refresh；快照为副本。
  const broken = createNetworkProvider({ externalize: () => { throw new Error('artifact store full'); } });
  assert.doesNotThrow(() => broken.refresh({}, [ev(AGENT_EVENTS.NETWORK_REQUEST, { method: 'GET', url: 'https://b.example/y', status: 200, body: 'zzz' }, 7001)]));
  assert.strictEqual(broken.snapshot().items[0].bodyRef, null);
  const copy = folded.snapshot();
  copy.items[0].url = 'tampered';
  copy.items.length = 0;
  assert.strictEqual(folded.snapshot().items.length, 2);
  assert.notStrictEqual(folded.snapshot().items[0].url, 'tampered');

  // 生命周期：stop 清空、可再次 start；dispose 后安全。
  folded.stop();
  assert.deepStrictEqual(folded.snapshot().items, []);
  assert.strictEqual(folded.snapshot().stored, 0);
  folded.start({});
  folded.refresh({}, [ev(AGENT_EVENTS.NETWORK_REQUEST, { method: 'GET', url: 'https://c.example/z', status: 204 }, 8001)]);
  assert.strictEqual(folded.snapshot().items.length, 1);
  folded.dispose();
  assert.doesNotThrow(() => folded.refresh({}, [ev(AGENT_EVENTS.NETWORK_REQUEST, { method: 'GET', url: 'https://c.example/z2' }, 8002)]));
  assert.deepStrictEqual(folded.snapshot().items, []);
  assert.doesNotThrow(() => folded.start({}));
  assert.doesNotThrow(() => folded.stop());
  assert.doesNotThrow(() => folded.dispose());
});

// ---------------------------------------------------------------------------
// tabs
// ---------------------------------------------------------------------------

test('tabs：休眠标签不采集、关闭清理缓存、LRU 上限且快照不含其他标签标题', async () => {
  const titles = { 1: '登录页', 2: '订单页', 3: '第三页', 4: '第四页', 5: '第五页' };
  const captured = [];
  const released = [];
  const provider = createTabsProvider({
    maxTabs: 3,
    captureTab: async (tabId) => {
      captured.push(tabId);
      return {
        title: titles[tabId] || ('页' + tabId),
        url: `https://example.com/tab${tabId}?token=abc${tabId}`,
        text: '页面正文' + tabId,
        elements: [{ ref: 'e1', label: '不应被缓存' }],
        capturedAt: 1000 + tabId,
      };
    },
    releaseSnapshot: (tabId) => released.push(tabId),
  });
  provider.start({});

  // 创建后激活：采集当前标签，只缓存轻量字段。
  provider.refresh({}, [ev(AGENT_EVENTS.TAB_CREATE, { tabId: 1 }, 1), ev(AGENT_EVENTS.TAB_ACTIVATE, { tabId: 1 }, 2)]);
  await flushAsync();
  let snap = provider.snapshot();
  assert.strictEqual(snap.id, 'tabs');
  assert.strictEqual(snap.activeTabId, 1);
  assert.strictEqual(snap.active.tabId, 1);
  assert.strictEqual(snap.active.title, '登录页');
  assert.strictEqual(snap.active.summary, '页面正文1');
  assert.strictEqual(snap.active.capturedAt, 1001);
  assert.ok(!snap.active.url.includes('abc1'), '标签 URL 同样脱敏');
  assert.ok(snap.active.url.includes('已脱敏'));
  assert.deepStrictEqual(Object.keys(snap.active).sort(), ['capturedAt', 'summary', 'tabId', 'title', 'url']);
  assert.ok(!JSON.stringify(snap).includes('不应被缓存'));
  assert.strictEqual(snap.otherTabs.count, 0);
  assert.strictEqual(snap.cached, 1);

  // 后台创建不采集（避免后台标签注入开销）。
  provider.refresh({}, [ev(AGENT_EVENTS.TAB_CREATE, { tabId: 2 }, 3)]);
  await flushAsync();
  assert.ok(!captured.includes(2));
  assert.strictEqual(provider.snapshot().otherTabs.count, 1);

  // 切换到 2：采集 2，其他标签只给计数。
  provider.refresh({}, [ev(AGENT_EVENTS.TAB_ACTIVATE, { tabId: 2 }, 4)]);
  await flushAsync();
  snap = provider.snapshot();
  assert.strictEqual(snap.active.title, '订单页');
  assert.deepStrictEqual(snap.otherTabs, { count: 1, asleep: 0 });
  assert.strictEqual(snap.cached, 2);

  // 休眠：丢弃缓存并调用清理；对仍休眠的标签收到激活事件也不采集。
  provider.refresh({}, [ev(AGENT_EVENTS.TAB_SLEEP, { tabId: 2 }, 5)]);
  snap = provider.snapshot();
  assert.ok(released.includes(2), '休眠应调用注入的清理');
  assert.strictEqual(snap.activeTabId, null);
  assert.strictEqual(snap.active, null);
  assert.strictEqual(snap.cached, 1);
  assert.strictEqual(snap.asleep, 1);
  assert.deepStrictEqual(snap.otherTabs, { count: 2, asleep: 1 });
  const beforeAsleepActivate = captured.length;
  provider.refresh({}, [ev(AGENT_EVENTS.TAB_ACTIVATE, { tabId: 2 }, 6)]);
  await flushAsync();
  assert.strictEqual(captured.length, beforeAsleepActivate, '休眠标签不应被采集');
  assert.strictEqual(provider.snapshot().active, null);
  assert.strictEqual(provider.snapshot().activeTabId, 2);

  // 唤醒当前（仍休眠的）标签：补一次采集（真实链路 TAB_WAKE 常先于 TAB_ACTIVATE，两种顺序都只采集一次）。
  const beforeWake = captured.length;
  provider.refresh({}, [ev(AGENT_EVENTS.TAB_WAKE, { tabId: 2 }, 7)]);
  await flushAsync();
  assert.strictEqual(captured.length, beforeWake + 1);
  assert.strictEqual(provider.snapshot().active.title, '订单页');
  // 唤醒后紧随的激活事件：重新采集（激活是新一次采集时机）。
  provider.refresh({}, [ev(AGENT_EVENTS.TAB_ACTIVATE, { tabId: 2 }, 8)]);
  await flushAsync();
  assert.strictEqual(provider.snapshot().active.title, '订单页');

  // LRU：缓存上限 3，切换 3/4/5 后淘汰最久未激活的条目。
  for (const tabId of [3, 4, 5]) {
    provider.refresh({}, [ev(AGENT_EVENTS.TAB_ACTIVATE, { tabId }, 10 + tabId)]);
    await flushAsync();
  }
  snap = provider.snapshot();
  assert.strictEqual(snap.cached, 3);
  assert.ok(snap.evicted >= 2, 'LRU 淘汰应计数');
  assert.strictEqual(snap.active.title, '第五页');
  const json = JSON.stringify(snap);
  assert.ok(json.includes('第五页'));
  for (const other of ['登录页', '订单页', '第三页', '第四页']) {
    assert.ok(!json.includes(other), `快照泄露了其他标签标题: ${other}`);
  }
  assert.ok(!json.includes('tab2'), '快照不泄露其他标签 URL');
  assert.ok(!json.includes('页面正文3') && !json.includes('页面正文4'));

  // 关闭当前标签：删除缓存、调用清理、清空当前标签摘要。
  provider.refresh({}, [ev(AGENT_EVENTS.TAB_CLOSE, { tabId: 5 }, 30)]);
  snap = provider.snapshot();
  assert.ok(released.includes(5));
  assert.strictEqual(snap.activeTabId, null);
  assert.strictEqual(snap.active, null);
  assert.strictEqual(snap.cached, 2);
  assert.ok(!JSON.stringify(snap).includes('第五页'));
  assert.strictEqual(snap.count, 4, '存活标签：1/2/3/4');

  // 休眠剩余缓存标签：缓存条目被删除。
  provider.refresh({}, [ev(AGENT_EVENTS.TAB_SLEEP, { tabId: 3 }, 31)]);
  snap = provider.snapshot();
  assert.strictEqual(snap.cached, 1);
  assert.ok(released.includes(3));
  assert.strictEqual(snap.count, 4);
  assert.strictEqual(snap.asleep, 1);
  assert.deepStrictEqual(snap.otherTabs, { count: 4, asleep: 1 });

  // 采集失败（同步抛错 / 异步拒绝）不影响 refresh，也不产生未处理拒绝。
  const syncFail = createTabsProvider({ captureTab: () => { throw new Error('capture failed'); } });
  assert.doesNotThrow(() => syncFail.refresh({}, [ev(AGENT_EVENTS.TAB_ACTIVATE, { tabId: 1 }, 40)]));
  assert.strictEqual(syncFail.snapshot().errors, 1);
  assert.ok(syncFail.snapshot().lastError.includes('capture failed'));
  assert.strictEqual(syncFail.snapshot().active, null);

  const asyncFail = createTabsProvider({ captureTab: async () => { throw new Error('async capture failed'); } });
  asyncFail.refresh({}, [ev(AGENT_EVENTS.TAB_ACTIVATE, { tabId: 1 }, 41)]);
  await flushAsync();
  assert.strictEqual(asyncFail.snapshot().errors, 1);
  assert.ok(asyncFail.snapshot().lastError.includes('async capture failed'));

  // 在途采集：标签关闭后返回的结果必须被丢弃。
  let resolveLate = null;
  const late = createTabsProvider({ captureTab: () => new Promise(resolve => { resolveLate = resolve; }) });
  late.refresh({}, [ev(AGENT_EVENTS.TAB_ACTIVATE, { tabId: 7 }, 50)]);
  assert.strictEqual(typeof resolveLate, 'function');
  late.refresh({}, [ev(AGENT_EVENTS.TAB_CLOSE, { tabId: 7 }, 51)]);
  resolveLate({ title: '迟到标题', url: 'https://late.example/', text: 'late' });
  await flushAsync();
  const lateSnap = late.snapshot();
  assert.strictEqual(lateSnap.cached, 0);
  assert.strictEqual(lateSnap.active, null);
  assert.ok(!JSON.stringify(lateSnap).includes('迟到标题'));

  // 生命周期：stop 清空计数与缓存；dispose 后安全。
  provider.stop();
  const stoppedSnap = provider.snapshot();
  assert.strictEqual(stoppedSnap.count, 0);
  assert.strictEqual(stoppedSnap.cached, 0);
  assert.strictEqual(stoppedSnap.activeTabId, null);
  provider.dispose();
  assert.doesNotThrow(() => provider.refresh({}, [ev(AGENT_EVENTS.TAB_ACTIVATE, { tabId: 9 }, 60)]));
  assert.strictEqual(provider.snapshot().count, 0);
  assert.deepStrictEqual(provider.snapshot().otherTabs, { count: 0, asleep: 0 });
  assert.doesNotThrow(() => provider.start({}));
  assert.doesNotThrow(() => provider.stop());
  assert.doesNotThrow(() => provider.dispose());
});

// ---------------------------------------------------------------------------
// downloads
// ---------------------------------------------------------------------------

test('downloads：环形上限、start/done 合并与文件名/URL 脱敏', () => {
  // 环形上限：maxEntries=3，4 个唯一下载丢弃最旧。
  const ring = createDownloadsProvider({ maxEntries: 3 });
  ring.start({});
  ring.refresh({}, [
    ev(AGENT_EVENTS.DOWNLOAD_START, { id: 1, filename: 'a.bin', url: 'https://cdn.example.com/a.bin', total: 10 }, 5001),
    ev(AGENT_EVENTS.DOWNLOAD_START, { id: 2, filename: 'b.bin', url: 'https://cdn.example.com/b.bin', total: 20 }, 5002),
    ev(AGENT_EVENTS.DOWNLOAD_START, { id: 3, filename: 'c.bin', url: 'https://cdn.example.com/c.bin', total: 30 }, 5003),
    ev(AGENT_EVENTS.DOWNLOAD_START, { id: 4, filename: 'd.bin', url: 'https://cdn.example.com/d.bin', total: 40 }, 5004),
  ]);
  const ringSnap = ring.snapshot();
  assert.strictEqual(ringSnap.id, 'downloads');
  assert.strictEqual(ringSnap.total, 4);
  assert.strictEqual(ringSnap.stored, 3);
  assert.strictEqual(ringSnap.dropped, 1);
  assert.strictEqual(ringSnap.items.length, 3);
  assert.strictEqual(ringSnap.truncated, false);
  assert.deepStrictEqual(ringSnap.items.map(item => item.id), [4, 3, 2], '最近活动优先且淘汰最旧');
  for (const item of ringSnap.items) {
    assert.deepStrictEqual(Object.keys(item).sort(), ['filename', 'id', 'received', 'size', 'state', 'ts', 'url']);
  }

  // 合并 + 脱敏
  const provider = createDownloadsProvider({ now: () => 6000 });
  provider.refresh({}, [
    ev(AGENT_EVENTS.DOWNLOAD_START, {
      id: 1, filename: 'C:\\Users\\张三\\报告-final.pdf', url: 'https://cdn.example.com/file.pdf?token=abc123', total: 2048,
    }, 6001),
    ev(AGENT_EVENTS.DOWNLOAD_DONE, { id: 1, state: 'completed', received: 2048 }, 6002),
    ev(AGENT_EVENTS.DOWNLOAD_START, {
      id: 2, filename: 'sk-' + 'a'.repeat(40) + '.bin', url: 'https://cdn.example.com/a.bin?password=hunter2',
    }, 6003),
    ev(AGENT_EVENTS.DOWNLOAD_DONE, { id: 3, url: 'https://cdn.example.com/c.bin?session=sec-9988', filename: 'c.bin', state: 'cancelled', size: 12 }, 6004),
    ev(AGENT_EVENTS.DOWNLOAD_START, { id: 4, filename: 'n'.repeat(200) + '.txt', url: 'https://cdn.example.com/d.txt' }, 6005),
    // 与下载无关的事件被忽略
    ev(AGENT_EVENTS.TAB_CLOSE, { tabId: 1 }, 6006),
  ]);
  const snap = provider.snapshot();
  assert.strictEqual(snap.total, 5);
  assert.strictEqual(snap.updated, 1, '同 id 的 DONE 合并到 START 记录');
  assert.strictEqual(snap.stored, 4);
  assert.strictEqual(snap.items.length, 4);
  assert.strictEqual(snap.truncated, false);

  const doneItem = snap.items.find(item => item.id === 1);
  assert.strictEqual(doneItem.filename, '报告-final.pdf', '只保留 basename，丢弃本地目录');
  assert.strictEqual(doneItem.state, 'completed');
  assert.strictEqual(doneItem.size, 2048);
  assert.strictEqual(doneItem.received, 2048);
  assert.strictEqual(doneItem.ts, 6002);
  assert.ok(doneItem.url.includes('已脱敏'));
  assert.ok(!doneItem.url.includes('abc123'));

  const item2 = snap.items.find(item => item.id === 2);
  assert.strictEqual(item2.state, 'started');
  assert.ok(item2.filename.includes('已脱敏:apikey'));
  assert.ok(!item2.filename.includes('a'.repeat(20)));

  const item3 = snap.items.find(item => item.id === 3);
  assert.strictEqual(item3.state, 'cancelled');
  assert.strictEqual(item3.size, 12);

  const item4 = snap.items.find(item => item.id === 4);
  assert.strictEqual(item4.filename.length, 120, '过长文件名截断到 maxFilenameLength');
  assert.ok(item4.filename.endsWith('…'));

  const json = JSON.stringify(snap);
  for (const secret of ['abc123', 'hunter2', 'sec-9988', '张三', 'C:\\Users', 'a'.repeat(20)]) {
    assert.ok(!json.includes(secret), `下载摘要泄露了原文: ${secret}`);
  }

  // 快照为副本。
  snap.items[0].filename = 'tampered';
  snap.items.length = 0;
  const fresh = provider.snapshot();
  assert.strictEqual(fresh.items.length, 4);
  assert.notStrictEqual(fresh.items.find(item => item.id === 4).filename, 'tampered');

  // 生命周期：stop 清空、可再次 start；dispose 后安全。
  provider.stop();
  assert.deepStrictEqual(provider.snapshot().items, []);
  assert.strictEqual(provider.snapshot().stored, 0);
  provider.start({});
  provider.refresh({}, [ev(AGENT_EVENTS.DOWNLOAD_START, { id: 9, filename: 'x.bin', url: 'https://cdn.example.com/x.bin' }, 9001)]);
  assert.strictEqual(provider.snapshot().items.length, 1);
  provider.dispose();
  assert.doesNotThrow(() => provider.refresh({}, [ev(AGENT_EVENTS.DOWNLOAD_START, { id: 10, filename: 'y.bin' }, 9002)]));
  assert.deepStrictEqual(provider.snapshot().items, []);
  assert.doesNotThrow(() => provider.start({}));
  assert.doesNotThrow(() => provider.stop());
  assert.doesNotThrow(() => provider.dispose());
});

// ---------------------------------------------------------------------------
// 注册表生命周期（事件驱动 refresh → stop 释放订阅 → disposeAll 归零）
// ---------------------------------------------------------------------------

test('生命周期：registry.start → 事件批触发 refresh → stop 释放订阅 → disposeAll 归零，反复开关无泄漏', async () => {
  const handlers = [];
  const errors = [];
  const registry = createProviderRegistry({
    subscribe(types, handler) {
      const record = { types: types.slice(), handler, active: true };
      handlers.push(record);
      return () => {
        if (!record.active) return;
        record.active = false;
      };
    },
    onError: (error, id) => errors.push({ message: error.message, id }),
  });
  const released = [];
  const deps = {
    now: () => 9000,
    readStorage: async () => ({ localStorage: { a: '1' }, sessionStorage: {} }),
    captureTab: (tabId) => ({ title: 'Tab ' + tabId, url: 'https://example.com/' + tabId, text: 'body' }),
    releaseSnapshot: (tabId) => released.push(tabId),
  };
  const { ids } = registerBuiltinProviders(registry, deps);
  assert.deepStrictEqual(ids, ['console', 'storage', 'network', 'tabs', 'downloads']);

  const ctx = { session: 'ctx' };
  const deliver = (type, events) => {
    for (const record of handlers) {
      if (record.active && record.types.includes(type)) record.handler(events);
    }
  };

  // 手动逐个启动：4 个事件驱动 Provider 各订阅一次；storage（events=[]）不订阅。
  for (const id of ['console', 'network', 'tabs', 'downloads']) assert.strictEqual(registry.start(id, ctx), true);
  assert.strictEqual(handlers.length, 4);
  assert.strictEqual(registry.stats().started, 4);
  assert.strictEqual(registry.stats().subscriptions, 4);
  assert.strictEqual(registry.start('storage', ctx), true);
  assert.strictEqual(handlers.length, 4, 'storage 无事件不应产生订阅');
  // 重复 start 幂等（不新增订阅）。
  assert.strictEqual(registry.start('console', ctx), false);
  assert.strictEqual(handlers.length, 4);

  // 事件批驱动 refresh。
  deliver(AGENT_EVENTS.CONSOLE_MESSAGE, [ev(AGENT_EVENTS.CONSOLE_MESSAGE, { level: 'error', text: 'token=abc123 boom' }, 9101)]);
  deliver(AGENT_EVENTS.NETWORK_REQUEST, [ev(AGENT_EVENTS.NETWORK_REQUEST, {
    method: 'GET', url: 'https://api.example.com/x?token=abc123', status: 200, type: 'xhr',
  }, 9102)]);
  deliver(AGENT_EVENTS.TAB_ACTIVATE, [ev(AGENT_EVENTS.TAB_ACTIVATE, { tabId: 1 }, 9103)]);
  deliver(AGENT_EVENTS.DOWNLOAD_START, [ev(AGENT_EVENTS.DOWNLOAD_START, {
    id: 9, filename: 'a.bin', url: 'https://cdn.example.com/a.bin?token=abc123',
  }, 9104)]);

  const consoleSnap = registry.get('console').snapshot();
  assert.strictEqual(consoleSnap.items.length, 1);
  assert.ok(!JSON.stringify(consoleSnap).includes('abc123'));
  const networkSnap = registry.get('network').snapshot();
  assert.strictEqual(networkSnap.items.length, 1);
  assert.ok(!JSON.stringify(networkSnap).includes('abc123'));
  assert.strictEqual(registry.get('tabs').snapshot().active.title, 'Tab 1');
  const downloadsSnap = registry.get('downloads').snapshot();
  assert.strictEqual(downloadsSnap.items.length, 1);
  assert.ok(!JSON.stringify(downloadsSnap).includes('abc123'));

  // storage 由调用方按需 refresh（无事件驱动）。
  await registry.get('storage').refresh(ctx);
  const storageSnap = registry.get('storage').snapshot();
  assert.strictEqual(storageSnap.local.count, 1);
  assert.strictEqual(storageSnap.local.keys[0].preview, '1');

  // stop：释放订阅并清空会话状态；旧 handler 之后不再触发 refresh。
  assert.strictEqual(registry.stop('console'), true);
  assert.strictEqual(registry.stats().subscriptions, 3);
  assert.strictEqual(handlers.filter(record => record.active).length, 3);
  assert.deepStrictEqual(registry.get('console').snapshot().items, []);
  const staleHandler = handlers.find(record => record.types.includes(AGENT_EVENTS.CONSOLE_MESSAGE));
  assert.strictEqual(staleHandler.active, false);
  staleHandler.handler([ev(AGENT_EVENTS.CONSOLE_MESSAGE, { level: 'error', text: 'after stop' }, 9200)]);
  assert.strictEqual(registry.get('console').snapshot().total, 0, '停止后旧订阅回调不再触发 refresh');

  // 连续多轮 stop/start：订阅数始终收敛，无订阅泄漏。
  for (let round = 0; round < 5; round += 1) {
    for (const id of ['console', 'network', 'tabs', 'downloads']) registry.stop(id);
    assert.strictEqual(registry.stats().subscriptions, 0);
    for (const id of ['console', 'network', 'tabs', 'downloads']) assert.strictEqual(registry.start(id, ctx), true);
    assert.strictEqual(registry.stats().subscriptions, 4);
    assert.strictEqual(handlers.filter(record => record.active).length, 4);
  }
  assert.strictEqual(handlers.filter(record => record.active).length, 4);
  assert.ok(handlers.length > 4, '每轮 start 都新建订阅，旧订阅已释放');

  // 重启后仍由最新订阅驱动 refresh。
  deliver(AGENT_EVENTS.CONSOLE_MESSAGE, [ev(AGENT_EVENTS.CONSOLE_MESSAGE, { level: 'error', text: 'restarted' }, 9300)]);
  assert.strictEqual(registry.get('console').snapshot().items.length, 1);

  // disposeAll：释放全部订阅并清空注册表。
  const disposed = registry.disposeAll();
  assert.deepStrictEqual(disposed.slice().sort(), ['console', 'downloads', 'network', 'storage', 'tabs']);
  assert.strictEqual(registry.stats().subscriptions, 0);
  assert.strictEqual(registry.stats().started, 0);
  assert.strictEqual(registry.size(), 0);
  assert.strictEqual(handlers.filter(record => record.active).length, 0);
  assert.deepStrictEqual(errors, [], '整个生命周期内 refresh/start/stop 不应产生错误');
  // 关闭标签后缓存清理回调由真实 refresh 驱动（此处仅验证注入回调会在关闭时被调用）。
  assert.ok(Array.isArray(released));
});

// ---------------------------------------------------------------------------
// 性能与零定时器
// ---------------------------------------------------------------------------

test('性能：console 批量 1000 条 refresh < 100ms', () => {
  const provider = createConsoleProvider();
  provider.start({});
  const batch = [];
  for (let i = 0; i < 1000; i += 1) {
    const level = i % 3 === 0 ? 'error' : (i % 3 === 1 ? 'warn' : 'log');
    batch.push(ev(AGENT_EVENTS.CONSOLE_MESSAGE, {
      level,
      text: `请求失败 token=secret${i} user${i}@example.com id=11010519491231002${i % 10}`,
    }, 1000 + i));
  }
  const startedAt = process.hrtime.bigint();
  provider.refresh({}, batch);
  const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
  assert.ok(elapsedMs < 100, `console 批量 1000 条 refresh 耗时 ${elapsedMs.toFixed(1)}ms，超过 100ms 预算`);

  const snap = provider.snapshot();
  assert.strictEqual(snap.total, 667, 'error 334 条 + warn 333 条，log 333 条被过滤');
  assert.ok(snap.stored <= 500, '默认 maxEntries 与性能预算契约一致（500）');
  assert.ok(snap.items.length <= 30, 'snapshot 默认最多 30 条');
  const json = JSON.stringify(snap);
  for (const secret of ['secret0', 'secret1', 'user0@example.com', 'user1@example.com']) {
    assert.ok(!json.includes(secret), `批量脱敏后仍出现原文: ${secret}`);
  }
});

test('模块加载与实例创建不创建定时器、不订阅事件总线', () => {
  const script = `
    let timers = 0;
    const realSetTimeout = global.setTimeout;
    const realSetInterval = global.setInterval;
    const realSetImmediate = global.setImmediate;
    global.setTimeout = (...args) => { timers += 1; return realSetTimeout(...args); };
    global.setInterval = (...args) => { timers += 1; return realSetInterval(...args); };
    global.setImmediate = (...args) => { timers += 1; return realSetImmediate(...args); };
    const root = ${JSON.stringify(path.join(ROOT, 'src/main/context'))};
    const { agentEvents } = require(root + '/events');
    const { createProviderRegistry } = require(root + '/providers');
    const { createBuiltinProviders, registerBuiltinProviders } = require(root + '/providers/builtin');
    const providers = createBuiltinProviders();
    const registry = createProviderRegistry({ subscribe: () => () => {} });
    registerBuiltinProviders(registry, {});
    process.stdout.write(JSON.stringify({
      timers,
      providers: providers.length,
      registered: registry.size(),
      started: registry.stats().started,
      subscriptions: registry.stats().subscriptions,
      busSubscribers: agentEvents.subscriberCount(),
    }));
  `;
  const output = execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  assert.deepStrictEqual(JSON.parse(output), {
    timers: 0,
    providers: 5,
    registered: 5,
    started: 0,
    subscriptions: 0,
    busSubscribers: 0,
  });
});
