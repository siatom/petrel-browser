'use strict';

// 核心接线单测（纯 Node，无需 electron）：A9 trace / A11 长期记忆 / A4 Provider 工具 / A8 动态运行模式 / C4 预算继续 / dispose。
// 覆盖：
// 1) 44 工具元数据与 agent-tools.js TOOLS 一一对应；记忆 3 工具与 MEMORY_TOOL_META 一致；
// 2) provider 工具（假 registry）：控制台/存储/下载的过滤与 limit 裁剪、敏感原文脱敏、providers 缺失 toolUnavailable；
// 3) readonly 运行模式工具裁剪（不含 L2 工具与截图）且不自动启动采集；
// 4) 记忆工具往返（memoryFile + 假加密：save → list → delete → 重开恢复）、无痕拒绝、召回注入 ≤2 条且 ≤120 tokens、readonly/无痕不注入；
// 5) setRuntimeMode 校验 / 持久化 / 重开恢复 / 快照 caps、readonly autoContext 预算 600、切换不影响进行中的确认；
// 6) 任务预算超限停止 → continueTask() 追加预算继续（默认追加同额 / 非法参数拒绝 / busy / 非超限 invalidAction）；
// 7) trace：traceTasks / traceTask / traceStats / traceExport / traceClear、snapshot().trace.lastTask、dispose() 幂等。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAgent } = require('../src/main/agent');
const { t } = require('../src/main/i18n');
const { buildSnapshot } = require('../src/main/page-snapshot');
const { estimateTextTokens } = require('../src/main/agent-budget');
const {
  TOOL_META,
  TOOL_NAMES,
  READONLY_TOOL_NAMES,
  ALWAYS_CONFIRM_TOOLS,
  TOOLS_BY_GROUP,
  getToolMeta,
} = require('../src/shared/agent-tool-meta');
const { getRuntimeModeCaps, RUNTIME_MODE_LIST } = require('../src/shared/agent-policy');
const { MEMORY_TOOL_META, MEMORY_TOOL_NAMES, MEMORY_TOOL_NAMES: MEMORY_NAMES } = require('../src/main/agent-memory');
const { TOOLS: BUILTIN_TOOLS } = require('../src/main/agent-tools');

const ORIGIN = 'https://example.com';
const PAGE_URL = ORIGIN + '/login';
const API_KEY = 'sk-secret-1234567890';
const EMAIL = 'alice@example.com';

let callSeq = 0;
function toolCall(name, args, id) {
  callSeq += 1;
  return { id: id || 'call-' + name + '-' + callSeq, name, arguments: args == null ? {} : args };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      if (predicate()) return true;
    } catch {
      // 继续等待
    }
    await sleep(10);
  }
  return false;
}

const tempDirs = [];
function makeDir(prefix = 'petrel-core-wiring-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// 同步 XOR 加密适配器（与 tests/agent-memory.test.cjs 同风格）。
function createXorEncryption() {
  const KEY = 0x5a;
  const state = { encryptCalls: 0, decryptCalls: 0 };
  return {
    state,
    encryption: {
      encrypt(text) {
        state.encryptCalls += 1;
        return Buffer.from(String(text), 'utf8').map(byte => byte ^ KEY);
      },
      decrypt(input) {
        state.decryptCalls += 1;
        const buffer = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
        return buffer.map(byte => byte ^ KEY).toString('utf8');
      },
    },
  };
}

function createFakeBrowser(options = {}) {
  const state = {
    incognito: options.incognito === true,
    controls: [],
    scripts: [],
    controlResults: options.controlResults || {},
    scriptResult: options.scriptResult || { title: 'Example', text: '页面正文示例', elements: [] },
  };
  const page = {
    id: 201,
    isDestroyed: () => false,
    executeJavaScript: async code => {
      state.scripts.push(code);
      return typeof state.scriptResult === 'function' ? state.scriptResult(code) : state.scriptResult;
    },
  };
  const browser = {
    page: () => page,
    pageInfo: () => ({ url: PAGE_URL, title: 'Example', loading: false, incognito: state.incognito }),
    snapshot: () => ({ ok: true }),
    control: async (name, args) => {
      state.controls.push({ name, args });
      const handler = state.controlResults[name];
      const value = typeof handler === 'function' ? handler(args) : handler;
      return value !== undefined ? value : { ok: true, tool: name, args };
    },
    savedLogins: () => ({ candidates: [] }),
    savedLoginCredential: () => null,
  };
  if (typeof options.autoContext === 'function') browser.autoContext = options.autoContext;
  return { browser, state };
}

function createFakeService(options = {}) {
  let queue = [];
  const requests = [];
  const payloads = [];
  return {
    requests,
    payloads,
    script(...items) {
      queue = items.slice();
    },
    read: () => ({ providers: [{ id: 'p1', name: 'Fake', enabled: true, models: ['m1'] }] }),
    async chat(_model, request) {
      const plainRequest = JSON.parse(JSON.stringify({
        system: request.system,
        systemCachePrefix: request.systemCachePrefix,
        messages: request.messages,
        tools: request.tools,
      }));
      plainRequest.beforeSend = typeof request.beforeSend === 'function';
      requests.push(plainRequest);
      let view = { system: request.system, messages: request.messages, tools: request.tools };
      if (options.egress !== false && typeof request.beforeSend === 'function') {
        const result = await request.beforeSend(view);
        if (result && result.error) return { error: result.error };
        if (result && result.payload) view = result.payload;
      }
      payloads.push(view);
      const next = queue.shift();
      if (!next) throw new Error('unexpected model call');
      return typeof next === 'function' ? await next({ request: plainRequest, payload: view }) : next;
    },
  };
}

function createHarness(options = {}) {
  const dir = options.dir || makeDir();
  const policyFile = options.policyFile || path.join(dir, 'agent-policy.json');
  if (!options.policyFile) {
    fs.writeFileSync(policyFile, JSON.stringify(options.policy || { mode: 'standard' }), 'utf8');
  }
  let settingsFile = options.settingsFile;
  if (!settingsFile && options.settings !== undefined) {
    settingsFile = path.join(dir, 'agent-settings.json');
    fs.writeFileSync(settingsFile, JSON.stringify(options.settings), 'utf8');
  }
  const fake = createFakeBrowser(options);
  const service = createFakeService({ egress: options.egress !== false });
  const agent = createAgent({
    getAI: () => service,
    browser: fake.browser,
    policyFile,
    runtimeMode: options.runtimeMode,
    onChange: () => {},
    onDelta: () => {},
    ...(settingsFile ? { settingsFile } : {}),
    ...(options.memoryFile !== undefined ? { memoryFile: options.memoryFile } : {}),
    ...(options.memoryEncryption ? { memoryEncryption: options.memoryEncryption } : {}),
    ...(options.providers ? { providers: options.providers } : {}),
  });
  return { agent, service, browser: fake.browser, browserState: fake.state, policyFile, settingsFile, dir };
}

async function finish(agent, decide) {
  const confirms = [];
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const state = agent.snapshot();
    if (state.confirm) {
      confirms.push(state.confirm);
      let decision = 'allow';
      if (typeof decide === 'function') decision = decide(state.confirm, confirms.length - 1) ?? 'allow';
      else if (typeof decide === 'string') decision = decide;
      const result = agent.confirmTool({ id: state.confirm.id, decision });
      assert.ok(!result.error, 'confirmTool 失败：' + result.error);
      await sleep(2);
      continue;
    }
    if (!state.running) return { state, confirms };
    await sleep(5);
  }
  throw new Error('等待 Agent 运行结束超时');
}

async function waitPendingConfirm(agent, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const state = agent.snapshot();
    if (state.confirm) return state;
    if (!state.running) throw new Error('运行已结束但没有出现确认');
    await sleep(5);
  }
  throw new Error('等待确认出现超时');
}

async function runScript(h, script, text, decide) {
  h.service.script(...script);
  assert.deepEqual(h.agent.send(text), {}, 'agent.send 应成功受理请求');
  return finish(h.agent, decide);
}

function lastRequest(service) {
  return service.requests[service.requests.length - 1];
}

function callOutput(state, id) {
  for (const message of state.messages) {
    if (message.role === 'assistant' && Array.isArray(message.toolCalls)) {
      const call = message.toolCalls.find(item => item.id === id);
      if (call) {
        let data = null;
        try {
          data = JSON.parse(call.result);
        } catch {
          data = null;
        }
        return { status: call.status, isError: call.isError, raw: call.result, data };
      }
    }
  }
  return null;
}

// 从最近一次请求的 tool 消息读取完整工具结果（避免 snapshot 中 call.result 的 600 字符截断）。
function toolResultFromRequest(h, toolCallId) {
  const req = lastRequest(h.service);
  for (const message of (req.messages || [])) {
    if (message.role === 'tool' && message.toolCallId === toolCallId) {
      const content = typeof message.content === 'string' ? message.content : '';
      let data = null;
      try {
        data = JSON.parse(content);
      } catch {
        data = null;
      }
      return { content, data };
    }
  }
  return null;
}

function runToolCalls(h, text, calls, decide) {
  const step = { content: '', toolCalls: calls.map(item => toolCall(item.name, item.args, item.id)) };
  return runScript(h, [step, { content: '完成' }], text, decide);
}

// 假 Provider 注册表：只实现 agent 用到的 get/start，provider 提供 snapshot/refresh。
function createFakeProviders() {
  const state = { starts: [], providers: new Map() };
  const registry = {
    get: id => state.providers.get(id) || null,
    start: id => {
      state.starts.push(id);
      return true;
    },
    has: id => state.providers.has(id),
  };
  function register(id, provider) {
    state.providers.set(id, provider);
  }
  return { registry, state, register };
}

function createConsoleProvider() {
  const provider = {
    snapshots: 0,
    snapshot: () => {
      provider.snapshots += 1;
      return {
        id: 'console',
        levels: ['error', 'warn'],
        total: 5,
        filtered: 2,
        deduped: 0,
        dropped: 0,
        stored: 3,
        truncated: false,
        items: [
          { level: 'error', text: 'Uncaught Error: auth failed with key ' + API_KEY, count: 2, lastTs: 300 },
          { level: 'warn', text: 'warning: slow render', count: 1, lastTs: 200 },
          { level: 'error', text: 'TypeError: x is undefined', count: 1, lastTs: 100 },
        ],
      };
    },
  };
  return provider;
}

function createStorageProvider() {
  const provider = {
    refreshes: 0,
    refresh: async () => {
      provider.refreshes += 1;
    },
    snapshot: () => ({
      id: 'storage',
      local: {
        count: 3,
        keys: [
          { key: 'theme', type: 'string', length: 4, preview: 'dark' },
          { key: 'token', type: 'string', length: 20, preview: 'sk-' + 'x'.repeat(18) },
          { key: 'prefs', type: 'string', length: 12, preview: '{"a":1,"b":2}' },
        ],
      },
      session: {
        count: 1,
        keys: [{ key: 'tab', type: 'string', length: 5, preview: 'home1' }],
      },
      truncated: false,
      error: null,
      updatedAt: 1700000000000,
      maxKeys: 200,
    }),
  };
  return provider;
}

function createDownloadsProvider() {
  return {
    snapshot: () => ({
      id: 'downloads',
      total: 4,
      updated: 2,
      dropped: 0,
      stored: 4,
      truncated: false,
      items: [
        { id: 'd1', filename: 'report.pdf', url: ORIGIN + '/report.pdf', state: 'completed', size: 100, received: 100, ts: 4 },
        { id: 'd2', filename: 'big.zip', url: ORIGIN + '/big.zip', state: 'active', size: 900, received: 10, ts: 3 },
        { id: 'd3', filename: 'old.txt', url: ORIGIN + '/old.txt', state: 'cancelled', size: 5, received: 0, ts: 2 },
        { id: 'd4', filename: 'new.bin', url: ORIGIN + '/new.bin', state: 'started', size: 50, received: 0, ts: 1 },
      ],
    }),
  };
}

// ---------------------------------------------------------------------------
// 1) 44 工具元数据 / TOOLS 一一对应 / 记忆 3 工具与 MEMORY_TOOL_META 一致
// ---------------------------------------------------------------------------

async function testToolMetadataAndMemoryMeta() {
  assert.equal(TOOL_NAMES.length, 44, 'TOOL_NAMES 应为 44 个工具');
  const metaNames = Object.keys(TOOL_META);
  assert.equal(metaNames.length, 44, 'TOOL_META 应为 44 项');
  assert.deepEqual(metaNames.slice().sort(), TOOL_NAMES.slice().sort(), 'TOOL_META 键应与 TOOL_NAMES 一致');

  const builtinNames = BUILTIN_TOOLS.map(tool => tool.name);
  assert.equal(builtinNames.length, TOOL_NAMES.length, 'agent-tools.js TOOLS 数量应与 TOOL_NAMES 一致');
  assert.deepEqual(builtinNames.slice().sort(), TOOL_NAMES.slice().sort(), 'TOOLS 与 TOOL_NAMES 应一一对应');
  for (const tool of BUILTIN_TOOLS) {
    assert.ok(getToolMeta(tool.name), 'TOOLS 中每个工具都应在 TOOL_META 中登记：' + tool.name);
    assert.ok(tool.description && typeof tool.description === 'string', tool.name + ' 应有描述');
  }

  // 新增 6 个工具名登记在册，且分组合法。
  const newTools = ['get_console_logs', 'get_storage_summary', 'list_downloads', 'save_memory', 'list_memories', 'delete_memory'];
  for (const name of newTools) {
    const meta = getToolMeta(name);
    assert.ok(meta, name + ' 应登记在 TOOL_META');
    assert.ok(TOOL_NAMES.includes(name), name + ' 应在 TOOL_NAMES');
    assert.ok(builtinNames.includes(name), name + ' 应在 agent-tools.js TOOLS');
    assert.ok(Object.values(TOOLS_BY_GROUP).some(list => list.includes(name)), name + ' 应属于某个工具组');
  }
  // provider 工具元数据要点。
  const consoleMeta = getToolMeta('get_console_logs');
  assert.equal(consoleMeta.risk, 'R0');
  assert.equal(consoleMeta.dataLevel, 'L1');
  assert.equal(consoleMeta.sideEffects, 'read');
  assert.deepEqual(consoleMeta.reads, ['providers:console']);
  assert.equal(consoleMeta.persistable, false);
  const storageMeta = getToolMeta('get_storage_summary');
  assert.equal(storageMeta.risk, 'R0');
  assert.equal(storageMeta.dataLevel, 'L2');
  assert.equal(storageMeta.sideEffects, 'read');
  assert.deepEqual(storageMeta.reads, ['providers:storage']);
  const downloadsMeta = getToolMeta('list_downloads');
  assert.equal(downloadsMeta.risk, 'R0');
  assert.equal(downloadsMeta.dataLevel, 'L1');
  assert.equal(downloadsMeta.sideEffects, 'read');
  assert.deepEqual(downloadsMeta.reads, ['providers:downloads']);
  assert.equal(downloadsMeta.persistable, false);

  // 记忆 3 工具：与 MEMORY_TOOL_META 完全一致，且 delete_memory 为必确认。
  assert.deepEqual(MEMORY_NAMES, MEMORY_TOOL_NAMES);
  for (const name of MEMORY_TOOL_NAMES) {
    const shared = TOOL_META[name];
    assert.ok(shared, name + ' 应已并入共享 TOOL_META');
    assert.deepEqual(shared, MEMORY_TOOL_META[name], name + ' 在共享 TOOL_META 中的定义应与 MEMORY_TOOL_META 完全一致');
    assert.ok(BUILTIN_TOOLS.some(tool => tool.name === name), name + ' 应在 agent-tools.js TOOLS');
  }
  assert.ok(ALWAYS_CONFIRM_TOOLS.includes('delete_memory'), 'delete_memory 应始终确认');
  assert.ok(!READONLY_TOOL_NAMES.includes('delete_memory'), 'delete_memory（R2）不应进入 READONLY_TOOL_NAMES');
  assert.ok(READONLY_TOOL_NAMES.includes('get_console_logs'), 'get_console_logs（R0）应在 READONLY_TOOL_NAMES');
  assert.ok(READONLY_TOOL_NAMES.includes('list_downloads'), 'list_downloads（R0）应在 READONLY_TOOL_NAMES');
}

// ---------------------------------------------------------------------------
// 2) A4 Provider 工具：过滤 / limit / 脱敏
// ---------------------------------------------------------------------------

async function testProviderTools() {
  const providers = createFakeProviders();
  const consoleProvider = createConsoleProvider();
  const storageProvider = createStorageProvider();
  const downloadsProvider = createDownloadsProvider();
  providers.register('console', consoleProvider);
  providers.register('storage', storageProvider);
  providers.register('downloads', downloadsProvider);

  const h = createHarness({ providers: providers.registry, egress: false });
  await h.agent.whenReady();
  const run = await runToolCalls(h, '查看控制台日志 存储 下载记录', [
    { id: 'c-all', name: 'get_console_logs', args: {} },
    { id: 'c-err', name: 'get_console_logs', args: { level: 'error', limit: 1 } },
    { id: 'c-warn', name: 'get_console_logs', args: { level: 'warn' } },
    { id: 's-local', name: 'get_storage_summary', args: { store: 'local', limit: 2 } },
    { id: 's-all', name: 'get_storage_summary', args: {} },
    { id: 'd-all', name: 'list_downloads', args: {} },
    { id: 'd-complete', name: 'list_downloads', args: { state: 'complete' } },
    { id: 'd-progress', name: 'list_downloads', args: { state: 'progress', limit: 1 } },
    { id: 'd-limit', name: 'list_downloads', args: { limit: 2 } },
  ]);

  // 控制台：默认 all，limit 缺省，敏感原文经 redactToolOutput 脱敏。
  const all = callOutput(run.state, 'c-all');
  assert.equal(all.status, 'done');
  assert.equal(all.data.level, 'all');
  assert.equal(all.data.count, 3);
  assert.equal(all.data.truncated, false);
  assert.ok(!all.raw.includes(API_KEY), 'get_console_logs 输出不应包含 API key 原文');
  // 按 level 过滤 + limit 裁剪。
  const errOnly = callOutput(run.state, 'c-err');
  assert.equal(errOnly.data.level, 'error');
  assert.equal(errOnly.data.count, 1, 'limit=1 时仅返回 1 条');
  assert.equal(errOnly.data.truncated, true, '被 limit 裁剪应标记 truncated');
  assert.ok(errOnly.data.items.every(item => item.level === 'error'));
  const warnOnly = callOutput(run.state, 'c-warn');
  assert.equal(warnOnly.data.level, 'warn');
  assert.equal(warnOnly.data.count, 1);
  assert.equal(warnOnly.data.items[0].level, 'warn');

  // 存储：refresh 被调用；store=local 仅返回 local 且按 limit 裁剪；默认 all 返回 local+session。
  assert.ok(storageProvider.refreshes >= 1, 'get_storage_summary 应调用 provider.refresh()');
  const local = callOutput(run.state, 's-local');
  assert.equal(local.data.store, 'local');
  assert.equal(local.data.local.keys.length, 2);
  assert.equal(local.data.local.count, 3);
  assert.equal(local.data.local.returned, 2);
  assert.equal(local.data.local.truncated, true);
  assert.equal(local.data.tab, undefined, 'store=local 时不应返回 sessionStorage 摘要（tab 字段）');
  assert.equal(local.data.limit, 2);
  const storageAll = toolResultFromRequest(h, 's-all');
  assert.ok(storageAll && storageAll.data, 's-all 应有完整工具结果');
  assert.equal(storageAll.data.store, 'all');
  assert.equal(storageAll.data.local.keys.length, 3);
  assert.equal(storageAll.data.tab.keys.length, 1);
  assert.equal(storageAll.data.updatedAt, 1700000000000);
  assert.equal(storageAll.data.error, null);

  // 下载：state 归类与 limit 裁剪。
  const dAll = callOutput(run.state, 'd-all');
  assert.equal(dAll.data.state, 'all');
  assert.equal(dAll.data.count, 4);
  assert.equal(dAll.data.total, 4);
  const dComplete = callOutput(run.state, 'd-complete');
  assert.equal(dComplete.data.state, 'complete');
  assert.deepEqual(dComplete.data.items.map(item => item.state).sort(), ['cancelled', 'completed']);
  const dProgress = callOutput(run.state, 'd-progress');
  assert.equal(dProgress.data.state, 'progress');
  assert.equal(dProgress.data.count, 1, 'limit=1 应裁剪为 1 条');
  assert.equal(dProgress.data.truncated, true);
  const dLimit = callOutput(run.state, 'd-limit');
  assert.equal(dLimit.data.count, 2);
  assert.equal(dLimit.data.truncated, true);

  // 采集启动：standard（collect=on-demand）下三个 provider 均应按需 start。
  for (const id of ['console', 'storage', 'downloads']) {
    assert.ok(providers.state.starts.includes(id), 'standard 模式应按需启动 provider：' + id);
  }
  assert.ok(consoleProvider.snapshots >= 3);
  h.agent.dispose();
}

async function testProviderToolsUnavailable() {
  // providers 缺失 → 三个工具返回 toolUnavailable。
  const h = createHarness({ egress: false });
  await h.agent.whenReady();
  const run = await runToolCalls(h, '查看控制台日志 存储 下载', [
    { id: 'u-console', name: 'get_console_logs', args: {} },
    { id: 'u-storage', name: 'get_storage_summary', args: {} },
    { id: 'u-downloads', name: 'list_downloads', args: {} },
  ]);
  for (const [id, tool] of [['u-console', 'get_console_logs'], ['u-storage', 'get_storage_summary'], ['u-downloads', 'list_downloads']]) {
    const out = callOutput(run.state, id);
    assert.equal(out.status, 'done');
    assert.equal(out.isError, true);
    assert.equal(out.data.error, t('agent.error.toolUnavailable', { tool }));
  }
  h.agent.dispose();
}

// ---------------------------------------------------------------------------
// 3) A8 readonly 工具裁剪 + 不自动启动采集
// ---------------------------------------------------------------------------

async function testReadonlyToolScopeAndNoStart() {
  const providers = createFakeProviders();
  providers.register('console', createConsoleProvider());
  providers.register('storage', createStorageProvider());
  providers.register('downloads', createDownloadsProvider());
  const h = createHarness({ runtimeMode: 'readonly', providers: providers.registry, egress: false });
  await h.agent.whenReady();
  const caps = h.agent.snapshot().policy.caps;
  assert.deepEqual(caps, getRuntimeModeCaps('readonly'));
  assert.equal(caps.collect, 'off');

  const run = await runToolCalls(h, '查看控制台日志 下载记录 存储摘要 页面截图', [
    { id: 'ro-console', name: 'get_console_logs', args: {} },
    { id: 'ro-downloads', name: 'list_downloads', args: {} },
    { id: 'ro-storage', name: 'get_storage_summary', args: {} },
  ]);
  const route = run.state.budget.lastRoute;
  assert.ok(Array.isArray(route.tools) && route.tools.length > 0);
  // 只读工具集：全部来自 READONLY_TOOL_NAMES，不含 L2 工具与截图。
  const readonlySet = new Set(READONLY_TOOL_NAMES);
  for (const name of route.tools) {
    assert.ok(readonlySet.has(name), 'readonly 路由工具应来自 READONLY_TOOL_NAMES：' + name);
    assert.ok(!['get_storage_summary', 'list_memories', 'save_memory', 'delete_memory', 'capture_screenshot'].includes(name),
      'readonly 路由不应包含 L2/截图/写入类工具：' + name);
  }
  assert.ok(route.tools.includes('get_console_logs'), 'get_console_logs 为 R0/L1，应保留在只读工具集');
  assert.ok(route.tools.includes('list_downloads'), 'list_downloads 为 R0/L1，应保留在只读工具集');

  // 只读允许工具正常执行（不自动启动采集）。
  assert.equal(callOutput(run.state, 'ro-console').data.level, 'all');
  assert.equal(callOutput(run.state, 'ro-downloads').data.state, 'all');
  // 被裁剪的 L2 工具即使模型强行调用也被隐藏工具守卫拦截。
  const blocked = callOutput(run.state, 'ro-storage');
  assert.equal(blocked.status, 'denied');
  assert.equal(blocked.data.error, t('agent.error.toolNotAvailable'));
  assert.equal(providers.state.starts.length, 0, 'readonly（collect=off）不应自动启动任何 provider');
  h.agent.dispose();
}

// ---------------------------------------------------------------------------
// 4) A11 记忆工具：往返 / 无痕 / 召回注入
// ---------------------------------------------------------------------------

async function testMemoryToolsRoundTrip() {
  const dir = makeDir('petrel-core-memory-');
  const memoryFile = path.join(dir, 'memory.dat');
  const enc = createXorEncryption();
  const h = createHarness({ dir, memoryFile, memoryEncryption: enc.encryption, egress: false });
  await h.agent.whenReady();

  const saveRun = await runToolCalls(h, '记住我的偏好 长期记忆', [
    { id: 'mem-save', name: 'save_memory', args: { text: 'My theme preference is dark; contact ' + EMAIL, tags: ['theme', 'ui'], kind: 'preference' } },
    { id: 'mem-list', name: 'list_memories', args: { limit: 5 } },
  ]);
  const saved = callOutput(saveRun.state, 'mem-save');
  assert.equal(saved.status, 'done');
  assert.equal(saved.data.ok, true, 'save_memory 应成功：' + saved.raw);
  assert.equal(saved.data.kind, 'preference');
  assert.equal(saved.data.scope, 'global');
  assert.deepEqual(saved.data.tags, ['theme', 'ui']);
  assert.equal(saved.data.persisted, true);
  assert.equal(typeof saved.data.id, 'string');
  assert.ok(!saved.raw.includes(EMAIL), 'save_memory 返回不应包含邮箱原文');
  assert.ok(!saved.data.text.includes(EMAIL), '记忆文本入库应脱敏');

  const listed = callOutput(saveRun.state, 'mem-list');
  assert.equal(listed.data.count, 1);
  assert.equal(listed.data.items[0].id, saved.data.id);
  assert.ok(!listed.raw.includes(EMAIL), 'list_memories 返回不应包含邮箱原文');
  assert.ok(Array.isArray(listed.data.items[0].tags));

  // 加密落盘：文件出现且不含明文，加密适配器被调用。
  const written = await waitFor(() => fs.existsSync(memoryFile) && fs.statSync(memoryFile).size > 0, 3000);
  assert.ok(written, '记忆应异步落盘到 memoryFile');
  await waitFor(() => enc.state.encryptCalls > 0, 1000);
  assert.ok(enc.state.encryptCalls > 0, '应经 memoryEncryption.encrypt 加密落盘');
  const rawDisk = fs.readFileSync(memoryFile).toString('utf8');
  assert.ok(!rawDisk.includes('dark'), '落盘文件不应包含记忆明文');
  assert.ok(!rawDisk.includes(EMAIL), '落盘文件不应包含邮箱原文');
  // 返回内存记忆 id 供后续复用。
  const savedId = saved.data.id;
  h.agent.dispose();

  // 重开（同一 memoryFile + 加密适配器）：应恢复该条记忆。
  const enc2 = createXorEncryption();
  const h2 = createHarness({ dir, memoryFile, memoryEncryption: enc2.encryption, egress: false });
  await h2.agent.whenReady();
  const listRun = await runToolCalls(h2, '查看长期记忆 记忆', [
    { id: 'mem-list2', name: 'list_memories', args: { limit: 10 } },
  ]);
  const listed2 = callOutput(listRun.state, 'mem-list2');
  assert.ok(enc2.state.decryptCalls > 0, '重开时应经 memoryEncryption.decrypt 解密载入');
  assert.ok(listed2.data.items.some(item => item.id === savedId), '重开后应恢复已保存记忆：' + listed2.raw);

  // 删除（delete_memory 始终确认 → finish 自动 allow）。
  const deleteRun = await runToolCalls(h2, '长期记忆 删除 记住', [
    { id: 'mem-del', name: 'delete_memory', args: { id: savedId } },
    { id: 'mem-del-missing', name: 'delete_memory', args: { id: 'm999999' } },
    { id: 'mem-del-empty', name: 'delete_memory', args: {} },
  ]);
  assert.ok(deleteRun.confirms.length >= 2, 'delete_memory 为 alwaysConfirm，应弹确认');
  const removed = callOutput(deleteRun.state, 'mem-del');
  assert.equal(removed.data.removed, true);
  assert.equal(removed.data.id, savedId);
  const missing = callOutput(deleteRun.state, 'mem-del-missing');
  assert.equal(missing.data.removed, false);
  const empty = callOutput(deleteRun.state, 'mem-del-empty');
  assert.equal(empty.isError, true, '缺少 id 应返回错误');
  // 删除异步落盘后再重开确认已持久删除。
  await sleep(60);
  await waitFor(() => fs.existsSync(memoryFile), 1000);
  const h3 = createHarness({ dir, memoryFile, memoryEncryption: enc2.encryption, egress: false });
  await h3.agent.whenReady();
  const afterRun = await runToolCalls(h3, '查看长期记忆 记忆', [
    { id: 'mem-list3', name: 'list_memories', args: {} },
  ]);
  const listed3 = callOutput(afterRun.state, 'mem-list3');
  assert.ok(!listed3.data.items.some(item => item.id === savedId), '删除应持久化：' + listed3.raw);
  h2.agent.dispose();
  h3.agent.dispose();
}

async function testMemoryIncognito() {
  const dir = makeDir('petrel-core-memory-incog-');
  const memoryFile = path.join(dir, 'memory-in-cog.dat');
  const enc = createXorEncryption();
  const h = createHarness({ dir, incognito: true, memoryFile, memoryEncryption: enc.encryption, egress: false });
  await h.agent.whenReady();
  const run = await runToolCalls(h, '记住偏好 长期记忆 记忆', [
    { id: 'inc-save', name: 'save_memory', args: { text: 'incognito should not save', kind: 'preference' } },
    { id: 'inc-list', name: 'list_memories', args: {} },
    { id: 'inc-del', name: 'delete_memory', args: { id: 'm1' } },
  ]);
  for (const id of ['inc-save', 'inc-list', 'inc-del']) {
    const out = callOutput(run.state, id);
    assert.equal(out.isError, true, id + ' 在无痕下应返回错误');
    assert.equal(out.data.error, t('agent.error.memoryIncognito'), id + ' 应返回 memoryIncognito');
  }
  await sleep(40);
  assert.equal(fs.existsSync(memoryFile), false, '无痕模式下不应创建/写入记忆文件');
  assert.equal(enc.state.encryptCalls, 0);
  h.agent.dispose();
}

async function testMemoryRecallInjection() {
  const dir = makeDir('petrel-core-memory-recall-');
  const memoryFile = path.join(dir, 'memory-recall.dat');
  const enc = createXorEncryption();
  const h = createHarness({ dir, memoryFile, memoryEncryption: enc.encryption, egress: false });
  await h.agent.whenReady();
  // 写入 3 条与 project preferences 相关的记忆。
  const saveRun = await runToolCalls(h, '记住 长期记忆 记忆', [
    { id: 'r1', name: 'save_memory', args: { text: 'project alpha preferences use vue framework', tags: ['project'], kind: 'preference' } },
    { id: 'r2', name: 'save_memory', args: { text: 'project beta preferences use react framework', tags: ['project'], kind: 'preference' } },
    { id: 'r3', name: 'save_memory', args: { text: 'project gamma preferences use svelte framework', tags: ['project'], kind: 'preference' } },
  ]);
  for (const id of ['r1', 'r2', 'r3']) assert.equal(callOutput(saveRun.state, id).data.ok, true);
  await waitFor(() => fs.existsSync(memoryFile), 2000);

  // 普通会话：以本轮用户消息召回（最多 2 条、≤120 tokens），注入 [长期记忆] 段。
  const chat = await runScript(h, [{ content: '完成' }], '继续 project preferences 的任务');
  const req = lastRequest(h.service);
  const marker = '[长期记忆]\n';
  const index = req.system.indexOf(marker);
  assert.ok(index >= 0, 'system 应包含 [长期记忆] 段：' + req.system.slice(-400));
  const rest = req.system.slice(index + marker.length);
  const section = rest.split('\n##')[0].split('\n当前页面')[0];
  const lines = section.split('\n').filter(line => line.startsWith('- '));
  assert.ok(lines.length >= 1 && lines.length <= 2, '召回注入应 ≤2 条，实际 ' + lines.length + '：' + section);
  assert.ok(estimateTextTokens(section) <= 120, '召回注入应 ≤120 tokens，实际 ' + estimateTextTokens(section));
  assert.ok(chat.state.budget.lastContext.tokens <= 1200, 'standard 自动上下文预算应为 1200');
  // 长期记忆参与自动上下文统计（lastContext.tokens 含召回部分）。
  assert.ok(chat.state.budget.lastContext.tokens >= estimateTextTokens(section), 'lastContext.tokens 应计入召回段');
  // 召回段随 system 一起进入外发闸门（请求带 beforeSend，闸门在请求组装之后执行）。
  assert.equal(req.beforeSend, true, '携带长期记忆的请求应经 egress beforeSend 闸门');
  // 稳定前缀不包含动态的 [长期记忆] 段（缓存前缀稳定语义不受影响）。
  assert.ok(!req.systemCachePrefix.includes('[长期记忆]'), 'systemCachePrefix 不应包含动态召回段');
  assert.equal(req.system.slice(0, req.systemCachePrefix.length), req.systemCachePrefix, 'system 仍以稳定前缀开头');
  h.agent.dispose();

  // readonly（memoryGranularity=none）：不注入记忆，自动上下文预算 600。
  const ro = createHarness({ dir, runtimeMode: 'readonly', memoryFile, memoryEncryption: enc.encryption, egress: false });
  await ro.agent.whenReady();
  const roChat = await runScript(ro, [{ content: '完成' }], '继续 project preferences 的任务');
  assert.ok(!lastRequest(ro.service).system.includes('[长期记忆]'), 'readonly 不应注入长期记忆');
  assert.ok(roChat.state.budget.lastContext.tokens <= 600, 'readonly 自动上下文预算应为 600');
  ro.agent.dispose();

  // 无痕：不注入记忆。
  const inc = createHarness({ dir, incognito: true, memoryFile, memoryEncryption: enc.encryption, egress: false });
  await inc.agent.whenReady();
  await runScript(inc, [{ content: '完成' }], '继续 project preferences 的任务');
  assert.ok(!lastRequest(inc.service).system.includes('[长期记忆]'), '无痕模式不应注入长期记忆');
  inc.agent.dispose();
}

// ---------------------------------------------------------------------------
// 5) A8 动态运行模式：校验 / 持久化 / 重开恢复 / caps / autoContext 预算 / 确认不受影响
// ---------------------------------------------------------------------------

async function testRuntimeModePersistenceAndCaps() {
  const dir = makeDir('petrel-core-mode-');
  const settingsFile = path.join(dir, 'agent-settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({ maxSteps: 8, contextWindow: 64000 }), 'utf8');
  const h = createHarness({ dir, settingsFile, runtimeMode: 'agent' });
  await h.agent.whenReady();

  // 未持久化 runtimeMode → 回退 createAgent 构造参数；快照暴露 caps。
  let policy = h.agent.snapshot().policy;
  assert.equal(policy.runtimeMode, 'agent');
  assert.deepEqual(policy.caps, getRuntimeModeCaps('agent'));
  assert.equal(policy.mode, 'standard');

  // 非法值：返回错误文案，状态不变。
  const bad = h.agent.setRuntimeMode('turbo');
  assert.equal(bad.error, t('agent.error.invalidRuntimeMode', { modes: RUNTIME_MODE_LIST.join(' / ') }));
  assert.equal(h.agent.snapshot().policy.runtimeMode, 'agent');

  // 合法值：立即生效 + 持久化（保留其他设置）+ 返回 state。
  const ok = h.agent.setRuntimeMode('readonly');
  assert.equal(ok.error, undefined);
  assert.equal(ok.runtimeMode, 'readonly');
  assert.equal(ok.state.policy.runtimeMode, 'readonly');
  assert.deepEqual(ok.state.policy.caps, getRuntimeModeCaps('readonly'));
  assert.deepEqual(h.agent.snapshot().policy.caps, getRuntimeModeCaps('readonly'));
  const stored = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.equal(stored.runtimeMode, 'readonly');
  assert.equal(stored.maxSteps, 8);
  assert.equal(stored.contextWindow, 64000);

  // 其他设置更新不应丢失 runtimeMode。
  assert.ok(!h.agent.setMaxSteps(9).error);
  assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).runtimeMode, 'readonly');

  // 重开：持久化的 runtimeMode 优先于构造参数。
  const reopened = createHarness({ dir, settingsFile, runtimeMode: 'agent' });
  await reopened.agent.whenReady();
  assert.equal(reopened.agent.snapshot().policy.runtimeMode, 'readonly');
  assert.deepEqual(reopened.agent.snapshot().policy.caps, getRuntimeModeCaps('readonly'));
  reopened.agent.dispose();
  h.agent.dispose();
}

async function testRuntimeModeAutoContextBudget() {
  const snapshot = buildSnapshot({
    title: '长页面',
    url: PAGE_URL,
    text: '页面正文内容用于预算验证。'.repeat(220),
    elements: [],
    capturedAt: Date.now(),
  }, { mode: 'summary' });
  const tabs = [{ active: true, title: '当前标签', url: PAGE_URL }];
  const autoContext = () => ({ snapshot, tabs, incognito: false });

  const ro = createHarness({ runtimeMode: 'readonly', autoContext, egress: false });
  await ro.agent.whenReady();
  const roDone = await runScript(ro, [{ content: '完成' }], '你好');
  assert.ok(roDone.state.budget.lastContext.tokens > 0, 'readonly 仍应注入自动上下文');
  assert.ok(roDone.state.budget.lastContext.tokens <= 600,
    'readonly 自动上下文预算应为 600，实际 ' + roDone.state.budget.lastContext.tokens);
  ro.agent.dispose();

  const std = createHarness({ runtimeMode: 'standard', autoContext, egress: false });
  await std.agent.whenReady();
  const stdDone = await runScript(std, [{ content: '完成' }], '你好');
  assert.ok(stdDone.state.budget.lastContext.tokens > 600,
    'standard 自动上下文预算应大于 600，实际 ' + stdDone.state.budget.lastContext.tokens);
  assert.ok(stdDone.state.budget.lastContext.tokens <= 1200,
    'standard 自动上下文预算应为 1200，实际 ' + stdDone.state.budget.lastContext.tokens);
  std.agent.dispose();
}

async function testRuntimeModeSwitchKeepsPendingConfirm() {
  const h = createHarness({ policy: { mode: 'strict' }, egress: false });
  await h.agent.whenReady();
  h.service.script(
    { content: '', toolCalls: [toolCall('click_element', { selector: '#submit' }, 'k1')] },
    { content: '完成' },
  );
  assert.deepEqual(h.agent.send('点击 提交按钮'), {});
  const pending = await waitPendingConfirm(h.agent);
  const confirmId = pending.confirm.id;

  // 运行中切换运行模式：不得清除/改变进行中的确认。
  const switched = h.agent.setRuntimeMode('readonly');
  assert.equal(switched.runtimeMode, 'readonly');
  const stateAfter = h.agent.snapshot();
  assert.ok(stateAfter.confirm, '切换运行模式不应清除进行中的确认');
  assert.equal(stateAfter.confirm.id, confirmId, '进行中的确认 id 应保持不变');
  assert.equal(stateAfter.policy.runtimeMode, 'readonly');
  assert.equal(stateAfter.policy.caps.collect, 'off');

  const decided = h.agent.confirmTool({ id: confirmId, decision: 'allow' });
  assert.ok(!decided.error, 'confirmTool 应成功：' + decided.error);
  const done = await finish(h.agent);
  assert.equal(done.confirms.length, 0, '原确认已被消费，不应再弹新确认');
  assert.equal(done.state.running, false);
  // 确认后工具执行走 runTool 二次守卫：readonly 不含 click_element → runtimeDenied。
  const out = callOutput(done.state, 'k1');
  assert.ok(out, '应存在被处理的工具调用');
  assert.equal(out.isError, true);
  assert.equal(out.data.error, t('agent.error.runtimeDenied'));
  h.agent.dispose();
}

// ---------------------------------------------------------------------------
// 6) C4 任务预算超限停止 → continueTask 追加预算继续
// ---------------------------------------------------------------------------

async function testBudgetContinue() {
  const h = createHarness({
    policy: { mode: 'standard', budgets: { taskMaxInputTokens: 10000 } },
    egress: false,
  });
  await h.agent.whenReady();
  // 正常任务（未超限）继续 → invalidAction。
  h.service.script({ content: '完成' });
  assert.deepEqual(h.agent.send('你好'), {});
  const plain = await finish(h.agent);
  assert.equal(plain.state.error, '');
  const plainContinue = h.agent.continueTask();
  assert.equal(plainContinue.error, t('agent.error.invalidAction'), '非超限停止时 continueTask 应返回 invalidAction');
  assert.equal(h.agent.continueTask(5000).error, t('agent.error.invalidAction'));

  // 小预算超限停止：每步 6000，上限 10000 → 第二步 12000 超限。
  const step = { content: '', toolCalls: [toolCall('zoom_page', { factor: 1.1 }, 'z1')], usage: { inputTokens: 6000, outputTokens: 20, cachedTokens: 1000 } };
  const before = h.browserState.controls.length;
  const exceededRun = await runScript(h, [step, step], '请缩放页面');
  assert.equal(exceededRun.state.error, t('agent.error.taskBudgetExceeded', { used: 12000, max: 10000 }));
  assert.equal(exceededRun.state.running, false);
  assert.equal(exceededRun.state.budget.task.status, 'exceeded');
  assert.equal(exceededRun.state.budget.task.used, 12000);
  assert.equal(exceededRun.state.budget.task.maxInputTokens, 10000);
  assert.equal(h.browserState.controls.length - before, 1, '超限后第二步工具不应执行');
  const messageCountBefore = exceededRun.state.messages.length;
  const traceTaskBefore = exceededRun.state.trace.lastTaskId;

  // 非法追加参数：一律 invalidAction，且不改变预算/状态。
  for (const bad of [500, 999, 1.5, 5000001, 'abc', -1000, 0]) {
    const res = h.agent.continueTask(bad);
    assert.equal(res.error, t('agent.error.invalidAction'), '非法追加参数应被拒绝：' + JSON.stringify(bad));
  }
  assert.equal(h.agent.snapshot().budget.task.maxInputTokens, 10000, '非法 continueTask 不应修改预算');
  assert.equal(h.agent.snapshot().running, false);

  // 默认追加当前上限同额（10000 → 20000），不重置已用量、不清空会话与 recentTools。
  const requestCountBefore = h.service.requests.length;
  h.service.script({ content: '完成', usage: { inputTokens: 1000, outputTokens: 10 } });
  const continued = h.agent.continueTask();
  assert.deepEqual(continued, {}, 'continueTask 应返回 {} 并重新进入运行');
  // 运行中再次 continue → busy。
  // （runLoop 已异步启动，running 在 send/continue 内同步置真）
  const busy = h.agent.continueTask();
  assert.equal(busy.error, t('agent.error.busy'));
  const done = await finish(h.agent);
  assert.equal(done.state.error, '', '继续后任务应正常完成');
  assert.equal(done.state.running, false);
  assert.equal(done.state.budget.task.maxInputTokens, 20000, '默认应追加当前 maxInputTokens 同额');
  assert.equal(done.state.budget.task.used, 13000, '已用 token 不应被重置');
  assert.equal(done.state.budget.task.status, 'ok', '追加后按新上限重算状态：13000/20000');
  assert.ok(h.service.requests.length > requestCountBefore, '继续后模型应再次被调用');
  // 追加提示作为 user 消息进入会话，包含新上限。
  const promptText = t('agent.budget.continuePrompt', { max: 20000 });
  assert.ok(done.state.messages.length > messageCountBefore, '应追加一条继续提示用户消息');
  assert.ok(done.state.messages.some(message => message.role === 'user' && message.content === promptText), '会话应包含 continuePrompt 用户消息');
  const lastReq = lastRequest(h.service);
  assert.ok(lastReq.messages.some(message => message.role === 'user' && message.content === promptText), '请求应向模型发送 continuePrompt 用户消息');
  assert.ok(lastReq.messages.some(message => message.role === 'user' && message.content === '请缩放页面'), '继续不应清空会话历史');
  // recentTools 保留：最近使用的 zoom_page 仍在路由中。
  assert.ok(done.state.budget.lastRoute.tools.includes('zoom_page'), '继续不应清空 recentTools');
  // 新任务（续跑）产生新的 trace 任务，且不与旧任务混淆。
  assert.notEqual(done.state.trace.lastTaskId, traceTaskBefore, '继续应开始新的 trace 任务');
  h.agent.dispose();
}

async function testBudgetContinueExplicitExtra() {
  const h = createHarness({
    policy: { mode: 'standard', budgets: { taskMaxInputTokens: 10000 } },
    egress: false,
  });
  await h.agent.whenReady();
  const step = { content: '', toolCalls: [toolCall('zoom_page', { factor: 1.1 }, 'z2')], usage: { inputTokens: 6000, outputTokens: 20 } };
  const exceeded = await runScript(h, [step, step], '请缩放页面');
  assert.equal(exceeded.state.budget.task.status, 'exceeded');
  // 显式追加 5000 → 上限 15000；下一步再来 1000 → 已用 13000 < 15000。
  h.service.script({ content: '完成', usage: { inputTokens: 1000, outputTokens: 5 } });
  assert.deepEqual(h.agent.continueTask(5000), {});
  const done = await finish(h.agent);
  assert.equal(done.state.error, '');
  assert.equal(done.state.budget.task.maxInputTokens, 15000);
  assert.equal(done.state.budget.task.used, 13000);
  assert.equal(done.state.budget.task.status, 'warn', '13000/15000 ≈ 86.7% → warn');
  assert.ok(done.state.messages.some(message => message.role === 'user' && message.content === t('agent.budget.continuePrompt', { max: 15000 })));
  h.agent.dispose();
}

// ---------------------------------------------------------------------------
// 7) A9 trace：查询 / 单任务 / 统计 / 导出 / 清空 + snapshot().trace + dispose 幂等
// ---------------------------------------------------------------------------

async function testTraceAndDispose() {
  const h = createHarness({ egress: false, scriptResult: { title: 'Example', text: '页面正文内容 '.repeat(20), elements: [] } });
  await h.agent.whenReady();
  // 初始快照：无 trace 任务。
  const initial = h.agent.snapshot();
  assert.deepEqual(initial.trace, { runs: 0, lastTaskId: null, lastTask: null });
  assert.deepEqual(h.agent.traceTasks(), { total: 0, items: [] });
  assert.deepEqual(h.agent.traceTask('missing'), { task: null });

  const usageStep = { inputTokens: 321, outputTokens: 45, cachedTokens: 100 };
  const run = await runScript(h, [
    { content: '', toolCalls: [toolCall('read_page', {}, 'tr1')], usage: usageStep },
    { content: '完成', usage: usageStep },
  ], '读取页面内容 trace');
  assert.equal(run.state.error, '');

  // snapshot().trace：runs / lastTaskId / lastTask（单行摘要，不含完整 steps）。
  const state = h.agent.snapshot();
  assert.equal(state.trace.runs, 1);
  assert.equal(typeof state.trace.lastTaskId, 'string');
  assert.equal(typeof state.trace.lastTask, 'string');
  assert.ok(state.trace.lastTask.includes(state.trace.lastTaskId), 'lastTask 摘要应包含任务 id：' + state.trace.lastTask);

  // traceTasks / traceTask：步骤与 token 已记录。
  const tasks = h.agent.traceTasks();
  assert.equal(tasks.total, 1);
  assert.equal(tasks.items[0].id, state.trace.lastTaskId);
  assert.equal(tasks.items[0].status, 'completed');
  assert.ok(tasks.items[0].goal.includes('读取页面内容'), '任务 goal 应记录用户目标');
  const single = h.agent.traceTask(state.trace.lastTaskId);
  const task = single.task;
  assert.ok(task, 'traceTask 应返回任务详情');
  assert.equal(task.status, 'completed');
  assert.ok(Array.isArray(task.steps) && task.steps.length >= 1, '应有工具步骤');
  const step = task.steps[0];
  assert.equal(step.tool, 'read_page');
  assert.ok(typeof step.localMs === 'number' && step.localMs >= 0, '步骤应记录 localMs 实测耗时');
  assert.ok(typeof step.preprocessMs === 'number' && step.preprocessMs >= 0, '步骤应记录 preprocessMs');
  assert.equal(step.risk, 'R0');
  assert.equal(step.dataLevel, 'L1');
  assert.equal(step.decision, 'allow');
  assert.equal(step.outcome, 'executed');
  assert.equal(step.route.allowed, true);
  assert.equal(step.inputTokens, 321);
  assert.equal(step.outputTokens, 45);
  assert.equal(step.cachedTokens, 100);
  // 模型调用 usage 累加到任务：两步请求（工具调用 + 收尾）。
  assert.equal(task.tokens.calls, 2, '每步模型调用都应累加 usage');
  assert.equal(task.tokens.input, 642);
  assert.equal(task.tokens.output, 90);
  assert.equal(task.tokens.cached, 200);
  assert.ok(step.argsDigest === undefined || typeof step.argsDigest === 'object' || typeof step.argsDigest === 'string');

  // traceStats / traceExport（json + jsonl）。
  const stats = h.agent.traceStats();
  assert.equal(stats.tasks, 1);
  assert.equal(stats.finished, 1);
  assert.equal(stats.counts.completed, 1);
  const jsonExport = h.agent.traceExport('json');
  assert.equal(jsonExport.format, 'json');
  const parsedExport = JSON.parse(jsonExport.data);
  assert.ok(parsedExport && typeof parsedExport === 'object');
  const jsonlExport = h.agent.traceExport('jsonl');
  assert.equal(jsonlExport.format, 'jsonl');
  assert.ok(jsonlExport.data.split('\n').filter(Boolean).length >= 1);
  // 缺省格式为 json。
  assert.equal(h.agent.traceExport().format, 'json');

  // 确认提示决策写入 trace：再次运行一次带确认的工具（strict 下 zoom_page? 用 egress 确认较重，改在独立 harness 验证）。
  // traceClear：清空后快照与查询归零。
  const cleared = h.agent.traceClear();
  assert.equal(cleared.cleared, true);
  assert.equal(cleared.stats.tasks, 0);
  assert.deepEqual(h.agent.traceTasks(), { total: 0, items: [] });
  assert.deepEqual(h.agent.snapshot().trace, { runs: 0, lastTaskId: null, lastTask: null });
  assert.equal(h.agent.traceStats().tasks, 0);
  assert.equal(h.agent.traceTask(state.trace.lastTaskId).task, null);

  // dispose：幂等、可重复调用、释放后不再抛错。
  assert.deepEqual(h.agent.dispose(), {});
  assert.deepEqual(h.agent.dispose(), {});
}

// 确认提示决策写入 trace（addDecision）：strict 模式下工具需要确认时记录 confirm 决策。
async function testTraceDecisionsForConfirm() {
  const h = createHarness({ policy: { mode: 'strict' }, egress: false });
  await h.agent.whenReady();
  const run = await runScript(h, [
    { content: '', toolCalls: [toolCall('click_element', { selector: '#ok' }, 'd1')] },
    { content: '完成' },
  ], '点击 确定按钮');
  assert.equal(run.state.error, '');
  assert.ok(run.confirms.length >= 1, 'strict 下 click_element 应弹确认');
  const taskId = run.state.trace.lastTaskId;
  const task = h.agent.traceTask(taskId).task;
  assert.ok(task, '应存在 trace 任务');
  const decisions = task.decisions;
  assert.ok(decisions.some(item => item.decision === 'confirm'), '确认提示应写入 trace 决策：' + JSON.stringify(decisions));
  assert.ok(decisions.some(item => item.tool === 'click_element' && item.decision === 'allow' && item.reason === 'user-allowed'),
    '用户允许应写入 trace 决策：' + JSON.stringify(decisions));
  const step = task.steps[0];
  assert.equal(step.tool, 'click_element');
  assert.equal(step.decision, 'confirm', '经确认执行的工具步骤决策应为 confirm');
  h.agent.dispose();
}

// ---------------------------------------------------------------------------

async function main() {
  const tests = [
    ['工具元数据 44 项 / MEMORY_TOOL_META 一致', testToolMetadataAndMemoryMeta],
    ['A4 Provider 工具：过滤 / limit / 脱敏', testProviderTools],
    ['A4 Provider 缺失：toolUnavailable', testProviderToolsUnavailable],
    ['A8 readonly 工具裁剪 + 不自动启动采集', testReadonlyToolScopeAndNoStart],
    ['A11 记忆工具往返（加密落盘 / 重开 / 删除）', testMemoryToolsRoundTrip],
    ['A11 无痕模式拒绝读写记忆', testMemoryIncognito],
    ['A11 召回注入 ≤2 条 ≤120 tokens，readonly / 无痕不注入', testMemoryRecallInjection],
    ['A8 setRuntimeMode 校验 / 持久化 / 重开恢复', testRuntimeModePersistenceAndCaps],
    ['A8 readonly autoContext 预算 600', testRuntimeModeAutoContextBudget],
    ['A8 切换运行模式不影响进行中的确认', testRuntimeModeSwitchKeepsPendingConfirm],
    ['C4 预算超限停止 → continueTask 默认追加继续', testBudgetContinue],
    ['C4 continueTask 显式追加 tokens', testBudgetContinueExplicitExtra],
    ['A9 trace 查询 / 统计 / 导出 / 清空 + dispose 幂等', testTraceAndDispose],
    ['A9 确认决策写入 trace', testTraceDecisionsForConfirm],
  ];
  const failed = [];
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log('PASS', name);
    } catch (error) {
      failed.push({ name, error });
      console.error('FAIL', name, '\n ', error?.stack || error);
    }
  }
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响测试结论。
    }
  }
  console.log(`\n${tests.length - failed.length}/${tests.length} 项核心接线测试通过`);
  if (failed.length) process.exitCode = 1;
}

main().catch(error => {
  console.error('测试初始化失败', error?.stack || error);
  process.exitCode = 1;
});
