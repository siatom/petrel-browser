'use strict';

// P3 热路径 / P2 采集层零空闲 / 启动懒加载回归测试（纯 Node，无 Electron 依赖）。
//
// 覆盖：
//  1. 启动懒加载：require('src/main/agent') / require('src/main/ai') 只做本文件解析，
//     不连带加载 agent-tools / agent-store / redact / agent-egress / ai / i18n / encrypted-settings 等重型模块；
//     对外导出保持不变；首次使用（createAgent / chatAI 等）时才真正加载对应模块。
//  2. 请求预处理复用（PF5）：同内容重复请求复用工具路由、技能段与稳定前缀；
//     buildRequest 记录的 lastPreprocessMs 维护在 30ms 预算内；snapshot.budget.preprocessCache 暴露命中统计。
//  3. token 估算复用：同一工具 schema / 对象重复估算不再重复 JSON.stringify（WeakMap 按身份缓存）。
//  4. agent-store 异步合并写：高频保存只落盘最新一份；flush 后重新读取数据一致；删除会话生效。
//  5. 选择态异步写入：selectModel 不再走同步 writeFileSync，flush 后文件内容为最后一次选择。
//  6. P2 采集层零空闲：agentEvents 无订阅者时不分配缓冲/不创建定时器；5 个内置 Provider 全部 autoActivate=false
//     且注册后零订阅、零启动、零定时器。
//
// 运行：node tests/agent-perf-hotpath.test.cjs 或 node scripts/run-tests.mjs

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const { hashText, createPreprocessCache } = require('../src/main/agent-preprocess-cache');
const { estimateTokens, estimateRequestTokens, tokenMemoStats, resetTokenMemoStats } = require('../src/main/agent-budget');
const { createAgentStore } = require('../src/main/agent-store');
const { createAgent } = require('../src/main/agent');

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
process.on('exit', () => {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不影响测试结论 */ }
  }
});

function childProbe(script, args = []) {
  const result = spawnSync(process.execPath, ['-e', script, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30000,
  });
  if (result.status !== 0) {
    throw new Error('子进程探针失败：' + (result.stderr || '').trim().slice(0, 500));
  }
  return JSON.parse(result.stdout);
}

// ---------------------------------------------------------------------------
// 1. 启动懒加载：顶层 require 不连带加载重型模块，导出保持不变
// ---------------------------------------------------------------------------

test('懒加载：require agent.js 顶层只加载 agent.js 本身，导出保持 { createAgent }', () => {
  const out = childProbe(`
    const path = require('node:path');
    const target = path.resolve('src/main/agent.js');
    const mod = require(target);
    const loaded = Object.keys(require.cache)
      .map(file => path.relative(process.cwd(), file).replace(/\\\\/g, '/'))
      .filter(file => file.startsWith('src/'));
    process.stdout.write(JSON.stringify({ exports: Object.keys(mod).sort(), loaded }));
  `);
  assert.deepEqual(out.exports, ['createAgent'], 'agent.js 导出必须保持仅为 createAgent');
  assert.ok(out.loaded.includes('src/main/agent.js'));
  for (const heavy of [
    'src/main/agent-tools.js',
    'src/main/agent-store.js',
    'src/main/agent-egress.js',
    'src/main/agent-policy.js',
    'src/main/agent-policy-store.js',
    'src/main/agent-audit.js',
    'src/main/agent-compact.js',
    'src/main/agent-prompt.js',
    'src/main/agent-tool-router.js',
    'src/main/agent-context-assembly.js',
    'src/main/redact.js',
    'src/main/ai.js',
    'src/main/i18n.js',
    'src/main/network-capture.js',
  ]) {
    assert.ok(!out.loaded.includes(heavy), 'require(agent.js) 不应连带加载 ' + heavy + '（实际加载：' + out.loaded.join(', ') + '）');
  }
});

test('懒加载：require ai.js 顶层不加载 encrypted-settings（含 electron）与 i18n 语言包，导出保持不变', () => {
  const out = childProbe(`
    const path = require('node:path');
    const target = path.resolve('src/main/ai.js');
    const mod = require(target);
    const loaded = Object.keys(require.cache)
      .map(file => path.relative(process.cwd(), file).replace(/\\\\/g, '/'))
      .filter(file => file.startsWith('src/'));
    process.stdout.write(JSON.stringify({
      exports: Object.keys(mod).sort(),
      types: Object.fromEntries(Object.entries(mod).map(([k, v]) => [k, typeof v])),
      loaded,
      vision: [mod.supportsVision('openai', 'gpt-4o'), mod.supportsVision('anthropic'), mod.supportsVision('ollama', 'llava'), mod.supportsVision('ollama', 'qwen2')],
    }));
  `);
  assert.deepEqual(out.exports, ['chatAI', 'openAI', 'reorderPresetsById', 'reorderProvidersById', 'supportsVision'], 'ai.js 导出必须保持不变');
  assert.deepEqual(out.types, { chatAI: 'function', openAI: 'function', reorderPresetsById: 'function', reorderProvidersById: 'function', supportsVision: 'function' });
  assert.deepEqual(out.vision, [true, true, true, false], 'supportsVision 行为不应受懒加载影响');
  for (const heavy of ['src/main/encrypted-settings.js', 'src/main/i18n.js']) {
    assert.ok(!out.loaded.includes(heavy), 'require(ai.js) 不应连带加载 ' + heavy + '（实际加载：' + out.loaded.join(', ') + '）');
  }
});

test('懒加载：首次 createAgent / 首次取工具 schema 时才加载对应模块，运行功能不受影响', () => {
  const out = childProbe(`
    const os = require('node:os');
    const fs = require('node:fs');
    const path = require('node:path');
    const { createAgent } = require('./src/main/agent');
    const before = Object.keys(require.cache).map(f => path.basename(f));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-lazy-'));
    const agent = createAgent({
      getAI: () => null,
      browser: { page: () => null, pageInfo: () => null, snapshot: () => ({ ok: true }) },
      dataDir: dir,
      policyFile: path.join(dir, 'policy.json'),
      settingsFile: path.join(dir, 'settings.json'),
      onChange: () => {},
      onDelta: () => {},
    });
    const state = agent.snapshot();
    const after = Object.keys(require.cache).map(f => path.basename(f));
    fs.rmSync(dir, { recursive: true, force: true });
    process.stdout.write(JSON.stringify({ before, after, running: state.running, hasBudget: Boolean(state.budget) }));
  `);
  assert.ok(!out.before.includes('agent-tools.js'), '创建实例前不应加载 agent-tools.js');
  assert.ok(!out.before.includes('agent-store.js'), '创建实例前不应加载 agent-store.js');
  // 创建实例会用到：存储、策略、脱敏、出站闸门、审计、i18n 文案等 → 首次创建后按需加载。
  for (const file of ['agent-store.js', 'agent-egress.js', 'redact.js', 'agent-audit.js', 'agent-policy.js', 'agent-policy-store.js', 'agent-artifacts.js', 'agent-budget.js', 'network-capture.js']) {
    assert.ok(out.after.includes(file), '首次创建实例后应已按需加载 ' + file);
  }
  // 只在首次 buildRequest / 首次页面工具 / 首次压缩时才用到：创建实例阶段不应提前加载。
  for (const file of ['agent-tools.js', 'agent-compact.js', 'agent-prompt.js', 'agent-tool-router.js', 'agent-context-assembly.js']) {
    assert.ok(!out.after.includes(file), '创建实例（尚未组装请求/调用页面工具）不应提前加载 ' + file);
  }
  assert.equal(out.running, false);
  assert.equal(out.hasBudget, true);
});

// ---------------------------------------------------------------------------
// 2. 预处理复用缓存与 buildRequest 耗时
// ---------------------------------------------------------------------------

test('hashText / createPreprocessCache：稳定哈希、LRU 上限与命中统计', () => {
  assert.equal(hashText('abc'), hashText('abc'));
  assert.notEqual(hashText('abc'), hashText('abd'));
  assert.notEqual(hashText('abc'), hashText('abc '));
  assert.equal(hashText(''), '0:811c9dc5');

  const cache = createPreprocessCache({ maxEntries: 3 });
  cache.set('a', 1);
  cache.set('b', 2);
  cache.set('c', 3);
  assert.equal(cache.get('a'), 1, '命中应返回原值');
  cache.set('d', 4); // 淘汰最久未使用（b）
  assert.equal(cache.has('b'), false, '超出容量应淘汰最久未使用项');
  assert.equal(cache.has('a'), true);
  const snap = cache.snapshot();
  assert.equal(snap.maxEntries, 3);
  assert.equal(snap.entries, 3);
  assert.ok(snap.hits >= 1 && snap.misses >= 0 && snap.evictions >= 1);
  assert.equal(cache.maxEntries, 3);
  cache.clear();
  assert.equal(cache.snapshot().entries, 0);
});

test('token 估算复用：同一对象/工具 schema 重复估算命中缓存（不再重复 JSON.stringify 大对象）', () => {
  const big = {
    type: 'object',
    properties: Object.fromEntries(Array.from({ length: 40 }, (_, i) => ['field' + i, { type: 'string', description: '参数说明：用于指定操作目标的字段。'.repeat(4) }])),
    required: ['field0'],
  };
  resetTokenMemoStats();
  const first = estimateTokens(big);
  const second = estimateTokens(big);
  assert.equal(first, second, '同一对象重复估算结果必须一致');
  const stats = tokenMemoStats();
  assert.ok(stats.misses >= 1, '首次估算应记为 miss');
  assert.ok(stats.hits >= 1, '第二次估算同一对象应命中缓存');

  resetTokenMemoStats();
  const tools = [{ name: 'read_page', description: '读取页面内容', parameters: big }];
  const req = { system: '你是助手', tools, messages: [{ role: 'user', content: '你好' }] };
  const a = estimateRequestTokens(req);
  const b = estimateRequestTokens(req);
  assert.deepEqual(a, b);
  assert.ok(a.tools > 0 && a.total > 0);
  const after = tokenMemoStats();
  assert.ok(after.hits >= 1, '同一份工具 schema 第二次估算应复用缓存（实际 ' + JSON.stringify(after) + '）');

  // 配置（校准系数）变化时缓存必须失效并重算，不能沿用旧系数结果。
  const calibrated = estimateTokens(big, { calibration: 2 });
  assert.equal(calibrated, first * 2, '校准系数变化后应按新配置重算');
});

// ---------------------------------------------------------------------------
// 3. 最小 Agent 测试夹具（与 tests/agent-runtime-integration.test.cjs 同口径的精简版）
// ---------------------------------------------------------------------------

const ORIGIN = 'https://example.com';
const PAGE_URL = ORIGIN + '/login';

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function createFakeService() {
  let queue = [];
  const requests = [];
  return {
    requests,
    script(...items) {
      queue = items.slice();
    },
    read: () => ({ providers: [{ id: 'p1', name: 'Fake', enabled: true, models: ['m1'], protocol: 'openai' }] }),
    async chat(_model, request) {
      requests.push({ messages: request.messages, tools: request.tools, system: request.system });
      if (typeof request.beforeSend === 'function') {
        const result = await request.beforeSend({ system: request.system, messages: request.messages, tools: request.tools });
        if (result && result.error) return { error: result.error };
      }
      const next = queue.shift();
      if (!next) throw new Error('unexpected model call');
      return typeof next === 'function' ? await next({ request }) : next;
    },
  };
}

function createHarness(options = {}) {
  const dir = options.dir || makeTempDir('petrel-agent-hotpath-');
  const service = createFakeService();
  const page = { id: 101, isDestroyed: () => false, executeJavaScript: async () => ({ title: 'Example', url: PAGE_URL, text: '页面正文', elements: [] }) };
  const browser = {
    page: () => page,
    pageInfo: () => ({ url: PAGE_URL, title: 'Example', loading: false, incognito: false }),
    snapshot: () => ({ ok: true }),
    control: async (name, args) => ({ ok: true, tool: name, args }),
    savedLogins: () => ({ candidates: [] }),
    savedLoginCredential: () => null,
  };
  const agent = createAgent({
    getAI: () => service,
    browser,
    policyFile: path.join(dir, 'agent-policy.json'),
    settingsFile: path.join(dir, 'agent-settings.json'),
    selectionFile: options.selectionFile,
    auditFile: path.join(dir, 'agent-audit.json'),
    runtimeMode: 'standard',
    onChange: () => {},
    onDelta: () => {},
  });
  return { agent, service, dir, browser };
}

async function finish(agent) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const state = agent.snapshot();
    if (state.running) { await sleep(2); continue; }
    return state;
  }
  throw new Error('等待 Agent 运行结束超时');
}

async function sendAndWait(h, text, script) {
  h.service.script(...script);
  assert.deepEqual(h.agent.send(text), {}, 'agent.send 应成功受理');
  return finish(h.agent);
}

// ---------------------------------------------------------------------------
// 4. buildRequest 预处理复用与耗时预算（PF5：≤30ms）
// ---------------------------------------------------------------------------

test('buildRequest 预处理：同内容复用路由/技能段/稳定前缀，lastPreprocessMs 在 30ms 预算内', async () => {
  const h = createHarness();
  await h.agent.whenReady();

  const first = await sendAndWait(h, '解释一下当前页面', [{ content: '这是首页说明。' }]);
  const firstBudget = first.budget;
  assert.ok(Number.isFinite(firstBudget.lastPreprocessMs) && firstBudget.lastPreprocessMs >= 0, '应记录 lastPreprocessMs');
  assert.ok(firstBudget.preprocessCache && firstBudget.preprocessCache.entries >= 1, '应记录预处理缓存条目');
  const prefixHash = firstBudget.lastRoute.prefixHash;
  assert.ok(typeof prefixHash === 'string' && prefixHash.length > 0, '应记录稳定前缀 hash');
  const missesAfterFirst = firstBudget.preprocessCache.misses;
  assert.ok(missesAfterFirst >= 1, '首次请求应产生路由缓存 miss');

  // 相同用户输入 + 相同技能/页面 → 第二次请求命中路由与稳定前缀缓存。
  const second = await sendAndWait(h, '解释一下当前页面', [{ content: '这是第二次说明。' }]);
  const secondBudget = second.budget;
  assert.ok(secondBudget.preprocessCache.hits > firstBudget.preprocessCache.hits, '第二次同内容请求应命中预处理缓存');
  assert.equal(secondBudget.lastRoute.prefixHash, prefixHash, '稳定前缀 hash 应保持一致（同一页面/技能）');
  assert.ok(secondBudget.preprocessCache.maxEntries >= 16 && secondBudget.preprocessCache.maxEntries <= 512, '缓存容量有上限');

  // 连续多轮（历史逐步增长）的预处理耗时 p95 必须 ≤ 30ms（PERF_BUDGET.preprocess.buildRequestP95Ms）。
  const samples = [firstBudget.lastPreprocessMs, secondBudget.lastPreprocessMs];
  for (let i = 0; i < 6; i += 1) {
    const state = await sendAndWait(h, '解释一下当前页面', [{ content: '第 ' + (i + 3) + ' 次说明。' }]);
    samples.push(state.budget.lastPreprocessMs);
  }
  const sorted = samples.slice().sort((a, b) => a - b);
  const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)];
  assert.ok(p95 <= 30, 'buildRequest 预处理 p95 应 ≤ 30ms，实际 ' + p95.toFixed(3) + 'ms（样本 ' + samples.map(v => v.toFixed(2)).join(',') + '）');
});

test('选择态写入异步化：selectModel 后 flush 落盘为最后一次选择（无同步 writeFileSync）', async () => {
  const dir = makeTempDir('petrel-agent-selection-');
  const selectionFile = path.join(dir, 'agent-model.json');
  const h = createHarness({ dir, selectionFile });
  await h.agent.whenReady();
  const result = h.agent.selectModel({ providerId: 'p1', model: 'm1' });
  assert.ok(!result.error, 'selectModel 应成功：' + JSON.stringify(result.error));
  await h.agent.flush();
  const saved = JSON.parse(fs.readFileSync(selectionFile, 'utf8'));
  assert.deepEqual(saved, { providerId: 'p1', model: 'm1' }, 'flush 后选择文件应为最后一次选择');
  const agentSource = fs.readFileSync(path.join(ROOT, 'src', 'main', 'agent.js'), 'utf8');
  assert.ok(!/fs\.writeFileSync\s*\(/.test(agentSource), 'agent.js 不应再包含同步 writeFileSync 调用');
});

// ---------------------------------------------------------------------------
// 5. agent-store 异步合并写（PF4：不排队写 N 次、flush 后数据完整）
// ---------------------------------------------------------------------------

function createFakeEncryption() {
  const writes = [];
  const encryption = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async text => {
      writes.push(text);
      return Buffer.from(text, 'utf8');
    },
    decryptStringAsync: async buffer => ({ result: buffer.toString('utf8') }),
  };
  return { encryption, writes };
}

test('agent-store 合并写：高频保存只写最新状态，flush 后重新读取数据一致，删除生效', async () => {
  const dir = makeTempDir('petrel-agent-store-');
  const { encryption, writes } = createFakeEncryption();
  const store = createAgentStore(dir, { encryption });
  const initial = await store.init();
  assert.deepEqual(initial.conversations, []);
  assert.equal(initial.encryptionAvailable, true);

  // 模拟运行循环高频保存：连续 60 次（含摘要更新），中间不会被 await 打断 → 同一文件槽位只保留最新状态。
  for (let i = 0; i < 60; i += 1) {
    store.saveConversation({
      id: 'conv-1',
      title: '会话 ' + i,
      createdAt: 1,
      updatedAt: i,
      messages: [{ id: 'm' + i, role: 'user', content: '第 ' + i + ' 版内容' }],
    });
  }
  store.saveMeta('conv-1');
  await store.flush();
  assert.ok(writes.length <= 4, '合并写应把 60 次保存压缩为常数次落盘（实际 ' + writes.length + ' 次）');
  assert.ok(writes.length >= 2, '至少应落盘会话与 meta 两个文件');

  const reopened = createAgentStore(dir, { encryption });
  const data = await reopened.init();
  assert.equal(data.conversations.length, 1);
  assert.equal(data.conversations[0].title, '会话 59', '最终落盘应为最后一次保存的状态');
  assert.equal(data.conversations[0].messages[0].content, '第 59 版内容');
  assert.equal(data.lastId, 'conv-1');

  // 删除同样是异步合并：flush 后文件被移除、重新打开不再读到该会话。
  reopened.deleteConversation('conv-1');
  reopened.saveMeta('');
  await reopened.flush();
  const afterDelete = createAgentStore(dir, { encryption });
  const dataAfter = await afterDelete.init();
  assert.equal(dataAfter.conversations.length, 0);
  assert.equal(dataAfter.lastId, '');
});

// ---------------------------------------------------------------------------
// 6. P2 采集层零空闲：事件总线无订阅者零开销 + 5 个 Provider autoActivate=false
// ---------------------------------------------------------------------------

test('P2 空闲零开销：agentEvents 无订阅者不分配缓冲/不建定时器，Provider 全部 autoActivate=false 且未启动', () => {
  const out = childProbe(`
    const path = require('node:path');
    const { agentEvents, AGENT_EVENTS } = require('./src/main/context/events');
    const { createProviderRegistry, validateProvider } = require('./src/main/context/providers');
    const { createBuiltinProviders, PROVIDER_ORDER } = require('./src/main/context/providers/builtin');
    const countTimers = () => {
      const info = typeof process.getActiveResourcesInfo === 'function' ? process.getActiveResourcesInfo() : [];
      return info.filter(name => name === 'Timeout' || name === 'Interval').length;
    };
    const idleBefore = agentEvents.stats();
    // 无订阅者时发布高频事件：不分配环形缓冲、不建定时器、不排队。
    agentEvents.publish(AGENT_EVENTS.CONSOLE, { level: 'log', text: 'x' });
    const idleAfterPublish = agentEvents.stats();
    const unsubscribe = agentEvents.subscribe('*', () => {});
    const active = agentEvents.stats();
    unsubscribe();
    const afterUnsub = agentEvents.stats();

    const registry = createProviderRegistry();
    const providers = createBuiltinProviders({});
    const registered = providers.map(provider => {
      validateProvider(provider);
      registry.register(provider);
      return { id: provider.id, autoActivate: provider.autoActivate };
    });
    const regStats = registry.stats();
    const timers = countTimers();
    process.stdout.write(JSON.stringify({
      idleBefore, idleAfterPublish, active, afterUnsub, timers,
      order: PROVIDER_ORDER, registered, regStats,
    }));
  `);
  assert.equal(out.idleBefore.subscribers, 0);
  assert.equal(out.idleBefore.timerActive, false);
  assert.equal(out.idleBefore.active, false, '无订阅者时事件总线不应分配环形缓冲');
  assert.equal(out.idleBefore.buffered, 0);
  assert.equal(out.idleAfterPublish.active, false, '无订阅者时 publish 不应激活缓冲');
  assert.equal(out.idleAfterPublish.buffered, 0);
  assert.equal(out.idleAfterPublish.timerActive, false, '无订阅者时不应创建定时器');
  assert.equal(out.active.subscribers, 1);
  assert.equal(out.afterUnsub.subscribers, 0, '取消订阅后订阅者数必须归零');
  assert.equal(out.afterUnsub.timerActive, false, '取消订阅后定时器必须清理');
  assert.equal(out.afterUnsub.active, false, '取消订阅后环形缓冲必须释放');
  assert.equal(out.timers, 0, 'P2：无任务时不得存在 Timeout/Interval 定时器');
  assert.deepEqual(out.order, ['console', 'storage', 'network', 'tabs', 'downloads']);
  assert.equal(out.registered.length, 5);
  for (const provider of out.registered) {
    assert.equal(provider.autoActivate, false, 'Provider ' + provider.id + ' 必须 autoActivate=false');
  }
  assert.equal(out.regStats.started, 0, '注册后不应有 Provider 已启动');
  assert.equal(out.regStats.subscriptions, 0, '注册后不应有任何事件订阅');
});
